import { readFileSync } from "node:fs";
import { Breaks, type Lending } from "./breaks.ts";
import { writeSecret } from "./certificate.ts";
import type { SentKey } from "./cloudflare/made.ts";
import { hostOf } from "./codehost.ts";
import type { Copy } from "./copy.ts";
import { Holding } from "./holding.ts";
import type { Looked } from "./look.ts";
import type { MachineView } from "./machines.ts";
import type { ToldRepository } from "./ownjob.ts";
import { printable } from "./printable.ts";
import { headsOf, isObject, parseHeard, parseMachine, type StandsFor } from "./standby.ts";
import { type Answer, BEAT_MS, type Beat } from "./starter.ts";
import { GONE } from "./starterapi.ts";
import { askStarter, pinnedOf, type StarterPlace } from "./starterlink.ts";
import { type GivenBack, Refused } from "./takeback.ts";
import { ownId, pinning, type There } from "./toldstandby.ts";
import { headsKept, type Listed, Lying, WATCH_MS, type Watched } from "./watch.ts";

/*
 * A router's side of having a standby (docs/plan/standby.md › What the two say): it says that it is there, with all that a
 * standby would need, and does what the answer says. Whether it takes new pushes is `Holding`'s to know. With no
 * `starter.json` there is no standby, and nothing here has a say.
 */

/** Where the starter of this router's standby is, and the key that it knows this router by (`starter.json`). */
export interface StarterAt extends StarterPlace {
  key: string;
  /** Whether a standby is to stand in for it no more, until it is told to again. */
  paused: boolean;
  /** Since when this router lends it its pushes though it is there (ms since 1970), until it takes them back. */
  lent?: number;
  /** Whether this router goes on running jobs meanwhile, which its standby gives it (docs/plan/cloud-router.md). */
  works?: true;
  /** Which keys of Celesto's the standby was given (`hashOfKey`): what it says it asked for with another isn't its own. */
  celesto?: readonly string[];
}

/** How long an answer may take, and a log or a copy that is given back. */
const ANSWER_MS = 10_000;
const PARCEL_MS = 60_000;

/** The most that a starter's answer is read of, in bytes, and all that is read of what a standby gave back. */
const ANSWER_MOST = 16 * 1024 ** 2;
const PARCEL_MOST = 256 * 1024 ** 2;

/**
 * How long a new head lies here while a standby may take it too: that one looks as often as this router does, may let it lie until
 * its next look (`LENT_LIE_MS`: no answer arrives here, but it was lent the pushes, or was until a moment ago), and its status
 * takes a moment to be there.
 */
export const LET_LIE_MS = 2 * WATCH_MS + 15_000;

/** How long a beat waits for the push that is being started as the pushes are lent, so that one beat says it all; the next does. */
const SETTLES_MS = 2000;

/** How long until the next beat when the starter had it otherwise, and how often in a row it is told so soon. */
const MISHEARD_MS = 1000;
const MOST_MISHEARD = 3;

/** How long nothing more is asked for of what was given back, at most, after some that couldn't be used. */
const REFUSED_MOST_MS = 3600_000;

/** How long whether this machine makes containers is known for. */
const CONTAINERS_MS = 10 * 60_000;

/** The starter that `file` says, or none when there is no such file. Throws when it can't be read, or says none. */
export function readStarter(file: string): StarterAt | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return undefined;
    throw error;
  }
  const said = parseStarter(text);
  if (typeof said === "string") throw new Error(`\`${file}\`: ${said}`);
  return said;
}

/** Keeps in `file` whether its standby is to take over: said to the starter with the next beat. A paused one is lent nothing. */
export function pauses(file: string, paused: boolean): void {
  const { lent, works, ...at } = starterIn(file);
  writeSecret(file, `${JSON.stringify({ ...at, paused, ...(paused ? {} : { lent, works }) })}\n`);
}

/**
 * Keeps in `file` that the pushes are lent to its standby since then, or are this router's again: said with the next beat. `works`:
 * whether that one gives this router jobs meanwhile.
 */
export function lends(file: string, since: number | undefined, works = false): void {
  const { works: _, ...at } = starterIn(file);
  if (since !== undefined && at.paused) throw new Error(PAUSED);
  writeSecret(file, `${JSON.stringify({ ...at, lent: since, ...(works ? { works } : {}) })}\n`);
}

function starterIn(file: string): StarterAt {
  const at = readStarter(file);
  if (at === undefined) throw new Error(NO_STANDBY);
  return at;
}

/** Whether two are the same starter: one on a machine is at another of its addresses too, by its certificate. */
const isSame = (one: StarterAt | undefined, other: StarterAt | undefined): boolean =>
  one?.key === other?.key && one?.cert === other?.cert && (one?.cert !== undefined || one?.address === other?.address);

const NO_STANDBY = "no standby is set up from this machine";
const PAUSED = "the standby is paused: `towerline router resume` first";

function parseStarter(text: string): StarterAt | string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return "it isn't JSON";
  }
  const {
    address,
    cert,
    addresses,
    key,
    paused = false,
    lent,
    works,
    celesto,
  } = Object(value) as Record<string, unknown>;
  const url = typeof address === "string" && URL.canParse(address) ? new URL(address) : undefined;
  // Its key goes with each request: over nothing that others can read.
  const here = url?.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url === undefined || (url.protocol !== "https:" && !here) || url.pathname !== "/")
    return "`address` is the starter's, over https";
  if (typeof key !== "string" || !/^[\w-]{32,200}$/.test(key)) return "`key` is what the starter knows this router by";
  if (typeof paused !== "boolean") return "`paused` is true or false";
  if (lent !== undefined && !Number.isSafeInteger(lent)) return "`lent` says since when the pushes are its standby's";
  if (works !== undefined && works !== true) return "`works` is true, or not there";
  if (celesto !== undefined && !(Array.isArray(celesto) && celesto.every((hash) => typeof hash === "string")))
    return "`celesto` says which keys its standby was given";
  const pinned = pinnedOf({ address: url.origin, cert, addresses });
  if (typeof pinned === "string") return pinned;
  return {
    ...{ address: url.origin, ...pinned, key, paused },
    ...(lent === undefined ? {} : { lent: lent as number, ...(works === true ? { works } : {}) }),
    ...(celesto === undefined ? {} : { celesto }),
  };
}

export interface AboutRouter {
  /** This machine first, then the others (`Network.view`). */
  machines: readonly MachineView[];
  /** Whether this one makes containers. */
  containers: boolean;
  /** Its cloud targets, and how it limits them. */
  targets: readonly string[];
  limits?: Pick<StandsFor, "most" | "size">;
  watched: Listed;
  /** The heads it dealt with, as the watcher keeps them. */
  seen: Readonly<Record<string, string>>;
  /** What the starter knows one of the others by, when it asks a standby for jobs too (`Machines.standbyId`). */
  asks?: (name: string) => string | undefined;
  /** The same for this machine itself: it asks what goes on there, and for jobs when its user has it do so (`works`). */
  own?: string | undefined;
  /** Hears what no standby can stand in for, and why. */
  left?: (what: string) => void;
}

/** What a standby would need to know of this router. What it couldn't read is left out, so that the rest goes on. */
export function standsForOf(about: AboutRouter): StandsFor {
  const { machines, containers, targets, limits, watched, seen, own, asks = () => undefined, left = () => {} } = about;
  const [router, ...others] = machines.map((its) => ({
    its,
    machine: parseMachine({
      ...its,
      containers: its.here ? containers : its.containers === true,
      labels: its.labels ?? [],
    }),
  }));
  if (router === undefined || typeof router.machine === "string") throw new Error(router?.machine as string);
  const repositories: StandsFor["repositories"] = [];
  for (const project of watched.never) left(`\`${project}\`: its settings can't be read now`);
  for (const { project, root, repo, watch } of [...watched.now, ...watched.before]) {
    if (repositories.some((its) => its.repo === repo) || whyDeaf({ repo, watch }) !== undefined) continue;
    const heard = parseHeard({ project, repo, watch, heads: headsKept(seen, { root, repo }) });
    if (typeof heard === "string") left(heard);
    else repositories.push(heard);
  }
  return {
    router: { ...router.machine, ...(own === undefined ? {} : { asks: own }) },
    // One that never said what it is runs nothing.
    machines: others.flatMap(({ machine, its }) => {
      if (typeof machine === "string") return [];
      const id = its.standby === true ? asks(its.name) : undefined;
      const { projects, paused, most } = its;
      return [
        {
          ...{ ...machine, projects: projects ?? null },
          ...(id === undefined ? {} : { asks: id }),
          ...(paused ? { paused: true as const } : {}),
          ...(most === null ? {} : { most }),
        },
      ];
    }),
    targets: [...targets],
    ...limits,
    repositories,
  };
}

/** Said of a project that nobody hears the pushes of. */
export const WATCHES_NONE = "its `towerline.yml` watches no branch (`watch:`)";

/** Why no standby could hear a project's pushes, as far as its settings and its code host say. */
function whyDeaf({ repo, watch }: Pick<Watched, "repo" | "watch">): string | undefined {
  if (Object.values(watch).every((set) => set === false)) return WATCHES_NONE;
  return repo === undefined || hostOf(repo) === undefined ? "Towerline doesn't know its code host" : undefined;
}

/**
 * The projects whose pushes a standby hears, each repository once, and those that it doesn't, and why: as `standsForOf` tells it.
 * One with another folder that is heard is heard. `lacks`: why its GitHub token isn't enough for a repository, by the address.
 */
export function heardOf(
  { now, before, never, none }: Listed,
  lacks: Readonly<Record<string, string>> = {},
): Pick<RouterView, "hears" | "missing"> {
  const hears: RouterView["hears"] = [];
  const missing: RouterView["missing"] = [
    ...none.map((project) => ({ project, why: WATCHES_NONE })),
    ...never.map((project) => ({ project, why: "its settings can't be read now (the agent's log says why)" })),
  ];
  for (const { project, repo, watch } of [...now, ...before]) {
    const why = whyDeaf({ repo, watch });
    if (why !== undefined) missing.push({ project, why });
    else if (typeof parseHeard({ project, repo, watch, heads: {} }) === "string")
      missing.push({ project, why: "its `origin` isn't an https or ssh address" });
    else if (!hears.some((its) => its.repo === repo)) hears.push({ project, repo: repo as string });
  }
  const left = missing.filter(({ project }) => !hears.some((its) => its.project === project));
  const short = hears.flatMap(({ project, repo }) => {
    const why = Object.hasOwn(lacks, repo) ? lacks[repo] : undefined;
    return why === undefined ? [] : [{ project, why: `the standby's GitHub token isn't enough: ${why}`, repo }];
  });
  return { hears: hears.filter(({ repo }) => !Object.hasOwn(lacks, repo)), missing: [...left, ...short] };
}

/** A copy as it was given. Throws `Refused` when it is no text of one. */
function copyIn(text: string): GivenBack["copy"] {
  try {
    return JSON.parse(text) as GivenBack["copy"];
  } catch {
    throw new Refused("it isn't JSON");
  }
}

/** The most of a starter's words that is used, in characters: each is a name, or a line for a person to read. */
const WORDS_MOST = 1000;
const isName = (value: unknown): value is string => typeof value === "string" && value.length <= WORDS_MOST;
const isWhy = (value: unknown): value is string | undefined => value === undefined || typeof value === "string";

/** What a starter answered, checked as far as it is used here, and its reasons cut. Throws when it isn't that. */
function parseAnswer(text = ""): Answer {
  const wrong = new Error("what answers there isn't a starter");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw wrong;
  }
  if (!isObject(value) || value.schema !== 1) throw wrong;
  const { yours, round, turn = 0, lent = false, heads, parcel, standby, prepared } = value;
  if (typeof yours !== "boolean" || typeof lent !== "boolean") throw wrong;
  if (![round, turn].every(Number.isSafeInteger)) throw wrong;
  if (heads !== undefined && !(isObject(heads) && Object.values(heads).every((its) => headsOf(its) !== undefined)))
    throw wrong;
  if (parcel !== undefined) {
    const { id, logs } = Object(parcel) as Record<string, unknown>;
    if (!isName(id) || !Array.isArray(logs) || !logs.every(isName)) throw wrong;
  }
  if (standby !== undefined && !(isObject(standby) && Number.isFinite(standby.since) && isWhy(standby.why)))
    throw wrong;
  const { jobs } = Object(standby) as Record<string, unknown>;
  if (jobs !== undefined && !(isObject(jobs) && [jobs.running, jobs.waiting].every(Number.isSafeInteger))) throw wrong;
  if (
    prepared !== undefined &&
    !(isObject(prepared) && [prepared.version, prepared.sent].every(isName) && isWhy(prepared.why))
  )
    throw wrong;
  const keys = isObject(prepared) ? prepared.keys : undefined;
  if (keys !== undefined) {
    const { lacks, ends = 0 } = Object(keys) as Record<string, unknown>;
    if (!isObject(lacks) || !Object.values(lacks).every((why) => typeof why === "string") || !Number.isFinite(ends))
      throw wrong;
  }
  const its = value as unknown as Answer;
  const cut = (why: string) => why.slice(0, WORDS_MOST);
  if (its.standby?.why !== undefined) its.standby.why = cut(its.standby.why);
  if (its.prepared?.why !== undefined) its.prepared.why = cut(its.prepared.why);
  const { lacks = {} } = its.prepared?.keys ?? {};
  for (const [repo, why] of Object.entries(lacks)) lacks[repo] = cut(why);
  return its;
}

/** An answer that is longer than any that is read. */
class TooMuch extends Error {}

/** What an answer says. Throws when that is more than `most` bytes: it isn't read any further. */
async function textOf({ body }: Response, most: number): Promise<string> {
  const text = new TextDecoder();
  let [said, size] = ["", 0];
  for await (const bytes of body ?? []) {
    size += bytes.length;
    if (size > most) throw new TooMuch("it says more than a starter does");
    said += text.decode(bytes, { stream: true });
  }
  return said + text.decode();
}

/** What `towerline router status` says of a router's standby (`GET /v1/router`). */
export interface RouterView {
  schema: 1;
  /** Whether new pushes of the watched branches are this machine's now. */
  takes: boolean;
  /** Its standby, or null when none was set up. */
  standby: StandbyView | null;
  /** The keys that it was sent from here, or null when that isn't known: a Towerline before 0.33.0 sent it, or none did. */
  keys: SentKey[] | null;
  /** The projects whose pushes a standby hears, or would, and their repositories' addresses. */
  hears: { project: string; repo: string }[];
  /** This machine's other projects, whose pushes it doesn't hear, and why. `repo`: when only its GitHub token isn't enough. */
  missing: { project: string; why: string; repo?: string }[];
}

/** Why the pushes can't be lent to a standby now, by what there is to say of it: nothing when they can. */
export function whyNotLent({ standby, hears }: Pick<RouterView, "standby" | "hears">): string | undefined {
  if (standby === null) return NO_STANDBY;
  const { paused, wrong, stands, prepared, lends } = standby;
  if (wrong !== null) return `its starter doesn't answer: ${wrong}`;
  if (paused) return PAUSED;
  if (!lends) return "its starter is from before this: `towerline router add cloudflare` sends this one's";
  // One that is there still works, or not, whatever the next would start from.
  if (stands === null && prepared === null) return "the standby isn't ready yet: it is being prepared";
  const why = stands === null ? prepared?.why : stands.why;
  if (why != null) return `the standby doesn't work: ${why}`;
  return hears.length === 0 ? "the standby hears no push: `towerline router` says why" : undefined;
}

const jobsOf = (jobs: Looked["jobs"]) => (jobs === undefined ? null : { running: jobs.running, waiting: jobs.waiting });

export interface StandbyView {
  /** Where its starter is, or null when `starter.json` can't be read. */
  address: string | null;
  paused: boolean;
  /** Since when this machine lends it its pushes, as its user asked, or null; and whether its starter knows of that at all. */
  lent: number | null;
  lends: boolean;
  /** Whether this machine goes on running jobs while they are lent, which that one gives it. */
  works: boolean;
  /** Whether they are this machine's for a moment all the same, as what that one did comes here (`Breaks`). */
  brings: boolean;
  /** When the starter answered last (ms since 1970), or null: not since this agent started. */
  heard: number | null;
  /** Why the last beat wasn't answered, or null when it was. */
  wrong: string | null;
  /** Since when one stands in for this router, why it doesn't work when it doesn't, and its jobs, if said; or null when none does. */
  stands: { since: number; why: string | null; jobs: { running: number; waiting: number } | null } | null;
  /** Whether something of what it did isn't here yet. */
  owes: boolean;
  /**
   * The version of Towerline that it was prepared for last, by which sending of the starter (`Host.sent`), and why it can't start
   * when it can't; null: not yet.
   */
  prepared: { version: string; sent: string; why: string | null } | null;
  /** Until when its GitHub token is good (ms since 1970), or null when GitHub doesn't say, or it wasn't asked yet. */
  tokenEnds: number | null;
}

export interface BeatsOptions {
  /** Where `starter.json` is, or would be: it is read at each beat. */
  file: string;
  version: string;
  /** What a standby would need, as it is now. */
  standsFor: (containers: boolean) => Promise<StandsFor>;
  /** Whether this machine makes containers. */
  containers: () => Promise<boolean>;
  /** Takes on the heads that a standby dealt with. */
  adopt: (heads: Copy["heads"]) => Promise<void>;
  /** Takes in what a standby did. `since`: from when on it stood in for this router, when that is known. */
  takeBack: (given: GivenBack, since?: number) => Promise<void>;
  /** Hears that new pushes are this router's from now on. */
  onHolds: () => void;
  /** Resolves once no push is being started that this router took. */
  settled: () => Promise<void>;
  say: (line: string) => void;
  /** The time, by a clock that goes on as the computer sleeps, and a wait by it: for tests. */
  now?: () => number;
  /** How many of its milliseconds one of the computer's is. */
  pace?: number;
  /** The most that is read of what a standby gave back, in bytes (`PARCEL_MOST`). */
  parcelMost?: number;
}

/** What was being started as the pushes were lent, until it is started; `late` once a beat went on without it. */
interface Settling {
  is: "waits" | "late" | "over";
  over: Promise<void>;
}

export class Beats {
  readonly #o: BeatsOptions;
  #at: StarterAt | undefined;
  /** Whose the pushes are, with the starter there is; none without one. */
  #holding: Holding | undefined;
  /** What the starter answered last. */
  #last: Answer | undefined;
  /** The repositories that it was told of last: not known until it answered once. */
  #told: readonly ToldRepository[] | undefined;
  /** When that was, and why the last beat wasn't answered, when it wasn't. */
  #heard: number | undefined;
  #wrong: string | undefined;
  /** Since when a standby stands in for it, or did last. */
  #stood: number | undefined;
  /** Those who wait for the next beat that begins to be over. */
  #waiting: (() => void)[] = [];
  /** What was taken in last: said with each beat, as any may be lost. */
  #took: string | undefined;
  /** The new heads that lie here while a standby may take them too. */
  readonly #lying = new Lying();
  /** While the pushes are lent: what was being started then. */
  #lending: Settling | undefined;
  /** When what its standby did comes here though the pushes are lent for good. */
  readonly #breaks = new Breaks();
  /** The lending that this router ended itself (`StarterAt.lent`). */
  #ended: number | undefined;
  /** How often in a row the starter had it otherwise. */
  #misheard = 0;
  #adopting = false;
  #taking = false;
  /** How often in a row what was given back couldn't be used, and until when no more of it is asked for then. */
  #refused = { times: 0, until: 0 };
  /** When a beat was said early last, as something given back was here. */
  #hurried = Number.NEGATIVE_INFINITY;
  #containers: { is: boolean; at: number } | undefined;
  /** What was said last of each thing: said once. */
  readonly #said = new Map<string, string>();
  #stopped = false;
  /** Ends the wait for the next beat. */
  #next = Promise.withResolvers<void>();

  constructor(options: BeatsOptions) {
    this.#o = options;
    try {
      this.#read();
    } catch {
      // Its first beat says why.
    }
  }

  /** Whether new pushes are this router's now. */
  get takes(): boolean {
    return this.#holding?.holds(this.#now()) !== false;
  }

  /**
   * Whether its standby has a new head, as its status on the code host says (`hasStatus`). Both may take the same one
   * while they can't hear each other: the standby runs it as it sees it, and this router once it has lain for a while
   * with no status (`later` before that). No answer from the code host keeps no router waiting.
   */
  async elsewhere(
    head: string,
    repo: string,
    hasStatus: () => Promise<boolean | undefined>,
  ): Promise<boolean | "later"> {
    if (this.#holding === undefined) return false;
    const has = (await hasStatus()) === true;
    const now = this.#now();
    return has || (this.#lying.lies(head, repo, now, this.#holding.shared(now) ? LET_LIE_MS : 0) ? "later" : false);
  }

  /** Says that it is there, again and again. */
  async start(): Promise<void> {
    while (!this.#stopped) {
      const next = Promise.withResolvers<void>();
      this.#next = next;
      const waiting = this.#waiting.splice(0);
      const wait = await this.#beat();
      for (const heard of waiting) heard();
      const timer = setTimeout(next.resolve, wait / (this.#o.pace ?? 1));
      timer.unref?.();
      await next.promise;
      clearTimeout(timer);
    }
  }

  /** What it says changed: the next beat is now. */
  soon(): void {
    this.#next.resolve();
  }

  /** Says what it says now, and resolves once that was answered, or wasn't: what changed counts from then on. */
  async asks(): Promise<void> {
    if (this.#stopped) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#waiting.push(resolve);
    this.soon();
    await promise;
  }

  /**
   * What this router's machines are told of its standby (`src/toldstandby.ts`), once the starter was: none, when none was set up,
   * or it isn't to stand in now. Until it answered, as after each start of this agent, that isn't known, and a machine keeps what
   * it heard before: it is for when this router is away.
   */
  get there(): There {
    const [at, told] = [this.#at, this.#told];
    if (this.#holding === undefined || at?.paused === true || told?.length === 0) return undefined;
    if (at === undefined || told === undefined) return "unknown";
    return { address: at.address, ...pinning(at), key: at.key, repositories: told, lent: !this.takes };
  }

  /** How many jobs of its standby's run, wait and have ended, as it said last; nothing when none stands in for this router. */
  get jobs(): Looked["jobs"] | undefined {
    return this.#last?.standby?.jobs;
  }

  /** Whether its standby gives this router jobs while it has the pushes, as its user asked. */
  get works(): boolean {
    return this.#lent !== undefined && this.#at?.works === true;
  }

  /** Whether the pushes are this router's for a moment though they are lent for good: what its standby did comes here. */
  get brings(): boolean {
    return this.#breaks.on;
  }

  /** What its starter knows this router by as one of its machines: none, with no starter. */
  get own(): string | undefined {
    return this.#at === undefined ? undefined : ownId(this.#at.key);
  }

  /** What there is to say of its standby: none, when none was set up. */
  view(): StandbyView | null {
    if (this.#holding === undefined) return null;
    const { standby, parcel, prepared, yours, lent } = this.#last ?? {};
    return {
      address: this.#at?.address ?? null,
      paused: this.#at?.paused === true,
      lent: this.#lent ?? null,
      lends: this.#last?.turn !== undefined,
      works: this.works,
      brings: this.brings,
      heard: this.#heard ?? null,
      wrong: this.#wrong ?? null,
      stands:
        standby === undefined ? null : { since: standby.since, why: standby.why ?? null, jobs: jobsOf(standby.jobs) },
      // Lent the pushes a moment ago, it did nothing yet.
      owes:
        (yours === false && lent !== true) ||
        standby !== undefined ||
        (parcel !== undefined && parcel.id !== this.#took),
      prepared:
        prepared === undefined ? null : { version: prepared.version, sent: prepared.sent, why: prepared.why ?? null },
      tokenEnds: prepared?.keys?.ends ?? null,
    };
  }

  /** Why its standby's GitHub token isn't enough for a repository, by the address of each where it isn't. */
  get lacks(): Readonly<Record<string, string>> {
    return this.#last?.prepared?.keys?.lacks ?? {};
  }

  stop(): void {
    this.#stopped = true;
    this.soon();
    for (const heard of this.#waiting.splice(0)) heard();
  }

  #now(): number {
    return (this.#o.now ?? Date.now)();
  }

  /** Reads which starter there is. Another one knows nothing of what was so with the one before. */
  #read(): void {
    let at: StarterAt | undefined;
    try {
      at = readStarter(this.#o.file);
    } catch (error) {
      // There may be a standby, and nothing to reach it by: as one that doesn't answer.
      this.#at = undefined;
      this.#holding ??= new Holding();
      throw error;
    }
    if (!isSame(at, this.#at)) {
      this.#holding = at === undefined ? undefined : new Holding();
      this.#told = undefined;
      this.#took = undefined;
      this.#last = undefined;
      this.#stood = undefined;
      this.#heard = undefined;
      this.#wrong = undefined;
      this.#refused = { times: 0, until: 0 };
    }
    if (at === undefined) this.#holding = undefined;
    this.#at = at;
    if (!this.works || at?.paused === true) this.#breaks.end();
    this.#lends(this.#lent !== undefined && at?.paused !== true);
  }

  /** Since when the pushes are lent, as the file says it: not once that was over here, though it couldn't be written there. */
  get #lent(): number | undefined {
    const lent = this.#at?.lent;
    return lent === this.#ended ? undefined : lent;
  }

  /** The pushes are lent to its standby, or not: from here on no other is started here while they are. */
  #lends(asked: boolean): void {
    const on = asked && !this.brings;
    this.#holding?.lends(on);
    if (!on) this.#lending = undefined;
    if (!on || this.#lending !== undefined) return;
    const over = () => {
      const wasLate = its.is === "late";
      its.is = "over";
      if (wasLate && this.#lending === its) this.soon();
    };
    const its: Settling = { is: "waits", over: Promise.resolve() };
    this.#lending = its;
    its.over = this.#o.settled().then(over, over);
  }

  /** Whether what was being started as the pushes were lent is started: waited for a little. */
  async #settles(): Promise<boolean> {
    const lending = this.#lending;
    if (lending?.is === "waits") {
      await Promise.race([lending.over, Bun.sleep(SETTLES_MS / (this.#o.pace ?? 1))]);
      if (lending.is === "waits") lending.is = "late";
    }
    return lending === undefined || lending.is === "over";
  }

  /** One beat, and how long until the next. */
  async #beat(): Promise<number> {
    const asked = this.#now();
    let wrong: unknown;
    try {
      this.#read();
    } catch (error) {
      wrong = error;
    }
    const [at, holding] = [this.#at, this.#holding];
    if (holding === undefined) return BEAT_MS;
    holding.asks(asked);
    // Nobody may ask for a head meanwhile, as while the pushes are lent: one from before that lies anew once this goes on alone.
    if (!holding.shared(asked)) this.#lying.clear();
    try {
      if (at === undefined) throw wrong;
      // Before what a standby would need is read: the heads of all that was started are in it.
      const isSettled = await this.#settles();
      const { round } = holding;
      const beat: Beat = {
        ...{ schema: 1, version: this.#o.version, stand: !at.paused, lend: holding.lend(isSettled) },
        standsFor: await this.#o.standsFor(await this.#contains()),
        ...(round === undefined ? {} : { holds: round }),
        ...(this.#took === undefined ? {} : { took: this.#took }),
      };
      const asks = { ms: ANSWER_MS, most: ANSWER_MOST };
      const answer = parseAnswer(await this.#ask(at, "beat", asks, JSON.stringify(beat)));
      if (this.#stopped) return 0;
      this.#last = answer;
      this.#told = beat.standsFor.repositories.map(({ project, repo, watch }) => ({ project, repo, watch }));
      this.#stood = answer.standby?.since ?? this.#stood;
      // By the computer's own clock: it is for a person to read.
      this.#heard = Date.now();
      this.#wrong = undefined;
      const isNews = holding.answered(asked, answer);
      this.#tell(answer);
      if (isNews) void this.#adopt(holding, asked, answer);
      if (answer.parcel !== undefined) void this.#take(at, answer.parcel);
      if (holding.over !== undefined) return this.#endsLending(holding.over);
      if (this.works && !at.paused && this.#breaks.hears(asked, this.#lentFor(beat), answer))
        return this.#breaksOrNot();
      this.#misheard = isSettled && holding.isMisheard && this.#misheard < MOST_MISHEARD ? this.#misheard + 1 : 0;
      return this.#misheard > 0 ? MISHEARD_MS : BEAT_MS;
    } catch (error) {
      // From when it asked: one that doesn't answer at all keeps it waiting no longer than one that refuses.
      const wait = Math.max(0, asked + holding.unanswered() - this.#now());
      const why = printable((error as Error).message);
      this.#wrong = why;
      if (holding.alone(this.#now()) && !this.#stopped)
        this.#once(
          "starter",
          `the starter of its standby doesn't answer (${why}): it goes on without, and runs what is pushed a minute or two later, unless the standby has it`,
        );
      return wait;
    }
  }

  #lentFor({ version, standsFor }: Beat): Lending {
    const repositories = standsFor.repositories.map(({ repo }) => repo);
    return { since: this.#lent as number, version, repositories, took: this.#took };
  }

  /** The pushes are this router's for a moment, or its standby's again after that: said at once. */
  #breaksOrNot(): number {
    this.#lends(true);
    if (this.brings) this.#o.say("what its standby did comes here: the watched branches are this router's meanwhile");
    return MISHEARD_MS;
  }

  /** What was lent is this router's again, though its user asked for it: nothing would run it. How long until the next beat. */
  #endsLending(why: string): number {
    const line = `the watched branches aren't lent to its standby any more: ${printable(why)}`;
    this.#ended = this.#at?.lent;
    try {
      lends(this.#o.file, undefined);
      this.#o.say(line);
      return MISHEARD_MS;
    } catch (error) {
      this.#once("lent", `${line} (and that couldn't be kept: ${printable((error as Error).message)})`);
      return BEAT_MS;
    }
  }

  #tell({ yours, lent, standby, prepared }: Answer): void {
    if (this.#said.delete("starter")) this.#o.say("the starter of its standby answers again");
    if (lent === true)
      this.#once(
        "pushes",
        "its standby has the watched branches, as it was lent them: `towerline router take-back` ends it",
      );
    else if (!yours)
      this.#once("pushes", "its standby has the watched branches: they are this router's again in a minute");
    if (this.#holding?.alone(this.#now()) !== true) this.#said.delete("kept");
    else this.#once("kept", "the starter of its standby keeps the watched branches for too long: it goes on without");
    const short = Object.keys(prepared?.keys?.lacks ?? {}).length;
    if (short === 0) this.#said.delete("lacks");
    else
      this.#once(
        "lacks",
        `its standby's GitHub token isn't enough for ${short} of the repositories: \`towerline router\` says why`,
      );
    if (standby?.why === undefined) this.#said.delete("why");
    else this.#once("why", `its standby doesn't work: ${printable(standby.why)}`);
  }

  /** Takes on the heads that came with an answer: from then on new pushes are this router's. */
  async #adopt(holding: Holding, asked: number, answer: Answer): Promise<void> {
    if (this.#adopting) return;
    this.#adopting = true;
    try {
      await this.#o.adopt(answer.heads ?? {});
      // Another answer may have come meanwhile, and says otherwise.
      if (this.#holding !== holding || this.#last?.yours !== true || this.#last.round !== answer.round) return;
      holding.took(asked, answer);
      if (this.#said.delete("pushes")) this.#o.say("the watched branches are this router's again");
      this.#said.delete("heads");
      this.#o.onHolds();
    } catch (error) {
      this.#once("heads", `couldn't take on what its standby dealt with: ${printable((error as Error).message)}`);
    } finally {
      this.#adopting = false;
    }
  }

  /** Takes in what a standby gave back, and says so at once. What fails is tried again with the next beat. */
  async #take(at: StarterAt, { id, logs }: NonNullable<Answer["parcel"]>): Promise<void> {
    // One that was taken in is given until the starter hears so.
    if (this.#taking || this.#took === id || this.#now() < this.#refused.until) return;
    this.#taking = true;
    // As it is now: another starter may be there by the time that all of it came.
    const since = this.#stood;
    try {
      const path = `parcels/${encodeURIComponent(id)}`;
      let left = this.#o.parcelMost ?? PARCEL_MOST;
      let tooMuch = 0;
      const asks = async (path: string) => {
        const said = await this.#ask(at, path, { ms: PARCEL_MS, most: left });
        left -= said?.length ?? 0;
        return said;
      };
      const copy = await asks(path).catch((error) => {
        throw error instanceof TooMuch ? new Refused(`it is over ${PARCEL_MOST / 1024 ** 2} MB`) : error;
      });
      if (copy === undefined) this.#o.say("what its standby did last is lost: its starter has it no more");
      else {
        const all: Record<string, string> = {};
        for (const job of logs) {
          const log = await asks(`${path}/logs/${encodeURIComponent(job)}`).catch((error) => {
            if (!(error instanceof TooMuch)) throw error;
            tooMuch++;
            return undefined;
          });
          if (log !== undefined) all[job] = log;
        }
        if (tooMuch > 0) this.#o.say(`what its standby gave back has more logs than are kept: ${tooMuch} are left out`);
        await this.#o.takeBack({ copy: copyIn(copy), logs: all }, since);
      }
      this.#refused.times = 0;
      this.#isHere(at, id);
    } catch (error) {
      const why = printable((error as Error).message);
      if (error instanceof Refused) {
        // It would be each time, and what came after it was never given: that is asked for in a while, ever longer.
        this.#o.say(`what its standby did last is left out, as it can't be used: ${why}`);
        const times = this.#refused.times + 1;
        this.#refused = { times, until: this.#now() + Math.min(BEAT_MS * 2 ** times, REFUSED_MOST_MS) };
        this.#isHere(at, id);
      } else this.#once("parcel", `couldn't take in what its standby did: ${why}`);
    } finally {
      this.#taking = false;
    }
  }

  /**
   * Nothing of what was given back as `id` is asked for any more, which the starter is told at once: once in the time of a
   * beat, as one that always has more to give would keep this machine at it.
   */
  #isHere(at: StarterAt, id: string): void {
    // Another starter's have the same names.
    if (!isSame(this.#at, at)) return;
    this.#said.delete("parcel");
    this.#took = id;
    const now = this.#now();
    if (now - this.#hurried < BEAT_MS) return;
    this.#hurried = now;
    this.soon();
  }

  /** What the starter says to a request, or nothing when it had what is asked for, and has it no more. */
  async #ask(
    at: StarterAt,
    path: string,
    { ms, most }: { ms: number; most: number },
    body?: string,
  ): Promise<string | undefined> {
    const res = await askStarter(at, `/${path}`, {
      ...{ method: body === undefined ? "GET" : "POST", signal: AbortSignal.timeout(ms) },
      ...(body === undefined ? {} : { body }),
      headers: { authorization: `Bearer ${at.key}` },
    });
    if (res.status === GONE) return undefined;
    if (!res.ok)
      throw new Error(`it answers ${res.status}${res.status === 404 ? ", as to a key it doesn't know" : ""}`);
    return textOf(res, most);
  }

  /** Whether this machine makes containers, as it was a while ago at most: to look takes a moment. */
  async #contains(): Promise<boolean> {
    const now = this.#now();
    if (this.#containers === undefined || now - this.#containers.at > CONTAINERS_MS)
      this.#containers = { is: await this.#o.containers().catch(() => false), at: now };
    return this.#containers.is;
  }

  #once(what: string, line: string): void {
    if (this.#said.get(what) === line) return;
    this.#said.set(what, line);
    this.#o.say(line);
  }
}
