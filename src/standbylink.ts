import { mkdirSync } from "node:fs";
import type { Git } from "./checkout.ts";
import { reason } from "./link.ts";
import type { Answer } from "./machine.ts";
import type { About } from "./machines.ts";
import type { RunnerWork } from "./network.ts";
import { type AskedJob, type OwnWork, ownSide, parseAsked } from "./ownjob.ts";
import { printable } from "./printable.ts";
import { onGitHub } from "./repositories.ts";
import { askStarter } from "./starterlink.ts";
import { smallBytes } from "./strangers.ts";
import type { ToldStandby } from "./toldstandby.ts";
import { Refusal, type RouterSide } from "./worker.ts";

/*
 * A machine's side of its router's standby (docs/plan/standby-machines.md › Two routers for a machine): while its router leaves it to
 * that one, it asks for jobs there too, by way of the starter that its router told it of.
 */

/** How long the starter has to answer: it holds an ask until there is a job, or says that no standby works. */
const ANSWER_MS = 60_000;
/**
 * The same for a report, which nothing holds. With the wait before it (`STANDBY_REPORT_MS`) it is no longer than a machine counts as
 * silence for each report (`Worker`): so it stops its job before the standby takes it for lost.
 */
const REPORTED_MS = 30_000;
/** The most of an answer that is read: a job is its name, and what those before it gave. */
const MOST_ANSWER = 2 * 1024 * 1024;
/** How often a job is reported on there: each report starts a program in the container. */
export const STANDBY_REPORT_MS = 20_000;
/** How long the reports that go on as this machine's agent stops still have. */
const LAST_MS = 10_000;
/** How long until it is asked again whether a standby works, when none does. */
const NONE_MS = 30_000;
/** How often it looks whether its router leaves it to the standby now. */
const LOOK_MS = 5_000;
/** The least time between two asks, and how long a change waits for others: each ask starts a program there. */
const PACE_MS = 2_000;
/** How long what is known of a repository holds: that this machine can read it, and that it can't. */
const READS_MS = 60 * 60_000;
const READS_NOT_MS = 30 * 60_000;
/** How long a code host has to say that it can be read, and how many are asked at once. */
const READ_MS = 30_000;
const READ_AT_ONCE = 4;

/** Asks the standby by way of its starter: what it says, or nothing when none works now. Throws, saying why it can't. */
export async function askStandby(
  told: ToldStandby,
  body: object,
  signal: AbortSignal,
  ms = ANSWER_MS,
): Promise<unknown> {
  const res = await askStarter(told, "/machine", {
    ...{ method: "POST", signal: AbortSignal.any([signal, AbortSignal.timeout(ms)]) },
    headers: { authorization: `Machine ${told.machine}.${told.key}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.status === 204) return undefined;
  const text = (await smallBytes(res, ms, MOST_ANSWER))?.toString("utf8");
  if (text === undefined) throw new Error("its answer is too long, or didn't come whole in time");
  if (!res.ok)
    throw new Error(
      res.status === 404 ? "it doesn't know this machine" : `it answers ${res.status}: ${text.trim().slice(0, 200)}`,
    );
  return JSON.parse(text);
}

/** By which of its addresses this machine reads each repository of its router's, asked now and then: git says so itself. */
export class Reads {
  readonly #git: Git;
  /** A folder that is in no repository. */
  readonly #in: string;
  readonly #now: () => number;
  readonly #known = new Map<string, { by?: string; at: number }>();

  constructor(git: Git, folder: string, now: () => number = Date.now) {
    this.#git = git;
    this.#in = folder;
    this.#now = now;
  }

  /** Where a repository is read from: its own address, as nothing says otherwise. */
  by(repo: string): string {
    return this.#known.get(repo)?.by ?? repo;
  }

  /** Those of these repositories that can be read, by their address. */
  async of(repositories: readonly string[], signal: AbortSignal): Promise<string[]> {
    const left = repositories.filter((repo) => !this.#holds(repo)).values();
    const asks = async () => {
      for (const repo of left) {
        const by = await this.#ask(repo, signal);
        if (signal.aborted) return;
        this.#known.set(repo, { ...(by === undefined ? {} : { by }), at: this.#now() });
      }
    };
    await Promise.all(Array.from({ length: READ_AT_ONCE }, asks));
    return repositories.filter((repo) => this.#known.get(repo)?.by !== undefined);
  }

  #holds(repo: string): boolean {
    const its = this.#known.get(repo);
    return its !== undefined && this.#now() - its.at < (its.by === undefined ? READS_NOT_MS : READS_MS);
  }

  /**
   * GitHub has each repository over HTTPS too, where a public one needs no sign-in: first, as an address for ssh is its router's
   * way there, and this machine may have no key.
   */
  async #ask(repo: string, signal: AbortSignal): Promise<string | undefined> {
    const its = onGitHub(repo);
    mkdirSync(this.#in, { recursive: true, mode: 0o700 });
    for (const by of new Set([...(its === undefined ? [] : [`https://github.com/${its}.git`]), repo])) {
      const over = AbortSignal.any([signal, AbortSignal.timeout(READ_MS)]);
      if ((await this.#git(["ls-remote", "-q", "--end-of-options", by, "HEAD"], this.#in, over)).code === 0) return by;
    }
    return undefined;
  }
}

export interface StandbyLinkOptions {
  /** What its router told of its standby; nothing when it told of none, or this machine's user has it ask none. */
  told: () => ToldStandby | undefined;
  /** Whether its user has it run jobs of the one that gave it: a job that waits for its turn here is begun no more once they don't. */
  isOn?: (from: ToldStandby) => boolean;
  /** Whether its router leaves this machine to it now: it doesn't answer, or lends the pushes. */
  isLeft: () => boolean;
  about: () => About;
  /** The slots that are free here, whoever gave what uses the others (`Ask.free`). */
  free: () => number;
  /** What runs its jobs, with a queue's turn each: each is worked out from its commit (`ownSide`). */
  worker: (side: RouterSide) => RunnerWork;
  own: Omit<OwnWork, "by">;
  reads: Pick<Reads, "of" | "by">;
  say: (line: string) => void;
  /** This many times faster, for tests. */
  pace?: number;
}

/** How it is with the standby: whether it is asked now, and whether one answered. */
export interface StandbyState {
  asks: boolean;
  connected: boolean;
  why?: string;
}

/** Asks the standby for jobs, again and again, for as long as its router leaves this machine to it. */
export class StandbyLink {
  readonly #o: Required<StandbyLinkOptions>;
  readonly work: RunnerWork;
  /** The jobs that it gave, each with what this machine knew it by then: how one goes is said there, whatever is told since. */
  readonly #jobs = new Map<string, { job: AskedJob; from: ToldStandby; heard: PromiseWithResolvers<void> }>();
  readonly #left = new AbortController();
  /** A while after that: a report that has no answer isn't waited for any more. */
  readonly #late = new AbortController();
  #state: StandbyState = { asks: false, connected: false };
  /** What the ask held now said, and how to end it. */
  #held: { said: string; end: AbortController } | undefined;
  #changes: ReturnType<typeof setTimeout> | undefined;
  readonly #ended: Promise<void>;

  constructor(options: StandbyLinkOptions) {
    this.#o = { pace: 1, isOn: () => true, ...options };
    const { own, reads, told, isOn } = this.#o;
    const asked = (id: string) => {
      const its = this.#jobs.get(id);
      // By the one that gave it: its router may tell of none meanwhile (paused, or put aside), and waits for this job to end.
      if (its && !isOn(its.from)) throw new Refusal("its user has it run nothing more for the standby", "canceled");
      // What may run here is as its router says it now, where it still says so.
      return its && { job: its.job, told: (told() ?? its.from).repositories };
    };
    const side = ownSide((id, body) => this.#report(id, body), asked, { ...own, by: (repo) => reads.by(repo) });
    this.work = this.#o.worker({
      ...side,
      bundle: async (id, to, signal) => {
        await this.#isIts(id, signal);
        return side.bundle(id, to, signal);
      },
    });
    this.#ended = this.#run();
  }

  get state(): StandbyState {
    return this.#state;
  }

  /**
   * What this machine has room for may have changed, or whether it asks at all: an ask that says otherwise is ended soon, and made
   * again.
   */
  changed(): void {
    if (this.#held === undefined || this.#changes !== undefined) return;
    this.#changes = setTimeout(() => {
      this.#changes = undefined;
      if (!this.#asks() || this.#held?.said !== this.#says()) this.#held?.end.abort();
    }, PACE_MS / this.#o.pace);
    this.#changes.unref?.();
  }

  /** Whether it asks there now: its user has it do so, and its router leaves it to that one, and doesn't have it rest. */
  #asks(): boolean {
    return this.#o.told() !== undefined && this.#o.isLeft();
  }

  /** What it says as it asks: nothing of what else runs here, which is none of the standby's business. */
  #says(): string {
    const { version, system, arch, slots, containers } = this.#o.about();
    const about = { version, system, arch, slots, ...(containers === undefined ? {} : { containers }) };
    return JSON.stringify({ about: { ...about, used: 0, running: [] }, free: this.#o.free(), jobs: this.work.jobs });
  }

  /** Asks no more; then stops what runs for it, and says so there. */
  async stop(): Promise<void> {
    this.#left.abort();
    clearTimeout(this.#changes);
    await this.#ended;
    const late = setTimeout(() => this.#late.abort(), LAST_MS / this.#o.pace);
    await this.work.stop();
    clearTimeout(late);
  }

  async #run(): Promise<void> {
    const { signal } = this.#left;
    const { say } = this.#o;
    let wait = 0;
    for (;;) {
      await this.#wait(wait);
      if (signal.aborted) return;
      const told = this.#o.told();
      if (told === undefined || !this.#o.isLeft()) {
        if (this.#state.connected) say("asks the standby for no more jobs: its router gives them again");
        this.#state = { asks: false, connected: false };
        wait = LOOK_MS;
        continue;
      }
      const why = await this.#ask(told);
      if (signal.aborted) return;
      if (why === ENDED) {
        // It has something else to say, and waited a while already.
        wait = 0;
        continue;
      }
      if (why === undefined && !this.#state.connected) say(`connected to the standby, at ${told.address}`);
      // That none works is how it is until its router was silent for a while, and no trouble.
      if (why !== undefined && (this.#state.connected || (why !== NONE && this.#state.why !== why)))
        say(`not connected to the standby: ${why}`);
      this.#state = { asks: true, connected: why === undefined, ...(why === undefined ? {} : { why }) };
      wait = why === undefined ? PACE_MS : NONE_MS;
    }
  }

  async #wait(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, ms / this.#o.pace);
    const over = () => resolve();
    this.#left.signal.addEventListener("abort", over);
    await promise;
    this.#left.signal.removeEventListener("abort", over);
    clearTimeout(timer);
  }

  /** One ask: why it failed, or nothing. */
  async #ask(told: ToldStandby): Promise<string | undefined> {
    const held = { said: this.#says(), end: new AbortController() };
    const signal = AbortSignal.any([this.#left.signal, held.end.signal]);
    try {
      const repositories = told.repositories.map(({ repo }) => repo);
      const reads = await this.#o.reads.of(repositories, this.#left.signal);
      // The code hosts may have taken a while: it may ask no more, or another. What is free here is said as it is now.
      if (!this.#asks() || !Bun.deepEquals(this.#o.told(), told)) return ENDED;
      held.said = this.#says();
      this.#held = held;
      const said = await askStandby(told, { ask: "next", ...JSON.parse(held.said), reads }, signal);
      if (said === undefined) return NONE;
      const { version, job } = Object(said) as Record<string, unknown>;
      const mine = this.#o.about().version;
      if (version !== mine) return `it is Towerline ${printable(String(version).slice(0, 64))}, and this is ${mine}`;
      const asked = job === undefined ? undefined : parseAsked(job);
      if (typeof asked === "string") return `what it gave isn't a job: ${asked}`;
      // Not once it asks no more (turned off, paused, its router is back): it goes to another machine, or waits there.
      if (asked !== undefined && this.#asks()) this.#take(asked, told);
      return undefined;
    } catch (error) {
      return signal.aborted ? ENDED : printable(reason(error as Error));
    } finally {
      this.#held = undefined;
    }
  }

  #take(job: AskedJob, from: ToldStandby): void {
    for (const id of this.#jobs.keys()) if (!this.work.jobs.includes(id)) this.#jobs.delete(id);
    // No more than it has room for: it said how much that is, and one that is given all the same goes elsewhere, or waits there.
    if (this.#jobs.has(job.id) || this.#o.free() < Math.max(1, job.weight)) return;
    this.#jobs.set(job.id, { job, from, heard: Promise.withResolvers() });
    // Its project is what this machine's own router calls it. One that this is no job of isn't run, and its log there says so.
    const project = from.repositories.find(({ repo }) => repo === job.repo)?.project ?? "unknown";
    this.work.take({ ...job, project, spec: {} });
  }

  /**
   * Waits until the standby said that this job is this machine's: what it gave may have come late, and be another's by now, which no
   * code host knows. One that never says so has the job stopped (`Worker`).
   */
  async #isIts(id: string, signal: AbortSignal): Promise<void> {
    const over = Promise.withResolvers<void>();
    const end = () => over.reject(new Error("it was stopped"));
    if (signal.aborted) end();
    signal.addEventListener("abort", end, { once: true });
    try {
      await Promise.race([this.#jobs.get(id)?.heard.promise, over.promise]);
    } finally {
      signal.removeEventListener("abort", end);
    }
  }

  async #report(id: string, body: Parameters<RouterSide["report"]>[1]): Promise<Answer> {
    const { from, heard } = this.#jobs.get(id) ?? {};
    const said = from && (await askStandby(from, { ask: "report", id, ...body }, this.#late.signal, REPORTED_MS));
    const { received, stop, ended } = Object(said) as Partial<Answer>;
    // None works, for now or for good: the job goes on for a while, as with a router that doesn't answer.
    if (!Number.isSafeInteger(received) || typeof stop !== "boolean" || typeof ended !== "boolean")
      throw new Error("no standby answers");
    if (!ended) heard?.resolve();
    return { received: received as number, stop, ended };
  }
}

const NONE = "none works now";
/** An ask that was ended here: that says nothing of the standby. */
const ENDED = "ended here";
