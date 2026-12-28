import { reason } from "./link.ts";
import type { PushedAsk } from "./pushed.ts";
import { askStandby } from "./standbylink.ts";
import type { ToldStandby } from "./toldstandby.ts";

/*
 * What a router's standby runs, as its router asks for it (docs/plan/cloud-router.md › Seen from the computer): the questions that a machine
 * asks its router of what it pushed there (`src/pushed.ts`), by way of the starter.
 */

/** What goes along with a part of a log. */
const HEADERS = ["x-log-from", "x-log-next", "x-log-done"];
/** How long what a standby said of its jobs is used again, while some of them go on: each question starts a program there. */
const LIST_MS = 15_000;
/** For how long that is said still, while it doesn't answer: then why. */
const OLD_MS = 60_000;
/** How long the first of these answers is waited for: less than who asks this agent waits (`AgentClient`). */
const FIRST_MS = 4_000;
/** The least time from one question about a job to the next, as of a log that is followed. */
const PACE_MS = 2_000;

/** An answer as it goes by way of the starter, which has texts alone. */
export interface Carried {
  status: number;
  headers: Record<string, string>;
  /** In base64: a log isn't text. */
  body: string;
}

export async function carried(res: Response): Promise<Carried> {
  const headers = HEADERS.flatMap((name) => {
    const value = res.headers.get(name);
    return value === null ? [] : [[name, value]];
  });
  const body = Buffer.from(await res.arrayBuffer()).toString("base64");
  return { status: res.status, headers: Object.fromEntries(headers), body };
}

/** The same, as it was: throws when it isn't one. */
export function uncarried(value: unknown): Response {
  const { status, headers, body } = Object(value) as Partial<Carried>;
  if (!Number.isInteger(status) || (status as number) < 200 || (status as number) > 599 || typeof body !== "string")
    throw new Error("it didn't say");
  const its = HEADERS.flatMap((name): [string, string][] => {
    const said = (Object(headers) as Record<string, unknown>)[name];
    return typeof said === "string" && /^\d{1,16}$/.test(said) ? [[name, said]] : [];
  });
  return new Response(Buffer.from(body, "base64"), { status: status as number, headers: its });
}

/** What was asked, or nothing when it isn't one of these. */
export function parsePushedAsk({ ref, what, from, commit }: Record<string, unknown>): PushedAsk | undefined {
  if (ref !== undefined && !(typeof ref === "string" && /^[A-Za-z0-9-]{1,64}$/.test(ref))) return undefined;
  if (what !== undefined && !(ref !== undefined && (what === "log" || what === "cancel"))) return undefined;
  return { ref: ref as string | undefined, what: what as string | undefined, from, commit };
}

/** How many of its jobs run, wait and have ended there, as its starter said last. */
export type JobsThere = { running: number; waiting: number; ended?: number } | null;

/** The standby that has the pushes: by what this router asks it, since when it is there, and its jobs; or why it can't be asked now. */
export type StandbyThere = { told: ToldStandby; since: number; jobs: JobsThere } | { why: string };

export interface StandbyJobsOptions {
  /** Nothing when none stands in for this router, and nothing of one's work is on its way here. */
  there: () => StandbyThere | undefined;
  /** What it is called, as a router is. */
  name: () => string;
  ask?: typeof askStandby;
  now?: () => number;
  paceMs?: number;
}

const BUSY = "it didn't answer in time";

type Said = { router: string } & ({ res: Response } | { why: string });

/** What a router asks its standby of the jobs there: nothing when there is none to ask. */
export class StandbyJobs {
  readonly #o: Required<StandbyJobsOptions>;
  /** What it said last of all of them: when that was asked, how many there were by then, and of which standby. */
  #listed: { at: number; jobs: string; of: string; said: Carried } | undefined;
  #listing: Promise<Carried> | undefined;
  /** The last time that it didn't, while none did since. */
  #failed: { at: number; of: string; error: unknown } | undefined;
  /** The questions about one job, one at a time, and those about a commit: no log that is followed holds them up. */
  readonly #turns = { job: Promise.resolve() as Promise<unknown>, commit: Promise.resolve() as Promise<unknown> };

  constructor(options: StandbyJobsOptions) {
    this.#o = { ask: askStandby, now: Date.now, paceMs: PACE_MS, ...options };
  }

  /** What the standby is called that has the pushes, also when it can't be asked now; nothing when there is none. */
  get who(): string | undefined {
    return this.#o.there() === undefined ? undefined : this.#o.name();
  }

  /** `path`: as a machine asks its router (`/runner/v1/pushed`). Waits no longer than `ms`, but for the first list. */
  async ask(path: string, body: object, ms: number): Promise<Said | undefined> {
    const there = this.#o.there();
    if (there === undefined) return undefined;
    const router = this.#o.name();
    const [, ref, what] = path.split("/");
    const isAll = ref === undefined && !("commit" in body);
    if ("why" in there) {
      const last = isAll ? this.#lately() : undefined;
      return { router, ...(last === undefined ? { why: there.why } : { res: uncarried(last) }) };
    }
    const asks = { ref, what, ...body };
    try {
      // An end that is asked for waits for no log that is followed: whoever asks would have given up by then.
      const said = isAll
        ? this.#all(there, ms)
        : what === "cancel"
          ? this.#ask(there.told, asks, ms)
          : this.#inTurn(there.told, asks, ms);
      return { router, res: uncarried(await said) };
    } catch (error) {
      return { router, why: reason(error as Error) };
    }
  }

  /** What it said last, for as long as that says something still though it can't be asked. */
  #lately(): Carried | undefined {
    return this.#listed !== undefined && this.#o.now() - this.#listed.at < OLD_MS ? this.#listed.said : undefined;
  }

  /** All of them, as it said it a moment ago: or longer ago, when nothing goes on there and nothing did since. */
  async #all({ told, since, jobs }: Exclude<StandbyThere, { why: string }>, ms: number): Promise<Carried> {
    const { now } = this.#o;
    const count = JSON.stringify(jobs);
    // The next one is told apart by when it began: it may have done as many jobs as the one before.
    const of = `${told.id} ${since}`;
    const before = this.#listed?.of === of ? this.#listed : undefined;
    const isIdle = jobs !== null && jobs.running + jobs.waiting === 0;
    if (before !== undefined && (now() - before.at < LIST_MS || (isIdle && before.jobs === count))) return before.said;
    try {
      const listing = this.#listing ?? this.#lists(told, of, count);
      // It may take a while to begin there: what it said before is shown till then.
      const late = Bun.sleep(before === undefined ? Math.max(ms, FIRST_MS) : ms).then(() => {
        if (before === undefined) throw new Error("it hasn't answered yet");
        return before.said;
      });
      return await Promise.race([listing, late]);
    } catch (error) {
      const last = before === undefined ? undefined : this.#lately();
      if (last === undefined) throw error;
      return last;
    }
  }

  async #lists(told: ToldStandby, of: string, jobs: string): Promise<Carried> {
    const at = this.#o.now();
    // Nor is one that didn't answer asked again sooner: it may have trouble enough.
    if (this.#failed?.of === of && at - this.#failed.at < LIST_MS) throw this.#failed.error;
    this.#listing = this.#ask(told, {}, LIST_MS);
    try {
      const said = await this.#listing;
      this.#listed = { at, jobs, of, said };
      this.#failed = undefined;
      return said;
    } catch (error) {
      this.#failed = { at, of, error };
      throw error;
    } finally {
      this.#listing = undefined;
    }
  }

  #inTurn(told: ToldStandby, body: object, ms: number): Promise<Carried> {
    const until = performance.now() + ms;
    const line = "commit" in body ? "commit" : "job";
    let next: Promise<void> | undefined;
    const its = this.#turns[line].then(() => {
      const left = Math.floor(until - performance.now());
      // Whoever asked has given up.
      if (left <= 0) throw new Error(BUSY);
      // Whoever waits for a commit asks now and then only.
      if (line === "job") next = Bun.sleep(this.#o.paceMs);
      return this.#ask(told, body, left);
    });
    this.#turns[line] = its.catch(() => {}).then(() => next);
    const late = Bun.sleep(ms).then(() => {
      throw new Error(BUSY);
    });
    return Promise.race([its, late]);
  }

  async #ask(told: ToldStandby, body: object, ms: number): Promise<Carried> {
    const said = await this.#o.ask(told, { ...body, ask: "pushed" }, new AbortController().signal, ms);
    if (said === undefined) throw new Error("none works now");
    return said as Carried;
  }
}
