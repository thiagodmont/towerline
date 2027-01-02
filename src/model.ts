import type { PullRequest } from "./codehost.ts";
import type { KeyPlace } from "./keys.ts";
import { type HasLabels, labelsNamed, labelsProblem, lacking } from "./labels.ts";
import { NO_SLOTS } from "./role.ts";
import type { Container } from "./routing.ts";
import type { Machine } from "./standby.ts";

/** A job's states. `queued` waits for a slot; the last four are final. */
export const STATES = ["queued", "running", "passed", "failed", "canceled", "lost"] as const;
export type JobState = (typeof STATES)[number];

/** The states a job ends in. */
export type EndState = Exclude<JobState, "queued" | "running">;

/** The states a job can't leave. */
export const FINAL: ReadonlySet<JobState> = new Set<EndState>(["passed", "failed", "canceled", "lost"]);

/** Which state may follow which (docs/PLAN.md › Job states). */
const NEXT: Record<JobState, readonly JobState[]> = {
  queued: ["running", "failed", "canceled"],
  running: ["passed", "failed", "canceled", "lost"],
  passed: [],
  failed: [],
  canceled: [],
  lost: [],
};

/** Whether a job may move from `from` to `to`. */
export function mayMove(from: JobState, to: JobState): boolean {
  return NEXT[from].includes(to);
}

/** What gave a job to this machine when that was its own standby (`JobRequest.given`): no machine can be called so. */
export const ITS_STANDBY = "its standby";

/** What a project asks to run: the part of a job its submitter decides. */
export interface JobRequest {
  /** The project it belongs to, in the submitter's words (a repository's name, a folder). */
  project: string;
  /** What it is within the project ("browser tests"). */
  name: string;
  /** The commit it runs on, when there is one. */
  commit?: string;
  /**
   * Its working tree had changes to tracked files when it was queued: it ran them, not its commit alone. Nothing when
   * the tree was clean, in a checkout of the commit (`background`), or when its run didn't look (before 0.7.0).
   */
  dirty?: boolean;
  /** The branch it was run for, when there is one. */
  branch?: string;
  /** The repository it came from: its remote's URL, without credentials (`repoUrl`). */
  repo?: string;
  /** The pull request it was run for: said by its run, or found by the agent from the branch. */
  pr?: PullRequest;
  /** The command, as its words (no shell). Later also a GitHub Actions job. */
  command: readonly string[];
  /**
   * How much of a target it takes: on the local target, its number of slots. With 0 it takes none there, and doesn't wait
   * for one (`Target.apart`); anywhere else it counts as one job (`weightAway`).
   */
  weight: number;
  /** Where it may run, in the order it prefers them (target names). */
  targets: readonly string[];
  /** Keep its output as its log: its run writes it there (`towerline run --log`). */
  keepLog?: boolean;
  /** Post its status on its commit at the code host as it changes (`towerline run --report`). */
  report?: boolean;
  /**
   * Its run doesn't hold up its commit's push (`towerline run --detach`): when it reports (`report`), a commit that never
   * reaches the code host means the push didn't happen, and the job is canceled. A run in the foreground of a pre-push
   * hook holds the push until it ends.
   */
  background?: boolean;
  /**
   * Cancel the older jobs of its project, name and branch when it is queued (`towerline run --replace`): those that wait
   * (`queued`), or those that run too (`running`).
   */
  replace?: "queued" | "running";
  /**
   * What it needs alone (`towerline run --lock`): it starts only when no running job holds any of them
   * (docs/plan/queue.md › Locks). Sorted, each once; nothing when it names none.
   */
  locks?: readonly string[];
  /**
   * What it needs alone on one target only, by target, beside those: a port or a database of this machine's is nothing to
   * a box in the cloud. It holds those of the target it runs on, and no others.
   */
  locksOn?: Readonly<Record<string, readonly string[]>>;
  /**
   * The most of its project's jobs that run at once on a target, by target, as the project's settings say (`targets: {
   * instabox: { max_jobs: 5 } }`): it waits for one of them to end rather than start there.
   */
  maxJobs?: Readonly<Record<string, number>>;
  /**
   * What the user's machine that runs it must have, all of them (docs/plan/labels.md): nothing to a cloud target, which
   * runs it without. Sorted, each once; nothing when it names none.
   */
  labels?: readonly string[];
  /** The one machine of the user's that runs it, by its name (`towerline run --on phone`): its only target is `machine` then. */
  onMachine?: string;
  /**
   * A workflow job's recipe, for a target that runs it itself (not `local`): what its step runner runs there
   * (`towerline steps`), the system it asks for, and the tools to set up first. Nothing for a command.
   */
  steps?: Steps;
  /** What `towerline rerun` needs to run it again: nothing when it can't, or its run is from before that. */
  again?: Again;
  /**
   * The router that gave it to this machine (`Worker`), by name: what else its commit has, and how that ended, is the
   * router's to say.
   */
  given?: string;
  /** What that one calls it: its id there. */
  givenAs?: string;
  /** The machine that pushed it here, by the id this router has for it (`Machines.pusher`): it may ask about it. */
  pushedBy?: string;
  /** The run of the project's jobs it is one of, by its id (`RunToCome.id`). */
  run?: string;
}

/**
 * How a job is run again (docs/plan/commits.md › Running a job again): as the job of its project it is (`job`), with
 * its matrix entry's name when it has one; or as the command of a background run, in the `folder` of its repository it
 * was run from ("" for the top one). With what its run said of it once, over the settings.
 */
export type Again = ({ job: string; entry?: string } | { folder: string }) & {
  on?: string;
  container?: string;
  weight?: number;
  locks?: string[];
  /** A standby gave it back: it is run again only while its commit is its branch's head, as it is all that a copy said. */
  back?: true;
};

/** A workflow job as a target other than this machine runs it (`JobRequest.steps`). */
export interface Steps {
  /** What `towerline steps` runs: the job, its matrix entry and contexts (`StepsSpec`, without its result's path). */
  spec: Record<string, unknown>;
  /** Its `runs-on`: the labels of the system it needs. */
  runsOn: string[];
  /** The tools to set up before its steps, by name (the action table's tool), each with `version` or `file` (`toolsOf`). */
  tools?: Record<string, Record<string, string>>;
  /**
   * Its commit is on its repository's remote already, as its run saw it queued. A run in the foreground of a pre-push
   * hook holds its push, so its commit isn't there, and won't be while it waits.
   */
  pushed?: boolean;
  /** The workflow in `.github/workflows` that runs it on GitHub's machines, when it isn't `towerline.yml`. */
  dispatcher?: string;
  /**
   * It is a command of the settings (`run:`), not a workflow's job: only the user's own machines run one. Its `runsOn`
   * lists the systems it may run on, any of them, where a workflow's lists what one runner must have.
   */
  command?: true;
  /** The container it runs in on the user's machines, when it asks for one: never without it there. */
  container?: Container;
  /** The size of the machine it asks for, by target (`on: { instabox: { size: 8x16 } }`): over the one its user chose. */
  sizes?: Record<string, string>;
}

/** A job's run at the provider of a target that runs it itself: its id there, and its page when it has one. */
export interface Remote {
  id: string;
  url?: string;
  /** Its provider hasn't given it a machine yet: it may still say that it gives none (`Status`'s `refused`). */
  waits?: true;
}

/** A job, as the queue keeps it. */
export interface Job extends JobRequest {
  id: string;
  state: JobState;
  /** The target it was given, once running. */
  target: string | null;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  /** The command's exit code, when it ended with one. */
  exitCode: number | null;
  /** Where its log is (a file's path, a URL), when its target keeps one. */
  log: string | null;
  /** Its run at its target's provider, once it started there (a target that runs it itself). */
  remote?: Remote;
  /** The newer job that replaced it (`replace`), when one did: it ended `canceled`. */
  replacedBy?: string;
  /** It only waited when its run or its agent went away, and ended `canceled` for that: its run may be finished (`Unfinished`). */
  cut?: true;
  /** Why it never ran, when its target couldn't start it. */
  why?: string;
  /**
   * How heavy it was, when its run could tell (docs/plan/running.md › CPU and memory). CPU is a share of the machine (0
   * to 1). `cpuP95`: the 95th percentile of its 2 s readings, none with fewer than 3 readings.
   */
  cpuP95?: number;
  /** Its CPU time over its whole run. */
  cpuAvg?: number;
  /** The most memory its processes held at once, in bytes. */
  peakRss?: number;
  /** How busy the machine was (0 to 1) while it waited, when the agent read it then. */
  waitLoad?: number;
}

/**
 * What a run says of its command when it ends: CPU as a share of the machine (0 to 1), memory in bytes. Each is null
 * when it wasn't measured (`cpuP95` with fewer than 3 readings).
 */
export interface Usage {
  cpuP95: number | null;
  cpuAvg: number | null;
  peakRss: number | null;
}

/**
 * How a started job is doing, as its target sees it. An end may say what the job produced (`result`): for a workflow
 * job, what its step runner wrote (`{ result, outputs }`). One whose provider took it may wait for a machine there
 * (`waits`), and be `refused` one: nothing of it ran, as when a start is refused.
 */
export type Status = { state: "running"; waits?: true } | { state: "refused"; why: StartRefused } | Ended;

/** How a job ended, as its target says it. */
export interface Ended {
  state: EndState;
  exitCode: number | null;
  result?: unknown;
}

/** How a job that a target ran itself ended, as its queue ends it: canceled when it was, whatever its target says. */
export interface EndThere extends Ended {
  replacedBy?: string;
  /** Why it never ran. */
  why?: string;
}

/** The pack of the files a job kept (`src/files.ts`), on this machine; or why it couldn't be brought here. */
export type Packed = { pack: string } | { why: string };

/** What a target says when it starts a job. */
export interface Started {
  /** Where the job's log will be, when the target keeps one. */
  log: string | null;
  /** Its run at the provider, for a target that runs it itself. */
  remote?: Remote;
}

/** What a target says of a start as it goes: while its provider isn't asked, that may be asked for another job. */
export interface StartTurn {
  /** It waits for something of the job's own (its commit, whose push is on its way). */
  waits(): void;
  /** That came: its provider is asked now. Throws when it may not be (it refused another meanwhile): the start ends so. */
  asks(): void;
}

/** What a target is told of a job to say whether it has room for it. */
export type Placed = Pick<Job, "id" | "weight" | "steps" | "repo" | "labels" | "onMachine">;

/**
 * A place a job can run: this machine, and later a cloud provider. Every target answers the same questions, so the
 * scheduler and the agent needn't know which one it is (docs/PLAN.md › Words).
 */
export interface Target {
  /** Its name, as jobs list it ("local"). */
  readonly name: string;
  /** Whether it could ever run `job`, with nothing else running on it. */
  fits(job: Omit<Placed, "id">): boolean;
  /**
   * Whether it has room for `job` now, while `running` (the jobs it was given that haven't ended) run on it. `ahead`:
   * the jobs that wait for it already, told only to a target of several machines (`severalMachines`).
   */
  hasRoom(job: Placed, running: readonly Placed[], ahead?: readonly Placed[]): boolean;
  /**
   * Whether `job` takes none of its room, and so isn't in its line: it passes the jobs that wait there, and holds up none
   * of them. `hasRoom` still says how many such jobs run at once.
   */
  apart?(job: Pick<Job, "weight">): boolean;
  /**
   * Whether its room is several machines', each its own: a job that waits for it holds back only those after it that
   * could take the same machine, as `hasRoom` says, not every one.
   */
  readonly severalMachines?: boolean;
  /** Whether it isn't there at all by this machine's settings, for now: the queue says it has no such target. */
  off?(): boolean;
  /** Whether a job's log is written to its file as it comes, rather than once it ended. */
  readonly liveLog?: boolean;
  /**
   * Whether it runs jobs itself (a provider's machines), rather than handing a slot to the run that asked (`local`):
   * then the queue starts its jobs, follows them (`status`) and keeps their logs (`logs`).
   */
  readonly runsJobs?: boolean;
  /** Whether it also runs the settings' commands (`Steps.command`), as the user's own machines do. */
  readonly runsCommands?: boolean;
  /** For a target of several machines, the most slots one of them has, when each has said: a heavier job never fits. */
  readonly mostSlots?: number | undefined;
  /** For a target of several machines, whether one of them can make a container for a job now. */
  readonly containers?: boolean;
  /** For a target of several machines, what each it knows has: its system, and its labels. */
  readonly machines?: readonly HasLabels[];
  /**
   * For the user's own machines, the labels of each that could run this job but for those it names. A target without it
   * is a cloud's, to which they are nothing.
   */
  labelsFor?(job: JobRequest): readonly (readonly string[])[];
  /** For the user's own machines, those that could run a job, by name, when none of them takes one now. */
  awaits?(job: Placed): readonly string[];
  /** For the user's other machines, those that could run a job, by name, there now or not. */
  able?(job: Placed): readonly string[];
  /** For the user's other machines, those that the user has rest: a job that only they could run waits for them. */
  paused?(): readonly string[];
  /** What it is called in a message, when its name isn't a word the project's settings may have used. */
  readonly called?: string;
  /** Why it won't run this job (one it can't run as it is: a commit not pushed), or nothing when it will. */
  refuses?(job: JobRequest): string | undefined;
  /** Why it can't run any job now (its login is missing), or nothing when it can: said at once, from what it checked last. */
  unavailable?(): string | undefined;
  /** What it is for the jobs of one repository (`Job.repo`), when it doesn't take every one's; and for one machine, when it is named. */
  forRepository?(
    repo: string,
    onMachine?: string,
  ): Pick<Target, "systems" | "mostSlots" | "containers" | "machines"> & {
    /** Why it can't run them now. */ unavailable?: string;
  };
  /** Checks again whether it can run jobs (`unavailable`): the agent asks now and then. */
  check?(): Promise<void>;
  /**
   * Deletes what it made for jobs that no one follows (its agent crashed as it was made, its provider couldn't be asked):
   * only the agent that serves asks, as it starts, after each check, and as it stops: then for `all` jobs, as one that
   * was starting has no one left to follow it, and it makes no more. Says every one that it couldn't delete.
   */
  tidy?(all?: boolean): Promise<void>;
  /**
   * The systems it runs (of `SYSTEMS`: `linux`, `macos`, `windows`), when not every one: a job's matrix entry goes where
   * its `runs-on` is run.
   */
  readonly systems?: readonly string[] | undefined;
  /** How many jobs it runs at once, when it runs them itself (its provider's limit, or its own): said, not obeyed. */
  readonly room?: number;
  /**
   * Its user's own limit, and its provider's, once known (`room` is the lower one); the sizes its account may have there,
   * and the one that its user chose.
   */
  readonly most?: number | undefined;
  readonly plan?: number | undefined;
  readonly sizes?: readonly string[] | undefined;
  readonly size?: string | undefined;
  /** Where its provider's key is (else its CLI's own sign-in is used). */
  readonly key?: KeyPlace | undefined;
  /**
   * Whose jobs a refusal of its provider holds for, when not for all of them: a repository's, where the account that owns
   * it pays for its jobs.
   */
  scope?(job: Placed): string | undefined;
  /**
   * Starts a job the scheduler gave it. For a target that runs it itself, says where (`remote`). One that may refuse it
   * (`StartRefused`), and waits for something of the job's before it asks its provider, says both (`turn`).
   */
  start(job: Job, turn?: StartTurn): Promise<Started>;
  /**
   * An agent before this one started this job there, and it is followed on from here (`status`): told before anything is
   * asked of it, and before `tidy`. A target without it can't: the job is `lost`, as the agent that knew it is gone.
   */
  follow?(job: Job): void;
  /** How a job it started is doing. A job it doesn't know is `lost`. */
  status(job: Job): Promise<Status>;
  /** A job's log so far, when it keeps one. */
  logs(job: Job): Promise<string | null>;
  /**
   * The files a job kept: nothing when it kept none, or when none are brought from this target. Asked once the job ended,
   * before `kept`, which lets go of them.
   */
  files?(job: Job): Packed | undefined;
  /** Stops a job it started (one with its `remote`, for a target that runs it itself). Its end comes back through `status`. */
  cancel(job: Job): Promise<void>;
  /**
   * Stops a job no one will follow any more (the agent stops, or starts again after a crash, and ends it `lost`), and
   * lets go of what it held there (a box): `status` is never asked again. `cancel` when it has none.
   */
  abandon?(job: Job): Promise<void>;
  /**
   * Takes away what a job that ended still has there (its box), once how it ended is kept, its log and its files too: an
   * agent that starts again needn't find it there. What fails is asked again, and the job runs until then.
   */
  clear?(job: Job): Promise<void>;
  /** A job's end is kept elsewhere: it is asked nothing more about it. */
  kept?(job: Pick<Job, "id">): void;
}

/** What the local agent does when the local target starts or cancels a job: the target itself runs nothing. */
export interface LocalHooks {
  /** Where the log of a job is, when it keeps one: its run writes the command's output there. */
  logOf?: (job: Job) => string | null;
  /** Hands the slot to the `towerline run` that asked for it, which then runs the command itself. */
  onStart?: (job: Job) => void | Promise<void>;
  /** Tells that run to stop. */
  onCancel?: (job: Job) => void | Promise<void>;
}

/** How many jobs that take no slot (weight 0) run at once on this machine, beside its slots. */
export const MOST_APART = 4;

/** What a job weighs anywhere but here, where one that takes no slot of this machine's counts as any other. */
export function weightAway({ weight }: Pick<Job, "weight">): number {
  return Math.max(1, weight);
}

const LOST: Status = { state: "lost", exitCode: null };

function slotCount(slots: number): number {
  if (!Number.isInteger(slots) || slots < 0)
    throw new RangeError("the local target's slots are a whole number, 0 or more");
  return slots;
}

/**
 * This machine. It only gives out slots: a local job runs where it was asked for, in that terminal, and the run says
 * how it ended (`ended`) (docs/plan/running.md › Local jobs run where they were asked for). A job that asked to keep
 * its log is given a file for it (`logOf`), which its run writes; the target itself never reads it.
 */
export class LocalTarget implements Target {
  readonly name: string;
  #slots: number;
  /** This machine's system. */
  readonly systems: readonly string[];
  /** The labels it has now. */
  readonly #labels: () => readonly string[];
  readonly #hooks: LocalHooks;
  readonly #runs = new Map<string, Status>();
  /** On a standby, the router's own machine: it is this target there, and away. What only it may run waits for it. */
  readonly away: Machine | undefined;

  constructor({
    name = "local",
    slots = 1,
    platform = process.platform,
    labels = () => [],
    away,
    ...hooks
  }: {
    name?: string;
    slots?: number;
    platform?: string;
    labels?: () => readonly string[];
    away?: Machine | undefined;
  } & LocalHooks = {}) {
    this.name = name;
    this.away = away;
    this.#slots = slotCount(away?.slots ?? slots);
    this.systems = away === undefined ? systemsOf(platform) : [away.system];
    this.#labels = away === undefined ? labels : () => away.labels;
    this.#hooks = hooks;
  }

  /** How many slots it has: how many weight-1 jobs run at once. */
  get slots(): number {
    return this.#slots;
  }

  /**
   * Gives it another number of slots. With fewer, what runs goes on: nothing more starts until there is room. Those of a
   * router that is away are its own to change.
   */
  resize(slots: number): void {
    const count = slotCount(slots);
    if (this.away === undefined) this.#slots = count;
  }

  /** The labels its user gave it (docs/plan/labels.md). */
  get labels(): readonly string[] {
    return this.#labels();
  }

  /** A job that needs what this machine doesn't have passes it over, as if it weren't there. */
  refuses(job: Pick<JobRequest, "labels">): string | undefined {
    const without = lacking(job.labels, this.labels);
    return without.length === 0 ? undefined : `this machine doesn't have ${labelsNamed(without)}`;
  }

  labelsFor(job: Pick<Job, "weight">): readonly (readonly string[])[] {
    return this.fits(job) ? [this.labels] : [];
  }

  /** With no slots, this machine only routes: it takes no job, and those that list other targets go there. */
  unavailable(): string | undefined {
    return this.slots === 0 ? NO_SLOTS : undefined;
  }

  /** A job that takes no slot runs beside them; with none at all, this machine runs no job. */
  apart(job: Pick<Job, "weight">): boolean {
    return job.weight === 0;
  }

  fits(job: Pick<Job, "weight">): boolean {
    return this.slots > 0 && job.weight <= this.slots;
  }

  awaits(job: Placed): readonly string[] {
    return this.away !== undefined && this.fits(job) ? [this.away.name] : [];
  }

  hasRoom(job: Pick<Job, "weight">, running: readonly Pick<Job, "weight">[]): boolean {
    if (this.away !== undefined) return false;
    if (this.apart(job)) return this.slots > 0 && running.filter((j) => this.apart(j)).length < MOST_APART;
    return running.reduce((used, j) => used + j.weight, 0) + job.weight <= this.slots;
  }

  /** Hands the slot to the run. When that fails, the job didn't start: the target forgets it and says why. */
  async start(job: Job): Promise<Started> {
    this.#runs.set(job.id, { state: "running" });
    try {
      await this.#hooks.onStart?.(job);
      return { log: this.#hooks.logOf?.(job) ?? null };
    } catch (error) {
      this.#runs.delete(job.id);
      throw error;
    }
  }

  async status(job: Job): Promise<Status> {
    return this.#runs.get(job.id) ?? LOST;
  }

  /** Says how a job it started ended: the run reported it, or its connection closed without saying (`lost`). */
  ended(job: Pick<Job, "id">, status: Exclude<Status, { state: "running" }>): void {
    if (this.#runs.get(job.id)?.state === "running") this.#runs.set(job.id, status);
  }

  /** Forgets a job that ended, once its end is kept elsewhere. */
  forget(job: Pick<Job, "id">): void {
    if (this.#runs.get(job.id)?.state !== "running") this.#runs.delete(job.id);
  }

  async logs(_job: Job): Promise<string | null> {
    return null;
  }

  async cancel(job: Job): Promise<void> {
    if (this.#runs.get(job.id)?.state === "running") await this.#hooks.onCancel?.(job);
  }
}

/**
 * This machine on a standby whose router asks it for jobs itself (docs/plan/cloud-router.md): what `local` is there, and `by` hands
 * its jobs to that one. Which it may run is known already, as on the router, where nothing asks whether `local` has the system of a job.
 */
export function handedBy(local: LocalTarget, by: Target): Target {
  const bare = <T extends Placed>(job: T): T => ({ ...job, steps: { spec: job.steps?.spec ?? {}, runsOn: [] } });
  return {
    ...{ name: local.name, systems: local.systems, runsJobs: true, runsCommands: true, liveLog: true },
    // One that it can't be given from here waits for the router itself, and holds up none that it can.
    severalMachines: true,
    refuses: (job) => local.refuses(job),
    unavailable: () => local.unavailable(),
    fits: (job) => local.fits(job),
    labelsFor: (job) => local.labelsFor(job),
    awaits: (job) => (by.awaits?.(bare(job)).length === 0 ? [] : local.awaits(job)),
    hasRoom: (job, running, ahead) => local.fits(job) && by.hasRoom(bare(job), running.map(bare), ahead?.map(bare)),
    start: (job, turn) => by.start(bare(job), turn),
    ...(by.follow === undefined ? {} : { follow: (job) => by.follow?.(job) }),
    status: (job) => by.status(job),
    logs: (job) => by.logs(job),
    cancel: (job) => by.cancel(job),
    abandon: async (job) => by.abandon?.(job),
    kept: (job) => by.kept?.(job),
  };
}

/** The systems a workflow's `runs-on` names, as Towerline says them. */
export const SYSTEMS = ["linux", "macos", "windows"] as const;

/** A platform's system (`process.platform`): none for one Towerline doesn't run on. */
export function systemsOf(platform: string): string[] {
  return platform === "darwin" ? ["macos"] : platform === "linux" ? ["linux"] : [];
}

/** How many locks a job may name. */
export const MAX_LOCKS = 16;

const LOCK_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,63}$/;

/** Why `name` can't be a lock's name, or nothing when it can. */
export function badLock(name: string): string | undefined {
  return LOCK_NAME.test(name)
    ? undefined
    : `a lock's name is 1 to 64 letters, digits and \`. _ - : / @ +\`, starting with a letter or a digit: not \`${name}\``;
}

/** The locks a job names, as it keeps them: sorted, each once. */
export function lockList(names: readonly string[]): string[] {
  return [...new Set(names)].sort();
}

/** The locks a job needs to run on a target: those it needs anywhere, then those of that target alone. */
export function locksAt(
  { locks = [], locksOn }: Pick<JobRequest, "locks" | "locksOn">,
  target: string | null | undefined,
): readonly string[] {
  const its = target != null && locksOn !== undefined && Object.hasOwn(locksOn, target) ? locksOn[target] : undefined;
  return its === undefined ? locks : [...locks, ...its.filter((lock) => !locks.includes(lock))];
}

/** Locks by target as a job keeps them: each target's sorted, each once, and none for a target that has none. */
export function locksByTarget(given: Readonly<Record<string, readonly string[]>>): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(given).flatMap(([target, locks]) => (locks.length === 0 ? [] : [[target, lockList(locks)]])),
  );
}

/** Whether a target takes a job: one that runs jobs itself, only a workflow job (with its `steps`). */
export function takes(
  target: Pick<Target, "runsJobs" | "runsCommands" | "refuses" | "unavailable">,
  job: JobRequest,
): boolean {
  return whyNot(target, job) === undefined;
}

/**
 * Why a target won't run a job now, or nothing when it will: a command where it runs workflow jobs only, what it says of
 * the job itself (`refuses`), or of itself (`unavailable`).
 */
export function whyNot(
  target: Pick<Target, "runsJobs" | "runsCommands" | "refuses" | "unavailable">,
  job: JobRequest,
): string | undefined {
  if (target.runsJobs === true && (job.steps === undefined || (job.steps.command && target.runsCommands !== true))) {
    return "it runs workflow jobs only (`towerline run --job`), not a command";
  }
  return target.refuses?.(job) ?? target.unavailable?.();
}

/** A start that a target ended before it began, as if canceled (its commit was never pushed): nothing ran. */
export class StartCanceled extends Error {}

/**
 * A start that a target refused, and that surely made nothing: its job goes back in the queue, for its next target or
 * for this one later (docs/plan/targets.md › A start that is refused). Never one whose answer was lost: that may have
 * started.
 */
export class StartRefused extends Error {
  /** How long its provider says to wait before the next, in ms, when it says. */
  readonly afterMs: number | undefined;
  /** Whether it ends by itself (no room, too many starts), rather than once someone does something (pays). */
  readonly ends: boolean;

  constructor(why: string, { afterMs, ends = true }: { afterMs?: number | undefined; ends?: boolean } = {}) {
    super(why);
    this.afterMs = afterMs;
    this.ends = ends;
  }
}

/**
 * A start that surely made nothing, and that no one refused: its job goes back in the queue, as what it was to run on isn't
 * to have it now.
 */
export class NotNow extends Error {}

/** Why a request can't be queued, or nothing when it can. */
export function invalid(request: JobRequest, targets: readonly Target[]): string | undefined {
  if (!request.project.trim()) return "a job needs a project";
  if (!request.name.trim()) return "a job needs a name";
  if (request.command.length === 0) return "a job needs a command";
  if (!Number.isInteger(request.weight) || request.weight < 0) return "a job's weight is a whole number, 0 or more";
  for (const name of [...(request.locks ?? []), ...Object.values(request.locksOn ?? {}).flat()]) {
    const why = badLock(name);
    if (why !== undefined) return why;
  }
  for (const target of [undefined, ...Object.keys(request.locksOn ?? {})]) {
    if (new Set(locksAt(request, target)).size > MAX_LOCKS) return `a job names at most ${MAX_LOCKS} locks`;
  }
  const wrong = labelsProblem(request.labels ?? []);
  if (wrong !== undefined) return wrong;
  if (request.targets.length === 0) return "a job needs at least one target";
  if (new Set(request.targets).size !== request.targets.length) return "a job lists a target twice";
  for (const name of request.targets) {
    if (!targets.some((t) => t.name === name)) return `no target is called \`${name}\``;
  }
  // A command is its run's to run, here; a target may refuse a job, or run none now: one of its targets must take it.
  const takers = request.targets.filter((name) => takes(targets.find((t) => t.name === name) as Target, request));
  if (takers.length === 0) {
    // The first says why; for a workflow job, one elsewhere before a machine that runs none by its settings.
    const listed = request.targets.map((name) => targets.find((t) => t.name === name) as Target);
    const elsewhere = request.steps === undefined ? undefined : listed.find((t) => t.runsJobs === true);
    const first = elsewhere ?? (listed[0] as Target);
    return first.called === undefined
      ? `\`${first.name}\` doesn't take it: ${whyNot(first, request)}`
      : `${first.called} can't take it: ${whyNot(first, request)}`;
  }
  if (!takers.some((name) => targets.find((t) => t.name === name)?.fits(request))) {
    return `no target it lists has room for a job of weight ${request.weight}`;
  }
  return undefined;
}
