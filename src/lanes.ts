import type { Job } from "./model.ts";

/*
 * The queue over a stretch, as lanes: each target's slots side by side, each started job on as many of them as its
 * weight takes, and how many jobs waited meanwhile (docs/PLAN.md › The dashboard). Jobs don't say which slot they
 * had: they are laid on the first lanes free when they started, which is what the slots were in all but name.
 */

/** A job's run, on some of its target's lanes. */
export interface Placed {
  job: Job;
  /** The lanes it took, from 0. */
  lanes: number[];
  start: number;
  end: number;
}

/** One target's lanes: its jobs on them, and how many lanes it took (its slots, or more, when slots changed). */
export interface TargetLanes {
  target: string;
  lanes: number;
  placed: Placed[];
}

/** How many jobs waited, from a time on: a step for each change. */
export interface Step {
  at: number;
  waiting: number;
}

/**
 * Lays the jobs that ran in [from, to) on their target's lanes: `slots` for the local target, as many as it took
 * otherwise. A job that found too few lanes free (the slots were more then) gets new ones.
 */
export function placeJobs(
  jobs: readonly Job[],
  from: number,
  to: number,
  slots: (target: string) => number,
): TargetLanes[] {
  const byTarget = new Map<string, Job[]>();
  for (const job of jobs) {
    if (job.startedAt === null || job.target === null) continue;
    const end = job.endedAt ?? to;
    if (end <= from || job.startedAt >= to) continue;
    const list = byTarget.get(job.target);
    if (list === undefined) byTarget.set(job.target, [job]);
    else list.push(job);
  }
  return [...byTarget.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([target, list]) => {
      const ends: number[] = Array(Math.max(1, slots(target))).fill(Number.NEGATIVE_INFINITY);
      const placed = [...list]
        .sort((a, b) => (a.startedAt as number) - (b.startedAt as number) || a.createdAt - b.createdAt)
        .map((job): Placed => {
          const start = job.startedAt as number;
          const end = job.endedAt ?? to;
          const free = ends.flatMap((until, lane) => (until <= start ? [lane] : []));
          while (free.length < job.weight) {
            free.push(ends.length);
            ends.push(Number.NEGATIVE_INFINITY);
          }
          const lanes = free.slice(0, job.weight);
          for (const lane of lanes) ends[lane] = end;
          return { job, lanes, start, end };
        });
      return { target, lanes: ends.length, placed };
    });
}

/** How many jobs waited over [from, to): from each job's queueing to its start (or end, or `to`), as steps. */
export function waitingSteps(jobs: readonly Job[], from: number, to: number): Step[] {
  const changes = new Map<number, number>();
  const add = (at: number, by: number) => changes.set(at, (changes.get(at) ?? 0) + by);
  for (const job of jobs) {
    const until = Math.min(job.startedAt ?? job.endedAt ?? to, to);
    const since = Math.max(job.createdAt, from);
    if (until <= since) continue;
    add(since, 1);
    // Waiting still at the stretch's end: no step there.
    if (until < to) add(until, -1);
  }
  let waiting = 0;
  const steps: Step[] = [{ at: from, waiting: 0 }];
  for (const at of [...changes.keys()].sort((a, b) => a - b)) {
    waiting += changes.get(at) as number;
    const last = steps[steps.length - 1] as Step;
    if (last.at === at) last.waiting = waiting;
    else if (last.waiting !== waiting) steps.push({ at, waiting });
  }
  return steps;
}
