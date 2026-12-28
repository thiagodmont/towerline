import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Event } from "../src/api.ts";
import { type Job, type JobRequest, StartRefused, systemsOf } from "../src/model.ts";
import { NotYours, Queue, Refused } from "../src/queue.ts";
import { resultIn } from "../src/remote.ts";
import { Saving, Unsaved } from "../src/saving.ts";
import type { StandsFor } from "../src/standby.ts";
import { MoveRefused, Store } from "../src/store.ts";
import { FakeTarget, LastingTarget } from "./fixtures/target.ts";
import { until } from "./until.ts";

const steps = { spec: { job: "test" }, runsOn: ["ubuntu-latest"] };
const request: JobRequest = {
  project: "web",
  name: "ci/test",
  command: ["towerline", "steps", "spec.json"],
  weight: 1,
  targets: ["cloud"],
  steps,
};

let dir: string;
let errors: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-remote-"));
  errors = [];
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A run: what it was told. */
function run() {
  const events: Event[] = [];
  return {
    events,
    listen: (e: Event) => void events.push(e),
    kinds: () => events.map((e) => e.event),
    last: () => events.at(-1),
  };
}

function queue(
  target = new FakeTarget(),
  store = new Store(":memory:"),
  askMs = 60_000,
  leaveMs = 30_000,
  away?: StandsFor["router"],
  saved?: () => Promise<void>,
) {
  const q = new Queue(store, {
    ...(away === undefined ? {} : { away }),
    ...(saved === undefined ? {} : { saved }),
    targets: [target],
    followMs: 2,
    askMs,
    leaveMs,
    logs: dir,
    onError: (error) => errors.push(error instanceof Error ? error.message : String(error)),
  });
  return { q, target, store };
}

/** One that has something of each job until it is told to take it away, as a box. */
class HoldingTarget extends LastingTarget {
  readonly cleared: string[] = [];
  clearError: Error | undefined;

  async clear(job: Job): Promise<void> {
    if (this.clearError !== undefined) throw this.clearError;
    this.cleared.push(job.id);
    this.forget(job.id);
  }
}

describe("a target that has something of a job that ended (a box)", () => {
  const passed = { state: "passed" as const, exitCode: 0, result: { result: "success", outputs: { v: "1" } } };

  it("holds up its job for a day's worth of asks at most, and for a few minutes once it was canceled", async () => {
    const target = new HoldingTarget();
    target.clearError = new Error("not its box");
    const store = new Store(":memory:");
    const said = (error: unknown) => void errors.push((error as Error).message);
    // By asks: 150 of them, and 5 once canceled.
    const silent = { ms: 300, canceledMs: 10 };
    const q = new Queue(store, { targets: [target], followMs: 2, silent, logs: dir, onError: said });
    const [one, two] = [run(), run()];
    const ends = q.submit(request, one.listen).id;
    await until("it to start", () => target.started.length === 1);
    target.end(ends, passed);
    await until("that to be said", () => errors.length === 1);
    const asked = q.submit({ ...request, name: "ci/other" }, two.listen).id;
    await until("the other to start", () => target.started.length === 2);
    target.statusError = new Error("invalid id");
    await until("that to be said", () => errors.length === 2);
    await q.cancel(asked);
    await until("it to end", () => store.get(asked)?.state === "canceled");
    // The first is still asked about, as it wasn't.
    expect(store.get(ends)?.state).toBe("running");
    await until("the first to end as it did", () => store.get(ends)?.state === "passed");
    // Each once, however often it was asked.
    expect(errors).toEqual([
      `couldn't take away what job \`${ends}\` has on \`cloud\`: not its box`,
      `couldn't ask \`cloud\` how job \`${asked}\` is doing: invalid id`,
    ]);
    const last = q.submit(request, () => {}).id;
    await until("the last to be lost", () => store.get(last)?.state === "lost");
    expect(store.get(last)?.why).toBe(`couldn't ask \`cloud\` how job \`${last}\` is doing, for too long`);
    q.close();
  });

  it("gives a job that is canceled its minutes from then, however long nobody said how it is", async () => {
    const target = new FakeTarget();
    let asks = 0;
    const { status } = target;
    target.status = (job) => (asks++, status.call(target, job));
    const store = new Store(":memory:");
    // 40 asks once canceled.
    const silent = { ms: 60_000, canceledMs: 80 };
    const said = (error: unknown) => void errors.push((error as Error).message);
    const q = new Queue(store, { targets: [target], followMs: 2, silent, logs: dir, onError: said });
    for (const stop of [(id: string) => q.cancel(id).catch(() => {}), (id: string) => q.leave(id)]) {
      const { id } = q.submit(request, () => {});
      await until("it to start", () => store.get(id)?.remote !== undefined);
      target.statusError = target.cancelError = new Error("no network");
      const from = asks;
      await until("it to be silent for longer than that", () => asks - from > 60);
      const canceled = asks;
      const tries = target.canceled.length;
      await stop(id);
      await until("it to end", () => store.get(id)?.state === "canceled");
      expect(asks - canceled).toBeWithin(38, 43);
      // It was asked to stop again and again meanwhile.
      expect(target.canceled.length - tries).toBeGreaterThan(30);
      target.statusError = target.cancelError = undefined;
    }
    await q.close();
  });

  it("has it taken away before the job ends, asked again until it could be", async () => {
    const target = new HoldingTarget();
    target.clearError = new Error("no network");
    const { q } = queue(target);
    const r = run();
    const { id } = q.submit(request, r.listen);
    await until(() => q.get(id)?.remote !== undefined);
    target.end(id, passed, "hi\n");
    await until(() => errors.length > 0);
    await Bun.sleep(20);
    expect([q.get(id)?.state, errors]).toEqual([
      "running",
      [`couldn't take away what job \`${id}\` has on \`cloud\`: no network`],
    ]);
    target.clearError = undefined;
    await until(() => r.kinds().includes("ended"));
    expect(r.last()).toMatchObject({ job: { state: "passed" }, result: passed.result });
    expect([target.cleared, target.let]).toEqual([[id], [id]]);
    // Its log once, however often it was asked.
    expect((readFileSync(q.get(id)?.log as string, "utf8").match(/^hi$/gm) ?? []).length).toBe(1);
    await q.close();
  });

  it("has the job end as it did, when the agent stopped once that was taken away", async () => {
    const target = new HoldingTarget();
    const path = join(dir, "state.db");
    const { q, store } = queue(target, new Store(path));
    const { id } = q.submit({ ...request, background: true }, () => {});
    await until(() => q.get(id)?.remote !== undefined);
    // It goes, and the agent crashes right then.
    const end = store.end.bind(store);
    store.end = (...args) => {
      if (args[1] === "passed") throw new Error("crashed");
      return end(...args);
    };
    target.end(id, passed, "hi\n");
    await until(() => target.cleared.length > 0);
    await q.close();
    const { q: next, store: kept } = queue(target, new Store(path));
    expect(next.recover()).toEqual([]);
    await until(() => next.get(id)?.state === "passed");
    expect(kept.gave(id)).toEqual(passed.result);
    expect(readFileSync(next.get(id)?.log as string, "utf8")).toEndWith("hi\n");
    await next.close();
  });
});

describe("what waits until it is saved", () => {
  /** A queue whose starts wait until the test lets them, or never does. */
  function waiting<T extends FakeTarget>(target: T = new FakeTarget() as T) {
    const saving = new Saving();
    const store = new Store(":memory:");
    const q = new Queue(store, { targets: [target], followMs: 2, logs: dir, saved: () => saving.saved() });
    return { q, target, saving };
  }

  it("is the start of a job: one canceled meanwhile never starts", async () => {
    const { q, target, saving } = waiting();
    const r = run();
    const { id } = q.submit(request, r.listen);
    await until(() => q.get(id)?.state === "running");
    await q.cancel(id);
    saving.took(saving.taking());
    await until(() => q.get(id)?.state === "canceled");
    expect(target.started).toEqual([]);
    await q.close();
  });

  it("is never made of a job that was canceled, when its run leaves or the agent stops before it is saved", async () => {
    for (const how of ["left", "stops"]) {
      const { q, target, saving } = waiting();
      const { id } = q.submit({ ...request, background: true, run: "r" }, () => {});
      await until(() => q.get(id)?.state === "running");
      await q.cancel(id);
      if (how === "left") q.leave(id);
      else {
        await q.close();
        await q.abandon();
        q.leave(id);
      }
      saving.took(saving.taking());
      await until(() => q.get(id)?.state === "canceled");
      await until(() => q.empty());
      // Not one that only waited, which is queued again.
      expect(q.get(id)?.cut).toBeUndefined();
      expect(target.started).toEqual([]);
      if (how === "left") await q.close();
    }
  });

  it("is back in the queue when its target waits too, for what never will be saved", async () => {
    const { q, target, saving } = waiting();
    target.startError = new Unsaved();
    const r = run();
    const { id } = q.submit(request, r.listen);
    await until(() => q.get(id)?.state === "running");
    saving.took(saving.taking());
    await until(() => q.get(id)?.state === "queued");
    expect(r.kinds()).not.toContain("ended");
    // One canceled meanwhile ends.
    let go = () => {};
    target.hold = new Promise((resolve) => {
      go = resolve;
    });
    const other = q.submit(request, () => {});
    await until(() => q.get(other.id)?.state === "running");
    saving.took(saving.taking());
    await Bun.sleep(5);
    await q.cancel(other.id);
    go();
    await until(() => q.get(other.id)?.state === "canceled");
    await q.close();
  });

  it("is the end of a job whose target has something of it, and the others are asked after meanwhile", async () => {
    const { q, target, saving } = waiting(new HoldingTarget());
    const jobs = [q.submit(request, () => {}), q.submit(request, () => {})].map(({ id }) => id);
    await until(() => jobs.every((id) => q.get(id)?.state === "running"));
    saving.took(saving.taking());
    await until(() => jobs.every((id) => q.get(id)?.remote !== undefined));
    const [ends, runs] = jobs as [string, string];
    let asked = 0;
    const status = target.status.bind(target);
    target.status = async (job) => {
      if (job.id === runs) asked++;
      return status(job);
    };
    target.end(ends, { state: "passed", exitCode: 0 }, "");
    await until(() => saving.due);
    const before = asked;
    await until(() => asked > before + 3);
    expect([q.get(ends)?.state, target.cleared]).toEqual(["running", []]);
    saving.took(saving.taking());
    await until(() => q.get(ends)?.state === "passed");
    expect(target.cleared).toEqual([ends]);
    await q.close();
  });

  it("is back in the queue when its run left meanwhile, or when it never will be saved", async () => {
    for (const how of ["stops", "gave", "left"]) {
      const { q, target, saving } = waiting();
      const { id } = q.submit({ ...request, background: true, run: "r" }, () => {});
      await until(() => q.get(id)?.state === "running");
      if (how !== "stops") {
        if (how === "gave") {
          saving.close();
          await until(() => q.get(id)?.state === "queued");
        }
        // It only waited.
        q.leave(id);
        await until(() => q.get(id)?.state === "canceled");
        saving.took(saving.taking());
        await Bun.sleep(5);
      } else {
        await q.close();
        await q.abandon();
      }
      expect(q.get(id)).toMatchObject({ state: "canceled", cut: true });
      expect(target.started).toEqual([]);
      if (how !== "stops") await q.close();
    }
  });
});

describe("a target that runs its jobs itself", () => {
  it("starts a workflow job there, follows it to its end, keeps its log and tells its run what it produced", async () => {
    const { q, target } = queue();
    const r = run();
    const job = q.submit(request, r.listen);
    await until(() => r.kinds().includes("started"));
    expect(target.started.map((j) => j.id)).toEqual([job.id]);
    // It was given its recipe, and its run is told where it runs: it runs nothing itself.
    expect(target.started[0]?.steps).toEqual(steps);
    expect(r.last()).toMatchObject({
      event: "started",
      remote: true,
      job: { state: "running", target: "cloud", remote: { id: `run-${job.id}` } },
    });
    target.end(job.id, { state: "passed", exitCode: 0, result: { result: "success", outputs: { a: "1" } } }, "hi\n");
    await until(() => r.kinds().includes("ended"));
    expect(r.last()).toMatchObject({
      event: "ended",
      job: { state: "passed", exitCode: 0 },
      result: { result: "success", outputs: { a: "1" } },
    });
    const ended = q.get(job.id);
    expect(ended?.log).not.toBeNull();
    // Where it ran, from when it started (what `towerline logs` shows meanwhile), then its log there.
    expect(readFileSync(ended?.log as string, "utf8")).toBe(
      `towerline: it runs on \`cloud\`: https://cloud.example/runs/${job.id}; its log comes here when it ends\nhi\n`,
    );
    expect(q.empty()).toBe(true);
    await q.close();
  });

  it("runs as many at once as it has room for, and the next when one ends", async () => {
    const { q, target } = queue(new FakeTarget("cloud", 1));
    const [a, b] = [run(), run()];
    const first = q.submit(request, a.listen);
    const second = q.submit(request, b.listen);
    await until(() => a.kinds().includes("started"));
    expect(b.kinds()).not.toContain("started");
    target.end(first.id, { state: "failed", exitCode: 3 });
    await until(() => b.kinds().includes("started"));
    expect(q.get(first.id)).toMatchObject({ state: "failed", exitCode: 3 });
    target.end(second.id, { state: "passed", exitCode: 0 });
    await until(() => q.empty());
    await q.close();
  });

  it("takes workflow jobs only: a command is its run's, here", () => {
    const { q } = queue();
    const { steps: _, ...command } = request;
    expect(() => q.submit(command, run().listen)).toThrow(
      new Refused("`cloud` doesn't take it: it runs workflow jobs only (`towerline run --job`), not a command"),
    );
    expect(() => new Queue(new Store(":memory:"), { targets: [new FakeTarget("local")] })).toThrow(
      "two targets are called `local`",
    );
    expect(
      () => new Queue(new Store(":memory:"), { targets: [new FakeTarget("cloud"), new FakeTarget("cloud")] }),
    ).toThrow("two targets are called `cloud`");
    expect(q.targets()).toEqual([
      { name: "local", slots: 1, systems: systemsOf(process.platform), labels: [] },
      // How many it runs at once, as a target that runs them itself says.
      { name: "cloud", room: 2 },
    ]);
    const linux = new Queue(new Store(":memory:"), { targets: [new FakeTarget("box", 1, ["linux"])] });
    expect(linux.targets().at(-1)).toEqual({ name: "box", systems: ["linux"], room: 1 });
  });

  it("gives a command that may also run here this machine's slot, never the target's", async () => {
    const { q, target } = queue();
    const { steps: _, ...command } = request;
    const r = run();
    q.submit({ ...command, targets: ["cloud", "local"] }, r.listen);
    await until(() => r.kinds().includes("started"));
    expect(r.last()).toMatchObject({ event: "started", job: { target: "local" } });
    expect(r.last()).not.toHaveProperty("remote");
    expect(target.started).toEqual([]);
    await q.close();
  });

  it("fails a job it couldn't start, saying why, and never asks again", async () => {
    const { q, target } = queue();
    target.startError = new Error("HTTP 401: Bad credentials");
    const r = run();
    const job = q.submit(request, r.listen);
    await until(() => r.kinds().includes("ended"));
    const why = "it couldn't start on `cloud`: HTTP 401: Bad credentials";
    // It ended before it started: its run never hears `started`.
    expect(r.kinds()).toEqual(["queued", "ended"]);
    expect(r.last()).toMatchObject({ event: "ended", job: { state: "failed", exitCode: null }, why });
    expect(readFileSync(q.get(job.id)?.log as string, "utf8")).toBe(`towerline: ${why}\n`);
    expect(target.started).toEqual([]);
    await q.close();
  });

  it("doesn't hold up this machine's jobs while it starts one", async () => {
    const { q, target } = queue();
    let go!: () => void;
    target.hold = new Promise((resolve) => {
      go = resolve;
    });
    const [there, here] = [run(), run()];
    const away = q.submit(request, there.listen);
    q.submit({ ...request, targets: ["local"] }, here.listen);
    await until(() => here.kinds().includes("started"));
    // It holds its room while it starts: it is running already, its run not yet told.
    expect(q.get(away.id)?.state).toBe("running");
    expect(there.kinds()).toEqual(["queued"]);
    go();
    await until(() => there.kinds().includes("started"));
    await q.close();
  });

  it("stops a job there when it is canceled, and ends it canceled (by the newer job) once the target says", async () => {
    const { q, target } = queue();
    const r = run();
    const job = q.submit(request, r.listen);
    await until(() => r.kinds().includes("started"));
    expect((await q.cancel(job.id, "jnewer")).state).toBe("running");
    expect(target.canceled).toEqual([job.id]);
    await until(() => r.kinds().includes("ended"));
    expect(r.last()).toMatchObject({ event: "ended", job: { state: "canceled", replacedBy: "jnewer" } });
    await q.close();
  });

  it("says a cancel that fails there, and keeps following the job", async () => {
    const { q, target } = queue();
    const r = run();
    const job = q.submit(request, r.listen);
    await until(() => r.kinds().includes("started"));
    target.cancelError = new Error("HTTP 500");
    await expect(q.cancel(job.id)).rejects.toThrow("HTTP 500");
    await until(() => errors.length > 0);
    expect(errors).toEqual([`couldn't stop job \`${job.id}\` on \`cloud\`: HTTP 500`]);
    // It ended there all the same: it ends canceled, as it was asked to.
    target.end(job.id, { state: "passed", exitCode: 0 });
    await until(() => r.kinds().includes("ended"));
    expect(q.get(job.id)?.state).toBe("canceled");
    await q.close();
  });

  it("stops one canceled while it started, once it has", async () => {
    const { q, target } = queue();
    let go!: () => void;
    target.hold = new Promise((resolve) => {
      go = resolve;
    });
    const r = run();
    const job = q.submit(request, r.listen);
    await until(() => q.get(job.id)?.state === "running");
    await q.cancel(job.id);
    // Not started there yet: nothing to stop.
    expect(target.canceled).toEqual([]);
    go();
    await until(() => r.kinds().includes("ended"));
    expect(target.canceled).toEqual([job.id]);
    expect(q.get(job.id)?.state).toBe("canceled");
    await q.close();
  });

  it("stops a job whose run left, holding its room until the target says it stopped", async () => {
    const { q, target } = queue(new FakeTarget("cloud", 1));
    const [gone, next] = [run(), run()];
    const job = q.submit(request, gone.listen);
    await until(() => gone.kinds().includes("started"));
    q.submit(request, next.listen);
    target.cancelError = new Error("not yet");
    q.leave(job.id);
    // A second leave (the retry of one) doesn't ask again.
    q.leave(job.id);
    await until(() => target.canceled.length >= 3);
    // Asked again as it is followed, and said once.
    expect(errors).toEqual([`couldn't stop job \`${job.id}\` on \`cloud\`: not yet`]);
    expect(q.get(job.id)?.state).toBe("running");
    expect(next.kinds()).not.toContain("started");
    target.cancelError = undefined;
    await until(() => next.kinds().includes("started"));
    expect(q.get(job.id)?.state).toBe("canceled");
    // Its run left: it hears nothing more.
    expect(gone.kinds()).toEqual(["queued", "started"]);
    await q.close();
  });

  it("says once that a target can't say how a job is doing, and ends one it doesn't know lost", async () => {
    const { q, target } = queue();
    const r = run();
    const job = q.submit(request, r.listen);
    await until(() => r.kinds().includes("started"));
    target.statusError = new Error("timed out");
    await until(() => errors.length > 0);
    await Bun.sleep(20);
    expect(errors).toEqual([`couldn't ask \`cloud\` how job \`${job.id}\` is doing: timed out`]);
    target.statusError = undefined;
    target.logsError = new Error("gone");
    target.forget(job.id);
    await until(() => r.kinds().includes("ended"));
    expect(q.get(job.id)?.state).toBe("lost");
    expect(errors.at(-1)).toBe(`couldn't read the log of job \`${job.id}\` on \`cloud\`: gone`);
    await q.close();
  });

  it("gives a target a while to answer, then asks again", async () => {
    const { q, target } = queue(new FakeTarget(), new Store(":memory:"), 20);
    const r = run();
    const job = q.submit(request, r.listen);
    await until(() => r.kinds().includes("started"));
    let go!: () => void;
    target.statusHold = new Promise((resolve) => {
      go = resolve;
    });
    await until(() => errors.length > 0);
    expect(errors).toEqual([
      `couldn't ask \`cloud\` how job \`${job.id}\` is doing: \`cloud\` didn't answer in 0.02 s`,
    ]);
    target.end(job.id, { state: "passed", exitCode: 0 });
    target.statusHold = undefined;
    go();
    await until(() => r.kinds().includes("ended"));
    await q.close();
  });

  it("ends a job whose log doesn't come, saying so", async () => {
    const { q, target } = queue(new FakeTarget(), new Store(":memory:"), 20);
    const r = run();
    const job = q.submit(request, r.listen);
    await until(() => r.kinds().includes("started"));
    target.logsHold = new Promise(() => {});
    target.end(job.id, { state: "passed", exitCode: 0 });
    await until(() => r.kinds().includes("ended"));
    expect(errors).toEqual([
      `couldn't read the log of job \`${job.id}\` on \`cloud\`: \`cloud\` didn't answer in 0.02 s`,
    ]);
    await q.close();
  });

  it("asks again to stop what ran there as the agent stops, and says when it couldn't", async () => {
    const { q, target } = queue();
    const [a, b] = [run(), run()];
    const first = q.submit(request, a.listen);
    const second = q.submit(request, b.listen);
    await until(() => a.kinds().includes("started") && b.kinds().includes("started"));
    await q.close();
    target.cancelError = new Error("HTTP 502");
    setTimeout(() => {
      target.cancelError = undefined;
    }, 1200);
    const ended = await q.abandon(3000);
    expect(ended.map((j) => j.state)).toEqual(["lost", "lost"]);
    // Each asked until it stopped: once failing, then again once the target answered.
    expect(target.canceled.filter((id) => id === first.id).length).toBeGreaterThanOrEqual(2);
    expect(target.canceled.filter((id) => id === second.id).length).toBeGreaterThanOrEqual(2);
    expect(errors).toEqual([]);
  });

  it("lets a target let go of what it held for a job no one will follow", async () => {
    const { q, target } = queue();
    const abandoned: string[] = [];
    Object.assign(target, {
      abandon: async (job: Job) => {
        abandoned.push(job.id);
      },
    });
    const r = run();
    const job = q.submit(request, r.listen);
    await until(() => r.kinds().includes("started"));
    await q.close();
    await q.abandon(1000);
    expect(abandoned).toEqual([job.id]);
    expect(target.canceled).toEqual([]);
  });

  it("gives up stopping one there once its time is up", async () => {
    const { q, target } = queue();
    const r = run();
    const job = q.submit(request, r.listen);
    await until(() => r.kinds().includes("started"));
    await q.close();
    target.cancelError = new Error("HTTP 502");
    await q.abandon(500);
    expect(errors).toEqual([`couldn't stop job \`${job.id}\` on \`cloud\`, which may run it still: HTTP 502`]);
  });

  it("refuses to keep where a job runs once it isn't running", () => {
    const store = new Store(":memory:");
    const job = store.add(request);
    expect(() => store.setRemote(job.id, { id: "r" })).toThrow(`job \`${job.id}\` is queued: it runs nowhere now`);
    expect(() => store.setRemote("nope", { id: "r" })).toThrow("no job `nope`");
  });

  it("ends lost a job whose target didn't say where it runs, stopping nothing", async () => {
    const { q, target } = queue();
    target.saysWhere = false;
    const r = run();
    const job = q.submit(request, r.listen);
    await until(() => r.kinds().includes("ended"));
    expect(q.get(job.id)?.state).toBe("lost");
    expect(errors).toEqual([`couldn't keep where job \`${job.id}\` runs: \`cloud\` didn't say where it runs`]);
    expect(target.canceled).toEqual([]);
    await q.close();
  });

  it("takes no end from a run: the target says it", async () => {
    const { q } = queue();
    const r = run();
    const job = q.submit(request, r.listen);
    await until(() => r.kinds().includes("started"));
    const token = (r.events[0] as { token: string }).token;
    expect(() => q.end(job.id, 0, token)).toThrow(
      new MoveRefused(`job \`${job.id}\` runs on \`cloud\`, which says how it ends`),
    );
    await q.close();
  });

  it("stops there what was running when the agent stopped: no run is left to hear it", async () => {
    const path = join(dir, "state.db");
    const first = queue(new FakeTarget(), new Store(path));
    const r = run();
    const job = first.q.submit(request, r.listen);
    await until(() => r.kinds().includes("started"));
    await first.q.close();
    const target = new FakeTarget();
    const again = queue(target, new Store(path));
    expect(again.q.recover().map((j) => [j.id, j.state])).toEqual([[job.id, "lost"]]);
    await until(() => target.canceled.length > 0);
    expect(target.canceled).toEqual([job.id]);
    expect(existsSync(path)).toBe(true);
    await again.q.close();
  });
});

describe("a job on a cloud whose agent goes away", () => {
  const ok = { state: "passed" as const, exitCode: 0, result: { result: "success", outputs: { a: "1" } } };
  const tokenOf = (r: ReturnType<typeof run>) => (r.events[0] as { token: string }).token;

  /** A job that ran as its agent stopped, and the queue of the next agent: both with the same provider. */
  async function restarted(change: Partial<JobRequest> = {}, target = new LastingTarget()) {
    const path = join(dir, `${crypto.randomUUID()}.db`);
    const first = queue(target, new Store(path));
    const before = run();
    const job = first.q.submit({ ...request, background: true, ...change }, before.listen);
    await until(() => first.q.get(job.id)?.remote !== undefined);
    await first.q.close();
    expect(await first.q.abandon()).toEqual([]);
    const { q } = queue(target, new Store(path));
    expect(q.recover()).toEqual([]);
    return { q, target, id: job.id, token: tokenOf(before) };
  }

  it("goes on: the next agent follows it, and its run takes it back and hears its end", async () => {
    const { q, target, id, token } = await restarted();
    expect(target.canceled).toEqual([]);
    expect(target.followed).toEqual([id]);
    const r = run();
    expect(q.take(id, token, r.listen)).toMatchObject({ id, state: "running" });
    expect(r.events).toEqual([expect.objectContaining({ event: "started", remote: true })]);
    target.end(id, ok, "hi\n");
    await until(() => r.kinds().includes("ended"));
    expect(r.last()).toMatchObject({ event: "ended", job: { state: "passed" }, result: ok.result });
    expect(readFileSync(q.get(id)?.log as string, "utf8")).toEndWith("hi\n");
    expect(q.empty()).toBe(true);
    await q.close();
  });

  it("is followed to its end with no run there, which hears it when it comes later", async () => {
    const { q, target, id, token } = await restarted();
    q.unheld();
    target.end(id, ok, "hi\n");
    await until(() => q.get(id)?.state === "passed");
    const r = run();
    q.take(id, token, r.listen);
    expect(r.kinds()).toEqual(["started", "ended"]);
    expect(r.last()).toMatchObject({ job: { state: "passed" }, result: ok.result });
    expect(q.empty()).toBe(true);
    await q.close();
  });

  it("is only its own run's to take back", async () => {
    const { q, id, token } = await restarted();
    expect(() => q.take(id, "another", () => {})).toThrow(
      new NotYours(`only the run of job \`${id}\` can take it back`),
    );
    expect(() => q.take("nope", token, () => {})).toThrow(new MoveRefused("no job `nope`"));
    await q.close();
    expect(() => q.take(id, token, () => {})).toThrow(Refused);
  });

  it("is stopped there when it was a terminal's, and no one came for it", async () => {
    const { q, target, id } = await restarted({ background: false });
    expect(target.canceled).toEqual([]);
    q.unheld();
    expect(target.canceled).toEqual([id]);
    await until(() => q.get(id)?.state === "canceled");
    expect(q.empty()).toBe(true);
    await q.close();
  });

  it("is stopped a moment after its run left it, though the runs from before are let go of meanwhile", async () => {
    const target = new LastingTarget();
    const { q } = queue(target, undefined, undefined, 20);
    const r = run();
    const { id } = q.submit({ ...request, background: true }, r.listen);
    await until(() => q.get(id)?.remote !== undefined);
    q.leave(id);
    q.unheld();
    expect(target.canceled).toEqual([]);
    await until(() => q.get(id)?.state === "canceled");
    expect(target.canceled).toEqual([id]);
    await q.close();
  });

  /** Whom a standby stands in for. */
  const router = { name: "mac", system: "macos", arch: "arm64", slots: 2, containers: false, labels: [] };

  it("goes on to its end on a standby, where nobody stops a run by hand", async () => {
    const target = new LastingTarget();
    const { q } = queue(target, undefined, undefined, 5, router);
    const { id } = q.submit({ ...request, background: true }, run().listen);
    await until(() => q.get(id)?.remote !== undefined);
    q.leave(id);
    await Bun.sleep(40);
    expect([q.get(id)?.state, target.canceled]).toEqual(["running", []]);
    target.end(id, { state: "passed", exitCode: 0 });
    await until(() => q.get(id)?.state === "passed");
    await q.close();
  });

  it("goes on there as well when its cloud was only being asked for it, or that wasn't saved yet", async () => {
    const target = new LastingTarget();
    let goOn = () => {};
    target.hold = new Promise((resolve) => {
      goOn = resolve;
    });
    const saving = new Saving();
    const { q } = queue(target, undefined, undefined, 5, router, () => saving.saved());
    const { id } = q.submit({ ...request, background: true }, run().listen);
    await until(() => q.get(id)?.state === "running");
    const other = q.submit({ ...request, background: true }, run().listen);
    await until(() => q.get(other.id)?.state === "running");
    q.leave(other.id);
    saving.took(saving.taking());
    await Bun.sleep(5);
    q.leave(id);
    goOn();
    await until(() => [id, other.id].every((its) => q.get(its)?.remote !== undefined));
    await Bun.sleep(20);
    expect([q.get(id)?.state, q.get(other.id)?.state, target.canceled]).toEqual(["running", "running", []]);
    target.end(id, { state: "passed", exitCode: 0 });
    await until(() => q.get(id)?.state === "passed");
    await q.close();
  });

  it("only waited, for whoever goes on with its run there, when its cloud refuses it after that", async () => {
    for (const how of ["as it is asked", "as it waits for a machine"]) {
      const target = new LastingTarget();
      let goOn = () => {};
      if (how === "as it is asked") {
        target.startError = new StartRefused("no more boxes");
        target.hold = new Promise((resolve) => {
          goOn = resolve;
        });
      } else target.waits = true;
      const { q } = queue(target, undefined, undefined, 5, router);
      const { id } = q.submit({ ...request, background: true }, run().listen);
      await until(() => q.get(id)?.state === "running" && (target.startError ?? q.get(id)?.remote) !== undefined);
      q.leave(id);
      goOn();
      if (target.waits) target.refuse(id, new StartRefused("no more minutes"));
      await until(how, () => q.get(id)?.state === "canceled");
      expect([q.get(id)?.cut, q.get(id)?.why, target.canceled]).toEqual([true, undefined, []]);
      await q.close();
    }
  });

  it("has its whole moment again after its run came back and left once more", async () => {
    const target = new LastingTarget();
    const { q } = queue(target, undefined, undefined, 60);
    const r = run();
    const { id } = q.submit({ ...request, background: true }, r.listen);
    await until(() => q.get(id)?.remote !== undefined);
    q.leave(id);
    await Bun.sleep(40);
    q.take(id, tokenOf(r), () => {});
    q.leave(id);
    // Past the first one's end, not the second's.
    await Bun.sleep(35);
    expect(target.canceled).toEqual([]);
    await until(() => q.get(id)?.state === "canceled");
    await q.close();
  });

  it("stays a terminal's that took it back in time", async () => {
    const { q, target, id, token } = await restarted({ background: false });
    q.take(id, token, () => {});
    q.unheld();
    expect(target.canceled).toEqual([]);
    // As ever, its run that leaves has it stopped.
    q.leave(id);
    await until(() => q.get(id)?.state === "canceled");
    await q.close();
  });

  it("tells its run that it waits for a machine there still, then that it has one", async () => {
    const target = new LastingTarget();
    target.waits = true;
    const { q, id, token } = await restarted({}, target);
    const r = run();
    q.take(id, token, r.listen);
    expect(r.events).toEqual([
      { event: "waiting", ahead: [], asked: { target: "cloud", url: `https://cloud.example/runs/${id}` } },
    ]);
    target.machine(id);
    await until(() => r.kinds().includes("started"));
    expect(q.get(id)?.remote).toEqual({ id: `run-${id}`, url: `https://cloud.example/runs/${id}` });
    await q.close();
  });

  it("goes back in the queue when its provider turns it down, for a run that is there; else it fails, saying so", async () => {
    const target = new LastingTarget();
    target.waits = true;
    const refused = new StartRefused("no more minutes");
    const held = await restarted({}, target);
    const r = run();
    held.q.take(held.id, held.token, r.listen);
    target.refuse(held.id, refused);
    await until(() => held.q.get(held.id)?.state === "queued");
    await held.q.cancel(held.id);
    await held.q.close();
    const alone = await restarted({}, target);
    target.refuse(alone.id, refused);
    await until(() => alone.q.get(alone.id)?.state === "failed");
    // Its run that comes then hears only why: it never started.
    const late = run();
    alone.q.take(alone.id, alone.token, late.listen);
    expect(late.events).toEqual([
      expect.objectContaining({ event: "ended", why: expect.stringContaining("no more minutes") }),
    ]);
    await alone.q.close();
  });

  it("is told to its run as canceled when it was meanwhile", async () => {
    const { q, target, id, token } = await restarted();
    target.cancelError = new Error("HTTP 502");
    await expect(q.cancel(id)).rejects.toThrow("HTTP 502");
    const r = run();
    q.take(id, token, r.listen);
    expect(r.kinds()).toEqual(["started", "cancel"]);
    await q.close();
    // Only this agent knows that it was asked to stop: it isn't left to go on.
    target.cancelError = undefined;
    expect((await q.abandon()).map((j) => j.state)).toEqual(["lost"]);
  });

  it("is told to its run as canceled too when it still waited for a machine", async () => {
    const target = new LastingTarget();
    target.waits = true;
    const { q, id, token } = await restarted({}, target);
    target.cancelError = new Error("HTTP 502");
    await expect(q.cancel(id)).rejects.toThrow("HTTP 502");
    const r = run();
    q.take(id, token, r.listen);
    expect(r.kinds()).toEqual(["started", "cancel"]);
    target.end(id, { state: "canceled", exitCode: null });
    await until(() => r.kinds().includes("ended"));
    expect(r.last()).toMatchObject({ job: { state: "canceled" } });
    await q.close();
  });

  it("keeps its log here when its provider turns it down and it runs on this machine", async () => {
    for (const keepLog of [true, false]) {
      const target = new LastingTarget();
      target.waits = true;
      const { q, id, token } = await restarted({ targets: ["cloud", "local"], keepLog }, target);
      const r = run();
      q.take(id, token, r.listen, keepLog);
      target.refuse(id, new StartRefused("no more minutes"));
      await until(() => r.kinds().includes("started"));
      const job = q.get(id);
      expect([job?.target, job?.log !== null]).toEqual(["local", keepLog]);
      q.end(id, 0, token);
      await q.close();
    }
  });

  it("leaves nothing of a job there whose start ended as the agent stopped", async () => {
    const target = new LastingTarget();
    const { q } = queue(target);
    const { promise, resolve } = Promise.withResolvers<void>();
    target.hold = promise;
    q.recover();
    const job = q.submit(request, () => {});
    await until(() => q.get(job.id)?.state === "running");
    await q.close();
    expect((await q.abandon()).map((j) => j.state)).toEqual(["lost"]);
    expect(target.let).toEqual([]);
    resolve();
    await until(() => target.let.length > 0);
    expect([target.let, target.canceled]).toEqual([[job.id], [job.id]]);
  });

  it("keeps nothing of what a job gave past 1 MB", async () => {
    const { q, target, id, token } = await restarted();
    target.end(id, { ...ok, result: { result: "success", outputs: { a: "x".repeat(1_000_001) } } }, "");
    await until(() => q.get(id)?.state === "passed");
    const r = run();
    q.take(id, token, r.listen);
    expect(r.last()).not.toHaveProperty("result");
    await q.close();
  });

  it("isn't followed when where it runs isn't known, nor on a target that can't: it is lost, as a job here", async () => {
    const path = join(dir, "state.db");
    const store = new Store(path);
    const started = (targets: string[], token: string) => {
      const job = store.add({ ...request, targets, background: true }, token);
      store.start(job.id, targets[0] as string);
      return job.id;
    };
    const [nowhere, here, other] = [started(["cloud"], "a"), started(["local"], "b"), started(["old"], "c")];
    store.setRemote(other, { id: "run-1" });
    const waiting = store.add({ ...request, background: true }, "d").id;
    store.close();
    const cloud = new LastingTarget();
    const q = new Queue(new Store(path), { targets: [cloud, new FakeTarget("old")], followMs: 2, logs: dir });
    expect(q.recover().map((j) => [j.id, j.state])).toEqual([
      [nowhere, "lost"],
      [here, "lost"],
      [other, "lost"],
      [waiting, "canceled"],
    ]);
    expect(cloud.followed).toEqual([]);
    // One that may have run on a cloud isn't queued again by its run; one that never did, or that ran here, is.
    const r = run();
    q.take(nowhere, "a", r.listen);
    expect(r.last()).toMatchObject({ event: "ended", job: { state: "lost" } });
    expect(() => q.take(here, "b", () => {})).toThrow(
      new MoveRefused(`job \`${here}\` is lost: nothing runs it elsewhere`),
    );
    expect(() => q.take(waiting, "d", () => {})).toThrow(MoveRefused);
    await q.close();
  });
});

describe("the result line", () => {
  const line = (said: object) => `towerline-result: ${JSON.stringify(said)}`;

  it("is read from the end of a log, past GitHub's timestamps, its byte-order mark and the command that printed it", () => {
    const log = [
      '﻿2026-12-16T10:00:00.0000000Z ##[group]Run echo "towerline-result: $(jq …)"',
      `2026-12-16T10:00:01.1234567Z ${line({ v: 1, exitCode: 0, result: "success", outputs: { n: "2" } })}`,
      "2026-12-16T10:00:02.0000000Z Cleaning up",
    ].join("\n");
    expect(resultIn(log)).toEqual({ exitCode: 0, result: { result: "success", outputs: { n: "2" } } });
    expect(resultIn(`﻿${line({ v: 1, exitCode: 4 })}\r\n`)).toEqual({ exitCode: 4 });
  });

  it("is looked for among the last places that have its words, however long the log", () => {
    const said = `${line({ v: 1, exitCode: 0 })}\n`;
    expect(resultIn(`${said}${"\n".repeat(200_000)}`)).toEqual({ exitCode: 0 });
    // Words of it within a line are none, nor is a line that doesn't read.
    expect(resultIn(`${said}see ${line({ v: 1, exitCode: 1 })}\n${"towerline-result: ".repeat(10)}`)).toEqual({
      exitCode: 0,
    });
    expect(resultIn(`${said}${"towerline-result: x\n".repeat(999)}`)).toEqual({ exitCode: 0 });
    expect(resultIn(`${said}${"towerline-result: x\n".repeat(1_000)}`)).toBeUndefined();
  });

  it("is only one of its version, whose result is what the steps write", () => {
    expect(resultIn(line({ v: 2, exitCode: 0 }))).toBeUndefined();
    expect(resultIn(line({ exitCode: 0 }))).toBeUndefined();
    expect(resultIn("towerline-result: null")).toBeUndefined();
    expect(resultIn("nothing here")).toBeUndefined();
    expect(resultIn("towerline-result: {cut")).toBeUndefined();
    // A result without its exit code isn't the steps': they never ran.
    expect(resultIn(line({ v: 1, exitCode: null, result: "success", outputs: {} }))).toEqual({ exitCode: null });
    expect(resultIn(line({ v: 1, exitCode: 1, result: "success", outputs: { n: 2 } }))).toEqual({ exitCode: 1 });
  });
});
