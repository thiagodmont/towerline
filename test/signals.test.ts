import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Job } from "../src/model.ts";
import { shellWord, signalsText, signalsView, sinceFlag, waitedForLock } from "../src/signals.ts";
import { signalJobs, signalsAt } from "./fixtures/jobs.ts";

const MIN = 60_000;
const DAY = 24 * 3600_000;
const WEEK = 7 * DAY;
const NOW = 1_800_000_000_000;

let next = 0;
/** A job queued `ago` ms before NOW, that waited `waited` and ran `ran` (`null`: never started), ended as `state`. */
function job(fields: Partial<Job> & { ago: number; waited?: number; ran?: number | null }): Job {
  const { ago, waited = 0, ran = MIN, ...rest } = fields;
  const createdAt = NOW - ago;
  const startedAt = ran === null ? null : createdAt + waited;
  return {
    id: `j${next++}`,
    project: "web",
    name: "e2e",
    command: ["x"],
    weight: 1,
    targets: ["local"],
    state: "passed",
    target: ran === null ? null : "local",
    createdAt,
    startedAt,
    endedAt: ran === null ? createdAt + waited : (startedAt as number) + ran,
    exitCode: 0,
    log: null,
    ...rest,
  };
}

function signal(jobs: Job[], kind: string, filter: { stretch?: number; project?: string } = {}) {
  const view = signalsView(jobs, NOW, { stretch: WEEK, ...filter });
  return view.signals.find((s) => s.kind === kind);
}

describe("the sample", () => {
  it("is what docs/samples shows of signals: scripts and agents read it", () => {
    const sample = JSON.parse(readFileSync(join(import.meta.dir, "..", "docs", "samples", "signals.json"), "utf8"));
    expect(signalsView(signalJobs, signalsAt, { stretch: WEEK })).toEqual(sample);
  });
});

describe("waiting", () => {
  // Something runs on the target the whole hour: jobs queued then wait for a slot.
  const holder = job({ id: "holder", project: "api", name: "unit", ago: 60 * MIN, ran: 59 * MIN });

  it("for a slot: a started job that waited a second or more while something ran on its target", () => {
    const waits = [
      job({ ago: 30 * MIN, waited: 12 * MIN, waitLoad: 0.1 }),
      job({ ago: 20 * MIN, waited: 4 * MIN, waitLoad: 0.5 }),
      // Under a second; and one canceled while it waited, which cost no run.
      job({ ago: 10 * MIN, waited: 900 }),
      job({ ago: 10 * MIN, waited: 5 * MIN, ran: null, state: "canceled" }),
    ];
    const slot = signal([holder, ...waits], "slot-wait");
    expect(slot).toMatchObject({ ms: 16 * MIN, runs: 2, shown: true });
    // By the time each waited: (12 × 0.1 + 4 × 0.5) / 16.
    expect(slot?.load).toBeCloseTo(0.2);
    expect(slot?.rows).toEqual([
      {
        project: "web",
        name: "e2e",
        ms: 16 * MIN,
        runs: 2,
        ids: [waits[1], waits[0]].map((j) => (j as Job).id),
        history: ["towerline", "history", "--project", "web", "--name", "e2e", "--since", "7d"],
      },
    ]);
  });

  it("for neither, when nothing ran on its target meanwhile (an agent that restarted)", () => {
    expect(signal([job({ ago: 30 * MIN, waited: 15 * MIN })], "slot-wait")?.runs).toBe(0);
    const elsewhere = { ...holder, target: "cloud" };
    expect(signal([elsewhere, job({ ago: 30 * MIN, waited: 15 * MIN })], "slot-wait")?.runs).toBe(0);
  });

  it("for a lock: it names one, and a job holding one of them ran while it waited", () => {
    const locked = job({ ago: 30 * MIN, waited: 12 * MIN, locks: ["db", "port"] });
    const holding = job({ project: "api", name: "it", ago: 40 * MIN, ran: 20 * MIN, locks: ["port"] });
    expect(waitedForLock(locked, [holding, locked], NOW)).toBe(true);
    expect(signal([holding, locked], "lock-wait")).toMatchObject({ ms: 12 * MIN, runs: 1, shown: true, load: null });
    expect(signal([holding, locked], "slot-wait")?.runs).toBe(0);
    // A holder of another lock, one that ended before it was queued, or one that never started hold nothing of it.
    const other = { ...holding, locks: ["cache"] };
    const before = job({ ago: 50 * MIN, ran: 5 * MIN, locks: ["port"] });
    const never = job({ ago: 40 * MIN, ran: null, state: "canceled", locks: ["port"] });
    for (const not of [other, before, never]) expect(waitedForLock(locked, [not, locked], NOW)).toBe(false);
    expect(waitedForLock(job({ ago: 30 * MIN, waited: MIN }), [holding], NOW)).toBe(false);
    // One for the target it ran on: not one of another target, its own or the other's.
    const on = (target: string, locksOn: Record<string, string[]>) => ({ ...locked, locks: [], target, locksOn });
    const heldHere = { ...holding, locks: [], locksOn: { local: ["port"], github: ["quota"] } };
    expect(waitedForLock(on("local", { local: ["port"] }), [heldHere], NOW)).toBe(true);
    expect(waitedForLock(on("github", { local: ["port"], github: ["quota"] }), [heldHere], NOW)).toBe(false);
    // A job still waiting waits until now.
    const waiting = { ...job({ ago: 10 * MIN, locks: ["port"] }), startedAt: null, endedAt: null, state: "queued" };
    expect(waitedForLock(waiting as Job, [{ ...holding, endedAt: null }], NOW)).toBe(true);
  });

  it("says the machine's load only once it was read for most of the time waited", () => {
    const read = job({ ago: 30 * MIN, waited: 4 * MIN, waitLoad: 0.9 });
    const unread = job({ ago: 20 * MIN, waited: 6 * MIN });
    expect(signal([holder, read, unread], "slot-wait")?.load).toBeNull();
    expect(signal([holder, unread], "slot-wait")?.load).toBeNull();
    expect(signal([holder, read, { ...unread, waitLoad: 0.4 }], "slot-wait")?.load).toBeCloseTo(0.6);
  });
});

describe("flaky runs", () => {
  it("are the failed runs of a commit its job also passed on, before or after; their time is what they ran", () => {
    const jobs = [
      job({ ago: 3 * DAY, commit: "c1", state: "passed" }),
      job({ ago: 2 * DAY, commit: "c1", state: "failed", exitCode: 1, ran: 12 * MIN }),
      job({ ago: DAY, commit: "c2", state: "failed", exitCode: 1, ran: 3 * MIN }),
      job({ ago: DAY - MIN, commit: "c2", state: "passed" }),
      // A commit that only failed; another job's pass; no commit; a tree with changes; a command that couldn't run.
      job({ ago: DAY, commit: "c3", state: "failed", exitCode: 1, ran: 30 * MIN }),
      job({ ago: DAY, commit: "c3", name: "unit", state: "passed" }),
      job({ ago: DAY, state: "failed", exitCode: 1, ran: 30 * MIN }),
      job({ ago: DAY, state: "passed" }),
      job({ ago: DAY, commit: "c4", state: "failed", exitCode: 1, ran: 30 * MIN }),
      job({ ago: DAY, commit: "c4", state: "passed", dirty: true }),
      job({ ago: DAY, commit: "c5", state: "failed", exitCode: 1, ran: 30 * MIN, dirty: true }),
      job({ ago: DAY, commit: "c5", state: "passed" }),
      job({ ago: DAY, commit: "c6", state: "failed", exitCode: 125, ran: 30 * MIN }),
      job({ ago: DAY, commit: "c6", state: "failed", exitCode: 127, ran: 30 * MIN }),
      job({ ago: DAY, commit: "c6", state: "passed" }),
    ];
    const flaky = signal(jobs, "flaky");
    expect(flaky).toMatchObject({ ms: 15 * MIN, runs: 2, shown: true });
    expect(flaky?.rows[0]?.ids).toEqual([jobs[2], jobs[1]].map((j) => (j as Job).id));
    expect(flaky?.rows[0]?.history).toEqual([
      ...["towerline", "history", "--project", "web", "--name", "e2e", "--state", "failed", "--since", "7d"],
    ]);
    // A failure before the stretch isn't in it, though its pass is.
    expect(signal(jobs, "flaky", { stretch: 36 * 3600_000 })).toMatchObject({ ms: 3 * MIN, runs: 1 });
  });
});

describe("the same commit passing again", () => {
  it("counts each pass after the first, which may be before the stretch", () => {
    const jobs = [
      job({ ago: 9 * DAY, commit: "c1", ran: 6 * MIN }),
      job({ ago: 2 * DAY, commit: "c1", ran: 7 * MIN }),
      job({ ago: DAY, commit: "c1", ran: 8 * MIN }),
      // Once is no rerun; a pass with changes in its tree ran something else.
      job({ ago: DAY, commit: "c2", ran: 50 * MIN }),
      job({ ago: DAY / 2, commit: "c2", ran: 50 * MIN, dirty: true }),
    ];
    expect(signal(jobs, "rerun")).toMatchObject({ ms: 15 * MIN, runs: 2, shown: true });
    expect(signal(jobs, "rerun")?.rows[0]?.history).toContain("passed");
  });
});

describe("runs canceled late", () => {
  it("are those canceled, or replaced, after running half their usual time or more", () => {
    // A usual time of 20 min: the median of three passed runs.
    const usual = [1, 2, 3].map((i) => job({ ago: i * DAY, ran: 20 * MIN }));
    const jobs = [
      ...usual,
      job({ ago: DAY, state: "canceled", exitCode: null, ran: 10 * MIN }),
      job({ ago: DAY, state: "canceled", exitCode: null, ran: 15 * MIN, replacedBy: "jnew" }),
      // Early, never started, or a job with no usual time yet.
      job({ ago: DAY, state: "canceled", exitCode: null, ran: 9 * MIN }),
      job({ ago: DAY, state: "canceled", exitCode: null, ran: null }),
      job({ ago: DAY, name: "unit", state: "canceled", exitCode: null, ran: 40 * MIN }),
    ];
    const late = signal(jobs, "canceled-late");
    expect(late).toMatchObject({ ms: 25 * MIN, runs: 2, shown: true });
    expect(late?.rows[0]?.history).toEqual([
      ...["towerline", "history", "--project", "web", "--name", "e2e"],
      ...["--state", "canceled,replaced", "--since", "7d"],
    ]);
  });
});

describe("what shows", () => {
  it("a signal that covers 10 minutes and 1% of the time run, most time first; the others are listed", () => {
    // 40 h run: 1% is 24 min.
    const runs = Array.from({ length: 40 }, (_, i) => job({ ago: (i + 1) * 3600_000, ran: 60 * MIN }));
    const holder = job({ project: "api", name: "unit", ago: 30 * MIN, ran: 29 * MIN });
    const wait = (ms: number) => job({ ago: 28 * MIN, waited: ms, ran: MIN });
    const view = signalsView([...runs, holder, wait(20 * MIN)], NOW, { stretch: WEEK });
    expect(view).toMatchObject({
      ended: 42,
      ranMs: 40 * 60 * MIN + 30 * MIN,
      minMs: Math.ceil((40 * 60 + 30) * MIN * 0.01),
    });
    expect(view.signals.map((s) => [s.kind, s.shown])).toEqual([
      ["slot-wait", false],
      ["lock-wait", false],
      ["flaky", false],
      ["rerun", false],
      ["canceled-late", false],
    ]);
    const shown = signalsView([...runs, holder, wait(25 * MIN)], NOW, { stretch: WEEK }).signals[0];
    expect(shown).toMatchObject({ kind: "slot-wait", shown: true });
    // With little run, 10 minutes still.
    expect(signalsView([holder, wait(9 * MIN)], NOW, { stretch: WEEK })).toMatchObject({ minMs: 10 * MIN });
    expect(signal([holder, wait(9 * MIN)], "slot-wait")?.shown).toBe(false);
  });

  it("only the jobs of `--project`, the time run among them too", () => {
    const jobs = [
      job({ project: "api", ago: DAY, ran: 300 * MIN }),
      job({ ago: DAY, commit: "c", ran: 11 * MIN }),
      job({ ago: DAY / 2, commit: "c", ran: 11 * MIN }),
    ];
    const view = signalsView(jobs, NOW, { stretch: WEEK, project: "web" });
    expect(view.ranMs).toBe(22 * MIN);
    expect(view.signals[0]).toMatchObject({ kind: "rerun", shown: true });
  });

  it("asks `history` for as many runs as it has of the job in those states, past its 20", () => {
    const jobs = Array.from({ length: 25 }, (_, i) => job({ ago: (i + 1) * 3600_000, commit: "c" }));
    expect(signal(jobs, "rerun")?.rows[0]?.history.slice(-2)).toEqual(["-n", "25"]);
  });
});

describe("in words", () => {
  it("each signal that shows, with its rows and the command that lists them, then those that didn't", () => {
    expect(signalsText(signalsView(signalJobs, signalsAt, { stretch: WEEK }))).toBe(
      [
        "in the last 7 days: 1 h 49 min run; a signal shows from 10 min",
        "",
        "waiting for a slot: 42 min over 6 runs",
        "  the machine was 20% busy while they waited: another slot, or a lower weight, may help",
        "  42 min  web › e2e  6 runs  towerline history --project web --name e2e --since 7d",
        "",
        "waiting for a lock: 12 min over 1 run",
        "  12 min  cli › test  1 run  towerline history --project cli --name test --since 7d",
        "",
        "flaky runs (failed on a commit that also passed): 10 min over 1 run",
        "  10 min  web › e2e  1 run  towerline history --project web --name e2e --state failed --since 7d",
        "",
        "no sign of: the same commit passed again: 1 run, 8 min; canceled after half the usual time or more",
        "",
      ].join("\n"),
    );
  });

  it("a busy machine, names to quote, and short times", () => {
    const holder = job({ project: "api", name: "unit", ago: 60 * MIN, ran: 59 * MIN });
    const odd = { project: "it's", name: "tests (stand-in)\u001b" };
    const waits = [
      job({ ...odd, ago: 30 * MIN, waited: 11 * MIN, waitLoad: 0.8 }),
      job({ ago: 20 * MIN, waited: 30_000, waitLoad: 0.8 }),
    ];
    const text = signalsText(signalsView([holder, ...waits], NOW, { stretch: 90 * MIN }));
    expect(text).toContain("in the last 90 minutes: 1 h 1 min run; a signal shows from 10 min\n");
    expect(text).toContain("the machine was 80% busy while they waited: it had little to spare for another slot\n");
    expect(text).toContain(
      "  11 min  it's › tests (stand-in)?  1 run  towerline history --project 'it'\\''s' --name 'tests (stand-in)?' --since 90m\n",
    );
    expect(text).toContain(
      "    30 s  web › e2e                 1 run  towerline history --project web --name e2e --since 90m\n",
    );
  });

  it("says when how busy the machine was isn't known", () => {
    const holder = job({ project: "api", name: "unit", ago: 60 * MIN, ran: 59 * MIN });
    const text = signalsText(
      signalsView([holder, job({ ago: 30 * MIN, waited: 11 * MIN })], NOW, { stretch: 90 * MIN }),
    );
    expect(text).toContain(
      "waiting for a slot: 11 min over 1 run\n  how busy the machine was while they waited isn't known: agents read it from 0.6.0",
    );
  });

  it("says when nothing ran", () => {
    expect(signalsText(signalsView([], NOW, { stretch: DAY }))).toBe("no job ended in the last 1 day\n");
  });
});

describe("words for the shell", () => {
  it("quote what the shell would read otherwise", () => {
    expect(["web", "a b", "it's", "", "7d", "x;y"].map(shellWord)).toEqual([
      "web",
      "'a b'",
      "'it'\\''s'",
      "''",
      "7d",
      "'x;y'",
    ]);
    expect([7 * DAY, 24 * 3600_000, 36 * 3600_000, 90 * MIN].map(sinceFlag)).toEqual(["7d", "1d", "36h", "90m"]);
  });
});
