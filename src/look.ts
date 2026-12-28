import { type Copy, copyOf, logEnd } from "./copy.ts";
import { FINAL, type Job } from "./model.ts";
import type { Paths } from "./paths.ts";
import type { Queue } from "./queue.ts";
import { type Saving, Unsaved } from "./saving.ts";
import type { StandsFor } from "./standby.ts";
import type { Store } from "./store.ts";

/*
 * How a standby is spoken to (docs/plan/standby.md › Three parts): whoever keeps what must outlive it asks it to look
 * again and again, each time saying which copy it has kept, and gets the next once there is something new.
 */

/** What is asked of a standby with a look. */
export interface Look {
  /** The last copy kept, by the agent that gave it (`boot`): what waited for it goes on. */
  has?: { boot: string; at: number };
  /** The round in which it takes new pushes (`Answer.round`); none once its router is back. */
  take?: number;
  /** Its router is there, and only lends the pushes: that one's own hook may be starting one, so a new head lies here first. */
  lies?: true;
  /** Whether it gives its work back: it starts no job from then on, and gives all of it once none runs. */
  hand: boolean;
  /** With `hand`: another goes on from it at once, so the jobs that a cloud runs may go on. None is being started, that is all. */
  goesOn?: true;
}

/** What a standby says to a look. */
export interface Looked {
  schema: 1;
  /** This agent, and which copy of its this is: what to say with the next look, once it is kept. */
  boot: string;
  at: number;
  /** Whether it takes new pushes, or is still starting one from before it was told not to. */
  takes: boolean;
  /** The last round in which it took any: the heads of its copy are newer than its router's from before that. */
  took?: number;
  /** How many of its jobs run, wait and have ended: for a person to read, and for its router to know whether to ask more. */
  jobs?: { running: number; waiting: number; ended?: number };
  /** Whether none of its jobs runs on a cloud, and nothing that says how they ended is still to be done outside. */
  quiet: boolean;
  /** It gave its work back: this is its last copy, and it does nothing outside any more. */
  handed?: true;
  /** The copy to keep in place of the one before; none when nothing changed since. */
  copy?: Copy;
  /** The end of the logs of the jobs that ended, by their ids, that no copy that is kept came with. */
  logs: Record<string, string>;
}

/** What a look asks, checked, or what is wrong with it. */
export function parseLook(value: unknown): Look | string {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "a look is a JSON object";
  const { has, take, lies, hand, goesOn } = value as Record<string, unknown>;
  if (take !== undefined && !Number.isSafeInteger(take)) return "`take` is a round's number";
  if (typeof hand !== "boolean") return "`hand` is true or false";
  const asked = {
    ...(take === undefined ? {} : { take: take as number }),
    ...(lies === true ? { lies: true as const } : {}),
    hand,
    ...(goesOn === true ? { goesOn: true as const } : {}),
  };
  if (has === undefined) return asked;
  const { boot, at } = Object(has) as Record<string, unknown>;
  if (typeof boot !== "string" || !Number.isSafeInteger(at)) return "`has` says a copy's `boot` and `at`";
  return { has: { boot, at: at as number }, ...asked };
}

/** How long a look waits for something new. */
export const WAIT_MS = 20_000;

/** How often it is seen whether the queue's state changed, while a look waits. */
const NOTICE_MS = 200;

export interface StandingOptions {
  standsFor: StandsFor;
  saving: Saving;
  store: Store;
  queue: Pick<Queue, "list" | "hold">;
  paths: Paths;
  /** Whether something is being done outside now that says how a job ended (its status). */
  busy?: () => boolean;
  /** Whether a push may be being started now. */
  starting?: () => boolean;
  /** Hears that it takes new pushes from now on. */
  onTakes?: () => void;
  waitMs?: number;
}

/** A standby's side of the looks: which copies are kept elsewhere, and whether it takes new pushes. */
export class Standing {
  readonly #o: StandingOptions;
  /** This agent: another that starts in its place counts its copies anew. */
  readonly #boot = crypto.randomUUID();
  #takes = false;
  #lies = false;
  #took: number | undefined;
  #handed = false;
  #closed = false;
  /** How many changes of the store were noticed (`Store.changes`). */
  #noticed = -1;
  /** The jobs that ended, and the first copy that came with each one's log. */
  readonly #logs = new Map<string, number | undefined>();
  /** Those whose log is kept already, before their end is: what they have on a cloud goes in between. */
  readonly #before = new Set<string>();

  constructor(options: StandingOptions) {
    this.#o = options;
  }

  /** Whether it takes new pushes now. */
  get takes(): boolean {
    return this.#takes && !this.#handed;
  }

  /** Whether a new head is to lie for a while before it is run (`Look.lies`). */
  get lies(): boolean {
    return this.#lies;
  }

  /** A job changed: once it ended, its log is kept too. */
  changed(job: Job): void {
    if (FINAL.has(job.state) && job.log !== null && !this.#before.delete(job.id)) this.#logs.set(job.id, undefined);
  }

  /** This agent stops: from here on its queue has how that ended its jobs, which is nothing to go on from. */
  close(): void {
    this.#closed = true;
  }

  /** Says how it is, and gives a copy once there is something that the one kept doesn't have. */
  async look({ has, take, lies, hand, goesOn }: Look): Promise<Looked> {
    const { saving, queue, store, paths, standsFor, busy, starting, waitMs = WAIT_MS } = this.#o;
    if (this.#closed) throw new Unsaved();
    const known = has?.boot === this.#boot;
    if (has !== undefined && known) this.#kept(has.at);
    const took = this.takes;
    this.#lies = lies === true;
    this.#takes = take !== undefined;
    if (this.takes) this.#took = take;
    if (this.takes && !took) this.#o.onTakes?.();
    if (!this.#handed) queue.hold(hand);
    const isStill = () => !saving.waits && busy?.() !== true && starting?.() !== true;
    const isQuiet = () => queue.list("running").length === 0 && isStill();
    // Where each that runs is, is in the copy then: whoever goes on from it follows them.
    const isDone = () =>
      goesOn === true ? queue.list("running").every(({ remote }) => remote !== undefined) && isStill() : isQuiet();
    if (known && !(hand && isDone())) await this.#change(waitMs);
    else this.#notice();
    if (this.#closed) throw new Unsaved();
    // All in one step from here: nothing starts between what is said and what is copied.
    const quiet = isQuiet();
    if (hand && isDone()) {
      this.#handed = true;
      saving.close();
    }
    const at = saving.taking();
    const [running, waiting] = [queue.list("running").length, queue.list("queued").length];
    const says = {
      schema: 1 as const,
      boot: this.#boot,
      at,
      takes: this.takes || starting?.() === true,
      ...(this.#took === undefined ? {} : { took: this.#took }),
      jobs: { running, waiting, ended: store.counts().jobs - running - waiting },
      quiet,
      ...(this.#handed ? { handed: true as const } : {}),
    };
    if (known && !saving.due) return { ...says, logs: {} };
    // The copy that says how a job ended lets its box go, and its log with it.
    for (const { id, log } of queue.list("running"))
      if (log !== null && !this.#before.has(id) && !this.#logs.has(id) && store.ends(id) !== undefined)
        this.#logs.set(id, undefined);
    const logs: Looked["logs"] = {};
    for (const [id, since] of this.#logs) {
      const path = store.get(id)?.log;
      const log = path == null ? undefined : logEnd(path);
      if (log === undefined) this.#logs.delete(id);
      else {
        logs[id] = log;
        if (since === undefined) this.#logs.set(id, at);
      }
    }
    return { ...says, copy: copyOf(store, paths, standsFor.repositories), logs };
  }

  /** The copy `at` is kept, with the logs that came with it. */
  #kept(at: number): void {
    this.#o.saving.took(at);
    for (const [id, since] of this.#logs) {
      if (since === undefined || since > at) continue;
      this.#logs.delete(id);
      if (!FINAL.has(this.#o.store.get(id)?.state ?? "lost")) this.#before.add(id);
    }
  }

  /** Whatever was written in the queue's state is a change, wherever it was written from. */
  #notice(): void {
    const changes = this.#o.store.changes();
    if (changes !== this.#noticed) this.#o.saving.changed();
    this.#noticed = changes;
  }

  async #change(ms: number): Promise<void> {
    const until = performance.now() + ms;
    while (!this.#closed) {
      this.#notice();
      const left = until - performance.now();
      if (this.#o.saving.due || left <= 0) return;
      await this.#o.saving.change(Math.min(left, NOTICE_MS));
    }
  }
}
