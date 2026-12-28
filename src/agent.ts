import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { NO_ADDRESS, ownAddresses } from "./address.ts";
import {
  type AgentInfo,
  API,
  type CommitHere,
  type Event,
  type FullAt,
  type Leaving,
  parseEnd,
  parseRequest,
  parseStop,
  type RunBefore,
  type ServiceName,
} from "./api.ts";
import { keepBack, readBack } from "./back.ts";
import { Beats, type BeatsOptions, heardOf, type RouterView, standsForOf, whyNotLent } from "./beats.ts";
import { mirrorCommits } from "./boxes.ts";
import { gitWith } from "./checkout.ts";
import { runsAgain } from "./click.ts";
import { selfCommand } from "./client.ts";
import { sentKeys } from "./cloudflare/made.ts";
import { OnPage, type OnPageOptions } from "./cloudflare/onpage.ts";
import { removeKilled } from "./cloudflare/setup.ts";
import { removeLeft } from "./cloudflare/wrangler.ts";
import { CHECK_MS, type CloudChange, type CloudSettings, sizeText, TARGETS_VAR } from "./clouds.ts";
import { type CodeHost, hostOf as codeHostOf, PullRequests } from "./codehost.ts";
import { Coming, parseRunNow, parseRunToCome, type RunToCome } from "./coming.ts";
import { BadChange, type Config, changeConfig, changeStatus, readConfig, Stranded } from "./config.ts";
import { aboutNow, type ConfigChanged, configView, joining, type Waiting } from "./configure.ts";
import { noContainersHere, SWEEP_MS, sweepHere } from "./container.ts";
import { isCopy, keepWhere } from "./copy.ts";
import { type Dashboard, logPart, startDashboard } from "./dashboard.ts";
import { execWith } from "./exec.ts";
import { HeardRepositories } from "./heard.ts";
import { MIN_USUAL, USUAL_MS } from "./history.ts";
import { Hosted, placesOf } from "./hosted.ts";
import { Hosting, type HostingOptions } from "./hosting.ts";
import { keysOf, type ProviderKey, withoutKeys } from "./keys.ts";
import { labelList, labelsProblem } from "./labels.ts";
import { saidIn } from "./link.ts";
import { takeLock } from "./lock.ts";
import { ownKept, pruneLogs } from "./logs.ts";
import { parseLook, Standing } from "./look.ts";
import { MachineTarget, type MachineTargetOptions } from "./machine.ts";
import { type MachineChange, type MachinesView, machineName } from "./machines.ts";
import { Made } from "./made.ts";
import { ITS_STANDBY, type Job, type JobState, locksAt, type Placed, STATES, type Target } from "./model.ts";
import { type Adding, Network } from "./network.ts";
import { inodeOf, ownFolder, paths, socketTooLong } from "./paths.ts";
import { printable } from "./printable.ts";
import { identity } from "./program.ts";
import { answerPushed, ITS_ROUTER, PushedJobs, readPushed } from "./pushed.ts";
import { cloneOf, type Push, Pushes, type PushesOptions, parsePush } from "./pushes.ts";
import { NotYours, Queue, Refused } from "./queue.ts";
import type { RefusalTimes } from "./refusals.ts";
import { Reporter } from "./report.ts";
import { eachOnce, repositoriesOf } from "./repositories.ts";
import { roleOf } from "./role.ts";
import { CLOUD_NAMES, cloudTargetNames, LOCAL, MACHINE } from "./routing.ts";
import { KEY_NAMES, type Keys, type KeysHere, type KeyView, keyProblem, noneSaved } from "./savedkeys.ts";
import { Saving } from "./saving.ts";
import { Upgrader, type UpgraderOptions } from "./selfupgrade.ts";
import { commitFiles, readSettings, watchedBy } from "./settings.ts";
import { signInsHere } from "./signins.ts";
import { readStandsFor } from "./standby.ts";
import { parseChange, StandbyChanges, type StandbyChangesOptions } from "./standbychanges.ts";
import { StandbyJobs } from "./standbyjobs.ts";
import { Reads, STANDBY_REPORT_MS, StandbyLink, type StandbyLinkOptions } from "./standbylink.ts";
import { BETWEEN_MS, StandbyMachines, type StandbyMachinesOptions } from "./standbymachines.ts";
import { lends, pauses, readStarter } from "./starterfile.ts";
import { MoveRefused, type OpenRun, Store } from "./store.ts";
import { Strangers } from "./strangers.ts";
import { realSystem } from "./system.ts";
import { type GivenBack, keepTold, readTold, setOf, takeBack as takeIn } from "./takeback.ts";
import { TIDY_MS, Tidier } from "./tidy.ts";
import { ToldSelf } from "./toldstandby.ts";
import { NoMore, Unfinished } from "./unfinished.ts";
import { MachineLoad } from "./usage.ts";
import { VERSION } from "./version.ts";
import {
  type BackJobs,
  backInOrder,
  backOf,
  type LsBack,
  type LsStandby,
  lsStandby,
  lsView,
  placeOf,
  type SaidWait,
  sayWaits,
} from "./views.ts";
import {
  fetchCommit,
  headOf,
  type Listed,
  lastLine,
  readSeen,
  startCommand,
  WATCH_MS,
  Watcher,
  type WatcherOptions,
} from "./watch.ts";
import { clearRuns, Worker, type WorkerOptions } from "./worker.ts";

/** How many lines of what was said of its standby are kept for the page. */
const SAID_MOST = 50;

/** How long a stopping agent waits for the pull request lookups still going. */
const LOOKUP_GRACE_MS = 2000;

/** Another agent holds Towerline's folder. */
export class AlreadyRunning extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AlreadyRunning";
  }
}

export interface AgentOptions {
  /** Towerline's folder (`folder()`). */
  dir: string;
  /** The local target's slots; by default, what `config.json` in the folder says (`readConfig`). */
  slots?: number;
  /**
   * How often a waiting or running job's stream says it's alive, in milliseconds. Keep it well under the time a
   * client gives up on a silent stream: Bun's `fetch` does after about 5 minutes of silence (heartbeats keep a stream
   * open for as long as the job runs).
   */
  heartbeatMs?: number;
  /** The service that started it: it says so (`AgentInfo.service`). */
  service?: ServiceName | undefined;
  /** The program to watch for an upgrade (`Watch`); none by default. */
  watch?: Watch;
  /** How often it looks whether its folder is still there, in milliseconds. */
  folderMs?: number;
  /** How often a leaving agent looks whether nothing runs or waits, in milliseconds. */
  checkMs?: number;
  /** How long after it starts a run from before may take to say itself again: until then it may go on, in milliseconds. */
  runsMs?: number;
  /** How long a background run that was cut short may still be this agent's shutdown, in milliseconds (`CUT_MS`). */
  leaveMs?: number;
  /** How long it tries to take the folder's lock (`LOCK_MS`). */
  lockMs?: number;
  /** How it finds the pull request of a job's branch, when its run didn't say one (its code host, by default). */
  pullRequests?: PullRequests;
  /** The code host of a repository, for the jobs that report their status (`hostOf`, by default). */
  hostOf?: (repo: string) => CodeHost | undefined;
  /** The dashboard's port, once asked for: any free one by default. */
  dashboardPort?: number;
  /** Its targets besides this machine's (`local`): each runs its jobs itself. None by default. */
  targets?: readonly Target[];
  /** What its settings say of those clouds, when they go by them: a change to `config.json` then counts at once. */
  clouds?: CloudSettings | undefined;
  /** The providers' keys saved here (`towerline keys`): it keeps none without it, as a standby, whose folder is lost. */
  keys?: Keys | undefined;
  /** What waits for a copy to be kept elsewhere (`Saving`), when its targets wait for it too: only a standby has one. */
  saving?: Saving | undefined;
  /** How long a standby's look waits for something new, in milliseconds. */
  lookMs?: number;
  /** How often the jobs those targets run are asked after, in milliseconds. */
  followMs?: number;
  /** How often those targets are asked whether they can run jobs, in milliseconds. */
  checkTargetsMs?: number;
  /** How long a target that refused a start takes no job, and how long a job waits for such ones. */
  refusals?: RefusalTimes;
  /**
   * The watched branches (`watch:` in a project's settings): how to start Towerline again, for the runs of their new
   * commits, and how often their heads are asked after (`WATCH_MS`). None watched without it.
   */
  branches?: Pick<WatcherOptions, "self" | "env" | "git" | "start" | "folders" | "watched"> & { everyMs?: number };
  /** This machine's name in the list of machines (its host's, by default), and its times, for tests. */
  network?: {
    name?: string;
    addresses?: () => Promise<string[]>;
    /** What Tailscale calls it (`tailscaleName`). */
    onTailscale?: (own: string) => Promise<string | undefined>;
    /** Which network it is on (`gatewayOf`). */
    gateway?: () => Promise<string | undefined>;
    holdMs?: number;
    retryMs?: number;
    listenAgainMs?: number;
  };
  /** How to start Towerline again (`selfCommand`), and its environment: for the jobs it runs for its router. */
  self?: readonly string[];
  env?: Readonly<Record<string, string | undefined>>;
  /** The times of the jobs on other machines, for tests: as their router gives them, and as their runner runs them. */
  machineTimes?: Pick<MachineTargetOptions, "pushWaitMs" | "pushPollMs" | "takeMs" | "noTakerMs" | "lostMs">;
  /** How the dashboard's set-up of a standby on Cloudflare runs its programs, and what it asks, for tests. */
  cloudflare?: { exec?: OnPageOptions["sys"]["exec"] } & Pick<OnPageOptions, "options">;
  /** The clock by which a router says that it is there, and how often a change of its standby looks how it goes, for tests. */
  starterTimes?: Pick<BeatsOptions, "now" | "pace">;
  changeTimes?: StandbyChangesOptions["options"];
  /** Each cloud's key as it is now, for the standby that this machine hosts; and how that one is hosted, for tests. */
  keyOf?: ((cloud: string) => ProviderKey) | undefined;
  hosting?: Partial<HostingOptions>;
  /** How long a push's commit is waited for, and how often it is looked for. */
  pushTimes?: Pick<PushesOptions, "arrivesMs" | "lookMs">;
  /** Why it can make no container for a job now, or nothing when it can. */
  canContain?: typeof noContainersHere;
  /** How it removes the containers killed runs left, and how often it looks for them, in milliseconds. */
  sweepContainers?: typeof sweepHere;
  sweepMs?: number;
  /** How often it looks for the checkouts of folders that are gone, in milliseconds (`TIDY_MS`). */
  tidyMs?: number;
  /** How often it looks whether its router has another version, in milliseconds, and how it gets it: for tests. */
  upgrades?: { everyMs?: number } & Pick<UpgraderOptions, "own" | "fetch" | "kind" | "retryMs">;
  workerTimes?: Pick<WorkerOptions, "reportMs" | "aloneMs" | "limitMs" | "graceMs" | "freeBytes">;
  /** The same for a machine that asks its router's standby, and for that one: `pace` is how many times faster it asks. */
  standbyTimes?: Pick<StandbyMachinesOptions, "thereMs" | "holdMs"> & Pick<StandbyLinkOptions, "pace">;
}

/**
 * The agent's own program, watched for a change on disk (an upgrade replaced it, or moved the link to it). When it
 * changed and the program there says another version, the agent restarts into it once nothing runs or waits.
 */
export interface Watch {
  /** The program's path: the one it is started again with (`selfCommand`), Homebrew's `opt` link for instance. */
  program: string;
  /** How often to look, in milliseconds. */
  everyMs?: number;
  /** The version the program there says, or nothing when it doesn't run (`programVersion`). */
  version?: (program: string) => Promise<string | undefined>;
  /** How many looks a changed program that doesn't run is asked again on, before it is left alone (`UPGRADE_TRIES`). */
  tries?: number;
}

/**
 * How many looks (30 s apart: 5 minutes) a changed program that doesn't run is asked its version on: one still being
 * installed, or that macOS is still checking on its first start, runs a moment later.
 */
export const UPGRADE_TRIES = 10;

/** How a leaving agent leaves: to be started again (an upgrade, `agent restart`) or not (`agent install`). */
export interface Left {
  restart: boolean;
  /** Its folder isn't there any more: no one asked it to leave, and none could. */
  gone?: true;
}

/** A running agent. */
export interface Agent {
  socket: string;
  queue: Queue;
  /** The jobs from before it started that it ended (`Store.abandon`). */
  abandoned: Job[];
  /**
   * Resolves once the agent decided to leave (`Leaving`): nothing runs or waits, and it takes no job any more. Its
   * process stops it then (`stop`), and exits.
   */
  left: Promise<Left>;
  /** Takes in what its standby did while it was away, and goes on with what is left of it. Fails with nothing taken. */
  takeBack(given: GivenBack, since?: number): Promise<void>;
  /** Stops serving, ends the runs still connected, and lets go of the folder. */
  stop(): Promise<void>;
}

/** The version `program --version` says, or nothing when it doesn't run, or doesn't say one, within `timeoutMs`. */
export async function programVersion(program: string, timeoutMs = 5000): Promise<string | undefined> {
  try {
    const proc = Bun.spawn([program, "--version"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: timeoutMs,
    });
    // Its end first: a program stopped for its time may leave a child holding its output open.
    if ((await proc.exited) !== 0) return undefined;
    const version = (await new Response(proc.stdout).text()).trim();
    return /^\d+\.\d+\.\d+\S*$/.test(version) ? version : undefined;
  } catch {
    return undefined;
  }
}

/**
 * How long an agent tries to take the lock. Two that start at the same moment (each run whose agent went away starts one)
 * each find the other taking it, and with one try both would leave: tried again, one has it.
 */
const LOCK_MS = 250;

/**
 * Starts the agent on Towerline's folder: the one process that owns the queue (docs/plan/agent.md › The local agent).
 */
export function startAgent({
  dir,
  slots,
  heartbeatMs = 15_000,
  service,
  watch,
  folderMs = 30_000,
  checkMs = 250,
  runsMs = 15_000,
  leaveMs,
  lockMs = LOCK_MS,
  pullRequests = new PullRequests(),
  hostOf,
  dashboardPort = 0,
  targets,
  clouds,
  keys,
  saving: given,
  lookMs,
  followMs,
  checkTargetsMs,
  refusals,
  branches,
  network: { name = machineName(hostname()), addresses = ownAddresses, ...networkTimes } = {},
  self = selfCommand(),
  env = process.env,
  machineTimes = {},
  workerTimes = {},
  standbyTimes: { pace, ...standbyTimes } = {},
  pushTimes = {},
  starterTimes = {},
  changeTimes,
  keyOf = keysOf(env, dir),
  hosting: hostingAs = {},
  cloudflare = {},
  sweepContainers = sweepHere,
  canContain = noContainersHere,
  sweepMs = SWEEP_MS,
  upgrades = {},
  tidyMs = TIDY_MS,
}: AgentOptions): Agent {
  const p = paths(dir);
  const tooLong = socketTooLong(p.socket);
  if (tooLong !== undefined) throw new Error(tooLong);
  ownFolder(p);
  const lock = takeLock(p.lock, lockMs, "the agent's", "no agent runs");
  // Another agent serves the folder: that is all a second one needs to know, whatever the configuration says now.
  if (lock === undefined) throw new AlreadyRunning(`an agent already serves \`${p.dir}\``);
  const held = inodeOf(p.lock);
  // Whether the folder is the one it serves still, by the lock it holds there. Deleted, or moved, no one finds this agent
  // at its path; made again, it may be another's.
  const here = () => {
    try {
      return inodeOf(p.lock) === held;
    } catch (error) {
      return !["ENOENT", "ENOTDIR"].includes((error as { code?: string }).code ?? "");
    }
  };
  let store: Store | undefined;
  try {
    // Only for what is said of an agent that doesn't answer: without it, it says no pid.
    try {
      writeFileSync(p.pid, `${process.pid}\n`, { mode: 0o600 });
    } catch {}
    // A configuration it can't follow, and the agent doesn't start: it lets go of the lock (below) and says why.
    const config: Config = slots === undefined ? readConfig(p) : { slots, slotsFrom: "option" };
    // A socket left by an agent that ended without removing it: only the lock's holder may remove it.
    rmSync(p.socket, { force: true });
    // A logs folder it can't use costs the logs, not the queue: jobs run, without one.
    let logs: string | undefined = p.logs;
    try {
      ownKept(p.logs);
    } catch (error) {
      console.error(`towerline agent: no job keeps a log: ${(error as Error).message}`);
      logs = undefined;
    }
    store = new Store(p.state);
    // The agent a copy is from may run still, and follow its jobs. What that one asked a provider for is left to it first,
    // whether or not its target is on here: were it kept, this one would delete it, so it doesn't start then.
    const inode = inodeOf(p.state);
    const copy = isCopy(store.keptIn(), inode, p.mark);
    const computers = new Made(p.celesto);
    const asked = computers.all().length;
    if (copy) computers.forgetAll();
    // The router it stands in for, on a standby: that one's machines are its own then, all of them away.
    const standsFor = readStandsFor(p.standby);
    // It does nothing outside before that is saved elsewhere: its folder may be lost at any time.
    const saving = standsFor === undefined ? undefined : (given ?? new Saving());
    const saved = saving === undefined ? {} : { saved: () => saving.saved() };
    // How busy the machine is, kept for the jobs that wait: read from here, on a timer once the start can't fail.
    const load = new MachineLoad();
    const say = (line: string) => console.error(`towerline agent: ${line}`);
    // The other machines that run its jobs: there while this one listens for them (`network`, below).
    const theirs =
      standsFor === undefined
        ? undefined
        : new StandbyMachines({ standsFor, onGone: () => queue.look(), ...standbyTimes });
    const awayFor = standsFor === undefined ? {} : { away: (job: Job) => queue.away([job]).get(job.id) };
    /** What gives machines the jobs of a target of the queue. */
    const givesTo = (
      target: string,
      its: Pick<MachineTargetOptions, "machines" | "listening" | "away" | "betweenMs">,
    ) =>
      new MachineTarget({
        ...its,
        ahead: (job) => {
          const all = queue.list("queued", "running");
          const before = all.slice(
            0,
            Math.max(
              0,
              all.findIndex((other) => other.id === job.id),
            ),
          );
          return before.filter((other) => other.state === "queued" && other.targets.includes(target));
        },
        commits: mirrorCommits(p.mirrors, gitWith(env), () => network.machines().some((m) => m.projects !== null)),
        version: VERSION,
        onRoom: () => queue.look(),
        onRenamed: (from, to) => (store as Store).renamed(from, to),
        onRemoved: (name) => queue.removed(name),
        onEnd: (id) =>
          void queue
            .ended(id)
            .catch((error: unknown) => say(`couldn't keep the end of job \`${id}\`: ${String(error)}`)),
        say,
        ...machineTimes,
      });
    const away = theirs &&
      standsFor && {
        router: standsFor.router.name,
        gives: (name: string, job: Placed) => theirs.gives(name, job),
      };
    const others: MachineTarget = givesTo(MACHINE, {
      machines: () => theirs?.views() ?? network.machines(),
      listening: () => (standsFor === undefined ? network.listening() : { on: standsFor.machines.length > 0 }),
      ...(away === undefined ? {} : { away, betweenMs: BETWEEN_MS }),
    });
    // The router itself, while it has this standby route for it: what `local` is here.
    const routers =
      theirs === undefined || away === undefined || standsFor?.router.asks === undefined
        ? undefined
        : givesTo(LOCAL, {
            machines: () => theirs.router(),
            listening: () => ({ on: true }),
            away: { ...away, locks: (job) => locksAt(job, LOCAL) },
            betweenMs: BETWEEN_MS,
          });
    const queue: Queue = new Queue(store, {
      slots: config.slots,
      away: standsFor?.router,
      hands: routers,
      ...saved,
      load: (from, to) => load.mean(from, to),
      labels: () => network.labels,
      ...(logs === undefined ? {} : { logs }),
      files: p.files,
      targets: [others, ...(targets ?? [])],
      ...(followMs === undefined ? {} : { followMs }),
      ...(leaveMs === undefined ? {} : { leaveMs }),
      ...(checkTargetsMs === undefined ? {} : { checkMs: checkTargetsMs }),
      ...(refusals === undefined ? {} : { refusals }),
    });
    // The jobs that report their status: posted as they change, from the jobs this start ends on.
    const reporter = new Reporter({
      store,
      ...(hostOf === undefined ? {} : { hostOf }),
      cancel: (id) =>
        queue.cancel(id).catch((error: unknown) => {
          console.error(`towerline agent: couldn't cancel job \`${id}\`: ${String(error)}`);
        }),
      ...awayFor,
      ...saved,
      hands: standsFor !== undefined,
    });
    let lookAtBranches = () => {};
    /** What there is to say of the branches it watches: nothing, until it watches any. */
    let routerView = async (_ask: boolean): Promise<RouterView> => ({
      ...{ schema: 1, takes: standing?.takes !== false, standby: null, keys: null, hears: [], missing: [], places: [] },
    });
    /** What was said of its standby lately, for its page. */
    const saidOfStandby: { at: number; line: string }[] = [];
    const sayOfStandby = (line: string) => {
      say(line);
      saidOfStandby.push({ at: Date.now(), line });
      if (saidOfStandby.length > SAID_MOST) saidOfStandby.shift();
    };
    /** Its standby on Cloudflare, as the dashboard sets it up and changes it. */
    let onPage: OnPage | undefined;
    /** What changes which standby there is: only where there can be one. */
    let changes: StandbyChanges | undefined;
    /** The same for a page, which asks each few seconds: the projects as they were last read. */
    let standbyPage = async (): Promise<RouterView | undefined> => undefined;
    const standing =
      standsFor === undefined || saving === undefined
        ? undefined
        : new Standing({
            ...{ standsFor, saving, store, queue, paths: p, onTakes: () => lookAtBranches() },
            ...{ busy: () => reporter.busy, starting: () => watcher?.passing === true },
            ...(lookMs === undefined ? {} : { waitMs: lookMs }),
          });
    /** On a router: what asks its own standby for jobs, while that one has its pushes and this machine goes on running some. */
    let ownStandby: StandbyLink | undefined;
    /** What this machine runs, or can, changed: whoever gives it jobs hears that at once. */
    const changed = () => {
      network.changed();
      ownStandby?.changed();
    };
    const isBusy = () => network.busy || (ownStandby?.work.jobs.length ?? 0) > 0;
    store.onChange = (job) => {
      reporter.changed(job);
      standing?.changed(job);
      // Its router hears what it runs, and how many slots are free, as that changes: once this change is over.
      queueMicrotask(() => changed());
    };
    let routed = config.router;
    // What its runners push: run as its own, without the providers' keys, as for the watched branches.
    const pushes = new Pushes({
      folder: p.pushed,
      self,
      env: { ...withoutKeys(dir, env), TOWERLINE_HOME: dir },
      git: gitWith(env),
      say,
      ...pushTimes,
    });
    let leaving: (Leaving & Left) | undefined;
    let stopping = false;
    // Whether it can make a container for a job of its router's, as it says with each ask.
    let containers: { why?: string } | undefined;
    const lookAtContainers = async () => {
      const asks = routed;
      if (asks === undefined) return;
      let why: string | undefined;
      try {
        why = await canContain(env);
      } catch (error) {
        why = (error as Error).message;
      }
      // Another router's by now: its own look says it.
      if (routed !== asks) return;
      const could = containers !== undefined && containers.why === undefined;
      containers = why === undefined ? {} : { why };
      if (could !== (why === undefined)) changed();
    };
    let upgrader: Upgrader | undefined;
    let lookAtRouter = () => {};
    const about = (may: (repo: string | undefined) => boolean = () => true) => {
      const running = queue.list("running").filter((job) => job.target === queue.local.name);
      return aboutNow({
        slots: queue.local.slots,
        used: running.reduce((used, job) => used + job.weight, 0),
        running: running.filter(({ repo }) => may(repo)).map(({ project, name }) => ({ project, name })),
        ...(containers !== undefined && containers.why === undefined ? { containers: true } : {}),
        ...(network.asksStandby ? { standby: true } : {}),
        ...(upgrader?.state === undefined ? {} : { upgrade: upgrader.state }),
      });
    };
    /** What runs the jobs that another gives this machine: each takes its turn in its own queue. */
    const works = (its: Pick<WorkerOptions, "runs" | "router" | "name" | "giver" | "reportMs">) =>
      new Worker({
        ...{ dir: p.dir, queue, self, env, say },
        from: () => network.routerName() ?? "",
        slots: () => queue.local.slots,
        onIdle: () => changed(),
        ...its,
        ...workerTimes,
      });
    /** The slots that are free for what others give this machine, beside its own jobs. */
    const freeHere = ({ weight, weightOver }: Pick<Worker, "weight" | "weightOver">) => {
      // It stops once nothing runs: no room, whatever of its router's ends.
      if (stopping || leaving !== undefined) return -weight;
      const here = queue
        .list("queued", "running")
        .filter((job) =>
          job.target === null
            ? job.targets.includes(LOCAL) && queue.local.refuses(job) === undefined
            : job.target === LOCAL,
        );
      return queue.local.slots - here.reduce((sum, job) => sum + job.weight, 0) - weightOver;
    };
    /** What asks a standby for jobs: its router's, or its own while that one has its pushes. */
    const asksOf = (
      {
        labels,
        isRouter = false,
        ...its
      }: Pick<StandbyLinkOptions, "told" | "isLeft" | "free"> & {
        labels: () => readonly string[];
        isRouter?: boolean;
      },
      worker: Pick<WorkerOptions, "name"> & Partial<Pick<WorkerOptions, "from" | "target">>,
    ) => {
      // Neither git nor ssh asks anyone: an agent may run in an open terminal.
      const git = gitWith({ ...env, GIT_TERMINAL_PROMPT: "0", SSH_ASKPASS: "false", SSH_ASKPASS_REQUIRE: "force" });
      const here = () => {
        const { system, arch } = about();
        return { system, arch, labels: labels(), isRouter };
      };
      return new StandbyLink({
        ...its,
        ...{ about, say, reads: new Reads(git, p.standbyRuns) },
        own: { git, commits: mirrorCommits(p.mirrors, git), env, here },
        worker: (router) =>
          works({ runs: p.standbyRuns, router, giver: "the standby", reportMs: STANDBY_REPORT_MS, ...worker }),
        ...(pace === undefined ? {} : { pace }),
      });
    };
    // What whoever pushed a job may ask of it: a machine of this router's, or the router of this standby.
    const pushed = new PushedJobs({
      queue,
      logs: p.logs,
      runs: () => toCome(),
      waiting: (who) => pushes.of(who),
      usual: (jobs) => usualOfRepos(queue, jobs, Date.now()),
      commit: (commit) => commitHere(commit, false),
    });
    /** On a router: what asks its standby of the jobs there. */
    let standbyJobs: StandbyJobs | undefined;
    // Which of its machines hosts its standby, on a router, and the one that this machine hosts for its own: none on a standby.
    const isAgent = standsFor === undefined;
    const hosted = isAgent ? new Hosted({ p, say: sayOfStandby, changed: () => beats?.soon() }) : undefined;
    const hosting = isAgent
      ? new Hosting({
          ...{ folder: p.hosting, version: VERSION, self, say, strangers: new Strangers(say) },
          signIns: () => signInsHere({ env, keyOf, say, exec: execWith(env.PATH) }),
          changed: () => changed(),
          ...hostingAs,
        })
      : undefined;
    // The other machines: those that run its jobs, or the router it runs jobs for.
    const network: Network = new Network({
      paths: p,
      name,
      about,
      say,
      work: others,
      free: freeHere,
      push: (name, by, push) => {
        if (stopping || leaving?.why === "asked") return false;
        pushes.take(name, by, push);
        return true;
      },
      pushed,
      ofStandby: (path, body, ms) => standbyJobs?.ask(path, body, ms) ?? Promise.resolve(undefined),
      worker: (router, name) => works({ runs: p.runs, router, name }),
      asking: ({ name, ...its }) => asksOf(its, { name }),
      standby: () => (beats === undefined ? "unknown" : beats.there),
      ...(hosted === undefined ? {} : { hosted }),
      ...(hosting === undefined ? {} : { hosting }),
      addresses,
      // Its home address changed on the same network: as `config set listen` with the new one.
      follow: (listen) => configure({ listen }),
      onLabels: () => queue.look(),
      ...networkTimes,
    });
    clearRuns(p.runs, say);
    clearRuns(p.standbyRuns, say);
    if (copy) reporter.leave();
    const abandoned = queue.recover({ copy });
    if (copy) {
      say(
        `\`${p.state}\` is a copy: the jobs that hadn't ended in it (${abandoned.length}) are ended here only. Their statuses on their commits, and what runs them on other machines${asked === 0 ? "" : ` (${asked} on Celesto)`}, are left to the agent it is from`,
      );
    }
    const goesOn = queue.list("running");
    if (goesOn.length > 0) {
      say(
        `follows on ${goesOn.length === 1 ? "a job that runs" : `${goesOn.length} jobs that run`} on a cloud: ${goesOn.map((job) => job.id).join(", ")}`,
      );
    }
    keepWhere(store, inode, p.mark, say);
    reporter.sweep();
    // The jobs that ended too long ago, and what setting up a standby left: now and once a day, as a service's agent runs for weeks.
    const prune = (starts = false) => {
      try {
        // What the agent before this one was sending as it was killed, a moment ago maybe, has its user's keys.
        if (starts) removeKilled(p);
        else removeLeft(p.dir);
      } catch (error) {
        console.error(`towerline agent: what setting up a standby left wasn't deleted: ${(error as Error).message}`);
      }
      try {
        queue.prune(Date.now() - KEEP_MS);
      } catch (error) {
        console.error(`towerline agent: couldn't delete the jobs that ended 60 days ago: ${(error as Error).message}`);
      }
    };
    prune(true);
    let pruning: ReturnType<typeof setInterval> | undefined;
    // No job runs here now, but the run of one found running may: its command may write its log still.
    if (logs !== undefined) {
      const inUse = new Set([...abandoned, ...goesOn].flatMap((job) => (job.log === null ? [] : [job.log])));
      try {
        pruneLogs(logs, inUse, () => queue.failures(), { back: () => queue.givenBack() });
      } catch (error) {
        console.error(`towerline agent: old logs weren't pruned: ${(error as Error).message}`);
      }
    }
    queue.pruneFiles(abandoned.map((job) => job.id));
    const startedAt = Date.now();
    // The runs from before have had the time to say themselves again: who waited for these in a terminal is gone.
    const unheld = setTimeout(() => queue.unheld(), runsMs);
    unheld.unref?.();
    /** What there is of a commit here (`Context.commit`). */
    const commitHere = (commit: string, results: boolean): CommitHere => {
      const its = store as Store;
      // A run says itself again to an agent that started since: until it had the time to, it may go on.
      const early = Date.now() - startedAt < runsMs;
      const jobs = its.jobsOf(commit);
      // A router that gave it one of them knows more: the rest of the commit's jobs, and how these end there.
      const given = jobs.findLast((job) => job.given !== undefined && job.given !== ITS_STANDBY)?.given;
      const took = its.routerOf(commit);
      const own = jobs.filter((job) => job.given === undefined);
      const runs = its.runsOf(commit).map(({ endedAt, results: gave, ...run }) => ({
        ...run,
        ...(results ? { results: gave } : {}),
        going: coming.has(run.id) || (endedAt === null && (early || unfinished.has(run.id))),
      }));
      const going = new Set(runs.filter((run) => run.going).map((run) => run.id));
      // Nothing of it ran here: its standby may have it, for as long as there is one.
      const standby =
        (took ?? given ?? routed) === undefined && runs.length + own.length === 0 ? standbyJobs?.who : undefined;
      return {
        startedAt,
        // One that only waited as its run was cut short didn't end: that run is to queue it again.
        jobs: own.filter((job) => !(job.cut === true && going.has(job.run ?? ""))),
        runs,
        fetching: pushes.has(commit),
        router: took ?? given ?? standby ?? null,
        pushed: took !== undefined || standby !== undefined,
        ...(standby === undefined ? {} : { standby: true }),
      };
    };
    let { slotsFrom } = config;
    const streams = new Set<() => void>();
    // On a standby, one that ended and isn't over is looked at from then on: one that rests is over once a newer run has its
    // jobs, and any other is gone on with. As it stops, that is the next one's to do.
    const onCut = (run: string, rests: boolean) => {
      if (stopping) return;
      unfinished.add([run], !rests);
      clearTimeout(finishing);
      finishing = setTimeout(finish, runsMs / 3);
      finishing.unref?.();
    };
    const coming = new Coming(store, leaveMs, standsFor === undefined ? undefined : onCut);
    // The runs an agent before this one had, and whose process may be gone: in a copy, they are the other agent's.
    if (copy) for (const { id } of store.openRuns()) store.runEnded(id);
    const unfinished = new Unfinished({
      store,
      coming,
      folder: p.going,
      // On a standby they wait for its router, however long that is away.
      ...(standsFor === undefined ? {} : { mostMs: Number.POSITIVE_INFINITY }),
      ...awayFor,
      start: async (id) => {
        const [its] = (store as Store).openRuns(id);
        if (its?.repo !== undefined) {
          const { root } = its.how;
          // One that a standby gave back may be of a commit that this machine never saw. One of a push that no working
          // tree here has: its clone is made again when it is gone.
          if (its.how.back !== undefined) await bringBack(its, setOf(its.how));
          else if (root === cloneOf(p.pushed, its.repo)) await pushes.bring(its.repo, its.commit);
        }
        return startCommand([...self, "rerun", "--finish", id], dir, { ...withoutKeys(dir, env), TOWERLINE_HOME: dir });
      },
      say,
    });
    /**
     * Has the commit of a run that a standby gave back be here, once that run is one that this machine's own watcher would have
     * begun: of a branch that its folder's settings watch, of its head as it is now, with the set that this commit's own
     * settings name for it, and once. Which run it is comes from a copy kept elsewhere: any other commit of the branch may be one that nobody approved (the middle of a
     * merged pull request), or a deploy that a newer one took the place of.
     */
    const bringBack = async ({ id, repo = "", commit, branch = "" }: OpenRun, set?: string) => {
      const its = await watcher?.watching(repo, branch);
      if (its === undefined) throw new Error("its repository isn't watched here, or its folder can't be read now");
      if (its === "none") throw new NoMore("its branch isn't watched here");
      const { root } = its;
      const git = gitWith(env);
      const head = await headOf(root, branch, git);
      if (head === undefined) throw new NoMore("its branch is gone");
      if (head !== commit) throw new NoMore("a newer commit is on its branch");
      const { code, err } = await fetchCommit(root, head, git);
      if (code !== 0) throw new Error(`couldn't fetch ${head.slice(0, 12)}: ${lastLine(err) || `exit ${code}`}`);
      const files = await commitFiles(root, commit, env);
      const own = typeof files === "string" ? files : readSettings(root, files);
      if (typeof own === "string") throw new Error(`couldn't read its settings: ${own}`);
      if (watchedBy(own.watch ?? {}, branch)?.set !== set)
        throw new NoMore("its set isn't the one that its settings run for its branch");
      if ((store as Store).runsLike(id).some((how) => setOf(how) === set))
        throw new NoMore("this machine has a run of its own for it");
    };
    let finishing: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (stopping || unfinished.none) return;
      // Asked to leave, it takes no new job: the next agent finishes them.
      if (leaving?.why !== "asked") unfinished.look();
      finishing = setTimeout(finish, Math.max(10, runsMs / 3));
      finishing.unref?.();
    };
    finishing = setTimeout(finish, runsMs);
    finishing.unref?.();
    const toCome = () => {
      const here = queue.targets().map((t) => t.name);
      return [...unfinished.list(here), ...coming.list(here)];
    };
    let leave!: (left: Left) => void;
    const left = new Promise<Left>((resolve) => {
      leave = resolve;
    });
    let check: ReturnType<typeof setInterval> | undefined;
    // Whether nothing runs or waits, and the decision to stop, are one step: no request is heard in between, so no job
    // comes in that the stop would lose (it is refused, and its run tries again with the next agent).
    // The program an upgrade restarts into, as it was when the upgrade was seen.
    let upgradeSeen: string | undefined;
    const goIfEmpty = () => {
      if (leaving === undefined || stopping || isBusy() || pushes.busy || !queue.empty()) return;
      // A standby half set up, or half deleted, would be left so, and whoever is at its page not told why.
      if (onPage?.busy === true || changes?.busy === true) return;
      // Changed again since (the watcher hasn't looked yet): not into what may not run. The next look decides.
      if (leaving.why === "upgrade" && watch !== undefined && identity(watch.program) !== upgradeSeen) return;
      stopping = true;
      clearInterval(check);
      leave({ restart: leaving.restart });
    };
    const leaveWhenEmpty = (how: Leaving & Left) => {
      // Asked outranks an upgrade's restart: it drains, and says whether to restart. An upgrade changes nothing then,
      // but a later one replaces an earlier.
      if (leaving === undefined || how.why === "asked" || leaving.why === "upgrade") leaving = how;
      check ??= setInterval(goIfEmpty, checkMs);
      changed();
      goIfEmpty();
    };
    // An upgrade there is restarted into; one that no longer runs, or is this version again, isn't: the agent stays.
    const upgrade = (version: string | undefined, seen?: string) => {
      if (version !== undefined) {
        upgradeSeen = seen;
        leaveWhenEmpty({ why: "upgrade", version, restart: true });
      } else if (leaving?.why === "upgrade" && !stopping) {
        leaving = undefined;
        clearInterval(check);
        check = undefined;
        // It has room again.
        changed();
      }
    };
    const tidier = new Tidier(p.checkouts, gitWith(env), say);
    const watching = watch === undefined ? undefined : watchProgram(watch, upgrade);
    let watcher: Watcher | undefined;
    /** How its standby is now; nothing without one. */
    let standbyNow = (): LsStandby | undefined => undefined;
    const info = (repo?: string, onMachine?: string): AgentInfo => {
      const checkouts = tidier.size();
      const folders = watcher?.unopened() ?? [];
      const standby = standbyNow();
      // Only those that run and wait: not every job kept (60 days of them).
      const jobs = queue.list("queued", "running");
      return {
        api: API,
        version: VERSION,
        pid: process.pid,
        startedAt,
        role: roleOf(queue.local.slots, routed),
        ...network.status(),
        ...(routed === undefined || containers === undefined ? {} : { containers }),
        ...(checkouts === undefined ? {} : { checkouts }),
        ...(folders.length === 0 ? {} : { folders }),
        ...(standby === undefined ? {} : { standby }),
        ...(onMachine === undefined ? {} : { onMachine }),
        slots: queue.local.slots,
        slotsFrom,
        ...(clouds === undefined ? {} : { targetsFrom: clouds.from }),
        targets: queue.targets(repo, onMachine),
        running: jobs.filter((j) => j.state === "running").length,
        queued: jobs.filter((j) => j.state === "queued").length,
        launchd: service === "launchd",
        service: service ?? null,
        leaving:
          leaving === undefined
            ? null
            : { why: leaving.why, ...(leaving.version === undefined ? {} : { version: leaving.version }) },
      };
    };
    const cloudNames = () => queue.targets().map(({ name }) => name);
    /** Goes by what the settings say of the clouds now: those turned on are looked at first, for a moment. */
    const takeClouds = async (next: Config): Promise<void> => {
      if (clouds === undefined) return;
      const before = cloudNames();
      clouds.take(next);
      const news = cloudNames().filter((name) => !before.includes(name));
      await Promise.race([Promise.all(news.map((name) => queue.lookAt(name))), Bun.sleep(CHECK_MS)]);
      queue.look();
    };
    /** Refuses a size that a cloud's plan hasn't, as far as that is known: each job there would be refused. */
    const refuseSizes = (asked: unknown) => {
      for (const [name, size] of Object.entries(Object(Object(asked).size) as Record<string, unknown>)) {
        const { sizes } = queue.targets().find((target) => target.name === name) ?? {};
        if (size === null || sizes === undefined || sizes.includes(String(size))) continue;
        throw new BadChange(`its plan has no box of ${sizeText(String(size))}: it has ${sizes.join(", ")}`);
      }
    };
    // A change to config.json, made here while the agent runs: it counts at once, but for the variables that keys are in.
    const configure = async (asked: unknown): Promise<ConfigChanged> => {
      const slotsAsked = Object(asked).slots !== undefined;
      const [on, nowhere] = [cloudNames(), new Set(queue.nowhere().map((job) => job.id))];
      const refuseStranding = (next: Config) => {
        if (!slotsAsked) return;
        const [stranded, ...more] = queue.stranded(next.slots);
        if (stranded !== undefined) {
          throw new Stranded(
            `job \`${stranded.id}\` (${stranded.project} ${stranded.name})${more.length === 0 ? "" : ` and ${more.length} more`} ` +
              `${stranded.weight === 0 ? "waits to run here" : `waits for ${stranded.weight} slot${stranded.weight === 1 ? "" : "s"}`}: it would never start with ${next.slots}. Cancel it, or let it run first`,
          );
        }
      };
      const { change, keep } = await joining(
        p,
        asked,
        aboutNow({ slots: queue.local.slots }),
        readConfig(p).name ?? name,
        refuseStranding,
      );
      const { config: next, write } = changeConfig(p, change);
      refuseStranding(next);
      refuseSizes(change);
      write();
      keep();
      if (next.router !== routed) {
        routed = next.router;
        // Its new router hears at once whether it can make containers; with none, no one asks.
        containers = undefined;
        void lookAtContainers();
      }
      if (slotsAsked) {
        slotsFrom = next.slotsFrom;
        queue.resize(next.slots);
        changed();
      }
      // Both begin before either is waited for: what is changed meanwhile is never undone by this older one.
      await Promise.all([
        network.follow(next, (change as { router?: unknown }).router !== undefined),
        takeClouds(next),
      ]);
      // Turned off, an upgrade under way ends here.
      if ((change as { upgrade?: unknown }).upgrade !== undefined) lookAtRouter();
      const off = on.filter((name) => CLOUD_NAMES.includes(name) && !cloudNames().includes(name));
      const goesOn = queue.list("running").filter((job) => off.includes(job.target as string));
      const waiting = queue.nowhere().filter((job) => !nowhere.has(job.id));
      return {
        ...configView(p, info()),
        ...(goesOn.length === 0 ? {} : { goesOn: goesOn.map(asWaiting) }),
        ...(waiting.length === 0 ? {} : { waiting: waiting.map(asWaiting) }),
      };
    };
    /** Ends these jobs, which run on `where`. */
    const endAll = (jobs: readonly Job[], where: string) => {
      for (const { id } of jobs) {
        queue.cancel(id).catch((error: Error) => say(`couldn't stop \`${id}\` on \`${where}\`: ${error.message}`));
      }
    };
    const changeCloud = async (name: string, { on, end = false, most, size }: CloudChange): Promise<ConfigChanged> => {
      if (on !== undefined && clouds?.from === TARGETS_VAR) {
        throw new BadChange(`the agent was started with ${TARGETS_VAR}, which names the clouds that are on`);
      }
      const names = cloudTargetNames({}, readConfig(p).targets).filter((other) => other !== name);
      const after = await configure({
        ...(on === undefined ? {} : { targets: on ? [...names, name] : names }),
        ...(most === undefined ? {} : { most: { [name]: most } }),
        ...(size === undefined ? {} : { size: { [name]: size } }),
      });
      if (on === false && end) {
        endAll(
          queue.list("running").filter((job) => job.target === name),
          name,
        );
      }
      return after;
    };
    // A job's pull request is looked for after it is queued, never holding it up; no answer leaves it without one.
    // A stop waits a moment for the lookups still going, so a job that just ended keeps what they find.
    const looking = new Set<Promise<void>>();
    let closed = false;
    const findPullRequest = (job: Job) => {
      if (job.pr !== undefined || job.repo === undefined || job.branch === undefined) return;
      const lookup = pullRequests
        .find(job.repo, job.branch)
        .then((pr) => {
          if (pr !== undefined && !closed) queue.setPullRequest(job.id, pr);
        })
        .catch((error: unknown) => {
          console.error(`towerline agent: couldn't keep the pull request of job \`${job.id}\`: ${String(error)}`);
        })
        .finally(() => looking.delete(lookup));
      looking.add(lookup);
    };
    /** What its standby did while this machine was away, for as long as that is shown. */
    const backNow = (now: number): BackJobs | undefined => {
      const back = readBack(p.back, now);
      const stands = beats?.view()?.stands ?? undefined;
      // One that stands in for it again is what there is to see.
      if (back === undefined || (stands !== undefined && stands.since > back.at)) return undefined;
      const jobs = back.jobs.flatMap((id) => (store as Store).get(id) ?? []);
      return jobs.length === 0 ? undefined : { ...back, jobs };
    };
    const theirKeys = keys === undefined ? undefined : keysHere(keys, queue, say);
    // The dashboard, started when first asked for: an agent nobody opens it for listens on no port.
    let dashboard: Dashboard | undefined;
    /** The clouds that are on, by their names. */
    const cloudsOn = () => (targets ?? []).filter((its) => its.off?.() !== true).map(({ name }) => name);
    const openDashboard = (page?: string): { url: string; open: string } => {
      dashboard ??= startDashboard(
        {
          queue,
          logs,
          ls: (now) => {
            const live = queue.list("queued", "running");
            const waits = sayWaits(queue.lockWaits(live));
            const away = Object.fromEntries(queue.away(live));
            const said = { waits, away, paused: queue.paused() };
            return lsView(info(), live, { usual: usualOf(queue, live, now), ...said, coming: toCome() }, now);
          },
          router: () => standbyPage(),
          cloudflare: () => onPage,
          standby: () => changes,
          back: backNow,
          pushed: () => network.pushedLately(),
          ofPushed: (id, what, from) => ofPushed(network, id, what, from),
          commit: (commit) => commitHere(commit, false),
          again: runsAgain({ self, dir, env: withoutKeys(dir, env) }),
          ...(theirKeys === undefined ? {} : { keys: theirKeys }),
          ...(clouds === undefined ? {} : { changeCloud }),
          settings: () => ({ config: configView(p, info()), targets: queue.targets(), network: network.status() }),
          machines: () => network.view(),
          changeMachines: {
            add: () => addMachine(undefined, false, true),
            joining: (id) => network.joining(id),
            typed: (id, n, number) => network.typed(id, n, number),
            remove: (name) => network.remove(name),
            repositories: () => eachOnce((store as Store).repositories().map(({ repo }) => repo)),
            pause: pauseMachine,
            edit: (name, { only, ...change }) => {
              network.isRouter("says that", "limit");
              const projects = only == null ? only : repositoriesHere(only);
              return changeMachine(name, { ...change, ...(projects === undefined ? {} : { projects }) });
            },
            // Its page is asked for next: the starter has heard of it by then, or didn't answer.
            pauseStandby: async (paused) => {
              pauses(p.starter, paused);
              await beats?.asks();
            },
            lendPushes: async (on, works) => {
              const its = on ? await routerView(true) : undefined;
              // Lent already, they are since then: that this machine is to work meanwhile is all there is to change.
              const since = its?.standby?.lent ?? undefined;
              if (since !== undefined && !works) return;
              const why = its === undefined || since !== undefined ? undefined : whyNotLent(its);
              if (why !== undefined) throw new Error(why);
              lends(p.starter, on ? (since ?? Date.now()) : undefined, works);
              await beats?.asks();
            },
            runningOn: (name) => others.jobsOf(name).length,
            needing: (name) =>
              queue.onlyOn(name).map((job) => ({ project: job.project, name: job.name, labels: job.labels ?? [] })),
            limitAdding: (id, only) => {
              // None ticked so far: nothing, never everything.
              network.limitAdding(id, only === null || only.length === 0 ? only : repositoriesHere(only));
            },
          },
          configure,
        },
        { port: dashboardPort },
      );
      return { url: dashboard.url(page), open: dashboard.open(page) };
    };
    /** The repositories a user means, by their addresses, or by what those whose jobs ran here are called. */
    const repositoriesHere = (asked: string[]) => repositoriesOf(asked, (store as Store).repositories());
    // Adding a machine is what listening is for: it turns it on, or changes nothing when the machine can't be added.
    const addMachine = async (name: string | undefined, mayPush: boolean, waits: boolean, only?: string[]) => {
      network.check(name);
      const projects = only === undefined ? null : repositoriesHere(only);
      if (network.listening().on) return network.add(name, mayPush, waits, projects);
      const found = await addresses();
      if (found.length === 0) throw new Error(NO_ADDRESS);
      const { value } = (await configure({ listen: found.join(",") })).listen;
      try {
        return { ...(await network.add(name, mayPush, waits, projects)), listening: value as string };
      } catch (error) {
        await configure({ listen: null });
        throw error;
      }
    };
    /** What is said of this machine itself is a setting of its own; what it may run, and when it rests, isn't said. */
    const changeThis = async ({ name: to, projects, labels, most, paused }: MachineChange) => {
      const { name } = network;
      if (projects !== undefined)
        throw new Error(`\`${name}\` is this machine itself: a limit is for one of the others`);
      if (paused !== undefined)
        throw new Error(`\`${name}\` is this machine itself: \`towerline config set slots 0\` has it run no job`);
      if (to !== undefined) network.checkFree(to);
      const before = [...network.labels];
      await configure({
        ...(to === undefined ? {} : { name: to }),
        ...(labels === undefined ? {} : { labels: labels.length === 0 ? null : labels }),
        ...(most === undefined ? {} : { slots: most }),
      });
      return { name, labels: before, running: [] };
    };
    /**
     * Changes what is said of a machine, this one too: all of it, or nothing. Which waiting jobs that leaves with nowhere to go
     * is said, not a reason to refuse: it holds at once.
     */
    const changeMachine = async (name: string, change: MachineChange): Promise<MachineChanged> => {
      const before = new Set(queue.nowhere().map((job) => job.id));
      const its = network.isOwn(name) ? await changeThis(change) : network.change(name, change);
      return { ...its, waiting: queue.nowhere().flatMap((job) => (before.has(job.id) ? [] : [asWaiting(job)])) };
    };
    const limitMachine = async (name: string, only: string[] | null): Promise<Limited> => {
      network.isRouter("says what it may run", "limit");
      const projects = only === null ? null : repositoriesHere(only);
      const { running, waiting } = await changeMachine(name, { projects });
      const mayPush = network.machines().some((m) => m.name.toLowerCase() === name.toLowerCase() && m.mayPush === true);
      return { projects, mayPush, running, waiting };
    };
    const labelMachine = async (name: string, asked: string[]): Promise<Labelled> => {
      network.isRouter("says what it has", "label");
      const labels = labelList(asked);
      const { name: its, labels: before, waiting } = await changeMachine(name, { labels });
      return { name: its, labels, before, waiting };
    };
    const renameMachine = async (from: string, to: string) => {
      network.isRouter("names it", "rename");
      await changeMachine(from, { name: to });
    };
    const slotsOfMachine = async (name: string, most: number | null) => {
      network.isRouter("says how many of its slots are used", "slots");
      const { waiting } = await changeMachine(name, { most });
      return { waiting, ...(network.isOwn(name) ? { slots: queue.local.slots } : {}) };
    };
    // It rests: what waits for it waits on, and what it runs goes on, or is ended.
    const pauseMachine = async (name: string, paused: boolean, end: boolean): Promise<Paused> => {
      network.isRouter("says when it rests", paused ? "pause" : "resume");
      const before = new Set(queue.away().keys());
      const { name: its } = await changeMachine(name, { paused });
      if (!paused) return { name: its, running: [], waiting: [] };
      const running = others.jobsOf(its);
      if (end) endAll(running, its);
      const waiting = [...queue.away().keys()].flatMap((id) => (before.has(id) ? [] : (queue.get(id) ?? [])));
      return { name: its, running: running.map(asWaiting), waiting: waiting.map(asWaiting) };
    };
    const server = Bun.serve({
      unix: p.socket,
      // A run holds its stream open, silent, for as long as its job waits and runs: no idle timeout (10 s by
      // default). Bun's types leave `idleTimeout` out of a Unix socket's options, but Bun applies it there too.
      ...({ idleTimeout: 0 } as object),
      fetch: (req) =>
        route(req, {
          queue,
          info,
          heartbeatMs,
          coming,
          toCome,
          back: () => backNow(Date.now()),
          taken: (run) => unfinished.taken(run),
          run: (id) => runBefore(store as Store, id),
          streams,
          refusing: () => stopping || leaving?.why === "asked",
          findPullRequest,
          stop: (restart) => leaveWhenEmpty({ why: "asked", restart }),
          dashboard: openDashboard,
          configure,
          router: (ask) => routerView(ask),
          changes: () => changes,
          network,
          addMachine,
          limitMachine,
          labelMachine,
          renameMachine,
          slotsOfMachine,
          pauseMachine,
          logs,
          pushed: (push, router) => opened.pushed(push, router),
          commit: commitHere,
          standing,
          asked: (value, over) =>
            theirs?.hear(
              value,
              (isRouter) => (isRouter && routers) || others,
              over,
              (asked) =>
                answerPushed(pushed, ITS_ROUTER, asked, (job) =>
                  say(`the router canceled ${printable(`${job.project} ${job.name}`)} (${job.id})`),
                ),
            ),
          keys: theirKeys,
        }),
      error: (error) => json(500, { error: error.message }),
    });
    chmodSync(p.socket, 0o600);
    const opened = store;
    void network.follow(config);
    // Once a day from here, once nothing can fail its start any more (a failed start leaves no timer behind).
    pruning = setInterval(prune, PRUNE_EVERY_MS);
    pruning.unref?.();
    // Twice in a row, so that no look falls as a folder is put in another's place.
    let missing = 0;
    const folderLooks = setInterval(() => {
      missing = here() ? 0 : missing + 1;
      if (missing < 2 || stopping) return;
      stopping = true;
      clearInterval(check);
      say(`\`${p.dir}\` was deleted or moved: nothing finds this agent there any more, so it stops`);
      leave({ restart: false, gone: true });
    }, folderMs);
    folderLooks.unref?.();
    load.start();
    // The containers of runs that were killed, and whether a runner can make one: now, then on a timer, one look at a
    // time.
    let sweeping: Promise<void> | undefined;
    const sweepNow = () => {
      sweeping ??= lookAtContainers()
        .then(() => sweepContainers(dir, env, undefined, say))
        .catch((error: Error) => say(`couldn't remove what a job's container left: ${error.message}`))
        .finally(() => {
          sweeping = undefined;
        });
    };
    sweepNow();
    const sweeps = setInterval(sweepNow, sweepMs);
    sweeps.unref?.();
    // The checkouts of folders that are gone: now, then on a timer, one look at a time.
    let tidying: Promise<void> | undefined;
    const tidyNow = () => {
      tidying ??= tidier
        .look()
        .catch((error: Error) => say(`couldn't look at the checkouts: ${error.message}`))
        .finally(() => {
          tidying = undefined;
        });
    };
    tidyNow();
    const tidies = setInterval(tidyNow, tidyMs);
    tidies.unref?.();
    // Its router's version, when its user has it go there by itself: the file as it is now says so.
    const { everyMs: everyLook = 30_000, ...how } = upgrades;
    if (watch !== undefined) {
      upgrader = new Upgrader({
        program: watch.program,
        paths: p,
        env,
        exec: realSystem().exec,
        idle: () =>
          !stopping &&
          leaving === undefined &&
          !isBusy() &&
          !pushes.busy &&
          onPage?.busy !== true &&
          changes?.busy !== true &&
          queue.empty(),
        changed: () => changed(),
        say,
        ...how,
      });
    }
    lookAtRouter = () => {
      if (stopping || leaving !== undefined) return;
      let on = false;
      try {
        on = readConfig(p).upgrade !== undefined;
      } catch {
        // A file that is wrong now: said by whoever changes it.
      }
      upgrader?.look(on ? network.routerVersion() : undefined);
    };
    const looksAtRouter = setInterval(() => lookAtRouter(), everyLook);
    looksAtRouter.unref?.();
    // The watched branches: looked at now, which keeps their heads (a first look runs nothing), then on a timer. Not
    // while the agent leaves: the runs a look starts would be refused.
    let branchLooks: ReturnType<typeof setInterval> | undefined;
    // Whose what is pushed is now: a standby's as whoever keeps it says, and a router's unless its standby has it.
    let beats: Beats | undefined;
    const takes = () => (standing === undefined ? beats?.takes !== false : standing.takes);
    /** What was said that a standby can't stand in for. */
    const unsaid = new Set<string>();
    const takeBack = async (given: GivenBack, since?: number) => {
      if (stopping) throw new Error("the agent is stopping");
      const { jobs, runs } = takeIn(opened, p, given, {
        repositories: readTold(p.told),
        follows: (job) => queue.follows(job),
        celesto: readStarter(p.starter)?.celesto,
        say,
      });
      const jobsOf = `${jobs.length} ${jobs.length === 1 ? "job" : "jobs"}`;
      say(`the standby gave back ${jobsOf} of ${runs.length} ${runs.length === 1 ? "push" : "pushes"}`);
      queue.tookIn(jobs);
      queue.pruneLogs();
      const from = since ?? Math.min(...jobs.map((id) => opened.get(id)?.createdAt ?? Number.POSITIVE_INFINITY));
      try {
        // With no job either: what it did the time before is shown no more. What was shown as it ran there is no news.
        if (Number.isFinite(from) && beats?.brings !== true) keepBack(p.back, { since: from, at: Date.now(), jobs });
      } catch (error) {
        say(`couldn't keep which jobs the standby ran: ${(error as Error).message}`);
      }
      reporter.sweep();
      unfinished.add(runs);
      clearTimeout(finishing);
      finish();
    };
    if (branches !== undefined) {
      const { everyMs = WATCH_MS, ...rest } = branches;
      const heard =
        standsFor === undefined
          ? undefined
          : new HeardRepositories({
              ...{ repositories: standsFor.repositories, folder: p.pushed, git: rest.git ?? gitWith(env), say },
              ...{ lies: () => standing?.lies === true, now: starterTimes.now ?? Date.now },
              hostOf: hostOf ?? codeHostOf,
            });
      // None as it stops, from a look that goes on either: its run would find no agent, and start one.
      const takesNow = () => !stopping && leaving === undefined && takes();
      const its = new Watcher({
        dir,
        ...rest,
        // Without the providers' keys it started with: a run leaves out those config.json names when it runs, and the
        // file may name other variables by then.
        env: withoutKeys(dir, rest.env ?? process.env),
        ranCommit: (commit, repo) => {
          if (closed) return false;
          if (opened.hasCommit(commit, repo) || opened.routerOf(commit, repo) !== undefined) return true;
          // The agent before this one was gone before it had kept the head, say: its run is finished here.
          return opened.isBegun(commit, repo) && "later";
        },
        say: (line) => console.error(`towerline agent: ${line}`),
        takes: takesNow,
        ...(heard === undefined
          ? {
              // Its standby may have it, when the two couldn't hear each other. No answer keeps no router waiting.
              elsewhere: async (head: string, repo: string) =>
                beats?.elsewhere(head, repo, async () => (hostOf ?? codeHostOf)(repo)?.hasStatus(head)) ?? false,
              onKept: () => beats?.soon(),
            }
          : {
              watched: () => heard.watched(),
              elsewhere: (head: string, repo: string) => heard.elsewhere(head, repo),
              onKept: () => saving?.changed(),
            }),
      });
      watcher = its;
      if (standsFor === undefined) {
        const said = new Beats({
          ...{ file: p.starter, version: VERSION, say: sayOfStandby, ...starterTimes },
          standsFor: async (containers) => {
            const said = standsForOf({
              ...{ containers, watched: await its.list(), seen: readSeen(p.watched) },
              machines: network.view().machines,
              targets: cloudsOn(),
              limits: clouds?.limits ?? {},
              asks: (name) => network.standbyId(name),
              own: beats?.own,
              left: (what) => {
                if (!unsaid.has(what)) say(`its standby can't stand in for all: ${what}`);
                unsaid.add(what);
              },
            });
            keepTold(p.told, said.repositories);
            return said;
          },
          containers: async () => (await canContain(env)) === undefined,
          // Of the repositories that it was told of: they are kept for good.
          adopt: (heads) => {
            const told = readTold(p.told);
            return its.adopt(Object.fromEntries(Object.entries(heads).filter(([repo]) => told.has(repo))));
          },
          takeBack,
          onHolds: () => lookAtBranches(),
          onThere: () => network.tells(),
          settled: () => its.settled(),
          nameOf: (id) => network.nameOf(id),
        });
        beats = said;
        const self = new ToldSelf(() => said.there);
        standbyJobs = new StandbyJobs({
          there: () => {
            const { lent: since = null, stands = null, wrong = null, owes = false } = said.view() ?? {};
            const lent = said.brings ? null : since;
            const told = self.told;
            if (stands === null && lent === null && !owes) return undefined;
            if (wrong !== null) return { why: `its starter doesn't answer: ${wrong}` };
            if (stands === null)
              return { why: lent === null ? "what it did is on its way here" : "it isn't there yet" };
            if (said.jobs === undefined || told === undefined) return { why: stands.why ?? "it isn't there yet" };
            return { told, since: stands.since, jobs: said.jobs };
          },
          name: () => {
            const view = said.view();
            return (view === null ? null : placeOf(view)) ?? "standby";
          },
        });
        const asks: StandbyLink = asksOf(
          {
            ...{ told: () => (said.works ? self.told : undefined), free: () => freeHere(asks.work) },
            isLeft: () => {
              const { there } = said;
              return there !== undefined && there !== "unknown" && there.lent;
            },
            ...{ labels: () => network.labels, isRouter: true },
          },
          { name: () => network.name, from: () => ITS_STANDBY, target: LOCAL },
        );
        ownStandby = asks;
        standbyNow = () => {
          const view = said.view();
          return view === null
            ? undefined
            : lsStandby(view, said.takes, Object.keys(said.lacks).length, network.listedAs);
        };
        const viewOf = (listed: Listed): RouterView => {
          const standby = said.view();
          // One on a machine was sent none: it has that machine's own.
          const keys = standby?.machine == null ? sentKeys(p.cloudflare) : null;
          const places = placesOf(p.starter, hosted?.state, (id) => network.nameOf(id));
          return { schema: 1, takes: said.takes, standby, keys, places, ...heardOf(listed, said.lacks) };
        };
        routerView = async (ask) => {
          if (ask) await said.asks();
          return viewOf(await its.list());
        };
        standbyPage = async () => viewOf(await its.lately());
        changes = new StandbyChanges({
          ...{ p, router: (ask) => routerView(ask), host: (name, on) => network.host(name, on) },
          ...{ hosted: () => hosted?.state, nameOf: (id) => network.nameOf(id) },
          ...(changeTimes === undefined ? {} : { options: changeTimes }),
        });
        if (keys !== undefined)
          onPage = new OnPage({
            ...{ p, sys: { env, exec: cloudflare.exec ?? realSystem().exec }, options: cloudflare.options ?? {} },
            router: (ask) => routerView(ask),
            targets: cloudsOn,
            tries: (name, key) => keys.tries(name, key),
            said: () => saidOfStandby,
          });
      }
      const look = () => {
        if (!takesNow()) return;
        // Told to take no more meanwhile, that it stopped is news.
        void its.pass().then(() => standing?.takes === false && saving?.changed());
      };
      lookAtBranches = look;
      void beats?.start();
      look();
      branchLooks = setInterval(look, everyMs);
      branchLooks.unref?.();
    }
    return {
      socket: p.socket,
      queue,
      abandoned,
      left,
      takeBack,
      async stop() {
        stopping = true;
        // Nothing more is saved from here: what waited for that isn't done, and is the next one's to do.
        if (saving !== undefined) {
          queue.hold();
          saving.close();
          standing?.close();
          theirs?.stop();
          await Bun.sleep(0);
        }
        clearInterval(check);
        clearInterval(folderLooks);
        clearTimeout(unheld);
        clearTimeout(finishing);
        coming.stop();
        clearInterval(pruning);
        clearInterval(branchLooks);
        clearInterval(sweeps);
        clearInterval(tidies);
        clearInterval(looksAtRouter);
        await upgrader?.stop(here);
        tidier.stop();
        await Promise.all([onPage?.close(), changes?.close()]);
        beats?.stop();
        watcher?.stop();
        load.stop();
        watching?.stop();
        await Promise.all([network.stop(), ownStandby?.stop()]);
        await pushes.stop();
        await queue.close();
        // The runs still connected are about to lose their connection: end their jobs now, as their leaving would
        // (queued ones canceled, running ones lost), rather than at the next start, which may never come here. Those a
        // target runs itself are stopped there: once lost here, no start would find them.
        try {
          await queue.abandon();
        } catch (error) {
          console.error(`towerline agent: couldn't end the jobs still connected: ${(error as Error).message}`);
        }
        // End each run's stream cleanly, then let the server finish what it was sending before it closes, but not
        // wait on a request that never ends (a body that never comes): those are cut after a second.
        for (const end of streams) end();
        // Not in a folder that is another agent's by now: stopping the server removes the socket at its path, whosever
        // it is. This one is served to no one, and ends with the process.
        if (here()) {
          await Promise.race([server.stop(), Bun.sleep(1000)]);
          await server.stop(true);
        } else server.unref();
        await dashboard?.stop();
        await Promise.race([Promise.all(looking), Bun.sleep(LOOKUP_GRACE_MS)]);
        // The statuses of the jobs just ended, posted if they can be in time; the next start posts the rest.
        try {
          await reporter.close(LOOKUP_GRACE_MS);
        } catch (error) {
          console.error(`towerline agent: couldn't post the statuses of the jobs just ended: ${String(error)}`);
        }
        // Asked again: the folder may have changed hands while it waited.
        const still = here();
        if (still) keepWhere(opened, inode, p.mark, say);
        closed = true;
        opened.close();
        if (still) {
          rmSync(p.socket, { force: true });
          rmSync(p.pid, { force: true });
        }
        lock.close();
      },
    };
  } catch (error) {
    store?.close();
    rmSync(p.pid, { force: true });
    lock.close();
    throw error;
  }
}

/**
 * Looks at `watch.program` every `everyMs`: once it changed on disk and says a version other than this one, the agent
 * is to restart into it. A program that changed but doesn't run (still being installed, or checked by macOS on its
 * first start) is asked again on the next looks; after `tries` of them (half copied, or not for this machine) it is
 * left alone until it changes again.
 */
function watchProgram(watch: Watch, upgrade: (version: string | undefined, seen?: string) => void): { stop(): void } {
  const { program, everyMs = 30_000, version = programVersion, tries = UPGRADE_TRIES } = watch;
  let seen = identity(program);
  // The changed program that didn't run, and how many times it was asked.
  let failing: { id: string; times: number } | undefined;
  let looking = false;
  const timer = setInterval(async () => {
    if (looking) return;
    looking = true;
    try {
      const now = identity(program);
      // While one that didn't run is asked again, the program there is asked even if it is the one seen before (put
      // back): its failing look called off what that one had decided.
      if (now === seen && failing === undefined) return;
      if (now === undefined) {
        // Gone: nothing to ask; one put there again is a change.
        seen = now;
        failing = undefined;
        upgrade(undefined);
        return;
      }
      const next = await version(program);
      if (next === undefined) {
        // Not into it, for now: the agent stays (an upgrade seen before is called off).
        upgrade(undefined);
        failing = failing?.id === now ? { id: now, times: failing.times + 1 } : { id: now, times: 1 };
        if (failing.times < tries) return;
        seen = now;
        failing = undefined;
        console.error(
          `towerline agent: \`${program}\` changed, but didn't run when asked ${tries} times: staying as I am (once it runs, \`towerline agent restart\` starts it)`,
        );
        return;
      }
      seen = now;
      failing = undefined;
      if (next === VERSION) {
        upgrade(undefined);
      } else {
        console.error(`towerline agent: upgraded to ${next}: restarting into it once nothing runs or waits`);
        upgrade(next, now);
      }
    } finally {
      looking = false;
    }
  }, everyMs);
  return { stop: () => clearInterval(timer) };
}

/** The providers' keys, with what the agent knows of their targets: what is changed counts at once, for one that is on. */
function keysHere(keys: Keys, queue: Queue, say: (line: string) => void): KeysHere {
  const view = () => {
    const targets = queue.targets();
    return keys.view().map((key): KeyView => {
      const its = targets.find((target) => target.name === key.name);
      const why = its?.unavailable;
      return { ...key, on: its !== undefined, ...(why === undefined ? {} : { unavailable: why }) };
    });
  };
  const changed = async (name: string, what: string): Promise<KeyView> => {
    say(`the key of \`${name}\` ${what}`);
    await queue.lookAt(name);
    return view().find((key) => key.name === name) as KeyView;
  };
  return {
    view: () => ({ schema: 1, kept: keys.kept, keys: view() }),
    async set(name, key, signal) {
      await keys.set(name, key, signal);
      return changed(name, "was saved here");
    },
    async test(name) {
      const why = await keys.test(name);
      // What its target says of it is as old as its last check.
      await queue.lookAt(name);
      return { why: why ?? null };
    },
    async remove(name) {
      // They are asked after, and their machines deleted, with it. Looked at as it goes: a change before it may take long.
      const notInUse = () => {
        const running = queue.list("running").filter((job) => job.target === name).length;
        if (running === 0) return;
        const jobs = running === 1 ? "a job runs" : `${running} jobs run`;
        throw new Error(
          `${jobs} on \`${name}\` with it: wait until ${running === 1 ? "it ends" : "they end"}, or cancel ${running === 1 ? "it" : "them"}`,
        );
      };
      const had = await keys.remove(name, notInUse).catch(async (error: Error) => {
        // It may be used no more all the same: only the Keychain's couldn't be deleted.
        if (view().some((key) => key.name === name && key.saved === null)) await queue.lookAt(name);
        throw error;
      });
      if (!had) throw new Error(noneSaved(name));
      return changed(name, "that was saved here was removed");
    },
  };
}

interface Context {
  queue: Queue;
  info: (repo?: string, onMachine?: string) => AgentInfo;
  heartbeatMs: number;
  coming: Coming;
  /** The jobs that the runs are still to queue: those connected now, and those to be finished. */
  toCome: () => RunToCome[];
  /** What its standby did while this machine was away, for as long as that is shown. */
  back: () => BackJobs | undefined;
  /** Whether another process was started to finish this run (`Unfinished.taken`). */
  taken: (run: RunToCome) => boolean;
  /** A run that isn't over, for the one that finishes it. */
  run: (id: string) => RunBefore | undefined;
  /** Keeps that a router took a push of this machine's. */
  pushed: (push: Push, router: string) => void;
  /** The providers' keys that are saved here (`/v1/keys`): only an agent that keeps some has them. */
  keys: KeysHere | undefined;
  /** On a standby, what its looks are asked of (`POST /v1/standby/look`). */
  standing: Standing | undefined;
  /** On a standby, what a machine of its router's asks, by way of the starter (`POST /v1/standby/machine`). */
  asked: (value: unknown, over: AbortSignal) => Promise<object> | undefined;
  /** What there is of a commit here (`GET /v1/commits/{sha}`), with what its jobs gave when `results`. */
  commit: (commit: string, results: boolean) => CommitHere;
  /** How to end each open stream, for `stop`. */
  streams: Set<() => void>;
  /** Whether it takes no new job: it is stopping, or was asked to leave (it drains). */
  refusing: () => boolean;
  /** Asks it to leave once nothing runs or waits, taking no new job meanwhile (`POST /v1/agent/stop`). */
  stop: (restart: boolean) => void;
  /** Looks for the pull request of a job just queued, when its run didn't say one. */
  findPullRequest: (job: Job) => void;
  /** The dashboard's address, with its key, and one with a new ticket to open it at: started on the first call. */
  dashboard: (page?: string) => { url: string; open: string };
  /** Changes `config.json`, and says the settings then (`POST /v1/config`). */
  configure: (change: unknown) => Promise<ConfigChanged>;
  /** Whose what is pushed is, and how its standby is (`/v1/router`): once its starter was asked now, with `ask`. */
  router: (ask: boolean) => Promise<RouterView>;
  /** What changes which standby there is (`/v1/router/standby`): only where there can be one. */
  changes: () => StandbyChanges | undefined;
  /** The machines that share this queue (`/v1/machines`). */
  network: { view(): MachinesView } & Pick<
    Network,
    "joining" | "typed" | "remove" | "removeAll" | "push" | "askPushed" | "pushedThere" | "commitThere"
  >;
  /** A code for another machine to join this one with (`POST /v1/machines`): `listening` says where, if only from now. */
  addMachine: (
    name: string | undefined,
    mayPush: boolean,
    waits: boolean,
    only?: string[],
  ) => Promise<Adding & { listening?: string }>;
  /** Limits a machine to some projects, or to none with null (`POST /v1/machines/<name>/limit`). Throws when it can't. */
  limitMachine: (name: string, only: string[] | null) => Promise<Limited>;
  /** Gives a machine, this one too, these labels (`POST /v1/machines/<name>/label`). Throws when it can't. */
  labelMachine: (name: string, labels: string[]) => Promise<Labelled>;
  /** Gives a machine, this one too, another name (`POST /v1/machines/<name>/rename`). Throws when it can't. */
  renameMachine: (from: string, to: string) => Promise<void>;
  /** Uses this many of a machine's slots at most, or all with null (`POST /v1/machines/<name>/slots`). Throws when it can't. */
  slotsOfMachine: (name: string, most: number | null) => Promise<SlotsSaid>;
  /** Has a machine rest, or not any more (`POST /v1/machines/<name>/pause`). Throws when it can't. */
  pauseMachine: (name: string, paused: boolean, end: boolean) => Promise<Paused>;
  /** The logs folder, when it has one. */
  logs: string | undefined;
}

const asWaiting = ({ id, project, name }: Job): Waiting => ({ id, project, name });

/** What came of a change to a machine: its name and its labels as they were, and the jobs that it changes something for. */
export interface MachineChanged {
  name: string;
  labels: string[];
  /** Those the machine has already, of projects it may run no more: they go on. */
  running: { project: string; name: string }[];
  /** Those waiting that no target would ever start now. */
  waiting: Waiting[];
}

/** What came of a machine's pause: its name, the jobs that it has, and those that now wait for it. */
export interface Paused {
  name: string;
  running: Waiting[];
  waiting: Waiting[];
}

/** What came of how many of a machine's slots are used; `slots`: how many this machine has now, when it is that one. */
export interface SlotsSaid {
  waiting: Waiting[];
  slots?: number;
}

/** What came of a machine's limit: its repositories, and the jobs it changes something for. */
export interface Limited {
  projects: string[] | null;
  /** Whether it may push: then what it pushes runs here, and a limit holds back only what it is given. */
  mayPush: boolean;
  /** Those the machine has already, of projects it may run no more: they go on. */
  running: { project: string; name: string }[];
  /** Those waiting that no target would ever start now. */
  waiting: Waiting[];
}

/** What came of a machine's labels: its name, those it has now, those it had, and the jobs that it changes something for. */
export interface Labelled {
  name: string;
  labels: string[];
  before: string[];
  /** Those waiting that no target would ever start now. */
  waiting: Waiting[];
}

/**
 * How long the agent keeps a job that ended (docs/plan/commits.md › History and stats), and how often it prunes older
 * ones.
 */
export const KEEP_MS = 60 * 24 * 3600_000;
const PRUNE_EVERY_MS = 24 * 3600_000;

const JOINED = /^\/v1\/joins\/([^/]+)$/;
const REMOVE = /^\/v1\/machines\/([^/]+)\/remove$/;
const RENAME = /^\/v1\/machines\/([^/]+)\/rename$/;
const LIMIT = /^\/v1\/machines\/([^/]+)\/limit$/;
const LABEL = /^\/v1\/machines\/([^/]+)\/label$/;
const SLOTS = /^\/v1\/machines\/([^/]+)\/slots$/;
const PAUSE = /^\/v1\/machines\/([^/]+)\/pause$/;
const KEY = /^\/v1\/keys\/([^/]+?)(?:\/(test|remove))?$/;
const JOB = /^\/v1\/jobs\/([^/]+)$/;
const END = /^\/v1\/jobs\/([^/]+)\/end$/;
const CANCEL = /^\/v1\/jobs\/([^/]+)\/cancel$/;
const RUN = /^\/v1\/runs\/([^/]+)$/;
const TAKE = /^\/v1\/jobs\/([^/]+)\/take$/;
const COMING = /^\/v1\/coming\/([^/]+)$/;
const COMMIT = /^\/v1\/commits\/([0-9a-f]{40}|[0-9a-f]{64})$/;
const LOG = /^\/v1\/jobs\/([^/]+)\/log$/;
/** A commit's full id. */
const FULL_ID = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
const PUSHED = /^\/v1\/pushed(?:\/([A-Za-z0-9-]{1,64})(?:\/(log|cancel))?)?$/;

const areWords = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((word) => typeof word === "string");

/** Changes which standby this router has, and says how that goes: what is asked goes on after the answer, until it ended. */
async function changeStandby(req: Request, changes: StandbyChanges | undefined): Promise<Response> {
  if (changes === undefined) return json(409, { error: "this machine can have no standby" });
  const said = (status: number) => json(status, { change: changes.view() });
  if (req.method === "GET") return said(200);
  if (req.method !== "POST") return notAllowed("GET, POST");
  const value = await body(req);
  const { what, since } = Object(value) as { what?: unknown; since?: unknown };
  if (what === "stop") {
    await changes.stop(typeof since === "number" ? since : undefined);
    return said(200);
  }
  const asked = parseChange(value);
  if (typeof asked === "string") return json(400, { error: asked });
  try {
    changes.begin(asked);
    return said(202);
  } catch (error) {
    return json(409, { error: (error as Error).message });
  }
}

async function route(req: Request, ctx: Context): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;
  // For the jobs of a repository (`repo`), and of one `machine`, with what its targets are for them.
  if (path === "/v1/agent") {
    const [repo, onMachine] = ["repo", "machine"].map((name) => url.searchParams.get(name) ?? undefined);
    return method === "GET" ? json(200, ctx.info(repo, onMachine)) : notAllowed("GET");
  }
  if (path === "/v1/agent/stop") {
    if (method !== "POST") return notAllowed("POST");
    const request = parseStop(await body(req));
    if (typeof request === "string") return json(400, { error: request });
    ctx.stop(request.restart);
    return json(202, ctx.info());
  }
  if (path === "/v1/config") {
    if (method !== "POST") return notAllowed("POST");
    try {
      return json(200, await ctx.configure(await body(req)));
    } catch (error) {
      return json(changeStatus(error), { error: (error as Error).message });
    }
  }
  if (path === "/v1/router") {
    if (method !== "GET" && method !== "POST") return notAllowed("GET, POST");
    return json(200, await ctx.router(method === "POST"));
  }
  if (path === "/v1/router/standby") return changeStandby(req, ctx.changes());
  if (path === "/v1/keys" && ctx.keys !== undefined)
    return method === "GET" ? json(200, ctx.keys.view()) : notAllowed("GET");
  const its = KEY.exec(path);
  if (its !== null && ctx.keys !== undefined) {
    if (method !== "POST") return notAllowed("POST");
    const [, name, what] = its as unknown as [string, string, "test" | "remove" | undefined];
    if (!KEY_NAMES.includes(name)) return json(404, { error: `no key is kept for that: ${KEY_NAMES.join(", ")}` });
    try {
      if (what !== undefined) return json(200, await ctx.keys[what](name));
      const { key } = Object(await body(req)) as { key?: unknown };
      const wrong = keyProblem(key);
      return wrong === undefined
        ? json(200, await ctx.keys.set(name, key as string, req.signal))
        : json(400, { error: wrong });
    } catch (error) {
      return json(409, { error: (error as Error).message });
    }
  }
  if (path === "/v1/machines") {
    if (method === "GET") return json(200, ctx.network.view());
    if (method !== "POST") return notAllowed("GET, POST");
    const asked = await body(req);
    // With no name, a machine says its own: only one asked for so, never what couldn't be read.
    if (typeof asked !== "object" || asked === null || Array.isArray(asked)) {
      return json(400, { error: "the body is a JSON object" });
    }
    const { name, mayPush = false, waits = false, only } = asked as Record<string, unknown>;
    if (name !== undefined && typeof name !== "string") return json(400, { error: "`name` is a string" });
    if (typeof mayPush !== "boolean") return json(400, { error: "`mayPush` is true or false" });
    if (only !== undefined && !areWords(only)) return json(400, { error: "`only` is a list of projects" });
    try {
      return json(200, { ...(await ctx.addMachine(name, mayPush, waits === true, only)), version: VERSION });
    } catch (error) {
      return json(409, { error: (error as Error).message });
    }
  }
  if (path === "/v1/standby/look" && ctx.standing !== undefined) {
    if (method !== "POST") return notAllowed("POST");
    const look = parseLook(await body(req));
    return typeof look === "string" ? json(400, { error: look }) : json(200, await ctx.standing.look(look));
  }
  if (path === "/v1/standby/machine" && ctx.standing !== undefined) {
    if (method !== "POST") return notAllowed("POST");
    try {
      return json(200, await ctx.asked(await body(req), req.signal));
    } catch (error) {
      return json(400, { error: (error as Error).message });
    }
  }
  if (path === "/v1/push") {
    if (method !== "POST") return notAllowed("POST");
    const push = parsePush(Object(await body(req)) as Record<string, unknown>);
    const taken = await ctx.network.push(push);
    if (typeof push !== "string" && "router" in taken) ctx.pushed(push, taken.router);
    return json(200, taken);
  }
  const joined = JOINED.exec(path);
  if (joined !== null) {
    const id = joined[1] as string;
    if (method === "GET") return json(200, ctx.network.joining(id));
    if (method !== "POST") return notAllowed("GET, POST");
    // What a person typed for a machine that asks to join by name; with null, they refuse it.
    const { n, number } = Object(await body(req)) as { n?: unknown; number?: unknown };
    if (typeof n !== "number" || (number !== null && typeof number !== "string")) {
      return json(400, { error: "`n` is which machine, and `number` the text typed for it, or null" });
    }
    return json(200, { right: ctx.network.typed(id, n, number) ?? null });
  }
  if (path === "/v1/machines/remove") {
    if (method !== "POST") return notAllowed("POST");
    try {
      return json(200, await ctx.network.removeAll());
    } catch (error) {
      return json(409, { error: (error as Error).message });
    }
  }
  const machine = REMOVE.exec(path);
  if (machine !== null) {
    if (method !== "POST") return notAllowed("POST");
    const name = decodeURIComponent(machine[1] as string);
    try {
      return ctx.network.remove(name)
        ? json(200, ctx.network.view())
        : json(404, { error: `no machine is called \`${name}\`` });
    } catch (error) {
      return json(409, { error: (error as Error).message });
    }
  }
  const limited = LIMIT.exec(path);
  if (limited !== null) {
    if (method !== "POST") return notAllowed("POST");
    const { only } = Object(await body(req)) as { only?: unknown };
    // None said is a mistake, never no limit: that is null.
    if (only !== null && !areWords(only)) return json(400, { error: "`only` is a list of projects, or null for all" });
    try {
      return json(200, await ctx.limitMachine(decodeURIComponent(limited[1] as string), only));
    } catch (error) {
      return json(409, { error: (error as Error).message });
    }
  }
  const labelled = LABEL.exec(path);
  if (labelled !== null) {
    if (method !== "POST") return notAllowed("POST");
    const { labels } = Object(await body(req)) as { labels?: unknown };
    const wrong = labelsProblem(labels);
    if (wrong !== undefined) return json(400, { error: wrong });
    try {
      return json(200, await ctx.labelMachine(decodeURIComponent(labelled[1] as string), labels as string[]));
    } catch (error) {
      return json(409, { error: (error as Error).message });
    }
  }
  const renamed = RENAME.exec(path);
  if (renamed !== null) {
    if (method !== "POST") return notAllowed("POST");
    const { name } = Object(await body(req)) as { name?: unknown };
    if (typeof name !== "string") return json(400, { error: "`name` is its new name" });
    try {
      await ctx.renameMachine(decodeURIComponent(renamed[1] as string), name);
      return json(200, ctx.network.view());
    } catch (error) {
      return json(409, { error: (error as Error).message });
    }
  }
  const slots = SLOTS.exec(path);
  if (slots !== null) {
    if (method !== "POST") return notAllowed("POST");
    const { most } = Object(await body(req)) as { most?: unknown };
    // None said is a mistake, never no limit: that is null.
    if (most !== null && typeof most !== "number") return json(400, { error: "`most` is a number, or null for all" });
    try {
      return json(200, await ctx.slotsOfMachine(decodeURIComponent(slots[1] as string), most));
    } catch (error) {
      return json(409, { error: (error as Error).message });
    }
  }
  const pause = PAUSE.exec(path);
  if (pause !== null) {
    if (method !== "POST") return notAllowed("POST");
    const { paused, end = false } = Object(await body(req)) as { paused?: unknown; end?: unknown };
    if (typeof paused !== "boolean" || typeof end !== "boolean")
      return json(400, { error: "`paused` and `end` are true or false" });
    try {
      return json(200, await ctx.pauseMachine(decodeURIComponent(pause[1] as string), paused, end));
    } catch (error) {
      return json(409, { error: (error as Error).message });
    }
  }
  if (path === "/v1/dashboard") {
    if (method !== "POST") return notAllowed("POST");
    try {
      const { page } = Object(await body(req)) as Record<string, unknown>;
      return json(200, ctx.dashboard(typeof page === "string" ? page : undefined));
    } catch (error) {
      return json(500, { error: `couldn't start the dashboard: ${(error as Error).message}` });
    }
  }
  if (path === "/v1/history") {
    if (method !== "GET") return notAllowed("GET");
    const since = Number(url.searchParams.get("since"));
    if (!/^[0-9]+$/.test(url.searchParams.get("since") ?? "") || !Number.isSafeInteger(since)) {
      return json(400, { error: "`since` is a time, in ms since the epoch" });
    }
    return json(200, { jobs: ctx.queue.history(since) });
  }
  const commit = COMMIT.exec(path);
  if (commit !== null) {
    if (method !== "GET") return notAllowed("GET");
    return json(200, ctx.commit(commit[1] as string, url.searchParams.get("results") === "1"));
  }
  if (path === "/v1/coming") return method === "POST" ? come(req, ctx) : notAllowed("POST");
  const coming = COMING.exec(path);
  if (coming !== null) {
    if (method !== "POST") return notAllowed("POST");
    const now = parseRunNow(await body(req));
    if (typeof now === "string") return json(400, { error: now });
    return ctx.coming.set(decodeURIComponent(coming[1] as string), now)
      ? json(200, {})
      : json(404, { error: "no such run" });
  }
  const run = RUN.exec(path);
  if (run !== null) {
    if (method !== "GET") return notAllowed("GET");
    const found = ctx.run(decodeURIComponent(run[1] as string));
    return found === undefined ? json(404, { error: "no such run that isn't over" }) : json(200, found);
  }
  if (path === "/v1/jobs") {
    if (method === "GET") {
      // `?state=queued,running`: only those (what runs and waits), not every job there was.
      const states = url.searchParams.get("state")?.split(",") ?? [];
      const unknown = states.find((s) => !(STATES as readonly string[]).includes(s));
      if (unknown !== undefined) return json(400, { error: `no state is called \`${unknown}\`` });
      const jobs = ctx.queue.list(...(states as JobState[]));
      // `usual=1`: each job's usual time, by its id (those with one); `recent=N`: the last N jobs that ended. An agent
      // from before them gives neither, and `ls` shows no estimate.
      const extra: {
        usual?: Record<string, number>;
        recent?: Job[];
        coming?: RunToCome[];
        waits?: Record<string, SaidWait>;
        full?: Record<string, FullAt[]>;
        away?: Record<string, string[]>;
        paused?: string[];
        back?: LsBack;
      } = {};
      // `waits=1`: the queued jobs that wait for a lock, and which; those whose targets refuse to start them; and those
      // that only machines that are away, or paused, could run.
      if (url.searchParams.get("waits") === "1") {
        extra.waits = sayWaits(ctx.queue.lockWaits());
        extra.full = Object.fromEntries(ctx.queue.refused());
        extra.away = Object.fromEntries(ctx.queue.away());
        extra.paused = ctx.queue.paused();
      }
      // `coming=1`: the jobs the runs connected now are still to queue.
      if (url.searchParams.get("coming") === "1") {
        extra.coming = ctx.toCome();
      }
      // `back=1`: what its standby did while this machine was away, for a while.
      const came = url.searchParams.get("back") === "1" ? ctx.back() : undefined;
      const back = came === undefined ? undefined : backOf(came);
      if (back !== undefined) extra.back = back;
      if (url.searchParams.get("usual") === "1") extra.usual = usualOf(ctx.queue, jobs, Date.now());
      const recent = url.searchParams.get("recent");
      if (recent !== null) {
        const n = Number(recent);
        if (!/^[0-9]+$/.test(recent) || n > 100) return json(400, { error: "`recent` is a whole number, 100 at most" });
        // Those that came back from a standby are said apart, and take no one's place here.
        const apart = new Set(backInOrder(came?.jobs ?? []).map(({ id }) => id));
        extra.recent = ctx.queue
          .recent(n + apart.size)
          .filter(({ id }) => !apart.has(id))
          .slice(0, n);
      }
      return json(200, { jobs, ...extra });
    }
    if (method === "POST") return submit(req, ctx);
    return notAllowed("GET, POST");
  }
  const job = JOB.exec(path);
  if (job !== null) {
    if (method !== "GET") return notAllowed("GET");
    const found = ctx.queue.get(decodeURIComponent(job[1] as string));
    if (found === undefined) return json(404, { error: "no such job" });
    const ran = ctx.queue.ranFor(found.id);
    return json(200, { job: found, ...(ran === undefined ? {} : { ran }) });
  }
  const log = LOG.exec(path);
  if (log !== null) {
    if (method !== "GET") return notAllowed("GET");
    return logPart(ctx, decodeURIComponent(log[1] as string), url.searchParams.get("from"));
  }
  const end = END.exec(path);
  if (end !== null) {
    if (method !== "POST") return notAllowed("POST");
    const report = parseEnd(await body(req));
    if (typeof report === "string") return json(400, { error: report });
    const id = decodeURIComponent(end[1] as string);
    if (ctx.queue.get(id) === undefined) return json(404, { error: "no such job" });
    try {
      return json(200, { job: ctx.queue.end(id, report.exitCode, report.token, report.usage) });
    } catch (error) {
      if (error instanceof NotYours) return json(403, { error: error.message });
      if (error instanceof MoveRefused) return json(409, { error: error.message });
      throw error;
    }
  }
  const cancel = CANCEL.exec(path);
  if (cancel !== null) {
    if (method !== "POST") return notAllowed("POST");
    const id = decodeURIComponent(cancel[1] as string);
    if (ctx.queue.get(id) === undefined) return json(404, { error: "no such job" });
    try {
      return json(200, { job: await ctx.queue.cancel(id) });
    } catch (error) {
      if (error instanceof MoveRefused) return json(409, { error: error.message });
      throw error;
    }
  }
  const take = TAKE.exec(path);
  if (take !== null) {
    if (method !== "POST") return notAllowed("POST");
    const { token, keepLog } = Object(await body(req)) as { token?: unknown; keepLog?: unknown };
    if (typeof token !== "string") return json(400, { error: "`token` is what the job's run was given" });
    const id = decodeURIComponent(take[1] as string);
    if (ctx.queue.get(id) === undefined) return json(404, { error: "no such job" });
    try {
      return hold(ctx, (send) => ctx.queue.take(id, token, send, keepLog === true)).res;
    } catch (error) {
      if (error instanceof NotYours) return json(403, { error: error.message });
      if (error instanceof MoveRefused) return json(409, { error: error.message });
      if (error instanceof Refused) return json(503, { error: error.message });
      throw error;
    }
  }
  const pushed = PUSHED.exec(path);
  if (pushed !== null) {
    const [, ref, what] = pushed;
    const wanted = what === "cancel" ? "POST" : "GET";
    if (method !== wanted) return notAllowed(wanted);
    const asked = url.searchParams.get("commit");
    if (ref === undefined && asked !== null) {
      if (!FULL_ID.test(asked)) return json(400, { error: "`commit` is a commit's full id" });
      return json(200, { pushed: (await ctx.network.commitThere(asked)) ?? null });
    }
    if (ref === undefined) return json(200, { pushed: (await ctx.network.pushedThere()) ?? null });
    return ofPushed(ctx.network, ref, what, url.searchParams.get("from") ?? "0");
  }
  return json(404, { error: `no such endpoint: ${method} ${path} (this agent serves API v${API})` });
}

/** How long a router has to answer about one job: its log's part comes with it. */
const PUSHED_JOB_MS = 10_000;

/** A job pushed from here, by its id or the start of it: what its router says of it, a part of its log, or its end. */
async function ofPushed(
  network: Pick<Network, "askPushed">,
  ref: string,
  what: string | undefined,
  from: string,
): Promise<Response> {
  if (!/^[0-9]+$/.test(from)) return json(400, { error: "`from` is a byte, from 0" });
  const path = `/${ref}${what === undefined ? "" : `/${what}`}`;
  const asked = await network.askPushed(path, what === "log" ? { from: Number(from) } : {}, PUSHED_JOB_MS);
  if (asked === undefined) return json(404, { error: "no such job" });
  const { router } = asked;
  if ("why" in asked) return json(502, { router, error: asked.why });
  const { res } = asked;
  if (what === "log" && res.ok) {
    const headers = ["x-log-from", "x-log-next", "x-log-done"].flatMap((name) => {
      const value = res.headers.get(name);
      return value === null ? [] : [[name, value] as [string, string]];
    });
    return new Response(res.body, { headers: [["content-type", "application/octet-stream"], ...headers] });
  }
  const { job: its, error } = await saidIn(res);
  const job = readPushed(its);
  if (res.ok && job !== undefined) return json(200, { router, job });
  return json(res.ok ? 502 : res.status, { router, error: String(error ?? `it answered ${res.status}`).slice(0, 200) });
}

/** The usual time of each of `jobs` that has one, by id: the median of its project and name's passed runs lately. */
function usualOf(queue: Queue, jobs: readonly Job[], now: number, repo?: string): Record<string, number> {
  const names = new Map(jobs.map((job) => [JSON.stringify([job.project, job.name]), job]));
  const byName = queue.usualTimes([...names.values()], now - USUAL_MS, MIN_USUAL, repo);
  const usual: Record<string, number> = {};
  for (const job of jobs) {
    const ms = byName.get(JSON.stringify([job.project, job.name]));
    if (ms !== undefined) usual[job.id] = ms;
  }
  return usual;
}

/** The same of runs for each job's own repository alone: whoever pushed it named its project as they liked. */
function usualOfRepos(queue: Queue, jobs: readonly Job[], now: number): Record<string, number> {
  const byRepo = Map.groupBy(jobs, (job) => job.repo ?? "");
  return Object.assign({}, ...[...byRepo].map(([repo, its]) => usualOf(queue, its, now, repo)));
}

/** `POST /v1/jobs`: queues the job and streams its events while the connection holds it (`Event`). */
async function submit(req: Request, ctx: Context): Promise<Response> {
  const request = parseRequest(await body(req));
  if (typeof request === "string") return json(400, { error: request });
  if (ctx.refusing()) return json(503, { error: "the agent is stopping: try again" });
  try {
    const { job, res } = hold(ctx, (send) => ctx.queue.submit(request, send));
    ctx.findPullRequest(job);
    return res;
  } catch (error) {
    if (error instanceof Refused) return json(400, { error: error.message });
    throw error;
  }
}

/** Streams a job's events to its run, which holds the job by the connection. `begin` is given where they go. */
function hold(ctx: Context, begin: (send: (event: Event) => void) => Job): { job: Job; res: Response } {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let id: string | undefined;
  let beat: ReturnType<typeof setInterval> | undefined;
  let over = false;
  const finish = () => {
    over = true;
    clearInterval(beat);
    ctx.streams.delete(close);
  };
  const close = () => {
    finish();
    try {
      controller.close();
    } catch {
      // Already closed.
    }
  };
  const send = (event: Event) => {
    try {
      controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
    } catch {
      // The run is gone: `cancel` says so.
      return;
    }
    // The job is over for its run: nothing more comes.
    if (event.event === "ended" || event.event === "canceled") close();
  };
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
    cancel() {
      finish();
      if (id !== undefined) ctx.queue.leave(id);
    },
  });
  const job = begin(send);
  id = job.id;
  // One that ended before its run took it back has said all there is.
  if (!over) {
    beat = setInterval(() => send({ event: "heartbeat" }), ctx.heartbeatMs);
    ctx.streams.add(close);
  }
  return { job, res: new Response(stream, { headers: { "content-type": "application/x-ndjson" } }) };
}

/**
 * `POST /v1/coming`: keeps a run, with the jobs it is still to queue, while its connection is open (`Coming`). The first
 * line says the id its changes go to (`POST /v1/coming/{id}`); then a heartbeat now and then. A connection the agent
 * closes, as it stops, isn't the run's end: it goes on, and says itself to the next agent.
 */
async function come(req: Request, ctx: Context): Promise<Response> {
  const run = parseRunToCome(await body(req));
  if (typeof run === "string") return json(400, { error: run });
  if (ctx.taken(run)) return json(409, { error: "it was taken for gone, and another process goes on with it" });
  const encoder = new TextEncoder();
  const { id, remove } = ctx.coming.add(run);
  let beat: ReturnType<typeof setInterval> | undefined;
  let close: (() => void) | undefined;
  const over = () => {
    clearInterval(beat);
    if (close !== undefined) ctx.streams.delete(close);
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (line: unknown) => controller.enqueue(encoder.encode(`${JSON.stringify(line)}\n`));
      send({ id });
      beat = setInterval(() => send({ event: "heartbeat" }), ctx.heartbeatMs);
      close = () => {
        over();
        controller.close();
      };
      ctx.streams.add(close);
    },
    cancel: () => {
      over();
      remove();
    },
  });
  return new Response(stream, { headers: { "content-type": "application/x-ndjson" } });
}

/** A run that isn't over, with its jobs and what those gave: nothing when it is over, or can't be finished. */
function runBefore(store: Store, id: string): RunBefore | undefined {
  const [run] = store.openRuns(id);
  if (run === undefined) return undefined;
  const jobs = store.jobsOfRun(id);
  const gave = jobs.flatMap((job) => {
    const its = store.gave(job.id);
    return its === undefined ? [] : [[job.id, its] as const];
  });
  return { run, jobs, gave: Object.fromEntries(gave) };
}

/** Stands for a body that isn't JSON. */
const NOT_JSON = Symbol("not JSON");

/** The request's JSON body: nothing when there is none, `NOT_JSON` when it isn't JSON. */
async function body(req: Request): Promise<unknown> {
  try {
    const text = await req.text();
    return text === "" ? undefined : JSON.parse(text);
  } catch {
    return NOT_JSON;
  }
}

function json(status: number, value: unknown): Response {
  return Response.json(value, { status });
}

function notAllowed(allow: string): Response {
  return Response.json({ error: `use ${allow}` }, { status: 405, headers: { allow } });
}
