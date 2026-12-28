import { type RouterView, UNNAMED } from "./beats.ts";
import { type HostState, nameOfHost } from "./hosted.ts";
import { takeLock } from "./lock.ts";
import { ownFolder, type Paths } from "./paths.ts";
import { printable } from "./printable.ts";
import {
  idles,
  isOn,
  NO_STANDBY,
  type On,
  PAUSED,
  readStarter,
  type StarterAt,
  setUpOn,
  swaps,
} from "./starterfile.ts";
import { VERSION } from "./version.ts";

/*
 * What changes which standby a router has (docs/plan/machine-host.md › How it is asked for): one of its machines is to host it, or
 * no more, and which of the two that are set up is in use. Each takes a while, as nothing of what a standby did may be lost, so it
 * is done here in the agent, one at a time: a terminal and the dashboard ask for it, and read how it goes. What sets one up on
 * Cloudflare (`cloudflare/setup.ts`) waits for the same things.
 */

/** What such a change goes by, wherever it is done. */
export interface Waits {
  /** Hears how it goes, a line at a time. */
  say: (line: string) => void;
  /** What the agent says of its standby; once it asked its starter now, with `ask`. */
  router: (ask: boolean) => Promise<RouterView>;
  /** Stops it, with its reason. */
  signal: AbortSignal;
  /** How long between two questions, and how long a standby may take to be made ready. */
  options: { pollMs?: number; waitMs?: number };
}

const POLL_MS = 3000;
const WAIT_MS = 8 * 60_000;

/** Does `work` while nobody else on this machine changes which standby there is: what is kept of it here has one writer. */
export async function alone<T>(p: Paths, work: () => Promise<T>): Promise<T> {
  ownFolder(p);
  const lock = takeLock(p.cloudflareLock, 0, "the standby's", "nothing sets one up or deletes it");
  if (lock === undefined)
    throw new Error("the standby is being set up or changed already, in another terminal or on the dashboard");
  try {
    return await work();
  } finally {
    lock.close();
  }
}

/** What comes of `waited`, unless `signal` ends the wait before, with its reason: a wait, or a question to a person. */
export async function unlessStopped<T>(waited: Promise<T>, signal: AbortSignal): Promise<T> {
  const stopped = Promise.withResolvers<never>();
  const stop = () => stopped.reject(signal.reason);
  signal.addEventListener("abort", stop);
  try {
    signal.throwIfAborted();
    return await Promise.race([waited, stopped.promise]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** Which one is waited for, and what there is to say of it. */
export interface Readying {
  /** Whether that is what its starter prepared last, and not what was there before. */
  isIts: (prepared: { version: string; sent: string }) => boolean;
  /** What is said first. */
  first: string;
  /** What to do about its GitHub token when it hears no push. */
  token: string;
  /** How the command calls where it is. */
  on: string;
}

/**
 * Waits until a standby could start, as its starter says. What there is to say of it then, or nothing when none can: that is said,
 * with why.
 */
export async function readyView(
  { say, router, signal, options }: Waits,
  { isIts, first, token, on }: Readying,
): Promise<RouterView | undefined> {
  say(first);
  const until = performance.now() + (options.waitMs ?? WAIT_MS);
  let view: RouterView;
  for (;;) {
    view = await unlessStopped(router(true), signal);
    const { standby } = view;
    const its = standby?.prepared;
    const prepared = its != null && isIts(its) ? its : undefined;
    if (prepared?.why === null) break;
    const why = prepared?.why ?? standby?.wrong;
    if (prepared !== undefined || performance.now() > until) {
      say(`It isn't ready: ${printable(why ?? "its starter doesn't say why")}`);
      say(
        `Its starter goes on trying. \`towerline router\` says how it is, and \`towerline router remove ${on}\` deletes it`,
      );
      return undefined;
    }
    await unlessStopped(Bun.sleep(options.pollMs ?? POLL_MS), signal);
  }
  if (view.hears.length === 0) {
    say(`It hears no push, so it takes over nothing: ${token}`);
    return view;
  }
  say(
    "✓ It is ready: it takes over once this machine is away for 2 minutes, and gives back what it did when it returns",
  );
  say(
    `\`towerline router\` says how it is. \`router pause\` has it take over no more, and \`router remove ${on}\` deletes it`,
  );
  return view;
}

/**
 * Whether the one in use is as its user has it stay, paused or with the pushes, and not made ready to take over: that is said then,
 * with what has it be made ready.
 */
export function staysAsItWas({ paused, lent }: Pick<StarterAt, "paused" | "lent">, say: Waits["say"]): boolean {
  if (paused) say("It is paused, as it was: `towerline router resume` has it take over again");
  else if (lent !== undefined) {
    say(
      "It has your new pushes still, as you asked, and runs them as it was. Once `towerline router take-back` has given",
    );
    say("them back, it is made ready to take over with this Towerline");
  }
  return paused || lent !== undefined;
}

/** Waits until the standby has ended its jobs and gone, and what it did is here. `anyway`: what doesn't wait for that. */
export async function untilIdle({ say, router, signal, options }: Waits, anyway: string): Promise<void> {
  for (let waits = false; ; waits = true) {
    const { standby } = await unlessStopped(router(true), signal);
    if (standby === null) return;
    if (standby.wrong !== null)
      throw new Error(
        `its starter doesn't answer (${printable(standby.wrong)}): what its standby did last may not be here yet. ` +
          `${anyway} deletes it all the same`,
      );
    if (!standby.owes) return;
    if (!waits) say(`Waiting for the standby to end its jobs, and to give back what it did (${anyway} doesn't wait)…`);
    await unlessStopped(Bun.sleep(options.pollMs ?? POLL_MS), signal);
  }
}

/**
 * Has the one in use stand in no more, waits until nothing that it did is there only, and does `then`. What ends it before leaves that
 * one as its user has it.
 */
export async function onceIdle<T>(starter: string, here: Waits, anyway: string, then: () => T): Promise<T> {
  idles(starter, true);
  try {
    await untilIdle(here, anyway);
    if (readStarter(starter)?.idle !== true) throw new Error("it was resumed, or removed, meanwhile");
    here.signal.throwIfAborted();
    return then();
  } catch (error) {
    if (readStarter(starter)?.idle) idles(starter, false);
    void here.router(true).catch(() => {});
    throw error;
  }
}

/** What is asked for: `on` is one of this router's machines, by its name, or null for Cloudflare. */
export interface ChangeAsked {
  what: "add" | "use" | "remove";
  on: string | null;
  /** To remove it at once: what it did and didn't give back yet is lost. */
  force?: boolean;
}

/** What is done, or was done last, a line at a time. */
export interface ChangeView {
  what: ChangeAsked["what"];
  on: string | null;
  since: number;
  lines: readonly string[];
  /** How it ended, and when, once it did: well, or why not. `why` is null when it isn't ready to take over, and its lines say why. */
  ended: { ok: boolean; why: string | null; at: number } | null;
}

/** What is asked for, checked, or what is wrong with it. */
export function parseChange(value: unknown): ChangeAsked | string {
  const { what, on, force = false } = Object(value) as Record<string, unknown>;
  if (what !== "add" && what !== "use" && what !== "remove") return "`what` is add, use or remove";
  if (on !== null && (typeof on !== "string" || on === "")) return "`on` is a machine's name, or null for Cloudflare";
  if (on === null && what !== "use") return "Cloudflare's is set up and deleted by a command of its own";
  if (typeof force !== "boolean") return "`force` is true or false";
  return { what, on: on as string | null, ...(force ? { force } : {}) };
}

export interface StandbyChangesOptions {
  p: Paths;
  router: Waits["router"];
  /** Has a machine host this router's standby, or not any more (`Network.host`). */
  host: (name: string, on: boolean) => void;
  /** Which of them does, and how that goes (`Hosted.state`); and what it is called. */
  hosted: () => HostState | undefined;
  nameOf: (standbyId: string) => string | undefined;
  options?: Waits["options"] & { hostMs?: number };
}

/** How long a machine has to begin to host it: it is told at once, and listens in a moment. */
const HOST_MS = 30_000;

const CLOUDFLARE = "Cloudflare";
/** How the command calls it, as a shell takes it. */
const asWritten = (on: string) => (on === CLOUDFLARE ? "cloudflare" : on.includes(" ") ? `'${on}'` : on);
const same = (one: string, other: string) => one.toLowerCase() === other.toLowerCase();

interface Going extends ChangeView {
  lines: string[];
  stopping: AbortController;
  over: Promise<void>;
}

export class StandbyChanges {
  readonly #o: StandbyChangesOptions;
  readonly #stopped = new AbortController();
  #going: Going | undefined;

  constructor(options: StandbyChangesOptions) {
    this.#o = options;
  }

  view(): ChangeView | null {
    if (this.#going === undefined) return null;
    const { stopping: _, over: __, ...view } = this.#going;
    return view;
  }

  /** Whether something goes on, which the agent's leaving would cut short. */
  get busy(): boolean {
    return this.#going !== undefined && this.#going.ended === null;
  }

  /** What was done last was read: it is shown no more. With `since`, only what had begun by then: whoever read it may be late. */
  seen(since = Number.POSITIVE_INFINITY): void {
    if (!this.busy && this.#going !== undefined && this.#going.since <= since) this.#going = undefined;
  }

  /** Begins it: it goes on after whoever asked was answered. */
  begin(asked: ChangeAsked): void {
    if (this.busy) throw new Error("something is being changed already: wait until it ends, or stop it");
    this.#stopped.signal.throwIfAborted();
    const { what, on } = asked;
    const lines: string[] = [];
    const stopping = new AbortController();
    const { p, router, options = {} } = this.#o;
    const signal = AbortSignal.any([stopping.signal, this.#stopped.signal]);
    const here: Waits = { say: (line) => void lines.push(line), router, signal, options };
    const going: Going = { ...{ what, on, since: Date.now(), lines, ended: null, stopping }, over: Promise.resolve() };
    going.over = alone(p, () => this.#does(asked, here)).then(
      (ok) => void (going.ended = { ok, why: null, at: Date.now() }),
      (error: Error) => void (going.ended = { ok: false, why: error.message, at: Date.now() }),
    );
    this.#going = going;
  }

  /**
   * Stops what goes on, as Ctrl-C does a command: which standby is in use is as it was then, unless that was said to be done. With
   * `since`, only what began then (`ChangeView`): whoever asks may be late.
   */
  async stop(since?: number): Promise<void> {
    if (since !== undefined && since !== this.#going?.since) return;
    this.#going?.stopping.abort(new Error("stopped"));
    await this.#going?.over;
  }

  /** The agent stops. */
  async close(): Promise<void> {
    this.#stopped.abort(new Error("the agent stopped"));
    await this.#going?.over;
  }

  #does({ what, on, force = false }: ChangeAsked, here: Waits): Promise<boolean> {
    if (what === "use") return this.#uses(on, here);
    return what === "add" ? this.#adds(on as string, here) : this.#removes(on as string, force, here);
  }

  /** What the machine that hosts it is called now; none, when none does. */
  get #host(): string | undefined {
    const its = this.#o.hosted();
    return its === undefined ? undefined : nameOfHost(its.machine, this.#o.nameOf);
  }

  /** What there is on that: Cloudflare's, by its own name. */
  #called(on: On): string {
    return on === "cloudflare" ? CLOUDFLARE : (this.#host ?? "the machine");
  }

  async #adds(name: string, here: Waits): Promise<boolean> {
    const { p, host, hosted, options = {} } = this.#o;
    const { hears, missing } = await unlessStopped(here.router(false), here.signal);
    if (hears.length === 0 && !missing.some(({ repo }) => repo !== undefined))
      throw new Error(`a standby would have nothing to run: ${nothingToRun(missing)}`);
    const before = this.#host;
    if (before !== undefined && !same(before, name))
      throw new Error(`${before} hosts it: \`towerline router remove ${asWritten(before)}\` first`);
    host(name, true);
    here.say(`Waiting for ${name} to begin…`);
    const until = performance.now() + (options.hostMs ?? HOST_MS);
    for (;;) {
      const { isThere = false, why } = hosted() ?? {};
      if (isThere) break;
      if (performance.now() > until) {
        here.say(`It isn't there yet: ${why ?? "that machine says nothing of it"}`);
        here.say(`It goes on trying. \`towerline router\` says how it is, and \`router remove ${name}\` ends it`);
        return false;
      }
      try {
        await unlessStopped(Bun.sleep(Math.min(options.pollMs ?? POLL_MS, 200)), here.signal);
      } catch (error) {
        // Its user wants it no more, and it did nothing yet. The agent that starts after this one goes on with it.
        if (before === undefined && !this.#stopped.signal.aborted) host(name, false);
        throw error;
      }
    }
    const at = readStarter(p.starter);
    here.say(`✓ ${name} hosts it, at ${setUpOn(at, "machine")?.address}`);
    if (at !== undefined && isOn(at) === "machine") return this.#isReady("machine", here);
    here.say(`This machine's standby is the one on ${CLOUDFLARE} still: \`towerline router use ${name}\` changes over`);
    return true;
  }

  async #uses(asked: string | null, here: Waits): Promise<boolean> {
    const { p } = this.#o;
    const at = readStarter(p.starter);
    if (at === undefined) throw new Error(NO_STANDBY);
    const on: On = asked === null ? "cloudflare" : "machine";
    const name = asked ?? CLOUDFLARE;
    if (setUpOn(at, on) === undefined || (asked !== null && !same(this.#host ?? "", asked)))
      throw new Error(`no standby is set up on ${name}: \`towerline router add ${asWritten(name)}\` does`);
    if (isOn(at) === on) {
      here.say(`✓ The standby is the one on ${name} already`);
      return true;
    }
    const before = this.#called(isOn(at));
    // Both are asked for by its user, and would be over with this unsaid.
    if (at.paused) throw new Error(PAUSED);
    if (at.lent !== undefined)
      throw new Error(`your new pushes are handed over to the one on ${before}: \`towerline router take-back\` first`);
    await onceIdle(p.starter, here, `\`towerline router remove ${asWritten(before)} --force\``, () => swaps(p.starter));
    here.say(`✓ The standby is the one on ${name} now. The one on ${before} stays set up, and takes over nothing`);
    return this.#isReady(on, here);
  }

  async #removes(name: string, force: boolean, here: Waits): Promise<boolean> {
    const { p, host } = this.#o;
    const its = this.#host;
    // One that has no name here any more is let go by whatever its user calls it: there is no other.
    if (its === undefined || (its !== UNNAMED && !same(its, name)))
      throw new Error(`${name} hosts no standby of this machine's`);
    const at = readStarter(p.starter);
    const ends = () => host(name, false);
    // The one that isn't in use had nothing left as it was put aside.
    if (at !== undefined && isOn(at) === "machine" && !force) await onceIdle(p.starter, here, "`--force`", ends);
    else ends();
    const { standby } = await here.router(true);
    here.say(`✓ ${name} hosts it no more, and deletes what there is of it once it hears so`);
    here.say(
      standby === null
        ? "Nothing takes over while this machine is away now"
        : `This machine's standby is the one on ${CLOUDFLARE} now: \`towerline router\` says how it is`,
    );
    const left = readStarter(p.starter);
    if (left !== undefined) staysAsItWas(left, here.say);
    return true;
  }

  /** Waits until the one in use could start, and says so. It is there already: what stops this ends the wait alone. */
  async #isReady(on: On, here: Waits): Promise<boolean> {
    const name = this.#called(on);
    const at = readStarter(this.#o.p.starter);
    if (at !== undefined && staysAsItWas(at, here.say)) return true;
    let view: RouterView | undefined;
    try {
      view = await readyView(here, {
        isIts: ({ version }) => version === VERSION,
        first: on === "machine" ? "Trying its sign-ins…" : "Making it ready there (about a minute)…",
        token:
          on === "machine"
            ? `${name}'s sign-in to GitHub isn't enough for it (\`gh auth login\` there)`
            : "it needs another GitHub token, or this one with more rights",
        on: asWritten(name),
      });
    } catch (error) {
      if (!here.signal.aborted) throw error;
      here.say(
        `Stopped waiting: this machine's standby is the one on ${name} all the same. \`towerline router\` says how it is`,
      );
      return false;
    }
    for (const { project, why } of view?.missing.filter(({ repo }) => repo !== undefined) ?? [])
      here.say(`It doesn't hear those of ${printable(project)}: ${printable(why)}`);
    return view !== undefined && view.hears.length > 0;
  }
}

/** Why a standby would hear no push at all. */
export function nothingToRun(missing: RouterView["missing"]): string {
  if (missing.length === 0) return "no project of this machine watches a branch (`watch:` in its `towerline.yml`)";
  return missing.map(({ project, why }) => `${printable(project)}: ${printable(why)}`).join("; ");
}
