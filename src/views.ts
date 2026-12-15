import type { AgentInfo, Ahead } from "./api.ts";
import type { PullRequest } from "./codehost.ts";
import type { Job } from "./model.ts";
import { duration, printable } from "./run.ts";
import { type LockWait, lockWaits } from "./scheduler.ts";

/**
 * The version of the `--json` shapes below. They are stable: a field is added, never changed or removed, within one
 * version; the menu bar draws them (docs/samples holds examples its tests use).
 */
export const SCHEMA = 1;

/** The lock a waiting job waits for, and the job that holds it (running) or reserved it first (waiting). */
export interface WaitsFor {
  lock: string;
  job: Ahead;
}

/** A job that runs or waits, as `towerline ls --json` shows it. */
export interface LsJob {
  id: string;
  project: string;
  name: string;
  state: "running" | "queued";
  /** The target it runs on; for a queued job, nothing yet. */
  target: string | null;
  /** The targets it may run on, in the order it prefers them. */
  targets: string[];
  weight: number;
  commit: string | null;
  /** The branch it was run for; nothing when it has none (a detached head, or from before Towerline said it). */
  branch: string | null;
  /** The repository it came from (a remote's URL, without credentials). */
  repo: string | null;
  /** The pull request it was run for, once known. */
  pr: PullRequest | null;
  createdAt: number;
  startedAt: number | null;
  /** Since when it is in its state: when it started running, or when it was queued (ms since the epoch). */
  since: number;
  /** A queued job's place in its target's line, from 1; nothing for a running one. */
  position: number | null;
  /** Where its log is (a file's path, a URL), once it runs and keeps one (`towerline run --log`). */
  log: string | null;
  /** What it needs alone (`towerline run --lock`): it runs only when no running job holds one. */
  locks: string[];
  /** For a queued job, the lock it waits for, when it waits for one; nothing when it waits for a slot, or runs. */
  waitsFor: WaitsFor | null;
}

/** A target, with what runs on it and what waits for it. */
export interface LsTarget {
  name: string;
  /** How many slots it has; nothing when the agent doesn't say (a target it doesn't know). */
  slots: number | null;
  /** The slots its running jobs take. */
  used: number;
  running: LsJob[];
  queued: LsJob[];
}

/** `towerline ls --json`: what runs and waits, by target. */
export interface LsView {
  schema: typeof SCHEMA;
  /** The agent that answered; nothing when none runs (then nothing runs or waits). */
  agent: { pid: number; version: string; api: number } | null;
  running: number;
  queued: number;
  targets: LsTarget[];
}

/**
 * What runs and waits, by target, from the agent's jobs (those running and queued, in the order they came). A queued
 * job is shown under the first target it lists: the one it waits for first.
 */
export function lsView(info: AgentInfo | undefined, jobs: readonly Job[]): LsView {
  const targets = new Map<string, LsTarget>();
  const target = (name: string): LsTarget => {
    let found = targets.get(name);
    if (found === undefined) {
      found = { name, slots: null, used: 0, running: [], queued: [] };
      targets.set(name, found);
    }
    return found;
  };
  if (info !== undefined) target("local").slots = info.slots;
  const waits = lockWaits(jobs);
  for (const job of jobs) {
    if (job.state === "running") {
      const on = target(job.target ?? "local");
      on.used += job.weight;
      on.running.push(lsJob(job, null, undefined));
    } else if (job.state === "queued") {
      const on = target(job.targets[0] ?? "local");
      on.queued.push(lsJob(job, on.queued.length + 1, waits.get(job.id)));
    }
  }
  const all = [...targets.values()];
  return {
    schema: SCHEMA,
    agent: info === undefined ? null : { pid: info.pid, version: info.version, api: info.api },
    running: all.reduce((n, t) => n + t.running.length, 0),
    queued: all.reduce((n, t) => n + t.queued.length, 0),
    targets: all,
  };
}

/** What a lock wait says of the job it waits behind. */
export function waitsFor(wait: LockWait | undefined): WaitsFor | null {
  if (wait === undefined) return null;
  const { id, project, name, state } = wait.by;
  return { lock: wait.lock, job: { id, project, name, state } };
}

/** The lock wait, in words: "for the lock `web:db`, held by web › database". */
function waitText(wait: WaitsFor): string {
  const by = wait.job.state === "running" ? "held by" : "after";
  return `for the lock ${printable(wait.lock)}, ${by} ${title(wait.job)}`;
}

function lsJob(job: Job, position: number | null, wait: LockWait | undefined): LsJob {
  const running = job.state === "running";
  return {
    id: job.id,
    project: job.project,
    name: job.name,
    state: running ? "running" : "queued",
    target: running ? job.target : null,
    targets: [...job.targets],
    weight: job.weight,
    commit: job.commit ?? null,
    branch: job.branch ?? null,
    repo: job.repo ?? null,
    pr: job.pr ?? null,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    since: running ? (job.startedAt ?? job.createdAt) : job.createdAt,
    position,
    log: job.log,
    locks: [...(job.locks ?? [])],
    waitsFor: waitsFor(wait),
  };
}

/** `towerline ls`, in words: each target, with its running jobs, then those waiting, in line. */
export function lsText(view: LsView, now: number): string {
  if (view.agent === null) return "no agent runs: nothing runs or waits\n";
  const lines: string[] = [];
  for (const t of view.targets) {
    const slots = t.slots === null ? "" : `: ${t.used} of ${t.slots} slot${t.slots === 1 ? "" : "s"} in use`;
    lines.push(`${t.name}${slots}`);
    const rows = [...t.running, ...t.queued];
    if (rows.length === 0) lines.push("  nothing runs or waits");
    const width = Math.max(0, ...rows.map((j) => title(j).length));
    for (const j of rows) {
      const state = j.state === "running" ? "running" : "waiting";
      const line =
        (j.position === null ? "" : `, ${ordinal(j.position)} in line`) +
        (j.waitsFor === null ? "" : `, ${waitText(j.waitsFor)}`);
      const what = madeFor(j);
      lines.push(
        `  ${state}  ${title(j).padEnd(width)}  ${j.id}  for ${duration(now - j.since)}${line}${what === "" ? "" : `  ${what}`}`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

/** What a job was run for, in words: its branch and pull request (`fix/login #12`), or nothing. */
function madeFor(job: { branch?: string | null; pr?: PullRequest | null }): string {
  return [job.branch == null ? "" : printable(job.branch), job.pr == null ? "" : `#${job.pr.number}`]
    .filter((s) => s !== "")
    .join(" ");
}

function title(job: { project: string; name: string }): string {
  return `${printable(job.project)} › ${printable(job.name)}`;
}

function ordinal(n: number): string {
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return `${n}${suffix}`;
}

/**
 * A job as `towerline status --json` shows it: every field there, those a job may not have too (nothing when it
 * hasn't).
 */
export type StatusJob = Omit<
  Job,
  "commit" | "branch" | "repo" | "pr" | "keepLog" | "report" | "background" | "replace" | "replacedBy" | "locks"
> & {
  /** What it needs alone (`run --lock`). */
  locks: string[];
  /** For a queued job, the lock it waits for, when it waits for one; nothing otherwise. */
  waitsFor: WaitsFor | null;
  /** The newer job that replaced it (`run --replace`); nothing when none did. */
  replacedBy: string | null;
  /** Whether its status is posted on its commit at the code host (`run --report`). */
  report: boolean;
  commit: string | null;
  branch: string | null;
  repo: string | null;
  pr: PullRequest | null;
};

/** `towerline status <job> --json`. */
export interface StatusView {
  schema: typeof SCHEMA;
  job: StatusJob;
}

export function statusView(job: Job, wait?: LockWait): StatusView {
  return {
    schema: SCHEMA,
    job: {
      id: job.id,
      project: job.project,
      name: job.name,
      commit: job.commit ?? null,
      branch: job.branch ?? null,
      repo: job.repo ?? null,
      pr: job.pr ?? null,
      report: job.report === true,
      replacedBy: job.replacedBy ?? null,
      locks: [...(job.locks ?? [])],
      waitsFor: waitsFor(wait),
      command: [...job.command],
      weight: job.weight,
      targets: [...job.targets],
      state: job.state,
      target: job.target,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      endedAt: job.endedAt,
      exitCode: job.exitCode,
      log: job.log,
    },
  };
}

/** Why a job has no log. */
export const NO_LOG = "its output went only where it was going (`towerline run --log` keeps it)";

/** `towerline status <job>`, in words. */
export function statusText(job: Job, now: number, wait?: LockWait): string {
  const ago = (t: number) => `${duration(now - t)} ago`;
  const rows: [string, string][] = [["state", stateLine(job, now)]];
  const waiting = waitsFor(wait);
  if (waiting !== null) rows.push(["waits", `${waitText(waiting)} (${waiting.job.id})`]);
  rows.push(["command", printable(job.command.join(" "))]);
  if (job.commit !== undefined) rows.push(["commit", printable(job.commit)]);
  if (job.branch !== undefined) rows.push(["branch", printable(job.branch)]);
  if (job.pr !== undefined) {
    rows.push(["pr", `#${job.pr.number}${job.pr.url === null ? "" : ` ${printable(job.pr.url)}`}`]);
  }
  if (job.repo !== undefined) rows.push(["repo", printable(job.repo)]);
  if (job.report === true) rows.push(["reports", `its status on its commit, as towerline/${printable(job.name)}`]);
  if (job.weight !== 1) rows.push(["weight", String(job.weight)]);
  if (job.locks !== undefined) rows.push(["locks", job.locks.map(printable).join(", ")]);
  rows.push(["queued", ago(job.createdAt)]);
  if (job.startedAt !== null) rows.push(["started", `${ago(job.startedAt)}, on ${job.target}`]);
  if (job.endedAt !== null) rows.push(["ended", ago(job.endedAt)]);
  if (job.exitCode !== null) rows.push(["exit code", String(job.exitCode)]);
  if (job.replacedBy !== undefined) rows.push(["replaced", `by a newer run of this job, ${job.replacedBy}`]);
  rows.push(["log", job.log ?? `none: ${NO_LOG}`]);
  return `${job.id}  ${title(job)}\n${rows.map(([k, v]) => `${k.padEnd(9)}  ${v}`).join("\n")}\n`;
}

function stateLine(job: Job, now: number): string {
  if (job.state === "running") return `running, for ${duration(now - (job.startedAt ?? job.createdAt))}`;
  if (job.state === "queued") return `waiting, for ${duration(now - job.createdAt)}`;
  return job.state;
}
