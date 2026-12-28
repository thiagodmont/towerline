import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { RunBefore } from "./api.ts";
import { lock } from "./checkout.ts";
import { AgentClient } from "./client.ts";
import { type Coming, type JobToCome, onTargets, type RunToCome } from "./coming.ts";
import { FINAL, type Job } from "./model.ts";
import { paths } from "./paths.ts";
import { printable } from "./printable.ts";
import { isStepsResult } from "./remote.ts";
import type { JobResult } from "./steps.ts";
import type { OpenRun, Store } from "./store.ts";
import { lastLine, type Ran } from "./watch.ts";

/*
 * A run whose process is gone (docs/plan/commits.md › A run whose process is gone): the computer restarted in the middle
 * of a push's jobs, or its container was replaced. The agent that starts then finishes it: what was never started, or
 * only waited, runs; whatever ended has ended, however it did.
 */

/** How old a run may be and still be finished: what a push wanted days ago is no longer what its user wants. */
export const MOST_MS = 24 * 3600_000;

/** How long a run that can't be gone on with yet is tried again (a computer that just started may have no Docker yet). */
const TRY_MS = 10 * 60_000;

/** How long between two tries. */
const AGAIN_MS = 30_000;

/** The file a background run holds a lock on while its process is there: the system frees it, however that ends. */
export const holdOf = (folder: string, run: string): string => join(folder, `${run}.lock`);

/** Removes what is left of a run's lock file. */
export function letGo(folder: string, run: string): void {
  for (const end of ["", "-journal"]) rmSync(`${holdOf(folder, run)}${end}`, { force: true });
}

/** Whether the process of a run is there still. */
function isThere(folder: string, run: string): boolean {
  const path = holdOf(folder, run);
  if (!existsSync(path)) return false;
  const held = lock(path);
  held?.close();
  return held === undefined;
}

export interface UnfinishedOptions {
  store: Pick<Store, "openRuns" | "jobsOfRun" | "plannedSince" | "isOpen" | "runEnded">;
  coming: Pick<Coming, "has">;
  /** Where the runs hold their locks (`Paths.going`). */
  folder: string;
  /** Starts what goes on with a run (`towerline rerun --finish`), and says how that ended. */
  start: (id: string) => Promise<Ran>;
  say: (line: string) => void;
  now?: () => number;
  /** How old a run may be and still be finished (`MOST_MS`): on a standby any is, as its jobs wait for its router. */
  mostMs?: number;
  /**
   * The user's machines that a job waits for, none of them there: on a standby alone. It leaves the runs that rest (`RunNow`)
   * as they are, for its router, until one of these machines is there.
   */
  away?: (job: Job) => readonly string[] | undefined;
}

/** Why a run is over, though it has jobs left: said on its commit too, for everyone to read. */
export class NoMore extends Error {}

/** The runs that an agent before this one had, and that aren't over: finished by this one once no process of theirs is there. */
export class Unfinished {
  readonly #o: UnfinishedOptions;
  readonly #runs: Map<string, OpenRun>;
  /** Those another process was started for: the one they had, were it there after all, is to leave them to it. */
  readonly #started = new Set<string>();
  /** Those that couldn't be gone on with: when that was first, and when they are tried next. */
  readonly #failed = new Map<string, { since: number; next: number }>();
  /** Those whose process went away, and from when on they are gone on with (`add`). */
  readonly #later = new Map<string, number>();

  constructor(options: UnfinishedOptions) {
    this.#o = options;
    this.#runs = new Map(options.store.openRuns().map((run) => [run.id, run]));
  }

  /**
   * Runs that came from another agent (`takeBack`), whose processes are there; those that ended for now (`rests`); and,
   * `later`, those whose process went away while this agent goes on: in a while, as what ended it may be there still.
   */
  add(ids: readonly string[], later = false): void {
    for (const id of ids) {
      // The process this agent started for it ended too, or isn't its own any more: it is looked at again.
      this.#started.delete(id);
      for (const run of this.#o.store.openRuns(id)) {
        this.#runs.set(id, run);
        if (!later) continue;
        this.#later.set(id, (this.#o.now ?? Date.now)() + AGAIN_MS);
        // It could be started: were it not to be the next time, that is another failure.
        this.#failed.delete(id);
        this.#o.say(`${at(run)}: its run ended before it was over: it is gone on with in ${AGAIN_MS / 1000} s`);
      }
    }
  }

  /** Whether a run is still to be finished, or about to be. */
  has(id: string): boolean {
    return this.#runs.has(id) && !this.#o.coming.has(id);
  }

  /** Whether another process goes on with this run than the one that says so. */
  taken({ id, goesOn }: Pick<RunToCome, "id" | "goesOn">): boolean {
    return id !== undefined && goesOn !== true && this.#started.has(id);
  }

  /** Whether none is left to finish. */
  get none(): boolean {
    return this.#runs.size === 0;
  }

  /** What each is still to run, as a run that is connected says it (`Coming.list`). */
  list(here: readonly string[]): RunToCome[] {
    return [...this.#runs.values()].flatMap((run) => {
      // One that said itself again may have ended since the last look.
      if (this.#o.coming.has(run.id) || !this.#o.store.isOpen(run.id)) return [];
      const its = this.#o.store.jobsOfRun(run.id);
      const goes = new Set(its.filter((job) => !FINAL.has(job.state)).map((job) => job.id));
      const cut = lastOf(its).filter((job) => job.cut);
      // Any other than one that rests goes on in a moment, maybe with jobs that wait for no machine.
      const away = run.rests ? [...new Set(cut.flatMap((job) => this.#o.away?.(job) ?? []))] : [];
      const jobs: JobToCome[] = [
        ...cut.map(({ name, targets }) => ({ name, targets: [...targets], after: [] })),
        ...run.jobs,
      ].map(({ name, targets, after }) => ({
        name,
        targets,
        after: after.flatMap((one) => {
          const jobs = one.jobs.filter((id) => goes.has(id));
          return jobs.length === 0 ? [] : [{ name: one.name, jobs }];
        }),
        ...(away.length === 0 ? {} : { away }),
      }));
      if (jobs.length === 0) return [];
      const { project, commit, branch, repo, pushedBy } = run;
      return {
        project,
        commit,
        ...(branch === undefined ? {} : { branch }),
        ...(repo === undefined ? {} : { repo }),
        ...(pushedBy === undefined ? {} : { pushedBy }),
        jobs: onTargets(jobs, here),
      };
    });
  }

  /**
   * One look at them: those whose process said itself again are its own; those of which nothing goes on, here or on a
   * cloud, are finished. What is decided of one is decided once.
   */
  look(): void {
    for (const run of [...this.#runs.values()]) {
      try {
        this.#look(run);
      } catch (error) {
        this.#o.say(`${at(run)}: couldn't look at its run, which was cut short: ${(error as Error).message}`);
      }
    }
  }

  #look(run: OpenRun): void {
    const { store, coming, folder, say } = this.#o;
    const { id } = run;
    const now = (this.#o.now ?? Date.now)();
    const failed = this.#failed.get(id);
    if (this.#started.has(id) || now < Math.max(failed?.next ?? 0, this.#later.get(id) ?? 0)) return;
    // Its process is there: it goes on by itself.
    if (coming.has(id) || !store.isOpen(id)) return this.#forget(id);
    if (isThere(folder, id)) return;
    const jobs = store.jobsOfRun(id);
    if (jobs.some((job) => !FINAL.has(job.state))) return;
    const left = leftOf(run, jobs);
    const newer = store.plannedSince(id);
    const over = (why?: string) => {
      this.#forget(id);
      letGo(folder, id);
      store.runEnded(id, why);
      if (why !== undefined) say(`${at(run)}: its run was cut short, and isn't finished: ${why}`);
    };
    if (left.length === 0) return over();
    if (left.some((name) => newer.some((other) => isOf(other, name) || isOf(name, other)))) {
      return over("a newer run has its jobs");
    }
    // It has nothing to do here, and says so: were it started again, it would only end again. Until one of those that it waits for
    // is there: a machine that asks a standby for jobs too.
    if (run.rests && this.#o.away !== undefined && this.#waits(jobs)) {
      // What failed before that is no part of what is tried once one is there.
      this.#failed.delete(id);
      return;
    }
    const { mostMs = MOST_MS } = this.#o;
    if (now - (run.how.back ?? run.beganAt) > mostMs) return over("it began more than a day ago");
    this.#started.add(id);
    letGo(folder, id);
    if (failed === undefined)
      say(`${at(run)}: its run was cut short: goes on with what is left of it (${printable(left.join(", "))})`);
    void this.#o
      .start(id)
      .catch((error: Error): Ran & { isOver?: boolean } => {
        return { code: 1, out: "", err: error.message, isOver: error instanceof NoMore };
      })
      .then(({ code, err, isOver = false }: Ran & { isOver?: boolean }) => {
        if (isOver) return over(err);
        // It says its own end, once an agent heard of it: not over, and not there, it never began.
        if (coming.has(id) || !store.isOpen(id)) return this.#forget(id);
        // It went on, and ended for now: it is looked at as such from here on (`add`). One that never went on rests as before.
        if (this.#o.away !== undefined && !this.#started.has(id) && store.openRuns(id)[0]?.rests) return;
        const why = lastLine(err) || `it ended with ${code}`;
        const since = failed?.since ?? now;
        const next = (this.#o.now ?? Date.now)() + AGAIN_MS;
        this.#failed.set(id, { since, next });
        this.#started.delete(id);
        const tries = next - since <= TRY_MS;
        if (failed === undefined && tries) say(`${at(run)}: couldn't go on with its run yet: ${why}`);
        if (tries) return;
        this.#forget(id);
        // What the program said may name folders, and a status is for everyone to read.
        store.runEnded(id, "its run couldn't be gone on with");
        say(`${at(run)}: couldn't go on with its run: ${why}`);
      })
      // The agent stopped meanwhile: the next one looks at it again.
      .catch(() => {});
  }

  /** Whether each job that a run waits for machines with waits for them still. */
  #waits(jobs: readonly Job[]): boolean {
    return lastOf(jobs).every((job) => job.cut !== true || this.#o.away?.(job) !== undefined);
  }

  #forget(id: string): void {
    this.#runs.delete(id);
    this.#later.delete(id);
  }
}

/** A run that isn't over, as the agent has it: throws why it hasn't. */
export async function runBefore(client: Pick<AgentClient, "request">, id: string): Promise<RunBefore> {
  const path = `/v1/runs/${encodeURIComponent(id)}`;
  const res = await client.request("GET", path, undefined, AbortSignal.timeout(5000));
  if (!res.ok) throw new Error(`the agent has no run \`${id}\` that isn't over`);
  return (await res.json()) as RunBefore;
}

/** How a job of the run before ended, for the one that goes on with it. */
export interface EndedBefore {
  job: Job;
  /** What its steps gave: nothing when it isn't known. */
  gave?: { result: JobResult; outputs: Record<string, string> };
}

/** What a run that goes on with another (`--finish`) knows of it. */
export class Before {
  /** What its jobs gave, and those of a matrix by their entry's name, as it said while it was there. */
  readonly results: OpenRun["results"];
  readonly allowed: readonly string[];
  readonly #ended: ReadonlyMap<string, EndedBefore>;

  constructor({ run, jobs, gave }: RunBefore) {
    this.results = run.results;
    this.allowed = run.allowed;
    this.#ended = new Map(
      lastOf(jobs)
        .filter((job) => !job.cut)
        .map((job) => {
          const its = gave[job.id];
          const known = isStepsResult(its) ? its : run.results[job.name];
          return [job.name, { job, ...(known === undefined ? {} : { gave: known }) }];
        }),
    );
  }

  /** Whether a job needs nothing of any target, as it ended: one with a matrix, once all of it did. */
  isOver(key: string): boolean {
    return Object.hasOwn(this.results, key) || this.#ended.has(key);
  }

  /** How the job of this name ended: nothing for one that never started, or only waited. */
  ended(name: string): EndedBefore | undefined {
    return this.#ended.get(name);
  }

  static async of(dir: string, id: string): Promise<Before> {
    return new Before(await runBefore(new AgentClient(paths(dir).socket), id));
  }
}

const at = ({ project, commit }: OpenRun) => `${project} at ${commit.slice(0, 12)}`;

/** Whether a name in the queue is a job's (`ci/test`), or one of its matrix's (`ci/test (1)`). */
const isOf = (name: string, job: string) => name === job || name.startsWith(`${job} (`);

/** The last job of each name. */
export function lastOf<Of extends Pick<Job, "name">>(jobs: readonly Of[]): Of[] {
  return [...new Map(jobs.map((job) => [job.name, job])).values()];
}

/** What a run has left: the jobs that never came to the queue, or only waited there. As its jobs say, not only itself. */
export function leftOf({ left }: Pick<OpenRun, "left">, jobs: readonly Job[]): string[] {
  const last = lastOf(jobs);
  const waited = last.filter((job) => job.cut).map((job) => job.name);
  // The run says an entry's name once its matrix is known, and the job's own before that.
  const never = left.filter((name) => !last.some((job) => job.name === name));
  return [...new Set([...waited, ...never])];
}
