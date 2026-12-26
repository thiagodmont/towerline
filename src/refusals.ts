import type { StartRefused } from "./model.ts";
import { duration } from "./run.ts";

/*
 * The targets that refused a start (docs/PLAN.md › A start that is refused): each takes no job for a while, then one
 * alone, which says whether it has room again. Kept in memory only: a job that waits doesn't outlive its agent.
 */

/** How long things last here, in ms. */
export interface RefusalTimes {
  /** How long a target takes no job after each refusal in a row; the last, after every one past those. */
  waits: readonly number[];
  /** The longest it takes none, whatever its provider asks; and how long when nothing says that it ends by itself. */
  most: number;
  /** How long a job waits for targets that refuse, before it fails. */
  giveUp: number;
}

export const REFUSAL_TIMES: RefusalTimes = {
  waits: [15_000, 30_000, 60_000, 2 * 60_000, 5 * 60_000],
  most: 15 * 60_000,
  giveUp: 2 * 3600_000,
};

/** Why a target takes no job now, and when it is asked again. */
export interface Full {
  why: string;
  /** When it is given a job again, in ms since 1970. */
  again: number;
}

/** A start on its way. */
export interface Starting {
  readonly target: string;
  readonly nth: number;
}

interface Refusing {
  why: string;
  /** When it first refused, since it last took a job. */
  since: number;
  /** Its last refusal's place among the starts and refusals: a start from before it says nothing of what came after. */
  nth: number;
  times: number;
  until: number;
  /** Whether it may end by itself, soon enough for a job to wait. */
  ends: boolean;
  /** Whether its provider said when to ask again: room that a job leaves changes nothing then. */
  asked: boolean;
  timer: ReturnType<typeof setTimeout>;
}

export class Refusals {
  readonly #times: RefusalTimes;
  readonly #wake: () => void;
  readonly #refusing = new Map<string, Refusing>();
  readonly #starting = new Set<Starting>();
  #nth = 0;

  /** `wake`: told that a target may be given a job again. */
  constructor(wake: () => void, times: RefusalTimes = REFUSAL_TIMES) {
    this.#wake = wake;
    this.#times = times;
  }

  /** A start on a target, before it is asked. */
  starts(target: string): Starting {
    const start = { target, nth: ++this.#nth };
    this.#starting.add(start);
    return start;
  }

  /** It was taken: its target has room again, unless it refused one asked since. */
  took(start: Starting): void {
    this.#starting.delete(start);
    const its = this.#refusing.get(start.target);
    if (its === undefined || start.nth < its.nth) return;
    clearTimeout(its.timer);
    this.#refusing.delete(start.target);
    this.#wake();
  }

  /** It failed in another way, which says nothing of its target's room. */
  over(start: Starting): void {
    this.#starting.delete(start);
  }

  /** It was refused: its target takes no job for a while, longer each time in a row. */
  refused(start: Starting, { message, afterMs, ends }: StartRefused): void {
    this.#starting.delete(start);
    const before = this.#refusing.get(start.target);
    clearTimeout(before?.timer);
    const { waits, most, giveUp } = this.#times;
    // One of several asked at once is no second refusal in a row.
    const times = before === undefined ? 1 : start.nth < before.nth ? before.times : before.times + 1;
    const step = waits[Math.min(times, waits.length) - 1] as number;
    const wait = ends ? Math.min(Math.max(afterMs ?? 0, step), most) : most;
    const now = Date.now();
    const timer = setTimeout(this.#wake, wait);
    // Never what keeps an agent alive.
    timer.unref?.();
    this.#refusing.set(start.target, {
      why: message,
      since: before?.since ?? now,
      nth: ++this.#nth,
      times,
      until: now + wait,
      ends: ends && (afterMs ?? 0) <= giveUp,
      asked: afterMs !== undefined,
      timer,
    });
  }

  /** A job that ran on a target ended: the room it leaves may be what was missing. */
  left(target: string): void {
    const its = this.#refusing.get(target);
    if (its === undefined || its.asked || !its.ends) return;
    clearTimeout(its.timer);
    its.until = 0;
  }

  /** Whether a target takes no job now: it refused one lately, or one is asked alone whether it has room again. */
  shut(target: string): boolean {
    const its = this.#refusing.get(target);
    if (its === undefined) return false;
    return this.#waits(its) || [...this.#starting].some((start) => start.target === target && start.nth > its.nth);
  }

  /** Why a target takes no job now, when it refused one lately: said still while one is asked for alone. */
  full(target: string): Full | undefined {
    const its = this.#refusing.get(target);
    return its === undefined || !this.shut(target) ? undefined : { why: its.why, again: its.until };
  }

  /**
   * Why a job that came at `createdAt` waits no more, of the targets that could take it: each refuses, and has for as
   * long as a job waits, or for a reason that doesn't end by itself. Nothing while one of them may still take it.
   */
  hopeless(createdAt: number, able: readonly string[]): string | undefined {
    const now = Date.now();
    const said: string[] = [];
    for (const target of able) {
      const its = this.#refusing.get(target);
      if (its === undefined || !this.#waits(its)) return undefined;
      const long = now - Math.max(its.since, createdAt) >= this.#times.giveUp;
      if (its.ends && !long) return undefined;
      said.push(`on \`${target}\`: ${its.why}${its.ends ? ` (it waited ${duration(this.#times.giveUp)})` : ""}`);
    }
    return said.length === 0 ? undefined : `it couldn't start ${said.join("; nor ")}`;
  }

  /** Whether any target refuses. */
  get any(): boolean {
    return this.#refusing.size > 0;
  }

  close(): void {
    for (const { timer } of this.#refusing.values()) clearTimeout(timer);
  }

  #waits(its: Refusing): boolean {
    return Date.now() < its.until;
  }
}
