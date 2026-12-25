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
import type { JobRequest, Packed, Target } from "../src/model.ts";
import { NotYours, Queue, Refused } from "../src/queue.ts";
import { MoveRefused, Store } from "../src/store.ts";
import { FakeTarget } from "./fixtures/target.ts";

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
    await Bun.sleep(5);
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
      const ends = async (code: number) => {
        const a = run();
        const job = q.submit({ ...request, keepLog: true }, a.listen);
        await q.idle();
        const log = join(logs, `${job.id}.log`);
        writeFileSync(log, "");
        truncateSync(log, Math.floor(LOGS_CAP * 0.6));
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
      for (const end = Date.now() + 2000; existsSync(join(files, `${kept}.json`)); await Bun.sleep(2)) {
        if (Date.now() > end) throw new Error("too late");
      }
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
    await Bun.sleep(40);
    // Tried again, with nothing else happening, and failed each time.
    expect(errors.length).toBeGreaterThan(2);
    store.end = end;
    for (let i = 0; i < 100 && b.kinds().at(-1) !== "started"; i++) await Bun.sleep(5);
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
    for (let i = 0; i < 100 && errors.length < 3; i++) await Bun.sleep(5);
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
