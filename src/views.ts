import { byClick } from "./again.ts";
import type { AgentInfo, Ahead, FullAt } from "./api.ts";
import type { StandbyView } from "./beats.ts";
import type { PullRequest } from "./codehost.ts";
import type { RunToCome } from "./coming.ts";
import { type Unopened, unopenedText } from "./folders.ts";
import { ago, minutes, percent, usageOf } from "./history.ts";
import { lacking } from "./labels.ts";
import { FILES_CAP, FILES_MAX_AGE_MS, LOG_MAX_AGE_MS, LOGS_CAP } from "./logs.ts";
import { type Job, LocalTarget, lockList, locksByTarget, weightAway } from "./model.ts";
import type { PushedThere } from "./network.ts";
import type { PushedJob, PushedList } from "./pushed.ts";
import { fullText, LOCAL, MACHINE, machineOf, takesNoSlot } from "./routing.ts";
import { awayText, duration, printable } from "./run.ts";
import { estimateStarts, type LockWait, lockWaits } from "./scheduler.ts";
import { bytes } from "./size.ts";
import { monthAt, type Stood } from "./starter.ts";

/**
 * The version of the `--json` shapes below. They are stable: a field is added, never changed or removed, within one
 * version; the menu bar draws them (docs/samples holds examples its tests use).
 */
export const SCHEMA = 1;

/** The lock a waiting job waits for, and the job that holds it (running) or reserved it first (waiting). */
export interface WaitsFor {
  lock: string;
  /** The target it needs the lock on, when it is for that one only; nothing for one it needs anywhere. */
  on: string | null;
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
  /** The machine that runs it, by name, when its target is `machine`; nothing elsewhere. */
  machine: string | null;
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
  /** A queued job's place in its target's line, from 1; nothing for a running one, or one that takes no slot there. */
  position: number | null;
  /** Where its log is (a file's path, a URL), once it runs and keeps one (`towerline run --log`). */
  log: string | null;
  /** What it needs alone (`towerline run --lock`): it runs only when no running job holds one. */
  locks: string[];
  /** What it needs alone on one target only, by target (`on:` in towerline.yml). */
  locksOn: Record<string, string[]>;
  /** What the user's machine that runs it must have (`labels` in towerline.yml), all of them. */
  labels: string[];
  /** The one machine of the user's that it is for, by name (`towerline run --on phone`); nothing for any that can run it. */
  onMachine: string | null;
  /** For a queued job, the lock it waits for, when it waits for one; nothing when it waits for a slot, or runs. */
  waitsFor: WaitsFor | null;
  /**
   * For a queued job, the machines that alone could run it, by name, while none of them takes one; none otherwise. And those
   * of them that their user has rest, there or not.
   */
  away: string[];
  paused: string[];
  /** Its usual time: the median of its project and name's passed runs lately; nothing until it has one. */
  usualMs: number | null;
  /** A running job: about when it ends, from its usual time (ms since the epoch); nothing without one. */
  endsAt: number | null;
  /** A queued job: about when it starts, from the usual times of those ahead; nothing when one has none. */
  startsAt: number | null;
}

/** A job that ended lately, as `towerline ls --json` shows it (`recent`): for the menu bar. */
export interface RecentJob {
  id: string;
  project: string;
  name: string;
  state: Job["state"];
  exitCode: number | null;
  /** The newer job that replaced it (it ended `canceled`). */
  replacedBy: string | null;
  endedAt: number;
  /** How long it ran; nothing when it never started, or was lost. */
  ranMs: number | null;
  log: string | null;
  /**
   * The targets it may run on when it is run again by a click (`towerline rerun`); nothing when it passed or was
   * replaced, or when that takes a terminal.
   */
  again: string[] | null;
}

/** What the agent says beyond the jobs, for `ls`: each one's usual time (by id) and the jobs that ended lately. */
export interface LsExtra {
  usual?: Readonly<Record<string, number>>;
  recent?: readonly Job[];
  /** The jobs the runs connected now are still to queue. */
  coming?: readonly RunToCome[];
  /** The queued jobs that wait for a lock, by id, as the queue decides it: worked out from the jobs unless said. */
  waits?: Readonly<Record<string, SaidWait>>;
  /** The queued jobs that wait for targets that refuse to start one, by id, with what those said (said with `waits`). */
  full?: Readonly<Record<string, FullAt[]>>;
  /** The queued jobs that only machines that take none now could run, by id, with those machines' names (said with `waits`). */
  away?: Readonly<Record<string, string[]>>;
  /** The machines that their user has rest, by name (said with `waits`). */
  paused?: readonly string[];
  /** The version of the Towerline that answers (the CLI). */
  towerline?: string;
  /** Whether an agent is there that doesn't answer. */
  unanswered?: boolean;
  /** What was pushed from this machine to its router, as that one says it. */
  pushed?: PushedThere;
  /** What its standby did while this machine was away. */
  back?: LsBack;
}

/** A lock wait as the agent says it (`GET /v1/jobs?waits=1`): the lock, the id of the job that has it, and on which target. */
export interface SaidWait {
  lock: string;
  by: string;
  on?: string;
}

/** The queue's lock waits, to say. */
export function sayWaits(waits: ReadonlyMap<string, LockWait>): Record<string, SaidWait> {
  return Object.fromEntries([...waits].map(([id, { by, ...wait }]) => [id, { ...wait, by: by.id }]));
}

/**
 * The jobs that wait for a lock, from what the agent says: it knows which targets take which jobs. One from before it
 * said so has them worked out here, from all that `jobs` list but the targets that can't run jobs now.
 */
export function waitsAmong(
  info: AgentInfo | undefined,
  jobs: readonly Job[],
  said: LsExtra["waits"],
): Map<string, LockWait> {
  if (said === undefined) {
    const away = new Set(info?.targets?.flatMap((t) => (t.unavailable === undefined ? [] : [t.name])));
    return lockWaits(jobs, (job) => job.targets.filter((name) => !away.has(name)));
  }
  const byId = new Map(jobs.map((job) => [job.id, job]));
  return new Map(
    Object.entries(said).flatMap(([id, { by, ...wait }]) => {
      const holder = byId.get(by);
      return holder === undefined ? [] : [[id, { ...wait, by: holder }] as const];
    }),
  );
}

/** A job a run is still to queue, once those it waits for ended (docs/plan/queue.md › Jobs to come). */
export interface LsToCome {
  project: string;
  name: string;
  /** The targets it may run on, in the order it prefers them. */
  targets: string[];
  commit: string | null;
  branch: string | null;
  repo: string | null;
  pr: PullRequest | null;
  /** The jobs it waits for, by name, each with the ids of the jobs it is in the queue: none before it is queued. */
  after: { name: string; jobs: string[] }[];
  /** The user's machines its run waits for, none of them there, when it does (on a standby). */
  away?: readonly string[];
}

/** A target, with what runs on it and what waits for it. */
export interface LsTarget {
  name: string;
  /** How many slots it has; nothing when the agent doesn't say (a target it doesn't know). */
  slots: number | null;
  /** The slots its running jobs take. */
  used: number;
  /** How many jobs it runs at once, for a target that runs them itself and says so; nothing for the user's machines. */
  room: number | null;
  /** Why it takes no job now (of `repo`), when it refused to start one, and when it is asked again (ms since 1970). */
  full?: { why: string; again: number; repo?: string }[];
  running: LsJob[];
  queued: LsJob[];
  /** The jobs that runs are still to queue, for this target first: they hold nothing, and may still be skipped. */
  toCome: LsToCome[];
}

/** `towerline ls --json`: what runs and waits, by target. */
export interface LsView {
  schema: typeof SCHEMA;
  /** The agent that answered; nothing when none runs (then nothing runs or waits). */
  agent: { pid: number; version: string; api: number } | null;
  running: number;
  queued: number;
  targets: LsTarget[];
  /** The last jobs that ended, newest first (5 at most); none from an agent from before they were said. */
  recent: RecentJob[];
  /**
   * The Towerline that answered (the CLI, not the agent): an icon in the menu bar of another version gives way to its
   * own. None from a Towerline before 0.7.1.
   */
  towerline?: { version: string };
  /** True when an agent is there but doesn't answer: `agent` is null, and what runs and waits isn't known. */
  unanswered?: true;
  /** The folders the agent can't open, whose projects' watched branches wait: when there are some. */
  folders?: Unopened[];
  /** This router's standby: when one is set up. */
  standby?: LsStandby;
  /** What that one did while this machine was away: for an hour, when there is any. */
  back?: LsBack;
  /** The jobs pushed from this machine, which its router runs: only on one that may push to it. */
  pushed?: LsPushed;
}

/** How this router's standby is (`towerline router`), in as much as a line of a menu says. */
export interface LsStandby {
  /** Whose it is: this machine, by its name (since 0.33.0). */
  of?: string;
  /** Where it is, by its name; nothing when that isn't known. */
  on: string | null;
  /** Whether new pushes are this machine's now. */
  takes: boolean;
  /** Whether it takes over no more, as asked (`towerline router pause`): whatever else there is to say of it. */
  paused: boolean;
  /** Since when the pushes are lent to it though this machine is there, as asked (`towerline router hand-over`); nothing when not. */
  lent: number | null;
  /** Whether this machine goes on running jobs meanwhile, as where the standby is its router (since 0.34.0). */
  works?: boolean;
  /** `there`: it stands in for this machine. `silent`: its starter doesn't answer. */
  is: "ready" | "preparing" | "broken" | "paused" | "there" | "silent";
  /** Since when it is there; nothing while it isn't. */
  since: number | null;
  /** Why it is broken or silent, or doesn't work though it is there. */
  why: string | null;
  /** How many of its jobs run and wait, while it is there; nothing when that isn't known. */
  jobs: { running: number; waiting: number } | null;
  /** For how many repositories its GitHub token isn't enough, and when that ends, if it is known. */
  short: number;
  tokenEnds: number | null;
}

/** What a standby did while this machine was away, with every job of it. */
export type BackJobs = Pick<LsBack, "since" | "at"> & { jobs: readonly Job[] };

/** How many of those are listed. */
const BACK_LISTED = 5;

/** What a standby did while this machine was away, for an hour from when it was here. */
export interface LsBack {
  /** Since when it stood in for this machine, and when its work was here. */
  since: number;
  at: number;
  /** How many jobs of it ended, and the first few of them: those that didn't pass, then the last that ended. */
  ended: number;
  jobs: RecentJob[];
}

/** Where a standby is: the machine's name, or the cloud, as its starter's address says. Nothing when that isn't known. */
export const placeOf = ({ address, machine }: Pick<StandbyView, "address" | "machine">): string | null =>
  machine ?? (address !== null && new URL(address).hostname.endsWith(".workers.dev") ? "Cloudflare" : null);

/** What there is to say in a line of the standby `of` this machine, as that is named. */
export function lsStandby(standby: StandbyView, takes: boolean, short: number, of?: string): LsStandby {
  const { paused, lent, works, brings, wrong, stands, prepared, tokenEnds } = standby;
  const [is, why]: [LsStandby["is"], string | null] =
    wrong !== null
      ? ["silent", wrong]
      : stands !== null
        ? ["there", stands.why]
        : paused
          ? ["paused", null]
          : prepared === null
            ? ["preparing", null]
            : prepared.why !== null
              ? ["broken", prepared.why]
              : ["ready", null];
  const on = placeOf(standby);
  // What it said last of its jobs says nothing once it doesn't work.
  const there = { since: stands?.since ?? null, why, jobs: why === null ? (stands?.jobs ?? null) : null };
  // As its work comes here, it is as if this machine were back from being away.
  return {
    ...(of === undefined ? {} : { of }),
    on,
    takes,
    paused,
    lent: brings ? null : lent,
    works,
    is,
    ...there,
    short,
    tokenEnds,
  };
}

/** What a standby does, in as many words as a line of it has room for; nothing when that isn't known. */
export function jobsThere(jobs: LsStandby["jobs"]): string | undefined {
  if (jobs === null) return undefined;
  const { running, waiting } = jobs;
  const some = (n: number, does: string) => `${n} ${n === 1 ? `job ${does}s` : `jobs ${does}`}`;
  if (running === 0) return waiting === 0 ? "nothing runs there" : `${some(waiting, "wait")} there`;
  return `${some(running, "run")} there${waiting === 0 ? "" : `, ${waiting} ${waiting === 1 ? "waits" : "wait"}`}`;
}

/** How long before a standby's GitHub token ends it is said what to do. */
export const TOKEN_SOON_MS = 14 * 24 * 3600_000;

/** When its GitHub token ends, `left` ms from now, and what to do then. `machine`: the one that it is on, whose token it is. */
export function tokenText(left: number, machine: string | null): string {
  const again =
    machine === null ? "make another, and `towerline router add cloudflare` takes it" : `renew it on ${machine}`;
  return `${left <= 0 ? "has ended" : `ends in ${ago(left)}`}${left < TOKEN_SOON_MS ? `: ${again}` : ""}`;
}

/**
 * For how long there was a standby this month, and in the last once all of that was counted. Nothing when that isn't known, or was said
 * in another month.
 */
export function stoodText(stood: Stood | null, now: number): string | undefined {
  const [month, last] = [monthAt(now), monthAt(now, -1)];
  if (stood?.month !== month.name) return undefined;
  const { ms, before, since } = stood;
  const rest =
    since > month.from
      ? `, counted for ${ago(now - since)}`
      : since > last.from
        ? ""
        : `; ${minutes(before)} last month`;
  return `${minutes(ms)}${rest}`;
}

/** A job that ended, as a menu shows it. */
function recentJob(job: Job & { endedAt: number }): RecentJob {
  return {
    id: job.id,
    project: job.project,
    name: job.name,
    state: job.state,
    exitCode: job.exitCode,
    replacedBy: job.replacedBy ?? null,
    endedAt: job.endedAt,
    ranMs: job.startedAt === null || job.state === "lost" ? null : job.endedAt - job.startedAt,
    log: job.log,
    again: againOn(job),
  };
}

const hasEnded = (job: Job): job is Job & { endedAt: number } => job.endedAt !== null;

/**
 * The jobs that came back and ended, in the order that they are shown in: what didn't pass is what to look at. One that only
 * waited there, for this machine or until a newer run replaced it, did nothing: it is among those that ended lately, as any other.
 */
export const backInOrder = (jobs: readonly Job[]): (Job & { endedAt: number })[] =>
  jobs
    .filter(hasEnded)
    .filter((job) => job.cut !== true && (job.startedAt !== null || job.replacedBy === undefined))
    .toSorted((a, b) => Number(a.state === "passed") - Number(b.state === "passed") || b.endedAt - a.endedAt);

/** What came back, as `ls` lists it, and the agent tells it: nothing when none of it ended. */
export function backOf({ since, at, jobs }: BackJobs): LsBack | undefined {
  const ended = backInOrder(jobs);
  if (ended.length === 0) return undefined;
  return { since, at, ended: ended.length, jobs: ended.slice(0, BACK_LISTED).map(recentJob) };
}

/** What was pushed from this machine to its router: apart from its own jobs, whose slots and line it isn't in. */
export interface LsPushed extends PushedList {
  /** The router, by its name. */
  router: string;
  /** Why it can't be asked now: what goes on there isn't known then, and the lists are empty. */
  why: string | null;
}

/**
 * What runs and waits, by target, from the agent's jobs (those running and queued, in the order they came). A queued
 * job is shown under the first target it lists, the one it waits for first: not this machine without its labels.
 */
export function lsView(
  info: AgentInfo | undefined,
  jobs: readonly Job[],
  extra: LsExtra = {},
  now: number = Date.now(),
): LsView {
  const usual = new Map(Object.entries(extra.usual ?? {}));
  const starts = estimates(info, jobs, usual, now);
  const targets = new Map<string, LsTarget>();
  const target = (name: string): LsTarget => {
    let found = targets.get(name);
    if (found === undefined) {
      found = { name, slots: null, used: 0, room: null, running: [], queued: [], toCome: [] };
      targets.set(name, found);
    }
    return found;
  };
  if (info !== undefined) target("local").slots = info.slots;
  const waits = waitsAmong(info, jobs, extra.waits);
  const has = info?.targets?.find((t) => t.name === LOCAL)?.labels;
  const waitsAt = ({ targets: [first = LOCAL, ...others], labels }: Job) =>
    first === LOCAL && has !== undefined && lacking(labels, has).length > 0 ? (others[0] ?? first) : first;
  for (const job of jobs) {
    if (job.state === "running") {
      const on = target(job.target ?? "local");
      // A job of weight 0 takes no slot of this machine, and one place anywhere else.
      on.used += takesNoSlot(job, on.name) ? 0 : weightAway(job);
      on.running.push(lsJob(job, null, undefined, usual.get(job.id), undefined));
    } else if (job.state === "queued") {
      const on = target(waitsAt(job));
      // One that takes no slot is in no line: those that wait for one aren't behind it.
      const last = on.queued.findLast((j) => j.position !== null)?.position ?? 0;
      const place = takesNoSlot(job, on.name) ? null : last + 1;
      const away = extra.away?.[job.id];
      on.queued.push(lsJob(job, place, waits.get(job.id), usual.get(job.id), starts.get(job.id), away, extra.paused));
    }
  }
  for (const { jobs: some, project, commit = null, branch = null, repo = null, pr } of extra.coming ?? []) {
    for (const { name, targets, after, away } of some) {
      const needed = jobs.find((job) => after.some((one) => one.jobs.includes(job.id)));
      target(targets[0] ?? LOCAL).toCome.push({
        project,
        name,
        targets,
        commit,
        branch,
        repo,
        // Found by the agent for a job of the run's, when the run said none.
        pr: pr ?? needed?.pr ?? null,
        after,
        ...(away === undefined ? {} : { away }),
      });
    }
  }
  // The cloud targets turned on, idle too: their room says why nothing waits for them.
  for (const { name, room, unavailable, full } of info?.targets ?? []) {
    if (name === LOCAL || name === MACHINE || (unavailable !== undefined && !targets.has(name))) continue;
    target(name).room = room ?? null;
    if (full !== undefined) target(name).full = full;
  }
  const all = [...targets.values()];
  return {
    schema: SCHEMA,
    agent: info === undefined ? null : { pid: info.pid, version: info.version, api: info.api },
    running: all.reduce((n, t) => n + t.running.length, 0),
    queued: all.reduce((n, t) => n + t.queued.length, 0),
    targets: all,
    recent: (extra.recent ?? []).filter(hasEnded).map(recentJob),
    ...(extra.towerline === undefined ? {} : { towerline: { version: extra.towerline } }),
    ...(extra.unanswered === true ? { unanswered: true } : {}),
    ...(info?.folders === undefined ? {} : { folders: info.folders }),
    ...(info?.standby === undefined ? {} : { standby: info.standby }),
    ...(extra.back === undefined ? {} : { back: extra.back }),
    ...(extra.pushed === undefined
      ? {}
      : { pushed: { why: null, waiting: [], jobs: [], toCome: [], ...extra.pushed } }),
  };
}

/** The targets a click may run a job on again, if it may. */
function againOn(job: Job): string[] | null {
  const click = byClick(job);
  return click !== undefined && "on" in click ? click.on : null;
}

/** About when each queued local job starts, from the usual times (`estimateStarts`); none without an agent. */
export function estimates(
  info: AgentInfo | undefined,
  jobs: readonly Job[],
  usual: ReadonlyMap<string, number>,
  now: number,
): Map<string, number> {
  if (info === undefined || usual.size === 0) return new Map();
  const { labels: has = [], away } = info.targets?.find((t) => t.name === LOCAL) ?? {};
  // It starts them once it is back, whenever that is.
  if (away !== undefined) return new Map();
  return estimateStarts(jobs, [new LocalTarget({ slots: info.slots, labels: () => has })], usual, now);
}

/** What a lock wait says of the job it waits behind. */
export function waitsFor(wait: LockWait | undefined): WaitsFor | null {
  if (wait === undefined) return null;
  const { id, project, name, state } = wait.by;
  return { lock: wait.lock, on: wait.on ?? null, job: { id, project, name, state } };
}

/** What a job needs alone, in words: "web:db, port:3100 on local". */
export function locksText({ locks = [], locksOn = {} }: Pick<Job, "locks" | "locksOn">): string {
  const some = lockList(Object.values(locksOn).flat()).map((lock) => {
    const on = Object.keys(locksOn).filter((target) => locksOn[target]?.includes(lock));
    return `${lock} on ${on.join(" and ")}`;
  });
  return [...locks, ...some].join(", ");
}

/** The lock wait, in words: "for the lock `web:db`, held by web › database". */
function waitText(wait: WaitsFor): string {
  const by = wait.job.state === "running" ? "held by" : "after";
  return `for the lock ${printable(wait.lock)}${wait.on === null ? "" : ` on ${printable(wait.on)}`}, ${by} ${title(wait.job)}`;
}

function lsJob(
  job: Job,
  position: number | null,
  wait: LockWait | undefined,
  usual: number | undefined,
  startsAt: number | undefined,
  away: readonly string[] = [],
  paused: readonly string[] = [],
): LsJob {
  const running = job.state === "running";
  return {
    id: job.id,
    project: job.project,
    name: job.name,
    state: running ? "running" : "queued",
    target: running ? job.target : null,
    machine: running ? machineOf(job) : null,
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
    locksOn: locksByTarget(job.locksOn ?? {}),
    labels: [...(job.labels ?? [])],
    onMachine: job.onMachine ?? null,
    waitsFor: waitsFor(wait),
    away: [...away],
    paused: away.filter((name) => paused.includes(name)),
    usualMs: usual ?? null,
    endsAt: running && usual !== undefined ? (job.startedAt ?? job.createdAt) + usual : null,
    startsAt: running ? null : (startsAt ?? null),
  };
}

/** What the usual time says of a job now, in words: ", about 2 min left", ", starts in about 3 min", or nothing. */
export function estimateText(job: Pick<LsJob, "state" | "usualMs" | "endsAt" | "startsAt">, now: number): string {
  if (job.state === "running") {
    if (job.endsAt === null || job.usualMs === null) return "";
    return job.endsAt > now
      ? `, about ${ago(job.endsAt - now)} left`
      : `, longer than usual (${duration(job.usualMs)})`;
  }
  if (job.startsAt === null) return "";
  return job.startsAt > now ? `, starts in about ${ago(job.startsAt - now)}` : ", starts about now";
}

/** `towerline ls`, in words: each target, with its running jobs, then those waiting, in line. */
export function lsText(view: LsView, now: number): string {
  if (view.unanswered) {
    return "the agent is there but doesn't answer, so what runs and waits isn't known (`towerline agent status`)\n";
  }
  if (view.agent === null) return "no agent runs: nothing runs or waits\n";
  const lines: string[] = [];
  // The user's machines are one target, `local`, as the project's settings have it: this one's slots, then its jobs and
  // the others', each saying where it runs.
  const others = view.targets.find((t) => t.name === MACHINE);
  for (const t of view.targets) {
    if (t === others && view.targets.some((one) => one.name === LOCAL)) continue;
    const theirs = t.name === LOCAL ? others : undefined;
    const slots =
      t.slots === null
        ? t.room === null
          ? ""
          : `: ${t.running.length} of ${t.room} in use`
        : t.slots === 0
          ? ": no slots"
          : `: ${t.used} of ${t.slots} slot${t.slots === 1 ? "" : "s"} in use`;
    const elsewhere = theirs?.running.length ?? 0;
    const more = elsewhere === 0 ? "" : `, ${elsewhere} job${elsewhere === 1 ? "" : "s"} on your other machines`;
    lines.push(`${t.name}${slots}${more}`);
    for (const full of t.full ?? []) lines.push(`  ${printable(fullText(full, now))}`);
    /** The jobs of a target, each with that one: a waiting job's first may be one that can't run it. */
    const at = (jobs: readonly LsJob[] = [], name: string) => jobs.map((j) => ({ ...j, at: name }));
    const rows = [
      ...at(t.running, t.name),
      ...at(theirs?.running, MACHINE),
      ...at(t.queued, t.name),
      ...at(theirs?.queued, MACHINE),
    ];
    const toCome = [...t.toCome, ...(theirs?.toCome ?? [])];
    // An idle cloud's room says it.
    if (rows.length + toCome.length === 0 && t.room === null) lines.push("  nothing runs or waits");
    const width = Math.max(0, ...[...rows, ...toCome].map((j) => title(j).length));
    for (const j of rows) {
      const state = j.state === "running" ? "running" : "waiting";
      const line =
        (j.machine === null ? "" : ` on ${printable(j.machine)}`) +
        estimateText(j, now) +
        (takesNoSlot(j, j.at) ? ", takes no slot" : "") +
        (j.position === null ? "" : `, ${ordinal(j.position)} in line`) +
        (j.state === "queued" && j.at === MACHINE && j.away.length === 0 ? ` for ${oneOf(j)}` : "") +
        (j.waitsFor === null ? "" : `, ${waitText(j.waitsFor)}`) +
        (j.away.length === 0 ? "" : `, for ${awayText(j.away, j.paused)}`);
      const what = madeFor(j);
      lines.push(
        `  ${state}  ${title(j).padEnd(width)}  ${j.id}  for ${duration(now - j.since)}${line}${what === "" ? "" : `  ${what}`}`,
      );
    }
    for (const j of toCome) {
      const what = madeFor(j);
      const alone = j.away === undefined ? CUT_SHORT : `for ${awayText(j.away)}`;
      lines.push(
        `  to come  ${title(j).padEnd(width)}  ${j.after.length === 0 ? alone : `after ${j.after.map((one) => afterText(one, view)).join(", ")}`}${what === "" ? "" : `  ${what}`}`,
      );
    }
  }
  if (view.pushed !== undefined) lines.push(...pushedLines(view.pushed, now));
  for (const folder of view.folders ?? []) {
    lines.push(`${unopenedText(folder)} (the watched branches of ${folder.projects.map(printable).join(", ")} wait)`);
  }
  return `${lines.join("\n")}\n`;
}

/** How long a pushed job that ended is still shown: its id is what `logs` and `status` take. */
const PUSHED_SHOWN_MS = 60 * 60_000;

/** The pushed jobs to show: those that go on, and those that ended lately. */
export function pushedShown(jobs: readonly PushedJob[], now: number): PushedJob[] {
  return jobs.filter(({ endedAt }) => endedAt === null || now - endedAt < PUSHED_SHOWN_MS);
}

/** Said of a job that waits for no other: its run's process is gone, and the agent is about to go on with it. */
const CUT_SHORT = "as its run was cut short: it goes on in a moment";

/** What was pushed from here, in words: nothing when nothing goes on there, nor ended lately. */
function pushedLines({ router, why, waiting, jobs, toCome }: LsPushed, now: number): string[] {
  const at = `the router ${printable(router)}`;
  if (why !== null) return [`pushed from here: ${at} can't be asked how it goes: ${printable(why)}`];
  const shown = pushedShown(jobs, now);
  const wide = Math.max(0, ...[...shown, ...toCome].map((job) => title(job).length));
  const rows = [
    ...waiting.map(
      ({ project, what, commit, at }) =>
        `  waiting  ${title({ project, name: what })} at ${commit.slice(0, 12)}, until its remote has that commit, for ${duration(now - at)}`,
    ),
    ...shown.map((job) => {
      const { id, state, target, machine, createdAt, startedAt, endedAt, usualMs } = job;
      const on = target === null ? "" : ` on ${printable(machine ?? (target === LOCAL ? router : target))}`;
      const since = startedAt ?? createdAt;
      const endsAt = state === "running" && usualMs !== null ? since + usualMs : null;
      const how =
        endedAt !== null
          ? `${duration(now - endedAt)} ago${on}`
          : `for ${duration(now - (state === "running" ? since : createdAt))}${on}` +
            (state === "running" ? estimateText({ state, usualMs, endsAt, startsAt: null }, now) : "");
      const what = madeFor(job);
      return `  ${state === "queued" ? "waiting" : state}  ${title(job).padEnd(wide)}  ${id}  ${how}${what === "" ? "" : `  ${what}`}`;
    }),
    ...toCome.map(
      (job) =>
        `  to come  ${title(job).padEnd(wide)}  ${job.after.length === 0 ? CUT_SHORT : `after ${job.after.map(printable).join(", ")}`}`,
    ),
  ];
  return rows.length === 0 ? [] : [`pushed from here, on ${at}`, ...rows];
}

/** Which machine a job in line for `machine` is for: the one that it names, or any of the others. */
const oneOf = ({ onMachine }: Pick<LsJob, "onMachine">): string =>
  onMachine === null ? "another of your machines" : printable(onMachine);

/** A job that one to come waits for, and how it is: "ci/changes (running)", "ci/changes (3rd in line here)". */
function afterText({ name, jobs }: LsToCome["after"][number], view: LsView): string {
  const its = view.targets.flatMap((t) =>
    [...t.running, ...t.queued].flatMap((job) => (jobs.includes(job.id) ? [{ ...job, on: t.name }] : [])),
  );
  // Of a matrix's entries, the furthest: those that run, then the first in line.
  const first = its.find((job) => job.state === "running") ?? its[0];
  if (first === undefined) return printable(name);
  const { on } = first;
  const how =
    first.state === "running"
      ? "running"
      : first.position === null
        ? "waiting"
        : `${ordinal(first.position)} in line ${on === LOCAL ? "here" : on === MACHINE ? `for ${oneOf(first)}` : `for ${printable(on)}`}`;
  return `${printable(name)} (${how})`;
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

export function ordinal(n: number): string {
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
  | "commit"
  | "dirty"
  | "branch"
  | "repo"
  | "pr"
  | "keepLog"
  | "report"
  | "background"
  | "replace"
  | "replacedBy"
  | "locks"
  | "locksOn"
  | "labels"
  | "onMachine"
  | "cpuP95"
  | "cpuAvg"
  | "peakRss"
  | "waitLoad"
  | "why"
> & {
  /** Its command's CPU as a share of the machine (0 to 1), and its peak memory in bytes, once its run measured them. */
  cpuP95: number | null;
  cpuAvg: number | null;
  peakRss: number | null;
  /** How busy the machine was (0 to 1) while it waited, once it started, when the agent read it then. */
  waitLoad: number | null;
  /** What it needs alone (`run --lock`). */
  locks: string[];
  /** What it needs alone on one target only, by target. */
  locksOn: Record<string, string[]>;
  /** The size of the machine it asks for, by target (`on:` in towerline.yml). */
  sizes: Record<string, string>;
  /** What the user's machine that runs it must have, all of them. */
  labels: string[];
  /** The one machine of the user's that it is for, by name; nothing for any that can run it. */
  onMachine: string | null;
  /** For a queued job, the lock it waits for, when it waits for one; nothing otherwise. */
  waitsFor: WaitsFor | null;
  /**
   * For a queued job, the machines that alone could run it, by name, while none of them takes one; none otherwise. And those
   * of them that their user has rest.
   */
  away: string[];
  paused: string[];
  /** Its usual time, while it runs or waits; nothing until it has one. */
  usualMs: number | null;
  /** A running job: about when it ends (ms since the epoch). */
  endsAt: number | null;
  /** A queued job: about when it starts. */
  startsAt: number | null;
  /** The newer job that replaced it (`run --replace`); nothing when none did. */
  replacedBy: string | null;
  /** Why it never ran, when its target couldn't start it. */
  why: string | null;
  /** Whether its status is posted on its commit at the code host (`run --report`). */
  report: boolean;
  commit: string | null;
  /** Its working tree had changes to tracked files: it runs them, not its commit alone. */
  dirty: boolean;
  branch: string | null;
  repo: string | null;
  pr: PullRequest | null;
  /** The machine it runs or ran on, by name, when its target is `machine`; nothing elsewhere. */
  machine: string | null;
};

/** What `status` knows of a running or queued job's times: its usual time, and when a queued one starts, about. */
export interface StatusEstimate {
  usualMs?: number;
  startsAt?: number;
  /** The machines that alone could run it, none of which takes one now; and those that their user has rest. */
  away?: readonly string[];
  paused?: readonly string[];
}

/** `towerline status <job> --json`. */
export interface StatusView {
  schema: typeof SCHEMA;
  job: StatusJob;
}

export function statusView(job: Job, wait?: LockWait, estimate: StatusEstimate = {}): StatusView {
  return {
    schema: SCHEMA,
    job: {
      id: job.id,
      project: job.project,
      name: job.name,
      commit: job.commit ?? null,
      dirty: job.dirty === true,
      branch: job.branch ?? null,
      repo: job.repo ?? null,
      pr: job.pr ?? null,
      report: job.report === true,
      replacedBy: job.replacedBy ?? null,
      why: job.why ?? null,
      locks: [...(job.locks ?? [])],
      locksOn: locksByTarget(job.locksOn ?? {}),
      sizes: { ...job.steps?.sizes },
      labels: [...(job.labels ?? [])],
      onMachine: job.onMachine ?? null,
      waitsFor: waitsFor(wait),
      away: [...(estimate.away ?? [])],
      paused: (estimate.away ?? []).filter((name) => estimate.paused?.includes(name) === true),
      usualMs: estimate.usualMs ?? null,
      endsAt:
        job.state === "running" && estimate.usualMs !== undefined
          ? (job.startedAt ?? job.createdAt) + estimate.usualMs
          : null,
      startsAt: job.state === "queued" ? (estimate.startsAt ?? null) : null,
      command: [...job.command],
      weight: job.weight,
      targets: [...job.targets],
      state: job.state,
      target: job.target,
      machine: machineOf(job),
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      endedAt: job.endedAt,
      exitCode: job.exitCode,
      ...usageOf(job),
      log: job.log,
    },
  };
}

/** Why a job has no log. */
export const NO_LOG = "its output went only where it was going (`towerline run --log` keeps it)";

/** What is said of a log that isn't there, once its job ended (`pruneLogs`). */
export const LOG_GONE = `isn't there: logs are kept ${LOG_MAX_AGE_MS / (24 * 3600_000)} days, up to ${LOGS_CAP / 1024 ** 3} GB in all, and those of jobs that failed go last`;

/** Why a job that ended has no files. */
export const FILES_GONE = `has none: its steps kept none (an \`actions/upload-artifact\` step does), or they are gone: files are kept ${FILES_MAX_AGE_MS / (24 * 3600_000)} days, up to ${FILES_CAP / 1024 ** 3} GB in all, and those of jobs that failed go last`;

/** `towerline status <job>`, in words. */
export function statusText(
  job: Job,
  now: number,
  wait?: LockWait,
  estimate: StatusEstimate = {},
  full: readonly FullAt[] = [],
  /** The router that has it, when it was pushed there from here, and whether that keeps its log. */
  there?: { router: string; keepsLog: boolean },
): string {
  const ago = (t: number) => `${duration(now - t)} ago`;
  const { usualMs, endsAt, startsAt, away, paused } = statusView(job, wait, estimate).job;
  const rows: [string, string][] = [
    [
      "state",
      stateLine(job, now) +
        estimateText({ state: job.state === "running" ? "running" : "queued", usualMs, endsAt, startsAt }, now),
    ],
  ];
  if (usualMs !== null) rows.push(["usually", duration(usualMs)]);
  const waiting = waitsFor(wait);
  if (waiting !== null) rows.push(["waits", `${waitText(waiting)} (${waiting.job.id})`]);
  else if (job.state === "running" && job.remote?.waits === true)
    rows.push(["waits", `for a machine on \`${printable(`${job.target}`)}\``]);
  else if (away.length > 0) rows.push(["waits", `for ${awayText(away, paused)}`]);
  else for (const one of full) rows.push(["waits", printable(`for \`${one.target}\`, which ${fullText(one, now)}`)]);
  if (there === undefined) rows.push(["command", printable(job.command.join(" "))]);
  else rows.push(["router", `${printable(there.router)}, which runs what is pushed from here`]);
  if (job.commit !== undefined) {
    rows.push(["commit", `${printable(job.commit)}${job.dirty === true ? ", with changes to tracked files" : ""}`]);
  }
  if (job.branch !== undefined) rows.push(["branch", printable(job.branch)]);
  if (job.pr !== undefined) {
    rows.push(["pr", `#${job.pr.number}${job.pr.url === null ? "" : ` ${printable(job.pr.url)}`}`]);
  }
  if (job.repo !== undefined) rows.push(["repo", printable(job.repo)]);
  if (job.report === true) rows.push(["reports", `its status on its commit, as towerline/${printable(job.name)}`]);
  if (job.weight !== 1) rows.push(["weight", String(job.weight)]);
  const locks = locksText(job);
  if (locks !== "") rows.push(["locks", printable(locks)]);
  const sizes = Object.entries(job.steps?.sizes ?? {}).map(([name, size]) => `${size} on ${name}`);
  if (sizes.length > 0) rows.push(["size", printable(sizes.join(", "))]);
  if (job.labels !== undefined) rows.push(["labels", job.labels.join(", ")]);
  if (job.onMachine !== undefined) rows.push(["for", `${printable(job.onMachine)} alone`]);
  rows.push(["queued", ago(job.createdAt)]);
  const machine = machineOf(job);
  const on = printable(machine ?? (there !== undefined && job.target === LOCAL ? there.router : `${job.target}`));
  if (job.startedAt !== null) rows.push(["started", `${ago(job.startedAt)}, on ${on}`]);
  if (job.endedAt !== null) rows.push(["ended", ago(job.endedAt)]);
  if (job.exitCode !== null) rows.push(["exit code", String(job.exitCode)]);
  if (job.why !== undefined) rows.push(["why", printable(job.why)]);
  const cpu = [
    ...(job.cpuP95 === undefined ? [] : [`p95 ${percent(job.cpuP95)}`]),
    ...(job.cpuAvg === undefined ? [] : [`average ${percent(job.cpuAvg)}`]),
  ];
  if (cpu.length > 0) rows.push(["cpu", `${cpu.join(", ")} of the machine`]);
  if (job.peakRss !== undefined) rows.push(["memory", `peak ${bytes(job.peakRss)}`]);
  if (job.waitLoad !== undefined) rows.push(["machine", `${percent(job.waitLoad)} busy while it waited`]);
  if (job.replacedBy !== undefined) rows.push(["replaced", `by a newer run of this job, ${printable(job.replacedBy)}`]);
  if (there?.keepsLog === true) rows.push(["log", `on the router: \`towerline logs ${job.id}\` shows it`]);
  else rows.push(["log", job.log === null ? `none: ${NO_LOG}` : printable(job.log)]);
  return `${job.id}  ${title(job)}\n${rows.map(([k, v]) => `${k.padEnd(9)}  ${v}`).join("\n")}\n`;
}

function stateLine(job: Job, now: number): string {
  if (job.state === "running") return `running, for ${duration(now - (job.startedAt ?? job.createdAt))}`;
  if (job.state === "queued") return `waiting, for ${duration(now - job.createdAt)}`;
  return job.state;
}
