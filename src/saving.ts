/*
 * What a standby does outside is done once it is saved (docs/plan/standby.md › What is kept, and where): its folder is lost
 * whenever its container stops, so a job it started, and that no copy of its queue says it started, would start twice.
 */

/** What is still to be saved never will be here: the standby gave its work back, or stops. */
export class Unsaved extends Error {
  constructor() {
    super("it isn't saved, and won't be from here: this standby stops");
  }
}

interface Waiting {
  /** The change it waits for: a copy taken from then on has it. */
  since: number;
  resolve: () => void;
  reject: (error: Error) => void;
}

/**
 * Which changes a copy elsewhere has. Whoever is about to do something outside waits (`saved`) until a copy taken after
 * what says so is there; whoever takes the copies says when one begins (`taking`), and once it is kept (`took`).
 */
export class Saving {
  /** Changes, counted: of the queue, of the heads seen, of what was asked of a provider. */
  #now = 0;
  /** The last change that a copy that is kept has. */
  #kept = 0;
  #closed = false;
  #waiting: Waiting[] = [];
  readonly #heard = new Set<() => void>();

  /** Something changed: worth a copy, though no one waits for it. */
  changed(): void {
    this.#now++;
    for (const heard of [...this.#heard]) heard();
  }

  /** Waits until all there is now is in a copy that is kept. Throws (`Unsaved`) once none will be. */
  saved(): Promise<void> {
    if (this.#closed) return Promise.reject(new Unsaved());
    this.changed();
    const since = this.#now;
    return new Promise((resolve, reject) => {
      this.#waiting.push({ since, resolve, reject });
    });
  }

  /** Whether someone waits for a copy to be kept, to do something outside. */
  get waits(): boolean {
    return this.#waiting.length > 0;
  }

  /** Whether there is something that no copy that is kept has. */
  get due(): boolean {
    return this.#now > this.#kept;
  }

  /** Waits until there is (`due`), `ms` at most. Whether there is. */
  async change(ms: number): Promise<boolean> {
    if (this.due) return true;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.#heard.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.#heard.add(done);
    });
    return this.due;
  }

  /** A copy is taken from now: what it has, for `took`. */
  taking(): number {
    return this.#now;
  }

  /** The copy that began at `at` is kept: who waited for what it has goes on. */
  took(at: number): void {
    if (at <= this.#kept) return;
    this.#kept = Math.min(at, this.#now);
    const waiting = this.#waiting;
    this.#waiting = waiting.filter(({ since }) => since > this.#kept);
    for (const { since, resolve } of waiting) if (since <= this.#kept) resolve();
  }

  /** Nothing is done outside any more: who waits hears that it won't be. */
  close(): void {
    this.#closed = true;
    for (const { reject } of this.#waiting.splice(0)) reject(new Unsaved());
  }
}
