import type { Copy } from "./copy.ts";
import type { Tried } from "./githubtoken.ts";
import type { Look, Looked } from "./look.ts";
import type { Machine, StandsFor } from "./standby.ts";

/*
 * What decides when a standby stands in for its router (docs/plan/standby.md › One holder at a time). The starter hears
 * from the router, has a host start and stop the container, and keeps what must outlive it. It knows no host by name, and
 * nothing of jobs or git: what the router and the standby say goes through it as it is. Only types are imported, as it
 * runs where neither Bun nor a file system may be.
 */

/** How often a router says that it is there. */
export const BEAT_MS = 30_000;

/** How long a router is silent before it is away. */
export const SILENT_MS = 120_000;

/**
 * How long it is silent before it may have slept, for a standby that has its pushes: one beat may be lost. Two wakes of a laptop
 * asleep may be less than `SILENT_MS` apart.
 */
export const GAP_MS = 75_000;

/**
 * How long it is back, heard all the while, before it takes new pushes again: a laptop asleep wakes for a moment, every few
 * minutes. Until then its standby takes them, as if it weren't.
 */
export const BACK_MS = 60_000;

/**
 * How long it is back before it takes them whatever the standby does: one that can't be asked nor stopped keeps no router
 * waiting. Each asks the code host first whether the other has a push already.
 */
export const ANYWAY_MS = 10 * 60_000;

/**
 * For how long wakes that are less than `SILENT_MS` apart leave the pushes with the standby. After it the router has them again,
 * as one that is there every two minutes: long before `ANYWAY_MS`, when it takes them beside a standby that wasn't told.
 */
export const WAKES_MS = ANYWAY_MS / 2;

/**
 * How lately the router was heard for a standby that was lent its pushes to let a new head lie first (`Look.lies`): that one's own
 * hook may be starting it. One beat may be lost. A router that goes on alone lets them lie too, and later than this.
 */
export const THERE_MS = 2 * BEAT_MS;

/** How long a look, or filling a folder, may take: a look waits for something new up to `WAIT_MS` (`look.ts`). */
const LOOK_MS = 60_000;
const LOAD_MS = 120_000;
/** The same for what a machine asks, which waits for a job there as long as a look does. */
const MACHINE_MS = 45_000;

/** How many looks may fail in a row before the container is given up, and what each failure waits for. */
const MOST_FAILED = 3;
const AGAIN_MS = 1_000;
const MOST_AGAIN_MS = 5 * 60_000;

/**
 * How often it is seen to that a container can start in a moment (`Host.prepare`), and what each failure waits for: at most as
 * long as keys that aren't enough wait to be tried again.
 */
const PREPARE_MS = 24 * 3600_000;
const PREPARE_AGAIN_MS = 60_000;
const MOST_PREPARE_AGAIN_MS = 60 * 60_000;

/** Where a standby's container runs, and where what must outlive it is kept. */
export interface Host {
  /**
   * Which sending of the starter this is: another for each time that it is set up, or set up again. What was prepared by
   * the one before may have been for other clouds, or have failed for what is right now.
   */
  readonly sent: string;
  /** The time, as the host has it: what the others say of theirs is never used. */
  now(): number;
  /**
   * Since when it is awake with no break, on a host that sleeps or is off now and then, with its container: how long its router was
   * silent before that says nothing of that one. None is said by one that is always there.
   */
  awake?(): number;
  /**
   * Has `tick` called at a time (at once, when it is past), instead of at the one asked before. Never two at once: after
   * the one that goes on, then. One that is cut short, as the starter is put away, is called again.
   */
  wake(at: number): Promise<void>;
  /** Texts by name, that outlive everything here: each is written whole, or not at all. */
  read(name: string): Promise<string | undefined>;
  write(name: string, text: string): Promise<void>;
  /** Removes every text but these. */
  removeBut(names: readonly string[]): Promise<void>;
  /** Stops the container, when there is one, or one being started: it is gone for sure once this ends. */
  stop(): Promise<void>;
  /**
   * Sees to it that an empty container with this version of Towerline can start in a moment: there may be nothing to do.
   * Asked while there is no container, and may use one. Throws when none could start, saying why.
   */
  prepare(version: string): Promise<void>;
  /**
   * Which of these repositories, by their addresses, a standby's keys there aren't enough for, and until when they are good.
   * Throws when that can't be known now.
   */
  tries(repositories: readonly string[]): Promise<Tried>;
  /** Starts an empty container with this version of Towerline, also when it wasn't prepared: that takes longer. */
  start(version: string): Promise<void>;
  /** Runs `towerline` with these arguments in it, `input` on its stdin: what it wrote. Throws when it fails, saying why. */
  run(args: readonly string[], input: string, ms: number): Promise<string>;
  /** Starts its agent, which goes on by itself. */
  serve(): Promise<void>;
}

/** What a router says every `BEAT_MS`. */
export interface Beat {
  schema: 1;
  /** Its version of Towerline, which its standby gets. */
  version: string;
  standsFor: StandsFor;
  /** Whether a standby is to stand in for it at all. */
  stand: boolean;
  /**
   * Whether it lends its pushes to a standby though it is there itself (docs/plan/hand-over.md), said with the turn that it heard
   * last (`Answer.turn`): with another it changes nothing. A router from before this says none of it, and lends nothing.
   */
  lend?: { on: boolean; turn: number };
  /** The round it holds the pushes since, or did until it lent them, once it has the heads said with it (`Answer.heads`). */
  holds?: number;
  /** What it was given back and has now (`Answer.parcel`). */
  took?: string;
}

/** For how long standbys stood in for their router, in a month and in the one before it, by the calendar of UTC. */
export interface Stood {
  /** The month that it is: "2026-12". */
  month: string;
  /** In ms, with the one that is there now. */
  ms: number;
  before: number;
  /** Since when it is counted. */
  since: number;
}

/** What the starter answers. */
export interface Answer {
  schema: 1;
  /** Whether the router takes new pushes: for `SILENT_MS` from when it asked, as it is away for the starter after that. */
  yours: boolean;
  /** A standby may take the same: it can't be asked nor stopped (`ANYWAY_MS`). */
  shared?: true;
  /** How many times a standby has begun to take pushes. */
  round: number;
  /**
   * What the router's next word of its lending is to be said with: each that counts uses it up, so one that comes late doesn't.
   * A starter from before this says none: it knows of no lending.
   */
  turn?: number;
  /** The pushes are lent, as the router asked: they are its standby's until it says otherwise. */
  lent?: true;
  /** The heads the standby dealt with, by repository, until the router says that it has them. */
  heads?: Copy["heads"];
  /** What a standby gave back: to be asked for (`Starter.parcel`), then its logs, by its jobs' ids. */
  parcel?: { id: string; logs: string[] };
  /** The standby there is: since when, why it doesn't work, when it doesn't, and what it said last of its jobs. */
  standby?: { since: number; why?: string; jobs?: Looked["jobs"] };
  /** For how long there was one. A starter from before 0.34.0 doesn't count it. */
  stood?: Stood;
  /**
   * The version that a standby was prepared for last, by which sending, why none could start then, when none could, and what its
   * keys are good for, once that was known.
   */
  prepared?: { version: string; sent: string; why?: string; keys?: Tried };
}

/** What a standby did, as it was kept last. */
interface Work {
  id: string;
  /** The text that has its copy, once there is one. */
  copy?: string;
  /** The jobs whose logs are kept. */
  logs: string[];
}

interface Standing extends Work {
  since: number;
  /** Whether its container is filled and its agent runs, as far as is known. */
  up: boolean;
  /** The copy that is kept, as it is told. */
  has?: { boot: string; at: number };
  /** Whether it may take a push: until it says that it doesn't. */
  takes: boolean;
  /** How many times in a row it failed, and why the last. */
  failed: number;
  why?: string;
  /** How many of those were looks at the container that it has. */
  missed: number;
  jobs?: Looked["jobs"];
}

/** What the starter keeps of its own: all else is in texts that this names. */
interface Kept {
  /** When the router was heard last, and since when it is, with no silence of `SILENT_MS`. */
  heard: number;
  since: number;
  /** Since when it is with no silence of `GAP_MS`: one that a starter before 0.32.1 kept has none. */
  awake?: number;
  /** Since when its pushes are lent, while they are; and the turn of its next word of it (`Beat.lend`). */
  lent?: number;
  turn?: number;
  version: string;
  stand: boolean;
  round: number;
  /** The last round whose heads the router has: from then on its own are newer. */
  had?: number;
  /** The text that has a standby's heads, until the router has them: always those of the copy kept with it. */
  heads?: string;
  standing?: Standing;
  /** For how long there was one, without the one that is there: from the first time that a router was heard by a starter that counts it. */
  stood?: Stood;
  /** What standbys gave back, the oldest first, until the router has it. `given`: it may have it already. */
  parcels: (Work & { given: boolean })[];
  /** Whether something may be there that is needed no more: a container, or texts that nothing here names. */
  leftover: boolean;
  /** How many names were given. */
  names: number;
  /** The addresses of the router's repositories. */
  repositories: string[];
  prepared?: Prepared;
}

/**
 * For which version a container was prepared last, by which sending, when, how often in a row that failed, and why the last
 * time; and what its keys were good for as they were tried last: with these repositories, when `tried`.
 */
type Prepared = NonNullable<Answer["prepared"]> & {
  repositories: string[];
  at: number;
  failed: number;
  tried: boolean;
};

/** A copy as it is kept: its heads are apart, as the router needs them first. */
export type KeptCopy = Omit<Copy, "heads">;

const STATE = "state";
const ROUTER = "router";
/** What the container that is there was loaded with (`goesBy`). */
const LOADED = "loaded";
const logName = (work: string, job: string) => `log-${work}-${job}`;

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** What a router says, checked as far as it is used here, or what is wrong with it. A standby checks the rest (`load`). */
export function parseBeat(value: unknown): Beat | string {
  if (!isObject(value) || value.schema !== 1) return "it isn't what a router says";
  const { version, standsFor, stand, lend, holds, took } = value;
  if (typeof version !== "string" || !/^[0-9A-Za-z.+-]{1,64}$/.test(version)) return "`version` is Towerline's";
  if (!isObject(standsFor) || !Array.isArray(standsFor.repositories) || !standsFor.repositories.every(isObject))
    return "`standsFor` says the router's machine and repositories";
  if (typeof stand !== "boolean") return "`stand` is true or false";
  if (lend !== undefined && !(isObject(lend) && typeof lend.on === "boolean" && Number.isSafeInteger(lend.turn)))
    return "`lend` says whether the pushes are lent, and by which turn";
  if (holds !== undefined && !Number.isSafeInteger(holds)) return "`holds` is a round's number";
  if (took !== undefined && typeof took !== "string") return "`took` is what was given";
  return {
    ...{ schema: 1, version, standsFor: standsFor as unknown as StandsFor, stand },
    ...(lend === undefined ? {} : { lend: lend as unknown as NonNullable<Beat["lend"]> }),
    ...(holds === undefined ? {} : { holds: holds as number }),
    ...(took === undefined ? {} : { took }),
  };
}

/** What a standby said to a look; throws when it isn't that. */
function lookedOf(text: string): Looked {
  const value = JSON.parse(text) as unknown;
  if (!isObject(value) || value.schema !== 1 || typeof value.boot !== "string" || !Number.isSafeInteger(value.at))
    throw new Error("the standby didn't answer a look");
  if (!isObject(value.logs) || Object.keys(value.logs).some((id) => !/^[a-z0-9]{1,64}$/.test(id)))
    throw new Error("the standby's logs aren't of its jobs");
  return value as unknown as Looked;
}

/**
 * How many programs one of the router's machines may have in the container at once, and how many more of its asks wait for their
 * turn: it holds one ask, and says how each of its jobs goes. One key alone could fill the container otherwise.
 */
export const MOST_ASKS = 4;
export const MOST_ASKS_WAIT = 16;

export class Starter {
  readonly #host: Host;
  /** The machines that ask now: how many programs each has there, and which of its asks wait. */
  readonly #asks = new Map<string, { running: number; waiting: (() => void)[] }>();
  /** What is done with the state, one at a time: a router is heard while a look goes on. */
  #doing: Promise<unknown> = Promise.resolve();

  constructor(host: Host) {
    this.#host = host;
  }

  /** The router says that it is there. */
  hear(beat: Beat): Promise<Answer> {
    return this.#one(async () => {
      const now = this.#host.now();
      const before = await this.#kept();
      const kept: Kept = before ?? {
        ...{ heard: now, since: now, round: 0, parcels: [], leftover: false, names: 0 },
        ...{ version: beat.version, stand: beat.stand, repositories: [] },
      };
      if (now - kept.heard >= SILENT_MS) kept.since = now;
      kept.awake = now - kept.heard >= GAP_MS ? now : (kept.awake ?? kept.since);
      lending(kept, beat, now);
      const repositories = beat.standsFor.repositories.map(({ repo }) => String(repo));
      const said = JSON.stringify(beat.standsFor);
      if ((await this.#host.read(ROUTER)) !== said) await this.#host.write(ROUTER, said);
      Object.assign(kept, { heard: now, version: beat.version, stand: beat.stand, repositories });
      const { standing } = kept;
      kept.stood ??= stoodBy({}, standing?.since ?? now);
      const back = now - kept.since;
      const isLent = kept.lent !== undefined;
      const yours =
        !isLent &&
        (standing === undefined || (!standing.takes && (back >= BACK_MS || !kept.stand)) || back >= ANYWAY_MS);
      // Not one from before it was silent, that comes late: the round is another by then. That of a host that slept meanwhile is
      // the same, and no standby took a push in it since.
      if ((yours || isLent || standing?.takes !== true) && beat.holds === kept.round) {
        kept.had = kept.round;
        kept.leftover ||= kept.heads !== undefined;
        delete kept.heads;
      }
      const left = kept.parcels.filter(({ id }) => id !== beat.took);
      kept.leftover ||= left.length < kept.parcels.length;
      kept.parcels = left;
      await this.#keep(kept);
      // Heard in time, there is nothing to do; and what waits to be tried again keeps no router waiting.
      if (standing === undefined && !kept.leftover)
        await this.#host.wake(isPrepared(kept, this.#host.sent, now) && !isLent ? now + SILENT_MS : now);
      else if (standing === undefined || standing.failed > 0) await this.#host.wake(now);
      const [parcel] = kept.parcels;
      const { prepared } = kept;
      return {
        ...{ schema: 1 as const, yours, round: kept.round, turn: kept.turn ?? 0 },
        ...(isLent ? { lent: true as const } : {}),
        ...(yours && standing?.takes === true ? { shared: true as const } : {}),
        ...(yours && kept.heads !== undefined ? { heads: await this.#heads(kept) } : {}),
        ...(yours && parcel !== undefined ? { parcel: { id: parcel.id, logs: parcel.logs } } : {}),
        ...(standing === undefined
          ? {}
          : {
              standby: {
                since: standing.since,
                ...(standing.why === undefined ? {} : { why: standing.why }),
                ...(standing.jobs === undefined ? {} : { jobs: standing.jobs }),
              },
            }),
        stood: stoodBy(kept, now),
        ...(prepared?.sent !== this.#host.sent
          ? {}
          : {
              prepared: {
                ...{ version: prepared.version, sent: prepared.sent },
                ...(prepared.why === undefined ? {} : { why: prepared.why }),
                ...(prepared.keys === undefined ? {} : { keys: prepared.keys }),
              },
            }),
      };
    });
  }

  /** What was given back, for the router: from then on it is that one's, which may have it though it never says so. */
  parcel(id: string): Promise<string | undefined> {
    return this.#one(async () => {
      const kept = await this.#kept();
      const parcel = kept?.parcels.find((one) => one.id === id);
      if (kept === undefined || parcel?.copy === undefined) return undefined;
      if (!parcel.given) {
        parcel.given = true;
        await this.#keep(kept);
      }
      return this.#host.read(parcel.copy);
    });
  }

  /** The log of one of its jobs, as the standby gave it. */
  log(parcel: string, job: string): Promise<string | undefined> {
    return this.#host.read(logName(parcel, job));
  }

  /**
   * What the standby says to one of its router's machines, which asked it this: both go through as they are. Nothing when no
   * standby works now, or that machine is none of those that its router said may ask. Waits for no step that goes on, and none
   * waits for it: it takes as long as a job is waited for.
   */
  async machine(machine: string, asked: string): Promise<string | undefined> {
    const host = this.#host;
    if ((await this.#kept())?.standing?.up !== true) return undefined;
    const { router, machines } = JSON.parse((await host.read(ROUTER)) as string) as StandsFor;
    if (!Array.isArray(machines) || ![router, ...machines].some((its) => its?.asks === machine)) return undefined;
    const its = this.#asks.get(machine) ?? { running: 0, waiting: [] };
    this.#asks.set(machine, its);
    if (its.running < MOST_ASKS) its.running++;
    else if (its.waiting.length < MOST_ASKS_WAIT) await new Promise<void>((goes) => its.waiting.push(goes));
    else throw new Error("this machine asks too much at once");
    try {
      return await host.run(["standby", "machine"], JSON.stringify({ machine, asked }), MACHINE_MS);
    } finally {
      const next = its.waiting.shift();
      if (next !== undefined) next();
      else if (--its.running === 0) this.#asks.delete(machine);
    }
  }

  /** What there is to do now, one step of it, and when the next is. The host calls it (`Host.wake`). */
  async tick(): Promise<void> {
    const due = await this.#one(() => this.#due());
    if (due === undefined) return;
    const { kept, away } = due;
    const { standing } = kept;
    try {
      if (standing === undefined)
        await (kept.leftover ? this.#takeAway() : away ? this.#tryAgain(kept) : this.#prepare(kept));
      else if (!standing.up) await this.#start(kept, standing);
      else await this.#look(kept, standing);
      await this.#host.wake(this.#host.now());
    } catch (error) {
      await this.#failed(error as Error);
    }
  }

  /** Whether there is something to do, and the state it is done from: what is about to be is kept first. */
  async #due(): Promise<{ kept: Kept; away: boolean } | undefined> {
    const now = this.#host.now();
    const kept = await this.#kept();
    if (kept === undefined) return undefined;
    const away = isAway(kept, now, awakeOf(this.#host));
    const { standing } = kept;
    if (standing === undefined) {
      if (kept.leftover || (!away && !isPrepared(kept, this.#host.sent, now))) return { kept, away };
      if (!away) await this.#host.wake(Math.max(kept.heard, awakeOf(this.#host)) + SILENT_MS);
      if (!away || !kept.stand || kept.repositories.length === 0) return undefined;
      // What its keys lacked may be there by now, or more may be missing: they are tried once more before one starts. One that
      // hears nothing is no use, so it is seen to each hour then, with no router too.
      const its = heard(kept, this.#host.sent);
      if (its.length < kept.repositories.length) {
        const { at } = kept.prepared as Prepared;
        const next = at + MOST_PREPARE_AGAIN_MS;
        if (at < (kept.lent ?? kept.heard + SILENT_MS) || now >= next) return { kept, away };
        if (its.length === 0) return void (await this.#host.wake(next));
      }
      // What the last one gave back, and the router never asked for, is gone on with.
      const last = kept.parcels.at(-1);
      const again = last?.given === false ? last : undefined;
      if (again !== undefined) kept.parcels.pop();
      const { id, copy, logs } = again ?? { id: `w${kept.names++}`, copy: undefined, logs: [] };
      kept.standing = {
        ...{ id, logs, ...(copy === undefined ? {} : { copy }) },
        ...{ since: now, up: false, takes: true, failed: 0, missed: 0 },
      };
      kept.round++;
    } else if (away && kept.stand && (!standing.takes || kept.had === kept.round)) {
      // It is told so in a moment, and may take one from then on. Or it may have all along, with the router holding them
      // too (`ANYWAY_MS`): what it takes from now on is newer than what that one has.
      standing.takes = true;
      kept.round++;
    } else return { kept, away };
    await this.#keep(kept);
    return { kept, away };
  }

  /** A container that isn't needed any more, and what was kept of what is over. */
  async #takeAway(): Promise<void> {
    await this.#host.stop();
    await this.#one(async () => {
      const kept = (await this.#kept()) as Kept;
      await this.#host.removeBut(named(kept));
      kept.leftover = false;
      await this.#keep(kept);
    });
  }

  /**
   * What one starts from is made while the router is there, and its keys are tried: a standby that is needed can't wait for
   * either, and nobody would know before.
   */
  async #prepare({ version, repositories }: Kept): Promise<void> {
    let why: string | undefined;
    try {
      await this.#host.prepare(version);
    } catch (error) {
      why = (error as Error).message;
    }
    // Nothing when that can't be known now.
    const tried = await this.#host.tries(repositories).catch(() => undefined);
    await this.#change((kept) => {
      const { sent } = this.#host;
      const last = kept.prepared?.sent === sent ? kept.prepared : undefined;
      const before = last?.version === version ? last.failed : 0;
      const keys = tried ?? last?.keys;
      kept.prepared = {
        ...{ version, repositories, sent, at: this.#host.now(), failed: why === undefined ? 0 : before + 1 },
        tried: tried !== undefined,
        ...(why === undefined ? {} : { why }),
        ...(keys === undefined ? {} : { keys }),
      };
    });
  }

  /** Tries the keys again that weren't enough for each repository, and nothing else: a standby may be waited for. */
  async #tryAgain({ repositories }: Kept): Promise<void> {
    const tried = await this.#host.tries(repositories).catch(() => undefined);
    await this.#change((kept) => {
      const its = { at: this.#host.now(), tried: tried !== undefined };
      Object.assign(kept.prepared as Prepared, its, tried === undefined ? {} : { keys: tried });
    });
  }

  /** Has a new container go on from what is kept. With its router there, that one goes on from it instead. */
  async #start(kept: Kept, { copy }: Standing): Promise<void> {
    const host = this.#host;
    // Never two: what the one before did last may not be known here.
    await host.stop();
    const isBack = await this.#change((now, standing) => {
      if (isAway(now, host.now(), awakeOf(host)) && now.stand) return false;
      this.#giveBack(now, standing);
      now.leftover = false;
      return true;
    });
    if (isBack) return;
    const standsFor = await this.#standsFor(kept);
    const theirs = await this.#heads(kept);
    const repositories = standsFor.repositories.map((one) => ({
      ...one,
      heads: { ...one.heads, ...theirs[one.repo] },
    }));
    await host.write(LOADED, JSON.stringify(goesBy(standsFor)));
    const from = copy === undefined ? undefined : (JSON.parse((await host.read(copy)) as string) as KeptCopy);
    await host.start(kept.version);
    const load = {
      standsFor: { ...standsFor, repositories },
      ...(from === undefined ? {} : { copy: { ...from, heads: {} } }),
    };
    await host.run(["standby", "load"], JSON.stringify(load), LOAD_MS);
    await host.serve();
    await this.#change((_, standing) => {
      standing.up = true;
      standing.missed = 0;
      delete standing.has;
    });
  }

  /** What its router said last, with those repositories alone that a standby hears. */
  async #standsFor(kept: Kept): Promise<StandsFor> {
    const said = JSON.parse((await this.#host.read(ROUTER)) as string) as StandsFor;
    const its = heard(kept, this.#host.sent);
    return { ...said, repositories: said.repositories.filter(({ repo }) => its.includes(repo)) };
  }

  /** Whether the container that is there was loaded with something else than one would be now. */
  async #isOld(kept: Kept): Promise<boolean> {
    const loaded = await this.#host.read(LOADED);
    // One of a starter that kept none.
    if (loaded === undefined) return false;
    const [its, now] = [JSON.parse(loaded) as GoesBy, goesBy(await this.#standsFor(kept))];
    // One that isn't said any more is no reason: its folder may not open for a moment, and a commit's own settings say whether
    // it is watched.
    return its.rest !== now.rest || Object.entries(now.watched).some(([repo, text]) => its.watched[repo] !== text);
  }

  /** Asks the standby for what is new, and keeps it. */
  async #look(kept: Kept, { has, takes }: Standing): Promise<void> {
    const host = this.#host;
    const away = isAway(kept, host.now(), awakeOf(host));
    // The host has just woken with it, and its router may have been there all the while: it is as it was, but takes no push.
    const isWaking = !away && awakeOf(host) > kept.heard;
    // Until its router is back, and not only awake for a moment. That one is told that the pushes are its own once this one said
    // that it takes no more.
    const isBack = kept.heard - (kept.awake ?? kept.since) >= BACK_MS || kept.heard - kept.since >= WAKES_MS;
    const goesOn = kept.stand && (away || isWaking || (takes && !isBack));
    // Its router is there, and what is set there is another: the next container goes by that, from where this one is.
    const isOld = goesOn && kept.lent !== undefined && (await this.#isOld(kept));
    const ask: Look = {
      ...(has === undefined ? {} : { has }),
      ...(goesOn && !isOld && !isWaking ? { take: kept.round } : {}),
      ...(kept.lent !== undefined && host.now() - kept.heard < THERE_MS ? { lies: true as const } : {}),
      hand: !goesOn || isOld,
      ...(isOld ? { goesOn: true as const } : {}),
    };
    const looked = lookedOf(await host.run(["standby", "look"], JSON.stringify(ask), LOOK_MS));
    const { copy, logs, handed } = looked;
    // The texts first, then what names them: whatever stops this, what is named is there. What isn't goes with the next.
    const number = await this.#change((state) => state.names++);
    const names = { copy: `copy-${number}`, heads: `heads-${number}` };
    if (copy !== undefined) {
      const { heads, ...rest } = copy;
      await host.write(names.copy, JSON.stringify(rest satisfies KeptCopy));
      await host.write(names.heads, JSON.stringify(heads));
    }
    const { id } = kept.standing as Standing;
    for (const [job, log] of Object.entries(logs)) await host.write(logName(id, job), log);
    const now = await this.#change((state, standing) => {
      if (copy !== undefined) {
        standing.copy = names.copy;
        // Newer than the router's only when it took pushes since that one held them last.
        if (looked.took === state.round && state.had !== state.round) state.heads = names.heads;
      }
      standing.logs = [...new Set([...standing.logs, ...Object.keys(logs)])];
      standing.has = { boot: looked.boot, at: looked.at };
      standing.takes = looked.takes;
      Object.assign(standing, { failed: 0, missed: 0, jobs: looked.jobs });
      delete standing.why;
      if (handed === true) this.#giveBack(state, standing);
      return state;
    });
    // Only a step does it, as only a step writes what isn't named yet.
    if (copy !== undefined) await host.removeBut(named(now));
  }

  /** What a standby did is the router's from now on, once it asks for it. */
  #giveBack(kept: Kept, { id, copy, logs }: Standing): void {
    kept.stood = stoodBy(kept, this.#host.now());
    // One that never gave a copy did nothing.
    if (copy !== undefined) kept.parcels.push({ id, copy, logs, given: false });
    delete kept.standing;
    kept.leftover = true;
  }

  async #failed(error: Error): Promise<void> {
    const host = this.#host;
    const wait = await this.#change((kept) => {
      const { standing } = kept;
      if (standing === undefined) return BEAT_MS;
      standing.failed++;
      standing.why = error.message;
      if (standing.up && ++standing.missed >= MOST_FAILED) standing.up = false;
      return Math.min(AGAIN_MS * 2 ** (standing.failed - 1), MOST_AGAIN_MS);
    });
    await host.wake(host.now() + wait);
  }

  async #heads({ heads }: Kept): Promise<Copy["heads"]> {
    return heads === undefined ? {} : (JSON.parse((await this.#host.read(heads)) ?? "{}") as Copy["heads"]);
  }

  async #kept(): Promise<Kept | undefined> {
    const text = await this.#host.read(STATE);
    return text === undefined ? undefined : (JSON.parse(text) as Kept);
  }

  #keep(kept: Kept): Promise<void> {
    return this.#host.write(STATE, JSON.stringify(kept));
  }

  /** Changes the state as it is now, not as it was when the step began. */
  #change<T>(change: (kept: Kept, standing: Standing) => T): Promise<T> {
    return this.#one(async () => {
      const kept = (await this.#kept()) as Kept;
      const said = change(kept, kept.standing as Standing);
      await this.#keep(kept);
      return said;
    });
  }

  #one<T>(work: () => Promise<T>): Promise<T> {
    const mine = this.#doing.catch(() => {}).then(work);
    this.#doing = mine;
    return mine;
  }
}

/** For how long there was a standby until now: what was kept of this month and the last, and the time of the one that is there. */
function stoodBy({ stood, standing }: Pick<Kept, "stood" | "standing">, now: number): Stood {
  const [month, before] = [monthAt(now), monthAt(now, -1)];
  const kept = (its: Month) => (stood?.month === its.name ? stood.ms : 0);
  const there = ({ from, to }: Month) =>
    standing === undefined ? 0 : Math.max(0, Math.min(now, to) - Math.max(standing.since, from));
  return {
    month: month.name,
    ms: kept(month) + there(month),
    before: (stood?.month === month.name ? stood.before : kept(before)) + there(before),
    since: stood?.since ?? standing?.since ?? now,
  };
}

/** A month of UTC's calendar: its name, when it begins, and when the next does. */
interface Month {
  name: string;
  from: number;
  to: number;
}

/** The month of that time, or one that is as many months from it. */
export function monthAt(at: number, more = 0): Month {
  const date = new Date(at);
  const begins = (n: number) => Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + n);
  return { name: new Date(begins(more)).toISOString().slice(0, 7), from: begins(more), to: begins(more + 1) };
}

/** What a standby goes by, of what its router says: what is watched of each repository, by its address, and all the rest. */
interface GoesBy {
  rest: string;
  watched: Record<string, string>;
}

/** The heads aren't in it, nor whether a machine makes containers, which changes as a program there starts and stops. */
function goesBy({ repositories, router, machines, ...others }: StandsFor): GoesBy {
  const lasts = (machine: Partial<Machine>) => ({ ...machine, containers: undefined });
  return {
    rest: JSON.stringify([lasts(router), machines?.map(lasts), others]),
    watched: Object.fromEntries(
      repositories.map(({ project, repo, watch }) => [repo, JSON.stringify([project, watch])]),
    ),
  };
}

const awakeOf = (host: Host): number => host.awake?.() ?? 0;

/**
 * Whether a standby is to have the router's pushes: that one is silent, or lends them. A host that woke since it was heard doesn't know:
 * it may have been there all the while, and have taken them back.
 */
const isAway = ({ heard, lent }: Kept, now: number, awake: number): boolean =>
  awake > heard ? now - awake >= SILENT_MS : lent !== undefined || now - heard >= SILENT_MS;

/**
 * Has the pushes be lent, or over with it, as the router says; one that has no standby lends nothing. Once they are over, that
 * one was there all the while: it has them again as soon as its standby takes no more, and not beside it.
 */
function lending(kept: Kept, { stand, lend }: Beat, now: number): void {
  const turn = kept.turn ?? 0;
  const counts = lend === undefined || lend.turn === turn;
  if (lend !== undefined && counts) kept.turn = turn + 1;
  const asked = counts ? lend?.on === true : kept.lent !== undefined;
  if (stand && asked) kept.lent ??= now;
  else if (kept.lent !== undefined) {
    delete kept.lent;
    kept.since = Math.max(kept.since, now - BACK_MS);
    kept.awake = Math.max(kept.awake ?? kept.since, now - BACK_MS);
  }
}

/**
 * The router's repositories but those that the keys aren't enough for, as they were tried last: a standby may watch one of them
 * all the same, and run its pushes, whose statuses it can't post.
 */
function heard({ repositories, prepared }: Kept, sent: string): string[] {
  const lacks = prepared?.sent === sent ? (prepared.keys?.lacks ?? {}) : {};
  return repositories.filter((repo) => !Object.hasOwn(lacks, repo));
}

/**
 * Whether there is nothing to prepare now: no standby is wanted, or the last look at it was for this version and these
 * repositories, by this sending of the starter, not long ago.
 */
function isPrepared({ stand, version, repositories, prepared }: Kept, sent: string, now: number): boolean {
  if (!stand) return true;
  if (prepared?.version !== version || prepared.sent !== sent) return false;
  if (JSON.stringify(prepared.repositories) !== JSON.stringify(repositories)) return false;
  const { at, failed, keys, tried } = prepared;
  // What a key may do is changed elsewhere, and nothing says so here.
  const isWell = tried && Object.keys(keys?.lacks ?? {}).length === 0;
  const often = isWell ? PREPARE_MS : MOST_PREPARE_AGAIN_MS;
  return now - at < (failed === 0 ? often : Math.min(PREPARE_AGAIN_MS * 2 ** (failed - 1), MOST_PREPARE_AGAIN_MS));
}

/** The texts that are needed. */
const named = ({ heads, standing, parcels }: Kept): string[] => [
  ...[STATE, ROUTER],
  ...(standing === undefined ? [] : [LOADED]),
  ...(heads === undefined ? [] : [heads]),
  ...[...parcels, ...(standing === undefined ? [] : [standing])].flatMap(({ id, copy, logs }) => [
    ...(copy === undefined ? [] : [copy]),
    ...logs.map((job) => logName(id, job)),
  ]),
];
