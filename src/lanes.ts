import type { Job } from "./model.ts";
import { machineOf, takesNoSlot } from "./routing.ts";

/*
 * The queue over a stretch, as lanes: each target's slots side by side, each started job on as many of them as its
 * weight takes, and how many jobs waited meanwhile (docs/plan/interfaces.md › The dashboard). Jobs don't say which slot
 * they had: they are laid on the first lanes free when they started, which is what the slots were in all but name. One
 * that took no slot (weight 0) is on a lane beside them.
 */

/** A job's run, on some of its target's lanes. */
export interface Placed {
  job: Job;
  /** The lanes it took, from 0. */
  lanes: number[];
  start: number;
  end: number;
}

/**
 * One target's lanes: its jobs on them, and how many lanes it took (its slots, or more, when slots changed). The user's
 * other machines have lanes of their own each, by name (`machine`).
 */
export interface TargetLanes {
  target: string;
  machine: string | null;
  lanes: number;
  /** Those of its lanes, the last ones, that are no slots: the jobs that took none are on them. */
  beside?: number;
  placed: Placed[];
}

/** How many jobs waited, from a time on: a step for each change. */
export interface Step {
  at: number;
  waiting: number;
}

/** The most lanes drawn for slots alone: another machine says any number of them. Jobs get more when more ran at once. */
export const MOST_LANES = 128;

/**
 * Lays the jobs that ran in [from, to) on their target's lanes: `slots` for the user's machines, as many as it took
 * otherwise. A job that found too few lanes free (the slots were more then) gets new ones.
 */
export function placeJobs(
  jobs: readonly Job[],
  from: number,
  to: number,
  slots: (target: string, machine: string | null) => number,
): TargetLanes[] {
  const places = new Map<string, { target: string; machine: string | null; list: Job[] }>();
  for (const job of jobs) {
    if (job.startedAt === null || job.target === null) continue;
    const end = job.endedAt ?? to;
    if (end <= from || job.startedAt >= to) continue;
    const machine = machineOf(job);
    const key = JSON.stringify([job.target, machine]);
    const place = places.get(key);
    if (place === undefined) places.set(key, { target: job.target, machine, list: [job] });
    else place.list.push(job);
  }
  return [...places.values()]
    .sort((a, b) => a.target.localeCompare(b.target) || (a.machine ?? "").localeCompare(b.machine ?? ""))
    .map(({ target, machine, list }) => {
      const ends: number[] = Array(Math.min(MOST_LANES, Math.max(1, slots(target, machine)))).fill(
        Number.NEGATIVE_INFINITY,
      );
      const beside: number[] = [];
      const placed = [...list]
        .sort((a, b) => (a.startedAt as number) - (b.startedAt as number) || a.createdAt - b.createdAt)
        .map((job): Placed => {
          const start = job.startedAt as number;
          const end = job.endedAt ?? to;
          const on = takesNoSlot(job, target) ? beside : ends;
          const many = Math.max(1, job.weight);
          const free = on.flatMap((until, lane) => (until <= start ? [lane] : []));
          while (free.length < many) {
            free.push(on.length);
            on.push(Number.NEGATIVE_INFINITY);
          }
          const lanes = free.slice(0, many);
          for (const lane of lanes) on[lane] = end;
          return { job, lanes, start, end };
        })
        // Below the slots, however many those came to.
        .map((p) => (takesNoSlot(p.job, target) ? { ...p, lanes: p.lanes.map((lane) => ends.length + lane) } : p));
      return {
        target,
        machine,
        lanes: ends.length + beside.length,
        ...(beside.length === 0 ? {} : { beside: beside.length }),
        placed,
      };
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
