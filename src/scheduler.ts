import type { Job, Target } from "./model.ts";

/** A job the scheduler starts, and where. */
export interface Start {
  job: string;
  target: string;
}

/** Why a queued job waits for a lock: the lock, and the job that holds it (running) or reserved it first (queued). */
export interface LockWait {
  lock: string;
  by: Job;
}

/** Who has each lock, as the jobs are walked in order (`locks`). */
interface Locks {
  /** The first lock `job` names that another job has, and which: nothing when it may take them all. */
  blocking(job: Job): LockWait | undefined;
  /** Gives `job` its locks that no one has yet. */
  take(job: Job): void;
}

/**
 * Who has each lock, as the jobs are walked in order: a running job holds its locks, and a queued one that didn't
 * start reserves them for itself. Whoever had a lock first keeps it.
 */
function locks(): Locks {
  const by = new Map<string, Job>();
  return {
    blocking(job) {
      for (const lock of job.locks ?? []) {
        const holder = by.get(lock);
        if (holder !== undefined && holder.id !== job.id) return { lock, by: holder };
      }
      return undefined;
    },
    take(job) {
      for (const lock of job.locks ?? []) if (!by.has(lock)) by.set(lock, job);
    },
  };
}

/**
 * Which queued jobs start now, and on which target: each job, in the order given (the order they came, as the store
 * lists them), gets the first target in its list with room for it, once no other job has any lock it names.
 *
 * A target is first come, first served: once a job waits for it, no later job takes its room, even a lighter one that
 * would fit, so a heavy job is never passed over. A waiting job holds each target it lists that could ever run it; a
 * target too small for it stays free for the jobs after it.
 *
 * Locks are first come, first served too, and all at once (docs/PLAN.md › Locks): a job takes every lock it names when
 * it starts, or none; a queued job reserves its locks, so a later job that names one waits behind it. A job that waits
 * for a lock holds no target: a later job that needs none of its locks may start before it.
 */
export function schedule(jobs: readonly Job[], targets: readonly Target[]): Start[] {
  const byName = new Map(targets.map((t) => [t.name, t]));
  const running = new Map<string, Pick<Job, "weight">[]>(targets.map((t) => [t.name, []]));
  const taken = locks();
  for (const job of jobs) {
    if (job.state !== "running") continue;
    if (job.target !== null) running.get(job.target)?.push(job);
    taken.take(job);
  }
  const held = new Set<string>();
  const starts: Start[] = [];
  for (const job of jobs) {
    if (job.state !== "queued") continue;
    if (taken.blocking(job) !== undefined) {
      taken.take(job);
      continue;
    }
    const candidates = job.targets.flatMap((name) => {
      const target = byName.get(name);
      return target !== undefined && !held.has(name) && target.fits(job) ? [target] : [];
    });
    const target = candidates.find((t) => t.hasRoom(job, running.get(t.name) ?? []));
    // Its locks are its own from here: taken to run with, or reserved while it waits for a slot.
    taken.take(job);
    if (target === undefined) {
      for (const t of candidates) held.add(t.name);
      continue;
    }
    running.get(target.name)?.push(job);
    starts.push({ job: job.id, target: target.name });
  }
  return starts;
}

/**
 * The queued jobs that wait for a lock, and for which, from the jobs that run and wait (in the order they came) once
 * a scheduling pass has started what it could: every queued job then waits, so each reserves its locks.
 */
export function lockWaits(jobs: readonly Job[]): Map<string, LockWait> {
  const taken = locks();
  for (const job of jobs) if (job.state === "running") taken.take(job);
  const waits = new Map<string, LockWait>();
  for (const job of jobs) {
    if (job.state !== "queued") continue;
    const wait = taken.blocking(job);
    if (wait !== undefined) waits.set(job.id, wait);
    taken.take(job);
  }
  return waits;
}
