import type { CommitHere, RunHere } from "./api.ts";
import type { PullRequest } from "./codehost.ts";
import type { RunToCome } from "./coming.ts";
import { logPart } from "./dashboard.ts";
import { type Job, type JobState, STATES } from "./model.ts";
import type { Queue } from "./queue.ts";
import { machineOf } from "./routing.ts";
import { MoveRefused } from "./store.ts";

/*
 * What a machine may ask its router about the jobs it pushed (docs/plan/machines.md › The jobs pushed from a runner):
 * which they are and how they go, their logs, and to cancel one. Nothing of any other job, nor whether there is one.
 */

/** A job that a machine pushed, as its router tells it: these fields alone. No path, command or lock of the router's. */
export interface PushedJob {
  id: string;
  project: string;
  name: string;
  commit: string | null;
  branch: string | null;
  repo: string | null;
  pr: PullRequest | null;
  weight: number;
  /** Its status is posted on its commit, by the router. */
  report: boolean;
  targets: string[];
  state: JobState;
  target: string | null;
  /** The machine that runs it, by its name at the router, when its target is `machine`. */
  machine: string | null;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  exitCode: number | null;
  why: string | null;
  replacedBy: string | null;
  /** Its log: where it is, when a provider has it; `true` when the router keeps it. */
  log: string | boolean;
  usualMs: number | null;
}

/** A push whose jobs aren't queued yet: its commit isn't on its remote, or was found there a moment ago. */
export interface PushWaiting {
  project: string;
  /** The set, or the job, it runs. */
  what: string;
  commit: string;
  branch: string | null;
  at: number;
}

/** What a machine pushed: what goes on, and the last that ended. */
export interface PushedList {
  waiting: PushWaiting[];
  /** Those that run and wait, in the order they came, then the last that ended, newest first. */
  jobs: PushedJob[];
  /** Those its runs are still to queue, with the jobs each waits for, by name. */
  toCome: { project: string; name: string; commit: string | null; after: string[] }[];
}

/** What a machine pushed of one commit, as its router has it (`CommitHere`): for `towerline wait`. */
export interface PushedCommit {
  /** What the router's clock says, as its times are by that one. */
  now: number;
  /** Its jobs, in the order they came. */
  jobs: PushedJob[];
  runs: Omit<RunHere, "results" | "pushedBy" | "repo">[];
  /** Whether its push is on its way from the remote still: its run comes. */
  fetching: boolean;
}

/** Which jobs whoever asks may hear of: those that it pushed (`by`), of the repositories it may run now. */
export interface Asker {
  /** Nothing for the router of a standby: all that this one runs is for it (docs/plan/cloud-router.md › Seen from the computer). */
  by: string | undefined;
  may: (repo: string | undefined) => boolean;
}
/** A machine that may push. */
export interface Pusher extends Asker {
  by: string;
}
export const ITS_ROUTER: Asker = { by: undefined, may: () => true };

/** How many jobs that ended a list has, and among how many of the asker's they are looked for (its limit may leave some out). */
const ENDED = 5;
const LOOKED_AT = 50;

export interface PushedOptions {
  queue: Pick<Queue, "list" | "recent" | "recentOf" | "get" | "cancel" | "history">;
  /** The folder of the logs: nothing else is read (`logPart`). */
  logs: string;
  /** The runs connected now, with the jobs they are still to queue. */
  runs: () => readonly RunToCome[];
  waiting: (who: Asker) => PushWaiting[];
  /** The usual time of each of these jobs that has one, by id. */
  usual: (jobs: readonly Job[]) => Readonly<Record<string, number>>;
  /** What there is of a commit, whoever's it is. */
  commit: (commit: string) => Pick<CommitHere, "jobs" | "runs">;
}

/** The router's side. A job that isn't the asker's is one there isn't, as far as it is told. */
export class PushedJobs {
  readonly #o: PushedOptions;

  constructor(options: PushedOptions) {
    this.#o = options;
  }

  list(who: Asker): PushedList {
    const { queue, usual, runs, waiting } = this.#o;
    const going = queue.list("running", "queued").filter((job) => isTheirs(job, who));
    const ended = (who.by === undefined ? queue.recent(LOOKED_AT) : queue.recentOf(who.by, LOOKED_AT))
      .filter((job) => isTheirs(job, who))
      .slice(0, ENDED);
    const times = usual(going);
    return {
      waiting: waiting(who),
      jobs: [...going, ...ended].map((job) => this.#told(who, job, times[job.id])),
      toCome: runs()
        .filter((run) => isTheirs(run, who))
        .flatMap(({ project, commit = null, jobs }) =>
          jobs.map(({ name, after }) => ({ project, name, commit, after: after.map((one) => one.name) })),
        ),
    };
  }

  /** What there is of a commit that the asker pushed: its own jobs and runs alone, as in `list`. */
  commit(who: Asker, commit: string): PushedCommit {
    const { jobs, runs } = this.#o.commit(commit);
    return {
      now: Date.now(),
      jobs: jobs.filter((job) => isTheirs(job, who)).map((job) => this.#told(who, job)),
      runs: runs
        .filter((run) => isTheirs(run, who))
        .map(({ id, project, planned, left, allowed, beganAt, going }) => ({
          ...{ id, project, planned, left, allowed, beganAt, going },
        })),
      fetching: this.#o.waiting(who).some((push) => push.commit === commit),
    };
  }

  /** The job this names, by its id or the start of it, among the asker's own: none, or several. */
  find(who: Asker, ref: string): PushedJob | "none" | "several" {
    const exact = this.#theirs(who, ref);
    const found =
      exact === undefined
        ? this.#o.queue.list().filter((job) => job.id.startsWith(ref) && isTheirs(job, who))
        : [exact];
    if (found.length > 1) return "several";
    return found[0] === undefined ? "none" : this.#told(who, found[0], this.#o.usual(found)[found[0].id]);
  }

  /** A part of a job's log, from this byte (`logPart`); nothing when it isn't theirs, or the router keeps none. */
  log(who: Asker, id: string, from: number): Response | undefined {
    const { queue, logs } = this.#o;
    if (this.#theirs(who, id) === undefined) return undefined;
    const part = logPart({ queue, logs }, id, String(from));
    // Why there is none may name a folder of the router's.
    return part.ok ? part : undefined;
  }

  async cancel(who: Asker, id: string): Promise<PushedJob | undefined> {
    if (this.#theirs(who, id) === undefined) return undefined;
    return this.#told(who, await this.#o.queue.cancel(id));
  }

  #told(who: Asker, job: Job, usualMs?: number): PushedJob {
    const { replacedBy } = job;
    // Another's job replaced it: its id isn't the asker's to know.
    const its = replacedBy !== undefined && this.#theirs(who, replacedBy) !== undefined;
    return { ...told(job, usualMs), replacedBy: its ? replacedBy : null };
  }

  #theirs(who: Asker, id: string): Job | undefined {
    const job = this.#o.queue.get(id);
    return job !== undefined && isTheirs(job, who) ? job : undefined;
  }
}

const isTheirs = ({ pushedBy, repo }: Pick<Job, "pushedBy" | "repo">, { by, may }: Asker): boolean =>
  (by === undefined || pushedBy === by) && may(repo);

/** What is asked: all of it, or of one commit; a job (`ref`), a part of its log, or its end. */
export interface PushedAsk {
  ref?: string | undefined;
  what?: string | undefined;
  from?: unknown;
  commit?: unknown;
}

/** Answers what a machine asks of what it pushed. A job that isn't its own is one there isn't, as far as it is told. */
export async function answerPushed(
  pushed: PushedJobs,
  who: Asker,
  { ref, what, from = 0, commit }: PushedAsk,
  canceled: (job: PushedJob) => void,
): Promise<Response> {
  const says = (status: number, body: object) => Response.json(body, { status });
  if (ref === undefined) {
    if (commit === undefined) return says(200, pushed.list(who));
    if (typeof commit !== "string") return says(400, { error: "`commit` is a commit's full id" });
    return says(200, pushed.commit(who, commit));
  }
  const none = () => says(404, { error: "no such job" });
  if (what === "log") {
    if (!Number.isSafeInteger(from) || (from as number) < 0) return says(400, { error: "`from` is a byte, from 0" });
    return pushed.log(who, ref, from as number) ?? none();
  }
  if (what === "cancel") {
    try {
      const job = await pushed.cancel(who, ref);
      if (job === undefined) return none();
      canceled(job);
      return says(200, { job });
    } catch (error) {
      // It ended already.
      if (error instanceof MoveRefused) return says(409, { error: error.message });
      throw error;
    }
  }
  const job = pushed.find(who, ref);
  if (job === "several") return says(409, { error: "several jobs' ids start so" });
  return job === "none" ? none() : says(200, { job });
}

/** What a target said, without the router's folders: a file system's error names them. A URL stays. */
export const withoutPaths = (why: string): string =>
  why.replace(/(['"`])\/(?!\/).*?\1/g, "$1…$1").replace(/(?<![\w:/.~-])~?\/(?!\/)[^\s'"`,;:)]+/g, "…");

function told(job: Job, usualMs?: number): Omit<PushedJob, "replacedBy"> {
  return {
    id: job.id,
    project: job.project,
    name: job.name,
    commit: job.commit ?? null,
    branch: job.branch ?? null,
    repo: job.repo ?? null,
    pr: job.pr ?? null,
    weight: job.weight,
    report: job.report === true,
    targets: [...job.targets],
    state: job.state,
    target: job.target,
    machine: machineOf(job),
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    endedAt: job.endedAt,
    exitCode: job.exitCode,
    why: job.why === undefined ? null : withoutPaths(job.why),
    log: job.log === null ? false : /^https?:\/\//.test(job.log) ? job.log : true,
    usualMs: usualMs ?? null,
  };
}

const isText = (value: unknown): value is string => typeof value === "string" && value.length <= 4096;
/**
 * An id is part of a path, and what `cancel` is given: as long as a queue makes them (`j`, the time, 8 more), or it might
 * be the start of the id of a job here. A commit is shown as it is.
 */
const isId = (value: unknown): boolean => isText(value) && /^[A-Za-z0-9-]{17,64}$/.test(value);
const isCommit = (value: unknown): boolean => isText(value) && /^[0-9a-f]{40,64}$/.test(value);
/** A time, or how long something took: one a clock can say, as others can't be shown. */
const isTime = (value: unknown): value is number => typeof value === "number" && Math.abs(value) <= 8.64e15;
const isWhole = (value: unknown): boolean => Number.isSafeInteger(value);
const orNull = (value: unknown, is: (value: unknown) => boolean): boolean => value === null || is(value);

/** A job as a router told it, with these fields alone, or nothing when that isn't one. */
export function readPushed(value: unknown): PushedJob | undefined {
  const job = Object(value) as PushedJob;
  const right =
    isId(job.id) &&
    orNull(job.replacedBy, isId) &&
    orNull(job.commit, isCommit) &&
    [job.project, job.name].every(isText) &&
    [job.branch, job.repo, job.target, job.machine, job.why].every((it) => orNull(it, isText)) &&
    orNull(job.pr, (pr) => isWhole(Object(pr).number) && orNull(Object(pr).url, isText)) &&
    isWhole(job.weight) &&
    orNull(job.exitCode, isWhole) &&
    isTime(job.createdAt) &&
    [job.startedAt, job.endedAt, job.usualMs].every((it) => orNull(it, isTime)) &&
    Array.isArray(job.targets) &&
    job.targets.every(isText) &&
    (STATES as readonly unknown[]).includes(job.state) &&
    typeof job.report === "boolean" &&
    (typeof job.log === "boolean" || isText(job.log));
  if (!right) return undefined;
  const { id, project, name, commit, branch, repo, weight, report, targets, state, target, machine, log, usualMs } =
    job;
  const { createdAt, startedAt, endedAt, exitCode, why, replacedBy } = job;
  return {
    ...{ id, project, name, commit, branch, repo, weight, report, targets, state, target, machine, log, usualMs },
    ...{ createdAt, startedAt, endedAt, exitCode, why, replacedBy },
    pr: job.pr === null ? null : { number: job.pr.number, url: job.pr.url },
  };
}

/** What a router says was pushed from here, or nothing when it isn't said as this Towerline knows it. */
export function readPushedList(value: unknown): PushedList | undefined {
  const { waiting, jobs, toCome } = Object(value) as PushedList;
  if (![waiting, jobs, toCome].every(Array.isArray)) return undefined;
  const read = jobs.map(readPushed).filter((job) => job !== undefined);
  const right =
    read.length === jobs.length &&
    waiting.every(
      (one) =>
        [one?.project, one?.what].every(isText) && isCommit(one.commit) && orNull(one.branch, isText) && isTime(one.at),
    ) &&
    toCome.every(
      (one) =>
        [one?.project, one?.name].every(isText) &&
        orNull(one.commit, isCommit) &&
        Array.isArray(one.after) &&
        one.after.every(isText),
    );
  if (!right) return undefined;
  return {
    waiting: waiting.map(({ project, what, commit, branch, at }) => ({ project, what, commit, branch, at })),
    jobs: read,
    toCome: toCome.map(({ project, name, commit, after }) => ({ project, name, commit, after })),
  };
}

/** What a router says of a commit pushed from here, or nothing when it isn't said as this Towerline knows it. */
export function readPushedCommit(value: unknown): PushedCommit | undefined {
  const { now, jobs, runs, fetching } = Object(value) as PushedCommit;
  if (!isTime(now) || !Array.isArray(jobs) || !Array.isArray(runs) || typeof fetching !== "boolean") return undefined;
  const read = jobs.map(readPushed).filter((job) => job !== undefined);
  const areTexts = (list: unknown) => Array.isArray(list) && list.every(isText);
  const right =
    read.length === jobs.length &&
    runs.every(
      (run) =>
        [run?.id, run?.project].every(isText) &&
        [run.planned, run.left, run.allowed].every(areTexts) &&
        isTime(run.beganAt) &&
        typeof run.going === "boolean",
    );
  if (!right) return undefined;
  return {
    now,
    jobs: read,
    runs: runs.map(({ id, project, planned, left, allowed, beganAt, going }) => ({
      ...{ id, project, planned, left, allowed, beganAt, going },
    })),
    fetching,
  };
}

/** A job pushed to the router, as the text and JSON of one here have it: with no command, which its router keeps. */
export function asJob({ machine, log, why, ...job }: PushedJob): Job {
  const { commit, branch, repo, pr, replacedBy, usualMs: _, ...rest } = job;
  return {
    ...rest,
    command: [],
    ...(commit === null ? {} : { commit }),
    ...(branch === null ? {} : { branch }),
    ...(repo === null ? {} : { repo }),
    ...(pr === null ? {} : { pr }),
    ...(replacedBy === null ? {} : { replacedBy }),
    ...(why === null ? {} : { why }),
    // Of a standby's, `local` is its router: another than the one that is asked.
    ...(machine === null ? {} : { remote: { id: machine } }),
    log: typeof log === "string" ? log : null,
  };
}
