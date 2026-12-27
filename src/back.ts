import { readFileSync } from "node:fs";
import { writeSecret } from "./certificate.ts";
import { isObject } from "./standby.ts";

/*
 * What a standby did while this machine was away, as it is shown once it is here (docs/plan/interfaces.md › The standby): apart
 * from the rest for an hour, as nobody saw it run. The jobs themselves are in the queue's state like any other.
 */

/** The last time that a standby stood in for this machine. */
export interface Back {
  /** Since when it did, and when its work was here (ms since 1970). */
  since: number;
  at: number;
  /** The ids of its jobs. */
  jobs: string[];
}

/** How long it is shown. */
const SHOWN_MS = 3600_000;

/** What came back last, while it is shown; nothing when that is over, or can't be read. */
export function readBack(file: string, now: number): Back | undefined {
  try {
    const said: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!isObject(said) || !Number.isFinite(said.since) || !Number.isFinite(said.at) || !Array.isArray(said.jobs))
      return undefined;
    const { since, at, jobs } = said as unknown as Back;
    return now - at < SHOWN_MS ? { since, at, jobs: jobs.map(String) } : undefined;
  } catch {
    return undefined;
  }
}

/** Keeps that these jobs came back now: with those that came before them of the same time away. */
export function keepBack(file: string, { since, at, jobs }: Back): void {
  const last = readBack(file, at);
  const same = last !== undefined && last.at > since ? last : undefined;
  const all = new Set([...(same?.jobs ?? []), ...jobs]);
  writeSecret(file, JSON.stringify({ since: Math.min(since, same?.since ?? since), at, jobs: [...all] }));
}
