import { describe, expect, it } from "bun:test";
import { MOST_LANES, placeJobs, waitingSteps } from "../src/lanes.ts";
import type { Job } from "../src/model.ts";

let next = 0;
/** A job queued at `queued`, started at `started` (null: never), ended at `ended` (null: still going). */
function job(queued: number, started: number | null, ended: number | null, fields: Partial<Job> = {}): Job {
  return {
    id: `j${next++}`,
    project: "web",
    name: "e2e",
    command: ["x"],
    weight: 1,
    targets: ["local"],
    state: ended === null ? (started === null ? "queued" : "running") : "passed",
    target: started === null ? null : "local",
    createdAt: queued,
    startedAt: started,
    endedAt: ended,
    exitCode: null,
    log: null,
    ...fields,
  };
}

describe("lanes", () => {
  it("lay each started job on the first lanes free, as many as its weight", () => {
    const jobs = [
      job(0, 0, 50),
      job(0, 10, 30),
      job(0, 30, 60),
      // Weight 2: both lanes, once both are free.
      job(0, 60, 80, { weight: 2 }),
      // Never started, or on no target: on no lane.
      job(0, null, 5, { state: "canceled" }),
    ];
    const [local] = placeJobs(jobs, 0, 100, () => 2);
    expect(local?.target).toBe("local");
    expect(local?.lanes).toBe(2);
    expect(local?.placed.map((p) => [p.job.id, p.lanes, p.start, p.end])).toEqual([
      [(jobs[0] as Job).id, [0], 0, 50],
      [(jobs[1] as Job).id, [1], 10, 30],
      [(jobs[2] as Job).id, [1], 30, 60],
      [(jobs[3] as Job).id, [0, 1], 60, 80],
    ]);
  });

  it("take more lanes than slots when more ran at once (the slots were more then), and run up to the end", () => {
    const [local] = placeJobs([job(0, 0, null), job(0, 1, null), job(0, 2, 3)], 0, 10, () => 1);
    expect(local?.lanes).toBe(3);
    expect(local?.placed.map((p) => [p.lanes, p.end])).toEqual([
      [[0], 10],
      [[1], 10],
      [[2], 3],
    ]);
  });

  it("are beside the slots for the jobs that took none, however many slots there were", () => {
    const none = (from: number, to: number) => job(0, from, to, { weight: 0 });
    const [local] = placeJobs(
      [job(0, 0, 50), none(5, 20), none(10, 30), none(20, 40), job(0, 30, 60)],
      0,
      100,
      () => 1,
    );
    expect(local).toMatchObject({ lanes: 4, beside: 2 });
    expect(local?.placed.map((p) => p.lanes)).toEqual([[0], [2], [3], [2], [1]]);
    // On another machine it took a slot, as any job.
    const there = job(0, 0, 50, { weight: 0, target: "machine", remote: { id: "phone" } });
    const [phone] = placeJobs([there], 0, 100, () => 1);
    expect(phone).toMatchObject({ lanes: 1, placed: [{ lanes: [0] }] });
    expect(phone).not.toHaveProperty("beside");
  });

  it("are each machine's own, of the user's others", () => {
    const on = (id: string, from: number) => job(0, from, from + 50, { target: "machine", remote: { id } });
    const jobs = [on("tower", 0), job(0, 0, 50), on("phone", 10), on("tower", 20)];
    const places = placeJobs(jobs, 0, 100, (_, machine) => (machine === "phone" ? 3 : 1));
    expect(places.map((t) => [t.target, t.machine, t.lanes, t.placed.length])).toEqual([
      ["local", null, 1, 1],
      ["machine", "phone", 3, 1],
      ["machine", "tower", 2, 2],
    ]);
  });

  it("are no more than it can draw, whatever slots a machine says, but for jobs that ran at once", () => {
    const there = job(0, 0, 50, { target: "machine", remote: { id: "phone" } });
    expect(placeJobs([there], 0, 100, () => Number.MAX_SAFE_INTEGER)[0]?.lanes).toBe(MOST_LANES);
    const many = Array.from({ length: MOST_LANES + 1 }, () => job(0, 0, 50));
    expect(placeJobs(many, 0, 100, () => Number.MAX_SAFE_INTEGER)[0]?.lanes).toBe(MOST_LANES + 1);
  });

  it("keep only what ran in the stretch, by target, and at least one lane", () => {
    const jobs = [job(0, 0, 5), job(0, 200, 300), job(0, 50, 60, { target: "cloud" }), job(0, 20, 150)];
    const targets = placeJobs(jobs, 10, 100, () => 0);
    expect(targets.map((t) => [t.target, t.lanes, t.placed.map((p) => p.job.id)])).toEqual([
      ["cloud", 1, [(jobs[2] as Job).id]],
      ["local", 1, [(jobs[3] as Job).id]],
    ]);
    expect(placeJobs([], 0, 1, () => 1)).toEqual([]);
  });
});

describe("waiting", () => {
  it("counts the jobs that waited, step by step, within the stretch", () => {
    const jobs = [
      job(10, 30, 40),
      job(20, 30, 50),
      // Canceled while it waited: until it ended. Still waiting: until the end. Never waited: nothing.
      job(25, null, 35, { state: "canceled" }),
      job(70, null, null),
      job(80, 80, 90),
      // Before the stretch, and through its start.
      job(-50, -40, -30),
      job(-10, 15, 20),
    ];
    expect(waitingSteps(jobs, 0, 100)).toEqual([
      { at: 0, waiting: 1 },
      { at: 10, waiting: 2 },
      { at: 15, waiting: 1 },
      { at: 20, waiting: 2 },
      { at: 25, waiting: 3 },
      { at: 30, waiting: 1 },
      { at: 35, waiting: 0 },
      { at: 70, waiting: 1 },
    ]);
    expect(waitingSteps([], 0, 100)).toEqual([{ at: 0, waiting: 0 }]);
  });
});
