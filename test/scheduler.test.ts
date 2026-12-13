import { describe, expect, it } from "bun:test";
import { type Job, type JobState, LocalTarget } from "../src/model.ts";
import { schedule } from "../src/scheduler.ts";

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
