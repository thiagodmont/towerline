import { SIZE } from "./clouds.ts";
import { type PullRequest, repoUrl } from "./codehost.ts";
import type { Given } from "./coming.ts";
import type { Unopened } from "./folders.ts";
import { labelList, labelsProblem } from "./labels.ts";
import {
  type Again,
  type Job,
  type JobRequest,
  type JobState,
  lockList,
  locksByTarget,
  type Steps,
  type Usage,
} from "./model.ts";
import type { NetworkStatus } from "./network.ts";
import type { Role } from "./role.ts";
import { isContainer, type KnownTarget, MACHINE, MACHINE_NAME } from "./routing.ts";
import { DISPATCHER } from "./settings.ts";
import type { OpenRun } from "./store.ts";
import type { LsStandby } from "./views.ts";

/**
 * The agent's API version: every path starts with `/v{API}`. A change that breaks a client gets a new version, and
 * the old one keeps working while released clients use it.
 */
export const API = 1;

/** What may start the agent by itself (`towerline agent install`). */
export type ServiceName = "launchd" | "systemd";

/** What `GET /v1/agent` says about the agent. */
export interface AgentInfo {
  api: number;
  version: string;
  pid: number;
  startedAt: number;
  /** Whether this machine routes jobs, and runs them. An agent before 0.17.0 doesn't say. */
  role?: Role;
  /** The local target's slots. */
  slots: number;
  /**
   * Where the slots' count came from: the config file's path, "default", or "option" (given when it started). An agent
   * from before `config.json` doesn't say.
   */
  slotsFrom?: string;
  /**
   * Where its cloud targets' names came from: the config file's path, "default", or "TOWERLINE_TARGETS" (set where it
   * started, over the file). An agent from before `towerline config` doesn't say.
   */
  targetsFrom?: string;
  /** Its targets, by name, with the slots of those that have them (`local`). An agent before 0.8.0 doesn't say. */
  targets?: KnownTarget[];
  running: number;
  queued: number;
  /** Whether its launchd service started it (`towerline agent install`). An agent from before 0.2.0 doesn't say. */
  launchd?: boolean;
  /** The service that started it; none by a run or by hand. An agent from before 0.18.0 doesn't say. */
  service?: ServiceName | null;
  /**
   * When it is leaving: it stops once nothing runs or waits (`Leaving`). Null while it isn't; an agent from before
   * 0.2.0 doesn't say, and never leaves on its own.
   */
  leaving?: Leaving | null;
  /** Where it listens for other machines, and its router: each only when its settings have it (since 0.18.0). */
  listen?: NetworkStatus["listen"];
  router?: NetworkStatus["router"];
  /** Whether it can make containers for its router's jobs, or `why` not: a runner's alone, once it looked (since 0.25.0). */
  containers?: { why?: string };
  /** The checkouts it keeps for background jobs: how many, and their size on disk in bytes once measured (since 0.27.0). */
  checkouts?: { count: number; bytes?: number };
  /** The folders it can't open now, whose projects' branches it doesn't watch meanwhile: when there are some (since 0.29.0). */
  folders?: Unopened[];
  /** This router's standby, in a line: when one is set up (since 0.32.0). */
  standby?: LsStandby;
  /** The one machine it was asked about (`machine`), said by an agent that knows jobs for one machine, and to who asks alone. */
  onMachine?: string;
}

/** A run of a commit's jobs: its jobs by name, those it has left (`RunNow`), and whether it goes on. */
export interface RunHere {
  id: string;
  project: string;
  planned: string[];
  left: string[];
  /** The ids of its jobs whose failure doesn't fail it. */
  allowed: string[];
  /** What those of its jobs that passed, or were skipped by their `if:`, gave (`?results=1`). */
  results?: Record<string, Given>;
  beganAt: number;
  going: boolean;
  /** The machine that pushed it (`JobRequest.pushedBy`), and its repository. */
  pushedBy?: string;
  repo?: string;
}

/** What an agent has of a commit (`GET /v1/commits/{sha}`), for `towerline wait`. */
export interface CommitHere {
  /** When the agent started. */
  startedAt: number;
  /** Its jobs, in the order they came. */
  jobs: Job[];
  /** The runs of the project's jobs for it, in the order they began. */
  runs: RunHere[];
  /** Whether a runner pushed it here, and it is on its way from its remote: its run comes. */
  fetching: boolean;
  /** The router its jobs are at: one that took its push from here, or gave this machine one of them. */
  router: string | null;
  /** Whether that router took its push from here: it may be asked about its jobs (`GET /v1/pushed?commit=`). */
  pushed?: boolean;
  /** `router` is this one's standby, which may have it: nothing of the commit ran here, and what that one ran comes back. */
  standby?: true;
}

/** A run in the background that isn't over (`GET /v1/runs/{id}`), for the one that finishes it (`rerun --finish`). */
export interface RunBefore {
  run: OpenRun;
  /** Its jobs, in the order they came. */
  jobs: Job[];
  /** What those that a target ran itself gave, by id. */
  gave: Record<string, unknown>;
}

/**
 * Why an agent is leaving, and how. `upgrade`: its program changed on disk (an upgrade), to `version`; it restarts into
 * it once nothing runs or waits, taking jobs meanwhile. `asked` (`POST /v1/agent/stop`): it takes no new job, and stops
 * once the ones it has have ended.
 */
export interface Leaving {
  why: "upgrade" | "asked";
  /** The version it restarts into, for an upgrade. */
  version?: string;
}

/** A request to stop (`POST /v1/agent/stop`): `restart` to be started again (by launchd, or by the next run). */
export function parseStop(body: unknown): { restart: boolean } | string {
  if (body === undefined) return { restart: false };
  if (typeof body !== "object" || body === null || Array.isArray(body)) return "a stop request is a JSON object";
  const { restart } = body as { restart?: unknown };
  if (restart !== undefined && typeof restart !== "boolean") return "`restart` is true or false";
  return { restart: restart === true };
}

/** A target that takes no job now, as it refused one (`Refusals`): why, and when it is asked again (ms since 1970). */
export interface FullAt {
  target: string;
  why: string;
  again: number;
}

/** A target that has a job whose provider hasn't given it a machine yet, and its page there when it has one. */
export interface AskedAt {
  target: string;
  url?: string;
}

/** A job that one waits behind: running on a target it wants, or queued before it for one. */
export interface Ahead {
  id: string;
  project: string;
  name: string;
  state: JobState;
}

/** The lock a waiting job waits for, and the job that holds it (running) or reserved it first (waiting). */
export interface LockAhead {
  name: string;
  by: Ahead;
  /** The target it needs it on, when it is for that one only. */
  on?: string;
}

/**
 * What `POST /v1/jobs` streams, one JSON object a line, while its connection stays open. The connection is the job's
 * hold on its slot: when it closes without an end reported, a queued job is `canceled` and a running one `lost`.
 */
export type Event =
  /**
   * The job is in the queue, behind these. `token` is the run's alone: its end report carries it, so no other client
   * can end the job.
   */
  | { event: "queued"; job: Job; ahead: Ahead[]; lock?: LockAhead; token: string }
  /**
   * Who it waits behind changed, or the lock it waits for (`lock`: nothing once it waits for none), or the targets that
   * refuse to start it (`full`: while each that could take it does), or the user's machines that alone could run it,
   * by name, none of them there now (`away`), or resting (`paused`: those of them that do); or a target has it, whose provider is still to give it a machine (`asked`).
   */
  | {
      event: "waiting";
      ahead: Ahead[];
      lock?: LockAhead;
      full?: FullAt[];
      away?: string[];
      paused?: string[];
      asked?: AskedAt;
    }
  /**
   * It has its slot: run the command now. With `remote`, its target runs it (its job's `remote` says where): don't run
   * anything, wait for its end.
   */
  | { event: "started"; job: Job; remote?: true }
  /**
   * It ended: its run reported its end (`POST /v1/jobs/{id}/end`), or the target that runs it said so. Then `result`
   * is what the job produced, when its target says (a workflow job's `{ result, outputs }`), and `why` why it couldn't
   * start there. The stream ends after this.
   */
  | { event: "ended"; job: Job; result?: unknown; why?: string }
  /** It was canceled while it waited (`POST /v1/jobs/{id}/cancel`): don't run it. The stream ends after this. */
  | { event: "canceled"; job: Job }
  /**
   * It was canceled while it runs: stop the command, then report its end as usual (the job ends `canceled`). By a
   * newer job that replaced it (`replace`), that one's id.
   */
  | { event: "cancel"; replacedBy?: string }
  /** Nothing new: sent now and then so a silent wait doesn't look like a dead connection. */
  | { event: "heartbeat" };

/** A job request as it comes over the socket, checked: the request, or why it can't be one. */
export function parseRequest(body: unknown): JobRequest | string {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return "a job request is a JSON object";
  const b = body as Record<string, unknown>;
  if (typeof b.project !== "string") return "`project` is a string";
  if (typeof b.name !== "string") return "`name` is a string";
  if (b.commit !== undefined && typeof b.commit !== "string") return "`commit` is a string";
  if (b.dirty !== undefined && typeof b.dirty !== "boolean") return "`dirty` is true or false";
  if (b.branch !== undefined && !isText(b.branch)) return "`branch` is a string, not a blank one";
  if (b.repo !== undefined && !isText(b.repo)) return "`repo` is a string, not a blank one";
  if (b.pr !== undefined && !isPullRequest(b.pr))
    return "`pr` is `{number, url}`: a whole number from 1, and a string (not a blank one) or null";
  if (!isStrings(b.command)) return "`command` is a list of strings";
  if (b.weight !== undefined && typeof b.weight !== "number") return "`weight` is a number";
  if (b.targets !== undefined && !isStrings(b.targets)) return "`targets` is a list of strings";
  if (b.keepLog !== undefined && typeof b.keepLog !== "boolean") return "`keepLog` is true or false";
  if (b.report !== undefined && typeof b.report !== "boolean") return "`report` is true or false";
  if (b.background !== undefined && typeof b.background !== "boolean") return "`background` is true or false";
  if (b.replace !== undefined && b.replace !== "queued" && b.replace !== "running") {
    return "`replace` is `queued` or `running`";
  }
  if (b.locks !== undefined && !isStrings(b.locks)) return "`locks` is a list of strings";
  if (b.locksOn !== undefined && !isLocksOn(b.locksOn)) {
    return '`locksOn` is an object of lists of strings, by target (`{"local": ["db"]}`)';
  }
  if (b.maxJobs !== undefined && !isMaxJobs(b.maxJobs)) {
    return '`maxJobs` is an object of whole numbers from 1, by target (`{"instabox": 5}`)';
  }
  if (b.onMachine !== undefined && !(typeof b.onMachine === "string" && MACHINE_NAME.test(b.onMachine)))
    return "`onMachine` is a machine's name";
  // Nothing else may take it: it was asked for there.
  if (b.onMachine !== undefined && !Bun.deepEquals(b.targets, [MACHINE]))
    return "a job for one machine has `machine` as its only target";
  const badLabels = b.labels === undefined ? undefined : labelsProblem(b.labels);
  if (badLabels !== undefined) return badLabels;
  if (b.steps !== undefined && !isSteps(b.steps)) {
    return "`steps` is `{spec, runsOn, tools?, pushed?, dispatcher?, container?, sizes?}`: an object, a list of strings, objects of strings by tool, true or false, a workflow file's name, an object with an `image`, and sizes (`8x16`) by target";
  }
  if (b.pushedBy !== undefined && !isText(b.pushedBy)) return "`pushedBy` is a machine's id";
  if (b.run !== undefined && !isText(b.run)) return "`run` is the id of the run it is of";
  if (b.again !== undefined && !isAgain(b.again)) {
    return "`again` is `{job, entry?}` or `{folder}`, with `on`, `container`, `weight` and `locks` when they were given: strings, a whole number, and a list of strings";
  }
  if (b.report === true && (!isText(b.commit) || b.repo === undefined)) {
    return "a job that reports its status needs a `commit` and a `repo`";
  }
  return {
    project: b.project,
    name: b.name,
    ...(b.commit === undefined ? {} : { commit: b.commit }),
    // A background run runs a checkout of its commit: nothing in it changed.
    ...(b.dirty === true && b.background !== true ? { dirty: true } : {}),
    ...(b.branch === undefined ? {} : { branch: b.branch }),
    // Kept and shown: without the credentials a URL may carry, as `towerline run` says them.
    ...(b.repo === undefined ? {} : { repo: repoUrl(b.repo) }),
    ...(b.pr === undefined ? {} : { pr: { number: b.pr.number, url: b.pr.url === null ? null : repoUrl(b.pr.url) } }),
    command: b.command,
    weight: b.weight ?? 1,
    targets: b.targets ?? ["local"],
    ...(b.keepLog === true ? { keepLog: true } : {}),
    ...(b.report === true ? { report: true } : {}),
    ...(b.background === true ? { background: true } : {}),
    ...(b.replace === undefined ? {} : { replace: b.replace }),
    ...(b.locks === undefined || b.locks.length === 0 ? {} : { locks: lockList(b.locks) }),
    ...(b.locksOn === undefined || Object.values(b.locksOn).every((locks) => locks.length === 0)
      ? {}
      : { locksOn: locksByTarget(b.locksOn) }),
    ...(b.maxJobs === undefined || Object.keys(b.maxJobs).length === 0 ? {} : { maxJobs: { ...b.maxJobs } }),
    ...((b.labels as string[] | undefined)?.length ? { labels: labelList(b.labels as string[]) } : {}),
    ...(b.onMachine === undefined ? {} : { onMachine: b.onMachine as string }),
    ...(b.steps === undefined ? {} : { steps: b.steps }),
    ...(b.pushedBy === undefined ? {} : { pushedBy: b.pushedBy }),
    ...(b.run === undefined ? {} : { run: b.run }),
    ...(b.again === undefined ? {} : { again: b.again }),
  };
}

/** Whether a value is a job's locks by target: target names (as a target is named) to lists of names. */
function isLocksOn(value: unknown): value is Record<string, string[]> {
  return (
    isObject(value) && Object.entries(value).every(([name, locks]) => /^[a-z0-9-]+$/.test(name) && isStrings(locks))
  );
}

/** Whether a value says how a job is run again. */
function isAgain(value: unknown): value is Again {
  if (!isObject(value)) return false;
  const { job, entry, folder, on, container, weight, locks } = value;
  if ([entry, on, container].some((text) => text !== undefined && !isText(text))) return false;
  if (weight !== undefined && !(Number.isSafeInteger(weight) && (weight as number) >= 0)) return false;
  if (locks !== undefined && !isStrings(locks)) return false;
  return job === undefined ? typeof folder === "string" && entry === undefined : isText(job) && folder === undefined;
}

/** Whether a value is a job's most at once by target: target names (as a target is named) to whole numbers from 1. */
function isMaxJobs(value: unknown): value is Record<string, number> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.entries(value).every(
      ([name, most]) => /^[a-z0-9-]+$/.test(name) && typeof most === "number" && Number.isInteger(most) && most >= 1,
    )
  );
}

/**
 * An end report (`{"exitCode": 0, "token": "…"}`; `null` for a command stopped by a signal), with the token its run
 * was given and, optionally, what it measured of its command (`usage`): the report, or why it isn't one.
 */
export function parseEnd(body: unknown): { exitCode: number | null; token: string; usage?: Usage } | string {
  if (typeof body !== "object" || body === null || !("exitCode" in body)) return "an end report has an `exitCode`";
  const { exitCode, token, usage } = body as { exitCode: unknown; token: unknown; usage?: unknown };
  if (exitCode !== null && !Number.isInteger(exitCode)) return "`exitCode` is a whole number, or null";
  if (typeof token !== "string") return "an end report has the `token` its run was given";
  if (usage === undefined) return { exitCode: exitCode as number | null, token };
  const parsed = parseUsage(usage);
  if (typeof parsed === "string") return parsed;
  return { exitCode: exitCode as number | null, token, usage: parsed };
}

/** What a run measured of its command (`usage` in an end report): numbers from 0 (CPU shares up to 1), or null. */
function parseUsage(usage: unknown): Usage | string {
  const wrong = "`usage` has `cpuP95` and `cpuAvg` (from 0 to 1) and `peakRss` (bytes), each a number or null";
  if (typeof usage !== "object" || usage === null || Array.isArray(usage)) return wrong;
  const { cpuP95 = null, cpuAvg = null, peakRss = null } = usage as Record<string, unknown>;
  const share = (value: unknown) => value === null || (typeof value === "number" && value >= 0 && value <= 1);
  if (!share(cpuP95) || !share(cpuAvg)) return wrong;
  if (peakRss !== null && !(Number.isSafeInteger(peakRss) && (peakRss as number) >= 0)) return wrong;
  return { cpuP95: cpuP95 as number | null, cpuAvg: cpuAvg as number | null, peakRss: peakRss as number | null };
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isPullRequest(value: unknown): value is PullRequest {
  if (typeof value !== "object" || value === null) return false;
  const { number, url } = value as { number?: unknown; url?: unknown };
  return Number.isSafeInteger(number) && (number as number) >= 1 && (url === null || isText(url));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSteps(value: unknown): value is Steps {
  if (!isObject(value) || !isObject(value.spec) || !isStrings(value.runsOn)) return false;
  if (value.pushed !== undefined && typeof value.pushed !== "boolean") return false;
  if (value.dispatcher !== undefined && (typeof value.dispatcher !== "string" || !DISPATCHER.test(value.dispatcher))) {
    return false;
  }
  if (value.command !== undefined && value.command !== true) return false;
  if (value.container !== undefined && !isContainer(value.container)) return false;
  if (value.sizes !== undefined && !(isObject(value.sizes) && Object.values(value.sizes).every(isSize))) return false;
  // A command's recipe is said to be one: a provider's machines run none.
  if ("command" in value.spec !== (value.command === true)) return false;
  const { tools } = value;
  if (tools === undefined) return true;
  return (
    isObject(tools) &&
    Object.values(tools).every((t) => isObject(t) && Object.values(t).every((v) => typeof v === "string"))
  );
}

const isSize = (value: unknown) => typeof value === "string" && SIZE.test(value);

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}
