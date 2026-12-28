import { ANYWAY_MS, type Answer, BEAT_MS, type Beat, SILENT_MS } from "./starter.ts";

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
export const ALONE_MS = 3 * RETRY_MS - 1000;

/**
 * For how long a starter may say that the pushes are its standby's to a router that is there: it gives them back sooner itself
 * (`ANYWAY_MS`), whatever its standby does. One that doesn't is as one that doesn't answer.
 */
const THEIRS_MS = ANYWAY_MS + 5 * 60_000;

/** Longer than this between two beats, and the computer slept: what was so before says nothing any more. */
const SLEPT_MS = BEAT_MS + 60_000;

/** A turn that no starter gives: what is said with it changes nothing. */
const NO_TURN = -1;

/** What of an answer says whose the pushes are. */
type Answered = Pick<Answer, "yours" | "round" | "shared" | "turn" | "lent" | "standby">;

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
  /** Whether it lends its pushes to its standby, as its user asked; the turn to say so with, and whether its starter has it so. */
  #lends = false;
  #turn = NO_TURN;
  #isLent = false;
  /** When the first beat was said of those whose answer was, while it lends them, that no standby works. */
  #idle: number | undefined;
  /** Why it is to lend them no more, though its user asked for it. */
  #over: string | undefined;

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

  /** Its user lends its pushes to its standby, or takes them back. From here on it takes none, while it lends them and is answered. */
  lends(on: boolean): void {
    if (on === this.#lends) return;
    this.#lends = on;
    this.#theirs = undefined;
    this.#idle = undefined;
    this.#over = undefined;
    // The round is said still, until its starter has it lent: that one would give its standby the heads from before it otherwise.
    if (on) this.#until = Number.NEGATIVE_INFINITY;
  }

  /**
   * What a beat says of that. `ready`: every push that it was starting is started, and its head is in what the beat says. Before
   * that it says nothing of it that counts.
   */
  lend(ready: boolean): NonNullable<Beat["lend"]> {
    return { on: this.#lends, turn: this.#lends && !ready ? NO_TURN : this.#turn };
  }

  /** Whether its starter has it otherwise, and can be told: its word didn't count, or it doesn't know it yet. */
  get isMisheard(): boolean {
    return this.#turn !== NO_TURN && this.#isLent !== this.#lends;
  }

  /** Why it is to take its pushes back itself: no standby works with them, or its starter knows of no lending. */
  get over(): string | undefined {
    return this.#over;
  }

  /** A beat is about to be said. */
  asks(now: number): void {
    // By a clock that was set back, what the last answer gave would be good for longer than the starter waits.
    if (now < this.#asked) {
      this.#until = Number.NEGATIVE_INFINITY;
      this.#silent = undefined;
      this.#theirs = undefined;
      this.#idle = undefined;
    }
    if (now - this.#asked > SLEPT_MS) {
      this.#alone = false;
      this.#silent = undefined;
      this.#theirs = undefined;
      this.#idle = undefined;
    }
    this.#asked = now;
  }

  /**
   * The beat said at `asked` was answered. Whether the heads that came with it are to be taken on before anything else
   * (`took`, once they are): not while it holds the pushes already, as its own are newer.
   */
  answered(asked: number, answer: Answered): boolean {
    const { yours, round, shared, turn = NO_TURN, lent = false, standby } = answer;
    const held = this.#round !== undefined && this.#round === round && this.holds(asked);
    this.#silent = undefined;
    this.#alone = false;
    this.#shared = shared === true;
    this.#turn = turn;
    this.#isLent = lent;
    if (this.#lends) {
      if (lent) this.#round = undefined;
      const works = lent && standby !== undefined && standby.why === undefined;
      this.#idle = works ? undefined : (this.#idle ?? asked);
      if (turn === NO_TURN) this.#over = "its starter is from before this";
      else if (asked - (this.#idle ?? asked) >= ANYWAY_MS)
        this.#over = standby?.why === undefined ? "no standby could start" : `its standby doesn't work: ${standby.why}`;
      return false;
    }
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
    // Lent meanwhile.
    if (this.#lends) return;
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
