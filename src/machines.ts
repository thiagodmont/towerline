import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { hostname, release, userInfo } from "node:os";
import { writeSecret } from "./certificate.ts";
import { ago, title } from "./history.ts";
import { labelList, labelsProblem } from "./labels.ts";
import { systemsOf } from "./model.ts";
import type { Pusher } from "./pushed.ts";
import { isLimit, mayRun, repositoryNames } from "./repositories.ts";
import type { Role } from "./role.ts";
import { isCloudflare, MACHINE_NAME } from "./routing.ts";
import { printable } from "./run.ts";
import { VERSION } from "./version.ts";

/*
 * The machines that share one queue (docs/plan/machines.md › The machines, in one list): those this router knows, each
 * with a key of its own, and all of them in one list, which `towerline machines` and the dashboard show.
 */

/** What a machine says of itself each time it asks. */
export interface About {
  version: string;
  /** `macos` or `linux`. */
  system: string;
  arch: string;
  slots: number;
  /** The slots in use, and the jobs that use them. */
  used: number;
  running: { project: string; name: string }[];
  /** Whether it can make a container for a job now: only when it can. */
  containers?: true;
  /** Whether it asks its router's standby for jobs too, as its user says there: only when it does. */
  standby?: true;
  /** What it does about its router having another version, when it upgrades itself. */
  upgrade?: Upgrade;
}

/** A machine that upgrades itself: the version it goes to, and why it couldn't (it tries again), when it didn't yet. */
export interface Upgrade {
  to: string;
  why?: string;
}

/** What a router keeps of what a machine says. */
type Known = Pick<About, "version" | "system" | "arch" | "slots" | "containers" | "standby">;

/** One machine, as the list says it. What isn't known of one that never connected is null. */
export interface MachineView {
  name: string;
  role: Role;
  /** Whether it is the one that was asked. */
  here: boolean;
  connected: boolean;
  /** When it was last heard, for another machine. */
  seenAt: number | null;
  system: string | null;
  arch: string | null;
  version: string | null;
  slots: number | null;
  /** Whether it can make a container for a job, as it last said. Null for a router itself, which doesn't look. */
  containers: boolean | null;
  /** Whether it asks its router's standby for jobs too, as it last said: only when it does. */
  standby?: true;
  /** Null when it isn't connected: what it runs now isn't known. */
  used: number | null;
  running: { project: string; name: string }[];
  /** Whether its pushes run on the router; null for the router itself, and when a runner hasn't heard yet. */
  mayPush: boolean | null;
  /** The repositories whose jobs it may run, by their addresses. Null: any, or it isn't one this machine limits. */
  projects: string[] | null;
  /** What its user says it has, for the jobs that need it. Null: it isn't known, as of the router on a runner. */
  labels: string[] | null;
  /** Whether it is given no new job, as the router's user says; and how many of its slots at most are used. Null: all. */
  paused: boolean;
  most: number | null;
  /** The upgrade it makes by itself: to which version, and why it couldn't yet. Null: none, or it isn't known now. */
  upgrade: { to: string; why: string | null } | null;
}

/** The machines, as `towerline machines --json` says them: the router first. */
export interface MachinesView {
  schema: 1;
  machines: MachineView[];
}

/** A Mac's model in its host's name, wherever its owner's is ("Anas-MacBook-Pro", "MacBook-Pro-de-Ana"). */
const A_MAC = /(?:^|-)(macbook(?:-(?:pro|air))?|imac|mac-(?:mini|studio|pro)|mac)(?=-|$)/;

/**
 * This machine's name until its user gives it one, from its host's: short, and without its user's own, since it is on the
 * commits' statuses for anyone to see. A host with no name of its own is named after its system.
 */
export function machineName(
  host: string,
  { user, system, release }: { user: string; system: string; release: string } = own(),
): string {
  const words = (host.split(".")[0] as string)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "");
  const mac = system === "macos" ? A_MAC.exec(words.join("-"))?.[1] : undefined;
  if (mac !== undefined) return mac;
  const its = user.toLowerCase();
  const isUser = (word: string) => {
    const name = word.replace(/s$/, "");
    return name.length > 2 && (its.includes(name) || (its.length > 2 && name.startsWith(its)));
  };
  const name = words
    .filter((word) => !isUser(word))
    .join("-")
    .slice(0, 32)
    .replace(/-+$/, "");
  if (/[a-z]/.test(name) && name !== "localhost") return name;
  return /android|proot/i.test(release) ? "android" : system === "macos" ? "mac" : system;
}

/** This machine's name: the one its settings keep, or one from its host's. */
export const ownName = (config: { name?: string }): string => config.name ?? machineName(hostname());

/** Whose machine this is, and what it runs. */
function own(): { user: string; system: string; release: string } {
  const system = systemsOf(process.platform)[0] ?? process.platform;
  let user = "";
  try {
    user = userInfo().username;
  } catch {
    // One with no entry among the system's users has no name to leave out.
  }
  return { user, system, release: release() };
}

/** The most slots a machine is taken to have: one that says more has these. */
export const MOST_SLOTS = 1000;

/** How many running jobs a machine says, at most. */
export const MOST_RUNNING = 20;

/** A version, and a system or processor, as a machine says its own: shown in sentences of ours, so nothing else will do. */
const A_VERSION = /^[0-9]{1,9}(\.[0-9]{1,9}){2}([-+][0-9A-Za-z.+-]{1,40})?$/;
const A_KIND = /^[a-z0-9_]{1,20}$/;
const isWord = (value: unknown, word: RegExp): value is string => typeof value === "string" && word.test(value);

/** The jobs a machine says it runs: the first few, each name cut, and with nothing a terminal would act on. */
export function runningJobs(jobs: readonly { project: string; name: string }[]): About["running"] {
  const word = (text: string) => printable(text.slice(0, 200));
  return jobs.slice(0, MOST_RUNNING).map(({ project, name }) => ({ project: word(project), name: word(name) }));
}

/** What another machine says of itself, checked: it is shown here, and goes on to the dashboard. */
export function parseAbout(value: unknown): About | string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "a machine says what it is";
  const { version, system, arch, slots, used, running, containers, standby, upgrade } = value as Record<
    string,
    unknown
  >;
  if (!isWord(version, A_VERSION) || !isWord(system, A_KIND) || !isWord(arch, A_KIND)) {
    return "a machine says its `version`, `system` and `arch`";
  }
  const count = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
  if (!count(slots) || !count(used)) return "`slots` and `used` are whole numbers, 0 or more";
  // A job is named as its user likes, over several lines even: shown safely, never a reason to refuse the machine.
  const named = (job: unknown): job is { project: string; name: string } => {
    const { project, name } = Object(job) as Record<string, unknown>;
    return typeof project === "string" && typeof name === "string";
  };
  if (!Array.isArray(running) || !running.every(named))
    return "`running` is a list of jobs, each with a `project` and a `name`";
  const most = (n: number) => Math.min(n, MOST_SLOTS);
  return {
    version,
    system,
    arch,
    slots: most(slots),
    used: most(used),
    running: runningJobs(running),
    ...(containers === true ? { containers } : {}),
    ...(standby === true ? { standby } : {}),
    ...upgradeSaid(upgrade),
  };
}

/** What a machine says of its upgrade, shown safely; nothing when it isn't said as this Towerline knows it. */
function upgradeSaid(value: unknown): { upgrade?: Upgrade } {
  const { to, why } = Object(value) as Record<string, unknown>;
  if (!isWord(to, A_VERSION)) return {};
  return { upgrade: { to, ...(typeof why === "string" ? { why: printable(why.slice(0, 200)) } : {}) } };
}

/** A machine the router knows, as it keeps it: its key only as a hash. */
interface Kept {
  name: string;
  /** The SHA-256 of its key, in hex. */
  key: string;
  /** What the jobs it pushes say it is: made as it joins, so that it goes with it, while its name may be another's. */
  id?: string;
  seenAt: number | null;
  about: Known | null;
  /** Whether it may have the router run what it pushes: not, unless it says so. */
  mayPush?: boolean;
  /** The repositories whose jobs it may run, by their addresses: any, unless it says so. */
  projects?: string[];
  /** What it has, as the router's user says: nothing, unless it says so. */
  labels?: string[];
  /** How many of its slots the router uses at most: all, unless it says so. */
  most?: number;
  /** Whether it is given no new job: only when it isn't. */
  paused?: true;
}

/** What is changed of a machine: what isn't named stays as it is. */
export interface MachineChange {
  name?: string;
  /** Those it may run; null: every one. */
  projects?: string[] | null;
  labels?: readonly string[];
  /** How many of its slots are used at most; null: all of them. */
  most?: number | null;
  paused?: boolean;
}

/** What is wrong with the most of its slots that a machine is given, or nothing. */
export function mostSlotsProblem(most: unknown): string | undefined {
  return Number.isInteger(most) && Number(most) >= 1 && Number(most) <= MOST_SLOTS
    ? undefined
    : `how many slots at most is a whole number, 1 to ${MOST_SLOTS} (\`towerline machines pause\` has a machine run none)`;
}

/** How many of a machine's slots the router may use; null while it hasn't said how many it has. */
export function slotsGiven({ slots, most }: Pick<MachineView, "slots" | "most">): number | null {
  return slots === null ? null : Math.min(slots, most ?? slots);
}

/** How long a code to join is good for. */
export const CODE_MS = 15 * 60_000;

/** How long after it was last heard a machine is still said to be connected. */
export const CONNECTED_MS = 60_000;

/** How often, at most, the file is written only because a machine was heard. */
const KEEP_SEEN_MS = 60_000;

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
/** What a router keeps of a runner's key, and what both prove they have when the runner looks for it again. */
export const keyHash = hash;
/** 128 random bits, in hex. */
const secret = () => randomBytes(16).toString("hex");

/**
 * The machines this router knows, kept in a file only its user can read. A code to join is kept in memory alone: it
 * works once, for `CODE_MS`, and an agent that starts again has none.
 */
export class Machines {
  readonly #file: string;
  readonly #now: () => number;
  #kept: Kept[];
  #written = 0;
  /** By their hashes: the name one is for, when the router's user chose it, and the machine that joined with it. */
  readonly #codes = new Map<
    string,
    {
      id: string;
      name: string | undefined;
      until: number;
      mayPush: boolean;
      projects: string[] | null;
      joined?: string;
    }
  >();
  /** What each machine heard lately said of what it runs. */
  readonly #live = new Map<string, About>();

  constructor(file: string, now: () => number = Date.now) {
    this.#file = file;
    this.#now = now;
    this.#kept = readKept(file);
  }

  /** Throws, saying why, when no machine can join as `name`. */
  check(name: string): void {
    if (!MACHINE_NAME.test(name))
      throw new Error(`a machine's name is 1 to 32 letters, digits and \`-\`: not \`${name}\``);
    if (isCloudflare(name))
      throw new Error(`no machine can be called \`${name}\`: \`towerline router\` calls Cloudflare so`);
    if (this.#find(name) !== undefined) {
      throw new Error(`there is a machine called \`${name}\` already: \`towerline machines remove ${name}\` first`);
    }
  }

  /**
   * A code for a machine to join, with what it may do: as `name`, or as the machine calls itself. A later one for the
   * same name replaces it. `id` says which machine joined with it (`joined`), and opens nothing.
   */
  code(name?: string, mayPush = false, projects: string[] | null = null): { code: string; until: number; id: string } {
    if (name !== undefined) this.check(name);
    for (const [code, { name: other, until }] of this.#codes) {
      if (until < this.#now() || (name !== undefined && other !== undefined && same(other, name))) {
        this.#codes.delete(code);
      }
    }
    const [code, until, id] = [secret(), this.#now() + CODE_MS, crypto.randomUUID()];
    this.#codes.set(hash(code), { id, name, until, mayPush, projects });
    return { code, until, id };
  }

  /** Another code in place of the one of this `id`, for the same machine: that one opens nothing more. */
  again(id: string): string | undefined {
    const [before, its] = [...this.#codes].find(([, code]) => code.id === id) ?? [];
    if (before === undefined || its === undefined || its.joined !== undefined || its.until < this.#now())
      return undefined;
    const code = secret();
    this.#codes.delete(before);
    this.#codes.set(hash(code), its);
    return code;
  }

  /** Until when the code of this `id` is good, while it is: none when it was used, or is unknown or old. */
  until(id: string): number | undefined {
    const its = [...this.#codes.values()].find((code) => code.id === id);
    return its === undefined || its.joined !== undefined || its.until < this.#now() ? undefined : its.until;
  }

  /** The machine that joined with the code of this `id`: none yet, or none any more. */
  joined(id: string): string | undefined {
    return [...this.#codes.values()].find((code) => code.id === id)?.joined;
  }

  /** Whether a machine may join with this code. */
  takes(code: string): boolean {
    const found = this.#codes.get(hash(code));
    return found !== undefined && found.joined === undefined && found.until >= this.#now();
  }

  /** `name`, or with a number after it when a machine has it, may join as it, or it is the router's `own`. */
  free(name: string, own = ""): string {
    const taken = (its: string) =>
      isCloudflare(its) || same(own, its) || this.#mayJoin(its) || this.#find(its) !== undefined;
    let free = name;
    for (let n = 2; taken(free); n++) free = `${name.slice(0, 31 - `${n}`.length)}-${n}`;
    return free;
  }

  /**
   * Takes a code, once: the machine's name and its new key, or nothing when the code isn't good. `suggested` is what it
   * calls itself: its name when the code is for none, and no other machine's, nor the router's `own`.
   */
  join(code: string, about: About, suggested: string, own = ""): { name: string; key: string } | undefined {
    const found = this.#codes.get(hash(code));
    if (found === undefined || !this.takes(code)) return undefined;
    const name = found.name ?? this.free(suggested, own);
    const key = secret() + secret();
    this.#kept.push({
      name,
      key: hash(key),
      id: crypto.randomUUID(),
      seenAt: null,
      about: null,
      mayPush: found.mayPush,
      ...(found.projects === null ? {} : { projects: found.projects }),
    });
    try {
      this.#seen(this.#kept.at(-1) as Kept, about, true);
    } catch (error) {
      // Not kept: the code is still good.
      this.#kept.pop();
      throw error;
    }
    found.joined = name;
    // It joined, which a command does: it is connected once its agent asks.
    this.#live.delete(name);
    return { name, key };
  }

  /** The machine whose key this is, or nothing. */
  of(key: string): string | undefined {
    const given = Buffer.from(hash(key));
    return this.#kept.find((m) => timingSafeEqual(Buffer.from(m.key), given))?.name;
  }

  /** The hashes of every machine's key: for the proofs of one that looks for this router again (`find.ts`). */
  keyHashes(): string[] {
    return this.#kept.map((m) => m.key);
  }

  /** What a standby's starter knows a machine by (`machineKey`): another for one that joined again. Nothing of its key is in it. */
  standbyId(name: string): string | undefined {
    const key = this.#find(name)?.key;
    return key === undefined ? undefined : hash(`standby ${key}`).slice(0, 32);
  }

  /** Whether a machine's pushes run here. */
  mayPush(name: string): boolean {
    return this.#find(name)?.mayPush === true;
  }

  /** What a machine that may push may ask about (`PushedJobs`): nothing for one that may not. */
  pusher(name: string): Pusher | undefined {
    const found = this.#find(name);
    if (found?.mayPush !== true) return undefined;
    const { id = crypto.randomUUID() } = found;
    // One that joined an older Towerline has none yet: kept before it is used.
    if (found.id === undefined) this.#keep(this.#kept.map((m) => (m === found ? { ...m, id } : m)));
    return { by: id, may: (repo) => this.mayRun(name, repo) };
  }

  /** Whether a machine may be given a job of `repo`, or told of one: none, for a machine that isn't there. */
  mayRun(name: string, repo: string | undefined): boolean {
    const found = this.#find(name);
    return found !== undefined && mayRun(found.projects ?? null, repo);
  }

  /**
   * Changes what this router's user says of a machine, all of it or nothing: its key, and what isn't named, stay. How it was.
   * Throws, saying why, when it can't.
   */
  change(
    name: string,
    { name: to, projects, labels, most, paused }: MachineChange,
  ): { name: string; labels: string[] } {
    const found = this.#find(name);
    if (found === undefined) throw new Error(`no machine is called \`${name}\``);
    // `phone` may be `Phone`: it is no other machine's.
    if (to !== undefined && !same(found.name, to)) this.checkFree(to);
    const wrong = most == null ? undefined : mostSlotsProblem(most);
    if (wrong !== undefined) throw new Error(wrong);
    const its = { ...found };
    if (to !== undefined) its.name = to;
    if (projects === null) delete its.projects;
    else if (projects !== undefined) its.projects = projects;
    if (labels?.length === 0) delete its.labels;
    else if (labels !== undefined) its.labels = labelList(labels);
    if (most === null) delete its.most;
    else if (most !== undefined) its.most = most;
    if (paused === false) delete its.paused;
    else if (paused === true) its.paused = true;
    this.#keep(this.#kept.map((m) => (m === found ? its : m)));
    if (its.name !== found.name) {
      const live = this.#live.get(found.name);
      this.#live.delete(found.name);
      if (live !== undefined) this.#live.set(its.name, live);
      for (const code of this.#codes.values()) if (code.joined === found.name) code.joined = its.name;
    }
    return { name: found.name, labels: found.labels ?? [] };
  }

  /** Whether this router's user has it rest. */
  isPaused(name: string): boolean {
    return this.#find(name)?.paused === true;
  }

  /** What a machine has, as this router's user says: nothing, for one that isn't there. */
  labels(name: string): string[] {
    return this.#find(name)?.labels ?? [];
  }

  /** What the machine of this `id`'s code may run, while no machine used it. */
  codeMayRun(id: string): string[] | null {
    return [...this.#codes.values()].find((code) => code.id === id)?.projects ?? null;
  }

  /** Limits the machine that is to join with the code of this `id`. Says whether there is one still to be used. */
  limitCode(id: string, projects: string[] | null): boolean {
    const its = [...this.#codes.values()].find((code) => code.id === id);
    if (its === undefined || this.until(id) === undefined) return false;
    its.projects = projects;
    return true;
  }

  /** A machine was heard, and said this of itself. */
  heard(name: string, about: About): void {
    const found = this.#find(name);
    if (found !== undefined) this.#seen(found, about, this.#now() - this.#written >= KEEP_SEEN_MS);
  }

  /**
   * Forgets a machine: its key opens nothing more, nor does a code it could join again with (one for its name, or for
   * none). Says whether there was one.
   */
  remove(name: string): boolean {
    const found = this.#find(name);
    for (const [code, { name: its, joined }] of this.#codes) {
      if (joined !== undefined) continue;
      if (its === undefined ? found !== undefined : same(its, name)) this.#codes.delete(code);
    }
    if (found === undefined) return false;
    this.#keep(this.#kept.filter((m) => m !== found));
    this.#live.delete(found.name);
    return true;
  }

  /** Forgets every machine, and every code: no key opens anything more. Says which there were. */
  removeAll(): string[] {
    const names = this.#kept.map((m) => m.name);
    this.#keep([]);
    this.#codes.clear();
    this.#live.clear();
    return names;
  }

  /** Keeps these from now, or those before when the file can't be written. */
  #keep(kept: Kept[]): void {
    const before = this.#kept;
    this.#kept = kept;
    try {
      this.#write();
    } catch (error) {
      this.#kept = before;
      throw error;
    }
  }

  /** Throws, saying why, when no machine can be called `name` from now: one has it, or may join as it with a code. */
  checkFree(name: string): void {
    this.check(name);
    if (this.#mayJoin(name)) {
      throw new Error(`a machine may still join as \`${name}\`: \`towerline machines remove ${name}\` ends that`);
    }
  }

  /** Whether a machine may still join as `name`, with a code made for it. */
  #mayJoin(name: string): boolean {
    return [...this.#codes.values()].some(
      (code) =>
        code.joined === undefined && code.until >= this.#now() && code.name !== undefined && same(code.name, name),
    );
  }

  /** The machines known, by name. */
  views(): MachineView[] {
    const now = this.#now();
    return this.#kept
      .toSorted((a, b) => a.name.localeCompare(b.name))
      .map(({ name, seenAt, about, mayPush, projects, labels = [], most = null, paused = false }) => {
        const connected = seenAt !== null && now - seenAt <= CONNECTED_MS && this.#live.has(name);
        return viewOf(name, { router: false, runner: true }, { seenAt, connected }, this.#live.get(name) ?? about, {
          mayPush: mayPush === true,
          projects: projects ?? null,
          labels,
          most,
          paused,
        });
      });
  }

  #find(name: string): Kept | undefined {
    return this.#kept.find((m) => same(m.name, name));
  }

  #seen(machine: Kept, about: About, write: boolean): void {
    const { version, system, arch, slots, containers, standby } = about;
    const known: Known = {
      ...{ version, system, arch, slots },
      ...(containers === true ? { containers } : {}),
      ...(standby === true ? { standby } : {}),
    };
    const before = { seenAt: machine.seenAt, about: machine.about };
    const changed = JSON.stringify(machine.about) !== JSON.stringify(known);
    machine.seenAt = this.#now();
    machine.about = known;
    if (write || changed) {
      try {
        this.#write();
      } catch (error) {
        Object.assign(machine, before);
        throw error;
      }
    }
    this.#live.set(machine.name, about);
  }

  #write(): void {
    writeSecret(this.#file, `${JSON.stringify({ machines: this.#kept }, null, 2)}\n`);
    this.#written = this.#now();
  }
}

/** Two names of one machine: a list with `Phone` and `phone` would only mislead. */
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The machines a router's file keeps: none without a file. One that can't be read is said, never written over. */
function readKept(file: string): Kept[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return [];
    throw error;
  }
  try {
    const { machines } = JSON.parse(text) as { machines: Kept[] };
    // A limit that can't be read is never none, and nor are labels, or a pause.
    const isKept = ({ name, key, projects, labels, most, paused }: Kept) =>
      MACHINE_NAME.test(name) &&
      /^[0-9a-f]{64}$/.test(key) &&
      (projects === undefined || isLimit(projects)) &&
      (labels === undefined || labelsProblem(labels) === undefined) &&
      (most === undefined || mostSlotsProblem(most) === undefined) &&
      (paused === undefined || paused === true);
    if (!machines.every(isKept)) throw new Error();
    // Each is found by its name: of two with one, a key could have the other's limit.
    if (new Set(machines.map(({ name }) => name.toLowerCase())).size < machines.length) throw new Error();
    // And of two with one id, each could see what the other pushed.
    const ids = machines.flatMap(({ id }) => (id === undefined ? [] : [id]));
    if (new Set(ids).size < ids.length || !ids.every((id) => typeof id === "string" && id !== "")) throw new Error();
    return machines;
  } catch {
    throw new Error(
      `\`${file}\` isn't the list of machines it was: remove it to start again (every runner joins again)`,
    );
  }
}

/** One machine of the list. What it runs is only said while it is connected. `said`: what its router's user says of it. */
export function viewOf(
  name: string,
  role: Role,
  { here = false, connected, seenAt }: { here?: boolean; connected: boolean; seenAt: number | null },
  about: (Known & Partial<About>) | null,
  said: Partial<Pick<MachineView, "mayPush" | "projects" | "labels" | "most" | "paused">> = {},
): MachineView {
  return {
    name,
    role,
    here,
    connected,
    seenAt,
    system: about?.system ?? null,
    arch: about?.arch ?? null,
    version: about?.version ?? null,
    slots: about?.slots ?? null,
    // Of the machine asked, only a runner looks: what isn't known isn't said to be no.
    containers: about === null || (here && about.containers === undefined) ? null : about.containers === true,
    ...(about?.standby === true ? { standby: true as const } : {}),
    used: connected ? (about?.used ?? null) : null,
    running: connected ? (about?.running ?? []) : [],
    ...{ mayPush: null, projects: null, labels: null, paused: false, most: null, ...said },
    upgrade: connected && about?.upgrade !== undefined ? { why: null, ...about.upgrade } : null,
  };
}

/** Whether version `a` is before `b`, by their numbers. */
export function isBefore(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.split(/[-+]/)[0]?.split(".").map(Number) ?? []) as [number[], number[]];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  return false;
}

/** The jobs a machine runs, in words. */
function doing({ running: [first, ...more], used }: MachineView): string {
  // A router tells a limited machine of no other project's jobs, only that its slots are in use.
  return first === undefined
    ? (used ?? 0) > 0
      ? "busy"
      : "idle"
    : `${title(first)}${more.length === 0 ? "" : ` and ${more.length} more`}`;
}

/** Which of a runner and its router to upgrade, and to what: both have one version, or the runner gets no job. */
export function olderOf(runner: string, router: string, it = "it"): string {
  return isBefore(runner, router) ? `${it} to ${router}` : `the router to ${runner}`;
}

/** How many jobs a machine with `slots` takes, in words. */
export function atOnce(slots: number): string {
  return slots === 0 ? "no job (its `slots` are 0)" : `${slots} job${slots === 1 ? "" : "s"} at a time`;
}

/** How a machine is, and what it does now or what it needs, for the table and the dashboard's page. */
export function machineStatus(machine: MachineView, router: MachineView | undefined, now: number): [string, string] {
  const { connected, seenAt, mayPush, here } = machine;
  const pushes = mayPush === true ? ", may push" : "";
  const rests = machine.paused ? (here ? `paused by ${router?.name ?? "its router"}` : "paused by you") : undefined;
  const first = rests === undefined ? "" : `${rests}, `;
  const is = machine === router ? "router" : here ? "runner" : "connected";
  if (!connected) {
    const off = seenAt === null ? "never connected" : `offline for ${ago(now - seenAt)}`;
    return [`${machine === router ? "router, " : ""}${first}${off}${pushes}`, "-"];
  }
  const theirs = router?.version ?? null;
  if (machine !== router && machine.version !== null && theirs !== null && machine.version !== theirs) {
    // One that upgrades itself, to that version: under way, or why not yet. (An agent from before says none.)
    const its = machine.upgrade?.to === theirs ? machine.upgrade : null;
    if (its !== null && its.why === null) return [`${first}upgrading itself${pushes}`, `to ${its.to}`];
    const why = its === null ? "" : ` (it couldn't by itself: ${its.why})`;
    return [`${first}needs upgrade${pushes}`, `${olderOf(machine.version, theirs, "").trim()}${why}`];
  }
  return [`${rests ?? is}${pushes}`, doing(machine)];
}

/** A machine's slots, in a few words: those in use, of those it has, and how many of them are used at most. */
export function slotsInUse({ slots, used, most }: MachineView): string {
  if (slots === null) return "-";
  const its = used === null ? `${slots}` : `${used} of ${slots}`;
  // (An agent from before it says none.)
  return (most ?? slots) >= slots ? its : `${its}, at most ${most}`;
}

/** What a machine may run, in a few words. */
export function mayRunText(projects: readonly string[] | null): string {
  if (projects === null) return "all";
  const names = repositoryNames(projects).map(printable);
  return names.length > 3 ? `${names.slice(0, 2).join(", ")} and ${names.length - 2} more` : names.join(", ") || "none";
}

/** The machines as a table: the rest of what is known of each is in `--json`. */
export function machinesText(view: MachinesView, now: number): string {
  const router = view.machines.find((m) => m.role.router);
  // Said once one of them has a limit. (An agent from before limits says none.)
  const limited = view.machines.some((m) => (m.projects ?? null) !== null);
  // The same of labels.
  const labelled = view.machines.some((m) => (m.labels ?? []).length > 0);
  const rows = view.machines.map((m) => {
    const [status, does] = machineStatus(m, router, now);
    const slots = slotsInUse(m);
    const may = limited ? [m === router ? "-" : mayRunText(m.projects ?? null)] : [];
    const has = labelled ? [(m.labels ?? []).join(", ") || "-"] : [];
    return [`${m.name}${m.here ? " (here)" : ""}`, status, slots, ...may, ...has, does];
  });
  const table = [
    ["NAME", "STATUS", "SLOTS", ...(limited ? ["MAY RUN"] : []), ...(labelled ? ["LABELS"] : []), "NOW"],
    ...rows,
  ];
  const widths = (table[0] as string[]).map((_, i) => Math.max(...table.map((row) => (row[i] as string).length)));
  return table
    .map(
      (row) =>
        `${row
          .map((cell, i) => cell.padEnd(widths[i] as number))
          .join("  ")
          .trimEnd()}\n`,
    )
    .join("");
}

/** Why a machine can't host its router's standby now; nothing when it can. */
export function whyNotHost({ name, connected, version, projects }: MachineView): string | undefined {
  if (!connected) return `${name} isn't connected now`;
  if (version !== VERSION)
    return `${name} has Towerline ${version ?? "of another version"}, and this machine ${VERSION}: both are to have the same`;
  if (projects != null)
    return `${name} may run only some projects, and a standby hears of all: \`towerline machines limit ${name} --off\` first`;
  return undefined;
}
