/**
 * Where a project's jobs may run and how, as `.towerline/towerline.yml` says (docs/plan/routing.md › Routing):
 * `defaults:` for every job, `jobs:` for one, keyed as `towerline run --job` names it (`ci/check`). Read here, checked
 * against the workflows there are (`routingProblems`), and resolved for one job (`jobRouting`): nothing here asks the
 * machine.
 */

import { noSuchSize, SIZE } from "./clouds.ts";
import type { KeyPlace } from "./keys.ts";
import { type HasLabels, labelList, labelsProblem, MOST_LABELS } from "./labels.ts";
import { badLock, type Job, lockList, locksByTarget, MAX_LOCKS } from "./model.ts";
import type { Machine } from "./standby.ts";

/** What the settings may say of a job. */
export interface JobSettings {
  /** The targets it may run on, in the order it prefers them: the queue gives it the first with room. */
  targets?: string[];
  /** How much of a target it takes (on `local`, its slots: with 0, none, and it waits for none). */
  weight?: number;
  /** Variables its steps (or its command) are given, over the workflow's and the job's. */
  env?: Record<string, string>;
  /** Steps of its workflow job left out, by their `id` or `name`. */
  skip?: string[];
  /** Whether its steps may run `sudo`. */
  sudo?: boolean;
  /** What it needs alone, as `--lock` names it: it starts only when no running job holds any of these. */
  locks?: string[];
  /** What the user's machine that runs it must have (docs/plan/labels.md): nothing to a cloud's. */
  labels?: string[];
  /** A one-command job's command: a job of the settings, not of a workflow. */
  run?: string;
  /**
   * What a one-command job may run on (`runs-on`): any of the systems it names, and of the processors, when it names
   * some. One that doesn't say, nor has labels of its own, may need this machine's own sign-ins or files, and runs
   * nowhere else.
   */
  runsOn?: string[];
  /**
   * Whether GitHub's machines run it for an outside pull request (`OUTSIDE`), whatever its targets. When it doesn't
   * say, they do if `github` is one of them. It never says where the project's own runs go.
   */
  outside?: boolean;
  /** What applies on one target only, by its name (`on: { local: { skip: [...] } }`): over what applies on all. */
  on?: Record<string, TargetSettings>;
  /** The size of its machine (`SIZE`): under `on:` alone, for a cloud whose machines have one to choose (`SIZED`). */
  size?: string;
  /** The container of its own it runs in on the user's machines. Without it, it runs in none. */
  container?: Container;
}

/** A job's container, as its settings say it. How it is kept apart from the machine is no one's to say. */
export interface Container {
  image: string;
  /** `false`: it reaches nothing, this machine neither. */
  network?: false;
  cpus?: number;
  /** In MiB. */
  memory?: number;
}

/** Whether a value is a job's container, as another part of Towerline says it. */
export function isContainer(value: unknown): value is Container {
  if (!isMapping(value)) return false;
  const { image, network, cpus, memory, ...rest } = value;
  const count = (n: unknown) => n === undefined || (Number.isSafeInteger(n) && (n as number) >= 1);
  return (
    Object.keys(rest).length === 0 &&
    isImage(image) &&
    (network === undefined || network === false) &&
    count(cpus) &&
    count(memory)
  );
}

/** An image's name, as the engines take it: never what they would take for an option. */
export function isImage(value: unknown): value is string {
  return typeof value === "string" && value.length <= 512 && /^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/.test(value);
}

/** The variable that tells a job's steps they run in a container. */
export const CONTAINER_VAR = "TOWERLINE_CONTAINER";

/** What the settings may say of a job on one target: its env, skipped steps and locks add, its `sudo` replaces. */
export type TargetSettings = Pick<JobSettings, "env" | "skip" | "sudo" | "locks" | "size">;

/** A project's routing: its defaults, each job's own, and its named sets of jobs. */
export interface Routing {
  defaults: Omit<JobSettings, "skip" | "run" | "runsOn" | "container" | "size">;
  jobs: Record<string, JobSettings>;
  /** Jobs run together by name (`towerline run --set pre-push`), in order. */
  sets: Record<string, string[]>;
  /**
   * The most of the project's jobs that run at once on a cloud target (`targets: { instabox: { max_jobs: 5 } }`), by
   * target: on each machine, and never more than the target itself runs.
   */
  maxJobs?: Record<string, number>;
}

/** How a set is named: a word, with `.`, `_` or `-` after its first letter or digit. */
export const SET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The setting that says whether outside pull requests run a job on GitHub's machines (docs/plan/github.md › Pull requests). */
export const OUTSIDE = "outside";

/** A job's routing, resolved: its own settings over the defaults, over Towerline's. */
export interface JobRouting {
  /** The target it was resolved for: steps see it as `TOWERLINE_TARGET`. */
  target: string;
  targets: string[];
  weight: number;
  env: Record<string, string>;
  skip: string[];
  sudo: boolean;
  /** The defaults' and its own, each once: held wherever it runs. */
  locks: string[];
  /** Those it needs on one of the queue's targets only (`on:`), by target, beside `locks`: none when it has none. */
  locksOn?: Record<string, string[]>;
  /** The size of the machine it asks for, by target: its own over the defaults'. None when it asks for none. */
  sizes?: Record<string, string>;
  /** The defaults' and its own, each once: all of them, on the one machine of the user's that runs it. */
  labels: string[];
  /** It has some of its own, which say what a command needs: it may leave this machine. The defaults' don't. */
  ownLabels?: true;
  /** What its settings, or the defaults, say of outside pull requests, when they do: never of a one-command job. */
  outside?: boolean;
  run?: string;
  runsOn?: string[];
  container?: Container;
  /** The most of the project's jobs that run at once on each of its targets that says (`Routing.maxJobs`). */
  maxJobs?: Record<string, number>;
}

/**
 * The target a job runs on when nothing says otherwise. In a project's settings it is any machine of the user's: this
 * one first, then those connected to it (`queueTargets`). In the queue it is this machine, and `machine` the others.
 */
export const LOCAL = "local";

/**
 * This machine and no other: what `--on here` says. A project's settings may still say it, and are told what to write
 * instead (`hereNotes`): a job says what it needs with `labels`.
 */
export const HERE = "here";

/** GitHub's machines (TOW-10). */
export const GITHUB = "github";

/** How many jobs run at once on GitHub's machines, unless their user says: what a GitHub Free account has. */
export const GITHUB_ROOM = 20;

/** Instabox's boxes (TOW-27). */
export const INSTABOX = "instabox";

/** Boat's boxes (TOW-34). */
export const BOAT = "boat";

/** Celesto's computers (TOW-54). */
export const CELESTO = "celesto";

/**
 * The user's other machines, those that run jobs for this one (TOW-41): there while this one listens for them. In a
 * project's settings, only them.
 */
export const MACHINE = "machine";

/** Whether a job takes no slot where it runs or waits: weight 0, on this machine. Anywhere else it counts as one. */
export function takesNoSlot({ weight }: Pick<Job, "weight">, target: string | null | undefined): boolean {
  return weight === 0 && target === LOCAL;
}

/** The names the settings have for the user's own machines. */
const OWN: readonly string[] = Object.freeze([HERE, LOCAL, MACHINE]);

/** Whether GitHub's machines run a job for an outside pull request, by its settings: they never run a command there. */
export function runsForOutside({ outside, targets, run }: Pick<JobRouting, "outside" | "targets" | "run">): boolean {
  return run === undefined && (outside ?? targets.includes(GITHUB));
}

/** Whether a job that lists only these runs on no machine but the user's, and may have run on this one. */
export function onlyOwn(targets: readonly string[]): boolean {
  return targets.every((name) => name === LOCAL || name === HERE);
}

/**
 * What a command may run on: in a container it has nothing of one machine's own, so any that makes one will do; and one
 * with labels of its own says with them what it needs, so any machine that has them will (none named).
 */
export function commandSystems({
  runsOn,
  container,
  ownLabels,
}: {
  runsOn?: string[];
  container?: unknown;
  ownLabels?: true;
}): string[] | undefined {
  return runsOn ?? (container !== undefined ? ["linux"] : ownLabels === true ? [] : undefined);
}

/**
 * The queue's targets for those a project's settings list. `local` is this machine, then the user's others when `others`
 * can run jobs; a list that names `machine` itself says where those come. `here` is this machine alone.
 */
export function queueTargets(targets: readonly string[], others = false): string[] {
  const both = others && !targets.includes(MACHINE);
  return [
    ...new Set(
      targets.flatMap((name) => (name === HERE ? [LOCAL] : name === LOCAL && both ? [LOCAL, MACHINE] : [name])),
    ),
  ];
}

/** Whether the user's other machines can run jobs now, as the agent says its targets: one was added, at least. */
export function othersRun(known: readonly KnownTarget[] | undefined): boolean {
  return known?.some((k) => k.name === MACHINE && k.unavailable === undefined) === true;
}

/**
 * Whether a block for `name` (`on:`) applies somewhere a job with these targets runs. This machine's always may: any job
 * can be sent here this once (`--on here`).
 */
function runsOnTarget(targets: readonly string[], name: string): boolean {
  if (targets.includes(name)) return true;
  if (name === LOCAL || name === HERE) return true;
  return OWN.includes(name) && targets.includes(LOCAL);
}

/** How a machine is named: letters, digits and `-`. */
export const MACHINE_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,31}$/;

/** Whether two names are one machine's: no two differ by their capitals alone. */
export const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** What `--on` says of one machine whatever it is called, a target's name too: what a job that is run again goes by. */
export const asMachine = (name: string): string => `${MACHINE}:${name}`;

/** Whether that is what a standby on Cloudflare is called where one on a machine has its name: no machine is called so. */
export const isCloudflare = (name: string): boolean => name.toLowerCase() === "cloudflare";

/**
 * Which of the user's machines ran a job of `machine`, by its name at the router; or the router itself, for one of `local` that its
 * standby gave it. Null for any other target.
 */
export function machineOf({ target, remote }: Pick<Job, "target" | "remote">): string | null {
  return target === MACHINE || target === LOCAL ? (remote?.id ?? null) : null;
}

/** The variable each provider's key is in, by name. */
export type KeyVars = Readonly<Record<string, string>>;

/**
 * Where a provider's API key is looked for, unless `config.json`'s `keys` names another variable: on a machine with no
 * browser to sign its CLI in. `github` has its own (`GH_TOKEN`, `GITHUB_TOKEN`).
 */
export const KEY_VARS: KeyVars = Object.freeze({
  [INSTABOX]: "CI_INSTABOX_KEY",
  [BOAT]: "CI_BOAT_KEY",
  [CELESTO]: "CI_CELESTO_KEY",
});

/** The cloud targets a machine may turn on (`src/targets.ts`). */
export const CLOUD_NAMES: readonly string[] = Object.freeze([GITHUB, INSTABOX, BOAT, CELESTO]);

/** The clouds whose machines have a size to choose (`Config.size`). */
export const SIZED: readonly string[] = Object.freeze([INSTABOX]);

/** The targets Towerline has: this machine, the user's others, and the cloud targets. */
export const TARGET_NAMES: readonly string[] = Object.freeze([LOCAL, MACHINE, ...CLOUD_NAMES]);

/**
 * A job's targets on an agent: those it has, and a name Towerline has no target of (a typo, which is refused as one).
 * A target Towerline has that this machine didn't turn on (`instabox` here, on another machine) is skipped while
 * another remains, so a project may list one that not every machine has: `skipped` says which.
 */
export function targetsHere(
  targets: readonly string[],
  here: readonly string[],
): { targets: string[]; skipped: string[] } {
  const skipped = targets.filter((name) => !here.includes(name) && TARGET_NAMES.includes(name));
  return { targets: targets.filter((name) => !skipped.includes(name)), skipped };
}

/** Why a job for one machine alone runs nowhere, with that one removed. */
export const aloneRemoved = (machine: string): string => `it was for ${machine} alone, which was removed`;

/** Why a job's targets leave none on this agent, or nothing: all of them Towerline's, none turned on here. */
export function noTargetHere(key: string, targets: readonly string[], here: readonly string[]): string | undefined {
  const { targets: left, skipped } = targetsHere(targets, here);
  if (left.length > 0 || skipped.length === 0) return undefined;
  const there = `there are: ${here.join(", ")}`;
  const listens = `\`${MACHINE}\` is on once this machine listens for others (\`towerline config set listen\`)`;
  const cloud = skipped.filter((name) => name !== MACHINE);
  if (cloud.length === 0) return `${key}: none of its targets is on this machine: ${listens}; ${there}`;
  const list = cloud.map((name) => `\`${name}\``).join(", ");
  return `${key}: none of its targets is on this machine: ${list} ${cloud.length === 1 ? "isn't" : "aren't"} turned on here (\`towerline config add targets ${cloud.join(",")}\`, unless TOWERLINE_TARGETS says its targets; ${there})${cloud.length === skipped.length ? "" : `; ${listens}`}`;
}

/**
 * The cloud targets an agent has, by name, each once: as its environment says (`TOWERLINE_TARGETS`, comma-separated,
 * empty for none), else its machine's `config.json` (`targets`), else `github`.
 */
export function cloudTargetNames(
  env: Readonly<Record<string, string | undefined>>,
  configured?: readonly string[],
): string[] {
  const said = env.TOWERLINE_TARGETS?.split(",") ?? configured ?? [GITHUB];
  return [...new Set(said.map((name) => name.trim()).filter((name) => name !== ""))];
}

/** The variable that tells a job's steps which target runs them (`local`, `github`), beside `TOWERLINE=1`. */
export const TARGET_VAR = "TOWERLINE_TARGET";

/**
 * What this machine is among the targets, when it is another's (`towerline pull-request run`, on GitHub's machine:
 * `github`): a job given a slot here is told that target (`TOWERLINE_TARGET`), and its settings there apply.
 */
export const HERE_VAR = "TOWERLINE_HERE";

/** How `towerline run --job` names a job: `<workflow>/<job>`, or a one-command job's `<group>/<name>`. */
export const JOB_KEY = /^[^/\s]+\/[^/\s]+$/;

const DEFAULT_KEYS = ["targets", "weight", "env", "sudo", "locks", "labels", OUTSIDE, "on"];
const JOB_KEYS = [...DEFAULT_KEYS, "skip", "run", "runs-on", "container"];

/** What a one-command job's `runs-on` may name. */
const RUNS_ON_SYSTEMS: readonly string[] = ["macos", "linux"];
const RUNS_ON: readonly string[] = [...RUNS_ON_SYSTEMS, "x64", "arm64"];

/** `defaults:`, `jobs:` and `sets:` as the settings give them, checked: the routing, or what is wrong, by key. */
export function parseRouting(defaults: unknown, jobs: unknown, sets?: unknown, targets?: unknown): Routing | string {
  const read = readJob("defaults", defaults, DEFAULT_KEYS);
  if (typeof read === "string") return read;
  const routing: Routing = { defaults: read, jobs: {}, sets: {} };
  const most = parseMaxJobs(targets);
  if (typeof most === "string") return most;
  if (Object.keys(most).length > 0) routing.maxJobs = most;
  if (sets !== undefined && sets !== null) {
    if (!isMapping(sets)) return "`sets:` maps a set's name (`pre-push`) to its jobs";
    for (const [name, keys] of Object.entries(sets)) {
      if (!SET_NAME.test(name))
        return `\`sets: ${name}\`: a set's name is a word (letters, digits, \`.\`, \`_\`, \`-\`)`;
      if (!isNames(keys) || keys.length === 0)
        return `\`sets: ${name}\` is a list of jobs (\`ci/check\`), at least one`;
      const bad = keys.find((key) => !JOB_KEY.test(key));
      if (bad !== undefined) return `\`sets: ${name}\`: \`${bad}\` isn't a job's name (\`<workflow>/<job>\`)`;
      if (new Set(keys).size !== keys.length) return `\`sets: ${name}\` lists a job twice`;
      routing.sets[name] = keys;
    }
  }
  // The defaults alone, as a workflow's job with no settings of its own has them.
  const over = overLocked(routing, "defaults");
  if (over !== undefined)
    return `\`defaults: on\`: with those every job needs anywhere, it names more than ${MAX_LOCKS} locks on \`${over}\``;
  if (jobs === undefined || jobs === null) jobs = {};
  if (!isMapping(jobs)) return "`jobs:` maps a job (`ci/check`) to its settings";
  for (const [key, given] of Object.entries(jobs)) {
    if (!JOB_KEY.test(key)) return `\`jobs: ${key}\`: a job is named \`<workflow>/<job>\` (\`ci/check\`)`;
    const job = readJob(`jobs: ${key}`, given, JOB_KEYS);
    if (typeof job === "string") return job;
    const steps = [job, ...Object.values(job.on ?? {})];
    if (job.run !== undefined && steps.some((s) => s.skip !== undefined || s.sudo !== undefined)) {
      return `\`jobs: ${key}\`: \`skip\` and \`sudo\` are for a workflow job's steps, and a \`run:\` job has none`;
    }
    if (job.run !== undefined && job.outside !== undefined) {
      return `\`jobs: ${key}: ${OUTSIDE}\` is for a workflow's job: a \`run:\` job runs on your own machines only`;
    }
    if (job.run === undefined && job.runsOn !== undefined) {
      return `\`jobs: ${key}: runs-on\` is for a \`run:\` job: a workflow job says its own, in its workflow`;
    }
    if (job.container !== undefined) {
      if (job.runsOn !== undefined && !job.runsOn.includes("linux")) {
        return `\`jobs: ${key}\`: a container runs Linux: its \`runs-on\` has no \`linux\``;
      }
      if (steps.some((s) => s.sudo === true)) {
        return `\`jobs: ${key}\`: a container has no \`sudo\`: what it would install goes in its image`;
      }
    }
    // The defaults' and its own together, as it is queued with them.
    if (lockList([...(read.locks ?? []), ...(job.locks ?? [])]).length > MAX_LOCKS)
      return `\`jobs: ${key}: locks\`: with the defaults', it names more than ${MAX_LOCKS} locks`;
    if (labelList([...(read.labels ?? []), ...(job.labels ?? [])]).length > MOST_LABELS)
      return `\`jobs: ${key}: labels\`: with the defaults', it names more than ${MOST_LABELS} labels`;
    // A block for a target the job never runs on is a typo (`locl`), not settings that never apply.
    const targets = job.targets ?? read.targets ?? [LOCAL];
    const places = job.run === undefined && (job.outside ?? read.outside) === true ? [...targets, GITHUB] : targets;
    const stray = Object.keys(job.on ?? {}).find((target) => !runsOnTarget(places, target));
    if (stray !== undefined)
      return `\`jobs: ${key}: on: ${stray}\`: the job doesn't run there (its targets: ${targets.join(", ")})`;
    routing.jobs[key] = job;
    const over = overLocked(routing, key);
    if (over !== undefined)
      return `\`jobs: ${key}: on\`: with those it needs anywhere, it names more than ${MAX_LOCKS} locks on \`${over}\``;
  }
  // The defaults' blocks: for a target some job runs on.
  const outside = [read, ...Object.values(routing.jobs)].some((j) => j.outside === true);
  const anywhere = [
    ...new Set([
      ...(read.targets ?? [LOCAL]),
      ...Object.values(routing.jobs).flatMap((j) => j.targets ?? []),
      ...(outside ? [GITHUB] : []),
    ]),
  ];
  const stray = Object.keys(read.on ?? {}).find((target) => !runsOnTarget(anywhere, target));
  if (stray !== undefined)
    return `\`defaults: on: ${stray}\`: no job runs there (their targets: ${anywhere.join(", ")})`;
  return routing;
}

/** The first target on which a job would need more locks than one may, those it needs anywhere among them. */
function overLocked(routing: Routing, key: string): string | undefined {
  const { locks, locksOn = {} } = jobRouting(routing, key);
  return Object.keys(locksOn).find((target) => locks.length + (locksOn[target]?.length ?? 0) > MAX_LOCKS);
}

function readJob(where: string, given: unknown, keys: readonly string[]): JobSettings | string {
  if (given === undefined || given === null) return {};
  if (!isMapping(given)) return `\`${where}\` maps ${keys.map((k) => `\`${k}\``).join(", ")} to their values`;
  const job: JobSettings = {};
  for (const [key, value] of Object.entries(given)) {
    const at = `\`${where}: ${key}\``;
    if (!keys.includes(key)) return `${at}: unknown key (${keys.map((k) => `\`${k}\``).join(", ")})`;
    if (key === "targets") {
      if (!isNames(value) || value.length === 0) return `${at} is a list of target names, at least one`;
      if (new Set(value).size !== value.length) return `${at} lists a target twice`;
      job.targets = value;
    } else if (key === "weight") {
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0)
        return `${at} is a whole number, 0 or more`;
      job.weight = value;
    } else if (key === "env") {
      if (!isMapping(value)) return `${at} maps a variable's name to its value`;
      const env: [string, string][] = [];
      for (const [name, said] of Object.entries(value)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return `${at}: \`${name}\` isn't a variable's name`;
        if (!["string", "number", "boolean"].includes(typeof said))
          return `${at}: \`${name}\` is a string, a number or true/false`;
        env.push([name, String(said)]);
      }
      // Made at once, each its own property: `__proto__` is a variable like any other.
      job.env = Object.fromEntries(env);
    } else if (key === "skip") {
      if (!isNames(value)) return `${at} is a list of steps, by their \`id\` or \`name\``;
      job.skip = value;
    } else if (key === "locks") {
      if (!isNames(value)) return `${at} is a list of locks (\`db\`, \`port:5432\`)`;
      if (new Set(value).size > MAX_LOCKS) return `${at} names at most ${MAX_LOCKS} locks`;
      const bad = value.map(badLock).find((why) => why !== undefined);
      if (bad !== undefined) return `${at}: ${bad}`;
      job.locks = lockList(value);
    } else if (key === "labels") {
      const wrong = labelsProblem(value);
      if (wrong !== undefined) return `${at}: ${wrong}`;
      job.labels = labelList(value as string[]);
    } else if (key === "runs-on") {
      const names = typeof value === "string" ? [value] : value;
      if (!isNames(names) || names.some((name) => !RUNS_ON.includes(name))) {
        return `${at} is what it may run on: ${RUNS_ON.map((n) => `\`${n}\``).join(", ")}, or a list of them`;
      }
      if (!names.some((name) => RUNS_ON_SYSTEMS.includes(name))) {
        return `${at} names a system too (${RUNS_ON_SYSTEMS.map((n) => `\`${n}\``).join(" or ")}), not a processor alone`;
      }
      job.runsOn = [...new Set(names)];
    } else if (key === "container") {
      const container = readContainer(at, value);
      if (typeof container === "string") return container;
      job.container = container;
    } else if (key === "size") {
      if (typeof value !== "string" || !SIZE.test(value))
        return `${at} is a number of processors and of GB of memory, such as \`8x16\``;
      job.size = value;
    } else if (key === "sudo" || key === OUTSIDE) {
      if (typeof value !== "boolean") return `${at} is true or false`;
      job[key] = value;
    } else if (key === "on") {
      // On one target: the keys that may differ there (env, skip, sudo, locks), each as above; never another `on`.
      const onKeys = ["env", ...(keys.includes("skip") ? ["skip"] : []), "sudo", "locks"];
      if (!isMapping(value)) return `${at} maps a target's name (\`local\`, \`github\`) to what applies there only`;
      const on: [string, TargetSettings][] = [];
      for (const [target, given] of Object.entries(value)) {
        const isSized = SIZED.includes(target);
        if (!isSized && isMapping(given) && Object.hasOwn(given, "size"))
          return `\`${where}: on: ${target}: size\`: only these have a size to choose: ${SIZED.join(", ")}`;
        const read = readJob(`${where}: on: ${target}`, given, isSized ? [...onKeys, "size"] : onKeys);
        if (typeof read === "string") return read;
        on.push([target, read]);
      }
      job.on = Object.fromEntries(on);
    } else {
      if (typeof value !== "string" || value.trim() === "") return `${at} is a command`;
      job.run = value;
    }
  }
  return job;
}

/** `container:` as the settings give it: an image, or a mapping with one; or what is wrong. */
function readContainer(at: string, value: unknown): Container | string {
  const said = isMapping(value) ? value : { image: value };
  const { image, network, cpus, memory, ...rest } = said;
  const unknown = Object.keys(rest)[0];
  if (unknown !== undefined) return `${at}: unknown key \`${unknown}\` (\`image\`, \`network\`, \`cpus\`, \`memory\`)`;
  if (!isImage(image)) return `${at} is an image (\`node:24-bookworm\`), or a mapping with an \`image\``;
  const container: Container = { image };
  if (network !== undefined) {
    if (typeof network !== "boolean") return `${at}: \`network\` is true or false`;
    if (!network) container.network = false;
  }
  if (cpus !== undefined) {
    if (typeof cpus !== "number" || !Number.isInteger(cpus) || cpus < 1)
      return `${at}: \`cpus\` is a whole number, at least 1`;
    container.cpus = cpus;
  }
  if (memory !== undefined) {
    const [, count, unit] = /^(\d{1,7})([mg])b?$/i.exec(String(memory)) ?? [];
    const size = Number(count) * (unit?.toLowerCase() === "g" ? 1024 : 1);
    if (!(size >= 256)) return `${at}: \`memory\` is a size, at least 256m: \`512m\`, \`8g\``;
    container.memory = size;
  }
  return container;
}

/**
 * A job's routing on a target (this machine's unless said): its own settings over the defaults, over Towerline's
 * (`local`, weight 1). What `on:` says for that target goes over what applies on all: the env and the steps to skip
 * add, `sudo` replaces. `sudo` is allowed by default where a job is given a fresh machine, thrown away after it: not on
 * this machine, nor on the user's others.
 */
/** `targets:` as the settings give it: a cloud target to its settings (`max_jobs`), checked; or what is wrong. */
function parseMaxJobs(targets: unknown): Record<string, number> | string {
  if (targets === undefined || targets === null) return {};
  if (!isMapping(targets)) return "`targets:` maps a target (`instabox`) to its settings (`{ max_jobs: 5 }`)";
  const most: [string, number][] = [];
  for (const [name, said] of Object.entries(targets)) {
    if (name === LOCAL || name === HERE)
      return `\`targets: ${name}\`: this machine's room is its own (\`slots\` in config.json), not the project's`;
    if (!TARGET_NAMES.includes(name)) {
      return `\`targets: ${name}\`: Towerline has no other target called \`${name}\` (${TARGET_NAMES.filter((t) => t !== LOCAL).join(", ")})`;
    }
    if (!isMapping(said)) return `\`targets: ${name}\` is a mapping of settings (\`{ max_jobs: 5 }\`)`;
    const { max_jobs, ...rest } = said;
    const unknown = Object.keys(rest)[0];
    if (unknown !== undefined) return `\`targets: ${name}\`: unknown key \`${unknown}\` (\`max_jobs\`)`;
    if (max_jobs === undefined) continue;
    if (typeof max_jobs !== "number" || !Number.isInteger(max_jobs) || max_jobs < 1) {
      return `\`targets: ${name}: max_jobs\` is a whole number, at least 1`;
    }
    most.push([name, max_jobs]);
  }
  return Object.fromEntries(most);
}

/** The project's most jobs at once on each of these targets that says. */
function maxJobsOf(routing: Routing, targets: readonly string[]): { maxJobs?: Record<string, number> } {
  // The others', for any job: `local` may mean them, and `--on machine` sends one there this once.
  const most = [...new Set([...targets, MACHINE])].flatMap((t) =>
    routing.maxJobs !== undefined && Object.hasOwn(routing.maxJobs, t)
      ? [[t, routing.maxJobs[t] as number] as const]
      : [],
  );
  return most.length === 0 ? {} : { maxJobs: Object.fromEntries(most) };
}

export function jobRouting(routing: Routing, key: string, target: string = LOCAL): JobRouting {
  const own = routing.jobs[key] ?? {};
  const { defaults } = routing;
  // What `local` says holds on all of the user's machines; what `here` or `machine` says goes over it there.
  const there = (on: JobSettings["on"], at = target): TargetSettings => {
    const narrower = at === LOCAL ? HERE : at;
    const [wide, narrow] = [at === MACHINE || at === LOCAL ? on?.[LOCAL] : undefined, on?.[narrower]];
    return {
      env: { ...wide?.env, ...narrow?.env },
      skip: [...(wide?.skip ?? []), ...(narrow?.skip ?? [])],
      locks: [...(wide?.locks ?? []), ...(narrow?.locks ?? [])],
      ...(narrow?.sudo === undefined && wide?.sudo === undefined
        ? {}
        : { sudo: narrow?.sudo ?? (wide?.sudo as boolean) }),
    };
  };
  const [ownThere, defaultsThere] = [there(own.on), there(defaults.on)];
  const outside = own.outside ?? defaults.outside;
  const locks = lockList([...(defaults.locks ?? []), ...(own.locks ?? [])]);
  // For each of the queue's targets, as the job is queued before one is chosen.
  const named = [LOCAL, MACHINE, ...Object.keys({ ...defaults.on, ...own.on })].filter((name) => name !== HERE);
  const locksOn = locksByTarget(
    Object.fromEntries(
      named.map((at) => [
        at,
        [...(there(defaults.on, at).locks ?? []), ...(there(own.on, at).locks ?? [])].filter((l) => !locks.includes(l)),
      ]),
    ),
  );
  const sizes = Object.fromEntries(
    SIZED.flatMap((name) => {
      // A command never runs on a cloud.
      const size = own.run === undefined ? (own.on?.[name]?.size ?? defaults.on?.[name]?.size) : undefined;
      return size === undefined ? [] : [[name, size]];
    }),
  );
  return {
    target,
    targets: own.targets ?? defaults.targets ?? [LOCAL],
    weight: own.weight ?? defaults.weight ?? 1,
    env: { ...defaults.env, ...defaultsThere.env, ...own.env, ...ownThere.env },
    skip: [...(own.skip ?? []), ...(ownThere.skip ?? [])],
    sudo: ownThere.sudo ?? own.sudo ?? defaultsThere.sudo ?? defaults.sudo ?? (target !== LOCAL && target !== MACHINE),
    locks,
    ...(Object.keys(locksOn).length === 0 ? {} : { locksOn }),
    ...(Object.keys(sizes).length === 0 ? {} : { sizes }),
    labels: labelList([...(defaults.labels ?? []), ...(own.labels ?? [])]),
    ...((own.labels ?? []).length === 0 ? {} : { ownLabels: true as const }),
    ...(outside === undefined || own.run !== undefined ? {} : { outside }),
    ...(own.run === undefined ? {} : { run: own.run }),
    ...(own.runsOn === undefined ? {} : { runsOn: own.runsOn }),
    ...(own.container === undefined ? {} : { container: own.container }),
    ...maxJobsOf(routing, own.targets ?? defaults.targets ?? [LOCAL]),
  };
}

/**
 * A target as the agent says it: its name, its slots when it has them (`local`; of `machine`, the most one has), and the
 * systems it runs (`linux`, `macos`: `SYSTEMS`), when it says (an agent before 0.9.0 doesn't: then any).
 */
export interface KnownTarget {
  name: string;
  slots?: number;
  systems?: string[];
  /** Whether a machine of `machine` can make a container for a job now: only when one can. */
  containers?: true;
  /** The labels this machine has (`local`), or each machine of `machine`: when the agent says (since 0.32.0). */
  labels?: string[];
  machines?: HasLabels[];
  /** For `local` on a standby, the router's own machine, which that stands for: it is away, and its jobs wait for it. */
  away?: Pick<Machine, "name" | "system" | "arch" | "containers">;
  /** Why it can't run jobs now, when it can't (its login is missing). */
  unavailable?: string;
  /**
   * Why it takes no job for now, when it refused one, and when it is asked again (in ms since 1970): jobs wait for it.
   * With `repo`, no job of that repository: one for each it is so for.
   */
  full?: { why: string; again: number; repo?: string }[];
  /** How many jobs a target that runs them itself runs at once: its provider's limit, or the user's when that is fewer. */
  room?: number;
  /** The user's own limit, when they gave one, and its provider's, when it is known. */
  most?: number;
  plan?: number;
  /** The sizes its machines may have there, its provider's own first, and the one the user chose (`4x8`). */
  sizes?: string[];
  size?: string;
  /** Where its provider's key is, and whether the agent has it (else it uses its CLI's own sign-in). */
  key?: KeyPlace;
}

/** Why a target takes no job now, in words, and when it is asked again: "takes no job now: …; asked again in 30 s" ("now", as it is). */
export function fullText({ why, again, repo }: { why: string; again: number; repo?: string }, now: number): string {
  const s = Math.max(1, Math.round((again - now) / 1000));
  const when = again <= now ? "now" : `in ${s < 90 ? `${s} s` : `${Math.round(s / 60)} min`}`;
  return `takes no job${repo === undefined ? "" : ` of ${repo}`} now: ${why}; asked again ${when}`;
}

/** Of the sizes a job asks for, those on these targets: none is asked of one it doesn't run on. */
export function sizesOn({ sizes = {} }: Pick<JobRouting, "sizes">, targets: readonly string[]): Record<string, string> {
  return Object.fromEntries(Object.entries(sizes).filter(([name]) => targets.includes(name)));
}

/** Why a job can't run on a cloud: it asks for a size that its plan doesn't have, as far as the agent says those. */
export function sizeMissing(
  { sizes }: Pick<JobRouting, "sizes">,
  target: string,
  known: readonly KnownTarget[] | undefined,
): string | undefined {
  const size = sizes?.[target];
  return size === undefined ? undefined : noSuchSize(size, known?.find((k) => k.name === target)?.sizes);
}

/**
 * What the project's settings ask that a target doesn't give: a `max_jobs` over how many jobs it runs at once. Said,
 * not refused: the target's own limit is the one that holds.
 */
export function roomNotes(
  maxJobs: Readonly<Record<string, number>> | undefined,
  known: readonly KnownTarget[],
): string[] {
  return Object.entries(maxJobs ?? {}).flatMap(([name, most]) => {
    const room = known.find((k) => k.name === name)?.room;
    return room !== undefined && most > room
      ? [`\`targets: ${name}: max_jobs\` is ${most}, but \`${name}\` runs ${room} at a time here: ${room} it is`]
      : [];
  });
}

/**
 * What the settings still say with `here`, and what to write in its place, as a later version refuses it
 * (docs/plan/labels.md › `here` in the settings). Of the whole file, whichever of its jobs run: it is refused whole then.
 */
export function hereNotes({ defaults, jobs }: Pick<Routing, "defaults" | "jobs">): string[] {
  const all: [string, JobSettings][] = [["defaults", defaults], ...Object.entries(jobs)];
  const where = (says: (job: JobSettings) => boolean) =>
    all.flatMap(([key, job]) => (says(job) ? [`\`${key}\``] : [])).join(", ");
  const targets = where((job) => job.targets?.includes(HERE) === true);
  const on = where((job) => Object.hasOwn(job.on ?? {}, HERE));
  const goes = "stops working in a later version";
  return [
    ...(targets === ""
      ? []
      : [
          `\`here\` in \`targets\` ${goes} (${targets}): write \`local\`, and \`labels\` when not every machine of yours can run it (\`towerline machines label\` gives a machine its labels)`,
        ]),
    ...(on === "" ? [] : [`\`on: here\` ${goes} (${on}): write \`on: local\`, which holds on each of your machines`]),
  ];
}

/**
 * The agent's targets as they are told here: one with no sign-in whose key is set in this environment (`env`) but not
 * in the agent's, which started without it, says so, and how it gets it.
 */
export function keysHere(
  known: readonly KnownTarget[],
  env: Readonly<Record<string, string | undefined>>,
  service: string | undefined,
): KnownTarget[] {
  return known.map((t) => {
    if (t.unavailable === undefined || t.key === undefined || t.key.set || !env[t.key.variable]?.trim()) return t;
    const how =
      service !== undefined
        ? `${service} starts the agent, without it: \`towerline keys set ${t.name}\` saves it here`
        : "the agent started without it: `towerline agent restart` gives it";
    return { ...t, unavailable: `${t.unavailable} (\`${t.key.variable}\` is set here, but ${how})` };
  });
}

/**
 * What a run says of a job's targets that can't run jobs now, while another takes it: it goes on there, and why not
 * on the one its settings list. (One this machine didn't turn on isn't said: it was never to run there. Nor is a
 * machine with no slots, which runs no job by its own settings.)
 */
export function awayNotes(asked: readonly string[], known: readonly KnownTarget[]): string[] {
  const here = asked.flatMap((name) => known.find((k) => k.name === name) ?? []);
  if (here.every((k) => k.unavailable !== undefined)) return [];
  return here.flatMap((k) =>
    k.unavailable === undefined || k.name === LOCAL
      ? []
      : [`warning: \`${k.name}\` is passed over: it can't run jobs now: ${k.unavailable}`],
  );
}

/**
 * Why a job can't be queued where its routing puts it, given the targets there are: a target none is called, or a
 * weight none of its targets can take. Nothing when it can. Asked before any job of a run is queued, so a run never
 * stops halfway for it.
 */
export function placementProblem(
  key: string,
  asked: readonly string[],
  weight: number,
  known: readonly KnownTarget[],
): string | undefined {
  const here = known.map((k) => k.name);
  const none = noTargetHere(key, asked, here);
  if (none !== undefined) return none;
  // A target this machine didn't turn on is skipped: the job goes to the others.
  const { targets } = targetsHere(asked, here);
  const missing = targets.find((name) => !known.some((k) => k.name === name));
  if (missing !== undefined) {
    return `${key}: no target is called \`${missing}\` (there are: ${known.map((k) => k.name).join(", ")})`;
  }
  // None of them can run jobs now: the first says why, one elsewhere before a machine that runs none by its settings.
  const away = targets.map((name) => known.find((k) => k.name === name)?.unavailable);
  if (away.every((why) => why !== undefined)) {
    const first = Math.max(
      0,
      targets.findIndex((name) => name !== LOCAL),
    );
    return `${key}: \`${targets[first]}\` can't run jobs now: ${away[first]}`;
  }
  // Of those that can: one takes it.
  const able = targets.filter((_, i) => away[i] === undefined);
  const room = able.map((name) => known.find((k) => k.name === name)?.slots);
  if (room.some((slots) => slots === undefined || weight <= slots)) return undefined;
  return `${key}: its weight, ${weight}, is more than any of its targets takes (${able.map((t, i) => `${t === MACHINE ? "another of your machines" : t}: ${room[i]} slots`).join(", ")})`;
}

/** A workflow job, as the routing is checked against it: its key, and its steps' ids and names. */
export interface KnownJob {
  key: string;
  file: string;
  steps: string[];
}

/**
 * What is wrong in the routing, given the workflow jobs there are: a key that names none (unless it is a `run:` job),
 * a `run:` job named as a workflow job, a step to skip that its job doesn't have. So renaming a job or a step can't
 * silently drop its settings. Workflows that can't be read (`broken`) aren't checked against.
 */
export function routingProblems(
  routing: Routing,
  known: readonly KnownJob[],
  broken: readonly string[] = [],
): string[] {
  const problems: string[] = [];
  for (const [name, keys] of Object.entries(routing.sets)) {
    for (const key of keys) {
      const workflow = key.slice(0, key.indexOf("/"));
      const named =
        known.some((k) => k.key === key) || routing.jobs[key]?.run !== undefined || broken.includes(workflow);
      if (!named) problems.push(`\`sets: ${name}\`: \`${key}\` names no job (\`towerline jobs\` lists them)`);
    }
  }
  for (const [key, job] of Object.entries(routing.jobs)) {
    const workflow = key.slice(0, key.indexOf("/"));
    const found = known.find((k) => k.key === key);
    if (job.run !== undefined) {
      if (found !== undefined) problems.push(`\`jobs: ${key}\` has \`run:\`, but ${found.file} has a job \`${key}\``);
      continue;
    }
    if (broken.includes(workflow)) continue;
    if (found === undefined) {
      problems.push(`\`jobs: ${key}\` names no job of .towerline/workflows (\`towerline jobs\` lists them)`);
      continue;
    }
    for (const step of job.skip ?? []) {
      if (!found.steps.includes(step))
        problems.push(`\`jobs: ${key}: skip\`: ${found.file}'s \`${key}\` has no step \`${step}\``);
    }
    for (const [target, there] of Object.entries(job.on ?? {})) {
      for (const step of there.skip ?? []) {
        if (!found.steps.includes(step))
          problems.push(`\`jobs: ${key}: on: ${target}: skip\`: ${found.file}'s \`${key}\` has no step \`${step}\``);
      }
    }
  }
  return problems;
}

/** Whether a step is left out by `skip`: named by its `id` or its `name`. */
export function skipped(
  skip: readonly string[],
  step: { id?: string | undefined; name?: string | undefined },
): boolean {
  return (step.id !== undefined && skip.includes(step.id)) || (step.name !== undefined && skip.includes(step.name));
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNames(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string" && v.trim() !== "");
}
