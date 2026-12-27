import { ANYWAY_MS, type Answer, BEAT_MS, SILENT_MS } from "./starter.ts";

/*
 * Whether a router that has a standby takes new pushes (docs/plan/standby.md › One holder at a time), by its own clock:
 * what the starter answered is good for as long as that one doesn't call it away, and no longer. A computer that slept
 * finds it over as it wakes. It takes them too when no starter answers: it never depends on one.
 */

/** How long before the starter would call it away it stops: a push that is being started is started by then. */
const MARGIN_MS = 15_000;

/**
 * How long after a beat that isn't answered the next is said, from when it was, and how long after the first of them it goes on
 * alone: with the fourth, and no sooner when more are said between them (`Beats.asks`). A timer may be a little early.
 */
const RETRY_MS = 15_000;
const ALONE_MS = 3 * RETRY_MS - 1000;

/**
 * For how long a starter may say that the pushes are its standby's to a router that is there: it gives them back sooner itself
 * (`ANYWAY_MS`), whatever its standby does. One that doesn't is as one that doesn't answer.
 */
const THEIRS_MS = ANYWAY_MS + 5 * 60_000;

/** Longer than this between two beats, and the computer slept: what was so before says nothing any more. */
const SLEPT_MS = BEAT_MS + 60_000;

export class Holding {
  /** Until when the last answer lets it take pushes. */
  #until = Number.NEGATIVE_INFINITY;
  #alone = false;
  /** Whether a standby may take them too, as its starter said. */
  #shared = false;
  /** When the first beat was said of those that weren't answered since the last that was. */
  #silent: number | undefined;
  /** When the first beat was said of those whose answer was that the pushes are its standby's, since the last that said otherwise. */
  #theirs: number | undefined;
  #asked = Number.NEGATIVE_INFINITY;
  /** The round whose pushes it holds, once it has the heads that came with it. */
  #round: number | undefined;

  /** The round to say with a beat (`Beat.holds`). */
  get round(): number | undefined {
    return this.#round;
  }

  /** Whether it takes new pushes now. */
  holds(now: number): boolean {
    return (now >= this.#asked && now < this.#until) || this.alone(now);
  }

  /**
   * Whether no starter answers it, or one that never gives the pushes back: a standby may take the same pushes, and only their
   * statuses say so.
   */
  alone(now: number): boolean {
    return this.#alone && now - this.#asked <= SLEPT_MS;
  }

  /** Whether a standby may take the same pushes as it does now. */
  shared(now: number): boolean {
    return this.#shared || this.alone(now);
  }

  /** A beat is about to be said. */
  asks(now: number): void {
    // By a clock that was set back, what the last answer gave would be good for longer than the starter waits.
    if (now < this.#asked) {
      this.#until = Number.NEGATIVE_INFINITY;
      this.#silent = undefined;
      this.#theirs = undefined;
    }
    if (now - this.#asked > SLEPT_MS) {
      this.#alone = false;
      this.#silent = undefined;
      this.#theirs = undefined;
    }
    this.#asked = now;
  }

  /**
   * The beat said at `asked` was answered. Whether the heads that came with it are to be taken on before anything else
   * (`took`, once they are): not while it holds the pushes already, as its own are newer.
   */
  answered(asked: number, { yours, round, shared }: Pick<Answer, "yours" | "round" | "shared">): boolean {
    const held = this.#round !== undefined && this.#round === round && this.holds(asked);
    this.#silent = undefined;
    this.#alone = false;
    this.#shared = shared === true;
    if (!yours) {
      this.#until = Number.NEGATIVE_INFINITY;
      this.#round = undefined;
      this.#theirs ??= asked;
      this.#alone = asked - this.#theirs >= THEIRS_MS;
      return false;
    }
    this.#theirs = undefined;
    if (held) this.#until = asked + SILENT_MS - MARGIN_MS;
    return !held;
  }

  /** The heads of this round are taken on: from here on, new pushes are this router's. */
  took(asked: number, { round }: Pick<Answer, "round">): void {
    this.#round = round;
    this.#until = asked + SILENT_MS - MARGIN_MS;
  }

  /** No answer came. How long until the next beat. */
  unanswered(): number {
    this.#silent ??= this.#asked;
    // Silent for as long, the starter counts this one as back only from its next answer on, and so may keep them as long again.
    if (this.#asked - this.#silent >= SILENT_MS) this.#theirs = undefined;
    if (this.#asked - this.#silent >= ALONE_MS) this.#alone = true;
    return RETRY_MS;
  }
}
