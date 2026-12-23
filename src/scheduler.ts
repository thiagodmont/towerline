import { type Job, type Placed, type Target, takes } from "./model.ts";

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
 * target too small for it stays free for the jobs after it. Of a target that is several machines, it holds those that
 * could run it: a job for Linux that waits for the one Linux machine holds up none for a Mac. A job that takes none of a
 * target's room (`apart`: weight 0, on this machine) isn't in its line: it passes those that wait, and holds up none.
 *
 * Locks are first come, first served too, and all at once (docs/PLAN.md › Locks): a job takes every lock it names when
 * it starts, or none; a queued job reserves its locks, so a later job that names one waits behind it. A job that waits
 * for a lock holds no target: a later job that needs none of its locks may start before it.
 */
/**
 * Whether a job's project may run one more job on a target: fewer of its jobs run there than its settings' most
 * (`maxJobs`). One at its most isn't held for: the target's room is other projects' meanwhile.
 */
function underItsMost(job: Job, target: string, running: readonly Pick<Job, "project">[]): boolean {
  const most = job.maxJobs?.[target];
  return most === undefined || running.filter((j) => j.project === job.project).length < most;
}

export function schedule(jobs: readonly Job[], targets: readonly Target[]): Start[] {
  const byName = new Map(targets.map((t) => [t.name, t]));
  const running = new Map<string, (Placed & Pick<Job, "project">)[]>(targets.map((t) => [t.name, []]));
  const taken = locks();
  for (const job of jobs) {
    if (job.state !== "running") continue;
    if (job.target !== null) running.get(job.target)?.push(job);
    taken.take(job);
  }
  /** The jobs that wait for each target. */
  const ahead = new Map<string, Job[]>();
  const starts: Start[] = [];
  for (const job of jobs) {
    if (job.state !== "queued") continue;
    if (taken.blocking(job) !== undefined) {
      taken.take(job);
      continue;
    }
    const candidates = job.targets.flatMap((name) => {
      const target = byName.get(name);
      return target !== undefined &&
        (target.severalMachines === true || target.apart?.(job) === true || !ahead.has(name)) &&
        takes(target, job) &&
        target.fits(job) &&
        underItsMost(job, name, running.get(name) ?? [])
        ? [target]
        : [];
    });
    const target = candidates.find((t) => t.hasRoom(job, running.get(t.name) ?? [], ahead.get(t.name) ?? []));
    // Its locks are its own from here: taken to run with, or reserved while it waits for a slot.
    taken.take(job);
    if (target === undefined) {
      for (const t of candidates) {
        if (t.apart?.(job) === true) continue;
        ahead.set(t.name, [...(ahead.get(t.name) ?? []), job]);
      }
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

/**
 * About when each queued job starts (ms since the epoch): the scheduler run forward from `now`, each job taking its
 * usual time (`usual`, by id), a running one past it ending now. A job that would start only after one with no usual
 * time ends gets no estimate, nor does one that no target can run.
 */
export function estimateStarts(
  jobs: readonly Job[],
  targets: readonly Target[],
  usual: ReadonlyMap<string, number>,
  now: number,
): Map<string, number> {
  const ends = new Map<string, number>();
  let left = jobs.filter((job) => job.state === "running" || job.state === "queued").map((job) => ({ ...job }));
  for (const job of left) {
    if (job.state !== "running") continue;
    const ms = usual.get(job.id);
    ends.set(job.id, ms === undefined ? Number.POSITIVE_INFINITY : Math.max(now, (job.startedAt ?? now) + ms));
  }
  const starts = new Map<string, number>();
  let at = now;
  // Each pass ends a job at least, so there are no more passes than jobs.
  for (let pass = 0; pass <= jobs.length; pass++) {
    for (const start of schedule(left, targets)) {
      const job = left.find((j) => j.id === start.job) as Job;
      Object.assign(job, { state: "running", target: start.target, startedAt: at });
      starts.set(job.id, at);
      const ms = usual.get(job.id);
      ends.set(job.id, ms === undefined ? Number.POSITIVE_INFINITY : at + ms);
    }
    if (!left.some((job) => job.state === "queued")) break;
    const next = Math.min(...left.filter((job) => job.state === "running").map((job) => ends.get(job.id) as number));
    if (!Number.isFinite(next)) break;
    at = next;
    left = left.filter((job) => job.state !== "running" || (ends.get(job.id) as number) > at);
  }
  return starts;
}
