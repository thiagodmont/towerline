import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Event } from "../src/api.ts";
import { keptOf, Pack } from "../src/files.ts";
import { LOGS_CAP } from "../src/logs.ts";
import { type JobRequest, NotNow, type Packed, StartRefused, type Target } from "../src/model.ts";
import { NotYours, Queue, Refused } from "../src/queue.ts";
import { MoveRefused, Store } from "../src/store.ts";
import { FakeTarget } from "./fixtures/target.ts";
import { until } from "./until.ts";

const request: JobRequest = { project: "web", name: "e2e", command: ["pnpm", "e2e"], weight: 1, targets: ["local"] };

/** A run: what it was told. */
function run() {
  const events: Event[] = [];
  return {
    events,
    listen: (e: Event) => void events.push(e),
    kinds: () => events.map((e) => e.event),
    /** The token its job's queued event gave it. */
    token: () => (events[0] as { token: string }).token,
  };
}

function queue(slots = 1) {
  return new Queue(new Store(":memory:"), { slots });
}

describe("jobs that take no slot (weight 0)", () => {
  it("start past the line and say they wait behind no one in it, nor is anyone told to wait behind them", async () => {
    const q = queue(1);
    const [holder, waiting, tiny, next] = [run(), run(), run(), run()];
    q.submit(request, holder.listen);
    await q.idle();
    q.submit(request, waiting.listen);
    q.submit({ ...request, weight: 0 }, tiny.listen);
    expect(tiny.events[0]).toMatchObject({ event: "queued", ahead: [] });
    await q.idle();
    expect(tiny.kinds()).toEqual(["queued", "started"]);
    expect(waiting.kinds()).toEqual(["queued"]);
    q.submit(request, next.listen);
    expect((next.events[0] as { ahead: unknown[] }).ahead).toHaveLength(2);
    // With no slots left, one that waits for a lock would never start.
    q.submit({ ...request, weight: 0, locks: ["db"] }, run().listen);
    await q.idle();
    const stuck = q.submit({ ...request, weight: 0, locks: ["db"] }, run().listen);
    expect(q.stranded(0).map((job) => job.id)).toContain(stuck.id);
    expect(q.stranded(1)).toEqual([]);
  });
});

describe("replacing older runs", () => {
  const onBranch = { ...request, branch: "fix/login", repo: "https://github.com/acme/web.git" };

  it("cancels the older jobs of its project, name and branch that wait, saying which job replaced them", async () => {
    const q = queue(1);
    const [holder, older, other, newer] = [run(), run(), run(), run()];
    const held = q.submit({ ...onBranch, name: "slot" }, holder.listen);
    await q.idle();
    const old = q.submit(onBranch, older.listen);
    const elsewhere = q.submit({ ...onBranch, branch: "main" }, other.listen);
    const otherRepo = q.submit({ ...onBranch, repo: "https://github.com/other/web.git" }, run().listen);
    const kept = q.submit(request, run().listen);
    const next = q.submit({ ...onBranch, replace: "queued" }, newer.listen);
    expect(older.events.at(-1)).toMatchObject({ event: "canceled", job: { id: old.id, replacedBy: next.id } });
    expect(q.get(old.id)).toMatchObject({ state: "canceled", replacedBy: next.id });
    // Another branch, or none, is left as it is; the newer one waits behind those, not the one it replaced.
    expect(q.get(elsewhere.id)?.state).toBe("queued");
    expect(q.get(otherRepo.id)?.state).toBe("queued");
    expect(q.get(kept.id)?.state).toBe("queued");
    expect(newer.events[0]).toMatchObject({ event: "queued" });
    expect((newer.events[0] as { ahead: { id: string }[] }).ahead.map((a) => a.id)).toEqual([
      held.id,
      elsewhere.id,
      otherRepo.id,
      kept.id,
    ]);
  });

  it("leaves a running one alone, unless asked to replace those too: then its run is told to stop", async () => {
    const q = queue(1);
    const first = run();
    const running = q.submit(onBranch, first.listen);
    await q.idle();
    q.submit({ ...onBranch, replace: "queued" }, run().listen);
    expect(q.get(running.id)?.state).toBe("running");
    const third = q.submit({ ...onBranch, replace: "running" }, run().listen);
    await q.idle();
    expect(first.events.at(-1)).toEqual({ event: "cancel", replacedBy: third.id });
    const ended = q.end(running.id, 143, first.token());
    expect(ended).toMatchObject({ state: "canceled", replacedBy: third.id, exitCode: 143 });
  });

  it("replaces nothing for a job without a branch, and says what fails to cancel one without refusing the newer", async () => {
    const q = queue(1);
    const a = run();
    const first = q.submit(request, a.listen);
    await q.idle();
    q.submit(request, run().listen);
    const second = q.submit({ ...request, replace: "running" }, run().listen);
    expect(q.get(first.id)?.state).toBe("running");
    // Nor without a repository: two folders of one name may be two of them.
    const noRepo = { ...request, branch: "b" };
    const waiting = q.submit(noRepo, run().listen);
    q.submit({ ...noRepo, replace: "queued" }, run().listen);
    expect(q.get(waiting.id)?.state).toBe("queued");
    const said: unknown[] = [];
    const failing = new Queue(new Store(":memory:"), { slots: 1, onError: (e) => void said.push(e) });
    const blocker = failing.submit(onBranch, run().listen);
    await failing.idle();
    const cancel = failing.cancel.bind(failing);
    failing.cancel = async () => {
      throw new Error("no");
    };
    failing.submit({ ...onBranch, replace: "running" }, run().listen);
    await until(() => said.length > 0);
    expect(said).toEqual([new Error("no")]);
    failing.cancel = cancel;
    expect(failing.get(blocker.id)?.state).toBe("running");
    expect(q.get(second.id)?.state).toBe("queued");
  });

  it("takes the newer job back when the jobs it replaces can't be read", () => {
    const store = new Store(":memory:");
    const q = new Queue(store, { slots: 1 });
    const list = store.list.bind(store);
    store.list = () => {
      throw new Error("disk");
    };
    const newer = run();
    expect(() => q.submit({ ...onBranch, replace: "queued" }, newer.listen)).toThrow("disk");
    store.list = list;
    expect(newer.events).toEqual([]);
    expect(q.list().map((j) => j.state)).toEqual(["canceled"]);
  });

  it("forgets a replaced running job whose run went away: it is lost, not replaced", async () => {
    const q = queue(1);
    const first = run();
    const running = q.submit(onBranch, first.listen);
    await q.idle();
    q.submit({ ...onBranch, replace: "running" }, run().listen);
    q.leave(running.id);
    expect(q.get(running.id)).toMatchObject({ state: "lost" });
    expect(q.get(running.id)).not.toHaveProperty("replacedBy");
  });
});

describe("locks", () => {
  it("starts a job once no running job holds its lock, telling its run which lock it waits for and who has it", async () => {
    const q = queue(2);
    const holder = run();
    const first = q.submit({ ...request, name: "database", locks: ["monoban:db"] }, holder.listen);
    await q.idle();
    expect(holder.kinds()).toEqual(["queued", "started"]);
    expect(q.get(first.id)?.locks).toEqual(["monoban:db"]);
    const waiter = run();
    const second = q.submit({ ...request, name: "e2e", locks: ["port:18787", "monoban:db"] }, waiter.listen);
    // Sorted, each once.
    expect(second.locks).toEqual(["monoban:db", "port:18787"]);
    const free = run();
    q.submit({ ...request, name: "check" }, free.listen);
    await q.idle();
    const by = { id: first.id, project: "web", name: "database", state: "running" };
    expect(waiter.events[0]).toMatchObject({ event: "queued", lock: { name: "monoban:db", by } });
    expect(waiter.kinds()).not.toContain("started");
    // One that needs none of its locks runs meanwhile: the one waiting for a lock holds no slot.
    expect(free.kinds()).toEqual(["queued", "started"]);
    expect(waiter.events.at(-1)).toMatchObject({ event: "waiting", lock: { name: "monoban:db", by } });
    q.end(first.id, 0, holder.token());
    await q.idle();
    expect(waiter.kinds().at(-1)).toBe("started");
  });

  it("tells a run when the lock it waits for passes to another job", async () => {
    const q = queue(2);
    const a = run();
    const held = q.submit({ ...request, locks: ["db"] }, a.listen);
    await q.idle();
    const b = run();
    const reserved = q.submit({ ...request, locks: ["db"], weight: 2 }, b.listen);
    const c = run();
    q.submit({ ...request, locks: ["db"] }, c.listen);
    await q.idle();
    expect(c.events[0]).toMatchObject({ lock: { name: "db", by: { id: held.id, state: "running" } } });
    // `held` ends: `reserved` has the lock, but waits for both slots no longer, and starts; `c` waits behind it.
    q.end(held.id, 0, a.token());
    await q.idle();
    expect(b.kinds()).toEqual(["queued", "started"]);
    expect(c.events.at(-1)).toMatchObject({
      event: "waiting",
      lock: { name: "db", by: { id: reserved.id, state: "running" } },
    });
  });

  it("refuses a lock with a name it can't be, or too many", () => {
    const q = queue();
    expect(() => q.submit({ ...request, locks: ["-db"] }, run().listen)).toThrow(Refused);
    expect(() => q.submit({ ...request, locks: ["a b"] }, run().listen)).toThrow("not `a b`");
    expect(() => q.submit({ ...request, locks: ["x".repeat(65)] }, run().listen)).toThrow(Refused);
    const many = Array.from({ length: 17 }, (_, i) => `l${i}`);
    expect(() => q.submit({ ...request, locks: many }, run().listen)).toThrow("at most 16 locks");
    expect(q.submit({ ...request, locks: ["x".repeat(64), "a.b_c-d:e/f@g+h"] }, run().listen).locks).toHaveLength(2);
    // The limit is on names: one named many times is one.
    expect(q.submit({ ...request, locks: Array(17).fill("db") }, run().listen).locks).toEqual(["db"]);
  });

  it("says a running job it replaces holds the lock until it has stopped", async () => {
    const q = queue(2);
    const onBranch = { ...request, branch: "b", repo: "https://github.com/acme/web.git", locks: ["db"] };
    const older = run();
    const old = q.submit(onBranch, older.listen);
    await q.idle();
    const newer = run();
    q.submit({ ...onBranch, replace: "running" }, newer.listen);
    expect(newer.events[0]).toMatchObject({
      event: "queued",
      lock: { name: "db", by: { id: old.id, state: "running" } },
    });
    expect(older.events.at(-1)).toMatchObject({ event: "cancel" });
    q.end(old.id, 143, older.token());
    await q.idle();
    expect(newer.kinds().at(-1)).toBe("started");
  });
});

describe("a target that runs its jobs itself", () => {
  const its: JobRequest = {
    ...request,
    targets: ["cloud"],
    commit: "a".repeat(40),
    repo: "https://example.com/acme/web.git",
    steps: { spec: {}, runsOn: ["ubuntu-latest"], pushed: true },
  };
  const there = (): { target: FakeTarget & Pick<Target, "off">; q: Queue } => {
    const target: FakeTarget & Pick<Target, "off"> = new FakeTarget("cloud");
    return { target, q: new Queue(new Store(":memory:"), { targets: [target], followMs: 60_000 }) };
  };

  it("starts none of the jobs that wait for it while this machine's settings turn it off", async () => {
    const { target, q } = there();
    let off = false;
    target.off = () => off;
    q.submit(its, () => {});
    // Before the pass that would have started it.
    off = true;
    await q.idle();
    expect(target.started).toEqual([]);
    expect(q.list("queued")).toHaveLength(1);
    off = false;
    q.look();
    await q.idle();
    expect(q.list("running")).toHaveLength(1);
    await q.close();
  });

  it("is asked after a few of its jobs at a time, and holds up no other target that way", async () => {
    const store = new Store(":memory:");
    const [many, other] = [new FakeTarget("cloud", 100), new FakeTarget("other", 1)];
    const q = new Queue(store, { targets: [many, other], followMs: 5 });
    let [asking, most] = [0, 0];
    const asked = new Set<string>();
    let answers = Promise.withResolvers<void>();
    const status = many.status.bind(many);
    many.status = async (job) => {
      asked.add(job.id);
      most = Math.max(most, ++asking);
      await answers.promise;
      asking--;
      return status(job);
    };
    const ids = Array.from({ length: 40 }, () => q.submit(its, () => {}).id);
    const quick = q.submit({ ...its, targets: ["other"] }, () => {}).id;
    await until("some to be asked after", () => asking > 0);
    await Bun.sleep(30);
    expect([most, asked.size]).toEqual([16, 16]);
    // The other's ends while this one keeps all waiting.
    other.end(quick, { state: "passed", exitCode: 0 });
    await until("the other's to end", () => q.get(quick)?.state === "passed");
    // One that ended meanwhile isn't asked after in its turn; and what fails for one says nothing of those after it.
    const last = ids.at(-1) as string;
    store.end(last, "passed", 0);
    answers.resolve();
    await until("the rest to be asked after", () => asked.size === 39);
    expect([most, asked.has(last)]).toEqual([16, false]);
    answers = Promise.withResolvers();
    answers.resolve();
    await q.close();
  });

  it("is asked after no more of its jobs once the agent stops", async () => {
    const store = new Store(":memory:");
    const target = new FakeTarget("cloud", 100);
    const errors: unknown[] = [];
    const q = new Queue(store, { targets: [target], followMs: 5, onError: (error) => void errors.push(error) });
    const answers = Promise.withResolvers<void>();
    let asked = 0;
    target.status = async () => {
      asked++;
      await answers.promise;
      return { state: "running" };
    };
    for (let i = 0; i < 40; i++) q.submit(its, () => {});
    await until("some to be asked after", () => asked > 0);
    await q.close();
    store.close();
    answers.resolve();
    await Bun.sleep(30);
    expect([asked, errors]).toEqual([16, []]);
  });

  it("ends a job at once when it says so while the job is still being started", async () => {
    const { target, q } = there();
    const start = target.start.bind(target);
    const told = Promise.withResolvers<void>();
    target.start = async (job) => {
      const started = await start(job);
      target.end(job.id, { state: "passed", exitCode: 0 });
      q.ended(job.id).then(told.resolve, told.reject);
      return started;
    };
    const { id } = q.submit(its, () => {});
    await q.idle();
    await told.promise;
    expect(q.get(id)?.state).toBe("passed");
    await q.close();
  });

  describe("keeps the files it left there", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "tl-queue-files-"));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    /** A job that ended there, its files `packed`: its end, its log here, and whether they were kept before its run heard. */
    async function ended(packed: Packed, { cancel }: { cancel?: "before" | "meanwhile" } = {}) {
      const target: FakeTarget & Pick<Target, "files"> = new FakeTarget("cloud");
      target.files = (job) => {
        if (cancel === "meanwhile") void q.cancel(job.id);
        return packed;
      };
      const [files, logs] = [join(dir, "files"), join(dir, "logs")];
      mkdirSync(logs, { recursive: true });
      const q = new Queue(new Store(":memory:"), {
        targets: [target],
        followMs: 60_000,
        logs,
        files,
      });
      let atItsEnd: unknown;
      const { id } = q.submit({ ...its, keepLog: true }, (event) => {
        if (event.event === "ended") atItsEnd = keptOf(files, event.job.id);
      });
      await q.idle();
      if (cancel === "before") await q.cancel(id);
      target.end(id, { state: "failed", exitCode: 1 });
      await q.ended(id);
      const log = readFileSync(q.get(id)?.log as string, "utf8");
      const state = q.get(id)?.state;
      await q.close();
      return { id, state, log, atItsEnd, kept: keptOf(files, id) };
    }
    const packed = async () => {
      const pack = join(dir, "pack");
      rmSync(pack, { force: true });
      writeFileSync(join(dir, "report"), "why");
      const made = await Pack.create(pack);
      await made.add("a", [{ from: join(dir, "report"), as: "a/report", size: statSync(join(dir, "report")).size }]);
      await made.close();
      return { pack };
    };

    it("before its run hears of its end, saying so in its log", async () => {
      const { id, state, log, atItsEnd, kept } = await ended(await packed());
      expect(state).toBe("failed");
      expect(kept).toEqual({ files: 1, bytes: 3, left: 0 });
      expect(atItsEnd).toEqual(kept);
      expect(log).toEndWith(`towerline: kept 1 file, 3 B: \`towerline files ${id}\` says where\n`);
      expect(existsSync(join(dir, "pack"))).toBe(false);
    });

    it("unless they couldn't be brought, which its log says and changes nothing else", async () => {
      const { state, log, kept } = await ended({ why: "`instabox pull` failed: cut" });
      expect([state, kept]).toEqual(["failed", undefined]);
      expect(log).toEndWith("towerline: its files couldn't be kept: `instabox pull` failed: cut\n");
    });

    it("but none of a job that was canceled, before it ended or as they are kept", async () => {
      for (const cancel of ["before", "meanwhile"] as const) {
        const { state, kept, log } = await ended(await packed(), { cancel });
        expect([cancel, state, kept]).toEqual([cancel, "canceled", undefined]);
        expect(log).not.toContain("files");
      }
      // Why they couldn't be brought is of no matter then.
      const why = await ended({ why: "it was canceled" }, { cancel: "before" });
      expect(why.state).toBe("canceled");
      expect(why.log).not.toContain("files");
    });
  });
});

describe("a target that refuses a start", () => {
  const there = {
    ...request,
    targets: ["box"],
    commit: "a".repeat(40),
    steps: { spec: {}, runsOn: ["ubuntu-latest"] },
  };
  const times = { waits: [30], most: 200, giveUp: 60_000 };
  const with_ = (targets: Target[], more: { slots?: number; refusals?: typeof times } = {}) => {
    const store = new Store(":memory:");
    return { store, q: new Queue(store, { slots: 1, followMs: 5, targets, refusals: times, ...more }) };
  };
  const full = () => new StartRefused("no room");
  const starts = (target: FakeTarget) => target.started.map((job) => job.id);

  it("gives its job to the next one, whose run never hears of it", async () => {
    const [box, boat] = [new FakeTarget("box"), new FakeTarget("boat")];
    box.startError = full();
    const { q } = with_([box, boat], { refusals: { ...times, waits: [60_000], most: 60_000 } });
    const its = run();
    const job = q.submit({ ...there, targets: ["box", "boat"] }, its.listen);
    await until("it to run on the next", () => its.kinds().includes("started"));
    expect(starts(boat)).toEqual([job.id]);
    expect(its.kinds()).toEqual(["queued", "started"]);
    expect(q.get(job.id)).toMatchObject({ state: "running", target: "boat", remote: { id: `run-${job.id}` } });
    boat.end(job.id, { state: "passed", exitCode: 0 });
    await until("it to end", () => its.kinds().includes("ended"));
    expect(q.targets().find((t) => t.name === "box")?.full).toMatchObject([{ why: "no room" }]);
    await q.close();
  });

  it("that only can't have it now takes it as soon as it can, with nothing said of a refusal", async () => {
    const box = new FakeTarget("box", 1);
    box.startError = new NotNow("the machines that could run it are paused");
    let room = true;
    const hasRoom = box.hasRoom.bind(box);
    box.hasRoom = (...of) => room && hasRoom(...of);
    const { q } = with_([box]);
    const its = run();
    // What it was to run on went as it was started there.
    const start = box.start.bind(box);
    box.start = async (job) => {
      room = box.startError === undefined;
      return start(job);
    };
    const job = q.submit(there, its.listen);
    await until("it to be tried", () => !room);
    await Bun.sleep(50);
    expect(q.get(job.id)).toMatchObject({ state: "queued", target: null, startedAt: null });
    expect(q.targets().find((t) => t.name === "box")?.full).toBeUndefined();
    expect(its.kinds()).toEqual(["queued"]);
    [box.startError, room] = [undefined, true];
    q.look();
    await until("it to run there", () => q.get(job.id)?.state === "running");
    await q.close();
  });

  it("is given its job again later, at its place, and says so meanwhile", async () => {
    const box = new FakeTarget("box", 1);
    box.startError = full();
    const { q, store } = with_([box]);
    const [first, second] = [run(), run()];
    const one = q.submit(there, first.listen);
    const two = q.submit({ ...there, name: "unit" }, second.listen);
    await until("both to hear of it", () => [first, second].every((r) => r.kinds().includes("waiting")));
    const why = { target: "box", why: "no room", again: expect.any(Number) };
    expect(first.events[1]).toEqual({ event: "waiting", ahead: [], full: [why] });
    expect(second.events.at(-1)).toMatchObject({ event: "waiting", ahead: [{ id: one.id }], full: [why] });
    expect(q.get(one.id)).toMatchObject({ state: "queued", target: null, startedAt: null, log: null });
    // Asked again and again: neither is told a second time.
    const told = [first.events.length, second.events.length];
    await Bun.sleep(100);
    expect([first.events.length, second.events.length]).toEqual(told);
    box.startError = undefined;
    await until("the first to run", () => first.kinds().includes("started"));
    expect(starts(box)).toEqual([one.id]);
    // It has room again: the other waits for the first as ever.
    await until("the second to hear it", () => (second.events.at(-1) as { full?: unknown }).full === undefined);
    box.end(one.id, { state: "passed", exitCode: 0 });
    await until("the second to run", () => second.kinds().includes("started"));
    expect(store.list("running").map((job) => job.id)).toEqual([two.id]);
    await q.close();
  });

  it("is asked by one job alone, then given the others", async () => {
    const box = new FakeTarget("box", 3);
    box.startError = full();
    const asked: string[] = [];
    let let_ = () => {};
    const hold = new Promise<void>((resolve) => {
      let_ = resolve;
    });
    const start = box.start.bind(box);
    box.start = (job) => {
      // The fifth doesn't answer: held as it is asked, as a busy machine may look only once it was.
      if (asked.push(job.name) === 5) box.hold = hold;
      return start(job);
    };
    const { q } = with_([box]);
    const jobs = ["a", "b", "c"].map((name) => q.submit({ ...there, name }, run().listen));
    await until("the first to be asked for again, twice", () => asked.length >= 5);
    box.startError = undefined;
    await Bun.sleep(60);
    // Each refused once, then the first alone.
    expect(asked).toEqual(["a", "b", "c", "a", "a"]);
    let_();
    await until("all to run", () => box.started.length === 3);
    expect(starts(box)).toEqual(jobs.map((job) => job.id));
    await q.close();
  });

  it("isn't held by a job that waits for its commit: it is asked for another meanwhile", async () => {
    const box = new FakeTarget("box", 3);
    box.startError = full();
    const { q } = with_([box]);
    const first = q.submit(there, run().listen);
    await until("it to be refused", () => q.targets().some((t) => t.full !== undefined));
    const start = box.start.bind(box);
    let pushed = () => {};
    box.start = async (job, turn) => {
      if (job.id !== first.id) return start(job);
      turn?.waits();
      await new Promise<void>((resolve) => {
        pushed = resolve;
      });
      turn?.asks();
      return start(job);
    };
    box.startError = undefined;
    const second = q.submit({ ...there, name: "unit" }, run().listen);
    await until("the second to run", () => starts(box).includes(second.id));
    expect(q.targets().find((t) => t.name === "box")).not.toHaveProperty("full");
    pushed();
    await until("the first to run", () => starts(box).includes(first.id));
    await q.close();
  });

  it("isn't asked for a job whose commit came while it takes none: that waits with the others", async () => {
    const box = new FakeTarget("box", 3);
    const { q, store } = with_([box], { refusals: { waits: [80], most: 80, giveUp: 60_000 } });
    const start = box.start.bind(box);
    let pushed = () => {};
    let asked = 0;
    box.start = async (job, turn) => {
      if (job.id === first.id && asked++ === 0) {
        turn?.waits();
        await new Promise<void>((resolve) => {
          pushed = resolve;
        });
        turn?.asks();
      }
      return start(job);
    };
    const its = run();
    const first = q.submit(there, its.listen);
    await until("it to wait for its commit", () => asked === 1);
    box.startError = full();
    q.submit({ ...there, name: "unit" }, run().listen);
    await until("the other to be refused", () => q.targets().some((t) => t.full !== undefined));
    pushed();
    await until("it to wait again", () => store.get(first.id)?.state === "queued");
    expect(starts(box)).not.toContain(first.id);
    await until("it to be told why", () => its.events.at(-1)?.event === "waiting");
    box.startError = undefined;
    await until("both to run", () => box.started.length === 2);
    expect(its.kinds().at(-1)).toBe("started");
    await q.close();
  });

  it("leaves a job that a newer one came to replace meanwhile replaced, not back in its place", async () => {
    const box = new FakeTarget("box", 1);
    box.startError = full();
    let let_ = () => {};
    box.hold = new Promise((resolve) => {
      let_ = resolve;
    });
    const { q } = with_([box]);
    const its = { ...there, branch: "fix", repo: "https://example.com/acme/web.git" };
    const [older, newer] = [run(), run()];
    const old = q.submit(its, older.listen);
    await until("it to be asked for", () => q.get(old.id)?.state === "running");
    const next = q.submit({ ...its, replace: "queued" }, newer.listen);
    expect(older.kinds()).toEqual(["queued"]);
    let_();
    await until("the older to be replaced", () => older.kinds().includes("canceled"));
    expect(q.get(old.id)).toMatchObject({ state: "canceled", replacedBy: next.id });
    box.startError = undefined;
    await until("the newer to run", () => newer.kinds().includes("started"));
    await q.close();
  });

  it("fails its job, saying why, when the store can't put it back", async () => {
    const box = new FakeTarget("box");
    box.startError = full();
    const store = new Store(":memory:");
    const said: string[] = [];
    const onError = (error: unknown) => void said.push(String(error));
    const q = new Queue(store, { targets: [box], refusals: times, followMs: 5, onError });
    store.takeBack = () => {
      throw new Error("the disk is full");
    };
    const its = run();
    q.submit(there, its.listen);
    await until("it to end", () => its.kinds().includes("ended"));
    expect(its.events.at(-1)).toMatchObject({ job: { state: "failed" }, why: "it couldn't start on `box`: no room" });
    expect(said).toEqual(["Error: the disk is full"]);
    await q.close();
  });

  it("is never given again a job whose start may have been taken", async () => {
    const box = new FakeTarget("box");
    box.startError = new Error("the answer was lost");
    const boat = new FakeTarget("boat");
    const { q } = with_([box, boat]);
    const its = run();
    const job = q.submit({ ...there, targets: ["box", "boat"] }, its.listen);
    await until("it to end", () => its.kinds().includes("ended"));
    expect(q.get(job.id)).toMatchObject({ state: "failed", target: "box" });
    expect(its.events.at(-1)).toMatchObject({ why: "it couldn't start on `box`: the answer was lost" });
    expect(boat.started).toEqual([]);
    expect(q.targets().find((t) => t.name === "box")).not.toHaveProperty("full");
    await q.close();
  });

  it("holds its job's locks, and its project's limit, only while it is asked", async () => {
    const box = new FakeTarget("box", 5);
    box.startError = full();
    const { q } = with_([box], { slots: 2 });
    const held = q.submit({ ...there, locks: ["db"], maxJobs: { box: 1 } }, run().listen);
    const [behind, free] = [run(), run()];
    await until("it to wait again", () => q.get(held.id)?.state === "queued");
    // It keeps its lock's place, as any that waits.
    q.submit({ ...request, locks: ["db"] }, behind.listen);
    q.submit(request, free.listen);
    await q.idle();
    expect(free.kinds()).toContain("started");
    expect(behind.events[0]).toMatchObject({ lock: { name: "db", by: { id: held.id } } });
    // Canceled as it waits, it leaves as any other: what waited for its lock goes on.
    expect((await q.cancel(held.id)).state).toBe("canceled");
    await until("the one behind it to run", () => behind.kinds().includes("started"));
    await q.close();
  });

  it("cancels a job that was asked to stop while its target refused it, and one whose run left", async () => {
    const box = new FakeTarget("box");
    const { q } = with_([box]);
    for (const stop of [(id: string) => void q.cancel(id), (id: string) => q.leave(id)]) {
      let let_ = () => {};
      box.hold = new Promise((resolve) => {
        let_ = resolve;
      });
      box.startError = full();
      const job = q.submit(there, run().listen);
      await until("it to be asked for", () => q.get(job.id)?.state === "running");
      stop(job.id);
      let_();
      await until("it to end", () => q.get(job.id)?.endedAt !== null);
      expect(q.get(job.id)?.state).toBe("canceled");
    }
    await q.close();
  });

  it("fails a job no target takes for too long, or for what doesn't end by itself, saying why", async () => {
    const [box, unpaid] = [new FakeTarget("box"), new FakeTarget("unpaid")];
    box.startError = full();
    unpaid.startError = new StartRefused("no credit left", { ends: false });
    const { q } = with_([box, unpaid], { refusals: { waits: [20], most: 5000, giveUp: 150 } });
    const [long, never, other] = [run(), run(), run()];
    q.submit(there, long.listen);
    const last = q.submit({ ...there, targets: ["unpaid"] }, never.listen);
    await until("the second to fail", () => never.kinds().includes("ended"));
    expect(never.events.at(-1)).toMatchObject({
      job: { state: "failed", target: "unpaid", exitCode: null },
      why: "it couldn't start on `unpaid`: no credit left",
    });
    expect(q.get(last.id)?.endedAt).not.toBeNull();
    // The next isn't even asked for: it wouldn't wait either.
    q.submit({ ...there, targets: ["unpaid"] }, other.listen);
    await until("it to fail at once", () => other.kinds().includes("ended"));
    expect(long.kinds()).not.toContain("ended");
    await until("the first to give up", () => long.kinds().includes("ended"));
    expect(long.events.at(-1)).toMatchObject({ why: expect.stringContaining("`box`: no room (it waited") });
    await q.close();
  });
});

describe("the queue", () => {
  it("gives a job that keeps its log a file in the logs folder when it starts, and prunes the old ones then", async () => {
    const logs = mkdtempSync(join(tmpdir(), "tl-q-"));
    try {
      const old = join(logs, "old.log");
      writeFileSync(old, "x");
      utimesSync(old, 0, 0);
      const q = new Queue(new Store(":memory:"), { slots: 2, logs });
      const [a, b] = [run(), run()];
      const kept = q.submit({ ...request, keepLog: true }, a.listen);
      const plain = q.submit(request, b.listen);
      await q.idle();
      expect(a.events[1]).toMatchObject({ event: "started", job: { id: kept.id, log: join(logs, `${kept.id}.log`) } });
      expect(b.events[1]).toMatchObject({ event: "started", job: { id: plain.id, log: null } });
      expect(existsSync(old)).toBe(false);
      q.end(kept.id, 0, a.token());
      q.leave(plain.id);
    } finally {
      rmSync(logs, { recursive: true, force: true });
    }
  });

  it("removes the logs of jobs that passed before those of jobs that failed", async () => {
    const logs = mkdtempSync(join(tmpdir(), "tl-q-"));
    try {
      const q = new Queue(new Store(":memory:"), { slots: 1, logs });
      // Its log takes most of what the logs may (a sparse file: nothing is written).
      const ends = async (code: number, more: Partial<JobRequest> = {}, part = 0.6) => {
        const a = run();
        const job = q.submit({ ...request, ...more, keepLog: true }, a.listen);
        await q.idle();
        const log = join(logs, `${job.id}.log`);
        writeFileSync(log, "");
        truncateSync(log, Math.floor(LOGS_CAP * part));
        q.end(job.id, code, a.token());
        return log;
      };
      const failed = await ends(1);
      const passed = await ends(0);
      const next = run();
      const job = q.submit({ ...request, keepLog: true }, next.listen);
      await q.idle();
      expect([failed, passed].map((log) => existsSync(log))).toEqual([true, false]);
      q.leave(job.id);
      // One that a standby gave back goes sooner: such logs have a part of it alone.
      const back = await ends(1, { again: { job: "ci/e2e", back: true } }, 0.26);
      q.pruneLogs();
      expect([failed, back].map((log) => existsSync(log))).toEqual([true, false]);
    } finally {
      rmSync(logs, { recursive: true, force: true });
    }
  });

  it("looks at the old files once more when asked while it does", async () => {
    const files = mkdtempSync(join(tmpdir(), "tl-queue-old-"));
    try {
      const old = (id: string) => {
        writeFileSync(join(files, `${id}.json`), JSON.stringify({ files: 1, bytes: 1, left: 0 }));
        utimesSync(join(files, `${id}.json`), new Date(0), new Date(0));
      };
      const q = new Queue(new Store(":memory:"), { files });
      const [first, kept] = ["jfirst0000000000", "jkept00000000000"] as const;
      for (const id of [first, kept]) old(id);
      q.pruneFiles([kept]);
      // Asked before that look ended, which leaves one alone: it goes in the next.
      q.pruneFiles([]);
      await until(() => !existsSync(join(files, `${kept}.json`)));
      expect(existsSync(join(files, `${first}.json`))).toBe(false);
      await q.close();
    } finally {
      rmSync(files, { recursive: true, force: true });
    }
  });

  it("starts a job with its log though the logs in use can't be read, pruning none and saying so", async () => {
    const logs = mkdtempSync(join(tmpdir(), "tl-q-"));
    const said: unknown[] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => void said.push(args.join(" "));
    try {
      const old = join(logs, "old.log");
      writeFileSync(old, "x");
      utimesSync(old, 0, 0);
      const store = new Store(":memory:");
      const list = store.list.bind(store);
      store.list = (...states) => {
        if (states.length === 1 && states[0] === "running") throw new Error("disk full");
        return list(...states);
      };
      const q = new Queue(store, { logs });
      const a = run();
      const job = q.submit({ ...request, keepLog: true }, a.listen);
      await q.idle();
      expect(a.events[1]).toMatchObject({ event: "started", job: { log: join(logs, `${job.id}.log`) } });
      expect(existsSync(old)).toBe(true);
      expect(said).toEqual(["towerline agent: old logs weren't pruned: disk full"]);
    } finally {
      console.error = error;
      rmSync(logs, { recursive: true, force: true });
    }
  });

  it("gives no job a log without a logs folder", async () => {
    const q = queue();
    const a = run();
    q.submit({ ...request, keepLog: true }, a.listen);
    await q.idle();
    expect(a.events[1]).toMatchObject({ event: "started", job: { log: null } });
  });

  it("refuses a request it can't run, saying why", () => {
    const q = queue();
    expect(q.check({ ...request, targets: ["mars"] })).toBe("no target is called `mars`");
    // A target this machine didn't turn on: skipped while another remains, refused when none does.
    expect(q.check({ ...request, targets: ["instabox", "local"] })).toBeUndefined();
    expect(q.check({ ...request, targets: ["instabox"] })).toContain("none of its targets is on this machine");
    expect(() => q.submit({ ...request, targets: ["instabox"] }, run().listen)).toThrow(Refused);
    expect(() => q.submit({ ...request, weight: 2 }, run().listen)).toThrow(Refused);
    expect(q.list()).toEqual([]);
  });

  it("queues a job with the targets it has here", () => {
    const q = queue();
    const job = q.submit({ ...request, targets: ["instabox", "local", "github"] }, run().listen);
    expect(job.targets).toEqual(["local"]);
  });

  it("tells a run its job is queued, then started when it has a slot", async () => {
    const q = queue();
    const a = run();
    const job = q.submit(request, a.listen);
    expect(a.events[0]).toEqual({ event: "queued", job, ahead: [], token: expect.any(String) });
    await q.idle();
    expect(a.kinds()).toEqual(["queued", "started"]);
    expect(a.events[1]).toMatchObject({ event: "started", job: { id: job.id, state: "running", target: "local" } });
  });

  it("keeps the next run waiting behind the first, and starts it when the first ends", async () => {
    const q = queue();
    const [a, b] = [run(), run()];
    const first = q.submit(request, a.listen);
    await q.idle();
    const second = q.submit({ ...request, name: "unit" }, b.listen);
    await q.idle();
    expect(b.events).toEqual([
      {
        event: "queued",
        job: second,
        ahead: [{ id: first.id, project: "web", name: "e2e", state: "running" }],
        token: expect.any(String),
      },
    ]);
    expect(q.end(first.id, 0, a.token())).toMatchObject({ state: "passed", exitCode: 0 });
    expect(a.kinds()).toEqual(["queued", "started", "ended"]);
    await q.idle();
    expect(b.kinds()).toEqual(["queued", "started"]);
    expect(q.end(second.id, 3, b.token())).toMatchObject({ state: "failed", exitCode: 3 });
  });

  it("keeps how busy the machine was while a job waited, and what its run measured, when it ends", async () => {
    const asked: [number, number][] = [];
    const q = new Queue(new Store(":memory:"), {
      load: (from, to) => {
        asked.push([from, to]);
        return 0.25;
      },
    });
    const a = run();
    const job = q.submit(request, a.listen);
    await q.idle();
    expect(asked).toEqual([[job.createdAt, expect.any(Number)]]);
    expect((asked[0] as [number, number])[1]).toBeGreaterThanOrEqual(job.createdAt);
    const usage = { cpuP95: 0.5, cpuAvg: 0.2, peakRss: 1000 };
    expect(q.end(job.id, 0, a.token(), usage)).toMatchObject({ state: "passed", waitLoad: 0.25, ...usage });
    // Without the machine's readings, nothing of it.
    const b = run();
    const plain = queue();
    const other = plain.submit(request, b.listen);
    await plain.idle();
    expect(plain.end(other.id, 0, b.token()).waitLoad).toBeUndefined();
  });

  it("tells a waiting run when who it waits behind changes", async () => {
    const q = queue();
    const [a, b, c] = [run(), run(), run()];
    const first = q.submit(request, a.listen);
    await q.idle();
    const second = q.submit(request, b.listen);
    q.submit(request, c.listen);
    await q.idle();
    expect(c.events[0]).toMatchObject({ event: "queued", ahead: [{ id: first.id }, { id: second.id }] });
    q.leave(second.id);
    await q.idle();
    expect(c.events.at(-1)).toEqual({ event: "waiting", ahead: [expect.objectContaining({ id: first.id })] });
    expect(q.get(second.id)?.state).toBe("canceled");
  });

  it("counts a run that leaves without saying how its job ended as lost, and frees its slot", async () => {
    const q = queue();
    const [a, b] = [run(), run()];
    const first = q.submit(request, a.listen);
    const second = q.submit(request, b.listen);
    await q.idle();
    q.leave(first.id);
    await q.idle();
    expect(q.get(first.id)).toMatchObject({ state: "lost", exitCode: null });
    expect(q.get(second.id)?.state).toBe("running");
    // Leaving after the end, or twice, changes nothing.
    q.end(second.id, 0, b.token());
    q.leave(second.id);
    q.leave(second.id);
    expect(q.get(second.id)?.state).toBe("passed");
  });

  it("refuses an end for a job that isn't running", async () => {
    const q = queue();
    const a = run();
    const job = q.submit({ ...request }, a.listen);
    const waiting = q.submit({ ...request }, run().listen);
    await q.idle();
    expect(() => q.end("nope", 0, "t")).toThrow(new MoveRefused("no job `nope`"));
    expect(() => q.end(waiting.id, 0, "t")).toThrow("is queued: only a running job ends");
    q.end(job.id, null, a.token());
    expect(q.get(job.id)).toMatchObject({ state: "failed", exitCode: null });
    expect(() => q.end(job.id, 0, a.token())).toThrow("is failed");
  });

  it("takes an end only from the job's own run, with its token", async () => {
    const q = queue();
    const [a, b] = [run(), run()];
    const job = q.submit(request, a.listen);
    q.submit(request, b.listen);
    await q.idle();
    expect(a.token()).not.toBe(b.token());
    expect(() => q.end(job.id, 0, b.token())).toThrow(
      new NotYours(`only the run of job \`${job.id}\` can report its end`),
    );
    expect(() => q.end(job.id, 0, "")).toThrow(NotYours);
    expect(q.get(job.id)?.state).toBe("running");
    expect(a.kinds()).toEqual(["queued", "started"]);
    expect(q.end(job.id, 0, a.token()).state).toBe("passed");
  });

  it("cancels a job whose run left before its slot was handed out", async () => {
    const q = queue();
    const job = q.submit(request, run().listen);
    // The run goes while the pass is yet to run: the slot finds no one.
    q.leave(job.id);
    await q.idle();
    expect(q.get(job.id)?.state).toBe("canceled");
    expect(await q.local.status(job)).toEqual({ state: "lost", exitCode: null });
  });

  it("cancels a job when handing out its slot fails", async () => {
    const store = new Store(":memory:");
    const q = new Queue(store);
    const job = store.add(request);
    // Queued with no run listening (as if it had been queued by another agent): the hand-off fails, and the slot
    // goes to the next job.
    const next = run();
    q.submit(request, next.listen);
    await q.idle();
    expect(q.get(job.id)?.state).toBe("canceled");
    expect(next.kinds()).toEqual(["queued", "started"]);
  });

  it("runs as many jobs at once as the local target has slots", async () => {
    const q = queue(2);
    const runs = [run(), run(), run()];
    for (const r of runs) q.submit(request, r.listen);
    await q.idle();
    expect(runs.map((r) => r.kinds().at(-1))).toEqual(["started", "started", "waiting"]);
  });

  it("abandons what was left from before it started", () => {
    const store = new Store(":memory:");
    const [a, b] = [store.add(request), store.add(request)];
    store.start(a.id, "local");
    expect(
      new Queue(store)
        .recover()
        .map((j) => [j.id, j.state])
        .sort(),
    ).toEqual(
      [
        [a.id, "lost"],
        [b.id, "canceled"],
      ].sort(),
    );
  });

  it("takes back a start when the run left while its target was starting it, and gives the slot on", async () => {
    const q = queue();
    const [a, b] = [run(), run()];
    const first = q.submit(request, a.listen);
    const second = q.submit(request, b.listen);
    const start = q.local.start.bind(q.local);
    q.local.start = async (job) => {
      const started = await start(job);
      if (job.id === first.id) q.leave(first.id);
      return started;
    };
    await q.idle();
    expect(q.get(first.id)?.state).toBe("canceled");
    expect(await q.local.status(first)).toEqual({ state: "lost", exitCode: null });
    expect(b.kinds()).toEqual(["queued", "started"]);
  });

  it("reports a pass that fails, keeps the job queued, and schedules again on the next change", async () => {
    const store = new Store(":memory:");
    const errors: unknown[] = [];
    const q = new Queue(store, { onError: (e) => errors.push(e) });
    const startInStore = store.start.bind(store);
    store.start = () => {
      throw new Error("disk full");
    };
    const a = run();
    const job = q.submit(request, a.listen);
    await q.idle();
    expect(errors).toEqual([new Error("disk full")]);
    expect(q.get(job.id)?.state).toBe("queued");
    expect(await q.local.status(job)).toEqual({ state: "lost", exitCode: null });
    store.start = startInStore;
    q.submit(request, run().listen);
    await q.idle();
    expect(a.kinds()).toEqual(["queued", "started"]);
    await q.close();
  });

  it("reports a failed pass on stderr by default", async () => {
    const store = new Store(":memory:");
    const q = new Queue(store);
    store.start = () => {
      throw new Error("disk full");
    };
    const said: unknown[] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => void said.push(args.join(" "));
    try {
      q.submit(request, run().listen);
      await q.idle();
    } finally {
      console.error = error;
    }
    expect(said).toEqual(["towerline agent: a scheduling pass failed: disk full"]);
  });

  it("keeps the end of a run that left when the store couldn't, and before the next start", async () => {
    const store = new Store(":memory:");
    const errors: unknown[] = [];
    const q = new Queue(store, { onError: (e) => errors.push(e) });
    const [a, b] = [run(), run()];
    const first = q.submit(request, a.listen);
    q.submit(request, b.listen);
    await q.idle();
    const end = store.end.bind(store);
    store.end = () => {
      throw new Error("disk full");
    };
    const told = b.events.length;
    q.leave(first.id);
    await q.idle();
    expect(errors.length).toBeGreaterThan(0);
    expect(q.get(first.id)?.state).toBe("running");
    expect(b.events).toHaveLength(told);
    // The store works again: the next change keeps the end, and the slot goes on.
    store.end = end;
    q.submit(request, run().listen);
    await q.idle();
    expect(q.get(first.id)?.state).toBe("lost");
    expect(b.kinds().at(-1)).toBe("started");
  });

  it("tries a failed pass again on its own, later, until the store works", async () => {
    const store = new Store(":memory:");
    const errors: unknown[] = [];
    const q = new Queue(store, { onError: (e) => errors.push(e), retryMs: 5 });
    const [a, b] = [run(), run()];
    const first = q.submit(request, a.listen);
    q.submit(request, b.listen);
    await q.idle();
    const end = store.end.bind(store);
    store.end = () => {
      throw new Error("disk full");
    };
    q.leave(first.id);
    // Tried again, with nothing else happening, and failed each time.
    await until(() => errors.length > 2);
    store.end = end;
    await until(() => b.kinds().at(-1) === "started");
    expect(q.get(first.id)?.state).toBe("lost");
    expect(b.kinds().at(-1)).toBe("started");
    await q.close();
  });

  it("drops a retry left waiting once a pass works, so the next failure is tried again soon", async () => {
    const store = new Store(":memory:");
    const errors: unknown[] = [];
    const q = new Queue(store, { onError: (e) => errors.push(e), retryMs: 40 });
    const start = store.start.bind(store);
    const fail = () => {
      store.start = () => {
        throw new Error("disk full");
      };
    };
    fail();
    const a = run();
    const first = q.submit(request, a.listen);
    // Fails at once, then on the retries after 40 and 80 ms more: the next retry waits 160 ms.
    await until(() => errors.length >= 3);
    store.start = start;
    const b = run();
    q.submit(request, b.listen);
    await q.idle();
    expect(a.kinds().at(-1)).toBe("started");
    // The store fails again: the retry comes 40 ms later, not when the old 160 ms one would have.
    fail();
    const before = errors.length;
    q.end(first.id, 0, a.token());
    await Bun.sleep(100);
    expect(errors.length).toBeGreaterThanOrEqual(before + 2);
    await q.close();
  });

  it("takes a job back when it can't tell its run it is queued", () => {
    const store = new Store(":memory:");
    const q = new Queue(store, { onError: () => {} });
    const list = store.list.bind(store);
    store.list = () => {
      throw new Error("disk full");
    };
    const a = run();
    expect(() => q.submit(request, a.listen)).toThrow("disk full");
    store.list = list;
    expect(a.events).toEqual([]);
    expect(q.list().map((j) => j.state)).toEqual(["canceled"]);
  });

  it("tells the waiting runs what changed even when a start fails", async () => {
    const store = new Store(":memory:");
    const q = new Queue(store, { onError: () => {} });
    const [a, b, c] = [run(), run(), run()];
    const first = q.submit(request, a.listen);
    q.submit(request, b.listen);
    q.submit(request, c.listen);
    await q.idle();
    expect(c.events.at(-1)).toMatchObject({ ahead: [{ id: first.id }, expect.anything()] });
    store.start = () => {
      throw new Error("disk full");
    };
    q.end(first.id, 0, a.token());
    await q.idle();
    // The first job ended: B and C hear it, though B couldn't start.
    expect(b.events.at(-1)).toEqual({ event: "waiting", ahead: [] });
    expect(c.events.at(-1)).toMatchObject({ event: "waiting", ahead: [{ state: "queued" }] });
  });

  it("cancels a waiting job at once, telling its run, and lets the next one through", async () => {
    const q = queue();
    const [a, b, c] = [run(), run(), run()];
    const first = q.submit(request, a.listen);
    await q.idle();
    const second = q.submit(request, b.listen);
    const third = q.submit(request, c.listen);
    await q.idle();
    const canceled = await q.cancel(second.id);
    expect(canceled).toMatchObject({ id: second.id, state: "canceled" });
    expect(b.events.at(-1)).toEqual({ event: "canceled", job: canceled });
    await q.idle();
    expect(c.events.at(-1)).toEqual({ event: "waiting", ahead: [expect.objectContaining({ id: first.id })] });
    // Its run is gone from the queue: leaving afterwards changes nothing.
    q.leave(second.id);
    q.end(first.id, 0, a.token());
    await q.idle();
    expect(q.get(third.id)?.state).toBe("running");
    expect(q.list("queued", "running").map((j) => j.id)).toEqual([third.id]);
  });

  it("asks a running job's run to stop it, and counts its end as canceled", async () => {
    const q = queue();
    const a = run();
    const job = q.submit(request, a.listen);
    await q.idle();
    expect(await q.cancel(job.id)).toMatchObject({ state: "running" });
    expect(a.events.at(-1)).toEqual({ event: "cancel" });
    // The command stopped on SIGTERM: whatever its exit code, the job was canceled.
    expect(q.end(job.id, 143, a.token())).toMatchObject({ state: "canceled", exitCode: 143 });
    expect(a.events.at(-1)).toMatchObject({ event: "ended", job: { state: "canceled" } });
  });

  it("counts a job asked to stop whose run leaves without reporting as lost: its command may run still", async () => {
    const q = queue();
    const a = run();
    const job = q.submit(request, a.listen);
    await q.idle();
    await q.cancel(job.id);
    q.leave(job.id);
    expect(q.get(job.id)?.state).toBe("lost");
  });

  it("still ends a canceled job canceled when its report is retried after the store failed", async () => {
    const store = new Store(":memory:");
    const q = new Queue(store, { onError: () => {} });
    const a = run();
    const job = q.submit(request, a.listen);
    await q.idle();
    await q.cancel(job.id);
    const end = store.end.bind(store);
    store.end = () => {
      throw new Error("disk full");
    };
    expect(() => q.end(job.id, 143, a.token())).toThrow("disk full");
    store.end = end;
    expect(q.end(job.id, 143, a.token())).toMatchObject({ state: "canceled" });
  });

  it("refuses to cancel a job that ended, or none", async () => {
    const q = queue();
    const a = run();
    const job = q.submit(request, a.listen);
    await q.idle();
    q.end(job.id, 0, a.token());
    await expect(q.cancel(job.id)).rejects.toThrow("has ended already: it is passed");
    await expect(q.cancel("nope")).rejects.toThrow(MoveRefused);
  });

  it("lists the jobs in some states only", async () => {
    const q = queue();
    const a = run();
    const first = q.submit(request, a.listen);
    await q.idle();
    q.end(first.id, 1, a.token());
    const second = q.submit(request, run().listen);
    await q.idle();
    expect(q.list().map((j) => j.state)).toEqual(["failed", "running"]);
    expect(q.list("queued", "running").map((j) => j.id)).toEqual([second.id]);
  });

  it("changes nothing, and takes no job, once closed", async () => {
    const q = queue();
    const job = q.submit(request, run().listen);
    await q.idle();
    await q.close();
    q.leave(job.id);
    expect(q.get(job.id)?.state).toBe("running");
    expect(() => q.submit(request, run().listen)).toThrow("the agent is stopping");
  });
});

describe("a job whose provider has no machine for it yet", () => {
  const times = { waits: [40], most: 60_000, giveUp: 60_000 };
  const there = {
    ...request,
    targets: ["cloud"],
    commit: "a".repeat(40),
    steps: { spec: {}, runsOn: ["ubuntu-latest"] },
  };
  const unpaid = () => new StartRefused("payments have failed", { ends: false });
  const unproven = (more: ConstructorParameters<typeof Queue>[1] = {}, targets: Target[] = []) => {
    const cloud = new FakeTarget("cloud", 4);
    cloud.waits = true;
    const store = new Store(":memory:");
    const q = new Queue(store, { slots: 1, followMs: 5, targets: [cloud, ...targets], refusals: times, ...more });
    const its = run();
    return { cloud, store, q, its };
  };
  /** Queues one, and waits until its run is told that it waits for a machine. */
  const waiting = async ({ q, its }: ReturnType<typeof unproven>, request: JobRequest = there) => {
    const job = q.submit(request, its.listen);
    await until("it to wait for a machine", () => its.kinds().includes("waiting"));
    return job;
  };

  it("waits on, told where, and starts once it has one", async () => {
    const all = unproven();
    const { cloud, q, its } = all;
    const { id } = await waiting(all);
    const url = `https://cloud.example/runs/${id}`;
    expect(its.events.at(-1)).toEqual({ event: "waiting", ahead: [], asked: { target: "cloud", url } });
    expect(q.get(id)).toMatchObject({ state: "running", remote: { url, waits: true } });
    // Asked after again and again, nothing is said anew.
    await Bun.sleep(30);
    expect(its.kinds()).toEqual(["queued", "waiting"]);
    cloud.machine(id);
    await until("it to start", () => its.kinds().includes("started"));
    expect(its.events.at(-1)).toMatchObject({ event: "started", remote: true, job: { id, remote: { url } } });
    expect(q.get(id)?.remote).toEqual({ id: `run-${id}`, url });
    cloud.end(id, { state: "passed", exitCode: 0 });
    await until("it to end", () => its.kinds().includes("ended"));
    expect(its.kinds()).toEqual(["queued", "waiting", "started", "ended"]);
    await q.close();
  });

  it("starts, then ends, when it had one and ended between two looks", async () => {
    const all = unproven();
    const { id } = await waiting(all);
    all.cloud.end(id, { state: "failed", exitCode: 1 });
    await until("it to end", () => all.its.kinds().includes("ended"));
    expect(all.its.kinds()).toEqual(["queued", "waiting", "started", "ended"]);
    expect(all.q.get(id)).toMatchObject({ state: "failed", exitCode: 1 });
    expect(all.q.get(id)).not.toHaveProperty("why");
    await all.q.close();
  });

  it("goes to its next target when its provider gives it none, and its run never hears that it ran", async () => {
    const boat = new FakeTarget("boat");
    const all = unproven({}, [boat]);
    const { cloud, q, its } = all;
    const { id } = await waiting(all, { ...there, targets: ["cloud", "boat"] });
    cloud.refuse(id, unpaid());
    await until("it to run on the next", () => its.kinds().includes("started"));
    expect(its.kinds()).toEqual(["queued", "waiting", "started"]);
    expect(q.get(id)).toMatchObject({ state: "running", target: "boat", remote: { id: `run-${id}` } });
    // The target takes none for a while, whatever a check of its login says: the next job goes elsewhere at once.
    expect(q.targets().find((t) => t.name === "cloud")?.full?.[0]?.why).toBe("payments have failed");
    const next = q.submit({ ...there, targets: ["cloud", "boat"] }, run().listen);
    await until("the next to start there", () => boat.started.length === 2);
    expect(boat.started[1]?.id).toBe(next.id);
    expect(cloud.started).toHaveLength(1);
    await q.close();
  });

  it("fails, saying why, when it has no other target", async () => {
    const all = unproven({ logs: mkdtempSync(join(tmpdir(), "tl-logs-")) });
    const { cloud, q, its } = all;
    const { id } = await waiting(all);
    cloud.refuse(id, unpaid());
    await until("it to end", () => its.kinds().includes("ended"));
    const why = "it couldn't start on `cloud`: payments have failed";
    expect(its.events.at(-1)).toMatchObject({ event: "ended", why, job: { state: "failed", why, exitCode: null } });
    // Its log says that alone: not that it runs there.
    expect(readFileSync(q.get(id)?.log as string, "utf8")).toBe(`towerline: ${why}\n`);
    await q.close();
  });

  it("is the one its target is asked for alone after a refusal, until it has a machine", async () => {
    const all = unproven({ refusals: { waits: [40], most: 40, giveUp: 60_000 } });
    const { cloud, q } = all;
    const { id } = await waiting(all);
    cloud.refuse(id, new StartRefused("no machine left"));
    // It is back in the queue for 40 ms only, which a busy machine may not see.
    await until("it to be refused", () => q.get(id)?.state === "queued" || cloud.started.length === 2);
    const second = q.submit({ ...there, name: "unit" }, run().listen);
    await until("it to be asked for again", () => cloud.started.length === 2);
    await Bun.sleep(80);
    expect(cloud.started.map((job) => job.id)).toEqual([id, id]);
    cloud.machine(id);
    await until("the second to be asked for", () => cloud.started.length === 3);
    expect(cloud.started[2]?.id).toBe(second.id);
    expect(q.targets().find((t) => t.name === "cloud")).not.toHaveProperty("full");
    await q.close();
  });

  it("stands for the others for a minute at most: GitHub has room, and none of the kind it asks for", async () => {
    const all = unproven({ refusals: { waits: [40], most: 40, giveUp: 60_000, accepts: 100 } });
    const { cloud, q } = all;
    const { id } = await waiting(all);
    cloud.refuse(id, new StartRefused("no machine left"));
    await until("it to be asked for again", () => cloud.started.length === 2);
    const second = q.submit({ ...there, name: "unit" }, run().listen);
    await until("the second to be asked for", () => cloud.started.length === 3);
    expect(cloud.started[2]?.id).toBe(second.id);
    // It waits on, and may be refused still.
    expect(q.get(id)?.remote?.waits).toBe(true);
    cloud.refuse(id, new StartRefused("no machine left"));
    await until("it to be back", () => q.get(id)?.state === "queued" || cloud.started.length > 3);
    await q.close();
  });

  it("stands for the others no more once it is given up, as one whose run left and that nobody says the end of", async () => {
    const silent = { ms: 60_000, canceledMs: 20 };
    const all = unproven({ silent, refusals: { waits: [40], most: 40, giveUp: 60_000 } });
    const { cloud, store, q } = all;
    const { id } = await waiting(all);
    cloud.refuse(id, new StartRefused("no machine left"));
    await until("it to be asked for again", () => cloud.started.length === 2);
    cloud.statusError = new Error("no network");
    q.leave(id);
    await until("it to be given up", () => store.get(id)?.state === "canceled");
    cloud.statusError = undefined;
    const second = q.submit({ ...there, name: "unit" }, run().listen);
    await until("the second to be asked for", () => cloud.started.length === 3);
    expect(cloud.started[2]?.id).toBe(second.id);
    await q.close();
  });

  it("holds up only the jobs of its repository, when a refusal is of that one's", async () => {
    const all = unproven();
    const { cloud, q, its } = all;
    Object.assign(cloud, { scope: ({ repo }: JobRequest) => repo });
    const line = { ...there, repo: "acme/private" };
    const { id } = await waiting(all, line);
    cloud.refuse(id, unpaid());
    await until("it to fail", () => its.kinds().includes("ended"));
    const again = run();
    q.submit(line, again.listen);
    await until("the next of it to fail at once", () => again.kinds().includes("ended"));
    expect(cloud.started).toHaveLength(1);
    expect(q.targets().find((t) => t.name === "cloud")?.full).toMatchObject([
      { why: "payments have failed", repo: "acme/private" },
    ]);
    const other = q.submit({ ...there, repo: "acme/open" }, run().listen);
    await until("the other's to be asked for", () => cloud.started.at(-1)?.id === other.id);
    await q.close();
  });

  it("leaves its place to the jobs of other repositories while its own is refused", async () => {
    const all = unproven({ refusals: { waits: [60_000], most: 60_000, giveUp: 120_000 } });
    const { cloud, q } = all;
    Object.assign(cloud, { scope: ({ repo }: JobRequest) => repo });
    const { id } = await waiting(all, { ...there, repo: "acme/private" });
    cloud.refuse(id, new StartRefused("no machine left"));
    await until("it to be back", () => q.get(id)?.state === "queued");
    // Behind it in the queue, and not held up by it.
    const other = q.submit({ ...there, repo: "acme/open" }, run().listen);
    await until("the other's to be asked for", () => cloud.started.at(-1)?.id === other.id);
    expect(q.get(id)?.state).toBe("queued");
    await q.close();
  });

  it("fails when it is refused one after its run was told that it started: it isn't started twice", async () => {
    const boat = new FakeTarget("boat");
    const all = unproven({}, [boat]);
    const { cloud, q, its } = all;
    const { id } = await waiting(all, { ...there, targets: ["cloud", "boat"] });
    cloud.machine(id);
    await until("it to start", () => its.kinds().includes("started"));
    cloud.refuse(id, unpaid());
    await until("it to end", () => its.kinds().includes("ended"));
    expect(q.get(id)).toMatchObject({ state: "failed", why: "it couldn't start on `cloud`: payments have failed" });
    expect(boat.started).toEqual([]);
    expect(q.targets().find((t) => t.name === "cloud")?.full?.[0]?.why).toBe("payments have failed");
    await q.close();
  });

  it("is canceled as one that runs: its run hears of it, and its target is asked for others", async () => {
    const all = unproven({ refusals: { waits: [40], most: 40, giveUp: 60_000 } });
    const { cloud, q, its } = all;
    const { id } = await waiting(all);
    cloud.refuse(id, new StartRefused("no machine left"));
    await until("it to be asked for again", () => cloud.started.length === 2);
    await until("it to wait there", () => q.get(id)?.remote !== undefined);
    await q.cancel(id);
    expect(its.kinds().slice(-2)).toEqual(["started", "cancel"]);
    await until("it to end", () => its.kinds().includes("ended"));
    expect(q.get(id)?.state).toBe("canceled");
    expect(its.events.at(-3)).toMatchObject({ event: "started", job: { remote: { waits: true } } });
    expect(cloud.canceled).toEqual([id]);
    // It holds its target up no longer.
    const next = q.submit({ ...there, name: "unit" }, run().listen);
    await until("the next to be asked for", () => cloud.started.at(-1)?.id === next.id);
    await q.close();
  });

  it("ends canceled when its run left, or when its provider lost it lost: its target is asked for others", async () => {
    for (const how of ["left", "lost", "stopped"] as const) {
      const all = unproven({ refusals: { waits: [40], most: 40, giveUp: 60_000 } });
      const { cloud, q } = all;
      const { id } = await waiting(all);
      cloud.refuse(id, new StartRefused("no machine left"));
      await until("it to be asked for again", () => cloud.started.length === 2);
      await until("it to wait there", () => q.get(id)?.remote !== undefined);
      if (how === "left") q.leave(id);
      else if (how === "lost") cloud.forget(id);
      else cloud.end(id, { state: "canceled", exitCode: null });
      await until("it to end", () => q.get(id)?.endedAt !== null);
      expect([how, q.get(id)?.state]).toEqual([how, how === "lost" ? "lost" : "canceled"]);
      const next = q.submit({ ...there, name: "unit" }, run().listen);
      await until("the next to be asked for", () => cloud.started.at(-1)?.id === next.id);
      await q.close();
    }
  });

  it("is replaced, not put back, when a newer one came meanwhile", async () => {
    const all = unproven();
    const { cloud, q, its } = all;
    const line = { ...there, branch: "fix", repo: "https://example.com/acme/web.git" };
    const { id } = await waiting(all, line);
    const newer = run();
    cloud.waits = false;
    const next = q.submit({ ...line, replace: "queued" }, newer.listen);
    cloud.refuse(id, new StartRefused("no machine left"));
    await until("the older to be replaced", () => its.kinds().includes("canceled"));
    expect(q.get(id)).toMatchObject({ state: "canceled", replacedBy: next.id });
    await q.close();
  });

  it("canceled while its target was asked, is stopped there, its run told that it started", async () => {
    const all = unproven();
    const { cloud, q, its } = all;
    let let_ = () => {};
    cloud.hold = new Promise((resolve) => {
      let_ = resolve;
    });
    const { id } = q.submit(there, its.listen);
    await until("it to be asked for", () => q.get(id)?.state === "running");
    await q.cancel(id);
    let_();
    await until("it to end", () => its.kinds().includes("ended"));
    expect(its.kinds()).toEqual(["queued", "cancel", "started", "ended"]);
    expect([q.get(id)?.state, cloud.canceled]).toEqual(["canceled", [id]]);
    await q.close();
  });
});

describe("what a target made for jobs no one follows", () => {
  /** A target that counts how often it was asked to delete it. */
  class Tidying extends FakeTarget {
    readonly asked: string[] = [];
    async check(): Promise<void> {}
    /** What keeps it from deleting it, by how often it was asked. */
    fails: (times: number) => boolean = (times) => times === 2;
    async tidy(all = false): Promise<void> {
      this.asked.push(all ? "tidy all" : "tidy");
      if (this.fails(this.asked.length)) throw new Error("not now");
    }
  }

  it("is deleted as the agent that serves starts, and after each check; a failure is only said", async () => {
    const target = new Tidying();
    const errors: unknown[] = [];
    const q = new Queue(new Store(":memory:"), { targets: [target], checkMs: 5, onError: (e) => errors.push(e) });
    // One that only looks deletes nothing.
    await Bun.sleep(30);
    expect(target.asked).toEqual([]);
    q.recover();
    await until(() => target.asked.length >= 3);
    expect(new Set(target.asked)).toEqual(new Set(["tidy"]));
    expect(errors.map(String)).toEqual(["Error: not now"]);
    q.close();
  });

  it("that can't be deleted is said once, however often it is asked", async () => {
    const target = new Tidying();
    target.fails = (times) => times < 4 || times === 5;
    const errors: unknown[] = [];
    const q = new Queue(new Store(":memory:"), { targets: [target], checkMs: 5, onError: (e) => errors.push(e) });
    q.recover();
    await until(() => target.asked.length >= 6);
    // Once until it could be, then once more.
    expect(errors.map(String)).toEqual(["Error: not now", "Error: not now"]);
    q.close();
  });

  it("is deleted for every job as the agent stops, or said to be there still", async () => {
    const target = new Tidying();
    const errors: unknown[] = [];
    const q = new Queue(new Store(":memory:"), { targets: [target], checkMs: 60_000, onError: (e) => errors.push(e) });
    // One that only looks stops nothing.
    await q.abandon(20);
    expect(target.asked).toEqual([]);
    q.recover();
    await until(() => target.asked.length === 1);
    target.tidy = (all) => {
      target.asked.push(all ? "tidy all" : "tidy");
      return new Promise(() => {});
    };
    await q.abandon(20);
    expect(target.asked).toEqual(["tidy", "tidy all"]);
    expect(errors.map(String)).toEqual([expect.stringContaining("made may still be there: it didn't answer in 0.0")]);
    q.close();
  });

  it("is left alone as the agent of a copy of its folder starts", async () => {
    const target = new Tidying();
    const q = new Queue(new Store(":memory:"), { targets: [target], checkMs: 60_000 });
    q.recover({ copy: true });
    await Bun.sleep(10);
    expect(target.asked).toEqual([]);
    q.close();
  });
});
