import type { StartRefused } from "./model.ts";
import { duration } from "./run.ts";

/*
 * The targets that refused a start (docs/plan/targets.md › A start that is refused): each takes no job for a while,
 * then one alone, which says whether it has room again. Kept in memory only: a job that waits doesn't outlive its
 * agent.
 *
 * A target is named here by its place (`placeOf`): one that refuses the jobs of one repository takes those of others.
 */

/** Where a refusal holds: a target, for all its jobs or for those of one repository only (`Target.scope`). */
export const placeOf = (target: string, scope?: string): string =>
  scope === undefined ? target : `${target}\0${scope}`;

const partsOf = (place: string): [target: string, scope?: string] => place.split("\0") as [string, string?];

/** How long things last here, in ms. */
export interface RefusalTimes {
  /** How long a target takes no job after each refusal in a row; the last, after every one past those. */
  waits: readonly number[];
  /** The longest it takes none, whatever its provider asks; and how long when nothing says that it ends by itself. */
  most: number;
  /** How long a job waits for targets that refuse, before it fails. */
  giveUp: number;
  /** How long a provider that took a job may keep it without a machine, and refuse it still: past that, it has room. */
  accepts?: number;
}

export const REFUSAL_TIMES: RefusalTimes = {
  waits: [15_000, 30_000, 60_000, 2 * 60_000, 5 * 60_000],
  most: 15 * 60_000,
  giveUp: 2 * 3600_000,
};

const ACCEPTS_MS = 60_000;

/** Why a target takes no job now, and when it is asked again. */
export interface Full {
  why: string;
  /** When it is given a job again, in ms since 1970. */
  again: number;
  /** The repository whose jobs it doesn't take, when it takes those of others (`acme/web`). */
  repo?: string;
}

/** A start on its way. */
export interface Starting {
  readonly target: string;
  readonly nth: number;
  /** When it was asked for, on the clock its target waits by. */
  readonly at: number;
}

interface Refusing {
  why: string;
  /** When it first refused, since it last took a job, on the clock it waits by. */
  since: number;
  /** Its last refusal's place among the starts and refusals: a start from before it says nothing of what came after. */
  nth: number;
  times: number;
  /** Until when it takes none, on a clock that no one sets; and when that is, for those who are told. */
  until: number;
  again: number;
  /** Whether it may end by itself, soon enough for a job to wait. */
  ends: boolean;
  /** Whether its provider said when to ask again: room that a job leaves changes nothing then. */
  asked: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/** How long after a target may be asked again it may take for the refusal that follows to be of the same streak. */
const IN_A_ROW_MS = 60_000;

export class Refusals {
  readonly #times: RefusalTimes;
  readonly #clock: () => number;
  readonly #wake: () => void;
  readonly #refusing = new Map<string, Refusing>();
  readonly #starting = new Set<Starting>();
  #nth = 0;

  /** `wake`: told that a target may be given a job again. `clock`: one that only goes on, in ms. */
  constructor(wake: () => void, times: RefusalTimes = REFUSAL_TIMES, clock: () => number = () => performance.now()) {
    this.#wake = wake;
    this.#times = times;
    this.#clock = clock;
  }

  /** A start on a target, before it is asked. */
  starts(target: string): Starting {
    const start = { target, nth: ++this.#nth, at: this.#clock() };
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

  /** It failed in another way, which says nothing of its target's room; or it waits for something else first. */
  over(start: Starting): void {
    this.#starting.delete(start);
  }

  /** It was refused: its target takes no job for a while, longer each time in a row. */
  refused(start: Starting, { message, afterMs, ends }: StartRefused): void {
    this.#starting.delete(start);
    const last = this.#refusing.get(start.target);
    clearTimeout(last?.timer);
    // No one asked for a while, though they could have: whether it had room meanwhile isn't known.
    const before = last !== undefined && start.at - last.until <= IN_A_ROW_MS ? last : undefined;
    const { waits, most, giveUp } = this.#times;
    // One of several asked at once is no second refusal in a row, nor one asked while the target took none (its push came).
    const again = before !== undefined && start.nth > before.nth && start.at >= before.until;
    const times = (before?.times ?? 1) + (again ? 1 : 0);
    const step = waits[Math.min(times, waits.length) - 1] as number;
    const wait = ends ? Math.min(Math.max(afterMs ?? 0, step), most) : most;
    const now = Date.now();
    const its: Refusing = {
      why: message,
      since: before?.since ?? this.#clock(),
      nth: ++this.#nth,
      times,
      until: this.#clock() + wait,
      again: now + wait,
      ends: ends && (afterMs ?? 0) <= giveUp,
      asked: afterMs !== undefined,
      timer: undefined,
    };
    this.#refusing.set(start.target, its);
    this.#wakeAt(its);
  }

  /** Wakes the queue once a target may be asked again: no sooner by its own clock, whatever the timer's. */
  #wakeAt(its: Refusing): void {
    const rest = its.until - this.#clock();
    if (rest <= 0) {
      this.#wake();
      return;
    }
    its.timer = setTimeout(() => this.#wakeAt(its), rest);
    // Never what keeps an agent alive.
    its.timer.unref?.();
  }

  /** Its provider knows it as another now (a new key): what it refused before says nothing of that one. */
  forget(target: string): void {
    for (const [place, { timer }] of [...this.#refusing]) {
      if (partsOf(place)[0] !== target) continue;
      clearTimeout(timer);
      this.#refusing.delete(place);
    }
  }

  /** A job that ran on a target ended: the room it leaves may be what was missing. */
  left(target: string): void {
    const its = this.#refusing.get(target);
    if (its === undefined || its.asked || !its.ends || !this.#waits(its)) return;
    clearTimeout(its.timer);
    its.until = this.#clock();
    its.again = Date.now();
  }

  /**
   * Its provider took it, and has no machine for it yet. One that refuses says so within seconds: after a while it is as
   * one that has room, however long this job waits (for a kind of machine there are few of).
   */
  waiting(start: Starting): void {
    if (this.#clock() - start.at >= (this.#times.accepts ?? ACCEPTS_MS) && this.#starting.has(start)) this.took(start);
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
    return its === undefined || !this.shut(target) ? undefined : { why: its.why, again: its.again };
  }

  /** Why a target takes no job now, for each repository it is so for, when not for all. */
  allFull(target: string): Full[] {
    return [...this.#refusing.keys()].flatMap((place) => {
      const [name, repo] = partsOf(place);
      const its = name === target ? this.full(place) : undefined;
      return its === undefined ? [] : [{ ...its, ...(repo === undefined ? {} : { repo }) }];
    });
  }

  /**
   * Why a job that came at `createdAt` waits no more, of the targets that could take it: each refuses, and has for as
   * long as a job waits, or for a reason that doesn't end by itself. Nothing while one of them may still take it.
   */
  hopeless(createdAt: number, able: readonly string[]): string | undefined {
    // Each on its own clock, so the shorter of the two: the time a machine sleeps counts for no refusal.
    const age = Date.now() - createdAt;
    const said: string[] = [];
    for (const target of able) {
      const its = this.#refusing.get(target);
      if (its === undefined || !this.#waits(its)) return undefined;
      const long = Math.min(this.#clock() - its.since, age) >= this.#times.giveUp;
      if (its.ends && !long) return undefined;
      said.push(
        `on \`${partsOf(target)[0]}\`: ${its.why}${its.ends ? ` (it waited ${duration(this.#times.giveUp)})` : ""}`,
      );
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
    return this.#clock() < its.until;
  }
}
