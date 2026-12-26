import { ended, key, meanwhile, minutes, ranMs, stateOf, stretchText, title, usualTimes, waitedMs } from "./history.ts";
import { type Job, locksAt } from "./model.ts";
import { duration, printable, RUN_EXIT } from "./run.ts";
import { SCHEMA } from "./views.ts";

/*
 * The patterns in the jobs the agent keeps that cost time, each over many runs (docs/plan/running.md › Signals). Pure,
 * as history.ts: the jobs and the time come in, the signals and their words go out.
 */

/** A signal shows once it covers this much time at least, and `MIN_SHARE` of the time run in the stretch. */
export const MIN_MS = 10 * 60_000;
export const MIN_SHARE = 0.01;
/** A wait counts from a second: shorter ones are the queue's own pace. */
export const MIN_WAIT_MS = 1000;
/** A canceled run ran long once it ran this share of its usual time or more. */
export const LATE_SHARE = 0.5;
/** The machine was mostly idle while jobs waited for a slot below this busy share: another slot may help. */
export const IDLE_LOAD = 0.5;
/** How much of the time waited needs the machine's load, read then, for the signal to say it. */
export const MIN_LOAD_COVER = 0.5;

/** The signals, in the order they're told apart when they cover the same time. */
export const SIGNALS = ["slot-wait", "lock-wait", "flaky", "rerun", "canceled-late"] as const;
export type SignalKind = (typeof SIGNALS)[number];

/** Each signal, in words. */
export const TITLES: Record<SignalKind, string> = {
  "slot-wait": "waiting for a slot",
  "lock-wait": "waiting for a lock",
  flaky: "flaky runs (failed on a commit that also passed)",
  rerun: "the same commit passed again",
  "canceled-late": "canceled after half the usual time or more",
};

/** The states each signal's runs are in, as `history --state` names them: nothing for any. */
export const STATES: Record<SignalKind, readonly string[] | undefined> = {
  "slot-wait": undefined,
  "lock-wait": undefined,
  flaky: ["failed"],
  rerun: ["passed"],
  "canceled-late": ["canceled", "replaced"],
};

/** One project's job (its name) in a signal. */
export interface SignalRow {
  project: string;
  name: string;
  /** The time the signal counts in its runs: waited, or ran. */
  ms: number;
  runs: number;
  /** Its runs, newest first. */
  ids: string[];
  /** The command that lists them, among the other runs of that job in those states (its words, `towerline` first). */
  history: string[];
}

export interface Signal {
  kind: SignalKind;
  ms: number;
  runs: number;
  /** Whether it covers enough time to show (`minMs`). */
  shown: boolean;
  /**
   * `slot-wait`: how busy the machine was (0 to 1) while those jobs waited, by the time each waited. Nothing when the
   * agent read it for less than half of that time (before 0.6.0, for one), and for the other signals.
   */
  load: number | null;
  /** Most time first. */
  rows: SignalRow[];
}

/** `towerline signals --json`. */
export interface SignalsView {
  schema: typeof SCHEMA;
  /** The stretch: the jobs that ended from `since` to `until` (ms since the epoch). */
  since: number;
  until: number;
  /** The jobs that ended in the stretch, and the time they ran: those of `--project` with it. */
  ended: number;
  ranMs: number;
  /** The time a signal covers at least to show: 10 minutes, and 1% of `ranMs`. */
  minMs: number;
  /** Those that show first, most time first. */
  signals: Signal[];
}

/** A stretch as `--since` says it: "7d", "24h", "90m". */
export function sinceFlag(ms: number): string {
  if (ms % 86_400_000 === 0) return `${ms / 86_400_000}d`;
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  return `${Math.round(ms / 60_000)}m`;
}

/** Whether a job waited for a lock: it names one, and a job that held one of them ran while it waited. */
export function waitedForLock(job: Job, jobs: readonly Job[], now: number): boolean {
  // Those of the target it ran on: one it might have gone to held it back no longer than the slot it got.
  const locks = locksAt(job, job.target ?? job.targets[0]);
  if (locks.length === 0) return false;
  const until = job.startedAt ?? job.endedAt ?? now;
  return jobs.some(
    (other) =>
      other.id !== job.id &&
      other.startedAt !== null &&
      other.startedAt < until &&
      (other.endedAt ?? now) > job.createdAt &&
      locksAt(other, other.target).some((lock) => locks.includes(lock)),
  );
}

/** What `signals` shows of `jobs` (those `GET /v1/history` gave, read since `readSince`) at `now`. */
export function signalsView(
  jobs: readonly Job[],
  now: number,
  filter: { stretch: number; project?: string },
): SignalsView {
  const since = now - filter.stretch;
  const asked = jobs.filter((job) => ended(job) && (filter.project === undefined || job.project === filter.project));
  const inStretch = asked.filter((job) => (job.endedAt as number) >= since);
  const ran = inStretch.reduce((sum, job) => sum + (ranMs(job) ?? 0), 0);
  const minMs = Math.max(MIN_MS, Math.ceil(ran * MIN_SHARE));
  const found: Record<SignalKind, { job: Job; ms: number }[]> = {
    "slot-wait": [],
    "lock-wait": [],
    flaky: [],
    rerun: [],
    "canceled-late": [],
  };

  // Waits: of the jobs that started (one canceled while it waited cost no run), from a second. One that waited for a
  // lock waited for no slot; one that nothing ran beside on its target waited for neither (an agent that restarted).
  for (const job of inStretch) {
    const waited = waitedMs(job) as number;
    if (job.startedAt === null || waited < MIN_WAIT_MS) continue;
    if (waitedForLock(job, jobs, now)) found["lock-wait"].push({ job, ms: waited });
    else if (meanwhile(job, jobs, now).length > 0) found["slot-wait"].push({ job, ms: waited });
  }

  // A commit's runs, of those that ran it alone: a run with changes in its tree ran something else.
  const byCommit = new Map<string, Job[]>();
  for (const job of asked) {
    if (job.commit === undefined || job.dirty === true) continue;
    const k = JSON.stringify([job.project, job.name, job.commit]);
    const runs = byCommit.get(k);
    if (runs === undefined) byCommit.set(k, [job]);
    else runs.push(job);
  }
  for (const runs of byCommit.values()) {
    const passed = runs.filter((job) => job.state === "passed");
    if (passed.length === 0) continue;
    // Flaky: it failed on a commit it also passed on, before or after; not when its command couldn't run at all.
    for (const job of runs) {
      if (job.state === "failed" && (job.endedAt as number) >= since && !couldntRun(job)) {
        found.flaky.push({ job, ms: ranMs(job) ?? 0 });
      }
    }
    // Passed again: every pass after the first (which may be before the stretch).
    const order = [...passed].sort((a, b) => (a.endedAt as number) - (b.endedAt as number));
    for (const job of order.slice(1)) {
      if ((job.endedAt as number) >= since) found.rerun.push({ job, ms: ranMs(job) ?? 0 });
    }
  }

  // Canceled late: a run canceled (or replaced) after it ran half its usual time or more.
  const usual = usualTimes(jobs, now);
  for (const job of inStretch) {
    const ms = ranMs(job);
    const usualMs = usual.get(key(job));
    if (job.state === "canceled" && ms !== null && usualMs !== undefined && ms >= usualMs * LATE_SHARE) {
      found["canceled-late"].push({ job, ms });
    }
  }

  const flag = sinceFlag(filter.stretch);
  const signals = SIGNALS.map((kind): Signal => {
    const hits = found[kind];
    const ms = hits.reduce((sum, hit) => sum + hit.ms, 0);
    return {
      kind,
      ms,
      runs: hits.length,
      shown: hits.length > 0 && ms >= minMs,
      load: kind === "slot-wait" ? loadOf(hits) : null,
      rows: rowsOf(kind, hits, inStretch, flag),
    };
  });
  signals.sort((a, b) => Number(b.shown) - Number(a.shown) || b.ms - a.ms);
  return { schema: SCHEMA, since, until: now, ended: inStretch.length, ranMs: ran, minMs, signals };
}

/** Whether a failed job's command never ran: Towerline failed, or the command couldn't start or wasn't there. */
function couldntRun(job: Job): boolean {
  return job.exitCode !== null && (Object.values(RUN_EXIT) as number[]).includes(job.exitCode);
}

/** How busy the machine was while `hits` waited, by the time each waited: once it was read for most of that time. */
function loadOf(hits: readonly { job: Job; ms: number }[]): number | null {
  const read = hits.filter((hit) => hit.job.waitLoad !== undefined);
  const readMs = read.reduce((sum, hit) => sum + hit.ms, 0);
  const allMs = hits.reduce((sum, hit) => sum + hit.ms, 0);
  if (readMs === 0 || readMs < allMs * MIN_LOAD_COVER) return null;
  return read.reduce((sum, hit) => sum + (hit.job.waitLoad as number) * hit.ms, 0) / readMs;
}

function rowsOf(
  kind: SignalKind,
  hits: readonly { job: Job; ms: number }[],
  inStretch: readonly Job[],
  flag: string,
): SignalRow[] {
  const groups = new Map<string, { job: Job; ms: number }[]>();
  for (const hit of hits) {
    const group = groups.get(key(hit.job));
    if (group === undefined) groups.set(key(hit.job), [hit]);
    else group.push(hit);
  }
  const states = STATES[kind];
  const rows = [...groups.values()].map((group): SignalRow => {
    const { project, name } = (group[0] as { job: Job }).job;
    // `history` shows 20 by default: as many as it has of that job in those states, so these are among them.
    const listed = inStretch.filter(
      (job) => job.project === project && job.name === name && (states === undefined || states.includes(stateOf(job))),
    ).length;
    return {
      project,
      name,
      ms: group.reduce((sum, hit) => sum + hit.ms, 0),
      runs: group.length,
      ids: [...group].sort((a, b) => (b.job.endedAt as number) - (a.job.endedAt as number)).map((hit) => hit.job.id),
      history: [
        "towerline",
        "history",
        "--project",
        project,
        "--name",
        name,
        ...(states === undefined ? [] : ["--state", states.join(",")]),
        "--since",
        flag,
        ...(listed > 20 ? ["-n", String(listed)] : []),
      ],
    };
  });
  return rows.sort((a, b) => b.ms - a.ms || a.project.localeCompare(b.project) || a.name.localeCompare(b.name));
}

/** A word as a POSIX shell reads it: as it is when it's plain, else in single quotes. */
export function shellWord(word: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

/** How busy the machine was while jobs waited for a slot, and what that says; or that it isn't known. */
export function loadText(load: number | null): string {
  if (load === null)
    return "how busy the machine was while they waited isn't known: agents read it from 0.6.0, and it wasn't read for most of that time";
  return load < IDLE_LOAD
    ? `the machine was ${Math.round(load * 100)}% busy while they waited: another slot, or a lower weight, may help`
    : `the machine was ${Math.round(load * 100)}% busy while they waited: it had little to spare for another slot`;
}

/** Time in words: "45 s" under a minute, else "42 min", "3 h 5 min". */
export function time(ms: number): string {
  return ms < 60_000 ? duration(ms) : minutes(ms);
}

/** `towerline signals`, in words: each signal that shows, its rows, then those that didn't. */
export function signalsText(view: SignalsView): string {
  const stretch = stretchText(view.until - view.since);
  if (view.ended === 0) return `no job ended in the last ${stretch}\n`;
  const lines = [`in the last ${stretch}: ${time(view.ranMs)} run; a signal shows from ${time(view.minMs)}`];
  for (const signal of view.signals.filter((s) => s.shown)) {
    lines.push("", `${TITLES[signal.kind]}: ${time(signal.ms)} over ${signal.runs} run${signal.runs === 1 ? "" : "s"}`);
    if (signal.kind === "slot-wait") lines.push(`  ${loadText(signal.load)}`);
    const cells = signal.rows.map((row) => [
      time(row.ms),
      title(row),
      `${row.runs} run${row.runs === 1 ? "" : "s"}`,
      row.history.map((word) => shellWord(printable(word))).join(" "),
    ]);
    const widths = [0, 1, 2].map((i) => Math.max(...cells.map((c) => (c[i] as string).length)));
    for (const [t, name, runs, command] of cells as string[][]) {
      lines.push(
        `  ${(t as string).padStart(widths[0] as number)}  ${(name as string).padEnd(widths[1] as number)}  ${(runs as string).padStart(widths[2] as number)}  ${command}`,
      );
    }
  }
  const quiet = view.signals.filter((s) => !s.shown);
  if (quiet.length > 0) {
    const named = quiet.map((s) =>
      s.runs === 0 ? TITLES[s.kind] : `${TITLES[s.kind]}: ${s.runs} run${s.runs === 1 ? "" : "s"}, ${time(s.ms)}`,
    );
    lines.push("", `no sign of: ${named.join("; ")}`);
  }
  return `${lines.join("\n")}\n`;
}
