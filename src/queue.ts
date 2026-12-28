import { appendFileSync } from "node:fs";
import type { Ahead, Event, FullAt, LockAhead } from "./api.ts";
import type { PullRequest } from "./codehost.ts";
import { CUT_MS } from "./coming.ts";
import { keepIts, pruneFiles } from "./files.ts";
import { labelsProblem, noneHas } from "./labels.ts";
import { logOf, pruneLogs } from "./logs.ts";
import {
  type Ended,
  type EndThere,
  handedBy,
  invalid,
  type Job,
  type JobRequest,
  type JobState,
  LocalTarget,
  NotNow,
  type Placed,
  StartCanceled,
  StartRefused,
  type StartTurn,
  type Status,
  type Target,
  takes,
  type Usage,
} from "./model.ts";
import { placeOf, Refusals, type RefusalTimes, type Starting } from "./refusals.ts";
import { aloneRemoved, type KnownTarget, machineOf, noTargetHere, sameName, targetsHere } from "./routing.ts";
import { Unsaved } from "./saving.ts";
import { ableAmong, type LockWait, lockWaits, schedule } from "./scheduler.ts";
import type { Machine } from "./standby.ts";
import { MoveRefused, type Store } from "./store.ts";

/** How long a target that says nothing of a job is asked about it before that is given up, and once it was canceled. */
const SILENT = { ms: 24 * 3600_000, canceledMs: 10 * 60_000 };

/** A request the queue won't take, and why. */
export class Refused extends Error {}

/** An end reported without the token of the job's run. */
export class NotYours extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotYours";
  }
}

/** Something a job's run is told. */
export type Listener = (event: Event) => void;

/**
 * How many jobs of one target are asked after at a time: each may be a program of its provider's that runs here, and a
 * standby may give back hundreds of jobs.
 */
const ASKED_AT_ONCE = 16;

/** Where a refusal of a job by a target holds (`Target.scope`). */
const placeIn = (target: Target, job: Placed): string => placeOf(target.name, target.scope?.(job));

/**
 * The queue the agent owns: its store, its targets and the runs waiting on it. Every change (a job in, a job's end, a
 * run gone) is followed by a scheduling pass; the passes run one at a time, so no slot is handed out twice.
 */
export class Queue {
  readonly local: LocalTarget;
  readonly #targets: readonly Target[];
  readonly #store: Store;
  /** The runs connected to the agent, by job. */
  readonly #listeners = new Map<string, Listener>();
  /** Who each waiting run was last told it waits behind. */
  readonly #told = new Map<string, string>();
  /** Each run's token, by job: the run alone may report its job's end. */
  readonly #tokens = new Map<string, string>();
  /** The jobs that keep their log, until they end: each gets a file in `#logs` when it starts. */
  readonly #keepLog = new Set<string>();
  readonly #logs: string | undefined;
  /** The files the jobs keep, and whether the old ones are being removed. */
  readonly #files: string | undefined;
  #pruning = false;
  /** Asked to look at them again meanwhile: whose are still to be left then. */
  #pruneNext: readonly string[] | undefined;
  /** How busy the machine was over a stretch (a job's wait), when the agent reads it. */
  readonly #load: ((from: number, to: number) => number | null) | undefined;
  /** The running jobs asked to stop (`cancel`): their end, however it comes, is `canceled`. */
  readonly #canceling = new Set<string>();
  /** The running jobs asked to stop for a newer one (`replace`): that one's id, kept with their end. */
  readonly #replacing = new Map<string, string>();
  /** The jobs whose runs left, whose end the store couldn't keep yet: kept again before the next pass. */
  readonly #departing = new Set<string>();
  readonly #onError: (error: unknown) => void;
  /** The jobs being started on a target that runs them itself: running already, holding their room meanwhile. */
  readonly #dispatching = new Map<string, Promise<void>>();
  /** The jobs whose end the queue is keeping (their log, then their state): each is ended once. */
  readonly #finishing = new Set<string>();
  /** The targets that refused a start, and until when each takes no job. */
  readonly #refusals: Refusals;
  /** The newer job of each that was being started as that came to replace those that wait: when it is taken back. */
  readonly #overtaken = new Map<string, string>();
  /** The start of each job whose target has it and waits for a machine there: its provider may refuse it still. */
  readonly #unproven = new Map<string, Starting>();
  /** Why each job a target couldn't start didn't, until its end is kept. */
  readonly #unstarted = new Map<string, { state: "failed" | "canceled"; why: string }>();
  /** Why each job that no machine has the labels for, or whose one machine is gone, never runs, until the next pass ends it. */
  readonly #unlabelled = new Map<string, string>();
  /** The jobs a target couldn't stop, when asked: asked again each time they are followed, said once. */
  readonly #unstopped = new Set<string>();
  /** The jobs whose target couldn't say how they are doing, by how often in a row: said once, until it can. */
  readonly #unanswered = new Map<string, number>();
  /** How often the jobs that targets run themselves are asked after, while there are some. */
  readonly #followMs: number;
  readonly #silent: typeof SILENT;
  /** How long a target has to say how a job is doing. */
  readonly #askMs: number;
  /** How long a cloud's job goes on without the background run that left it. */
  readonly #leaveMs: number;
  /** Waits until what the queue has now is saved elsewhere (`Saving`), before anything of it is done outside. */
  readonly #saved: (() => Promise<void>) | undefined;
  /** The jobs that wait for that before they are started, by the target that is to: nothing of theirs is there. */
  readonly #unsaved = new Map<string, string>();
  /** How each job that ended there did, until what it has there is taken away and its end is kept. */
  readonly #ends = new Map<string, EndThere>();
  #follow: ReturnType<typeof setInterval> | undefined;
  /** The targets that are being asked how their jobs are doing. */
  readonly #polling = new Set<Target>();
  #pass: Promise<void> = Promise.resolve();
  #closed = false;
  #held = false;
  /** How long until a failed pass is tried again, doubling while passes fail: a store that comes back is noticed. */
  readonly #retryMs: number;
  #retryIn: number;
  #retry: ReturnType<typeof setTimeout> | undefined;

  /**
   * `onError` hears what made a scheduling pass fail (stderr by default). The queue keeps going: a failed pass is
   * tried again after `retryMs`, then twice as long each time it fails again, up to a minute. `logs` is the folder of
   * the jobs' logs: without it, no job keeps one; `files` is that of the files they keep. `labels` are those this machine
   * has now. `targets` are the others,
   * besides this machine's (`local`): each runs its jobs itself, asked how they are doing every `followMs`. `away` is the
   * router's machine on a standby, whose jobs wait for it (`LocalTarget.away`).
   */
  constructor(
    store: Store,
    {
      slots = 1,
      onError = report,
      retryMs = 1000,
      logs,
      files,
      load,
      labels,
      targets = [],
      followMs = 10_000,
      askMs = 60_000,
      silent = SILENT,
      leaveMs = CUT_MS,
      checkMs = 5 * 60_000,
      refusals,
      saved,
      away,
      hands,
    }: {
      slots?: number;
      away?: Machine | undefined;
      /** What hands the jobs of `local` to that machine, when it asks for them itself. */
      hands?: Target | undefined;
      onError?: (error: unknown) => void;
      retryMs?: number;
      logs?: string;
      files?: string;
      load?: (from: number, to: number) => number | null;
      labels?: () => readonly string[];
      targets?: readonly Target[];
      followMs?: number;
      askMs?: number;
      silent?: typeof SILENT;
      leaveMs?: number;
      checkMs?: number;
      refusals?: RefusalTimes;
      saved?: () => Promise<void>;
    } = {},
  ) {
    this.#store = store;
    this.#saved = saved;
    this.#refusals = new Refusals(() => this.#schedule(), refusals);
    this.#load = load;
    this.#logs = logs;
    this.#files = files;
    this.#onError = onError;
    this.#retryMs = retryMs;
    this.#retryIn = retryMs;
    this.#followMs = followMs;
    this.#silent = silent;
    this.#askMs = askMs;
    this.#leaveMs = leaveMs;
    this.local = new LocalTarget({
      slots,
      away,
      ...(labels === undefined ? {} : { labels }),
      onStart: (job) => {
        if (!this.#listeners.has(job.id)) throw new Error(`the run of job \`${job.id}\` is gone`);
      },
      // A local job runs in its run's terminal: the run stops it.
      onCancel: (job) => {
        const replacedBy = this.#replacing.get(job.id);
        this.#listeners.get(job.id)?.({ event: "cancel", ...(replacedBy === undefined ? {} : { replacedBy }) });
      },
      logOf: (job) => this.#logOf(job),
    });
    for (const target of targets) {
      if (target.name === this.local.name || targets.filter((t) => t.name === target.name).length > 1)
        throw new Error(`two targets are called \`${target.name}\``);
    }
    this.#targets = [hands === undefined ? this.local : handedBy(this.local, hands), ...targets];
    // Whether each can run jobs, checked again now and then (its login may come or go): checked first by whoever
    // made it, before the queue takes jobs.
    if (targets.some((t) => t.check !== undefined)) {
      this.#checks = setInterval(() => {
        // A target that can run jobs again takes those that wait for it: a pass after each check.
        for (const target of targets) {
          // Nothing is asked of a provider whose target is off.
          if (target.off?.() !== true) void target.check?.().then(() => this.#schedule(), this.#onError);
        }
        if (this.#serves) void this.#tidy();
      }, checkMs);
      this.#checks.unref?.();
    }
  }

  /**
   * Its key changed, or it was turned on: whether a target can run jobs is looked at now, when it is on, and those that wait for
   * it are given to it.
   */
  async lookAt(name: string): Promise<void> {
    this.#refusals.forget(name);
    await this.#on()
      .find((target) => target.name === name)
      ?.check?.();
    this.#schedule();
  }

  #checks: ReturnType<typeof setInterval> | undefined;
  /** Whether this is the queue of the agent that serves its folder (`recover`): another may only look. */
  #serves = false;

  /** What each target couldn't delete when it was last asked to: said once, not at every ask. */
  readonly #untidy = new Map<string, string>();

  /** Has the targets delete what they made for jobs no one follows; for `all` jobs, for up to `ms`, as the agent stops. */
  async #tidy(all = false, ms = Number.POSITIVE_INFINITY): Promise<void> {
    const asking = this.#targets.map(async (target) => {
      if (target.tidy === undefined) return;
      try {
        const its = target.tidy(all);
        await (ms === Number.POSITIVE_INFINITY
          ? its
          : within(its, ms, `what \`${target.name}\` made may still be there: it didn't answer`));
        this.#untidy.delete(target.name);
      } catch (error) {
        const why = message(error);
        if (this.#untidy.get(target.name) !== why) this.#onError(error);
        this.#untidy.set(target.name, why);
      }
    });
    await Promise.all(asking);
  }

  /**
   * Where a starting job's log goes, when it keeps one. Older logs are pruned then, but not those in use; when which
   * those are can't be read, nothing is pruned. Pruning never fails the start: what stopped it is only said.
   */
  #logOf(job: Job, keep = this.#keepLog.has(job.id)): string | null {
    this.pruneFiles([job.id]);
    if (this.#logs === undefined || !keep) return null;
    const path = logOf(this.#logs, job.id);
    this.pruneLogs(path);
    return path;
  }

  /** Removes the logs that are too old or too many, never one that a running job writes, nor `also`. */
  pruneLogs(...also: string[]): void {
    if (this.#logs === undefined) return;
    try {
      const inUse = this.#store.list("running").flatMap((j) => (j.log === null ? [] : [j.log]));
      pruneLogs(this.#logs, new Set([...inUse, ...also]), () => this.#store.failures(), {
        back: () => this.#store.givenBack(),
      });
    } catch (error) {
      console.error(
        `towerline agent: old logs weren't pruned: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Removes the old files of jobs, but not those of the jobs that run, nor of `others`. No start waits for it, and what
   * stopped it is only said. Asked while it does, it looks once more after.
   */
  pruneFiles(others: readonly string[]): void {
    if (this.#files === undefined || this.#closed) return;
    if (this.#pruning) {
      this.#pruneNext = [...(this.#pruneNext ?? []), ...others];
      return;
    }
    this.#pruning = true;
    const files = this.#files;
    void (async () => {
      const running = () => new Set([...this.#store.list("running").map((job) => job.id), ...others]);
      await pruneFiles(files, running, () => this.#store.failures());
    })()
      .catch((error: unknown) => {
        // Closed meanwhile: the next agent does it.
        if (!this.#closed) console.error(`towerline agent: old files weren't pruned: ${message(error)}`);
      })
      .finally(() => {
        this.#pruning = false;
        const next = this.#pruneNext;
        this.#pruneNext = undefined;
        if (next !== undefined) this.pruneFiles(next);
      });
  }

  /**
   * Ends what no one is left for, from before the agent started (`Store.abandon`). A job that runs on a cloud goes on: it
   * is followed from here, and its run takes it back (`take`). Not when this queue is a `copy`: the agent it is from may
   * follow it.
   */
  recover({ ms = 60_000, copy = false }: { ms?: number; copy?: boolean } = {}): Job[] {
    this.#serves = true;
    if (copy) return this.#store.abandon();
    const { ended, stopping } = this.#abandon(ms);
    for (const job of this.#store.list("running")) this.#followOn(job);
    void Promise.all(stopping).then(() => this.#tidy());
    return ended;
  }

  /** Whether a job that ran for another agent goes on from here: its target here can follow it. */
  follows(job: Job): boolean {
    return this.#goesOn(job);
  }

  /** Goes on with what was taken in from another agent's queue (`takeBack`), whose jobs still run on a cloud. */
  tookIn(jobs: readonly string[]): void {
    for (const id of jobs) {
      const job = this.#store.get(id);
      if (job?.state === "running") this.#followOn(job);
    }
    this.#schedule();
  }

  #followOn(job: Job): void {
    const target = this.#targets.find((t) => t.name === job.target) as Target;
    target.follow?.(job);
    if (job.remote?.waits === true) this.#unproven.set(job.id, this.#refusals.starts(placeIn(target, job)));
    this.#followedOn.add(job.id);
    this.#startFollowing();
  }

  /**
   * Whether a running job goes on with the next agent: its target runs it itself, where is known, and that target can
   * follow a job it didn't start. One asked to stop isn't followed on: only this agent knows that it was.
   */
  #goesOn(job: Job): boolean {
    // One that was turned off runs what it has to its end.
    const target = this.#targets.find((t) => t.name === job.target);
    return (
      job.state === "running" &&
      job.remote !== undefined &&
      target?.follow !== undefined &&
      // How it ended is kept, or it was never asked to stop.
      (this.#ends.has(job.id) || !this.#canceling.has(job.id))
    );
  }

  /** Whether a job goes on without its run on a standby (`leave`): one that a cloud runs, or is being asked to. */
  #goesOnAlone(job: Job): boolean {
    const target = this.#targets.find((t) => t.name === job.target);
    const isThere = job.state === "running" && !this.#canceling.has(job.id);
    return this.local.away !== undefined && isThere && target?.follow !== undefined;
  }

  /** The jobs that go on with no run there: from an agent before this one, until theirs comes; and those it left (`leave`). */
  readonly #followedOn = new Set<string>();
  /** When each of those that a run left is stopped (`leave`). */
  readonly #leaving = new Map<string, ReturnType<typeof setTimeout>>();

  /**
   * Lets go of the jobs followed on that a run in a terminal waited for, and that no run came to take back: as when that
   * run leaves, its job is stopped. A background run's goes on, as no one watches those: one that was left since this
   * agent started is stopped in its own time (`leave`).
   */
  unheld(): void {
    for (const id of [...this.#followedOn]) {
      if (this.#store.get(id)?.background === true) continue;
      this.#followedOn.delete(id);
      this.#leaveNow(id);
    }
  }

  /**
   * Ends what no one will be left for, as the agent stops (`recover`): the jobs a target runs itself that the next agent
   * can't follow are stopped there, asked again until they are, for up to `ms`. So is what it was making for one that was
   * starting.
   */
  async abandon(ms = 10_000): Promise<Job[]> {
    const by = Date.now() + ms;
    const { ended, stopping } = this.#abandon(ms);
    await Promise.all(stopping);
    if (this.#serves) await this.#tidy(true, Math.max(1, by - Date.now()));
    return ended;
  }

  #abandon(ms: number): { ended: Job[]; stopping: Promise<void>[] } {
    for (const id of [...this.#unsaved.keys()]) {
      // Canceled before it began: nothing of it is lost, nor is it for a next agent.
      if (this.#canceling.has(id)) this.#store.end(id, "canceled", null, this.#replacing.get(id) ?? null);
      else this.#unstart(id);
    }
    const ended = this.#store.abandon((job) => this.#goesOn(job));
    const by = Date.now() + ms;
    const stopping = ended.flatMap((job) => {
      const target = this.#targets.find((t) => t.name === job.target);
      return target?.runsJobs === true && job.remote !== undefined ? [this.#stopBy(target, job, by)] : [];
    });
    return { ended, stopping };
  }

  /**
   * Stops a job there that no one will follow, asking again each second until it is stopped or `by` comes: then what
   * stopped it is said, and the target's own limits are all that end it there.
   */
  async #stopBy(target: Target, job: Job, by: number): Promise<void> {
    for (;;) {
      try {
        const ms = Math.max(1, Math.min(this.#askMs, by - Date.now()));
        await within((target.abandon ?? target.cancel).call(target, job), ms, `\`${target.name}\` didn't answer`);
        return;
      } catch (error) {
        if (Date.now() + RETRY_STOP_MS >= by) {
          this.#onError(
            new Error(
              `couldn't stop job \`${job.id}\` on \`${target.name}\`, which may run it still: ${message(error)}`,
            ),
          );
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, RETRY_STOP_MS).unref?.());
      }
    }
  }

  /** The targets it has now: one this machine's settings turn off is as if it weren't there. */
  #on(): Target[] {
    return this.#targets.filter((t) => t.off?.() !== true);
  }

  /**
   * Its targets, by name, with the slots of those that have them: what a run checks its jobs against first. For the
   * jobs of `repo`, when it is given: a target may take those of some repositories only. And for those that one machine alone is
   * to run (`onMachine`).
   */
  targets(repo?: string, onMachine?: string): KnownTarget[] {
    return this.#on().map((t) => {
      const its = repo === undefined ? undefined : t.forRepository?.(repo, onMachine);
      const { systems, mostSlots, containers, machines } = its ?? t;
      const unavailable = its === undefined ? t.unavailable?.() : its.unavailable;
      const local = t.name === this.local.name ? this.local : undefined;
      const slots = local?.slots ?? mostSlots;
      const full = this.#refusals.allFull(t.name);
      return {
        name: t.name,
        ...(slots === undefined ? {} : { slots }),
        ...(systems === undefined ? {} : { systems: [...systems] }),
        ...(containers === true ? { containers } : {}),
        ...(local === undefined ? {} : { labels: [...local.labels], ...awayAs(local.away) }),
        ...(machines === undefined ? {} : { machines: [...machines] }),
        ...(unavailable === undefined ? {} : { unavailable }),
        ...(full.length === 0 ? {} : { full }),
        ...(t.room === undefined ? {} : { room: t.room }),
        ...(t.most === undefined ? {} : { most: t.most }),
        ...(t.plan === undefined ? {} : { plan: t.plan }),
        ...(t.sizes === undefined ? {} : { sizes: [...t.sizes] }),
        ...(t.size === undefined ? {} : { size: t.size }),
        ...(t.key === undefined ? {} : { key: t.key }),
      };
    });
  }

  /**
   * The waiting jobs that could never start with `slots` slots here: too heavy for them, and for every other target
   * they list. Such a job is refused when it is queued, so the slots don't go under it while it waits.
   */
  stranded(slots: number): Job[] {
    const others = this.#on().filter((t) => t.name !== this.local.name);
    return this.#store
      .list("queued")
      .filter(
        (job) =>
          job.targets.includes(this.local.name) &&
          (slots === 0 || job.weight > slots) &&
          !others.some((t) => job.targets.includes(t.name) && takes(t, job) && t.fits(job)),
      );
  }

  /** The waiting jobs that no target they list would ever start, as things are: what a machine may run was changed. */
  nowhere(): Job[] {
    const targets = this.#on();
    return this.#store
      .list("queued")
      .filter((job) => !targets.some((t) => job.targets.includes(t.name) && takes(t, job) && t.fits(job)));
  }

  /**
   * Those waiting that name labels, and that one machine of the user's alone could run: this one, or the other called
   * `name`. Without one of those labels there, they could run nowhere.
   */
  onlyOn(name?: string): Job[] {
    const on = this.#on();
    const able = ableAmong(on);
    return this.#store.list("queued").filter((job) => {
      const [first, ...others] = (job.labels ?? []).length === 0 ? [] : able(job);
      if (first === undefined || others.length > 0) return false;
      if (first === this.local.name) return name === undefined;
      const its = on.find((t) => t.name === first)?.able?.(job) ?? [];
      return its.length === 1 && its[0] === name;
    });
  }

  /** Gives this machine another number of slots, now: the jobs that wait for one start if there is room. */
  resize(slots: number): void {
    this.local.resize(slots);
    this.#schedule();
  }

  /** A target has room it hadn't: a job that waits for it may start. */
  look(): void {
    this.#schedule();
  }

  /** A target says a job of its own ended: it is asked how at once, not at its next turn. */
  async ended(id: string): Promise<void> {
    // It may end before its start is kept.
    await this.#dispatching.get(id);
    const job = this.#store.get(id);
    const target = this.#targets.find((t) => t.name === job?.target);
    if (!this.#closed && job?.state === "running" && target?.runsJobs === true) await this.#ask(target, job);
  }

  /** Why the queue won't take `request`, or nothing. */
  check(request: JobRequest): string | undefined {
    const here = this.#here(request);
    return typeof here === "string" ? here : invalid(here, this.#targets);
  }

  /**
   * A request with the targets it has here (`targetsHere`): one Towerline has that this agent didn't turn on is
   * skipped while another remains. Why none remains, when none does.
   */
  #here(request: JobRequest): JobRequest | string {
    const names = this.#on().map((t) => t.name);
    const none = noTargetHere(request.name, request.targets, names);
    if (none !== undefined) return none;
    const { targets, skipped } = targetsHere(request.targets, names);
    return skipped.length === 0 ? request : { ...request, targets };
  }

  /** Queues a job for a run that `listen`s for its events until it `leave`s. */
  submit(request: JobRequest, listen: Listener): Job {
    if (this.#closed) throw new Refused("the queue is closed: the agent is stopping");
    const here = this.#here(request);
    if (typeof here === "string") throw new Refused(here);
    const why = invalid(here, this.#targets);
    const unlabelled = why === undefined ? undefined : this.#forLabels(here);
    if (why !== undefined && unlabelled === undefined) throw new Refused(why);
    const token = crypto.randomUUID();
    const job = this.#store.add(here, token);
    if (request.keepLog === true) this.#keepLog.add(job.id);
    this.#listeners.set(job.id, listen);
    this.#tokens.set(job.id, token);
    // The older jobs it replaces are canceled once it is queued (its run told), and it doesn't wait behind them.
    let replaced = new Set<string>();
    try {
      replaced = new Set(this.#replaces(job, request.replace).map((old) => old.id));
      const all = this.#store.list("queued", "running");
      const ahead = this.#ahead(
        job,
        all.filter((other) => !replaced.has(other.id)),
      );
      // A running job it replaces holds its locks until it has stopped; a queued one it replaces reserves none.
      const lock = lockAhead(
        this.lockWaits(all.filter((other) => !replaced.has(other.id) || other.state === "running")).get(job.id),
      );
      this.#told.set(job.id, key(ahead, lock));
      listen({ event: "queued", job, ahead, ...(lock === undefined ? {} : { lock }), token });
    } catch (error) {
      // Its run never heard of it (or the jobs it replaces couldn't be read): take it back, so it can't be given a
      // slot no one holds.
      this.leave(job.id);
      throw error;
    }
    for (const id of replaced) void this.cancel(id, job.id).catch(this.#onError);
    if (unlabelled !== undefined) this.#unlabelled.set(job.id, unlabelled);
    this.#schedule();
    return job;
  }

  /**
   * A run takes back the job it had with an agent before this one, by its token: it hears of it as if it had been here all
   * along, its end too when that came meanwhile. Only a job a target ran itself: any other ended with that agent, or never
   * began, and says so (`MoveRefused`). With `keepLog` as it was queued: turned down there, it may run here yet.
   */
  take(id: string, token: string, listen: Listener, keepLog = false): Job {
    if (this.#closed) throw new Refused("the queue is closed: the agent is stopping");
    const job = this.#store.get(id);
    if (job === undefined) throw new MoveRefused(`no job \`${id}\``);
    if (!this.#store.isToken(id, token)) throw new NotYours(`only the run of job \`${id}\` can take it back`);
    const target = this.#targets.find((t) => t.name === job.target);
    if (target?.runsJobs !== true) throw new MoveRefused(`job \`${id}\` is ${job.state}: nothing runs it elsewhere`);
    if (job.state !== "running") {
      // One that never started there says only why.
      if (job.why === undefined) listen({ event: "started", job, remote: true });
      const gave = this.#store.gave(id);
      listen({
        event: "ended",
        job,
        ...(gave === undefined ? {} : { result: gave }),
        ...(job.why === undefined ? {} : { why: job.why }),
      });
      return job;
    }
    this.#followedOn.delete(id);
    clearTimeout(this.#leaving.get(id));
    this.#leaving.delete(id);
    this.#listeners.set(id, listen);
    this.#tokens.set(id, token);
    if (keepLog) this.#keepLog.add(id);
    const { url, waits } = job.remote ?? {};
    // One canceled meanwhile waits no more, whatever is kept of where it is: its run follows it to its end.
    if (waits === true && this.#unproven.has(id)) {
      listen({ event: "waiting", ahead: [], asked: { target: target.name, ...(url === undefined ? {} : { url }) } });
    } else listen({ event: "started", job, remote: true });
    const replacedBy = this.#replacing.get(id);
    if (this.#canceling.has(id)) listen({ event: "cancel", ...(replacedBy === undefined ? {} : { replacedBy }) });
    return job;
  }

  /**
   * Why `request` can run nowhere, when that is only for the labels it names: each user gives those, so it is a job of
   * the queue that fails, said where any other is, and not a request that is wrong for everyone. Nothing when it is for
   * anything else too.
   */
  #forLabels({ labels = [], ...rest }: JobRequest): string | undefined {
    const wrong = labels.length === 0 || labelsProblem(labels) !== undefined;
    if (wrong || invalid(rest, this.#targets) !== undefined) return undefined;
    const own = this.#on().filter((t) => rest.targets.includes(t.name) && t.labelsFor !== undefined);
    // What another has is nothing to one that is for a machine alone.
    if (rest.onMachine !== undefined) return own[0]?.refuses?.({ ...rest, labels });
    const why = noneHas(
      labels,
      own.flatMap((t) => t.labelsFor?.(rest) ?? []),
    );
    // One of the others may have them, and not take this job for what it is (its commit isn't pushed).
    const [but] = own.flatMap((t) => (t.unavailable?.() === undefined && t.refuses?.(rest)) || []);
    return but === undefined ? why : `${why}, and another of your machines can't take it: ${but}`;
  }

  /** A machine was removed: the jobs that wait for it alone fail, as nothing else is to run them. */
  removed(name: string): void {
    for (const job of this.#store.list("queued"))
      if (job.onMachine !== undefined && sameName(job.onMachine, name))
        this.#unlabelled.set(job.id, aloneRemoved(name));
    this.#schedule();
  }

  /** Fails the jobs that no machine has the labels for, or whose one machine is gone: nothing of them ran. */
  #endUnlabelled(): void {
    for (const [id, why] of this.#unlabelled) {
      if (this.#store.get(id)?.state === "queued") {
        const ended = this.#store.end(id, "failed", null, null, undefined, why);
        this.#listeners.get(id)?.({ event: "ended", job: ended, why });
        this.#listeners.delete(id);
        this.#tokens.delete(id);
        this.#told.delete(id);
        this.#keepLog.delete(id);
      }
      this.#unlabelled.delete(id);
    }
  }

  /** Says the pull request a job was run for, once found: only a job that has none yet. Whether it took it. */
  setPullRequest(id: string, pr: PullRequest): boolean {
    return this.#store.setPullRequest(id, pr);
  }

  /**
   * The older jobs a newer one replaces (`replace`): of its repository, project, name and branch, those still waiting,
   * and with `running` those that run too. A job without a branch or a repository replaces none: they say which runs
   * are of one line of work. What fails to cancel one is only said: the newer job is queued all the same.
   */
  #replaces(job: Job, replace: JobRequest["replace"]): Job[] {
    if (replace === undefined || job.branch === undefined || job.repo === undefined) return [];
    // The same repository too: two folders of one name (the project, by default) are other lines of work.
    const older = this.#store
      .list("queued", "running")
      .filter(
        (old) =>
          old.id !== job.id &&
          old.project === job.project &&
          old.repo === job.repo &&
          old.name === job.name &&
          old.branch === job.branch,
      );
    // One whose target is asked to start it may wait again: replaced then.
    for (const old of older) {
      if (this.#dispatching.has(old.id) || this.#unproven.has(old.id)) this.#overtaken.set(old.id, job.id);
    }
    return older.filter((old) => old.state === "queued" || replace === "running");
  }

  /**
   * A run says how its command ended, with its token: passed with exit code 0, failed otherwise; and what it measured
   * of its command, when it did.
   */
  end(id: string, exitCode: number | null, token: string, usage?: Usage): Job {
    const job = this.#store.get(id);
    if (job === undefined) throw new MoveRefused(`no job \`${id}\``);
    if (job.state !== "running") throw new MoveRefused(`job \`${id}\` is ${job.state}: only a running job ends`);
    if (this.#tokens.get(id) !== token) throw new NotYours(`only the run of job \`${id}\` can report its end`);
    if (this.#targets.find((t) => t.name === job.target)?.runsJobs === true) {
      throw new MoveRefused(`job \`${id}\` runs on \`${job.target}\`, which says how it ends`);
    }
    const state = this.#canceling.has(id) ? "canceled" : exitCode === 0 ? "passed" : "failed";
    this.local.ended(job, { state, exitCode });
    const ended = this.#store.end(
      id,
      state,
      exitCode,
      (state === "canceled" && this.#replacing.get(id)) || null,
      usage,
    );
    // Kept until the end is: a report retried after the store failed still ends it canceled.
    this.#canceling.delete(id);
    this.#replacing.delete(id);
    this.local.forget(job);
    this.#listeners.get(id)?.({ event: "ended", job: ended });
    this.#listeners.delete(id);
    this.#tokens.delete(id);
    this.#keepLog.delete(id);
    this.#schedule();
    return ended;
  }

  /**
   * A run's connection closed. A job it was waiting for is canceled; one it ran without saying how it ended, lost. One of
   * a background run, on a cloud, goes on for a moment more: its run may have been stopped as this agent is about to be (the
   * computer shuts down), and then the next one follows it. On a standby, where nobody stops a run by hand, it goes on to its
   * end, and what is left of its run then is gone on with (`Unfinished`).
   */
  leave(id: string): void {
    const job = this.#closed ? undefined : this.#store.get(id);
    const goesOn = job !== undefined && (this.#goesOn(job) || this.#goesOnAlone(job));
    if (job?.background === true && goesOn && !this.#followedOn.has(id)) {
      this.#listeners.delete(id);
      this.#tokens.delete(id);
      this.#followedOn.add(id);
      if (this.local.away !== undefined) return;
      const timer = setTimeout(() => {
        this.#leaving.delete(id);
        if (!this.#closed && this.#followedOn.delete(id)) this.#leaveNow(id);
      }, this.#leaveMs);
      timer.unref?.();
      this.#leaving.set(id, timer);
      return;
    }
    this.#leaveNow(id);
  }

  #leaveNow(id: string): void {
    this.#listeners.delete(id);
    this.#told.delete(id);
    this.#tokens.delete(id);
    this.#keepLog.delete(id);
    if (this.#closed) return;
    try {
      this.#depart(id);
    } catch (error) {
      // Kept as running or queued, it would hold its place: keep its end again before the next pass.
      this.#departing.add(id);
      this.#onError(error);
    }
    this.#schedule();
  }

  /**
   * Ends the job of a run that left: a queued one canceled, a running one lost. Lost too when it was asked to stop:
   * its run went away without saying it stopped the command, which may run still. One that a target runs itself is
   * stopped there, and ends `canceled` once the target says it has: it holds its room and locks until then.
   */
  #depart(id: string): void {
    this.#unstart(id);
    const job = this.#store.get(id);
    const target = this.#targets.find((t) => t.name === job?.target);
    if (job?.state === "queued") this.#store.left(id);
    else if (job?.state === "running" && target?.runsJobs === true) {
      if (this.#canceling.has(id)) return;
      this.#toStop(id);
      void this.#stopThere(target, job);
    } else if (job?.state === "running") {
      this.local.ended(job, { state: "lost", exitCode: null });
      this.#store.end(id, "lost");
      this.#canceling.delete(id);
      this.#replacing.delete(id);
      this.local.forget(job);
    }
  }

  /**
   * Cancels a job: a queued one at once (its run is told, and leaves); a running one is asked to stop, through its
   * target (for a local job, its run stops the command and reports its end, which is then `canceled`). Says the job as
   * it is now: `canceled`, or `running` still while it stops.
   */
  async cancel(id: string, replacedBy?: string): Promise<Job> {
    const job = this.#store.get(id);
    if (job === undefined) throw new MoveRefused(`no job \`${id}\``);
    if (job.state === "queued") {
      const canceled = this.#store.end(id, "canceled", null, replacedBy ?? null);
      this.#listeners.get(id)?.({ event: "canceled", job: canceled });
      this.#listeners.delete(id);
      this.#tokens.delete(id);
      this.#told.delete(id);
      this.#keepLog.delete(id);
      this.#schedule();
      return canceled;
    }
    if (job.state !== "running") throw new MoveRefused(`job \`${id}\` has ended already: it is ${job.state}`);
    const target = this.#targets.find((t) => t.name === job.target);
    // One that waits for a machine is followed from here by its run, which hears of the cancel and of its end.
    if (target !== undefined) this.#prove(target, job, false);
    this.#toStop(id);
    if (replacedBy !== undefined) this.#replacing.set(id, replacedBy);
    if (target?.runsJobs === true) {
      // Its run says so, and waits for its end as before: the target stops it.
      this.#listeners.get(id)?.({ event: "cancel", ...(replacedBy === undefined ? {} : { replacedBy }) });
      await this.#stopThere(target, job, true);
    } else await target?.cancel(job);
    return job;
  }

  /** Notes that a running job is to stop. Its target has from now on to answer, however long it said nothing before. */
  #toStop(id: string): void {
    if (!this.#canceling.has(id) && this.#unanswered.has(id)) this.#unanswered.set(id, 0);
    this.#canceling.add(id);
  }

  /**
   * Stops a job a target runs itself, once it has started there (`#dispatch` stops one that hadn't when it does). What
   * fails is said, and thrown with `rethrow`: the job is followed all the same, and ends when the target says.
   */
  async #stopThere(target: Target, job: Job, rethrow = false): Promise<void> {
    if (job.remote === undefined) return;
    try {
      await within(target.cancel(job), this.#askMs, `\`${target.name}\` didn't answer`);
      this.#unstopped.delete(job.id);
    } catch (error) {
      if (!this.#unstopped.has(job.id)) {
        this.#onError(new Error(`couldn't stop job \`${job.id}\` on \`${target.name}\`: ${message(error)}`));
      }
      this.#unstopped.add(job.id);
      if (rethrow) throw error;
    }
  }

  /** The jobs in these states (all of them with none), in the order they came. */
  list(...states: JobState[]): Job[] {
    return this.#store.list(...states);
  }

  get(id: string): Job | undefined {
    return this.#store.get(id);
  }

  /** The id that this machine ran a job of its standby under (`Store`). */
  ranFor(id: string): string | undefined {
    return this.#store.ranFor(id);
  }

  /** The jobs that ended at or after `since`, and those that run or wait now, in the order they came. */
  history(since: number): Job[] {
    return this.#store.history(since);
  }

  /** The ids of the jobs kept that a standby gave back (`Store`). */
  givenBack(): string[] {
    return this.#store.givenBack();
  }

  /** The ids of the jobs kept that failed or were lost (`Store`). */
  failures(): string[] {
    return this.#store.failures();
  }

  /** The usual time of each of these projects' jobs (by name), by `JSON.stringify([project, name])` (`Store`). */
  usualTimes(
    names: readonly Pick<Job, "project" | "name">[],
    since: number,
    least: number,
    repo?: string,
  ): Map<string, number> {
    return this.#store.usualTimes(names, since, least, repo);
  }

  /** The last `n` jobs that ended, newest first. */
  recent(n: number): Job[] {
    return this.#store.recent(n);
  }

  /** The last `n` jobs that ended of those a machine pushed, newest first. */
  recentOf(pushedBy: string, n: number): Job[] {
    return this.#store.recentOf(pushedBy, n);
  }

  /** Deletes the jobs that ended before `before`. Says how many. */
  prune(before: number): number {
    return this.#store.prune(before);
  }

  /**
   * Whether nothing runs or waits, nor is about to: no job queued or running, no run connected, no end left to keep.
   * Synchronous, so an agent can decide to stop on it before any other request is heard.
   */
  empty(): boolean {
    return (
      this.#listeners.size === 0 &&
      this.#departing.size === 0 &&
      this.#canceling.size === 0 &&
      this.#store.list("queued", "running").length === 0
    );
  }

  /** Whether it starts no job: those that wait are another's to start (a standby that gives its work back). */
  hold(held = true): void {
    const goesOn = this.#held && !held;
    this.#held = held;
    if (goesOn) this.#schedule();
  }

  /** Waits until no scheduling pass is left, counting those a pass asks for. */
  async idle(): Promise<void> {
    let pass: Promise<void>;
    do {
      pass = this.#pass;
      await pass;
    } while (pass !== this.#pass);
  }

  /** Stops scheduling: what comes after (runs leaving as the agent stops) changes nothing. */
  async close(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#retry);
    clearInterval(this.#follow);
    this.#follow = undefined;
    clearInterval(this.#checks);
    this.#refusals.close();
    await this.idle();
  }

  #schedule(): void {
    this.#pass = this.#pass
      .then(async () => {
        if (this.#closed) return;
        await this.#runPass();
        // It worked: a retry still waiting (from a minute's backoff) would only hold back the next one.
        clearTimeout(this.#retry);
        this.#retry = undefined;
        this.#retryIn = this.#retryMs;
      })
      .catch((error: unknown) => {
        this.#onError(error);
        this.#retryLater();
      });
  }

  /** Tries the pass again later, once: nothing else may come to ask for one. */
  #retryLater(): void {
    if (this.#closed || this.#retry !== undefined) return;
    this.#retry = setTimeout(() => {
      this.#retry = undefined;
      this.#schedule();
    }, this.#retryIn);
    this.#retry.unref?.();
    this.#retryIn = Math.min(this.#retryIn * 2, 60_000);
  }

  async #runPass(): Promise<void> {
    for (const id of this.#departing) {
      this.#depart(id);
      this.#departing.delete(id);
    }
    let freed = false;
    this.#endUnlabelled();
    try {
      freed = await this.#startDue();
    } finally {
      // Even when a start failed: what changed before it (a job that ended) is news to the runs that wait.
      if (!freed) this.#tellWaiting();
    }
    // A job that couldn't start leaves room for the next: look again.
    if (freed) this.#schedule();
  }

  /** Starts the jobs the scheduler gives a target now. Says whether one couldn't start, leaving room. */
  async #startDue(): Promise<boolean> {
    if (this.#held) return false;
    let freed = this.#refusals.any && this.#giveUp();
    const shut = (target: Target, job: Job) => this.#refusals.shut(placeIn(target, job));
    for (const start of schedule(this.#store.list("queued", "running"), this.#on(), shut)) {
      const job = this.#store.get(start.job);
      const target = this.#targets.find((t) => t.name === start.target);
      if (job?.state !== "queued" || target === undefined) continue;
      if (target.runsJobs === true) {
        // It refused one: another is asked for first, alone. The rest are looked at again, for their next target.
        if (shut(target, job)) freed = true;
        else this.#startThere(target, job);
        continue;
      }
      let log: string | null;
      try {
        ({ log } = await target.start(job));
      } catch {
        // Its run is gone: it waits for no one.
        if (this.#store.get(job.id)?.state === "queued") this.#store.end(job.id, "canceled");
        this.#listeners.delete(job.id);
        this.#keepLog.delete(job.id);
        freed = true;
        continue;
      }
      // Its run may have gone while the target started it: then it started for no one.
      if (this.#store.get(job.id)?.state !== "queued") {
        this.#undo(job);
        freed = true;
        continue;
      }
      let running: Job;
      try {
        running = this.#store.start(job.id, target.name, log, this.#load?.(job.createdAt, Date.now()) ?? null);
      } catch (error) {
        // Not kept as started (a full disk, say): the job stays queued for the next pass.
        this.#undo(job);
        throw error;
      }
      this.#told.delete(job.id);
      this.#listeners.get(job.id)?.({ event: "started", job: running });
    }
    return freed;
  }

  /** Fails the jobs that waited long enough for targets that refuse them (`Refusals`). Says whether there was one. */
  #giveUp(): boolean {
    const [on, jobs] = [this.#on(), this.#store.list("queued")];
    const able = ableAmong(on);
    let some = false;
    for (const job of jobs) {
      const names = able(job);
      const its = names.flatMap((name) => on.find((t) => t.name === name) ?? []);
      const places = its.map((target) => placeIn(target, job));
      const why = this.#refusals.hopeless(job.createdAt, places);
      const target = its[0];
      if (why === undefined || target === undefined) continue;
      some = true;
      const failed = this.#toStart(target, job);
      this.#unstarted.set(job.id, { state: "failed", why });
      void this.#finish(target, failed, { state: "failed", exitCode: null }, why).catch(this.#onError);
    }
    return some;
  }

  /**
   * Takes back a local start the queue couldn't keep. The local target only handed out the slot, and its run hasn't
   * heard: forgetting it is enough (cancelling it would tell the run to stop a command it never started).
   */
  #undo(job: Job): void {
    this.local.ended(job, { state: "canceled", exitCode: null });
    this.local.forget(job);
  }

  /**
   * Starts a job on a target that runs it itself: kept as running first, so it holds its room and locks while the
   * target is asked (which may take a while: no pass waits for it). Its log is always kept: it is all its run sees.
   */
  #startThere(target: Target, job: Job): void {
    const running = this.#toStart(target, job);
    const dispatched = this.#dispatch(target, running)
      .catch(this.#onError)
      .finally(() => {
        // Taken back, it may be on its way to its next target already.
        if (this.#dispatching.get(job.id) === dispatched) this.#dispatching.delete(job.id);
      });
    this.#dispatching.set(job.id, dispatched);
  }

  /** Keeps a job as running on a target that runs it itself, before that has it. */
  #toStart(target: Target, job: Job): Job {
    const load = this.#load?.(job.createdAt, Date.now()) ?? null;
    const running = this.#store.start(job.id, target.name, this.#logOf(job, true), load);
    // Followed from now: an end its start couldn't keep is kept again by the next poll.
    this.#startFollowing();
    return running;
  }

  /**
   * Asks the target to start a job, then tells its run where it runs. A start that fails fails the job, saying why: it
   * may have started there. One that the target refused, which surely made nothing, puts the job back in the queue. One
   * canceled or left meanwhile is stopped there at once. While its provider has no machine for it yet (`waits`), its run
   * waits on, told where: it is told that it runs once it has one (`#prove`).
   */
  async #dispatch(target: Target, job: Job): Promise<void> {
    let remote: Job["remote"];
    const place = placeIn(target, job);
    let start = this.#refusals.starts(place);
    const turn: StartTurn = {
      waits: () => {
        this.#refusals.over(start);
        if (this.#refusals.any) this.#schedule();
      },
      asks: () => {
        // Its commit came while its target took no job, as it refused another.
        if (this.#refusals.shut(place)) throw new NotNow(this.#refusals.full(place)?.why);
        start = this.#refusals.starts(place);
      },
    };
    try {
      if (this.#saved !== undefined && !(await this.#keptFirst(this.#saved, target, job))) {
        this.#refusals.over(start);
        return;
      }
      ({ remote } = await target.start(job, turn));
      if (remote?.waits !== true) this.#refusals.took(start);
    } catch (error) {
      if (error instanceof StartRefused) this.#refusals.refused(start, error);
      else this.#refusals.over(start);
      if ((error instanceof StartRefused || error instanceof NotNow) && this.#takeBack(target, job)) return;
      // Nothing was asked for, and won't be from here: it is for the agent that comes next, whether its run is there or not.
      if (error instanceof Unsaved && !this.#canceling.has(job.id)) {
        this.#store.takeBack(job.id, target.name);
        return;
      }
      const why = `it couldn't start on \`${target.name}\`: ${message(error)}`;
      // Canceled before it began (its commit was never pushed); otherwise failed. Nothing ran either way.
      const state = error instanceof StartCanceled ? "canceled" : "failed";
      // Kept until its end is: a poll that ends it later (the store failed) ends it the same.
      this.#unstarted.set(job.id, { state, why });
      await this.#finish(target, job, { state, exitCode: null }, why);
      return;
    }
    let started = job;
    try {
      if (remote === undefined) throw new Error(`\`${target.name}\` didn't say where it runs`);
      started = this.#store.setRemote(job.id, remote);
    } catch (error) {
      // Not kept: it can't be followed, so it ends lost, stopped there when its target said where it runs.
      this.#onError(new Error(`couldn't keep where job \`${job.id}\` runs: ${message(error)}`));
      this.#refusals.over(start);
      await this.#stopThere(target, { ...job, ...(remote === undefined ? {} : { remote }) });
      await this.#finish(target, job, { state: "lost", exitCode: null });
      return;
    }
    if (remote.waits === true) {
      this.#unproven.set(job.id, start);
      if (!this.#canceling.has(job.id)) {
        const asked = { target: target.name, ...(remote.url === undefined ? {} : { url: remote.url }) };
        this.#told.delete(job.id);
        this.#listeners.get(job.id)?.({ event: "waiting", ahead: [], asked });
        this.#startFollowing();
        return;
      }
      started = this.#prove(target, started, false);
      await this.#stopThere(target, started);
      return;
    }
    if (this.#canceling.has(job.id)) await this.#stopThere(target, started);
    this.#runsThere(target, started);
  }

  /**
   * Waits until it is saved that a job is being started. Whether it may be: not when its run left meanwhile. Throws for
   * one canceled meanwhile, and (`Unsaved`) when that will never be saved, as the agent is stopping.
   */
  async #keptFirst(saved: () => Promise<void>, target: Target, job: Job): Promise<boolean> {
    this.#unsaved.set(job.id, target.name);
    const error = await saved().then(
      () => undefined,
      (why: unknown) => why,
    );
    const waited = this.#unsaved.delete(job.id);
    if (this.#canceling.has(job.id)) throw new StartCanceled("it was canceled before it began");
    if (waited && error !== undefined) throw error;
    return waited;
  }

  /**
   * Puts a job back in the queue that waited to be saved before it was started. Not one asked to stop: it ends, once its
   * start goes no further.
   */
  #unstart(id: string): void {
    const target = this.#unsaved.get(id);
    if (target === undefined || this.#canceling.has(id)) return;
    this.#unsaved.delete(id);
    this.#store.takeBack(id, target);
  }

  /** Says where a job a target has runs: in its log, and to its run, which follows it from here. */
  #runsThere(target: Target, job: Job): void {
    // One that ends as it waits for a machine never ran.
    if (job.log !== null && job.remote?.waits !== true) {
      // What `towerline logs` shows until it ends: where it runs. Its log there is added then.
      const machine = machineOf(job);
      const on = machine ?? `\`${target.name}\`${job.remote?.url === undefined ? "" : `: ${job.remote.url}`}`;
      const log = target.liveLog === true ? "" : "; its log comes here when it ends";
      this.#write(job, `towerline: it runs on ${on}${log}\n`);
    }
    this.#told.delete(job.id);
    this.#overtaken.delete(job.id);
    this.#listeners.get(job.id)?.({ event: "started", job, remote: true });
    this.#startFollowing();
  }

  /**
   * A job that waited for a machine waits no more: it has one (`took`), or it ends some other way than refused. Its run
   * hears that it started, and by its `remote.waits` when it has none; from here it isn't put back in the queue. The job
   * as it is then: as it was, for any other.
   */
  #prove(target: Target, job: Job, took: boolean): Job {
    const start = this.#unproven.get(job.id);
    if (start === undefined || job.remote === undefined) return job;
    const { waits: _, ...remote } = job.remote;
    const started = took ? this.#store.setRemote(job.id, remote) : job;
    this.#unproven.delete(job.id);
    if (took) this.#refusals.took(start);
    else this.#refusals.over(start);
    this.#runsThere(target, started);
    return started;
  }

  /**
   * A target's provider ended a job without giving it a machine: nothing of it ran, so it is as a start it refused. One
   * that its run was told had started isn't put back: it fails, saying why.
   */
  async #turnedDown(target: Target, job: Job, refused: StartRefused): Promise<void> {
    const start = this.#unproven.get(job.id);
    this.#unproven.delete(job.id);
    this.#refusals.refused(start ?? this.#refusals.starts(placeIn(target, job)), refused);
    if (start !== undefined && this.#takeBack(target, job)) return;
    const why = `it couldn't start on \`${target.name}\`: ${message(refused)}`;
    this.#unstarted.set(job.id, { state: "failed", why });
    await this.#finish(target, job, { state: "failed", exitCode: null }, why);
  }

  /**
   * Puts a job whose target refused it back in the queue: its run hasn't heard that it started, and waits on. Whether it
   * could: not one canceled meanwhile, which ends. One that a newer job came to replace is replaced now.
   */
  #takeBack(target: Target, job: Job): boolean {
    // One whose run isn't there would wait for no one. On a standby that run is gone on with: the job only waited for it.
    const isAlone = this.#followedOn.has(job.id) && this.local.away !== undefined;
    if (this.#closed || this.#canceling.has(job.id) || !(this.#listeners.has(job.id) || isAlone)) return false;
    try {
      if (this.#store.takeBack(job.id, target.name) === undefined) return false;
    } catch (error) {
      // It ends as one that couldn't start, saying why, once that can be kept.
      this.#onError(error);
      return false;
    }
    const newer = this.#overtaken.get(job.id);
    this.#overtaken.delete(job.id);
    if (isAlone) {
      this.#followedOn.delete(job.id);
      this.#leaveNow(job.id);
      return true;
    }
    const its = newer === undefined ? undefined : this.#store.get(newer);
    if (its !== undefined && its.state !== "canceled") void this.cancel(job.id, its.id).catch(this.#onError);
    this.#schedule();
    return true;
  }

  /** Adds to the log of a job a target runs: what fails is said, and costs the log only. */
  #write(job: Job, text: string): void {
    try {
      appendFileSync(job.log as string, text, { mode: 0o600 });
    } catch (error) {
      this.#onError(new Error(`couldn't keep the log of job \`${job.id}\`: ${message(error)}`));
    }
  }

  /** Asks after the jobs that targets run themselves, every `followMs`, while there are some. */
  #startFollowing(): void {
    if (this.#follow !== undefined || this.#closed) return;
    this.#follow = setInterval(() => void this.#poll(), this.#followMs);
    this.#follow.unref?.();
  }

  /** Asks each target how its jobs are doing, once at a time, and ends those it says have ended. */
  async #poll(): Promise<void> {
    try {
      const running = this.#store.list("running");
      const targets = this.#targets.filter(({ name, runsJobs }) => runsJobs && running.some((j) => j.target === name));
      if (targets.length === 0) {
        clearInterval(this.#follow);
        this.#follow = undefined;
        return;
      }
      const asking = targets.map((target) => {
        const its = running.filter((job) => job.target === target.name).map((job) => job.id);
        return this.#pollOf(target, its);
      });
      await Promise.all(asking);
    } catch (error) {
      this.#onError(error);
    }
  }

  /** Asks one target, a few of its jobs at a time: each may be a program that runs here. One that is slow holds up no other. */
  async #pollOf(target: Target, jobs: string[]): Promise<void> {
    if (this.#polling.has(target)) return;
    this.#polling.add(target);
    const left = jobs.values();
    const asks = async () => {
      for (const id of left) {
        if (this.#closed) return;
        // It may have ended since the others were asked after.
        const job = this.#store.get(id);
        if (job?.state === "running") await this.#ask(target, job).catch(this.#onError);
      }
    };
    try {
      await Promise.all(Array.from({ length: ASKED_AT_ONCE }, asks));
    } finally {
      this.#polling.delete(target);
    }
  }

  async #ask(target: Target, job: Job): Promise<void> {
    if (this.#dispatching.has(job.id) || this.#finishing.has(job.id)) return;
    // Not started there, or where wasn't kept: nothing can be asked.
    if (job.remote === undefined) {
      const why = this.#unstarted.get(job.id);
      return why === undefined
        ? this.#finish(target, job, { state: "lost", exitCode: null })
        : this.#finish(target, job, { state: why.state, exitCode: null }, why.why);
    }
    // It ended, and what it has there couldn't be taken away yet, or by the agent before this one.
    const ends = this.#ends.get(job.id) ?? (target.clear === undefined ? undefined : this.#store.ends(job.id));
    if (ends !== undefined) return this.#goOn(this.#once(job, () => this.#end(target, job, ends)));
    // Asked to stop, and the target couldn't: asked again.
    if (this.#canceling.has(job.id) && this.#unstopped.has(job.id)) await this.#stopThere(target, job);
    let status: Status;
    try {
      // Bounded: one target that never answers holds up no other job's end.
      status = await within(target.status(job), this.#askMs, `\`${target.name}\` didn't answer`);
    } catch (error) {
      const what = `couldn't ask \`${target.name}\` how job \`${job.id}\` is doing`;
      if (!this.#unanswered.has(job.id)) this.#onError(new Error(`${what}: ${message(error)}`));
      if (!this.#givenUp(job.id)) return;
      const proved = this.#prove(target, job, false);
      return this.#goOn(this.#finish(target, proved, { state: "lost", exitCode: null }, `${what}, for too long`));
    }
    this.#unanswered.delete(job.id);
    if (status.state === "refused") await this.#turnedDown(target, job, status.why);
    else if (status.state !== "running") {
      // One that failed with no code of its own may never have had a machine: that isn't known.
      const ran = status.state === "passed" || (status.state === "failed" && status.exitCode !== null);
      await this.#goOn(this.#finish(target, this.#prove(target, job, ran), status));
    } else if (status.waits !== true) this.#prove(target, job, true);
    else {
      const start = this.#unproven.get(job.id);
      if (start !== undefined) this.#refusals.waiting(start);
    }
  }

  /**
   * What a poll waits for of a job's end: all of it, unless that waits itself until it is saved. That may take long, and
   * would hold up the other jobs: they are asked after meanwhile, and this one is left alone (`#once`).
   */
  #goOn(end: Promise<void>): Promise<void> {
    if (this.#saved === undefined) return end;
    void end.catch(this.#onError);
    return Promise.resolve();
  }

  /**
   * Ends a job a target ran itself: keeps its log first (what its target has of it, and why it didn't start), then its
   * end (`canceled` when it was asked to stop), and tells its run. Once: an end already kept is left alone. A store
   * that fails leaves it running, and the next poll tries again.
   */
  async #finish(target: Target, job: Job, status: Ended, why?: string): Promise<void> {
    return this.#once(job, async () => {
      if (job.log !== null) {
        let text: string | null = null;
        try {
          text =
            why === undefined && job.remote !== undefined
              ? await within(target.logs(job), this.#askMs, `\`${target.name}\` didn't answer`)
              : null;
        } catch (error) {
          this.#onError(
            new Error(`couldn't read the log of job \`${job.id}\` on \`${target.name}\`: ${message(error)}`),
          );
        }
        if (text !== null || why !== undefined)
          this.#write(job, why === undefined ? (text as string) : `towerline: ${why}\n`);
      }
      if (!this.#canceling.has(job.id)) await this.#keepFiles(target, job);
      const canceled = this.#canceling.has(job.id);
      const replacedBy = canceled ? this.#replacing.get(job.id) : undefined;
      const ends: EndThere = {
        ...status,
        ...(canceled ? { state: "canceled" } : {}),
        ...(replacedBy === undefined ? {} : { replacedBy }),
        ...(why === undefined ? {} : { why }),
      };
      this.#ends.set(job.id, ends);
      await this.#end(target, job, ends);
    });
  }

  /**
   * Whether a target was asked about a job for so long, with no answer, that it is given up: a day's worth of asks, or ten
   * minutes' from its cancel on. By asks, not by the clock: a computer that slept has asked nothing.
   */
  #givenUp(id: string): boolean {
    const asks = (this.#unanswered.get(id) ?? 0) + 1;
    this.#unanswered.set(id, asks);
    return asks * this.#followMs >= (this.#canceling.has(id) ? this.#silent.canceledMs : this.#silent.ms);
  }

  /** Does one thing at a time with the end of a job. */
  async #once(job: Job, work: () => Promise<void>): Promise<void> {
    if (this.#finishing.has(job.id)) return;
    this.#finishing.add(job.id);
    try {
      await work();
    } finally {
      this.#finishing.delete(job.id);
    }
  }

  /**
   * Keeps how a job ended there, once what it has there is taken away: first noted, as an agent that starts again
   * wouldn't find it there any more. What fails is tried again by the next poll, and the job runs until then.
   */
  async #end(target: Target, job: Job, ends: EndThere): Promise<void> {
    const { state, exitCode, result, replacedBy = null, why } = ends;
    let ended: Job;
    try {
      // Kept before its end: a run that comes for it once it ended hears both.
      if (result !== undefined) this.#store.setGave(job.id, result);
      if (target.clear !== undefined && job.remote !== undefined) {
        this.#store.setEnds(job.id, ends);
        if (this.#saved !== undefined) await this.#saved();
        try {
          await within(target.clear(job), this.#askMs, `\`${target.name}\` didn't answer`);
        } catch (error) {
          if (!this.#unanswered.has(job.id)) {
            const what = `couldn't take away what job \`${job.id}\` has on \`${target.name}\``;
            this.#onError(new Error(`${what}: ${message(error)}`));
          }
          if (!this.#givenUp(job.id)) return;
        }
      }
      ended = this.#store.end(job.id, state, exitCode, replacedBy, undefined, why);
    } catch (error) {
      // It stays as it is for the next agent: what is noted of its end is all that one needs.
      if (error instanceof Unsaved) return;
      if (this.#store.get(job.id)?.state === "running") this.#onError(error);
      else {
        // Ended already, as one that was starting while the agent stopped: its target keeps nothing more for it.
        this.#forget(job.id);
        target.kept?.(job);
      }
      return;
    }
    this.#forget(job.id);
    if (job.remote !== undefined) this.#refusals.left(placeIn(target, job));
    target.kept?.(job);
    this.#listeners.get(job.id)?.({
      event: "ended",
      job: ended,
      ...(result === undefined ? {} : { result }),
      ...(why === undefined ? {} : { why }),
    });
    this.#listeners.delete(job.id);
    this.#tokens.delete(job.id);
    this.#keepLog.delete(job.id);
    this.#schedule();
  }

  /** Drops what was noted of a job that a target ran itself, once it ended. */
  #forget(id: string): void {
    for (const noted of [this.#ends, this.#replacing, this.#told, this.#overtaken, this.#unstarted]) noted.delete(id);
    for (const noted of [this.#canceling, this.#unanswered, this.#unstopped, this.#followedOn]) noted.delete(id);
    clearTimeout(this.#leaving.get(id));
    this.#leaving.delete(id);
  }

  /** Keeps the files a job left with its target, and says so in its log: how it goes changes nothing of its end. */
  async #keepFiles(target: Target, job: Job): Promise<void> {
    const packed = this.#files === undefined ? undefined : target.files?.(job);
    if (packed === undefined) return;
    const say = (line: string) => {
      if (job.log !== null) this.#write(job, `towerline: ${line}\n`);
    };
    if ("why" in packed) say(`its files couldn't be kept: ${packed.why}`);
    else {
      // Canceled meanwhile, it keeps none.
      const wanted = () => !this.#canceling.has(job.id);
      await keepIts(packed.pack, this.#files as string, job.id, say, { wanted });
    }
  }

  /** Which of the jobs that run and wait now wait for a lock, given the targets there are and what each takes. */
  lockWaits(jobs: readonly Job[] = this.#store.list("queued", "running")): Map<string, LockWait> {
    return lockWaits(jobs, ableAmong(this.#on()));
  }

  /** Tells each waiting run who it waits behind, when that changed. */
  #tellWaiting(): void {
    const jobs = this.#store.list("queued", "running");
    const waits = this.lockWaits(jobs);
    const refused = this.refused(jobs);
    const gone = this.away(jobs);
    const resting = this.paused();
    for (const job of jobs) {
      const listen = this.#listeners.get(job.id);
      if (job.state !== "queued" || listen === undefined) continue;
      const ahead = this.#ahead(job, jobs);
      const lock = lockAhead(waits.get(job.id));
      const full = refused.get(job.id);
      const away = gone.get(job.id);
      const paused = away?.filter((name) => resting.includes(name)) ?? [];
      const now = key(ahead, lock, full, away, paused);
      if (this.#told.get(job.id) === now) continue;
      this.#told.set(job.id, now);
      listen({
        event: "waiting",
        ahead,
        ...(lock === undefined ? {} : { lock }),
        ...(full === undefined ? {} : { full }),
        ...(away === undefined ? {} : { away }),
        ...(paused.length === 0 ? {} : { paused }),
      });
    }
  }

  /** The machines of the user's that they have rest, by name. */
  paused(): string[] {
    return this.#on().flatMap((t) => t.paused?.() ?? []);
  }

  /**
   * Of these jobs, those that only machines of the user's could run, none of which takes one now: their names, by its id.
   * One that waited as its run ended waits still, for that run to go on.
   */
  away(jobs: readonly Job[] = this.#store.list("queued")): Map<string, string[]> {
    const on = this.#on();
    const able = ableAmong(on);
    return new Map(
      jobs.flatMap((job) => {
        if (job.state !== "queued" && job.cut !== true) return [];
        const could = able(job);
        const names = could.map((name) => on.find((t) => t.name === name)?.awaits?.(job) ?? []);
        return names.length === 0 || names.some((its) => its.length === 0) ? [] : [[job.id, names.flat()] as const];
      }),
    );
  }

  /** Of these jobs, those that wait for targets that refuse to start one: each that could ever take it, by its id. */
  refused(jobs: readonly Job[] = this.#store.list("queued")): Map<string, FullAt[]> {
    if (!this.#refusals.any) return new Map();
    const on = this.#on();
    const able = ableAmong(on);
    return new Map(
      jobs.flatMap((job) => {
        const names = job.state === "queued" ? able(job) : [];
        const its = names.flatMap((name) => on.find((t) => t.name === name) ?? []);
        const said = its.map((t) => ({ target: t.name, ...this.#refusals.full(placeIn(t, job)) }));
        const full = said.filter((one): one is FullAt => one.why !== undefined);
        // While one of them may take it, that is what it waits for.
        return full.length > 0 && full.length === names.length ? [[job.id, full] as const] : [];
      }),
    );
  }

  /**
   * The jobs `job` waits behind: running on a target it lists, or queued before it for one. On a target where one of the
   * two takes no room (`apart`), neither waits for the other; nor on this machine, when it doesn't have the labels of one.
   */
  #ahead(job: Job, jobs: readonly Job[]): Ahead[] {
    const ahead: Ahead[] = [];
    const inLine = (name: string, other: Job) => {
      // One that waits and needs what this machine doesn't have is in no line here.
      const line = [job, other].filter((one) => one.state === "queued");
      if (name === this.local.name && line.some((one) => this.local.refuses(one) !== undefined)) return false;
      const target = this.#targets.find((t) => t.name === name);
      return job.targets.includes(name) && target?.apart?.(job) === target?.apart?.(other);
    };
    let before = true;
    for (const other of jobs) {
      if (other.id === job.id) {
        before = false;
        continue;
      }
      const behind =
        other.state === "running"
          ? other.target !== null && inLine(other.target, other)
          : before && other.targets.some((t) => inLine(t, other));
      if (behind) ahead.push(aheadOf(other));
    }
    return ahead;
  }
}

function aheadOf(job: Job): Ahead {
  return { id: job.id, project: job.project, name: job.name, state: job.state };
}

function lockAhead(wait: LockWait | undefined): LockAhead | undefined {
  return wait === undefined
    ? undefined
    : { name: wait.lock, by: aheadOf(wait.by), ...(wait.on === undefined ? {} : { on: wait.on }) };
}

/** How long a stopping agent waits before it asks a target again to stop a job. */
const RETRY_STOP_MS = 1000;

/** What `promise` gives, or a failure saying `why` after `ms`. */
async function within<T>(promise: Promise<T>, ms: number, why: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${why} in ${ms / 1000} s`)), ms);
        // Never what keeps a stopping agent alive.
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function report(error: unknown): void {
  console.error(`towerline agent: a scheduling pass failed: ${error instanceof Error ? error.message : String(error)}`);
}

function key(
  ahead: readonly Ahead[],
  lock: LockAhead | undefined,
  full: readonly FullAt[] = [],
  away: readonly string[] = [],
  paused: readonly string[] = [],
): string {
  // While they refuse, neither when each is asked again nor who is asked for first is news.
  const behind =
    full.length > 0
      ? full.map(({ target, why }) => `${target}:${why}`).join(";")
      : [
          ...ahead.map((a) => `${a.id}:${a.state}`),
          ...away.map((name) => `${paused.includes(name) ? "paused" : "away"}:${name}`),
        ].join(",");
  return lock === undefined ? behind : `${behind};${lock.name}:${lock.on ?? ""}:${lock.by.id}:${lock.by.state}`;
}

/** The router's machine that `local` stands for on a standby, as its targets say it: what a run places jobs by. */
function awayAs(away: Machine | undefined): Pick<KnownTarget, "away"> {
  if (away === undefined) return {};
  const { name, system, arch, containers } = away;
  return { away: { name, system, arch, containers } };
}
