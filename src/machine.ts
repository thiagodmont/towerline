import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Commits, commitInto, notACommit } from "./boxes.ts";
import { type HasLabels, labelsNamed, lacking } from "./labels.ts";
import { LOG_CAP } from "./logs.ts";
import { type MachineView, slotsGiven } from "./machines.ts";
import {
  type EndState,
  type Job,
  type JobRequest,
  NotNow,
  type Placed,
  type Remote,
  type Started,
  type Status,
  type Target,
  weightAway,
} from "./model.ts";
import { endOf, isStepsResult, type StepsResult } from "./remote.ts";
import { mayRun, shownRepository } from "./repositories.ts";
import { aloneRemoved, type Container, MACHINE, sameName } from "./routing.ts";
import { printable } from "./run.ts";
import { suits } from "./workflows.ts";

/*
 * The router's side of the jobs its runners run (docs/plan/machines.md › A job there): `machine`, one target whatever
 * number of runners there are. It starts nothing itself: a runner asks, is given a job, and reports on it.
 */

/** A runner's silence after which its job is lost. Later than the runner stops it (`ALONE_MS`), so none runs on. */
export const LOST_MS = 12 * 60_000;
/** The most one look at a job adds to its runner's silence: a router that slept listens for as long again. */
export const MOST_TICK_MS = 30_000;
/** How long after its last ask was answered a runner is still there: it asks again at once. */
const BETWEEN_ASKS_MS = 5_000;
/** How long a runner has to say it has the job it was given, before another is asked. */
const TAKE_MS = 30_000;
/** How long a started job waits for a runner to take it. */
const NO_TAKER_MS = 2 * 60_000;

/** What a runner is given of a job: all it needs to run it, and no more. */
export interface GivenJob {
  id: string;
  project: string;
  name: string;
  weight: number;
  commit: string;
  branch?: string;
  /** The repository's URL: named as its `origin`, never asked for anything there. */
  repo: string;
  /** What `towerline steps` runs, without its result's path. */
  spec: Record<string, unknown>;
  /** The container its steps run in there: never without it. */
  container?: Container;
  /** The locks that it holds, when that machine's own jobs are to wait for them too. */
  locks?: readonly string[];
}

/** What a runner says as it asks for a job, besides what it is. */
export interface Ask {
  /**
   * Its slots that no job uses or waits for, those in `jobs` counted too: fewer than none when it has fewer slots than
   * it had, or is about to stop.
   */
  free: number;
  /** The router's jobs it has. */
  jobs: string[];
}

/** How a runner says a job ended. */
export interface SaidEnd {
  exitCode: number | null;
  result?: StepsResult;
  /** It ended for another reason than its steps: canceled there, or the runner's agent stopped. */
  state?: "canceled" | "lost";
}

/** A runner's word on a job: its log from `at`, and how it ended, once all of its log is sent. */
export interface Report {
  at: number;
  log: Uint8Array;
  ended?: SaidEnd;
}

/** The router's answer: how much of the log it has, whether to stop the job, and whether its end is kept. */
export interface Answer {
  received: number;
  stop: boolean;
  ended: boolean;
}

/** What the runners' server asks of the target (`serveRunners`). */
export interface RunnersWork {
  next(name: string, ask: Ask, over: AbortSignal | undefined): Promise<GivenJob | undefined>;
  report(name: string, id: string, report: Report): Answer;
  /** The file of a job's commit, for the runner that has the job. */
  bundle(name: string, id: string): string | undefined;
}

/** What a body says as a runner asks, checked, or what is wrong with it. */
export function parseAsk(body: Record<string, unknown>): Ask | string {
  const { free, jobs } = body;
  if (!Number.isSafeInteger(free)) return "`free` is a whole number";
  if (!Array.isArray(jobs) || !jobs.every((id) => typeof id === "string")) return "`jobs` is a list of jobs' ids";
  // A job named twice is one: a runner's jobs count against the slots it says are free.
  return { free: free as number, jobs: [...new Set(jobs)] };
}

/** A runner's report, checked, or what is wrong with it. */
export function parseReport(body: Record<string, unknown>): Report | string {
  const { at, log, ended } = body;
  if (!Number.isSafeInteger(at) || (at as number) < 0) return "`at` is a whole number, 0 or more";
  if (typeof log !== "string") return "`log` is the log's next bytes, in base64";
  const report: Report = { at: at as number, log: Buffer.from(log, "base64") };
  if (ended === undefined) return report;
  const { exitCode, result, state } = Object(ended) as Record<string, unknown>;
  if (exitCode !== null && !Number.isSafeInteger(exitCode)) return "`ended.exitCode` is a whole number or null";
  if (result !== undefined && !isStepsResult(result)) return "`ended.result` is what `towerline steps` writes";
  if (state !== undefined && state !== "canceled" && state !== "lost") return "`ended.state` is `canceled` or `lost`";
  report.ended = {
    exitCode: exitCode as number | null,
    ...(result === undefined ? {} : { result }),
    ...(state === undefined ? {} : { state }),
  };
  return report;
}

/** A job this target was given, until its end is kept. */
interface Handed {
  job: Job;
  /** The runner it was offered to, or that has it. */
  runner?: string;
  /** Every runner it was ever offered to: one may have it, though its answer was lost. */
  readonly offered: Set<string>;
  /** Called once a runner said it has it. */
  take: () => void;
  taken: boolean;
  /** Whether its commit was given to its runner: what is there can't be taken back. */
  sent: boolean;
  /** The folder of its commit's bundle: none on a standby. */
  folder?: string;
  /** Another here had it before (`follow`): what is left of its log makes room for the machine's, from the start. */
  anew?: true;
  received: number;
  stop: boolean;
  ended?: Exclude<Status, { state: "running" }>;
  /** How long its runner hasn't been heard, as counted at each look (`status`). */
  silent: number;
  looked: number;
}

/** A runner as it last asked. */
interface Asking extends Ask {
  heard: number;
  /** Answers the ask held now. */
  answer?: (job: GivenJob | undefined) => void;
}

export interface MachineTargetOptions {
  /** The machines the router knows (`Machines.views`). */
  machines: () => MachineView[];
  /** Whether the router listens for them, and why it can't now. */
  listening: () => { on: boolean; why?: string | undefined };
  /** The jobs that wait for a machine since before this one: it leaves them the machines they wait for, if it can. */
  ahead?: (job: Job) => readonly Placed[];
  commits: Commits;
  version: string;
  /**
   * On a standby: the machines are its router's, by whose name a job waits that this one can't give the machine there. They are
   * waited for wherever they are, and what each can do is what it said last.
   */
  away?: Away;
  /** Hears that a runner has room, and that a job ended: the queue looks then, not at its next turn. */
  onRoom?: () => void;
  onEnd?: (id: string) => void;
  /** Hears that a machine has another name, or was removed: jobs may wait for it alone. */
  onRenamed?: (from: string, to: string) => void;
  onRemoved?: (name: string) => void;
  say?: (line: string) => void;
  pushWaitMs?: number;
  pushPollMs?: number;
  takeMs?: number;
  noTakerMs?: number;
  lostMs?: number;
  /** How long after its last ask was answered a runner is still there (`BETWEEN_ASKS_MS`). */
  betweenMs?: number;
  now?: () => number;
}

/** What is another matter on a standby (docs/plan/standby-machines.md). */
export interface Away {
  router: string;
  /** Whether a machine that is there can be given a job from here: it has no commit of it, and takes not all that one says. */
  gives: (name: string, job: Placed) => boolean;
  /** Which locks a job holds on this machine, when it is the router itself: its own jobs wait for them too. */
  locks?: (job: Job) => readonly string[];
}

export class MachineTarget implements Target, RunnersWork {
  readonly name = MACHINE;
  readonly runsJobs = true;
  readonly runsCommands = true;
  readonly called = "another of your machines";
  readonly liveLog = true;
  /** A job that waits keeps its turn only on the runners that could run it: the others take the next. */
  readonly severalMachines = true;
  readonly #options: Required<Pick<MachineTargetOptions, "takeMs" | "noTakerMs" | "lostMs" | "betweenMs" | "now">> &
    MachineTargetOptions;
  readonly #handed = new Map<string, Handed>();
  readonly #asking = new Map<string, Asking>();
  /** Those waiting for a runner with room. */
  readonly #changed = new Set<() => void>();

  /**
   * On a standby alone: its container may be another in the middle of a job, and the machine goes on with it all the same. It says
   * the log from the start again: another container has none, and what is left of it in this one makes room for that.
   */
  readonly follow?: (job: Job) => void;

  constructor(options: MachineTargetOptions) {
    const times = { takeMs: TAKE_MS, noTakerMs: NO_TAKER_MS, lostMs: LOST_MS, betweenMs: BETWEEN_ASKS_MS };
    this.#options = { ...times, now: Date.now, ...options };
    if (options.away !== undefined)
      this.follow = (job) => {
        const runner = (job.remote as Remote).id;
        this.#handed.set(job.id, { ...this.#hands(job), runner, offered: new Set([runner]), taken: true, anew: true });
      };
  }

  /** A job as no runner has it yet. */
  #hands(job: Job): Handed {
    return {
      ...{ job, offered: new Set(), take: () => {}, taken: false, sent: false },
      ...{ received: 0, stop: false, silent: 0, looked: this.#options.now() },
    };
  }

  /** A machine that listens for no other has no such target. */
  off(): boolean {
    return !this.#options.listening().on;
  }

  unavailable(): string | undefined {
    const { why } = this.#options.listening();
    if (why !== undefined) return `it can't listen for other machines: ${why}`;
    if (this.#options.machines().length === 0) return "no machine was added (`towerline machines add`)";
    return undefined;
  }

  /** The systems its machines run, connected or not: any while none is known. */
  get systems(): readonly string[] | undefined {
    return this.#systemsOf(() => true);
  }

  get mostSlots(): number | undefined {
    return mostOf(this.#options.machines());
  }

  get machines(): readonly HasLabels[] {
    return haveOf(this.#options.machines());
  }

  paused(): readonly string[] {
    return this.#options.machines().flatMap((m) => (m.paused ? [m.name] : []));
  }

  /** Whether a machine connected now can make a container. */
  get containers(): boolean {
    return this.#canContain(this.#options.machines());
  }

  #canContain(machines: readonly MachineView[]): boolean {
    return machines.some((m) => (m.connected || this.#options.away !== undefined) && m.containers === true);
  }

  /** The same for the jobs of one repository: of the machines that may run them alone. */
  forRepository(
    repo: string,
    onMachine?: string,
  ): Pick<Target, "systems" | "mostSlots" | "containers" | "machines"> & { unavailable?: string } {
    const why = this.unavailable();
    if (why !== undefined) return { unavailable: why };
    const named = this.#options.machines().filter((m) => isFor(m, onMachine));
    if (named.length === 0) return { unavailable: noMachine(onMachine as string) };
    if (onMachine !== undefined && named[0]?.system === null) return { unavailable: neverSaid(onMachine) };
    const those = named.filter((m) => mayRun(m.projects, repo));
    if (those.length === 0) return { unavailable: noneMayRun(repo, "", onMachine) };
    return {
      systems: this.#systemsOf((m) => isFor(m, onMachine) && mayRun(m.projects, repo)),
      mostSlots: mostOf(those),
      machines: haveOf(those),
      // One that was named is waited for: what it said last counts, connected or not.
      ...(this.#canContain(those) || (onMachine !== undefined && those[0]?.containers === true)
        ? { containers: true }
        : {}),
    };
  }

  #systemsOf(which: (machine: MachineView) => boolean): readonly string[] | undefined {
    // While it can't listen, its list may be what can't be read.
    if (this.#options.listening().why !== undefined) return undefined;
    const systems = this.#options.machines().flatMap((m) => (m.system === null || !which(m) ? [] : [m.system]));
    return systems.length === 0 ? undefined : [...new Set(systems)].sort();
  }

  refuses(job: JobRequest): string | undefined {
    const why = notACommit(job, "another machine");
    const runsOn = job.steps?.runsOn ?? [];
    if (why !== undefined) return why;
    const those = this.#options.machines().filter((m) => isFor(m, job.onMachine));
    if (job.onMachine !== undefined && those.length === 0) return noMachine(job.onMachine);
    // Those known, connected or not: with none, it can't run jobs at all (`unavailable`).
    const known = those.filter((m) => m.system !== null);
    if (known.length === 0) return job.onMachine === undefined ? undefined : neverSaid(job.onMachine);
    /** Of the one that it is for, or of all. */
    const said = (one: string, none: string) =>
      job.onMachine === undefined ? `none of them ${none}` : `${job.onMachine} ${one}`;
    const able = known.filter((m) => runs(m, job));
    if (able.length === 0) {
      const contained = job.steps?.container !== undefined;
      if (contained && !known.some((m) => m.containers === true))
        return said("can't make the container it needs", "can make the container it needs");
      const which = `${runsOn.join(", ")}${contained ? " in a container" : ""}`;
      return said(`doesn't run ${which}`, `runs ${which}`);
    }
    const labels = job.labels ?? [];
    const having = able.filter((m) => has(m, labels));
    if (having.length === 0) return said(`doesn't have ${labelsNamed(labels)}`, `has ${labelsNamed(labels)}`);
    if (having.some((m) => mayRun(m.projects, job.repo))) return undefined;
    if (job.onMachine !== undefined) return noneMayRun(job.repo as string, "", job.onMachine);
    const can = [
      ...(able.length === known.length
        ? []
        : [job.steps?.container === undefined ? `run ${runsOn.join(", ")}` : "can make the container it needs"]),
      ...(labels.length === 0 ? [] : [`have ${labelsNamed(labels)}`]),
    ];
    return noneMayRun(job.repo as string, can.join(" and "));
  }

  labelsFor({ labels: _, ...job }: JobRequest): readonly (readonly string[])[] {
    if (this.refuses(job) !== undefined || this.unavailable() !== undefined) return [];
    return this.#options.machines().flatMap((m) => (could(m, job) ? [m.labels ?? []] : []));
  }

  awaits(job: Placed): readonly string[] {
    const { away, machines } = this.#options;
    const able = machines().filter((m) => could(m, job));
    if (able.some((m) => m.connected && !m.paused && this.#gives(m, job))) return [];
    // One that is there, and has it from its router alone.
    const names = able.map((m) => (away !== undefined && m.connected && !m.paused ? away.router : m.name));
    return [...new Set(names)];
  }

  #gives({ name }: MachineView, job: Placed): boolean {
    return this.#options.away?.gives(name, job) !== false;
  }

  able(job: Placed): readonly string[] {
    return this.#options.machines().flatMap((m) => (could(m, job) ? [m.name] : []));
  }

  fits(job: Pick<Job, "weight" | "steps" | "repo" | "labels">): boolean {
    return this.#options.machines().some((m) => could(m, job));
  }

  hasRoom(job: Placed, running: readonly Placed[], ahead: readonly Placed[] = []): boolean {
    return this.#pick(job, running, ahead) !== undefined;
  }

  /**
   * The runner a job goes to while `running` run: one there now that doesn't rest, of this version, with room for it, and
   * that no job `ahead` of it could be waiting for. Of several, the one with the most free slots, then by name.
   */
  #pick(job: Placed, running: readonly Placed[], ahead: readonly Placed[] = []): string | undefined {
    const there = this.#options.machines().flatMap((machine) => {
      const asking = this.#asking.get(machine.name);
      if (machine.paused || asking === undefined || machine.version !== this.#options.version || !this.#isThere(asking))
        return [];
      // What it has of this router's is counted below, from what runs: an ask may be older than the last end.
      const ours = asking.jobs.reduce((sum, id) => sum + heldBy(this.#handed.get(id)), 0);
      return [{ machine, free: Math.min(asking.free + ours, machine.most ?? Number.POSITIVE_INFINITY) }];
    });
    const most = (of: Placed) =>
      there
        .filter(({ machine, free }) => free >= weightAway(of) && could(machine, of) && this.#gives(machine, of))
        .reduce<(typeof there)[number] | undefined>(
          (best, one) => (best === undefined || one.free > best.free ? one : best),
          undefined,
        );
    const unplaced: Placed[] = [];
    for (const other of running) {
      if (other.id === job.id) continue;
      const runner = this.#handed.get(other.id)?.runner;
      const its = there.find(({ machine }) => machine.name === runner);
      if (its !== undefined) its.free -= weightAway(other);
      else if (runner === undefined) unplaced.push(other);
    }
    // Those started that no runner has yet go as they will: each to the one with the most room.
    for (const other of unplaced) {
      const its = most(other);
      if (its !== undefined) its.free -= weightAway(other);
    }
    for (const one of there)
      if (ahead.some((other) => could(one.machine, other) && this.#gives(one.machine, other))) one.free = 0;
    return most(job)?.machine.name;
  }

  #isThere(asking: Asking): boolean {
    return asking.answer !== undefined || this.#options.now() - asking.heard <= this.#options.betweenMs;
  }

  /** Bundles the job's commit and gives the job to a runner: started once the runner says it has it. */
  async start(job: Job): Promise<Started> {
    const { now, takeMs, noTakerMs, commits, away } = this.#options;
    const handed = this.#hands(job);
    this.#handed.set(job.id, handed);
    try {
      // A standby has none for them: each has it from the code host.
      if (away === undefined) {
        handed.folder = mkdtempSync(join(tmpdir(), "towerline-machine-"));
        await commitInto(commits, job, handed.folder, this.#options);
      }
      const until = now() + noTakerMs;
      // Of those no runner has yet, the ones started before it only: one started after leaves it the room it counted on.
      const others = () => {
        const all = [...this.#handed.values()];
        const before = all.indexOf(handed);
        return all.filter((h, i) => h.ended === undefined && (h.runner !== undefined || i < before)).map((h) => h.job);
      };
      while (!handed.taken) {
        if (this.off()) throw new Error("this machine listens for no other any more");
        // As it is now: the one machine that it is for may have another name since, or be gone.
        const { job } = handed;
        if (job.onMachine !== undefined && !this.#options.machines().some((m) => isFor(m, job.onMachine)))
          throw new Error(aloneRemoved(job.onMachine));
        // They ask their router again once that is back, and may be gone at any time: there it waits as before. So does one for a
        // machine that went before it was offered the job.
        const isUnheard = job.onMachine !== undefined && handed.offered.size === 0;
        if (now() >= until && (away !== undefined || isUnheard)) throw new NotNow("no machine took it");
        if (now() >= until) throw new Error("no machine with room for it took it: is one still connected?");
        // The one the queue started it for; if that one is gone, any with room rather than none.
        const runner = this.#pick(job, others(), this.#options.ahead?.(job)) ?? this.#pick(job, others());
        if (runner === undefined) {
          // It is with none, and one that could have it rests: it waits in the queue, for that one or for room on another.
          if (handed.offered.size === 0 && this.able(job).some((name) => this.paused().includes(name)))
            throw new NotNow("the machines that could run it are paused");
          await this.#change(Math.min(1000, noTakerMs));
          continue;
        }
        handed.runner = runner;
        handed.offered.add(runner);
        const taken = new Promise<void>((resolve) => {
          handed.take = resolve;
        });
        this.#offer(runner);
        await Promise.race([taken, sleep(takeMs)]);
        if (!handed.taken) delete handed.runner;
      }
      handed.looked = now();
      return { log: null, remote: { id: handed.runner as string } };
    } catch (error) {
      this.#drop(job.id);
      throw error;
    }
  }

  async #change(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#changed.add(resolve);
    await Promise.race([promise, sleep(ms)]);
    this.#changed.delete(resolve);
  }

  /** The job a runner was given and hasn't said it has. */
  #due(name: string): GivenJob | undefined {
    for (const { job, runner, taken, ended } of this.#handed.values()) {
      if (runner !== name || taken || ended !== undefined) continue;
      const locks = this.#options.away?.locks?.(job) ?? [];
      return { ...given(job), ...(locks.length === 0 ? {} : { locks }) };
    }
    return undefined;
  }

  #offer(name: string): void {
    const asking = this.#asking.get(name);
    const due = this.#due(name);
    if (due !== undefined) asking?.answer?.(due);
  }

  /** A runner asks: what it has is noted, and it is given a job, or nothing once `over` (not held without it). */
  async next(name: string, ask: Ask, over: AbortSignal | undefined): Promise<GivenJob | undefined> {
    const { now, onRoom } = this.#options;
    this.#asking.get(name)?.answer?.(undefined);
    const asking: Asking = { ...ask, heard: now() };
    this.#asking.set(name, asking);
    for (const id of ask.jobs) this.#has(name, id);
    // It had this one, and hasn't any more: its agent started again.
    for (const [id, { runner, taken, ended }] of this.#handed) {
      if (runner === name && taken && ended === undefined && !ask.jobs.includes(id)) {
        this.#end(id, "lost", `\`${name}\` doesn't have it any more (its agent started again?)`);
      }
    }
    // Given before, and the answer was lost.
    const due = this.#due(name);
    if (due !== undefined || over === undefined || over.aborted) return due;
    const { promise, resolve } = Promise.withResolvers<GivenJob | undefined>();
    asking.answer = resolve;
    const end = () => resolve(undefined);
    over.addEventListener("abort", end, { once: true });
    for (const wake of this.#changed) wake();
    onRoom?.();
    const job = await promise;
    over.removeEventListener("abort", end);
    delete asking.answer;
    asking.heard = now();
    return job;
  }

  /** Notes that a runner has a job, when it was ever offered to it and no other has it. Says whether it is its own. */
  #has(name: string, id: string): Handed | undefined {
    const handed = this.#handed.get(id);
    if (handed === undefined || !handed.offered.has(name)) return undefined;
    if (!handed.taken) {
      handed.runner = name;
      handed.taken = true;
      handed.take();
    }
    if (handed.runner !== name) return undefined;
    handed.silent = 0;
    handed.looked = this.#options.now();
    return handed;
  }

  report(name: string, id: string, { at, log, ended }: Report): Answer {
    const handed = this.#has(name, id);
    // Not its own, or over here (the router's agent started again): it stops, and has nothing more to say.
    if (handed === undefined || handed.ended !== undefined)
      return { received: at + log.length, stop: true, ended: true };
    const { received, job } = handed;
    // From elsewhere than where the last ended (an answer was lost): told where to go on from.
    if (at !== received) return { received, stop: handed.stop, ended: false };
    if (job.log !== null && received < LOG_CAP && log.length > 0) {
      this.#write(job.log, log.subarray(0, LOG_CAP - received), handed.anew);
      delete handed.anew;
    }
    handed.received += log.length;
    if (ended !== undefined) this.#endAs(handed, ended);
    return { received: handed.received, stop: handed.stop, ended: handed.ended !== undefined };
  }

  bundle(name: string, id: string): string | undefined {
    const handed = this.#has(name, id);
    if (handed === undefined || handed.ended !== undefined) return undefined;
    // Asked again here, whatever was decided when it was offered: this is where the repository leaves the router.
    const machine = this.#options.machines().find((m) => m.name === name);
    if (!handed.sent && (machine === undefined || !mayRun(machine.projects, handed.job.repo))) return undefined;
    if (handed.folder === undefined) return undefined;
    handed.sent = true;
    return join(handed.folder, "job.bundle");
  }

  /**
   * What a machine is given changed. A job it was offered, and may run no more, goes to another, one it took without its
   * commit yet is lost, and one it has the commit of goes on: these are said. One that rests keeps those it took.
   */
  limited(name: string): Pick<Job, "project" | "name">[] {
    const machine = this.#options.machines().find((m) => m.name === name);
    const goOn: Pick<Job, "project" | "name">[] = [];
    for (const [id, handed] of this.#handed) {
      const { job, runner, taken, sent, ended } = handed;
      const may = machine !== undefined && mayRun(machine.projects, job.repo);
      if (ended !== undefined || (may && (!machine.paused || (taken && runner === name)))) continue;
      if (sent && runner === name) goOn.push({ project: job.project, name: job.name });
      if (sent) continue;
      handed.offered.delete(name);
      if (runner !== name) continue;
      if (taken) this.#end(id, "lost", `\`${name}\` may not run its project any more`);
      else {
        delete handed.runner;
        // Its wait for that one's word is over: another is asked at once.
        handed.take();
      }
    }
    for (const wake of this.#changed) wake();
    this.#options.onRoom?.();
    return goOn;
  }

  /**
   * A machine has other labels, or rests, or no more: the ask it holds is answered at once, as it hears that with it. With none
   * held, it says the old labels with its next (`serveRunners`). A job that waited for this may go there now, and one it has
   * already goes on.
   */
  told(name: string): void {
    this.#asking.get(name)?.answer?.(undefined);
    for (const wake of this.#changed) wake();
    this.#options.onRoom?.();
  }

  /** The jobs that a machine has now, until each has ended. */
  jobsOf(name: string): Job[] {
    return [...this.#handed.values()].flatMap(({ job, runner, taken, ended }) =>
      taken && runner === name && ended === undefined ? [job] : [],
    );
  }

  /** A machine has another name: what it runs, was offered, or waits for it alone is its still. */
  renamed(from: string, to: string): void {
    const asking = this.#asking.get(from);
    this.#asking.delete(from);
    if (asking !== undefined) this.#asking.set(to, asking);
    for (const handed of this.#handed.values()) {
      if (handed.offered.delete(from)) handed.offered.add(to);
      if (handed.runner === from) handed.runner = to;
      if (handed.job.onMachine !== undefined && sameName(handed.job.onMachine, from))
        handed.job = { ...handed.job, onMachine: to };
    }
    this.#options.onRenamed?.(from, to);
    // Its ask is answered now: it hears its name with that.
    asking?.answer?.(undefined);
    for (const wake of this.#changed) wake();
  }

  /** A machine was removed: what it ran is lost, and its name, given again, is another's. */
  removed(name: string): void {
    this.#asking.get(name)?.answer?.(undefined);
    this.#asking.delete(name);
    for (const [id, handed] of this.#handed) {
      handed.offered.delete(name);
      if (handed.runner !== name) continue;
      if (handed.taken) this.#end(id, "lost", `\`${name}\` was removed`);
      else delete handed.runner;
    }
    this.#options.onRemoved?.(name);
    for (const wake of this.#changed) wake();
  }

  async status(job: Job): Promise<Status> {
    const handed = this.#handed.get(job.id);
    if (handed === undefined) return { state: "lost", exitCode: null };
    const { now, lostMs } = this.#options;
    if (handed.ended === undefined) {
      const at = now();
      handed.silent += Math.min(Math.max(0, at - handed.looked), MOST_TICK_MS);
      handed.looked = at;
      if (handed.silent >= lostMs) {
        const minutes = Math.round(lostMs / 60_000);
        this.#end(job.id, "lost", `\`${handed.runner}\` wasn't heard from for ${minutes} minutes`, false);
      }
    }
    return handed.ended ?? { state: "running" };
  }

  /** Its log is in its file already, as it came. */
  async logs(_job: Job): Promise<string | null> {
    return null;
  }

  /** Its end is kept: nothing of it is needed after. */
  kept(job: Pick<Job, "id">): void {
    this.#drop(job.id);
  }

  /** Its runner hears it at its next report. */
  async cancel(job: Job): Promise<void> {
    const handed = this.#handed.get(job.id);
    if (handed !== undefined) handed.stop = true;
  }

  /** No one follows it any more: its runner is told to stop it, as for any job the router doesn't know. */
  async abandon(job: Job): Promise<void> {
    this.#drop(job.id);
  }

  #drop(id: string): void {
    const handed = this.#handed.get(id);
    this.#handed.delete(id);
    if (handed !== undefined) lets(handed);
  }

  #endAs(handed: Handed, { state, ...end }: SaidEnd): void {
    const ended = state === undefined ? endOf(end) : { state, exitCode: end.exitCode };
    handed.ended = ended;
    lets(handed);
    this.#options.onEnd?.(handed.job.id);
  }

  /** Ends a job its runner won't, saying why in its log. */
  #end(id: string, state: EndState, why: string, tell = true): void {
    const handed = this.#handed.get(id) as Handed;
    handed.ended = { state, exitCode: null };
    if (handed.job.log !== null) this.#write(handed.job.log, `\ntowerline: ${why}: the job is ${state}\n`);
    lets(handed);
    if (tell) this.#options.onEnd?.(id);
  }

  #write(path: string, text: string | Uint8Array, anew = false): void {
    try {
      writeFileSync(path, text, { mode: 0o600, flag: anew ? "w" : "a" });
    } catch (error) {
      this.#options.say?.(`couldn't keep a job's log: ${(error as Error).message}`);
    }
  }
}

/** Lets go of a job's bundle. */
function lets({ folder }: Handed): void {
  if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
}

/** Whether a machine has all of a job's labels. */
function has(machine: MachineView, labels: JobRequest["labels"]): boolean {
  return lacking(labels, machine.labels ?? []).length === 0;
}

/** What each of these machines has, but for one that never said its system. */
function haveOf(machines: readonly MachineView[]): HasLabels[] {
  return machines.flatMap(({ system, labels }) => (system === null ? [] : [{ system, labels: [...(labels ?? [])] }]));
}

/** Whether a job for this one machine, or for any, is for it: by its name, which no two have. */
const isFor = ({ name }: MachineView, onMachine: string | undefined): boolean =>
  onMachine === undefined || sameName(name, onMachine);

/** Why one whose agent never told this router what it is can be sent no job of its own: whether it could run it isn't known. */
const neverSaid = (name: string): string => `${printable(name)} never said what it runs: start Towerline there first`;

const noMachine = (name: string): string => `no machine is called ${printable(name)} now`;

/**
 * Whether a machine could ever run a job: it is the one that it is for, runs the system asked for, with slots enough, has its
 * labels, and may run its project.
 */
function could(machine: MachineView, { weight, steps, repo, labels, onMachine }: Omit<Placed, "id">): boolean {
  return (
    isFor(machine, onMachine) &&
    has(machine, labels) &&
    (slotsGiven(machine) ?? 0) >= weightAway({ weight }) &&
    runs(machine, { steps }) &&
    mayRun(machine.projects, repo)
  );
}

/** The slots a job handed to a runner takes there; none for one it wasn't. */
function heldBy(handed: Handed | undefined): number {
  return handed === undefined ? 0 : weightAway(handed.job);
}

/** The most slots one of them gives: not known while one hasn't said, which may have more than the others. */
function mostOf(machines: readonly MachineView[]): number | undefined {
  const slots = machines.map(slotsGiven);
  return slots.length === 0 || slots.includes(null) ? undefined : Math.max(...slots.map(Number));
}

/** Why no machine takes a job that some could run, and what changes it. `can`: what those that could do. */
function noneMayRun(repo: string, can = "", onMachine?: string): string {
  const which = `${printable(shownRepository(repo))} (\`towerline machines limit\` changes that)`;
  if (onMachine !== undefined) return `${onMachine} may not run ${which}`;
  const those = can === "" ? "none of them" : `none of those that ${can}`;
  return `${those} may run ${which}`;
}

/**
 * Whether a machine runs the system, and the processor, a job asks for. A job in a container has Linux on any that can
 * make one, and nothing on one that can't.
 */
function runs({ system, arch, containers }: MachineView, { steps }: { steps?: Job["steps"] | undefined }): boolean {
  if (steps?.container !== undefined) return containers === true && suits(steps, { system: "linux", arch });
  return system !== null && suits(steps ?? { runsOn: [] }, { system, arch });
}

function given(job: Job): GivenJob {
  const { id, project, name, commit, branch, repo, steps } = job;
  return {
    id,
    project,
    name,
    // There it is a job like any other: one that takes none of this machine's slots takes one of its.
    weight: weightAway(job),
    commit: commit as string,
    ...(branch === undefined ? {} : { branch }),
    repo: repo as string,
    spec: steps?.spec ?? {},
    ...(steps?.container === undefined ? {} : { container: steps.container }),
  };
}

/** A wait that keeps no process alive. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref?.());
}
