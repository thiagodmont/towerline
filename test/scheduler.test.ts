import { describe, expect, it } from "bun:test";
import { type Job, type JobState, LocalTarget, MOST_APART, type Target } from "../src/model.ts";
import { ableAmong, estimateStarts, lockWaits, schedule } from "../src/scheduler.ts";

let next = 0;
function job(targets: string[], weight = 1, state: JobState = "queued", target: string | null = null): Job {
  const id = `j${next++}`;
  return {
    id,
    project: "p",
    name: id,
    command: ["true"],
    weight,
    targets,
    state,
    target,
    createdAt: 0,
    startedAt: null,
    endedAt: null,
    exitCode: null,
    log: null,
  };
}

describe("the scheduler", () => {
  it("starts nothing with nothing queued", () => {
    expect(schedule([], [new LocalTarget()])).toEqual([]);
  });

  it("starts jobs in the order they came while there are slots, and keeps the rest waiting", () => {
    const [a, b, c] = [job(["local"]), job(["local"]), job(["local"])];
    expect(schedule([a, b, c], [new LocalTarget({ slots: 2 })])).toEqual([
      { job: a.id, target: "local" },
      { job: b.id, target: "local" },
    ]);
  });

  it("counts the jobs already running on a target, and ignores the ones that ended", () => {
    const running = job(["local"], 1, "running", "local");
    const ended = job(["local"], 1, "passed", "local");
    const waiting = job(["local"]);
    const local = new LocalTarget({ slots: 2 });
    expect(schedule([running, ended, waiting], [local])).toEqual([{ job: waiting.id, target: "local" }]);
    expect(schedule([running, job(["local"], 1, "running", "local"), waiting], [local])).toEqual([]);
  });

  it("gives a job the first target in its list with room", () => {
    const targets = [new LocalTarget(), new LocalTarget({ name: "cloud", slots: 4 })];
    const [a, b, c] = [job(["local", "cloud"]), job(["local", "cloud"]), job(["cloud", "local"])];
    expect(schedule([a, b, c], targets)).toEqual([
      { job: a.id, target: "local" },
      { job: b.id, target: "cloud" },
      { job: c.id, target: "cloud" },
    ]);
  });

  it("runs no more of a project's jobs on a target than its settings say, and leaves the room to others", () => {
    const targets = [new LocalTarget({ name: "cloud", slots: 4 }), new LocalTarget()];
    const capped = (project: string, targets: string[] = ["cloud"]): Job => ({
      ...job(targets),
      project,
      maxJobs: { cloud: 2 },
    });
    const running = { ...capped("web"), state: "running" as const, target: "cloud" };
    const [a, b, c, d] = [capped("web"), capped("web", ["cloud", "local"]), job(["cloud"]), capped("api")];
    expect(schedule([running, a, b, c, d], targets)).toEqual([
      // One of web's runs there already: one more, then the next goes to its other target.
      { job: a.id, target: "cloud" },
      { job: b.id, target: "local" },
      // Another project's jobs aren't held behind web's.
      { job: c.id, target: "cloud" },
      { job: d.id, target: "cloud" },
    ]);
  });

  it("routes with no local target at all: a cloud router's, where this machine is one target or none", () => {
    // A target that is no LocalTarget: room for two weight-1 jobs, and none heavier than 2.
    const cloud: Target = {
      name: "cloud",
      fits: (j) => j.weight <= 2,
      hasRoom: (j, running) => running.reduce((n, r) => n + r.weight, 0) + j.weight <= 2,
      start: async () => ({ log: null }),
      status: async () => ({ state: "running" }),
      logs: async () => null,
      cancel: async () => {},
    };
    const [here, either, heavy, later] = [job(["local"]), job(["local", "cloud"]), job(["cloud"], 3), job(["cloud"])];
    expect(schedule([here, either, heavy, later], [cloud])).toEqual([
      { job: either.id, target: "cloud" },
      { job: later.id, target: "cloud" },
    ]);
  });

  it("never lets a lighter job pass a heavy one waiting for the same target", () => {
    const local = new LocalTarget({ slots: 4 });
    const running = job(["local"], 2, "running", "local");
    const heavy = job(["local"], 4);
    const light = job(["local"], 1);
    expect(schedule([running, heavy, light], [local])).toEqual([]);
    // Once the running job ends, the heavy one goes first.
    expect(schedule([heavy, light], [local])).toEqual([{ job: heavy.id, target: "local" }]);
  });

  it("lets a later job use a target that the waiting job doesn't list", () => {
    const targets = [new LocalTarget(), new LocalTarget({ name: "cloud" })];
    const running = job(["local"], 1, "running", "local");
    const waiting = job(["local"]);
    const other = job(["cloud"]);
    expect(schedule([running, waiting, other], targets)).toEqual([{ job: other.id, target: "cloud" }]);
  });

  it("doesn't let a waiting job hold a target too small to ever run it", () => {
    const targets = [new LocalTarget(), new LocalTarget({ name: "big", slots: 4 })];
    const busy = job(["big"], 4, "running", "big");
    const heavy = job(["local", "big"], 2);
    const light = job(["local"]);
    expect(schedule([busy, heavy, light], targets)).toEqual([{ job: light.id, target: "local" }]);
  });

  it("skips a target it no longer knows (one removed after the job was queued)", () => {
    const gone = job(["gone", "local"]);
    const stuck = job(["gone"]);
    const after = job(["local"]);
    const targets = [new LocalTarget({ slots: 2 })];
    expect(schedule([gone, stuck, after], targets)).toEqual([
      { job: gone.id, target: "local" },
      { job: after.id, target: "local" },
    ]);
    expect(schedule([job(["local"], 1, "running", "gone"), job(["local"])], targets)).toHaveLength(1);
  });
});

describe("jobs that take no slot (weight 0)", () => {
  const none = (state: JobState = "queued", targets = ["local"]) =>
    job(targets, 0, state, state === "running" ? "local" : null);
  const ids = (starts: { job: string }[]) => starts.map((s) => s.job);

  it("start at once on a full machine, past the jobs that wait, and hold up none of them", () => {
    const busy = job(["local"], 1, "running", "local");
    const waits = job(["local"]);
    const tiny = none();
    expect(ids(schedule([busy, waits, tiny], [new LocalTarget()]))).toEqual([tiny.id]);
    // Those that run take no slot: the next job has its own.
    expect(ids(schedule([none("running"), waits], [new LocalTarget()]))).toEqual([waits.id]);
  });

  it("wait for each other past the most that run at once, and still hold no slot", () => {
    const running = Array.from({ length: MOST_APART - 1 }, () => none("running"));
    const [last, over, heavy] = [none(), none(), job(["local"])];
    expect(ids(schedule([...running, last, over, heavy], [new LocalTarget()]))).toEqual([last.id, heavy.id]);
  });

  it("wait for their locks as any job, and reserve them", () => {
    const db = { ...job(["local"], 1, "running", "local"), locks: ["db"] };
    const tiny = { ...none(), locks: ["db"] };
    const later = { ...job(["local"]), locks: ["db"] };
    expect(ids(schedule([db, tiny, later], [new LocalTarget({ slots: 2 })]))).toEqual([]);
    expect(lockWaits([db, tiny, later]).get(tiny.id)?.by.id).toBe(db.id);
    expect(ids(schedule([tiny, later], [new LocalTarget({ slots: 2 })]))).toEqual([tiny.id]);
  });

  it("are in line like any other on a target that doesn't set them apart", () => {
    const cloud: Target = {
      name: "cloud",
      fits: () => true,
      hasRoom: (_, running) => running.length < 1,
      start: async () => ({ log: null }),
      status: async () => ({ state: "running" }),
      logs: async () => null,
      cancel: async () => {},
    };
    const busy = job(["cloud"], 1, "running", "cloud");
    const tiny = none("queued", ["cloud"]);
    expect(ids(schedule([busy, job(["cloud"]), tiny], [cloud]))).toEqual([]);
    expect(ids(schedule([tiny, job(["cloud"])], [cloud]))).toEqual([tiny.id]);
  });

  it("let a cloud job that needs one start while this machine is full: it ends at once", () => {
    // `ci/changes` runs beside the full slots; once it passed, `ci/e2e` is queued and takes the free box.
    const local = new LocalTarget();
    const cloud = new LocalTarget({ name: "cloud" });
    const [busy, waits] = [job(["local"], 1, "running", "local"), job(["local"])];
    const changes = none();
    expect(schedule([busy, waits, changes], [local, cloud])).toEqual([{ job: changes.id, target: "local" }]);
    const e2e = job(["cloud"]);
    expect(schedule([busy, waits, { ...changes, state: "passed" }, e2e], [local, cloud])).toEqual([
      { job: e2e.id, target: "cloud" },
    ]);
  });
});

describe("locks", () => {
  const locked = (locks: string[], weight = 1, state: JobState = "queued"): Job => ({
    ...job(["local"], weight, state, state === "running" ? "local" : null),
    locks,
  });
  const ids = (starts: { job: string }[]) => starts.map((s) => s.job);

  it("starts no job that names a lock a running job holds, and starts one that names another", () => {
    const db = locked(["db"], 1, "running");
    const waits = locked(["db"]);
    const other = locked(["port:8787"]);
    const none = job(["local"]);
    expect(ids(schedule([db, waits, other, none], [new LocalTarget({ slots: 3 })]))).toEqual([other.id, none.id]);
    expect(lockWaits([db, waits, other, none])).toEqual(new Map([[waits.id, { lock: "db", by: db }]]));
  });

  it("gives a lock to the first of two queued jobs that name it, and keeps it from the later one", () => {
    const [first, second] = [locked(["db"]), locked(["db"])];
    expect(ids(schedule([first, second], [new LocalTarget({ slots: 2 })]))).toEqual([first.id]);
  });

  it("lets a job that needs none of its locks pass one that waits for a lock: that one holds no slot", () => {
    const db = locked(["db"], 1, "running");
    const waits = locked(["db"]);
    const later = job(["local"]);
    expect(ids(schedule([db, waits, later], [new LocalTarget({ slots: 2 })]))).toEqual([later.id]);
  });

  it("keeps a lock for a job that waits for it, from a later one that would find it free", () => {
    // `first` waits for `a`; `b` is free, but `first` reserved it: `later` waits behind it, never before.
    const a = locked(["a"], 1, "running");
    const first = locked(["a", "b"]);
    const later = locked(["b"]);
    expect(ids(schedule([a, first, later], [new LocalTarget({ slots: 3 })]))).toEqual([]);
    expect(lockWaits([a, first, later])).toEqual(
      new Map([
        [first.id, { lock: "a", by: a }],
        [later.id, { lock: "b", by: first }],
      ]),
    );
  });

  it("takes all of a job's locks at once: two that name the same two never hold one each", () => {
    // Named in either order: each takes both, or neither.
    const [ab, ba] = [locked(["a", "b"]), locked(["b", "a"])];
    expect(ids(schedule([ab, ba], [new LocalTarget({ slots: 2 })]))).toEqual([ab.id]);
    const running = { ...ab, state: "running" as const, target: "local" };
    expect(ids(schedule([running, ba], [new LocalTarget({ slots: 2 })]))).toEqual([]);
    expect(ids(schedule([{ ...running, state: "passed" as const }, ba], [new LocalTarget({ slots: 2 })]))).toEqual([
      ba.id,
    ]);
  });

  it("keeps the locks of a job that waits for a slot, so it isn't passed once the slot is free", () => {
    // `heavy` (weight 2) waits for both slots; `later`, which names its lock, waits behind it although a slot is free.
    const busy = job(["local"], 1, "running", "local");
    const heavy = locked(["db"], 2);
    const later = locked(["db"]);
    expect(ids(schedule([busy, heavy, later], [new LocalTarget({ slots: 2 })]))).toEqual([]);
    expect(lockWaits([busy, heavy, later])).toEqual(new Map([[later.id, { lock: "db", by: heavy }]]));
    // Once the slot is free, the heavy job starts first.
    expect(
      ids(schedule([{ ...busy, state: "passed" as const }, heavy, later], [new LocalTarget({ slots: 2 })])),
    ).toEqual([heavy.id]);
  });

  it("frees a lock once its job ends, however it ends", () => {
    for (const state of ["passed", "failed", "canceled", "lost"] as const) {
      const ended = locked(["db"], 1, state);
      const waits = locked(["db"]);
      expect(ids(schedule([ended, waits], [new LocalTarget()]))).toEqual([waits.id]);
    }
  });
});

describe("locks for one target only", () => {
  const cloud = (slots = 1) => new LocalTarget({ name: "cloud", slots });
  const on = (
    targets: string[],
    locksOn: Record<string, string[]>,
    state: JobState = "queued",
    target: string | null = null,
  ): Job => ({ ...job(targets, 1, state, target), locksOn });
  const db = { local: ["db"] };
  const both = ["local", "cloud"];

  it("don't keep a job from a cloud target while a job here holds the same lock", () => {
    const here = on(["local"], db, "running", "local");
    const there = on(["cloud"], db);
    const either = on(both, db);
    const targets = [new LocalTarget({ slots: 2 }), cloud(2)];
    // The second may not start here, a slot free or not: it goes to the next target in its list.
    expect(schedule([here, there, either], targets)).toEqual([
      { job: there.id, target: "cloud" },
      { job: either.id, target: "cloud" },
    ]);
    // One that runs there holds nothing here.
    const ran = { ...either, state: "running" as const, target: "cloud" };
    const next = on(["local"], db);
    expect(schedule([ran, next], targets)).toEqual([{ job: next.id, target: "local" }]);
  });

  it("are beside those a job needs anywhere, which hold between a cloud and this machine", () => {
    const staging = { ...on(["cloud"], {}, "running", "cloud"), locks: ["staging"] };
    const here = { ...on(["local"], db), locks: ["staging"] };
    const targets = [new LocalTarget({ slots: 2 }), cloud()];
    expect(schedule([staging, here], targets)).toEqual([]);
    expect(lockWaits([staging, here]).get(here.id)).toEqual({ lock: "staging", by: staging });
    // The same lock named here only is the same lock.
    const named = on(["local"], { local: ["staging"] });
    expect(schedule([staging, named], targets)).toEqual([]);
  });

  it("are reserved by a job that waits, wherever it may still go, and let go once it starts elsewhere", () => {
    const [busyHere, busyThere] = [job(["local"], 1, "running", "local"), job(["cloud"], 1, "running", "cloud")];
    const either = on(both, db);
    const later = on(["local"], db);
    // It waits for both: once a slot here is free, it goes first.
    expect(schedule([busyHere, busyThere, either, later], [new LocalTarget(), cloud()])).toEqual([]);
    expect(lockWaits([busyHere, busyThere, either, later])).toEqual(
      new Map([[later.id, { lock: "db", by: either, on: "local" }]]),
    );
    expect(schedule([busyThere, either, later], [new LocalTarget({ slots: 2 }), cloud()])).toEqual([
      { job: either.id, target: "local" },
    ]);
    // Started in the cloud, it needs it no more: the later one starts in the same pass.
    const holder = job(["local"], 1, "running", "local");
    expect(schedule([holder, either, later], [new LocalTarget({ slots: 1 }), cloud()])).toEqual([
      { job: either.id, target: "cloud" },
    ]);
    expect(schedule([either, later], [new LocalTarget({ slots: 0 }), cloud()])).toEqual([
      { job: either.id, target: "cloud" },
    ]);
    const cloudFirst = on(["cloud", "local"], db);
    expect(schedule([cloudFirst, later], [new LocalTarget(), cloud()])).toEqual([
      { job: cloudFirst.id, target: "cloud" },
      { job: later.id, target: "local" },
    ]);
  });

  it("aren't reserved for a target that could never take the job", () => {
    const heavy = { ...on(both, db), weight: 3 };
    const busy = job(["cloud"], 3, "running", "cloud");
    const later = on(["local"], db);
    const targets = [new LocalTarget(), cloud(3)];
    expect(schedule([busy, heavy, later], targets)).toEqual([{ job: later.id, target: "local" }]);
    expect(lockWaits([busy, heavy, later], ableAmong(targets)).size).toBe(0);
    // All it lists, when the targets aren't known.
    expect(lockWaits([busy, heavy, later]).get(later.id)?.by.id).toBe(heavy.id);
  });

  it("leave no job waiting forever behind later ones that name the same lock", () => {
    // Before `first`, a job that holds `db`; after it, one more each time that one ends.
    const first = on(both, db);
    let queue: Job[] = [job(["cloud"], 1, "running", "cloud"), on(["local"], db, "running", "local"), first];
    const targets = [new LocalTarget({ slots: 2 }), cloud()];
    let passes = 0;
    while (queue.some((j) => j.id === first.id && j.state === "queued") && passes++ < 5) {
      queue = queue.filter((j) => j.state !== "running" || j.target === "cloud");
      queue.push(on(["local"], db));
      for (const start of schedule(queue, targets)) {
        queue = queue.map((j) => (j.id === start.job ? { ...j, state: "running", target: start.target } : j));
      }
    }
    expect(passes).toBe(1);
  });

  it("are what a job waits for when they keep it from the first target it could go to", () => {
    const here = on(["local"], db, "running", "local");
    const wait = { lock: "db", by: here, on: "local" };
    const either = on(both, db);
    expect(lockWaits([here, either]).get(either.id)).toEqual(wait);
    // For the cloud first, it waits for room there.
    const other = on(["cloud", "local"], db);
    expect(lockWaits([here, other]).size).toBe(0);
    expect(lockWaits([here, other], () => ["local"]).get(other.id)).toEqual(wait);
  });
});

describe("estimates", () => {
  const MIN = 60_000;
  const at = (j: Job, fields: Partial<Job>): Job => ({ ...j, ...fields });

  it("start each queued job when the jobs before it end, each taking its usual time", () => {
    const running = at(job(["local"], 1, "running", "local"), { startedAt: 0 });
    const [a, b] = [job(["local"]), job(["local"])];
    const usual = new Map([
      [running.id, 5 * MIN],
      [a.id, 2 * MIN],
      [b.id, 3 * MIN],
    ]);
    // One slot: `a` when the running one ends (5 min after it started), `b` 2 min after.
    expect(estimateStarts([running, a, b], [new LocalTarget()], usual, MIN)).toEqual(
      new Map([
        [a.id, 5 * MIN],
        [b.id, 7 * MIN],
      ]),
    );
    // Two slots: `a` at once, `b` when the first of the two ends.
    expect(estimateStarts([running, a, b], [new LocalTarget({ slots: 2 })], usual, MIN)).toEqual(
      new Map([
        [a.id, MIN],
        [b.id, 3 * MIN],
      ]),
    );
  });

  it("end a running job past its usual time now, and give none after a job with no usual time", () => {
    const overdue = at(job(["local"], 1, "running", "local"), { startedAt: 0 });
    const next = job(["local"]);
    const unknown = job(["local"]);
    const last = job(["local"]);
    const usual = new Map([
      [overdue.id, MIN],
      [next.id, MIN],
      [last.id, MIN],
    ]);
    expect(estimateStarts([overdue, next, unknown, last], [new LocalTarget()], usual, 10 * MIN)).toEqual(
      new Map([
        [next.id, 10 * MIN],
        [unknown.id, 11 * MIN],
      ]),
    );
    // A running job with no usual time: nothing after it.
    const busy = job(["local"], 1, "running", "local");
    expect(estimateStarts([busy, next], [new LocalTarget()], usual, 0)).toEqual(new Map());
    // Nothing waits: nothing to say.
    expect(estimateStarts([busy], [new LocalTarget()], usual, 0)).toEqual(new Map());
  });

  it("follow locks: a job that names a running job's lock starts when it ends, though a slot is free", () => {
    const holder = { ...job(["local"], 1, "running", "local"), startedAt: 0, locks: ["db"] };
    const waits = { ...job(["local"]), locks: ["db"] };
    const usual = new Map([
      [holder.id, 4 * MIN],
      [waits.id, MIN],
    ]);
    expect(estimateStarts([holder, waits], [new LocalTarget({ slots: 2 })], usual, 0)).toEqual(
      new Map([[waits.id, 4 * MIN]]),
    );
  });
});
