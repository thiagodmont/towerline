import { type Answer, BEAT_MS } from "./starter.ts";

/*
 * When a router whose standby routes for good (docs/plan/cloud-router.md › What it did comes back) takes its pushes back for a
 * moment by itself: what that one did comes only once it is over, and a container goes by the version that it was started
 * with. By what the starter answers and the router's own clock. Its user's choice stays as it is all the while.
 */

/** The least time from one to the next, and how long one lasts at most while a job that the standby began still runs. */
export const BREAK_EVERY_MS = 60 * 60_000;

/** The same for a standby that is never without work. */
export const BREAK_ANYWAY_MS = 12 * 60 * 60_000;

/** How long the router has been heard for: a laptop that wakes for a moment would be away again before the work is here. */
export const THERE_FOR_MS = 5 * 60_000;

/** What of an answer says whether there is one. */
type Answered = Pick<Answer, "yours" | "lent" | "parcel" | "standby" | "prepared">;

/** What the router knows of it itself. */
export interface Lending {
  /** Since when its pushes are lent, as its user asked. */
  since: number;
  version: string;
  /** The repositories that it says, by their addresses. */
  repositories: readonly string[];
  /** What it was given back last, and has. */
  took: string | undefined;
}

export class Breaks {
  /** Since when there is one, and when the last was over. */
  #since: number | undefined;
  #over = Number.NEGATIVE_INFINITY;
  /** Since when each beat was answered, and when the last was. */
  #there = Number.NEGATIVE_INFINITY;
  #heard = Number.NEGATIVE_INFINITY;

  /** Whether the pushes are the router's for a moment, though they are lent. */
  get on(): boolean {
    return this.#since !== undefined;
  }

  /** They aren't lent for good any more: whose they are is its user's word alone. */
  end(): void {
    if (this.#since !== undefined) this.#over = this.#heard;
    this.#since = undefined;
  }

  /** The beat said at `now` was answered: whether one begins or ends with it. */
  hears(now: number, its: Lending, answer: Answered): boolean {
    if (now < this.#heard || now - this.#heard > 2 * BEAT_MS) this.#there = now;
    this.#heard = now;
    if (this.#since === undefined) {
      if (now - this.#there < THERE_FOR_MS || !this.#isDue(now, its, answer)) return false;
      this.#since = now;
      return true;
    }
    if (!isOver(now - this.#since, its, answer)) return false;
    this.#since = undefined;
    this.#over = now;
    return true;
  }

  #isDue(now: number, { since, version }: Lending, { lent, standby, prepared }: Answered): boolean {
    if (lent !== true || standby?.jobs === undefined || standby.why !== undefined) return false;
    const { running, waiting, ended = 0 } = standby.jobs;
    // What only waits there while nothing runs may be for this router alone, which can run it once it is here. And a standby gives
    // no job to a machine of another version.
    const isWorth = ended + waiting > 0 || prepared?.version !== version;
    const last = now - Math.max(since, this.#over);
    return isWorth && last >= (running === 0 ? BREAK_EVERY_MS : BREAK_ANYWAY_MS);
  }
}

/** Whether the pushes are to be lent again, after so long: once all is here, and another container could start. */
function isOver(ms: number, { version, repositories, took }: Lending, answer: Answered): boolean {
  const { yours, parcel, standby, prepared } = answer;
  // One that still ends what it began is there, and can go on.
  if (standby !== undefined) return standby.why === undefined && ms >= BREAK_EVERY_MS;
  if (!yours || (parcel !== undefined && parcel.id !== took)) return false;
  // Lent to none that works, they would be its user's to lend again (`Holding.over`).
  const lacks = prepared?.keys?.lacks ?? {};
  return (
    prepared?.version === version &&
    prepared.why === undefined &&
    repositories.some((repo) => !Object.hasOwn(lacks, repo))
  );
}
