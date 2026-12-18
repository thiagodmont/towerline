import type { Ahead } from "./api.ts";
import type { PullRequest } from "./codehost.ts";
import { FINAL, type Job, type JobState } from "./model.ts";
import { machineOf } from "./routing.ts";
import { duration, printable } from "./run.ts";
import { SCHEMA } from "./views.ts";

/*
 * What the jobs the agent keeps say: how long they waited and ran, their usual times, slow runs, percentiles and
 * trends (docs/PLAN.md › History and stats). Pure: the jobs and the time come in, numbers and views go out.
 */

/** How far back usual times look. */
export const USUAL_MS = 30 * 24 * 3600_000;
/** The passed runs a job needs before it has a usual time. */
export const MIN_USUAL = 3;
/** The passed runs a stretch needs, and the one before it, for a trend; with fewer, "only N runs". */
export const MIN_TREND = 5;
/** A run is slow when it ran this many times its usual time, and `SLOW_EXTRA_MS` more at least. */
export const SLOW_RATIO = 1.5;
export const SLOW_EXTRA_MS = 30_000;
/** The longest stretch: the one before it must still be kept (60 days). */
export const MAX_STRETCH_MS = 30 * 24 * 3600_000;

const UNITS: Record<string, number> = { m: 60_000, h: 3600_000, d: 24 * 3600_000 };

/** A stretch in words (`90m`, `24h`, `7d`), in ms: or why it isn't one. */
export function parseStretch(text: string): number | string {
  const match = /^([1-9][0-9]*)([mhd])$/.exec(text);
  const ms = match === null ? Number.NaN : Number(match[1]) * (UNITS[match[2] as string] as number);
  if (!Number.isSafeInteger(ms)) return "`--since` is minutes, hours or days: `90m`, `24h`, `7d`";
  if (ms > MAX_STRETCH_MS) return "`--since` is 30 days at most (`30d`): jobs are kept 60 days, the stretch before too";
  return ms;
}

/** How far back the CLI reads for a stretch: it, the one before it, and the last 30 days for usual times. */
export function readSince(now: number, stretch: number): number {
  return now - Math.max(2 * stretch, USUAL_MS);
}

/** How long a job waited: until it started, or, one that never started, until it ended. Nothing while it waits. */
export function waitedMs(job: Job): number | null {
  const until = job.startedAt ?? job.endedAt;
  return until === null ? null : until - job.createdAt;
}

/** How long a job ran: from its start to its end. Nothing for a lost job (its end is when it was noticed). */
export function ranMs(job: Job): number | null {
  if (job.startedAt === null || job.endedAt === null || job.state === "lost") return null;
  return job.endedAt - job.startedAt;
}

/** The value at nearest rank `p` (0 to 1) of `values`: the p50 of 4 is the 2nd smallest. Nothing of none. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] as number;
}

/** A project's job (its name), as one key. */
export function key(job: Pick<Job, "project" | "name">): string {
  return JSON.stringify([job.project, job.name]);
}

/** Each job's usual time (by project and name): the median of its passed runs in the 30 days before `now`. */
export function usualTimes(jobs: readonly Job[], now: number): Map<string, number> {
  const runs = new Map<string, number[]>();
  for (const job of jobs) {
    const ran = ranMs(job);
    if (job.state !== "passed" || ran === null || (job.endedAt as number) < now - USUAL_MS) continue;
    const k = key(job);
    const times = runs.get(k);
    if (times === undefined) runs.set(k, [ran]);
    else times.push(ran);
  }
  const usual = new Map<string, number>();
  for (const [k, times] of runs) {
    const ms = usualTime(times);
    if (ms !== null) usual.set(k, ms);
  }
  return usual;
}

/** The usual time of some passed runs' times: their median, once there are `MIN_USUAL`. */
export function usualTime(times: readonly number[]): number | null {
  return times.length >= MIN_USUAL ? percentile(times, 0.5) : null;
}

/** Whether a run that ran `ran` is slow against its usual time. */
export function isSlow(ran: number | null, usual: number | undefined): boolean {
  return ran !== null && usual !== undefined && ran >= usual * SLOW_RATIO && ran >= usual + SLOW_EXTRA_MS;
}

/** The jobs that ran on `job`'s target while it waited, in the order they came. */
export function meanwhile(job: Job, jobs: readonly Job[], now: number): Job[] {
  const until = job.startedAt ?? job.endedAt ?? now;
  // It didn't wait: nothing ran meanwhile.
  if (until <= job.createdAt) return [];
  const targets = job.target === null ? job.targets : [job.target];
  return jobs.filter(
    (other) =>
      other.id !== job.id &&
      other.startedAt !== null &&
      other.target !== null &&
      targets.includes(other.target) &&
      other.startedAt < until &&
      (other.endedAt ?? now) > job.createdAt,
  );
}

/** The p50, p90 and slowest of some runs' times, and how many: nothing of none. */
export interface Spread {
  runs: number;
  p50Ms: number;
  p90Ms: number;
  slowestMs: number;
}

export function spread(times: readonly number[]): Spread | null {
  if (times.length === 0) return null;
  return {
    runs: times.length,
    p50Ms: percentile(times, 0.5) as number,
    p90Ms: percentile(times, 0.9) as number,
    slowestMs: Math.max(...times),
  };
}

/** How the p50 changed against the stretch before (+0.1: 10% slower), once both have `MIN_TREND` runs. */
export function trend(now: readonly number[], before: readonly number[]): number | null {
  if (now.length < MIN_TREND || before.length < MIN_TREND) return null;
  const [a, b] = [percentile(now, 0.5) as number, percentile(before, 0.5) as number];
  return b === 0 ? null : (a - b) / b;
}

/** The passed runs' times among `jobs` that ended in [from, to). */
function passedTimes(jobs: readonly Job[], from: number, to: number): number[] {
  return jobs.flatMap((job) => {
    const ran = ranMs(job);
    return job.state === "passed" && ran !== null && (job.endedAt as number) >= from && (job.endedAt as number) < to
      ? [ran]
      : [];
  });
}

/** Whether a job ended, and when. */
export function ended(job: Job): boolean {
  return FINAL.has(job.state) && job.endedAt !== null;
}

/** A job that ended, as `towerline history --json` shows it. */
export interface HistoryJob {
  id: string;
  project: string;
  name: string;
  state: JobState;
  exitCode: number | null;
  /** The target it ran on; nothing when it never started. */
  target: string | null;
  /** The machine it ran on, by name, when its target is `machine`; nothing elsewhere. */
  machine: string | null;
  /** The newer job that replaced it (`run --replace`): it ended `canceled`. */
  replacedBy: string | null;
  commit: string | null;
  /** Its working tree had changes to tracked files: it ran them, not its commit alone. */
  dirty: boolean;
  branch: string | null;
  pr: PullRequest | null;
  createdAt: number;
  startedAt: number | null;
  endedAt: number;
  waitedMs: number;
  /** Nothing when it never started, or was lost. */
  ranMs: number | null;
  /** Its project and name's usual time; nothing until it has one. */
  usualMs: number | null;
  slow: boolean;
  /** The jobs that ran on its target while it waited. */
  meanwhile: Ahead[];
  /** Its command's CPU as a share of the machine (0 to 1), and its peak memory in bytes, when its run measured them. */
  cpuP95: number | null;
  cpuAvg: number | null;
  peakRss: number | null;
  /** How busy the machine was (0 to 1) while it waited, when the agent read it then. */
  waitLoad: number | null;
  log: string | null;
}

/** `towerline history --json`. */
export interface HistoryView {
  schema: typeof SCHEMA;
  /** The stretch: the jobs that ended from `since` to `until` (ms since the epoch). */
  since: number;
  until: number;
  /** The passed runs of the project and name asked for (whatever the state and count shown) in the stretch. */
  passed: Spread | null;
  /** How their p50 changed against the stretch before; nothing with too few runs. */
  trend: number | null;
  /** Newest first. */
  jobs: HistoryJob[];
}

export interface HistoryFilter {
  stretch: number;
  project?: string;
  name?: string;
  /** The states shown: `replaced` for the canceled jobs a newer run replaced. Every one by default. */
  states?: readonly string[];
  /** Any more asked of a job (the dashboard's filters). */
  only?: (job: Job) => boolean;
  limit: number;
}

/** The states `--state` takes. */
export const HISTORY_STATES = ["passed", "failed", "canceled", "replaced", "lost"] as const;

/** What `history` shows of `jobs` (those `GET /v1/history` gave, read since `readSince`) at `now`. */
export function historyView(jobs: readonly Job[], now: number, filter: HistoryFilter): HistoryView {
  const since = now - filter.stretch;
  const usual = usualTimes(jobs, now);
  const asked = jobs.filter(
    (job) =>
      ended(job) &&
      (filter.project === undefined || job.project === filter.project) &&
      (filter.name === undefined || job.name === filter.name) &&
      (filter.only === undefined || filter.only(job)),
  );
  const shown = asked
    .filter((job) => (job.endedAt as number) >= since)
    .filter((job) => filter.states === undefined || filter.states.includes(stateOf(job)))
    // Newest first; of two that ended in the same ms, the one that came later (the jobs come in the order they came).
    .map((job, i) => ({ job, i }))
    .sort((a, b) => (b.job.endedAt as number) - (a.job.endedAt as number) || b.i - a.i)
    .map(({ job }) => job)
    .slice(0, filter.limit);
  return {
    schema: SCHEMA,
    since,
    until: now,
    passed: spread(passedTimes(asked, since, now + 1)),
    trend: trend(passedTimes(asked, since, now + 1), passedTimes(asked, since - filter.stretch, since)),
    jobs: shown.map((job) => {
      const ran = ranMs(job);
      const usualMs = usual.get(key(job));
      return {
        id: job.id,
        project: job.project,
        name: job.name,
        state: job.state,
        exitCode: job.exitCode,
        target: job.target,
        machine: machineOf(job),
        replacedBy: job.replacedBy ?? null,
        commit: job.commit ?? null,
        dirty: job.dirty === true,
        branch: job.branch ?? null,
        pr: job.pr ?? null,
        createdAt: job.createdAt,
        startedAt: job.startedAt,
        endedAt: job.endedAt as number,
        waitedMs: waitedMs(job) as number,
        ranMs: ran,
        usualMs: usualMs ?? null,
        slow: isSlow(ran, usualMs),
        meanwhile: meanwhile(job, jobs, now).map(({ id, project, name, state }) => ({ id, project, name, state })),
        ...usageOf(job),
        log: job.log,
      };
    }),
  };
}

/** What a job's run measured of it, and how busy the machine was while it waited: each nothing when not known. */
export function usageOf(
  job: Pick<Job, "cpuP95" | "cpuAvg" | "peakRss" | "waitLoad">,
): Pick<HistoryJob, "cpuP95" | "cpuAvg" | "peakRss" | "waitLoad"> {
  return {
    cpuP95: job.cpuP95 ?? null,
    cpuAvg: job.cpuAvg ?? null,
    peakRss: job.peakRss ?? null,
    waitLoad: job.waitLoad ?? null,
  };
}

/** A share of the machine (0 to 1) in words: "82%". */
export function percent(share: number): string {
  return `${Math.round(share * 100)}%`;
}

/** Bytes in words, in units of 1024 as the CLI's other messages: "640 KB", "340 MB", "1.2 GB". */
export function bytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  // The next unit once this one's number would read 1000 or more: "1 MB", not "1000 KB".
  while (i < units.length - 1 && Math.round(n / 1024 ** i) >= 1000) i++;
  const value = n / 1024 ** i;
  return `${i > 0 && value < 9.95 ? value.toFixed(1).replace(/\.0$/, "") : Math.round(value)} ${units[i]}`;
}

/** A job's state as `--state` names it: a replaced job is `replaced`, not `canceled`. */
export function stateOf(job: Pick<Job, "state" | "replacedBy">): string {
  return job.state === "canceled" && job.replacedBy !== undefined ? "replaced" : job.state;
}

/** How long ago, in a few words: "40 s", "12 min", "5 h", "3 d". */
export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 48 * 3600) return `${Math.floor(s / 3600)} h`;
  return `${Math.floor(s / 86400)} d`;
}

/** A stretch in words: "7 days", "24 hours", "90 minutes". */
export function stretchText(ms: number): string {
  for (const [unit, size] of [
    ["day", UNITS.d],
    ["hour", UNITS.h],
    ["minute", UNITS.m],
  ] as const) {
    const n = ms / (size as number);
    if (Number.isInteger(n)) return `${n} ${unit}${n === 1 ? "" : "s"}`;
  }
  return duration(ms);
}

/** How a p50 changed, in words: "25% slower than", "as fast as". */
export function trendText(change: number): string {
  const pct = Math.round(Math.abs(change) * 100);
  return pct === 0 ? "as fast as" : `${pct}% ${change > 0 ? "slower" : "faster"} than`;
}

/** A project's job in words: "web › e2e". */
export function title(job: { project: string; name: string }): string {
  return `${printable(job.project)} › ${printable(job.name)}`;
}

/** How a job ended, in a few words: "passed", "failed (exit 1)", "replaced". */
function endText(job: HistoryJob): string {
  if (job.state === "failed") return job.exitCode === null ? "failed" : `failed (exit ${job.exitCode})`;
  return stateOf({ state: job.state, ...(job.replacedBy === null ? {} : { replacedBy: job.replacedBy }) });
}

/** `towerline history`, in words. */
export function historyText(view: HistoryView): string {
  const stretch = stretchText(view.until - view.since);
  const lines: string[] = [];
  const p = view.passed;
  if (p === null) lines.push(`no passed run in the last ${stretch}`);
  else {
    const runs = `${p.runs} passed run${p.runs === 1 ? "" : "s"} in the last ${stretch}`;
    const times = `p50 ${duration(p.p50Ms)}, p90 ${duration(p.p90Ms)}, slowest ${duration(p.slowestMs)}`;
    const change = view.trend === null ? "" : `; p50 ${trendText(view.trend)} the ${stretch} before`;
    lines.push(`${runs}: ${times}${change}`);
  }
  if (view.jobs.length === 0) return `${lines.join("\n")}\nno job ended then\n`;
  lines.push("");
  const rows = view.jobs.map((job) => [
    job.id,
    title(job),
    job.commit === null ? "-" : printable(job.commit.slice(0, 7)),
    endText(job),
    `${ago(view.until - job.endedAt)} ago`,
  ]);
  const widths = [1, 2, 3].map((i) => Math.max(...rows.map((r) => (r[i] as string).length)));
  view.jobs.forEach((job, i) => {
    const [id, name, commit, end, when] = rows[i] as string[];
    const busy = job.waitLoad === null || job.waitedMs < 1000 ? "" : ` (machine ${percent(job.waitLoad)} busy)`;
    const ran = job.ranMs === null ? "" : `, ran ${duration(job.ranMs)}`;
    const usual = job.usualMs === null ? "" : ` (usual ${duration(job.usualMs)}${job.slow ? ", slow" : ""})`;
    const heavy = [
      ...(job.cpuP95 === null ? [] : [`cpu p95 ${percent(job.cpuP95)}`]),
      ...(job.peakRss === null ? [] : [`peak ${bytes(job.peakRss)}`]),
    ];
    lines.push(
      `${id}  ${(name as string).padEnd(widths[0] as number)}  ${(commit as string).padEnd(widths[1] as number)}  ${(end as string).padEnd(widths[2] as number)}  ${when}: waited ${duration(job.waitedMs)}${busy}${ran}${usual}${heavy.length === 0 ? "" : `; ${heavy.join(", ")}`}`,
    );
    if (job.meanwhile.length > 0 && job.waitedMs >= 1000) {
      const named = job.meanwhile.slice(0, 3).map(title).join(", ");
      const more = job.meanwhile.length > 3 ? ` and ${job.meanwhile.length - 3} more` : "";
      lines.push(`    while it waited: ${named}${more}`);
    }
  });
  return `${lines.join("\n")}\n`;
}

/** One project's job (its name) in `towerline stats --json`. */
export interface StatsRow {
  project: string;
  name: string;
  /** The jobs of it that ended in the stretch, and how. `canceled` counts those replaced (`replaced`) too. */
  runs: number;
  passed: number;
  failed: number;
  canceled: number;
  replaced: number;
  lost: number;
  /** Passed against passed and failed; nothing with neither. */
  sharePassed: number | null;
  /** Of its passed runs; nothing with none. */
  p50Ms: number | null;
  p90Ms: number | null;
  slowestMs: number | null;
  /** The median wait of its jobs that started. */
  waitP50Ms: number | null;
  /** How its p50 changed against the stretch before; nothing with too few runs, in either. */
  trend: number | null;
  /** Fewer than 5 passed runs: too few to trust its numbers. */
  tooFew: boolean;
  /** Its passed runs in the stretch before: a trend needs 5. */
  passedBefore: number;
  /**
   * The median of its runs' CPU p95 (a share of the machine, 0 to 1), of those that have one, however they ended: how
   * heavy a run is doesn't depend on it passing (a run too short for 3 readings has none).
   */
  cpuP95: number | null;
  /** The most memory a run of it held, in bytes, however it ended. */
  peakRss: number | null;
}

/** A project's minutes, in `towerline stats --json`: what its jobs ran and waited in the stretch. */
export interface StatsProject {
  project: string;
  ranMs: number;
  waitedMs: number;
}

/** `towerline stats --json`. */
export interface StatsView {
  schema: typeof SCHEMA;
  since: number;
  until: number;
  /** By project, then name. */
  rows: StatsRow[];
  projects: StatsProject[];
}

/** What `stats` shows of `jobs` (those `GET /v1/history` gave, read since `readSince`) at `now`. */
export function statsView(jobs: readonly Job[], now: number, filter: { stretch: number; project?: string }): StatsView {
  const since = now - filter.stretch;
  const asked = jobs.filter((job) => ended(job) && (filter.project === undefined || job.project === filter.project));
  const groups = new Map<string, Job[]>();
  for (const job of asked) {
    const group = groups.get(key(job));
    if (group === undefined) groups.set(key(job), [job]);
    else group.push(job);
  }
  const rows: StatsRow[] = [];
  const projects = new Map<string, StatsProject>();
  for (const all of groups.values()) {
    const inStretch = all.filter((job) => (job.endedAt as number) >= since);
    if (inStretch.length === 0) continue;
    const { project, name } = inStretch[0] as Job;
    const count = (state: JobState) => inStretch.filter((job) => job.state === state).length;
    const [passed, failed] = [count("passed"), count("failed")];
    const times = passedTimes(all, since, now + 1);
    const waits = inStretch.flatMap((job) => (job.startedAt === null ? [] : [waitedMs(job) as number]));
    const spreadNow = spread(times);
    const before = passedTimes(all, since - filter.stretch, since);
    const peaks = inStretch.flatMap((job) => (job.peakRss === undefined ? [] : [job.peakRss]));
    rows.push({
      project,
      name,
      runs: inStretch.length,
      passed,
      failed,
      canceled: count("canceled"),
      replaced: inStretch.filter((job) => stateOf(job) === "replaced").length,
      lost: count("lost"),
      sharePassed: passed + failed === 0 ? null : passed / (passed + failed),
      p50Ms: spreadNow?.p50Ms ?? null,
      p90Ms: spreadNow?.p90Ms ?? null,
      slowestMs: spreadNow?.slowestMs ?? null,
      waitP50Ms: percentile(waits, 0.5),
      trend: trend(times, before),
      tooFew: times.length < MIN_TREND,
      passedBefore: before.length,
      cpuP95: percentile(
        inStretch.flatMap((job) => (job.cpuP95 === undefined ? [] : [job.cpuP95])),
        0.5,
      ),
      peakRss: peaks.length === 0 ? null : Math.max(...peaks),
    });
    const minutes = projects.get(project) ?? { project, ranMs: 0, waitedMs: 0 };
    for (const job of inStretch) {
      minutes.ranMs += ranMs(job) ?? 0;
      minutes.waitedMs += waitedMs(job) ?? 0;
    }
    projects.set(project, minutes);
  }
  rows.sort((a, b) => a.project.localeCompare(b.project) || a.name.localeCompare(b.name));
  return {
    schema: SCHEMA,
    since,
    until: now,
    rows,
    projects: [...projects.values()].sort((a, b) => a.project.localeCompare(b.project)),
  };
}

/** `towerline stats`, in words: a table, then each project's minutes. */
export function statsText(view: StatsView): string {
  const stretch = stretchText(view.until - view.since);
  if (view.rows.length === 0) return `no job ended in the last ${stretch}\n`;
  const time = (ms: number | null) => (ms === null ? "-" : duration(ms));
  const table = [
    [
      "job",
      "runs",
      "passed",
      "p50",
      "p90",
      "wait",
      "slowest",
      "cpu",
      "memory",
      `trend (against the ${stretch} before)`,
    ],
    ...view.rows.map((r) => [
      title(r),
      String(r.runs),
      r.sharePassed === null ? "-" : `${Math.round(r.sharePassed * 100)}%`,
      time(r.p50Ms),
      time(r.p90Ms),
      time(r.waitP50Ms),
      time(r.slowestMs),
      r.cpuP95 === null ? "-" : percent(r.cpuP95),
      r.peakRss === null ? "-" : bytes(r.peakRss),
      r.tooFew
        ? `only ${r.passed} passed run${r.passed === 1 ? "" : "s"}`
        : r.trend === null
          ? r.passedBefore < MIN_TREND
            ? `only ${r.passedBefore} before`
            : "-"
          : trendText(r.trend)
              .replace(/ than$/, "")
              .replace("as fast as", "as fast"),
    ]),
  ];
  const widths = (table[0] as string[]).map((_, i) => Math.max(...table.map((row) => (row[i] as string).length)));
  const lines = table.map((row) =>
    row
      .map((cell, i) =>
        i === 0 || i === row.length - 1 ? cell.padEnd(widths[i] as number) : cell.padStart(widths[i] as number),
      )
      .join("  ")
      .trimEnd(),
  );
  lines.push("");
  for (const p of view.projects) {
    lines.push(
      `${printable(p.project)}: ran ${minutes(p.ranMs)}, waited ${minutes(p.waitedMs)} in the last ${stretch}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Minutes in words: "42 min", "3 h 5 min". */
export function minutes(ms: number): string {
  const m = Math.round(ms / 60_000);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}
