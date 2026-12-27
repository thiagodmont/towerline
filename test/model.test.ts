import { describe, expect, it } from "bun:test";
import {
  badLock,
  FINAL,
  invalid,
  type Job,
  type JobRequest,
  LocalTarget,
  MOST_APART,
  mayMove,
  STATES,
} from "../src/model.ts";

const request: JobRequest = {
  project: "web",
  name: "browser tests",
  command: ["pnpm", "test"],
  weight: 1,
  targets: ["local"],
};

function job(id: string, weight = 1): Job {
  return {
    ...request,
    id,
    weight,
    state: "queued",
    target: null,
    createdAt: 0,
    startedAt: null,
    endedAt: null,
    exitCode: null,
    log: null,
  };
}

describe("a job's states", () => {
  it("move as docs/PLAN.md draws them", () => {
    expect(mayMove("queued", "running")).toBe(true);
    expect(mayMove("queued", "canceled")).toBe(true);
    expect(mayMove("queued", "failed")).toBe(true);
    for (const end of ["passed", "failed", "canceled", "lost"] as const) expect(mayMove("running", end)).toBe(true);
    expect(mayMove("queued", "passed")).toBe(false);
    expect(mayMove("queued", "lost")).toBe(false);
    expect(mayMove("running", "queued")).toBe(false);
  });

  it("never leave a final state", () => {
    for (const from of FINAL) for (const to of STATES) expect(mayMove(from, to)).toBe(false);
    expect([...FINAL].sort()).toEqual(["canceled", "failed", "lost", "passed"]);
  });
});

describe("a request", () => {
  const targets = [new LocalTarget({ slots: 2 }), new LocalTarget({ name: "big", slots: 8 })];

  it("is queued when it names its project, name, command, weight and known targets", () => {
    expect(invalid(request, targets)).toBeUndefined();
    expect(invalid({ ...request, commit: "abc123", weight: 8, targets: ["local", "big"] }, targets)).toBeUndefined();
  });

  it("is refused, saying why, when something is missing or wrong", () => {
    const cases: [Partial<JobRequest>, string][] = [
      [{ project: " " }, "a job needs a project"],
      [{ name: "" }, "a job needs a name"],
      [{ command: [] }, "a job needs a command"],
      [{ weight: -1 }, "a job's weight is a whole number, 0 or more"],
      [{ weight: 1.5 }, "a job's weight is a whole number, 0 or more"],
      [{ locksOn: { local: ["no space"] } }, badLock("no space") as string],
      [
        { locks: ["a"], locksOn: { local: Array.from({ length: 16 }, (_, i) => `l${i}`) } },
        "a job names at most 16 locks",
      ],
      [{ targets: [] }, "a job needs at least one target"],
      [{ targets: ["local", "local"] }, "a job lists a target twice"],
      [{ targets: ["mars"] }, "no target is called `mars`"],
      [{ weight: 3 }, "no target it lists has room for a job of weight 3"],
    ];
    for (const [change, why] of cases) expect(invalid({ ...request, ...change }, targets)).toBe(why);
  });
});

describe("the local target", () => {
  it("has 1 slot by default, and as many as it's given", () => {
    expect(new LocalTarget()).toMatchObject({ name: "local", slots: 1 });
    expect(new LocalTarget({ slots: 4 }).slots).toBe(4);
  });

  it("refuses a number of slots that isn't a whole number, 0 or more", () => {
    for (const slots of [-1, 1.5, Number.NaN]) expect(() => new LocalTarget({ slots })).toThrow(RangeError);
  });

  it("with no slots, leaves it to a workflow job's other target to say why none takes it", () => {
    const local = new LocalTarget({ slots: 0 });
    const cloud = { name: "cloud", runsJobs: true, fits: () => true, unavailable: () => "no sign-in" } as never;
    const job = { project: "p", name: "n", command: ["true"], weight: 1, targets: ["local", "cloud"] };
    const steps = { spec: {}, runsOn: ["ubuntu-latest"] } as never;
    expect(invalid({ ...job, steps }, [local, cloud])).toBe("`cloud` doesn't take it: no sign-in");
    expect(invalid(job, [local, cloud])).toContain("`local` doesn't take it: this machine runs no jobs itself");
  });

  it("takes no job with no slots, saying how it gets one, and takes them again with some", () => {
    const local = new LocalTarget({ slots: 0 });
    expect(local.unavailable()).toContain("runs no jobs itself: it has 0 slots (`towerline config set slots 1`");
    local.resize(1);
    expect(local.unavailable()).toBeUndefined();
  });

  it("fits a job no heavier than its slots, and has room while the running jobs leave enough", () => {
    const local = new LocalTarget({ slots: 3 });
    expect(local.fits({ weight: 3 })).toBe(true);
    expect(local.fits({ weight: 4 })).toBe(false);
    expect(local.hasRoom({ weight: 2 }, [{ weight: 1 }])).toBe(true);
    expect(local.hasRoom({ weight: 2 }, [{ weight: 1 }, { weight: 1 }])).toBe(false);
    expect(local.hasRoom({ weight: 3 }, [])).toBe(true);
  });

  it("runs jobs that take no slot beside its slots, a few at once, and none when it has no slots", () => {
    const local = new LocalTarget({ slots: 1 });
    const none = { weight: 0 };
    expect(local.fits(none)).toBe(true);
    expect(local.hasRoom(none, [{ weight: 1 }])).toBe(true);
    const most = Array.from({ length: MOST_APART }, () => none);
    expect(local.hasRoom(none, most.slice(1))).toBe(true);
    expect(local.hasRoom(none, most)).toBe(false);
    // They take none of its slots.
    expect(local.hasRoom({ weight: 1 }, most)).toBe(true);
    local.resize(0);
    expect([local.fits(none), local.hasRoom(none, [])]).toEqual([false, false]);
  });

  it("only hands out the slot on start, and follows the job until the run says how it ended", async () => {
    const started: string[] = [];
    const local = new LocalTarget({ onStart: (j) => void started.push(j.id) });
    const a = job("a");
    expect(await local.start(a)).toEqual({ log: null });
    expect(started).toEqual(["a"]);
    expect(await local.status(a)).toEqual({ state: "running" });
    local.ended(a, { state: "failed", exitCode: 2 });
    expect(await local.status(a)).toEqual({ state: "failed", exitCode: 2 });
    // The first end it's told is the one it keeps.
    local.ended(a, { state: "lost", exitCode: null });
    expect(await local.status(a)).toEqual({ state: "failed", exitCode: 2 });
  });

  it("doesn't count a job as started when handing out its slot fails", async () => {
    const local = new LocalTarget({
      onStart: () => {
        throw new Error("the run went away");
      },
      onCancel: () => {
        throw new Error("nothing to cancel");
      },
    });
    const a = job("a");
    await expect(local.start(a)).rejects.toThrow("the run went away");
    expect(await local.status(a)).toEqual({ state: "lost", exitCode: null });
    await local.cancel(a);
  });

  it("says a job it doesn't know (never started, or forgotten) is lost", async () => {
    const local = new LocalTarget();
    expect(await local.status(job("x"))).toEqual({ state: "lost", exitCode: null });
    const a = job("a");
    await local.start(a);
    local.forget(a);
    expect(await local.status(a)).toEqual({ state: "running" });
    local.ended(a, { state: "passed", exitCode: 0 });
    local.forget(a);
    expect(await local.status(a)).toEqual({ state: "lost", exitCode: null });
  });

  it("asks the run to stop on cancel, only while the job runs", async () => {
    const stopped: string[] = [];
    const local = new LocalTarget({ onCancel: (j) => void stopped.push(j.id) });
    const a = job("a");
    await local.cancel(a);
    expect(stopped).toEqual([]);
    await local.start(a);
    await local.cancel(a);
    expect(stopped).toEqual(["a"]);
    local.ended(a, { state: "canceled", exitCode: null });
    await local.cancel(a);
    expect(stopped).toEqual(["a"]);
  });

  it("works without hooks, and keeps no log: the output stays in the run's terminal", async () => {
    const local = new LocalTarget();
    const a = job("a");
    await local.start(a);
    await local.cancel(a);
    expect(await local.logs(a)).toBeNull();
  });
});
