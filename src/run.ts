import { spawn } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { constants as os } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { Ahead, Event } from "./api.ts";
import { gitWith, lease, rememberSource, remoteAddress, type Source, sourceOf, withoutGitEnv } from "./checkout.ts";
import type { Io } from "./cli.ts";
import { AgentClient, ensureAgent, events, Unanswering } from "./client.ts";
import { hostOf, type PullRequest, parsePullRequest, repoUrl } from "./codehost.ts";
import { CUT_MS } from "./coming.ts";
import { readConfig } from "./config.ts";
import type { Value } from "./expressions.ts";
import { keepIts } from "./files.ts";
import {
  agentTargets,
  githubContext,
  jobPlan,
  jobsOf,
  localAs,
  misplacement,
  platformOf,
  queuesMore,
  reusedOf,
  runJobs,
  stillRun,
} from "./jobs.ts";
import { withoutKeys } from "./keys.ts";
import { labelsNamed, lacking } from "./labels.ts";
import { PUSH_WAIT_MS } from "./link.ts";
import { LogFile, logOf, ownKept } from "./logs.ts";
import {
  type Again,
  badLock,
  FINAL,
  type Job,
  type JobRequest,
  lockList,
  locksAt,
  MAX_LOCKS,
  type Steps,
  type Usage,
} from "./model.ts";
import type { Pushed } from "./network.ts";
import { onMachine } from "./onmachine.ts";
import { folder, openLog, ownFolder, paths } from "./paths.ts";
import { Pipe } from "./pipe.ts";
import { printable } from "./printable.ts";
import type { Push } from "./pushes.ts";
import { isStepsResult } from "./remote.ts";
import { fullText, HERE_VAR, isImage, LOCAL, machineOf, queueTargets, SET_NAME, TARGET_VAR } from "./routing.ts";
import { starter } from "./service.ts";
import type { Output, StopSignal, System } from "./system.ts";
import { Before } from "./unfinished.ts";
import { Sampler } from "./usage.ts";

export { printable };

/**
 * `towerline run`'s own exit codes, apart from the command's: as `env` and `timeout` have them, so a hook can tell a
 * test that failed from a Towerline that did.
 */
export const RUN_EXIT = {
  /** Towerline couldn't run it (no agent, a full disk). */
  failed: 125,
  /** The command is there but couldn't be started. */
  cannotRun: 126,
  /** The command isn't there. */
  notFound: 127,
} as const;

/** Less free space than this where the command runs, and it isn't started: a full disk would fail it anyway. */
export const MIN_FREE_BYTES = 1024 ** 3;

const USAGE =
  "towerline run [--detach] [--report] [--replace[=running]] [--lock NAME]... [--name N] [--weight W] [--project P] [--log] [--commit SHA] [--branch B] [--repo URL] [--pr N|URL] [--on TARGET] [--container IMAGE] (-- <command> | --job <workflow>/<job> | --set NAME)";

/**
 * Set for the background run of `towerline run --detach`: the file it says there that its job was queued (or why it
 * wasn't), for the run that started it. Not passed on to the command.
 */
export const DETACHED_ENV = "TOWERLINE_DETACHED";

/** How long `--detach` waits for its background run to say its job was queued: the agent may have to start first. */
const DETACH_WAIT_MS = 30_000;

/** The flags that take a value, and the option each sets. */
const VALUED = {
  "--name": "name",
  "--weight": "weight",
  "--project": "project",
  "--commit": "commit",
  "--branch": "branch",
  "--repo": "repo",
  "--pr": "pr",
  "--lock": "lock",
  "--job": "job",
  "--on": "on",
  "--set": "set",
  "--container": "container",
  "--entry": "entry",
  "--pushed-by": "pushedBy",
  "--finish": "finish",
} as const;

/** How a job of the project's says it was stopped (`Options.stopped`), and hears that its run was. */
export interface Stopped {
  /** It was canceled, or left the queue. */
  yes: boolean;
  /** It was canceled for a newer run of the same job (`--replace`). */
  replaced?: boolean;
  /** The stop signal the run heard. */
  readonly signal?: StopSignal | undefined;
}

export interface Options {
  name?: string;
  weight?: number;
  project?: string;
  /** What it was run for, when the run says it rather than git: the commit, branch, repository and pull request. */
  commit?: string;
  branch?: string;
  repo?: string;
  pr?: PullRequest;
  /** Keep the command's output as the job's log. */
  log?: boolean;
  /** Queue it and return: it runs in the background, in a checkout of its commit (`detach`). */
  detach?: boolean;
  /** Post its status on its commit at the code host, as it changes. */
  report?: boolean;
  /** Cancel the older jobs of its project, name and branch: those waiting, or those running too. */
  replace?: "queued" | "running";
  /** What it needs alone: it starts only when no running job holds any of these (`--lock`, more than once). */
  locks?: string[];
  /** What it needs alone on one target only, by target: a job of the project's, as its settings say. */
  locksOn?: Record<string, string[]>;
  /** What the user's machine that runs it must have, as its settings say (`labels:`). */
  labels?: string[];
  /** `local` isn't this machine, as on a standby: what runs it there is told its `steps` too. */
  localAway?: boolean;
  /** A job of the project's workflows to run, `<workflow>/<job>` (then no command): `towerline run --job`. */
  job?: string;
  /** The jobs to run with it, each once, when `--job` is given more than once. */
  others?: string[];
  /** The matrix entries to run of the jobs named, by the name each has in the queue; a job with none named runs all. */
  entries?: string[];
  /** The machine that pushed what it runs, as the agent starts it for one (`Pushes`): not for its user to say. */
  pushedBy?: string;
  /** Its commit is on its remote, as the agent saw there (`Watcher`): not for its user to say. */
  onRemote?: boolean;
  /** The jobs it needs that passed for the commit aren't run again: what they gave is used (`--reuse`). */
  reuse?: boolean;
  /**
   * The run it goes on with, by its id, as its process is gone (`towerline rerun --finish`): of its jobs, those that ended
   * have ended, however they did. Not for its user to say.
   */
  finish?: string;
  /** What the background run was given, for the agent to finish it once its process is gone (`RunHow.args`). */
  args?: string[];
  /** The run it is one of the jobs of, by its id. */
  run?: string;
  /** A set of the project's jobs to run, by its name in towerline.yml (`sets:`): `towerline run --set`. */
  set?: string;
  /** The target it runs on this once, over what the project's settings say (`--on`). */
  on?: string;
  /** The one machine that it runs on, when `--on` said that one's name (`onMachine`). */
  onMachine?: string;
  /** The image of the container it runs in this once, over what the project's settings say (`--container`). */
  container?: string;
  /** Its command makes a container and waits for it: how heavy it is isn't its command's to say. */
  contained?: true;
  /** Where it may run, in the order it prefers them: a job of the project's, as its settings say. */
  targets?: string[];
  /** The most of its project's jobs that run at once on its targets, as its settings say (`targets:`). */
  maxJobs?: Record<string, number>;
  /**
   * A job of the project's: told when it is canceled or leaves the queue, however its command then exits. Once its run
   * heard a stop signal (`signal`), it isn't queued.
   */
  stopped?: Stopped;
  /** The ids of its run's own jobs, each added once queued: it doesn't say it waits behind those. */
  siblings?: Set<string>;
  /** Told once its job is in the queue: the run's next job may be queued then, after it. */
  onQueued?: (job: Job) => void;
  /** Told whether its job waits for machines of the user's alone, none of which is there. */
  onAway?: (away: boolean) => void;
  /**
   * A workflow job's: its recipe, for a target that runs it itself (`JobRequest.steps`); the file its result goes to
   * when one did (what its step runner writes here); and the one its step runner here packs the files it keeps in.
   */
  steps?: { request: Steps; result: string; files?: string };
  /** What `towerline rerun` needs to run it again: a job of the project's (a background command's is found here). */
  again?: Again;
  /**
   * A pull request's run on GitHub's machine (`towerline pull-request run`): the event its jobs see (`github.event_name`
   * and `github.event`), and the matrix entries of each job this machine runs (by `entryKey`; a job not named runs
   * all those for this system).
   */
  pull?: { event: Record<string, Value>; entries: Record<string, string[]> };
  command: string[];
}

/** `towerline run`'s arguments: everything after `--` is the command, word for word. Or why they aren't right. */
export function parseRun(args: readonly string[]): Options | string {
  const split = args.indexOf("--");
  if (split < 0 && !args.includes("--job") && !args.includes("--set")) return `put the command after \`--\`: ${USAGE}`;
  const command = split < 0 ? [] : args.slice(split + 1);
  const options: Options = { command };
  const flags = split < 0 ? args : args.slice(0, split);
  for (let i = 0; i < flags.length; i += 2) {
    const [flag, value] = [flags[i] as string, flags[i + 1]];
    if (flag === "--replace" || flag.startsWith("--replace=")) {
      const which = flag === "--replace" ? "queued" : flag.slice("--replace=".length);
      if (which !== "queued" && which !== "running") return "`--replace` is `--replace` or `--replace=running`";
      options.replace = which;
      i -= 1;
      continue;
    }
    if (flag === "--on-remote") {
      options.onRemote = true;
      i -= 1;
      continue;
    }
    if (flag === "--log" || flag === "--detach" || flag === "--report" || flag === "--reuse") {
      options[flag.slice(2) as "log" | "detach" | "report" | "reuse"] = true;
      i -= 1;
      continue;
    }
    if (!Object.hasOwn(VALUED, flag)) return `unknown option \`${flag}\``;
    if (value === undefined) return `\`${flag}\` needs a value`;
    const option = VALUED[flag as keyof typeof VALUED];
    if (option === "weight") {
      const weight = Number(value);
      // Digits: an empty value is no 0.
      if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(weight)) return "`--weight` is a whole number, 0 or more";
      options.weight = weight;
    } else if (option === "pr") {
      const pr = parsePullRequest(value);
      if (typeof pr === "string") return pr;
      options.pr = pr;
    } else if (option === "commit") {
      if (!/^[0-9a-f]{7,64}$/i.test(value)) return "`--commit` is a commit's hash";
      options.commit = value.toLowerCase();
    } else if (option === "branch") {
      const branch = value.replace(/^refs\/heads\//, "");
      if (branch.trim() === "") return "`--branch` is a branch's name";
      options.branch = branch;
    } else if (option === "repo") {
      if (value.trim() === "") return "`--repo` is a repository's URL";
      options.repo = repoUrl(value);
    } else if (option === "lock") {
      const why = badLock(value);
      if (why !== undefined) return `\`--lock\`: ${why}`;
      options.locks = lockList([...(options.locks ?? []), value]);
      if (options.locks.length > MAX_LOCKS) return `a run names at most ${MAX_LOCKS} locks`;
    } else if (option === "job") {
      if (!/^[^/\s]+\/[^/\s]+$/.test(value)) return "`--job` is `<workflow>/<job>` (`towerline jobs` lists them)";
      if (options.job === undefined) options.job = value;
      else if (![options.job, ...(options.others ?? [])].includes(value))
        options.others = [...(options.others ?? []), value];
    } else if (option === "set") {
      if (!SET_NAME.test(value))
        return "`--set` is a set's name in .towerline/towerline.yml (`towerline jobs` lists them)";
      options.set = value;
    } else if (option === "entry") {
      options.entries = [...(options.entries ?? []), value];
    } else if (option === "container") {
      if (!isImage(value)) return "`--container` is an image (`node:24-bookworm`)";
      options.container = value;
    } else options[option] = value;
  }
  if (options.container !== undefined && options.job === undefined && options.set === undefined)
    return "`--container` is for a job of the project's (`--job`, `--set`), not a command";
  for (const entry of options.entries ?? []) {
    const its = [options.job, ...(options.others ?? [])].some(
      (job) => job !== undefined && entry.startsWith(`${job} (`),
    );
    if (!its) return "`--entry` is one of a `--job`'s matrix, by its name in `towerline ls`: `ci/test (1)`";
  }
  if (options.reuse && options.job === undefined && options.set === undefined)
    return "`--reuse` is for a job of the project's (`--job`, `--set`), not a command";
  if (options.set !== undefined) {
    if (options.job !== undefined) return "`--set` runs the jobs of a set: give it no `--job`";
    if (split >= 0) return "`--set` runs the jobs of a set: give it no command";
    if (options.name !== undefined) return "`--set` runs jobs that name themselves: give it no `--name`";
    return options;
  }
  if (options.job !== undefined) {
    if (split >= 0) return "`--job` runs a workflow's job: give it no command";
    if (options.name !== undefined) return "`--job` names its jobs: `<workflow>/<job>`, and each matrix entry's values";
    return options;
  }
  if (command.length === 0) return `no command after \`--\`: ${USAGE}`;
  return options;
}

/** The project a command run in `cwd` belongs to: its git repository's folder name, or else the folder's own. */
export function projectOf(cwd: string): string {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return basename(dir);
    if (dirname(dir) === dir) return basename(cwd) || cwd;
  }
}

/**
 * Why `program` can't be run, with the exit code that says so, or nothing when it can: a path must be a file that can
 * be run, a name must be one on `PATH` (which finds only those). Checked before the wait, not after it.
 */
function unrunnable(program: string, env: System["env"], cwd: string): [string, number] | undefined {
  if (!program.includes("/")) {
    // Looked up as the command will be: on its PATH, or with none, on the one a program gets by default.
    return Bun.which(program, env.PATH === undefined ? { cwd } : { PATH: env.PATH, cwd }) === null
      ? [`command not found: ${program}`, RUN_EXIT.notFound]
      : undefined;
  }
  const path = resolve(cwd, program);
  if (!existsSync(path)) return [`command not found: ${program}`, RUN_EXIT.notFound];
  try {
    accessSync(path, constants.X_OK);
    if (statSync(path).isFile()) return undefined;
  } catch {
    // Not executable: said below.
  }
  return [`can't run \`${program}\`: it isn't an executable file`, RUN_EXIT.cannotRun];
}

/**
 * `towerline run -- <command>`: waits for a slot, runs the command here (this terminal, environment and folder), and
 * exits with its code (docs/plan/running.md › Local jobs run where they were asked for). It says nothing unless it has
 * to wait.
 */
export async function run(args: readonly string[], given: Io, sys: System): Promise<number> {
  const parsed = parseRun(args);
  const dir = folder(sys.env, sys.platform, sys.home);
  const to = typeof parsed === "string" || parsed.on === undefined ? undefined : await onMachine(parsed.on, sys, dir);
  if (to !== undefined && !("why" in to)) Object.assign(parsed, to);
  const options = to !== undefined && "why" in to ? to.why : parsed;
  const wrong = to !== undefined && "why" in to ? to.code : 2;
  // The background run of `--detach`: it says what happens in its own log, and where it was asked to when queued.
  const ready = sys.env[DETACHED_ENV] || undefined;
  if (ready === undefined) {
    if (typeof options === "string") {
      given.err(`towerline run: ${options}\n`);
      return wrong;
    }
    if (options.detach) return detach(args, options, given, sys, dir);
    if (options.reuse) {
      // The working tree isn't the commit whose jobs passed.
      given.err("towerline run: `--reuse` is for a run of a commit: give it `--detach` too\n");
      return 2;
    }
    return projectJob(options)
      ? runJobs(options, given, await inSlot(sys, dir), dir)
      : runHere(options, given, sys, dir);
  }
  // Where it is from, while that is there: its jobs may run once it is gone.
  const named = typeof options === "string" ? undefined : options.project;
  const from = await sourceOf(sys.cwd, gitWith(sys.env), named);
  const background = new Background(ready, dir, from);
  try {
    if (typeof options === "string") {
      background.io.err(`towerline run: ${options}\n`);
      background.ended(wrong);
      return wrong;
    }
    try {
      // A program doesn't always start from a folder that is gone: an agent this run may have to start, say.
      sys.enter(dir);
    } catch {
      // Towerline's folder couldn't be made: said once something needs it.
    }
    // What the folder says of it too: its project's name, and that it has no branch checked out.
    const its = {
      ...options,
      project: options.project ?? projectOf(sys.cwd),
      branch: options.branch ?? "HEAD",
      args: againArgs(args),
    };
    const result = projectJob(options)
      ? await runJobs(its, background.io, sys, dir, background)
      : await runHere(its, background.io, { ...sys, cwd: from?.at ?? sys.cwd }, dir, background);
    background.ended(result);
    // No one watches its terminal: a job that didn't pass is said on the desktop.
    await background.notify(result, sys, dir, askedFor(options));
    return result;
  } finally {
    background.close();
  }
}

/**
 * What a run is started with again, to finish it: as it was, without what it was to replace (its commit may be older than
 * what waits now) or go on with, nor the credentials that its repository's URL may carry.
 */
export function againArgs(args: readonly string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "--replace" || arg.startsWith("--replace=")) continue;
    if (arg === "--finish") i++;
    else if (arg === "--repo") kept.push(arg, repoUrl(args[++i] ?? ""));
    else kept.push(arg);
  }
  return kept;
}

/** What a run of the project's jobs was asked for, in words: its set, or its jobs. */
const askedFor = ({ set, job, others = [] }: Options): string | undefined =>
  set ?? (job === undefined ? undefined : [job, ...others].join(", "));

/** Whether a run is of the project's jobs (`--job`, `--set`), not of a command. */
function projectJob(options: Options): boolean {
  return options.job !== undefined || options.set !== undefined;
}

/**
 * The background run of `towerline run --detach`. It says what happens in its own log (`detached.log`), and tells the
 * run that started it, once, how its job is: queued, or why not (the last thing it said).
 */
export class Background {
  readonly #ready: string;
  readonly #fd: number | undefined;
  #told = false;
  #lastSaid = "it ended";
  /** Where it is from (`sourceOf`); nothing when that is no repository. */
  readonly from: Source | undefined;
  readonly #checkouts: string;
  #remembered = false;
  /** Its job, once queued: a command's run. */
  readonly #own: BackgroundJob;
  /** A run of the project's jobs: the one that failed (its job, when it was queued), and with what code. */
  #failed: { job: Job | undefined; code: number } | undefined;
  readonly io: Io;

  constructor(ready: string, dir: string, from?: Source) {
    this.#ready = ready;
    this.from = from;
    this.#own = this.job();
    const p = paths(dir);
    this.#checkouts = p.checkouts;
    try {
      ownFolder(p);
      this.#fd = openLog(p, p.detachedLog);
    } catch {
      // Nowhere to say it: said nowhere, as a program without outputs would.
    }
    this.io = {
      out: () => {},
      err: (text) => {
        this.#lastSaid = text.trim().replace(/^towerline run: /, "");
        if (this.#fd !== undefined) writeSync(this.#fd, `${new Date().toISOString()} [${process.pid}] ${text}`);
      },
    };
  }

  /** Says where it is from, once a job of its is queued: one that runs elsewhere makes no checkout that would. */
  #remember(): void {
    if (this.from === undefined || this.#remembered) return;
    this.#remembered = true;
    rememberSource(this.#checkouts, this.from);
  }

  /** A command's job is queued. */
  queued(job: Job): void {
    this.#own.queued(job);
  }

  /**
   * One of the project's jobs it queues, several of them at once: each one's queueing is its own. It runs from the top of
   * the repository, whichever folder of it the run was started in.
   */
  job(): BackgroundJob {
    let last: Job | undefined;
    return {
      from: this.from === undefined ? undefined : { ...this.from, prefix: "" },
      get queuedAs() {
        return last;
      },
      queued: (job) => {
        // Queued again, after the agent it was queued with went away: the run that started it heard of the first only.
        if (last !== undefined) {
          this.io.err(`towerline run: queued again as ${job.id}, after the agent restarted (it was ${last.id})\n`);
        } else this.io.err(`towerline run: queued ${title(job)} as ${job.id}\n`);
        last = job;
        this.#remember();
        // The first of them only: the run that started it left then.
        this.#tell({ id: job.id, title: title(job) });
      },
    };
  }

  /** The job of the project's that the notice names, and the code it ended with. */
  failed(job: BackgroundJob | undefined, code: number): void {
    this.#failed = { job: job?.queuedAs, code };
  }

  /** Says on the desktop that its job, which was queued, didn't pass: it ended with `exit`. */
  async notify(exit: number, sys: System, dir: string, what?: string): Promise<void> {
    if (exit === 0) return;
    const job = what === undefined ? this.#own.queuedAs : this.#failed?.job;
    const code = this.#failed?.code ?? exit;
    if (job === undefined) {
      // A run of the project's jobs that failed before one did (one it couldn't read, or the queue refused): said by
      // its name. One canceled or replaced (a job stopped by SIGTERM, or left the queue on SIGINT) is no failure.
      if (what !== undefined && code !== 128 + signo("SIGTERM") && code !== 128 + signo("SIGINT")) {
        await sys.notify("Towerline", `${what} failed (exit ${code}): ${paths(dir).detachedLog} says why`);
      }
      return;
    }
    // Canceled (by its user, or replaced by a newer run) is no failure: how it ended is the agent's to say. A command
    // that a SIGTERM no one sent through Towerline stopped failed, and is said.
    // Nor is one of a run that was cut short, whose job a cloud has still: the agent goes on with it.
    const state = await endOf(dir, job.id);
    if (state === "canceled" || (state !== undefined && !FINAL.has(state))) return;
    const again = job.again === undefined ? "" : `; towerline rerun ${job.id} runs it again`;
    await sys.notify("Towerline", `${title(job)} failed (exit ${code}): towerline logs ${job.id}${again}`);
  }

  /** It ended, with `code`: when its job was never queued, why, to the run that started it. */
  ended(code: number): void {
    this.#tell({ error: this.#lastSaid, code });
  }

  #tell(said: { id: string; title: string } | { error: string; code: number }): void {
    if (this.#told) return;
    this.#told = true;
    try {
      const next = `${this.#ready}.${process.pid}`;
      writeFileSync(next, JSON.stringify(said), { mode: 0o600 });
      renameSync(next, this.#ready);
    } catch {
      // The run that started it gave up waiting, or its folder went: nothing to tell.
    }
  }

  close(): void {
    if (this.#fd !== undefined) closeSync(this.#fd);
  }
}

/** A job a background run queues: told once it is (and again, when the agent it was queued with went away). */
export interface BackgroundJob {
  queued(job: Job): void;
  /** The job it was queued as, last. */
  readonly queuedAs: Job | undefined;
  /** Where its run is from. */
  readonly from: Source | undefined;
}

/**
 * `towerline run --detach -- <command>`: queues the job for this repository's commit (`HEAD`, or `--commit`) and
 * returns at once, with its id. A background run holds its place in the queue, then runs the command in a checkout of
 * that commit (`lease`), never in the working tree, with this environment but git's own variables, and keeps its log.
 * A git hook's push goes on while its jobs wait and run.
 */
async function detach(args: readonly string[], options: Options, io: Io, sys: System, dir: string): Promise<number> {
  // Whether `--job` queues more jobs than the first: then they are queued by the background run as it goes.
  let more = false;
  const made = await madeFor(options, sys);
  if (made.commit === undefined) {
    io.err("towerline run: `--detach` runs a commit: run it in a git repository, or say `--commit`\n");
    return 2;
  }
  // A workflow's job is named after itself: its status is too.
  const unreported = options.report ? unreportable(made, options.name ?? askedFor(options)) : undefined;
  if (unreported !== undefined) {
    io.err(`towerline run: ${unreported}\n`);
    return 2;
  }
  if ((await gitWith(sys.env)(["cat-file", "-e", `${made.commit}^{commit}`], sys.cwd)).code !== 0) {
    io.err(`towerline run: no commit ${made.commit} in this repository\n`);
    return 2;
  }
  if (!projectJob(options)) {
    // A program on PATH is looked for here; one by its path is the commit's, looked for in its checkout when it runs.
    const program = options.command[0] as string;
    const why = program.includes("/") ? undefined : unrunnable(program, sys.env, sys.cwd);
    if (why !== undefined) {
      io.err(`towerline run: ${why[0]}\n`);
      return why[1];
    }
  } else {
    // The commit's workflows say what the jobs are: each checked before anything is queued.
    const keys = await jobsOf(options, sys, made.commit);
    if (!Array.isArray(keys)) {
      io.err(`towerline run: ${keys.why}\n`);
      return keys.code;
    }
    const plans = [];
    for (const key of keys) {
      const found = await jobPlan({ ...options, job: key }, sys, made.commit);
      if ("why" in found) {
        io.err(`towerline run: ${found.why}\n`);
        return found.code;
      }
      plans.push(found);
    }
    // They are right: a runner that may have its router run them does. Where each goes is then the router's to say.
    const pushed = await handOver(options, made, dir, sys);
    if ("router" in pushed) {
      io.err(
        `towerline run: pushed to the router ${pushed.router}, which runs ${askedFor(options)} at ${made.commit.slice(0, 12)} once that commit is on its remote (\`towerline ls\` shows how it goes)\n`,
      );
      return 0;
    }
    if (pushed.why !== undefined) io.err(`towerline run: queued here, not on the router: ${pushed.why}\n`);
    const noted = new Set<string>();
    const given = await reusedOf(options, dir, sys, made.commit);
    const before = options.finish === undefined ? undefined : await Before.of(dir, options.finish);
    for (const found of plans) {
      // What ended in the run it goes on with goes nowhere again.
      if (found.command !== undefined && before?.isOver(found.command)) continue;
      const left = stillRun(keys, found.jobs, given).filter(({ key }) => before?.isOver(key) !== true);
      // Said once, whatever number of its jobs it is true of.
      const misplaced = await misplacement({ ...found, jobs: left }, options, dir, sys, true, (text) => {
        if (!noted.has(text)) io.err(`towerline run: ${text}\n`);
        noted.add(text);
      });
      if (misplaced !== undefined) {
        io.err(`towerline run: ${misplaced}\n`);
        return 2;
      }
      const first = left[0];
      // The commit, branch and repository already found: asked of git once. A one-command job is one entry.
      more ||=
        keys.length > 1 ||
        left.length > 1 ||
        (first !== undefined &&
          options.entries === undefined &&
          queuesMore(
            left,
            platformOf(first.key, found.settings, options, localAs(sys, await agentTargets(options, dir, sys))),
            await githubContext(first.workflow, { ...options, ...made }, sys),
          ));
    }
  }
  const p = paths(dir);
  try {
    ownFolder(p);
  } catch (error) {
    io.err(`towerline run: ${(error as Error).message}\n`);
    return RUN_EXIT.failed;
  }
  // What it runs for, as found here: the background run starts a moment later, and the user may have moved on.
  const split = args.indexOf("--");
  const flags = (split < 0 ? args : args.slice(0, split)).filter((a) => a !== "--detach");
  const said = [
    ...(options.commit === undefined ? ["--commit", made.commit] : []),
    ...(options.branch === undefined && made.branch !== undefined ? ["--branch", made.branch] : []),
    ...(options.repo === undefined && made.repo !== undefined ? ["--repo", made.repo] : []),
  ];
  const ready = join(p.dir, `detach-${crypto.randomUUID()}.json`);
  const [self, ...selfArgs] = sys.self as [string, ...string[]];
  const { TOWERLINE_JOB: _, ...env } = sys.env;
  let ended: string | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  try {
    child = spawn(self, [...selfArgs, "run", ...flags, ...said, ...(split < 0 ? [] : args.slice(split))], {
      detached: true,
      stdio: "ignore",
      cwd: sys.cwd,
      env: { ...env, [DETACHED_ENV]: ready },
    });
    child.once("exit", (code, signal) => {
      child = undefined;
      ended = `it ended (${signal ?? `exit ${code}`}) before its job was queued`;
    });
    child.once("error", (error) => {
      ended = `it couldn't start: ${error.message}`;
    });
    child.unref();
  } catch (error) {
    io.err(`towerline run: couldn't start the background run: ${(error as Error).message}\n`);
    return RUN_EXIT.failed;
  }
  for (const until = Date.now() + DETACH_WAIT_MS; !existsSync(ready); ) {
    if (ended !== undefined || Date.now() > until) {
      // It may queue the job still: it is stopped (it leaves the queue), and what it would have said goes too.
      child?.kill("SIGTERM");
      rmSync(ready, { force: true });
      io.err(
        `towerline run: the background run didn't queue its job: ${ended ?? `no word from it in ${DETACH_WAIT_MS / 1000} s`} (${p.detachedLog} says more)\n`,
      );
      return RUN_EXIT.failed;
    }
    await Bun.sleep(20);
  }
  let answer: { id?: string; title?: string; error?: string; code?: number };
  try {
    answer = JSON.parse(readFileSync(ready, "utf8"));
  } finally {
    rmSync(ready, { force: true });
  }
  if (answer.id === undefined) {
    io.err(`towerline run: ${answer.error}\n`);
    return answer.code ?? RUN_EXIT.failed;
  }
  io.out(`${answer.id}\n`);
  io.err(
    `towerline run: queued ${answer.title} at ${made.commit.slice(0, 12)}: it runs in the background (\`towerline status ${answer.id}\`, \`towerline logs ${answer.id}\`)${more ? `; the rest of ${askedFor(options)} is queued with it, each job once those it needs ended` : ""}\n`,
  );
  return 0;
}

/**
 * Has this machine's router run the project's jobs a background run asks for, when it has one and may
 * (docs/plan/machines.md › A push from a runner): as they are, with nothing more than a push's hook says. Nothing on a
 * machine with no router.
 */
async function handOver(
  options: Options,
  made: Pick<JobRequest, "commit" | "branch" | "repo">,
  dir: string,
  sys: System,
): Promise<Pushed> {
  const { set, job, project, report, replace, detach: _, command: __, ...more } = options;
  // More than one job, one entry of a matrix, or what passed already: this machine's own to run, as its queue knows them.
  const own = Object.keys(more).some((name) => !["commit", "branch", "repo", "onRemote"].includes(name));
  if (own || made.repo === undefined) return {};
  try {
    if (readConfig(paths(dir)).router === undefined) return {};
    await ensureAgent(dir, { self: sys.self, start: starter(sys) });
    const push: Push = {
      project: project ?? projectOf(sys.cwd),
      ...(set === undefined ? {} : { set }),
      ...(job === undefined ? {} : { job }),
      commit: made.commit as string,
      ...(made.branch === undefined ? {} : { branch: made.branch }),
      repo: made.repo,
      report: report === true,
      ...(replace === undefined ? {} : { replace }),
    };
    const signal = AbortSignal.timeout(PUSH_WAIT_MS + 5_000);
    const res = await new AgentClient(paths(dir).socket).request("POST", "/v1/push", push, signal);
    // An agent from before this has no such path.
    return res.ok ? ((await res.json()) as Pushed) : {};
  } catch (error) {
    return { why: (error as Error).message };
  }
}

/** What a run says of where it goes this once, for when its job is run again: the machine's name, when it said one. */
export function onAgain({ on, onMachine }: Pick<Options, "on" | "onMachine">): { on?: string } {
  const said = onMachine ?? on;
  return said === undefined ? {} : { on: said };
}

/** The queue's targets of a run: a job's, as they were worked out; else `--on`'s; else this machine. */
function targetsAsked(options: Options): string[] {
  return options.targets ?? queueTargets([options.on ?? LOCAL]);
}

/** Waits for a slot and runs the command: here, or (the background run of `--detach`, `ready`) in a checkout. */
export async function runHere(
  options: Options,
  io: Io,
  sys: System,
  dir: string,
  background?: Pick<BackgroundJob, "queued" | "from">,
): Promise<number> {
  const { command } = options;
  const program = command[0] as string;
  // A background run's was looked for as it was started, in the folder it was started in. One by its path is its
  // commit's: looked for in the checkout, once it has its slot.
  const why = background !== undefined ? undefined : unrunnable(program, sys.env, sys.cwd);
  if (why !== undefined) {
    io.err(`towerline run: ${why[0]}\n`);
    return why[1];
  }
  // Checked again before the command runs here; a job that runs only elsewhere needs no room here.
  const onlyElsewhere = options.steps !== undefined && !targetsAsked(options).includes(LOCAL);
  // A background run's checkout is in Towerline's folder: its repository may be gone, which its job says.
  const full = onlyElsewhere ? undefined : diskFull(background === undefined ? sys : { ...sys, cwd: dir });
  if (full !== undefined) {
    io.err(`towerline run: ${full}\n`);
    return RUN_EXIT.failed;
  }
  // Run from a job that holds a slot still: waiting for another would wait on itself. When the agent can't say,
  // the slot is taken as held: queueing behind its own job could wait forever, running at once can't.
  // A background run is never in its starter's slot: it runs after it.
  const parent =
    sys.env.TOWERLINE_JOB && background === undefined ? await jobState(dir, sys.env.TOWERLINE_JOB) : "ended";
  if (parent !== "ended") {
    // In its job's slot, with its job's locks: one its job doesn't hold, and it doesn't run (docs/plan/queue.md ›
    // Locks).
    const on = parent === "unknown" ? LOCAL : (parent.target ?? LOCAL);
    const locks = locksAt(options, on);
    if (parent === "unknown" && locks.length > 0) {
      io.err("towerline run: couldn't ask the agent whether this job holds the locks it names: not running it\n");
      return RUN_EXIT.failed;
    }
    const missing = parent === "unknown" ? [] : locks.filter((lock) => !locksAt(parent, on).includes(lock));
    if (parent !== "unknown" && missing.length > 0) {
      io.err(
        `towerline run: it runs in its job's slot (${title(parent)}), which doesn't hold ${missing.map((l) => `\`${l}\``).join(", ")}: name ${missing.length === 1 ? "it" : "them"} in that job's \`--lock\`\n`,
      );
      return 2;
    }
    // On the machine that job runs on: only what that one has counts (docs/plan/labels.md › Where it goes).
    const has = (options.labels ?? []).length === 0 ? [] : await labelsHere(dir);
    if (has === undefined) {
      io.err("towerline run: couldn't ask the agent whether this machine has the labels it needs: not running it\n");
      return RUN_EXIT.failed;
    }
    const without = lacking(options.labels, has);
    if (without.length > 0) {
      const slot = parent === "unknown" ? "" : ` (${title(parent)})`;
      io.err(
        `towerline run: it runs in its job's slot${slot}, on this machine, which doesn't have ${labelsNamed(without)}\n`,
      );
      return RUN_EXIT.failed;
    }
    if (options.onMachine !== undefined) {
      io.err(`towerline run: it runs in its job's slot, on this machine, and not on ${options.onMachine}\n`);
      return RUN_EXIT.failed;
    }
    if (parent === "unknown") {
      io.err("towerline run: couldn't ask the agent whether this job's slot is held: running it in that slot\n");
    }
    const code = exitOf(await runChild(command, sys.env, sys, io));
    // Its job is the one it runs in, whose own steps keep what they name.
    if (options.steps?.files !== undefined && existsSync(options.steps.files)) {
      io.err(
        "towerline run: the files its steps named aren't kept: it ran in its job's slot, not as a job of its own\n",
      );
    }
    return code;
  }
  const locksOn = Object.fromEntries(
    Object.entries(options.locksOn ?? {}).filter(([target]) => targetsAsked(options).includes(target)),
  );
  // A background run runs a checkout of its commit: nothing in it changed.
  const [made, dirty] = await Promise.all([madeFor(options, sys), background === undefined && hasChanges(sys)]);
  const request: JobRequest = {
    project: options.project ?? projectOf(sys.cwd),
    name: options.name ?? command.join(" ").slice(0, 80),
    command,
    weight: options.weight ?? 1,
    targets: targetsAsked(options),
    ...made,
    ...(made.commit !== undefined && dirty ? { dirty: true } : {}),
    ...(options.log || background !== undefined ? { keepLog: true } : {}),
    ...(options.report ? { report: true } : {}),
    ...(background === undefined ? {} : { background: true }),
    ...(options.replace === undefined ? {} : { replace: options.replace }),
    ...(options.locks === undefined ? {} : { locks: options.locks }),
    ...(Object.keys(locksOn).length === 0 ? {} : { locksOn }),
    ...(options.maxJobs === undefined ? {} : { maxJobs: options.maxJobs }),
    ...(options.labels === undefined ? {} : { labels: options.labels }),
    ...(options.onMachine === undefined ? {} : { onMachine: options.onMachine }),
    ...(options.pushedBy === undefined ? {} : { pushedBy: options.pushedBy }),
    ...(options.run === undefined ? {} : { run: options.run }),
    // Only for a target that may run it itself: on this machine, its run runs it.
    ...(options.steps === undefined || (targetsAsked(options).every((t) => t === LOCAL) && options.localAway !== true)
      ? {}
      : { steps: options.steps.request }),
    ...(options.again !== undefined
      ? { again: options.again }
      : // A command in a terminal has its folder and environment there: they aren't kept.
        background === undefined
        ? {}
        : {
            again: { folder: background.from?.prefix ?? "", ...onAgain(options) },
          }),
  };
  if (options.replace !== undefined && (request.branch === undefined || request.repo === undefined)) {
    io.err(
      "towerline run: `--replace` replaces the older runs of the job's branch in its repository: run it on a branch of a repository with a remote, or say `--branch` and `--repo`\n",
    );
    return 2;
  }
  const unreported = options.report ? unreportable(request, options.name) : undefined;
  if (unreported !== undefined) {
    io.err(`towerline run: ${unreported}\n`);
    return 2;
  }
  // Its set stopped while it was being planned: not queued, as if it had left the queue.
  if (options.stopped?.signal !== undefined) {
    io.err(`towerline run: stopped (${options.stopped.signal}): not queued\n`);
    return 128 + signo(options.stopped.signal);
  }
  const queued = (job: Job) => {
    options.siblings?.add(job.id);
    background?.queued(job);
    options.onQueued?.(job);
  };
  // The agent may go away while the run waits (restarted, or stopped): ask the next one once. A job that a cloud has goes
  // on there however many go away: it is asked for as long as there is a next one, as one that runs is (`followThere`).
  let held = await hold(dir, request, io, sys, { ...options, queued });
  for (let first = true; held.kind === "lost" && (first || held.asked === true); first = false) {
    io.err(`towerline run: the agent went away (${held.why}): asking again\n`);
    held = await hold(dir, request, io, sys, { ...options, queued }, held.had);
  }
  switch (held.kind) {
    case "refused":
      io.err(`towerline run: ${held.why}\n`);
      return 2;
    case "lost":
      io.err(`towerline run: no slot: the agent went away (${held.why})\n`);
      return RUN_EXIT.failed;
    case "unlocked":
      io.err(
        `towerline run: the agent (Towerline ${held.version}) doesn't know ${held.some ? "locks for one target only" : "locks"}, and would run it without ${held.dropped.map((l) => `\`${l}\``).join(", ")}: restart it into this version once nothing runs or waits (\`towerline agent restart\`)\n`,
      );
      return RUN_EXIT.failed;
    case "unlabelled":
      io.err(
        `towerline run: the agent (Towerline ${held.version}) doesn't know labels, and would run it on a machine without ${labelsNamed(held.dropped)}: restart it into this version once nothing runs or waits (\`towerline agent restart\`)\n`,
      );
      return RUN_EXIT.failed;
    case "anywhere":
      io.err(
        `towerline run: the agent (Towerline ${held.version}) doesn't know jobs for one machine, and would run it on any: restart it into this version once nothing runs or waits (\`towerline agent restart\`)\n`,
      );
      return RUN_EXIT.failed;
    case "left":
      if (options.stopped) options.stopped.yes = true;
      io.err("towerline run: left the queue\n");
      return 128 + signo(held.signal);
    case "canceled":
      // As a command stopped by SIGTERM would: it was asked to stop before it started.
      if (options.stopped) {
        options.stopped.yes = true;
        options.stopped.replaced = held.replacedBy !== undefined;
      }
      io.err(
        held.replacedBy === undefined
          ? "towerline run: canceled while it waited (`towerline cancel`)\n"
          : `towerline run: replaced while it waited by a newer run of this job (${held.replacedBy})\n`,
      );
      return 128 + signo("SIGTERM");
    case "unstarted":
      io.err(`towerline run: ${held.why}\n`);
      return RUN_EXIT.failed;
    case "started":
      if (held.remote) return followThere(held, options, io, sys, dir);
      // The command run is the one given here and checked above: the agent only gives the slot.
      return runHeld(
        held,
        command,
        dir,
        sys,
        io,
        {
          keepLog: options.log === true || background !== undefined,
          measure: options.contained === undefined,
          stopped: options.stopped,
          files: options.steps?.files,
        },
        background === undefined ? undefined : (job) => checkoutFor(job, background.from, sys, dir),
      );
  }
}

/**
 * The checkout a background run's command runs in, at its job's commit (`lease`), and the environment it runs with:
 * this one, but git's variables for one repository, and the background run's own.
 */
async function checkoutFor(job: Job, from: Source | undefined, sys: System, dir: string): Promise<Where> {
  if (from === undefined || job.commit === undefined) throw new Error(`\`${sys.cwd}\` isn't in a git repository`);
  const { project, repo, at, prefix } = from;
  // The worktree it was started in may be gone: not the repository.
  if (!existsSync(at)) {
    throw new Error(`its repository is gone (\`${at}\`): run it again from a folder that has its commit`);
  }
  const held = await lease(
    { checkouts: paths(dir).checkouts, project, repo, commit: job.commit, at },
    gitWith(sys.env),
  );
  // Run from a folder of the repository, it runs from that folder of the checkout.
  const cwd = join(held.path, prefix);
  if (!existsSync(cwd)) {
    held.release();
    throw new Error(`its commit has no folder \`${prefix}\`, where it was run from`);
  }
  const { [DETACHED_ENV]: _, ...env } = withoutGitEnv(sys.env);
  return { cwd, env, release: held.release };
}

/** Where a command runs, when not here: its folder and environment, and what to do once it ended. */
interface Where {
  cwd: string;
  env: System["env"];
  release(): void;
}

function title(job: Pick<Job, "project" | "name">): string {
  return `${printable(job.project)} › ${printable(job.name)}`;
}

/** A job an agent queued for this run, and what this run alone knows of it: with it, the next agent gives it back. */
interface Had {
  id: string;
  token: string;
}

type Held =
  /** It has its slot; with `remote`, its target runs it, and the run waits for its end. */
  | {
      kind: "started";
      job: Job;
      token: string;
      abort: AbortController;
      rest: AsyncGenerator<Event, void>;
      remote: boolean;
    }
  /** Its target couldn't start it: it ended (failed) before it started, and why. */
  | { kind: "unstarted"; why: string }
  | { kind: "refused"; why: string }
  /** The agent went away. `had`: the job it had queued, for the next one; `asked`: a cloud had it, with no machine yet. */
  | { kind: "lost"; why: string; had?: Had; asked?: true }
  /** The agent queued it without the locks it names: one from before locks, which would run it without them. */
  | {
      kind: "unlocked";
      version: string;
      dropped: string[];
      /** It knows locks, not those for one target. */
      some: boolean;
    }
  /** The same of the labels it needs, by one from before labels: it could run on a machine that has none of them. */
  | { kind: "unlabelled"; version: string; dropped: string[] }
  | { kind: "anywhere"; version: string }
  | { kind: "left"; signal: StopSignal }
  | { kind: "canceled"; replacedBy?: string };

/**
 * Asks the agent for something of a job's (`POST path`), started when none runs: to queue it, or to give it back. An agent that is leaving (an upgrade, `agent restart`)
 * refuses it (503) until it has gone: this tries again, with the next agent. One that is there but doesn't answer is
 * waited for, as a slot is, by a run that had its place in the queue (`waited`) or waits for the next agent already;
 * any other gives up on it, so a hook isn't held. Says the answer; why there is none; or nothing on `signal`.
 */
async function ask(
  dir: string,
  path: string,
  body: unknown,
  io: Io,
  sys: System,
  signal: AbortSignal,
  waited: boolean,
): Promise<Response | string | undefined> {
  const client = new AgentClient(paths(dir).socket);
  let told = false;
  let unanswered = false;
  // A connection that fails, with an agent answering: tried a few times (it was leaving), then it's what happened.
  for (let failed = 0; ; ) {
    try {
      await ensureAgent(dir, { self: sys.self, start: starter(sys), signal });
    } catch (error) {
      // Asked to stop meanwhile: that, not a failure to try again.
      if (signal.aborted) return undefined;
      if (!(error instanceof Unanswering) || !(waited || told)) return (error as Error).message;
      // Its request waits there until the agent hears it, or ends.
      if (!unanswered) io.err(`towerline run: ${error.message}: waiting for it\n`);
      unanswered = true;
      failed = 0;
    }
    if (signal.aborted) return undefined;
    let res: Response | undefined;
    try {
      res = await client.request("POST", path, body, signal);
    } catch (error) {
      if (signal.aborted) return undefined;
      if (++failed >= 3) return (error as Error).message;
    }
    if (res !== undefined && res.status !== 503) return res;
    if (!told) io.err("towerline run: the agent is restarting: waiting for the next one\n");
    told = true;
    await sleep(RETRY_MS, signal);
    if (signal.aborted) return undefined;
  }
}

/**
 * What git says when macOS refuses it a project's folder, with why when this program's own file is gone: macOS lets a
 * process use the folder its program was allowed to, and can't tell once an upgrade deleted that program.
 */
export function refusedText(
  said: string,
  platform: string = process.platform,
  gone: () => boolean = () => !existsSync(process.execPath),
): string {
  if (platform !== "darwin" || !said.includes("Operation not permitted") || !gone()) return said;
  return `${said} (Towerline was upgraded while this job waited, and macOS no longer lets the version it was started with use that folder: run it again)`;
}

/** How long a run waits before it asks again an agent that is leaving. */
const RETRY_MS = 250;

/** Resolves after `ms`, or as soon as `signal` aborts. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done);
  });
}

/** Asks the next agent for a job that the one before it had for this run (`Queue.take`). */
const takeBack = (dir: string, { id, ...its }: Had & { keepLog?: boolean }, io: Io, sys: System, signal: AbortSignal) =>
  ask(dir, `/v1/jobs/${id}/take`, its, io, sys, signal, true);

/** Queues the job and waits for its slot, saying who it waits behind. A stop signal while it waits leaves the queue. */
async function hold(
  dir: string,
  request: JobRequest,
  io: Io,
  sys: System,
  { queued, siblings = new Set(), onAway }: Pick<Options, "siblings" | "onAway"> & { queued: (job: Job) => void },
  /** The job it had in the queue of an agent that went away: a cloud may run it by now, and it isn't queued twice. */
  before?: Had,
): Promise<Held> {
  const abort = new AbortController();
  let left: StopSignal | undefined;
  const off = sys.onSignal((signal) => {
    left = signal;
    abort.abort();
  });
  let had = before;
  /** The target it waits for a machine of, whichever takes it in the end. */
  let asked: string | undefined;
  // Turned down there, it may run here yet, and keeps its log then.
  const keep = request.keepLog === true ? { keepLog: true } : {};
  const lost = (why: string): Held => ({
    kind: "lost",
    why,
    ...(had === undefined ? {} : { had }),
    ...(asked === undefined ? {} : { asked: true }),
  });
  try {
    let res = had === undefined ? undefined : await takeBack(dir, { ...had, ...keep }, io, sys, abort.signal);
    // It never started, or that agent is from before it could be asked: queued again.
    if (left === undefined && typeof res !== "string" && res?.ok !== true) {
      had = undefined;
      res = await ask(dir, "/v1/jobs", request, io, sys, abort.signal, before !== undefined);
    }
    if (res === undefined) return { kind: "left", signal: left as StopSignal };
    if (typeof res === "string") return { kind: "lost", why: res };
    if (!res.ok) {
      const { error } = (await res.json()) as { error: string };
      return res.status === 400 ? { kind: "refused", why: error } : { kind: "lost", why: error };
    }
    const stream = events(res);
    let token = had?.token ?? "";
    let since: number | undefined;
    let told = "";
    // One that takes no slot waits for others like it only.
    const turn = request.weight === 0 ? "its turn" : "a slot";
    for (let next = await stream.next(); !next.done; next = await stream.next()) {
      const event = next.value;
      if (event.event !== "heartbeat") onAway?.(event.event === "waiting" && event.away !== undefined);
      if (event.event === "queued") {
        token = event.token;
        // An agent from before locks drops them: leave (its job is canceled as the stream closes), rather than run
        // without them.
        const { job } = event;
        const anywhere = (request.locks ?? []).filter((lock) => !job.locks?.includes(lock));
        // A target this machine doesn't have was left out of its targets: its locks are of no matter.
        const there = job.targets.flatMap((on) =>
          locksAt(request, on).filter((lock) => !locksAt(job, on).includes(lock)),
        );
        const dropped = lockList([...anywhere, ...there]);
        if (dropped.length > 0) {
          abort.abort();
          return { kind: "unlocked", version: await agentVersion(dir), dropped, some: anywhere.length === 0 };
        }
        const unknown = lacking(request.labels, job.labels ?? []);
        if (unknown.length > 0) {
          abort.abort();
          return { kind: "unlabelled", version: await agentVersion(dir), dropped: unknown };
        }
        if (request.onMachine !== undefined && job.onMachine === undefined) {
          abort.abort();
          return { kind: "anywhere", version: await agentVersion(dir) };
        }
        // One from before `max_jobs` drops it too: the job runs, said to be under no limit of its project's.
        if (request.maxJobs !== undefined && event.job.maxJobs === undefined) {
          io.err(
            `towerline run: the agent (Towerline ${await agentVersion(dir)}) doesn't know \`max_jobs\`: this job runs under no limit of its project's (\`towerline agent restart\` once nothing runs or waits)\n`,
          );
        }
        had = { id: job.id, token };
        queued(event.job);
      }
      if (event.event === "waiting" && event.asked !== undefined) {
        const { target, url } = event.asked;
        since ??= Date.now();
        asked = target;
        told = "";
        io.err(
          `towerline run: waiting for a machine on ${printable(`\`${target}\`${url === undefined ? "" : `: ${url}`}`)}\n`,
        );
      } else if (event.event === "queued" || event.event === "waiting") {
        // Waiting for a lock, it says that: the slots don't matter until it has it. Behind its run's own jobs, nothing:
        // they were all queued together.
        const others = event.ahead.filter((ahead) => !siblings.has(ahead.id));
        const behind =
          event.lock === undefined
            ? describe(others)
            : siblings.has(event.lock.by.id)
              ? ""
              : `the lock \`${printable(event.lock.name)}\`${event.lock.on === undefined ? "" : ` on ${printable(event.lock.on)}`}, behind ${describe([event.lock.by])}`;
        // Its targets refused to start one: who is before it is of no matter until one of them takes jobs again.
        const full = event.event === "waiting" && event.lock === undefined ? (event.full ?? []) : [];
        // Nor is it, while the only machines that could run it aren't there.
        const [away, paused] =
          event.event === "waiting" && event.lock === undefined ? [event.away ?? [], event.paused ?? []] : [[], []];
        const news =
          full.length > 0
            ? full.map(({ target, why }) => `${target}: ${why}`).join("\n")
            : away.length > 0
              ? awayText(away, paused)
              : behind;
        if (news !== "" && news !== told) {
          since ??= Date.now();
          const what = full.map((one) => printable(`\`${one.target}\` ${fullText(one, Date.now())}`)).join("; ");
          io.err(
            `towerline run: waiting for ${full.length > 0 ? `room: ${what}` : event.lock === undefined && away.length === 0 ? `${turn}, behind ${behind}` : news}\n`,
          );
        }
        told = news;
      }
      if (event.event === "canceled") {
        return event.job.replacedBy === undefined
          ? { kind: "canceled" }
          : { kind: "canceled", replacedBy: event.job.replacedBy };
      }
      if (event.event === "started") {
        const got = asked !== undefined && event.job.target === asked ? "a machine" : turn;
        // One that ends while it waits for a machine, canceled say, got none.
        if (since !== undefined && event.job.remote?.waits !== true)
          io.err(`towerline run: got ${got} after ${duration(Date.now() - since)}\n`);
        return { kind: "started", job: event.job, token, abort, rest: stream, remote: event.remote === true };
      }
      // Ended before it started: its target couldn't start it, and may have; or each refused to for too long.
      if (event.event === "ended") {
        abort.abort();
        return { kind: "unstarted", why: event.why ?? `it ended ${event.job.state} before it started` };
      }
    }
    return lost("its stream ended");
  } catch (error) {
    if (left !== undefined) return { kind: "left", signal: left };
    return lost((error as Error).message);
  } finally {
    onAway?.(false);
    off();
  }
}

/**
 * Waits for the end of a job its target runs itself, then shows its log and keeps its result (`steps`). Its exit code
 * is the job's. A stop signal leaves: the agent stops the job there. When the agent goes away, the job runs on, and the
 * next agent is asked for it.
 */
async function followThere(
  held: Extract<Held, { kind: "started" }>,
  options: Options,
  io: Io,
  sys: System,
  dir: string,
): Promise<number> {
  const { job, token } = held;
  // One of the user's machines by its name, as its status says it; a provider's, by its target.
  const its = machineOf(job);
  const on = its === null ? `\`${job.target}\`` : printable(its);
  if (job.remote?.waits !== true)
    io.err(
      `towerline run: it runs on ${on}${its === null && job.remote?.url ? `: ${printable(job.remote.url)}` : ""}\n`,
    );
  let left: StopSignal | undefined;
  let { abort, rest } = held;
  const off = sys.onSignal((signal) => {
    left = signal;
    abort.abort();
  });
  let ended: Extract<Event, { event: "ended" }> | undefined;
  /** Hears of the job until it ends (`ended`), or its stream does. */
  const listen = async () => {
    for (let next = await rest.next(); !next.done; next = await rest.next()) {
      const event = next.value;
      if (event.event === "cancel") {
        if (options.stopped) {
          options.stopped.yes = true;
          options.stopped.replaced = event.replacedBy !== undefined;
        }
        io.err(
          event.replacedBy === undefined
            ? `towerline run: canceled (\`towerline cancel\`): stopping it on ${on}\n`
            : `towerline run: replaced by a newer run of this job (${event.replacedBy}): stopping it on ${on}\n`,
        );
      }
      if (event.event === "ended") {
        ended = event;
        return;
      }
    }
  };
  let why = "";
  try {
    for (;;) {
      // Left (a stop signal), or the agent went away: said below.
      await listen().catch(() => {});
      if (ended !== undefined || left !== undefined) break;
      io.err(`towerline run: the agent went away: its job on ${on} goes on, asking the next one for it\n`);
      abort = new AbortController();
      const res = await takeBack(dir, { id: job.id, token }, io, sys, abort.signal);
      if (typeof res === "string") why = ` (${res})`;
      if (typeof res !== "object" || !res.ok) break;
      rest = events(res);
    }
  } finally {
    off();
    abort.abort();
  }
  if (left !== undefined) {
    if (options.stopped) options.stopped.yes = true;
    // As a computer shuts down, the agent stops too: the next one follows it (`Queue.leave`).
    const then = job.background === true ? `, in ${CUT_MS / 1000} s, unless it stops too` : "";
    io.err(`towerline run: stopped (${left}): the agent stops it on ${on}${then}\n`);
    return 128 + signo(left);
  }
  if (ended === undefined) {
    io.err(`towerline run: the agent went away${why}: its job on ${on} is lost\n`);
    return RUN_EXIT.failed;
  }
  const done = ended.job;
  // Its log, when its target had one: what its command said there.
  if (done.log !== null && existsSync(done.log)) io.out(readFileSync(done.log, "utf8"));
  if (ended.why !== undefined) io.err(`towerline run: ${ended.why}\n`);
  if (options.steps !== undefined && isStepsResult(ended.result)) {
    writeFileSync(options.steps.result, JSON.stringify(ended.result), { mode: 0o600 });
  } else if (options.steps !== undefined && (done.state === "passed" || done.state === "failed")) {
    // It ran, but how its steps ended didn't come back: its outputs are unknown, so it can't have passed.
    io.err(`towerline run: \`${job.target}\` didn't say how its steps ended: it counts as failed\n`);
    if (done.state === "passed") return RUN_EXIT.failed;
  }
  switch (done.state) {
    case "passed":
      return 0;
    case "canceled":
      if (options.stopped) options.stopped.yes = true;
      io.err(`towerline run: canceled on \`${job.target}\`\n`);
      return 128 + signo("SIGTERM");
    case "failed":
      return done.exitCode !== null && done.exitCode !== 0 ? done.exitCode : RUN_EXIT.failed;
    default:
      io.err(`towerline run: its job on \`${job.target}\` is ${done.state}\n`);
      return RUN_EXIT.failed;
  }
}

/** Runs the command of a job that has its slot, then reports how it ended. Its exit code is the run's. */
async function runHeld(
  held: Extract<Held, { kind: "started" }>,
  command: readonly string[],
  dir: string,
  sys: System,
  io: Io,
  {
    keepLog,
    measure,
    stopped,
    files,
  }: { keepLog: boolean; measure: boolean; stopped: Stopped | undefined; files: string | undefined },
  where?: (job: Job) => Promise<Where>,
): Promise<number> {
  const log = keepLog ? openJobLog(held.job, dir, io) : undefined;
  // Keep reading the stream (heartbeats) while the command runs; it ends when the agent closes it or goes away.
  // Asked to stop (`towerline cancel`): the command is stopped as SIGTERM would stop it.
  const cancel: Cancel = { asked: false };
  const drained = (async () => {
    try {
      for (let next = await held.rest.next(); !next.done; next = await held.rest.next()) {
        if (next.value.event === "cancel" && !cancel.asked) {
          cancel.asked = true;
          const { replacedBy } = next.value;
          if (stopped) {
            stopped.yes = true;
            stopped.replaced = replacedBy !== undefined;
          }
          io.err(
            replacedBy === undefined
              ? "towerline run: canceled (`towerline cancel`): stopping the command\n"
              : `towerline run: replaced by a newer run of this job (${replacedBy}): stopping the command\n`,
          );
          cancel.stop?.();
        }
      }
    } catch {
      // The agent went away, or the run hung up: the report below says what that means.
    }
  })();
  // Where it runs, when not here: a checkout of its commit, made ready now that it has its slot.
  let at: Where | undefined;
  let full: string | undefined;
  try {
    at = await where?.(held.job);
  } catch (error) {
    full = `couldn't make a checkout of its commit: ${refusedText((error as Error).message)}`;
  }
  const on: System = at === undefined ? sys : { ...sys, cwd: at.cwd, env: at.env };
  // In a checkout, the program is the commit's: there or not, runnable or not.
  const missing = at === undefined ? undefined : unrunnable(command[0] as string, on.env, on.cwd);
  full ??= missing?.[0];
  // The disk may have filled while the job waited (the job before it writing): checked again before it starts.
  full ??= diskFull(on);
  if (at !== undefined) log?.note(`it runs in ${at.cwd}, at ${held.job.commit}`);
  const ended =
    full === undefined
      ? await runChild(
          command,
          // Its job, and the target that gave it its slot: never what the run itself inherited. This machine is `local`,
          // unless it is another target's (`HERE_VAR`).
          {
            ...jobEnv(on.env, dir),
            TOWERLINE_JOB: held.job.id,
            [TARGET_VAR]:
              (held.job.target ?? LOCAL) === LOCAL ? on.env[HERE_VAR] || LOCAL : (held.job.target as string),
          },
          on,
          io,
          cancel,
          log === undefined ? undefined : { log, dir: paths(dir).logs },
          measure,
        )
      : undefined;
  at?.release();
  // Before its end is told, so they are there once it ended. One canceled keeps none.
  if (files !== undefined && !cancel.asked) {
    const say = (line: string) => {
      io.err(`towerline run: ${line}\n`);
      log?.note(line);
    };
    await keepIts(files, paths(dir).files, held.job.id, say, { wanted: () => !cancel.asked });
  }
  if (full !== undefined) {
    io.err(`towerline run: ${full}\n`);
    log?.note(full);
  }
  log?.close();
  const notRun = missing?.[1] ?? RUN_EXIT.failed;
  const exitCode = ended === undefined ? notRun : (ended.code ?? (ended.signal === null ? RUN_EXIT.cannotRun : null));
  try {
    const res = await new AgentClient(paths(dir).socket).request(
      "POST",
      `/v1/jobs/${encodeURIComponent(held.job.id)}/end`,
      // How heavy it was: an agent from before it keeps none of it.
      { exitCode, token: held.token, ...(ended?.usage === undefined ? {} : { usage: ended.usage }) },
      AbortSignal.timeout(5000),
    );
    if (!res.ok) throw new Error(((await res.json()) as { error: string }).error);
  } catch (error) {
    io.err(`towerline run: couldn't tell the agent how it ended (${(error as Error).message}): its job is lost\n`);
  }
  held.abort.abort();
  await drained;
  return ended === undefined ? notRun : exitOf(ended);
}

/**
 * The log the agent gave the job, created: the file `logOf` names in Towerline's folder, and none other. Without one
 * (an agent from before `--log`, a file that can't be made), the command runs all the same, and this says why.
 */
function openJobLog(job: Job, dir: string, io: Io): LogFile | undefined {
  const logs = paths(dir).logs;
  if (job.log !== logOf(logs, job.id)) {
    io.err(
      "towerline run: the agent keeps no log: it is from an older Towerline (`towerline agent restart`), or can't use its logs folder (its agent.log says why)\n",
    );
    return undefined;
  }
  try {
    ownKept(logs);
    return LogFile.create(job.log);
  } catch (error) {
    io.err(`towerline run: can't keep its log (${(error as Error).message}): running it without\n`);
    return undefined;
  }
}

/** How long the output of a command that ended is still read: a process it left running may hold it open. */
const DRAIN_MS = 2000;

/** A command's log, and the folder its pipes are made in. */
interface Capture {
  log: LogFile;
  dir: string;
}

/**
 * The pipes a command writes to instead of this process's outputs, to be kept in its log too. A terminal is left as
 * it is (colours, progress bars, its size), and its output isn't kept. Two outputs that go to the same place (a git
 * hook's, `2>&1`) share one pipe, which keeps their order.
 */
function pipesFor({ log, dir }: Capture, sys: System): Map<Output, Pipe> {
  const kept = (["stdout", "stderr"] as const).filter((output) => {
    if (!sys.terminal(output)) return true;
    log.note(`its ${output} went to a terminal, which Towerline leaves as it is: not kept here`);
    return false;
  });
  const pipes = new Map<Output, Pipe>();
  try {
    if (kept.length === 2 && sys.sameOutputs()) {
      const shared = Pipe.open(dir);
      pipes.set("stdout", shared).set("stderr", shared);
    } else for (const output of kept) pipes.set(output, Pipe.open(dir));
  } catch (error) {
    for (const pipe of pipes.values()) pipe.close();
    log.note(`its output isn't kept: ${(error as Error).message}`);
    return new Map();
  }
  return pipes;
}

/**
 * Passes on what a command writes to `pipe`, as it comes, to `output` and its log. When no one reads `output` any more
 * (a `| head` that ended), the pipe is closed: the command finds that out as it would without Towerline (SIGPIPE).
 */
async function pass(pipe: Pipe, output: Output, log: LogFile, sys: System, io: Io): Promise<void> {
  try {
    for await (const bytes of pipe.read()) {
      log.write(bytes);
      try {
        await sys.write(output, bytes);
      } catch {
        pipe.close();
        return;
      }
    }
  } catch (error) {
    // The command's output can't be read: it is cut off, as it would be by a reader that went away.
    pipe.close();
    log.note(`its output couldn't be read any more: ${(error as Error).message}`);
    io.err(`towerline run: its output couldn't be read any more (${(error as Error).message})\n`);
  }
}

/** Why the disk the command runs on is too full to start it, or nothing. */
function diskFull(sys: System): string | undefined {
  let free: number;
  try {
    free = sys.freeBytes(sys.cwd);
  } catch (error) {
    return `can't tell how much space is free on the disk of ${sys.cwd}: ${(error as Error).message}`;
  }
  if (free >= MIN_FREE_BYTES) return undefined;
  return (
    `only ${Math.floor(free / 1024 ** 2)} MB free on the disk of ${sys.cwd}: ` +
    "free some space first (a full disk fails the run anyway)"
  );
}

/** How the job `id` ended, as the agent says, or nothing when it can't say. */
async function endOf(dir: string, id: string): Promise<Job["state"] | undefined> {
  try {
    const res = await new AgentClient(paths(dir).socket).request(
      "GET",
      `/v1/jobs/${encodeURIComponent(id)}`,
      undefined,
      AbortSignal.timeout(2000),
    );
    return res.ok ? ((await res.json()) as { job: Job }).job.state : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The job `id` while it runs still, as the agent says: a nested run may use its slot (and its locks) only then. A job
 * that ended, or that the agent doesn't know (a leftover TOWERLINE_JOB), is `ended`; an agent that doesn't answer,
 * `unknown`.
 */
async function jobState(dir: string, id: string): Promise<Job | "ended" | "unknown"> {
  try {
    const res = await new AgentClient(paths(dir).socket).request(
      "GET",
      `/v1/jobs/${encodeURIComponent(id)}`,
      undefined,
      AbortSignal.timeout(2000),
    );
    if (res.status === 404) return "ended";
    if (!res.ok) return "unknown";
    const { job } = (await res.json()) as { job: Job };
    return job.state === "running" ? job : "ended";
  } catch {
    return "unknown";
  }
}

/** The labels this machine has, as its agent says: nothing when it doesn't (it can't be asked, or doesn't know labels). */
async function labelsHere(dir: string): Promise<string[] | undefined> {
  const info = await new AgentClient(paths(dir).socket).info(2000).catch(() => undefined);
  return info?.targets?.find((t) => t.name === LOCAL)?.labels;
}

/**
 * The machines a job waits for, none of which takes one now, in words: "mac, which is away", "mac or nas, which are away",
 * "mac, which is away, or phone, which is paused". `paused`: those of them that their user has rest.
 */
export function awayText(names: readonly string[], paused: readonly string[] = []): string {
  const some = (those: readonly string[], how: string) =>
    those.length === 0
      ? []
      : [`${those.map(printable).join(" or ")}, which ${those.length === 1 ? "is" : "are"} ${how}`];
  const rest = names.filter((name) => paused.includes(name));
  const away = names.filter((name) => !paused.includes(name));
  return [...some(away, "away"), ...some(rest, "paused")].join(", or ");
}

/** `sys` without a leftover TOWERLINE_JOB: what it runs isn't in the slot of a job that ended. */
async function inSlot(sys: System, dir: string): Promise<System> {
  const { TOWERLINE_JOB: job, ...env } = sys.env;
  return job && (await jobState(dir, job)) === "ended" ? { ...sys, env } : sys;
}

/** The version of the agent that answers, in words: "an older one" when it doesn't say. */
async function agentVersion(dir: string): Promise<string> {
  return (await new AgentClient(paths(dir).socket).info())?.version ?? "of an older version";
}

/**
 * Runs `command` in this terminal and waits for it. A stop signal doesn't stop `towerline run` before its command:
 * SIGTERM and SIGHUP are passed on to it, and SIGINT isn't, since a Ctrl-C in the terminal reaches it already.
 */
async function runChild(
  command: readonly string[],
  env: System["env"],
  sys: System,
  io: Io,
  cancel: Cancel = { asked: false },
  capture?: Capture,
  measure = false,
): Promise<{ code: number | null; signal: string | null; usage?: Usage }> {
  const log = capture?.log;
  const pipes = capture === undefined ? new Map<Output, Pipe>() : pipesFor(capture, sys);
  const unique = [...new Set(pipes.values())];
  let child: ReturnType<System["spawn"]>;
  // Asked to stop: what is left of its output is waited for DRAIN_MS at most, however slowly it is read.
  let stopping = false;
  const outputs = Object.fromEntries([...pipes].map(([output, pipe]) => [output, pipe.writer]));
  // Heard from before it starts: on a busy machine the command may run for a while before the next line here does, and a
  // signal no one hears ends this process at once, its job with it. So they are heard right before: a Ctrl-C that comes
  // between the two never reached the command, which can't be told once it is heard, and the next one does.
  const off = sys.onSignal((signal) => {
    stopping = true;
    if (signal !== "SIGINT") child.kill(signal);
  });
  try {
    child = sys.spawn(command, env, sys.cwd, outputs);
  } catch (error) {
    off();
    for (const pipe of unique) pipe.close();
    log?.note(`couldn't start \`${command[0]}\`: ${(error as Error).message}`);
    io.err(`towerline run: couldn't start \`${command[0]}\`: ${(error as Error).message}\n`);
    return { code: null, signal: null };
  }
  // How heavy it is: its process tree read while it runs (docs/plan/running.md › CPU and memory).
  const started = performance.now();
  const sampler = measure ? new Sampler(child.pid, { read: () => sys.processes(), cores: sys.cores }) : undefined;
  sampler?.start();
  // Set before the stream is read again: a cancel that came while it was being started is read after this.
  cancel.stop = () => {
    stopping = true;
    child.kill("SIGTERM");
  };
  // Asked before it started (while its checkout was made ready): stopped now.
  if (cancel.asked) cancel.stop();
  // The command has its own ends now: the pipes end when its are closed.
  for (const pipe of unique) pipe.closeWriter();
  const passing = unique.map((pipe) =>
    pass(pipe, pipes.get("stdout") === pipe ? "stdout" : "stderr", log as LogFile, sys, io),
  );
  try {
    const ended = await child.exited;
    if (sampler === undefined) return ended;
    return { ...ended, usage: sampler.stop(performance.now() - started, child.cpuMs()) };
  } finally {
    off();
    // Ended: a cancel that comes now has nothing to stop (and its pid may be another process's soon).
    delete cancel.stop;
    // What the command wrote is passed on to the end, however slowly it is read (`| less`); a process it left that
    // holds a pipe open is waited for DRAIN_MS at most.
    for (const pipe of unique) pipe.finish(DRAIN_MS);
    await (stopping ? Promise.race([Promise.all(passing), Bun.sleep(DRAIN_MS)]) : Promise.all(passing));
    for (const pipe of unique) pipe.close();
    if (log?.stopped !== undefined) io.err(`towerline run: its log stopped early: ${log.stopped}\n`);
  }
}

/** A cancel of the running job: whether it was asked, and how to stop the command once it runs. */
interface Cancel {
  asked: boolean;
  stop?: () => void;
}

/** The exit code of a command that ended so: its own, 128 + the signal's number, or 126 when it never started. */
function exitOf({ code, signal }: { code: number | null; signal: string | null }): number {
  if (code !== null) return code;
  return signal === null ? RUN_EXIT.cannotRun : 128 + signo(signal);
}

/** A job's environment from its run's: what this machine is to Towerline (`HERE_VAR`) is the run's alone, and so are the
 * providers' keys (`keys.ts`), which a job has no use for. A Towerline the job starts (a project's own tests of it) is
 * on its own machine, `local`. */
function jobEnv(env: Readonly<Record<string, string | undefined>>, dir: string): Record<string, string | undefined> {
  const { [HERE_VAR]: _, ...rest } = env;
  return withoutKeys(dir, rest);
}

function signo(signal: string): number {
  return os.signals[signal as keyof typeof os.signals] ?? 0;
}

/**
 * Why a job can't report its status on its commit, or nothing when it can. Its status is named after it, where
 * everyone who sees the repository sees it: the name is the run's to give, never the command's words (which may carry
 * what isn't to be published).
 */
function unreportable(made: Pick<JobRequest, "commit" | "repo">, name: string | undefined): string | undefined {
  if (name === undefined) return "`--report` needs `--name`: the status is named after the job, for all to see";
  if (made.commit === undefined || made.repo === undefined) {
    return "`--report` needs the commit and its repository: run it in a git repository with a remote, or say `--commit` and `--repo`";
  }
  if (hostOf(made.repo) === undefined) return `\`--report\`: Towerline doesn't know the code host of ${made.repo}`;
  return undefined;
}

/**
 * What a run is for: its commit, branch, repository and pull request. What the run says (`--commit`…) wins; the rest
 * comes from the git repository the command runs in, when there is one. A detached head has no branch; the repository
 * is the branch's remote's (or `origin`'s), without credentials. The pull request is the agent's to find.
 */
export async function madeFor(
  options: Pick<Options, "commit" | "branch" | "repo" | "pr">,
  sys: System,
): Promise<Pick<JobRequest, "commit" | "branch" | "repo" | "pr">> {
  // The repository is the folder's: not the one git's variables may point at (a hook's, from a worktree).
  const inFolder = gitWith(sys.env);
  const git = async (...args: string[]): Promise<string | undefined> => {
    const { code, out } = await inFolder(args, sys.cwd);
    return code === 0 && out !== "" ? out : undefined;
  };
  const [commit, head] = await Promise.all([
    // A commit the run names, by its full id when git knows it (`--commit 4e3f386`): a code host takes only that.
    options.commit === undefined
      ? git("rev-parse", "HEAD")
      : git("rev-parse", "--verify", "--quiet", `${options.commit}^{commit}`).then((full) => full ?? options.commit),
    options.branch === undefined || options.repo === undefined ? git("rev-parse", "--abbrev-ref", "HEAD") : undefined,
  ]);
  // `HEAD`, as git says of a detached head: no branch (`--branch HEAD` says so of a run made elsewhere).
  const on = options.branch ?? head;
  const branch = on === "HEAD" ? undefined : on;
  // Given as a hook has it (git's `$2`), it may be a path from the repository's folder.
  let repo = options.repo === undefined ? undefined : await remoteAddress(options.repo, sys.cwd, inFolder);
  if (repo === undefined && (commit !== undefined || head !== undefined)) {
    // The remote the branch pushes to (the one the run named, else the one checked out), else `origin`.
    const remote = (branch === undefined ? undefined : await git("config", `branch.${branch}.remote`)) ?? "origin";
    const url = await git("remote", "get-url", remote);
    repo = url === undefined ? undefined : await remoteAddress(url, sys.cwd, inFolder);
  }
  // A number alone gets its page when the code host is known.
  const pr =
    options.pr === undefined || options.pr.url !== null || repo === undefined
      ? options.pr
      : { number: options.pr.number, url: hostOf(repo)?.pullUrl(options.pr.number) ?? null };
  return {
    ...(commit === undefined ? {} : { commit }),
    ...(branch === undefined ? {} : { branch }),
    ...(repo === undefined ? {} : { repo }),
    ...(pr === undefined ? {} : { pr }),
  };
}

/**
 * Whether the git working tree the command runs in has changes to tracked files (files git doesn't track aren't
 * changes): what it runs isn't its commit alone. Not when it isn't in a git repository, or git can't say.
 */
export async function hasChanges(sys: Pick<System, "env" | "cwd">): Promise<boolean> {
  const { code, out } = await gitWith(sys.env)(
    ["--no-optional-locks", "status", "--porcelain", "--untracked-files=no"],
    sys.cwd,
  );
  return code === 0 && out !== "";
}

/**
 * Whether a commit is on the remote its run is for already: a branch of it (as this repository last heard) contains
 * it. That remote is the branch's (`madeFor`'s), else `origin`. A commit being pushed (the pre-push hook's) isn't yet.
 */
export async function isPushed(commit: string, sys: Pick<System, "env" | "cwd">, branch?: string): Promise<boolean> {
  const git = gitWith(sys.env);
  const said = branch === undefined ? undefined : await git(["config", `branch.${branch}.remote`], sys.cwd);
  const remote = said !== undefined && said.code === 0 && said.out.trim() !== "" ? said.out.trim() : "origin";
  const { code, out } = await git(
    [
      "--no-optional-locks",
      "branch",
      "--remotes",
      "--contains",
      commit,
      "--list",
      `${remote}/*`,
      "--format=%(refname)",
    ],
    sys.cwd,
  );
  return code === 0 && out.trim() !== "";
}

/** Who a job waits behind, in a few words: "web › e2e (running), api › unit (waiting) and 2 more". */
export function describe(ahead: readonly Ahead[]): string {
  const named = ahead
    .slice(0, 3)
    .map((a) => `${printable(a.project)} › ${printable(a.name)} (${a.state === "running" ? "running" : "waiting"})`)
    .join(", ");
  return ahead.length > 3 ? `${named} and ${ahead.length - 3} more` : named;
}

/** A wait, in words: "45 s", "2 min 13 s". Never less than none: another machine's clock may be ahead of this one's. */
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}
