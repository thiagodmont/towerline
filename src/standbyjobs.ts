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
/** How long the first of these answers is waited for. */
const FIRST_MS = 5_000;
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

export interface StandbyJobsOptions {
  /** By what this router asks it; nothing when none stands in for it, or its starter doesn't answer. */
  told: () => ToldStandby | undefined;
  jobs: () => JobsThere;
  /** What it is called, as a router is. */
  name: () => string;
  ask?: typeof askStandby;
  now?: () => number;
  paceMs?: number;
}

type Said = { router: string } & ({ res: Response } | { why: string });

/** What a router asks its standby of the jobs there: nothing when there is none to ask. */
export class StandbyJobs {
  readonly #o: Required<StandbyJobsOptions>;
  /** What it said last of all of them: when that was asked, how many there were by then, and of which standby. */
  #listed: { at: number; jobs: string; of: string; said: Carried } | undefined;
  #listing: Promise<Carried> | undefined;
  /** The questions about one job, one at a time. */
  #turn: Promise<unknown> = Promise.resolve();

  constructor(options: StandbyJobsOptions) {
    this.#o = { ask: askStandby, now: Date.now, paceMs: PACE_MS, ...options };
  }

  /** What the standby is called that can be asked; nothing when there is none. */
  get who(): string | undefined {
    return this.#o.told() === undefined ? undefined : this.#o.name();
  }

  /** `path`: as a machine asks its router (`/runner/v1/pushed`). Waits no longer than `ms`. */
  async ask(path: string, body: object, ms: number): Promise<Said | undefined> {
    const told = this.#o.told();
    if (told === undefined) return undefined;
    const router = this.#o.name();
    const [, ref, what] = path.split("/");
    const isAll = ref === undefined && !("commit" in body);
    try {
      const said = isAll ? this.#all(told, ms) : this.#inTurn(told, { ref, what, ...body }, ms);
      return { router, res: uncarried(await said) };
    } catch (error) {
      return { router, why: reason(error as Error) };
    }
  }

  /** All of them, as it said it a moment ago: or longer ago, when nothing goes on there and nothing did since. */
  async #all(told: ToldStandby, ms: number): Promise<Carried> {
    const { now } = this.#o;
    const jobs = this.#o.jobs();
    const count = JSON.stringify(jobs);
    const before = this.#listed?.of === told.id ? this.#listed : undefined;
    const isIdle = jobs !== null && jobs.running + jobs.waiting === 0;
    if (before !== undefined && (now() - before.at < LIST_MS || (isIdle && before.jobs === count))) return before.said;
    if (this.#listing === undefined) {
      const at = now();
      this.#listing = this.#ask(told, {}, LIST_MS).then((said) => {
        this.#listed = { at, jobs: count, of: told.id, said };
        return said;
      });
      void this.#listing.catch(() => {}).finally(() => (this.#listing = undefined));
    }
    // It may take a while to begin there: what it said before is shown till then.
    const late = Bun.sleep(before === undefined ? Math.max(ms, FIRST_MS) : ms).then(() => {
      if (before === undefined) throw new Error("it hasn't answered yet");
      return before.said;
    });
    return Promise.race([this.#listing, late]);
  }

  #inTurn(told: ToldStandby, body: object, ms: number): Promise<Carried> {
    let next: Promise<void> | undefined;
    const its = this.#turn.then(() => {
      next = Bun.sleep(this.#o.paceMs);
      return this.#ask(told, body, ms);
    });
    this.#turn = its.catch(() => {}).then(() => next);
    return its;
  }

  async #ask(told: ToldStandby, body: object, ms: number): Promise<Carried> {
    const said = await this.#o.ask(told, { ...body, ask: "pushed" }, new AbortController().signal, ms);
    if (said === undefined) throw new Error("none works now");
    return said as Carried;
  }
}
