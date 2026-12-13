import type { Job, Target } from "./model.ts";

/** A job the scheduler starts, and where. */
export interface Start {
  job: string;
  target: string;
}

/**
 * Which queued jobs start now, and on which target: each job, in the order given (the order they came, as the store
 * lists them), gets the first target in its list with room for it.
 *
 * A target is first come, first served: once a job waits for it, no later job takes its room, even a lighter one that
 * would fit, so a heavy job is never passed over. A waiting job holds each target it lists that could ever run it; a
 * target too small for it stays free for the jobs after it.
 */
export function schedule(jobs: readonly Job[], targets: readonly Target[]): Start[] {
  const byName = new Map(targets.map((t) => [t.name, t]));
  const running = new Map<string, Pick<Job, "weight">[]>(targets.map((t) => [t.name, []]));
  for (const job of jobs) {
    if (job.state === "running" && job.target !== null) running.get(job.target)?.push(job);
  }
  const held = new Set<string>();
  const starts: Start[] = [];
  for (const job of jobs) {
    if (job.state !== "queued") continue;
    const candidates = job.targets.flatMap((name) => {
      const target = byName.get(name);
      return target !== undefined && !held.has(name) && target.fits(job) ? [target] : [];
    });
    const target = candidates.find((t) => t.hasRoom(job, running.get(t.name) ?? []));
    if (target === undefined) {
      for (const t of candidates) held.add(t.name);
      continue;
    }
    running.get(target.name)?.push(job);
    starts.push({ job: job.id, target: target.name });
  }
  return starts;
}
