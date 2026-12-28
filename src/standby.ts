import { readFileSync } from "node:fs";
import { repoUrl } from "./codehost.ts";
import { type Config, limitsOf } from "./config.ts";
import { labelList, labelsProblem } from "./labels.ts";
import type { MachineView } from "./machines.ts";
import { isRemote } from "./pushes.ts";
import { MACHINE_NAME, SET_NAME } from "./routing.ts";
import { WATCHED } from "./watch.ts";

/*
 * A standby (docs/plan/standby.md): an agent that stands in for a router that is away. The router's machine, and the
 * others that run its jobs, are known to it and never there, so what only they may run waits for them.
 */

/** One of the user's machines, as the router says it: what a job is placed by. */
export interface Machine {
  name: string;
  system: string;
  arch: string;
  slots: number;
  /** Whether it can make a container for a job, as it last said. */
  containers: boolean;
  labels: string[];
}

/** Another machine of the router's: with the repositories whose jobs it may run, by their addresses, when not any. */
export interface OtherMachine extends Machine {
  projects: string[] | null;
  /** What the starter knows it by, when it asks a standby for jobs too (docs/plan/standby-machines.md): it is there then. */
  asks?: string;
  /** Whether it is given no new job, and how many of its slots at most are used: as its router's user says. */
  paused?: true;
  most?: number;
}

/** A repository whose branches the router watches. */
export interface Heard {
  project: string;
  /** Its address, as the router's jobs have it. */
  repo: string;
  /** Its settings' `watch:`: a branch's name or a pattern, and the set its new commits run, or `false`. */
  watch: Record<string, string | false>;
  /** The heads that the router dealt with, by branch, and the patterns it watches (`watched.json`). */
  heads: Record<string, string>;
}

/** What a standby knows of the router it stands in for: `standby.json` in its folder makes its agent one. */
export interface StandsFor extends Pick<Config, "most" | "size"> {
  /** `asks`: as one of the others', while the router has it route for it and runs jobs itself (docs/plan/cloud-router.md). */
  router: Machine & Pick<OtherMachine, "asks">;
  machines: OtherMachine[];
  /** The router's cloud targets: `most` and `size` are how it limits them, when it does. */
  targets: string[];
  repositories: Heard[];
}

/** How many machines, targets and repositories a router says at most, and of a repository, branches. */
const MOST_MACHINES = 100;
const MOST_TARGETS = 20;
const MOST_REPOSITORIES = 200;
const MOST_BRANCHES = 100_000;

/** A system or a processor, as a machine says its own. */
const A_KIND = /^[a-z0-9_]{1,20}$/;

export const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** One machine as it is said, checked, or what is wrong with it. */
export function parseMachine(value: unknown): Machine | string {
  if (!isObject(value)) return "a machine is said as an object";
  const { name, system, arch, slots, containers, labels } = value;
  if (typeof name !== "string" || !MACHINE_NAME.test(name)) return "a machine's `name` is letters, digits and `-`";
  if (![system, arch].every((word) => typeof word === "string" && A_KIND.test(word)))
    return `\`${name}\` says its \`system\` and its \`arch\``;
  if (!Number.isSafeInteger(slots) || (slots as number) < 0) return `\`${name}\` says its \`slots\`, 0 or more`;
  if (typeof containers !== "boolean") return `\`${name}\` says whether it makes \`containers\``;
  const wrong = labelsProblem(labels);
  if (wrong !== undefined) return `\`${name}\`: ${wrong}`;
  return {
    name,
    system: system as string,
    arch: arch as string,
    slots: slots as number,
    containers,
    labels: labelList(labels as string[]),
  };
}

/** A word as a file or a command's argument may have it: nothing a terminal would act on, and no option. */
const isWord = (value: unknown): value is string =>
  typeof value === "string" && /^[^-\s\u0000-\u001f\u007f-\u009f][^\u0000-\u001f\u007f-\u009f]{0,254}$/.test(value);

/** A branch as git may have it, whatever its name is: what is only compared with another. */
const isBranch = (name: string): boolean => /^[^\s\u0000-\u001f\u007f]{1,1000}$/.test(name);

/** One entry for each branch, so many at most, whose name and what is said of it are right; or nothing. */
function byBranch<T>(
  value: unknown,
  isName: (name: string) => boolean,
  is: (said: unknown) => said is T,
): Record<string, T> | undefined {
  if (!isObject(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length > MOST_BRANCHES || !entries.every(([branch, said]) => isName(branch) && is(said)))
    return undefined;
  return value as Record<string, T>;
}

const isSet = (said: unknown): said is string | false =>
  said === false || (typeof said === "string" && SET_NAME.test(said));
/** A commit's full id, or what the watcher keeps for a pattern (`WATCHED`). */
const isHead = (said: unknown): said is string =>
  typeof said === "string" && (said === WATCHED || /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(said));

/**
 * The heads of a repository's branches, as the watcher keeps them: any that git lets a remote have, as with a pattern
 * the watcher keeps them all.
 */
export const headsOf = (value: unknown): Record<string, string> | undefined => byBranch(value, isBranch, isHead);

/** One repository as the router says it, checked, or what is wrong with it. */
export function parseHeard(value: unknown): Heard | string {
  if (!isObject(value)) return "a repository is said as an object";
  const { project, repo } = value;
  if (!isWord(project)) return "a repository's `project` is its name";
  if (typeof repo !== "string" || !isRemote(repo)) return `\`${project}\`: its \`repo\` isn't an https or ssh address`;
  const watch = byBranch(value.watch, isWord, isSet);
  if (watch === undefined) return `\`${project}\`: \`watch\` says a set for each branch, or \`false\``;
  const heads = headsOf(value.heads);
  if (heads === undefined) return `\`${project}\`: \`heads\` says each branch's commit`;
  return { project, repo: repoUrl(repo), watch, heads };
}

/** Each of a list, checked by `parse`, `most` of them at most; or what is wrong with it. */
function each<T>(name: string, said: unknown, most: number, parse: (one: unknown) => T | string): T[] | string {
  if (!Array.isArray(said) || said.length > most) return `\`${name}\` is a list of ${most} at most`;
  const all: T[] = [];
  for (const one of said) {
    const parsed = parse(one);
    if (typeof parsed === "string") return `\`${name}\`: ${parsed}`;
    all.push(parsed);
  }
  return all;
}

/** What a starter knows a machine by, when it says one. */
const isAsks = (value: unknown): value is string | undefined =>
  value === undefined || (typeof value === "string" && /^[0-9a-f]{32}$/.test(value));

function parseOther(value: unknown): OtherMachine | string {
  const machine = parseMachine(value);
  if (typeof machine === "string") return machine;
  const { projects = null, asks, paused, most } = value as Record<string, unknown>;
  if (projects !== null && !(Array.isArray(projects) && projects.every((repo) => typeof repo === "string")))
    return `\`${machine.name}\`: \`projects\` is a list of repositories' addresses`;
  if (!isAsks(asks)) return `\`${machine.name}\`: \`asks\` is what its starter knows it by`;
  if (paused !== undefined && paused !== true) return `\`${machine.name}\`: \`paused\` is true, or not there`;
  if (most !== undefined && !(Number.isSafeInteger(most) && (most as number) >= 1))
    return `\`${machine.name}\`: \`most\` is a number of slots`;
  return {
    ...{ ...machine, projects },
    ...(asks === undefined ? {} : { asks }),
    ...(paused === undefined ? {} : { paused }),
    ...(most === undefined ? {} : { most: most as number }),
  };
}

/** What a router says of itself, its machines and its repositories, checked, or what is wrong with it. */
export function parseStandsFor(value: unknown): StandsFor | string {
  if (!isObject(value)) return "it isn't an object";
  const router = parseMachine(value.router);
  if (typeof router === "string") return `\`router\`: ${router}`;
  const { asks } = value.router as Record<string, unknown>;
  if (!isAsks(asks)) return "`router`: `asks` is what its starter knows it by";
  const machines = each("machines", value.machines, MOST_MACHINES, parseOther);
  if (typeof machines === "string") return machines;
  const repositories = each("repositories", value.repositories, MOST_REPOSITORIES, parseHeard);
  if (typeof repositories === "string") return repositories;
  const { targets } = value;
  const isTarget = (name: unknown) => typeof name === "string" && /^[a-z0-9-]{1,32}$/.test(name);
  if (!Array.isArray(targets) || targets.length > MOST_TARGETS || !targets.every(isTarget))
    return "`targets` is a list of cloud targets' names";
  return {
    router: { ...router, ...(asks === undefined ? {} : { asks }) },
    machines,
    targets: [...new Set(targets as string[])],
    ...limitsOf(value),
    repositories,
  };
}

/** Whom the agent of this folder stands in for (`Paths.standby`): no one, unless the file is there. Throws when it can't be read. */
export function readStandsFor(file: string): StandsFor | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return undefined;
    throw error;
  }
  let said: StandsFor | string;
  try {
    said = parseStandsFor(JSON.parse(text));
  } catch (error) {
    said = (error as Error).message;
  }
  if (typeof said === "string") throw new Error(`\`${file}\` doesn't say whom this standby stands in for: ${said}`);
  return said;
}

/** Machines of a router's as its own list has them, none of them there. */
export function machinesAway(machines: readonly OtherMachine[], version: string): MachineView[] {
  return machines.map(({ name, system, arch, slots, containers, labels, projects, paused = false, most = null }) => ({
    ...{ name, system, arch, slots, containers, labels, projects, version },
    role: { router: false, runner: true },
    here: false,
    connected: false,
    seenAt: null,
    used: null,
    running: [],
    ...{ mayPush: null, paused, most, upgrade: null },
  }));
}
