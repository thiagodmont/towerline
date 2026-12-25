import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ago,
  historyText,
  historyView,
  isSlow,
  meanwhile,
  parseStretch,
  percent,
  percentile,
  ranMs,
  readSince,
  statsText,
  statsView,
  trend,
  usualTimes,
  waitedMs,
} from "../src/history.ts";
import type { Job } from "../src/model.ts";
import { bytes } from "../src/size.ts";
import { history, historyAt } from "./fixtures/jobs.ts";

const sample = (name: string) => JSON.parse(readFileSync(join(import.meta.dir, "..", "docs", "samples", name), "utf8"));

const MIN = 60_000;
const DAY = 24 * 3600_000;
const NOW = 1_800_000_000_000;

let next = 0;
/** A job that was queued `queued` ms before NOW, waited `waited`, ran `ran`, and ended as `state`. */
function job(fields: Partial<Job> & { ago: number; waited?: number; ran?: number | null } = { ago: 0 }): Job {
  const { ago: before, waited = 0, ran = MIN, ...rest } = fields;
  const createdAt = NOW - before;
  const startedAt = ran === null ? null : createdAt + waited;
  const endedAt = ran === null ? createdAt + waited : (startedAt as number) + ran;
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
    endedAt,
    exitCode: 0,
    log: null,
    ...rest,
  };
}

describe("stretches", () => {
  it("take minutes, hours or days, up to 30 days", () => {
    expect(parseStretch("90m")).toBe(90 * MIN);
    expect(parseStretch("24h")).toBe(DAY);
    expect(parseStretch("7d")).toBe(7 * DAY);
    expect(parseStretch("30d")).toBe(30 * DAY);
    expect(parseStretch("31d")).toMatch(/30 days at most/);
    for (const bad of ["7", "0d", "1w", "-1d", "1.5h", ""]) expect(parseStretch(bad)).toMatch(/minutes, hours or days/);
  });

  it("are read with the one before, and 30 days at least for usual times", () => {
    expect(readSince(NOW, DAY)).toBe(NOW - 30 * DAY);
    expect(readSince(NOW, 20 * DAY)).toBe(NOW - 40 * DAY);
  });
});

describe("a job's times", () => {
  it("waited until it started, or until it ended when it never did; ran from start to end, unless lost", () => {
    const ran = job({ ago: 10 * MIN, waited: 2 * MIN, ran: 3 * MIN });
    expect([waitedMs(ran), ranMs(ran)]).toEqual([2 * MIN, 3 * MIN]);
    const canceled = job({ ago: 10 * MIN, waited: 4 * MIN, ran: null, state: "canceled" });
    expect([waitedMs(canceled), ranMs(canceled)]).toEqual([4 * MIN, null]);
    expect(ranMs({ ...ran, state: "lost" })).toBeNull();
    expect(waitedMs({ ...ran, startedAt: null, endedAt: null, state: "queued" })).toBeNull();
  });

  it("percentiles are nearest-rank", () => {
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([4, 1, 3, 2], 0.5)).toBe(2);
    expect(percentile([4, 1, 3, 2], 0.9)).toBe(4);
    expect(percentile([7], 0.9)).toBe(7);
  });

  it("a usual time is the median of 3 passed runs at least in the last 30 days; slow is 1.5 times it and 30 s more", () => {
    const runs = [1, 2, 3].map((m) => job({ ago: DAY, ran: m * MIN }));
    const old = job({ ago: 40 * DAY, ran: 100 * MIN });
    const failed = job({ ago: DAY, ran: 50 * MIN, state: "failed", exitCode: 1 });
    const other = job({ ago: DAY, name: "unit" });
    const usual = usualTimes([...runs, old, failed, other], NOW);
    expect(usual.get(JSON.stringify(["web", "e2e"]))).toBe(2 * MIN);
    expect(usual.has(JSON.stringify(["web", "unit"]))).toBe(false);
    expect(isSlow(3 * MIN, 2 * MIN)).toBe(true);
    expect(isSlow(2.5 * MIN, 2 * MIN)).toBe(false);
    // 1.5 times, but not 30 s more.
    expect(isSlow(30_000, 10_000)).toBe(false);
    expect(isSlow(null, MIN)).toBe(false);
    expect(isSlow(10 * MIN, undefined)).toBe(false);
  });

  it("what ran meanwhile: the jobs on its target whose run overlaps its wait", () => {
    const waiting = job({ ago: 10 * MIN, waited: 5 * MIN });
    const before = job({ ago: 12 * MIN, ran: 3 * MIN }); // ran until 9 min ago: overlaps
    const after = job({ ago: 4 * MIN }); // started after it did
    const done = job({ ago: 30 * MIN }); // ended before it was queued
    const elsewhere = job({ ago: 12 * MIN, ran: 3 * MIN, target: "mac-mini" });
    const running = job({ ago: 11 * MIN, state: "running", endedAt: null });
    expect(meanwhile(waiting, [waiting, before, after, done, elsewhere, running], NOW)).toEqual([before, running]);
    // One that never started waited on the targets it listed.
    const canceled = { ...waiting, startedAt: null, target: null, state: "canceled" as const };
    expect(meanwhile(canceled, [before], NOW)).toEqual([before]);
    // One that started as it was queued waited for nothing, whatever ran then.
    const atOnce = job({ ago: 10 * MIN });
    expect(meanwhile(atOnce, [atOnce, before], NOW)).toEqual([]);
  });

  it("a trend needs 5 passed runs now and before", () => {
    expect(trend([1, 1, 1, 1, 1], [2, 2, 2, 2])).toBeNull();
    expect(trend([3, 3, 3, 3, 3], [2, 2, 2, 2, 2])).toBeCloseTo(0.5);
    expect(trend([1, 1, 1, 1, 1], [0, 0, 0, 0, 0])).toBeNull();
  });

  it("ago is short", () => {
    expect([ago(-5), ago(40_000), ago(12 * MIN), ago(5 * 3600_000), ago(3 * DAY)]).toEqual([
      "0 s",
      "40 s",
      "12 min",
      "5 h",
      "3 d",
    ]);
  });
});

/** Five passed runs of web › e2e in each of the last two weeks (2 min, then 2 min 30 s), and a few others. */
function fortnight(): Job[] {
  const before = [0, 1, 2, 3, 4].map((i) => job({ ago: 8 * DAY + i * MIN, ran: 2 * MIN }));
  const now = [0, 1, 2, 3, 4].map((i) => job({ ago: DAY + i * MIN, ran: 2.5 * MIN, commit: "abcdef0123" }));
  const slow = job({ ago: 3 * 3600_000, ran: 9 * MIN, state: "failed", exitCode: 1, waited: 2 * MIN });
  const replaced = job({ ago: 2 * 3600_000, ran: null, waited: MIN, state: "canceled", replacedBy: "jX" });
  const lost = job({ ago: 3600_000, state: "lost", exitCode: null });
  const unit = job({ ago: 30 * MIN, project: "api", name: "unit", ran: 20_000 });
  return [...before, ...now, slow, replaced, lost, unit];
}

describe("CPU and memory", () => {
  const GB = 1024 ** 3;
  const heavy = () => [
    job({ ago: 3 * MIN, waited: 30_000, cpuP95: 0.8, cpuAvg: 0.5, peakRss: 2 * GB, waitLoad: 0.9 }),
    job({ ago: 2 * MIN, cpuP95: 0.4, peakRss: 0.5 * GB }),
    job({ ago: MIN, cpuP95: 0.6, peakRss: 0.9 * GB }),
    // A run whose run measured nothing (one from before, or too short): it counts for neither.
    job({ ago: MIN, state: "failed", exitCode: 1 }),
    // A failed run that was measured counts: how heavy a run is doesn't depend on its passing.
    job({ ago: 5 * MIN, state: "failed", exitCode: 1, cpuP95: 0.95, peakRss: 3 * GB }),
  ];

  it("shows each run's, and how busy the machine was while it waited, in history", () => {
    const view = historyView(heavy(), NOW, { stretch: DAY, limit: 20 });
    expect(view.jobs.map((j) => [j.cpuP95, j.cpuAvg, j.peakRss, j.waitLoad])).toEqual([
      [null, null, null, null],
      [0.6, null, 0.9 * GB, null],
      [0.4, null, 0.5 * GB, null],
      [0.8, 0.5, 2 * GB, 0.9],
      [0.95, null, 3 * GB, null],
    ]);
    const lines = historyText(view).split("\n");
    expect(lines.find((line) => line.includes("cpu p95 80%"))).toMatch(
      /: waited 30 s \(machine 90% busy\), ran 1 min 0 s(?: \(usual [^)]*\))?; cpu p95 80%, peak 2 GB$/,
    );
    expect(lines.filter((line) => line.includes("failed"))[0]).not.toContain("cpu");
    // A wait under a second says nothing of the machine.
    const short = historyView([job({ ago: MIN, waited: 400, waitLoad: 0.5 })], NOW, { stretch: DAY, limit: 1 });
    expect(historyText(short)).not.toContain("machine");
  });

  it("gives each job's median CPU p95 and its highest peak in stats", () => {
    const [row] = statsView(heavy(), NOW, { stretch: DAY }).rows;
    // The median of 0.4, 0.6, 0.8 and 0.95 (nearest rank), and the failed run's peak.
    expect([row?.cpuP95, row?.peakRss]).toEqual([0.6, 3 * GB]);
    expect(statsText(statsView(heavy(), NOW, { stretch: DAY }))).toMatch(
      /\nweb › e2e .* 60% +3 GB +only 3 passed runs\n/,
    );
  });

  it("are said in a few words", () => {
    expect([0, 0.004, 0.5, 1].map(percent)).toEqual(["0%", "0%", "50%", "100%"]);
    const [KB, MB, GB] = [1024, 1024 ** 2, 1024 ** 3];
    expect(
      [512, 999, 1000, KB, 640 * KB, 999.6 * KB, 9.94 * MB, 9.96 * MB, 340 * MB, 1.25 * GB, 12 * GB].map(bytes),
    ).toEqual(["512 B", "999 B", "1 KB", "1 KB", "640 KB", "1 MB", "9.9 MB", "10 MB", "340 MB", "1.3 GB", "12 GB"]);
  });
});

describe("the samples", () => {
  it("are what docs/samples shows of history and stats: scripts and agents read these", () => {
    const week = 7 * DAY;
    expect(historyView(history, historyAt, { stretch: week, limit: 20 })).toEqual(sample("history.json"));
    expect(statsView(history, historyAt, { stretch: week })).toEqual(sample("stats.json"));
  });
});

describe("towerline history's view", () => {
  it("shows the jobs that ended in the stretch, newest first, with their times against the usual one", () => {
    const view = historyView(fortnight(), NOW, { stretch: 7 * DAY, limit: 20 });
    expect(view.jobs.map((j) => [j.project, j.state, j.replacedBy !== null, j.slow])).toEqual([
      ["api", "passed", false, false],
      ["web", "lost", false, false],
      ["web", "canceled", true, false],
      ["web", "failed", false, true],
      ...Array(5).fill(["web", "passed", false, false]),
    ]);
    // api's 20 s run is the fastest of the six.
    expect(view.passed).toEqual({ runs: 6, p50Ms: 2.5 * MIN, p90Ms: 2.5 * MIN, slowestMs: 2.5 * MIN });
    expect(view.trend).toBeCloseTo(0.25);
    // The usual time: the median of the ten passed runs of the last 30 days.
    expect(view.jobs[3]).toMatchObject({ usualMs: 2 * MIN, ranMs: 9 * MIN, waitedMs: 2 * MIN, slow: true });
  });

  it("chooses the rows shown, never the jobs the numbers come from", () => {
    const all = historyView(fortnight(), NOW, { stretch: 7 * DAY, limit: 20, project: "web" });
    const one = historyView(fortnight(), NOW, { stretch: 7 * DAY, limit: 1, project: "web", states: ["failed"] });
    expect(one.jobs.map((j) => j.state)).toEqual(["failed"]);
    expect(one.jobs[0]?.usualMs).toBe(all.jobs.find((j) => j.state === "failed")?.usualMs as number);
    expect([one.passed, one.trend]).toEqual([all.passed, all.trend]);
    expect(historyView(fortnight(), NOW, { stretch: 7 * DAY, limit: 9, states: ["replaced"] }).jobs).toHaveLength(1);
    expect(historyView(fortnight(), NOW, { stretch: 7 * DAY, limit: 9, name: "unit" }).jobs).toHaveLength(1);
  });

  it("says it in words", () => {
    const text = historyText(historyView(fortnight(), NOW, { stretch: 7 * DAY, limit: 4 }));
    const lines = text.split("\n");
    expect(lines[0]).toBe(
      "6 passed runs in the last 7 days: p50 2 min 30 s, p90 2 min 30 s, slowest 2 min 30 s; p50 25% slower than the 7 days before",
    );
    expect(text).toMatch(/ {2}api › unit {2}- {2}passed {11}29 min ago: waited 0 s, ran 20 s\n/);
    expect(text).toContain("failed (exit 1)  2 h ago: waited 2 min 0 s, ran 9 min 0 s (usual 2 min 0 s, slow)\n");
    expect(text).toContain("replaced         1 h ago: waited 1 min 0 s (usual 2 min 0 s)\n");
    expect(text).toContain("lost             59 min ago: waited 0 s (usual 2 min 0 s)\n");
    const meanwhileText = historyText(
      historyView(
        [job({ ago: 10 * MIN, waited: 5 * MIN }), ...[1, 2, 3, 4].map(() => job({ ago: 11 * MIN, ran: 3 * MIN }))],
        NOW,
        {
          stretch: DAY,
          limit: 1,
        },
      ),
    );
    expect(meanwhileText).toContain("    while it waited: web › e2e, web › e2e, web › e2e and 1 more\n");
    expect(historyText(historyView([], NOW, { stretch: 90 * MIN, limit: 5 }))).toBe(
      "no passed run in the last 90 minutes\nno job ended then\n",
    );
    expect(historyText(historyView([job({ ago: MIN })], NOW, { stretch: DAY, limit: 5 }))).toStartWith(
      "1 passed run in the last 1 day: ",
    );
    expect(historyText(historyView(fortnight(), NOW, { stretch: 25 * 3600_000, limit: 1 }))).toStartWith(
      "6 passed runs in the last 25 hours",
    );
  });
});

describe("towerline stats' view", () => {
  it("gives a row for each project's job, with its counts, share passed, times and trend, then each project's minutes", () => {
    const view = statsView(fortnight(), NOW, { stretch: 7 * DAY });
    expect(view.rows).toEqual([
      {
        project: "api",
        name: "unit",
        runs: 1,
        passed: 1,
        failed: 0,
        canceled: 0,
        replaced: 0,
        lost: 0,
        sharePassed: 1,
        p50Ms: 20_000,
        p90Ms: 20_000,
        slowestMs: 20_000,
        waitP50Ms: 0,
        trend: null,
        tooFew: true,
        passedBefore: 0,
        cpuP95: null,
        peakRss: null,
      },
      {
        project: "web",
        name: "e2e",
        runs: 8,
        passed: 5,
        failed: 1,
        canceled: 1,
        replaced: 1,
        lost: 1,
        sharePassed: 5 / 6,
        p50Ms: 2.5 * MIN,
        p90Ms: 2.5 * MIN,
        slowestMs: 2.5 * MIN,
        waitP50Ms: 0,
        trend: expect.closeTo(0.25) as unknown as number,
        tooFew: false,
        passedBefore: 5,
        cpuP95: null,
        peakRss: null,
      },
    ]);
    // web ran 5 × 2 min 30 s, 9 min and nothing for the lost one (it counts in no run time); waited 2 + 1 min.
    expect(view.projects).toEqual([
      { project: "api", ranMs: 20_000, waitedMs: 0 },
      { project: "web", ranMs: 21.5 * MIN, waitedMs: 3 * MIN },
    ]);
    expect(statsView(fortnight(), NOW, { stretch: 7 * DAY, project: "api" }).rows).toHaveLength(1);
  });

  it("says it in words", () => {
    const text = statsText(statsView(fortnight(), NOW, { stretch: 7 * DAY }));
    expect(text.split("\n")[0]).toMatch(
      /^job +runs +passed +p50 +p90 +wait +slowest +cpu +memory +trend \(against the 7 days before\)$/,
    );
    expect(text).toMatch(/\napi › unit +1 +100% +20 s +20 s +0 s +20 s +- +- +only 1 passed run\n/);
    expect(text).toMatch(/\nweb › e2e +8 +83% +2 min 30 s +2 min 30 s +0 s +2 min 30 s +- +- +25% slower\n/);
    expect(text).toContain(
      "\napi: ran 0 min, waited 0 min in the last 7 days\nweb: ran 22 min, waited 3 min in the last 7 days\n",
    );
    expect(statsText(statsView([], NOW, { stretch: DAY }))).toBe("no job ended in the last 1 day\n");
    const hours = statsText(
      statsView(
        [
          job({ ago: DAY, ran: 61 * MIN, state: "canceled" }),
          ...[1, 2].map(() => job({ ago: DAY, ran: null, state: "canceled" })),
        ],
        NOW,
        { stretch: 7 * DAY },
      ),
    );
    expect(hours).toContain(" -  only 0 passed runs\n");
    expect(hours).toContain("web: ran 1 h 1 min");
    // As fast as before, and no trend at all.
    const same = [...Array(10)].map((_, i) => job({ ago: (i < 5 ? DAY : 8 * DAY) + i * MIN, ran: 2 * MIN }));
    expect(statsText(statsView(same, NOW, { stretch: 7 * DAY }))).toMatch(/ as fast\n/);
    // Enough now, too few before: no trend, and why.
    const newer = [...Array(7)].map((_, i) => job({ ago: (i < 5 ? DAY : 8 * DAY) + i * MIN, ran: 2 * MIN }));
    expect(statsText(statsView(newer, NOW, { stretch: 7 * DAY }))).toMatch(/ only 2 before\n/);
    const failedOnly = statsView([job({ ago: DAY, state: "failed", exitCode: 1 })], NOW, { stretch: 7 * DAY });
    expect(failedOnly.rows[0]).toMatchObject({ sharePassed: 0, p50Ms: null });
    const neither = statsView([job({ ago: DAY, state: "lost" })], NOW, { stretch: 7 * DAY });
    expect(neither.rows[0]?.sharePassed).toBeNull();
    expect(statsText(neither)).toMatch(/web › e2e +1 +- +- +- +0 s +- +- +- +only 0 passed runs/);
  });
});
