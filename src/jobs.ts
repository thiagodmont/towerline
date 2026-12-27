import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { ACTIONS, type ActionUse } from "./actions.ts";
import type { AgentInfo, CommitHere } from "./api.ts";
import { gitWith, lock } from "./checkout.ts";
import type { Io } from "./cli.ts";
import { AgentClient, ensureAgent } from "./client.ts";
import { type Given, type RunHow, TELL_MS, Telling } from "./coming.ts";
import { type Config, readConfig } from "./config.ts";
import { type ContainSpec, noContainers } from "./container.ts";
import {
  condition,
  ExpressionFailure,
  evaluate,
  type Scope,
  type Status,
  text,
  truthy,
  type Value,
  valueOf,
} from "./expressions.ts";
import { type HasLabels, labelsNamed, lacking, noneHas } from "./labels.ts";
import { readRouter } from "./link.ts";
import { type Again, type Job, lockList, locksAt, MAX_LOCKS, systemsOf, weightAway } from "./model.ts";
import { folder, paths } from "./paths.ts";
import { sayOutside } from "./pulls.ts";
import { NO_SLOTS } from "./role.ts";
import {
  awayNotes,
  type Container,
  cloudTargetNames,
  GITHUB,
  HERE,
  HERE_VAR,
  type JobRouting,
  jobRouting,
  type KnownTarget,
  keysHere,
  LOCAL,
  MACHINE,
  onlyOwn,
  othersRun,
  placementProblem,
  queueTargets,
  roomNotes,
  routingProblems,
  runsForOutside,
  TARGET_NAMES,
} from "./routing.ts";
import {
  type Background,
  type BackgroundJob,
  hasChanges,
  isPushed,
  madeFor,
  type Options,
  projectOf,
  RUN_EXIT,
  runHere,
  type Stopped,
} from "./run.ts";
import { serviceOf, starter } from "./service.ts";
import {
  commitFiles,
  isPattern,
  NO_SETTINGS,
  readSettings,
  SETTINGS_FILE,
  type Settings,
  treeFiles,
} from "./settings.ts";
import type { JobResult, StepsSpec } from "./steps.ts";
import type { StopSignal, System } from "./system.ts";
import { cloudTargetKind } from "./targets.ts";
import { Before, type EndedBefore, holdOf, letGo } from "./unfinished.ts";
import {
  blockersOn,
  type Entry,
  entriesHere,
  entryKey,
  entryName,
  field,
  MatrixFailure,
  matrixOf,
  plan,
  readWorkflows,
  repoRoot,
  runsOnSystems,
  stepNames,
  suits,
  systemsNamed,
  toolsOf,
  WORKFLOWS_DIR,
  type Workflow,
  type WorkflowJob,
} from "./workflows.ts";

/**
 * Where a project's jobs come from (docs/plan/workflows.md › Workflow jobs): its workflows in `.towerline/workflows`
 * first; one-command jobs from its settings next. Each source lists its jobs, with what keeps each from running here.
 */
export interface JobSource {
  /** The jobs, with what keeps each from running on `target` (this machine, unless said). */
  read(root: string, target?: string): { jobs: ProjectJob[]; problems: string[] };
}

/** A job a project has, as `towerline jobs` lists it. */
export interface ProjectJob {
  /** How `towerline run --job` names it. */
  key: string;
  /** Where it is written: a workflow's file. */
  file: string;
  title?: string;
  needs: string[];
  /** Why it can't run here, by name; none when it can. */
  blockers: string[];
  /** What it does here that GitHub wouldn't. */
  notes: string[];
  /** Where it may run, in the order it prefers them (towerline.yml), how much of a target it takes, and its locks. */
  targets: string[];
  weight: number;
  locks: string[];
  /** Those it needs on one of the queue's targets only, by target, when it has some. */
  locksOn?: Record<string, string[]>;
  /** What the user's machine that runs it must have. */
  labels: string[];
  /** Some of them are its own, and let a command leave this machine: not in `--json`. */
  ownLabels?: true;
  /** This machine doesn't have them all, and another of its places takes it: not in `--json` either (`runsHere`). */
  unlabelled?: true;
  /** What `local` is, when it isn't this machine (`localAs`): not in `--json`. */
  local?: Required<Pick<System, "platform" | "arch">>;
  /** Whether GitHub's machines run it for an outside pull request, when the dispatcher is started for those. */
  outside: boolean;
  /** Its settings say it themselves (`outside:`), rather than its targets: not in `--json`. */
  outsideSaid?: true;
  /** Why they don't, though its settings let them: not in `--json` either. */
  outsideWhy?: string;
  /** A one-command job's command, and what it may run on, when it says. */
  run?: string;
  runsOn?: string[];
  /** The image of the container it runs in on the user's machines, when it asks for one. */
  container?: string;
  /** This machine can't make that one now, and another of its places takes it: not in `--json`, whose `runsHere` says it. */
  uncontained?: true;
  /** What keeps a workflow's job from its places, by target, when it isn't for all what keeps it from here. */
  barred?: Record<string, string[]>;
  /** It can't run here, and another of its places takes it: a run doesn't refuse it. Neither is in `--json`. */
  elsewhere?: true;
  /** The workflow's job it is, when it asks for a container, whose entries' `runs-on` say where: not in `--json` either. */
  job?: WorkflowJob;
}

/** The first source: the workflows in `.towerline/workflows`, read with GitHub's own parser. */
export const workflowSource: JobSource = {
  read(root, target) {
    const settings = readSettings(root);
    if (typeof settings === "string") return { jobs: [], problems: [settings] };
    const workflows = readWorkflows(root, settings, undefined, target);
    return {
      jobs: workflows.flatMap((w) => w.jobs.map((job) => projectJob(job, settings))),
      problems: [
        ...workflows.flatMap((w) => w.errors.map((e) => `${w.file}: ${e}`)),
        ...settingsProblems(settings, workflows),
      ],
    };
  },
};

/** The second source: one-command jobs, which `.towerline/towerline.yml` names with a `run:`. */
export const settingsSource: JobSource = {
  read(root) {
    const settings = readSettings(root);
    if (typeof settings === "string") return { jobs: [], problems: [] };
    return {
      jobs: Object.entries(settings.routing.jobs).flatMap(([key, job]) => {
        if (job.run === undefined) return [];
        const routing = jobRouting(settings.routing, key);
        return [
          {
            key,
            file: SETTINGS_FILE,
            needs: [],
            blockers: [],
            notes: [],
            ...placement(routing),
            run: job.run,
            ...(job.runsOn === undefined ? {} : { runsOn: job.runsOn }),
          },
        ];
      }),
      problems: [],
    };
  },
};

/** What is wrong in the settings' `jobs:`, given the workflows there are (`routingProblems`), each said with the file. */
export function settingsProblems(settings: Settings, workflows: readonly Workflow[]): string[] {
  const known = workflows.flatMap((w) => w.jobs.map((job) => ({ key: job.key, file: w.file, steps: stepNames(job) })));
  const broken = workflows.filter((w) => w.errors.length > 0).map((w) => w.name);
  return routingProblems(settings.routing, known, broken).map((problem) => `${SETTINGS_FILE}: ${problem}`);
}

function placement(
  routing: JobRouting,
): Pick<
  ProjectJob,
  "targets" | "weight" | "locks" | "locksOn" | "labels" | "ownLabels" | "outside" | "outsideSaid" | "container"
> {
  const { targets, weight, locks, locksOn, labels, ownLabels, outside, container } = routing;
  return {
    targets,
    weight,
    locks,
    ...(locksOn === undefined ? {} : { locksOn }),
    labels,
    ...(ownLabels === undefined ? {} : { ownLabels }),
    outside: runsForOutside(routing),
    ...(outside === undefined ? {} : { outsideSaid: true as const }),
    ...(container === undefined ? {} : { container: container.image }),
  };
}

/**
 * The container a job runs in on the user's machines: `--container`'s image this once, else its settings'. The settings
 * give it none on GitHub's machines (what runs a pull request there says so), which are the job's own already.
 */
function containerOf(options: Options, routing: JobRouting, sys: System): Container | undefined {
  if (options.container !== undefined) return { ...routing.container, image: options.container };
  return sys.env[HERE_VAR] === GITHUB && sys.env.GITHUB_ACTIONS === "true" ? undefined : routing.container;
}

/**
 * The labels a job needs of the machine that runs it: none in the run of an outside pull request, on GitHub's machine,
 * which no one labels.
 */
function labelsNeeded({ labels }: Pick<JobRouting, "labels">, { env }: Pick<System, "env">): string[] {
  return env[HERE_VAR] ? [] : labels;
}

/** Whether this machine has these labels, as far as its agent says. */
function hereHas(labels: readonly string[], known: readonly KnownTarget[] | undefined): boolean {
  return lacking(labels, known?.find((k) => k.name === LOCAL)?.labels ?? labels).length === 0;
}

/** Whether one of the user's other machines has all of these labels, and `runs` the job, as far as the agent says. */
function otherHas(
  labels: readonly string[],
  known: readonly KnownTarget[] | undefined,
  runs: (system: string) => boolean = () => true,
): boolean {
  if (known === undefined) return true;
  const others = known.find((k) => k.name === MACHINE);
  if (others === undefined) return false;
  const has = (its: HasLabels) => runs(its.system) && lacking(labels, its.labels).length === 0;
  return others.machines === undefined || others.machines.some(has);
}

/**
 * The places of a job that takes no turn on this machine, which doesn't have its labels (`Planned.away`): the others, when
 * one of them may take it. Were this one still among them, it could start beside a job of its run in the working tree,
 * once this machine is given those labels.
 */
function placesAway(places: string[], labels: readonly string[], known: readonly KnownTarget[] | undefined): string[] {
  const others = places.filter((name) => name !== LOCAL);
  return others.some((name) => name !== MACHINE || otherHas(labels, known)) ? others : places;
}

/** The agent's targets as a job with these labels finds them: of the user's other machines, those that have them, if any. */
function knownWith(labels: readonly string[], known: readonly KnownTarget[] | undefined) {
  if (labels.length === 0) return known;
  return known?.map((k) => {
    const having = (k.machines ?? []).filter((its) => lacking(labels, its.labels).length === 0);
    return having.length === 0 ? k : { ...k, systems: [...new Set(having.map((its) => its.system))].sort() };
  });
}

/** The system a job of the settings runs on here: a container's is Linux, whatever this machine's is. */
export function platformOf(key: string, settings: Settings, options: Options, sys: System): string {
  return containerOf(options, jobRouting(settings.routing, key), sys) === undefined ? sys.platform : "linux";
}

/**
 * The machine that `local` is, for the jobs of a run: this one, or on a standby the router's own, whose system and
 * processor say which jobs it may run (docs/plan/standby.md › What it runs).
 */
export function localAs(sys: System, known: readonly KnownTarget[] | undefined): System {
  const away = known?.find((k) => k.name === LOCAL)?.away;
  if (away === undefined) return sys;
  return { ...sys, platform: away.system === "macos" ? "darwin" : away.system, arch: away.arch };
}

/**
 * Of a job's places, those that give it the container it asks for: this machine when it can make one now, and the
 * clouds, whose machines are the job's own already. Never this machine without it: with no place left, why.
 */
async function containerPlaces(
  key: string,
  places: readonly string[],
  options: Pick<Options, "container">,
  known: readonly KnownTarget[] | undefined,
  sys: System,
): Promise<{ places: string[]; why?: string } | string> {
  const own: string[] = places.filter((name) => name === LOCAL || name === MACHINE);
  if (own.length === 0 && options.container !== undefined)
    return `${key}: \`--container\` is for your own machines, and it goes to ${places.join(", ")}`;
  // An agent from before containers doesn't say its machines can make one: they get no such job.
  const theirs = known?.some((k) => k.name === MACHINE && k.containers === true) === true;
  const here = own.includes(LOCAL) ? await noContainersOn(sys, known) : undefined;
  const able = places.filter((name) => (name === LOCAL ? here === undefined : name !== MACHINE || theirs));
  const why = here ?? (own.includes(MACHINE) && !theirs ? "none of your other machines can make one now" : undefined);
  if (able.length === 0) return `${key} needs a container, and ${why}: it never runs without`;
  return { places: able, ...(here === undefined ? {} : { why: here }) };
}

/** Why `local` can make no container for a job, or nothing when it can: a router that is away, as it said last. */
async function noContainersOn(sys: System, known: readonly KnownTarget[] | undefined): Promise<string | undefined> {
  const away = known?.find((k) => k.name === LOCAL)?.away;
  if (away === undefined) return noContainers(sys);
  return away.containers ? undefined : `${away.name}, which it would wait for, can't make one`;
}

/** Whether a container here runs what a `runs-on` asks for: Linux, on this machine's processor. */
function containerSuits(runsOn: Value, sys: Pick<System, "arch">): boolean {
  return suits({ runsOn: labelsOf(runsOn) }, { system: "linux", arch: archOf(sys) });
}

/** The agent's targets as a job in a container finds them: the user's other machines run Linux, whatever theirs is. */
function knownTo(container: Container | string | undefined, known: readonly KnownTarget[] | undefined) {
  if (container === undefined) return known;
  return known?.map((k) => (k.name === MACHINE ? { ...k, systems: ["linux"] } : k));
}

/**
 * What a command may run on: in a container it has nothing of one machine's own, so any that makes one will do; and one
 * with labels of its own says with them what it needs, so any machine that has them will (none named).
 */
function commandSystems({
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

export function projectJob(job: WorkflowJob, settings: Settings = NO_SETTINGS): ProjectJob {
  const placed = placement(jobRouting(settings.routing, job.key));
  const places = queueTargets(placed.targets, true);
  const barred = barredFrom(job, settings, places);
  const same = places.every((name) => (barred[name] ?? []).join() === job.blockers.join());
  return {
    key: job.key,
    file: job.workflow.file,
    ...(job.title === undefined ? {} : { title: job.title }),
    needs: job.needs,
    blockers: job.blockers,
    notes: job.notes,
    ...placed,
    ...(same ? {} : { barred }),
    ...(placed.container === undefined ? {} : { job }),
  };
}

/**
 * What keeps a workflow's job from each of these places, by its settings there: a step that needs a secret, left out
 * on some targets only (`skip` in `on:`). Those that can run it aren't in it.
 */
function barredFrom(job: WorkflowJob, settings: Settings, places: readonly string[], here = LOCAL) {
  const barred: Record<string, string[]> = {};
  for (const name of places) {
    // Towerline has no such target: a typo, which `placementProblem` says.
    if (!TARGET_NAMES.includes(name)) continue;
    const why = blockersOn(job, settings, name === LOCAL ? here : name);
    if (why.length > 0) barred[name] = why;
  }
  return barred;
}

/** Why a job can't run on these places, said: `here (the secret `KEY`), nor on `github` (the action `x`)`. */
function barredSaid(barred: Readonly<Record<string, string[]>>): string {
  const said = new Map<string, string[]>();
  for (const [name, reasons] of Object.entries(barred)) {
    const why = reasons.join("; ");
    // As here, on machines there may be none of.
    if (name === MACHINE && barred[LOCAL]?.join("; ") === why) continue;
    const where = name === LOCAL ? "here" : name === MACHINE ? "on your other machines" : `on \`${name}\``;
    said.set(why, [...(said.get(why) ?? []), where]);
  }
  return [...said].map(([why, where]) => `${where.join(", ")} (${why})`).join(", nor ");
}

/**
 * Of the places a workflow's job of a run may go to, those that can run it, and why not the others; or why none can. In
 * the slot of the job that started its run it runs here, wherever it may go otherwise.
 */
function runnable(
  job: WorkflowJob,
  settings: Settings,
  places: string[],
  options: Pick<Options, "detach">,
  sys: Pick<System, "env">,
): { places: string[]; barred: Record<string, string[]> } | string {
  const slot = Boolean(sys.env.TOWERLINE_JOB) && options.detach !== true;
  const barred = barredFrom(job, settings, slot ? [LOCAL] : places, sys.env[HERE_VAR] || LOCAL);
  if (Object.keys(barred).length === 0) return { places, barred };
  const able = places.filter((name) => barred[name] === undefined);
  if (!slot && able.length > 0) return { places: able, barred };
  // The same everywhere, as most are: what keeps it from running here.
  const here = barred[LOCAL]?.join("; ");
  if (Object.values(barred).every((reasons) => reasons.join("; ") === here))
    return `${job.key} can't run here: ${here}`;
  return `${job.key} can't run ${barredSaid(barred)}`;
}

/** Whether this machine runs jobs itself, as its targets say it: not with 0 slots. */
export function runsJobsHere(known: readonly KnownTarget[]): boolean {
  return known.find((k) => k.name === LOCAL)?.unavailable === undefined;
}

/** Whether a job runs on this machine (one that runs jobs: `here`): nothing keeps it from it, and it lists `local`. */
export function runsHereNow(job: ProjectJob, here = true): boolean {
  return here && job.blockers.length === 0 && listedHere(job);
}

/** Whether this machine is one of a job's places, by its targets, its `runs-on`, its labels and the container it asks for. */
function listedHere(job: ProjectJob): boolean {
  if (job.uncontained || job.unlabelled || !mayRunHere(job.targets)) return false;
  return commandSuits(job.runsOn, systemOf(job) ?? job.local?.platform, job.local);
}

/** The system a listed job runs on here, when it isn't this machine's. */
function systemOf({ container }: Pick<ProjectJob, "container">): "linux" | undefined {
  return container === undefined ? undefined : "linux";
}

/** Whether the targets a job's settings list have this machine among them. */
function mayRunHere(targets: readonly string[]): boolean {
  return queueTargets(targets).includes(LOCAL);
}

/** Whether a command's targets have a machine of the user's it may run on: a provider's run none. */
function runsCommand(job: Pick<ProjectJob, "targets" | "runsOn" | "ownLabels"> & { container?: unknown }): boolean {
  return mayRunHere(job.targets) || (commandSystems(job) !== undefined && job.targets.includes(MACHINE));
}

const archOf = ({ arch = process.arch }: Pick<System, "arch">): string => arch;

/** This machine's system and processor. */
function thisMachine(platform: string = process.platform, sys: Pick<System, "arch"> = {}) {
  return { system: systemsOf(platform)[0] ?? platform, arch: archOf(sys) };
}

/** Whether a command runs on this machine, by its `runs-on`: one that doesn't say does. */
function commandSuits(
  runsOn: readonly string[] | undefined,
  platform?: string,
  sys?: Pick<System, "arch"> | undefined,
): boolean {
  return runsOn === undefined || suits({ runsOn, command: true }, thisMachine(platform, sys));
}

/**
 * Where a command (`run:`) goes, of the targets it lists: this machine, where its run is; and the user's others, for one
 * that says what it runs on (`commandSystems`). A provider's machines run none. Or why it goes nowhere.
 */
function commandPlaces(
  key: string,
  asked: readonly string[],
  runsOn: readonly string[] | undefined,
  known: readonly KnownTarget[] | undefined,
  platform: string,
  sys: Pick<System, "arch">,
): string[] | string {
  if (runsOn === undefined) return [LOCAL];
  // Those a command never goes to are left out below: a typo is said first, as for any job.
  const typo = asked.find(
    (name) => name !== HERE && !TARGET_NAMES.includes(name) && !known?.some((k) => k.name === name),
  );
  if (typo !== undefined && known !== undefined) {
    return `${key}: no target is called \`${typo}\` (there are: ${known.map((k) => k.name).join(", ")})`;
  }
  const wanted = queueTargets(asked, othersRun(known));
  const named = systemsNamed([...runsOn]);
  const others = known?.find((k) => k.name === MACHINE)?.systems;
  const places = wanted.filter((name) =>
    name === LOCAL
      ? commandSuits(runsOn, platform, sys)
      : name === MACHINE && (runsOn.length === 0 || (others?.some((s) => named.has(s)) ?? true)),
  );
  if (places.length > 0) return places;
  const { system, arch } = thisMachine(platform, sys);
  return `${key} runs on ${runsOn.join(", ")}: this machine is ${system} ${arch}, and no other of yours connected to it runs that`;
}

/** `towerline jobs [--json]`: the project's jobs, whether each runs here, and why not. */
export async function jobs(args: readonly string[], io: Io, sys: System): Promise<number> {
  const json = args.includes("--json");
  const unknown = args.find((a) => a !== "--json");
  if (unknown !== undefined) {
    io.err(`towerline jobs: unknown option \`${unknown}\`: usage: towerline jobs [--json]\n`);
    return 2;
  }
  const root = repoRoot(sys.cwd);
  if (root === undefined) {
    io.err(`towerline jobs: not in a git repository: a project's jobs are in its ${WORKFLOWS_DIR}\n`);
    return 1;
  }
  const sources = [workflowSource, settingsSource].map((source) => source.read(root));
  const found = sources.flatMap((s) => s.jobs);
  await sayOutside(found, root, sys);
  const known = await placeJobs(found, sys);
  const problems = sources.flatMap((s) => s.problems);
  const settings = readSettings(root);
  const sets = typeof settings === "string" ? {} : settings.routing.sets;
  const watch = typeof settings === "string" ? {} : (settings.watch ?? {});
  const maxJobs = typeof settings === "string" ? {} : (settings.routing.maxJobs ?? {});
  if (json) {
    const listed = found.map((job) => {
      const { uncontained: _, job: _job, outsideSaid: _said, outsideWhy: _why, ...rest } = job;
      const {
        barred: _barred,
        elsewhere: _elsewhere,
        ownLabels: _own,
        unlabelled: _lacks,
        local: _local,
        ...said
      } = rest;
      return { ...said, runsHere: runsHereNow(job, runsJobsHere(known)) };
    });
    io.out(`${JSON.stringify({ schema: 1, root, jobs: listed, sets, watch, maxJobs, problems })}\n`);
  } else {
    for (const problem of problems) io.err(`towerline jobs: ${problem}\n`);
    if (found.length === 0 && problems.length === 0) {
      io.err(
        `towerline jobs: no jobs: a project's are the jobs of its workflows in ${WORKFLOWS_DIR} (GitHub Actions' syntax)\n`,
      );
    }
    listJobs(found, io, runsJobsHere(known));
    for (const [name, keys] of Object.entries(sets)) io.out(`set ${name}: ${keys.join(", ")}\n`);
    for (const [branch, set] of Object.entries(watch)) {
      io.out(
        set === false
          ? `watch ${branch}: not watched\n`
          : `watch ${branch}: ${isPattern(branch) ? "new commits of the branches it matches" : "its new commits"} run the set ${set} (while the agent runs)\n`,
      );
    }
    for (const [name, most] of Object.entries(maxJobs)) {
      io.out(`target ${name}: at most ${most} of its jobs at once\n`);
    }
    for (const note of roomNotes(maxJobs, known)) io.err(`towerline jobs: ${note}\n`);
  }
  return problems.length > 0 ? 1 : 0;
}

/** Jobs as `towerline jobs` lists them: one a line, its key padded, then whether it runs here, its needs and notes. */
export function listJobs(found: readonly ProjectJob[], io: Io, here = true): void {
  const width = Math.max(0, ...found.map((j) => j.key.length));
  for (const job of found) {
    const local = here && !job.elsewhere && listedHere(job);
    const only = job.targets.length === 1 ? job.targets[0] : undefined;
    const said = [
      job.blockers.length > 0 && !job.elsewhere
        ? `can't run here: ${job.blockers.join("; ")}`
        : local
          ? only === HERE
            ? "runs here only"
            : "runs here"
          : job.run === undefined || runsCommand(job)
            ? "runs elsewhere"
            : "doesn't run here (its targets don't have `local`)",
      ...(local && (only === LOCAL || only === HERE) ? [] : [`on ${job.targets.join(", ")}`]),
      ...(job.runsOn === undefined ? [] : [`runs-on ${job.runsOn.join(", ")}`]),
      ...(job.labels.length === 0 ? [] : [`labels ${job.labels.join(", ")}`]),
      ...(job.container === undefined ? [] : [`in a container of ${job.container}`]),
      ...(job.weight === 1 ? [] : [`weight ${job.weight}`]),
      ...locksSaid(job),
      ...(job.run === undefined ? [] : [`runs \`${job.run}\``]),
      ...(job.needs.length === 0 ? [] : [`needs ${job.needs.join(", ")}`]),
      ...(job.outsideSaid === undefined
        ? []
        : [
            `outside pull requests: ${job.outside ? "on GitHub's machines" : `not run${job.outsideWhy === undefined ? "" : ` (${job.outsideWhy})`}`}`,
          ]),
      ...job.notes,
    ];
    io.out(`${job.key.padEnd(width)}  ${said.join(" · ")}\n`);
  }
}

/** A listed job's locks, those for one target only with that one, in the settings' words: `local` is all their machines. */
function locksSaid({ locks, locksOn = {} }: Pick<ProjectJob, "locks" | "locksOn">): string[] {
  const { [LOCAL]: here = [], [MACHINE]: others = [], ...clouds } = locksOn;
  const both = here.filter((lock) => others.includes(lock));
  const by: [string, string[]][] = [
    [LOCAL, both],
    [HERE, here.filter((lock) => !both.includes(lock))],
    [MACHINE, others.filter((lock) => !both.includes(lock))],
    ...Object.entries(clouds),
  ];
  return [
    ...(locks.length === 0 ? [] : [`locks ${locks.join(", ")}`]),
    ...by.flatMap(([on, its]) => (its.length === 0 ? [] : [`locks ${its.join(", ")} on ${on}`])),
  ];
}

/**
 * Whether running `planned` queues more than one entry here: several jobs, or a matrix with several entries for this
 * machine, with the `github` context the run will have. Yes when that can't be told before they run (a matrix made
 * from a needed job's outputs).
 */
export function queuesMore(
  planned: readonly WorkflowJob[],
  platform: string,
  github: Record<string, Value> = {},
): boolean {
  if (planned.length !== 1) return planned.length > 1;
  return (asksBefore(planned[0] as WorkflowJob, platform, github)?.filter(({ here }) => here).length ?? 2) > 1;
}

/** What one entry of a job asks to run on, and whether it is one of those for a system (`entriesHere`). */
interface Ask {
  runsOn: Value;
  here: boolean;
}

/**
 * What a job's entries ask to run on, before it runs, with the `github` context its run will have; nothing when that
 * can't be told yet (a matrix made from a needed job's outputs).
 */
function asksBefore(job: WorkflowJob, platform: string, github: Record<string, Value>): Ask[] | undefined {
  const contexts = { github, inputs: dispatchInputs(job.workflow), vars: {}, secrets: {}, needs: {} };
  const scope: Scope = { contexts, status: "success" };
  try {
    const runsOn = field(job.token, "runs-on");
    // An output that isn't there is empty, not an error: an expression may have another value in its place.
    if (/\bneeds\s*[.[]/.test(JSON.stringify([runsOn, field(job.token, "strategy")]))) return undefined;
    const asks = (entry: Entry) => valueOf(runsOn, { ...scope, contexts: { ...contexts, matrix: entry } });
    const all = matrixOf(job, scope);
    const here = entriesHere(all, asks, platform);
    return all.map((entry) => ({ runsOn: asks(entry), here: here.includes(entry) }));
  } catch {
    return undefined;
  }
}

/** Each job's result and outputs, for the `needs` of those after it. */
type Needs = StepsSpec["needs"];

/** A job's `strategy`, read. */
interface Strategy {
  failFast: boolean;
  maxParallel: number;
}

/** A job of the project's and those it needs, itself last: or one command of the settings (`run:`). */
interface JobPlan {
  root: string;
  settings: Settings;
  jobs: WorkflowJob[];
  command?: string;
}

/**
 * The jobs `towerline run --job` runs, in order, as the project's `.towerline` files say them: the working tree's, or a
 * commit's (one run in a checkout of it). Or why not, with the exit code that says so.
 */
export async function jobPlan(
  options: Options,
  sys: System,
  commit?: string,
): Promise<JobPlan | { why: string; code: number }> {
  const root = repoRoot(sys.cwd);
  if (root === undefined) {
    return { why: `\`--job\` runs a job of the project's ${WORKFLOWS_DIR}: run it in a git repository`, code: 2 };
  }
  const files = commit === undefined ? treeFiles(root) : await commitFiles(root, commit, sys.env);
  if (typeof files === "string") return { why: files, code: RUN_EXIT.failed };
  const settings = readSettings(root, files);
  if (typeof settings === "string") return { why: settings, code: 2 };
  const key = options.job as string;
  // On GitHub's machine (`towerline pull-request run`), as its settings are there.
  const workflows = readWorkflows(root, settings, files, sys.env[HERE_VAR] || LOCAL);
  const problems = settingsProblems(settings, workflows);
  if (problems.length > 0) return { why: problems[0] as string, code: 2 };
  // Where a command (`run:`) goes: `--on` this once, else its targets. Its run runs it, on this machine; a workflow
  // job may go to any target the agent has (`misplacement`).
  const elsewhere = (job: string) => {
    const routing = jobRouting(settings.routing, job);
    const targets = targetsOf(options, routing);
    if (runsCommand({ ...routing, targets, container: containerOf(options, routing, sys) })) return undefined;
    const said =
      options.on === undefined ? `its targets in ${SETTINGS_FILE} are ${targets.join(", ")}` : `--on ${options.on}`;
    return {
      why: `${job} doesn't run on this machine (${said}): \`towerline run\` runs a command here, or on another of your machines when it says \`runs-on\` or \`labels\` (\`--on ${HERE}\` runs it here this once)`,
      code: 2,
    };
  };
  if (settings.routing.jobs[key]?.run !== undefined)
    return elsewhere(key) ?? { root, settings, jobs: [], command: key };
  const planned = plan(workflows, key);
  if (typeof planned === "string") return { why: planned, code: 2 };
  for (const job of planned) {
    // The user's other machines too: whether one is connected is said later (`misplacement`).
    const places = queueTargets(targetsOf(options, jobRouting(settings.routing, job.key)), true);
    const able = runnable(job, settings, places, options, sys);
    if (typeof able === "string") return { why: able, code: RUN_EXIT.failed };
  }
  return { root, settings, jobs: planned };
}

/**
 * The jobs a run runs, by key: `--job`'s, or those of the set `--set` names in the settings (the working tree's, or
 * the commit's). Or why not, with the exit code that says so.
 */
export async function jobsOf(
  options: Options,
  sys: System,
  commit?: string,
): Promise<string[] | { why: string; code: number }> {
  if (options.set === undefined) return [options.job as string, ...(options.others ?? [])];
  const root = repoRoot(sys.cwd);
  if (root === undefined)
    return { why: "`--set` runs a set of the project's jobs: run it in a git repository", code: 2 };
  const files = commit === undefined ? treeFiles(root) : await commitFiles(root, commit, sys.env);
  if (typeof files === "string") return { why: files, code: RUN_EXIT.failed };
  const settings = readSettings(root, files);
  if (typeof settings === "string") return { why: settings, code: 2 };
  // Its own sets only: `--set toString` names none.
  if (Object.hasOwn(settings.routing.sets, options.set)) return settings.routing.sets[options.set] as string[];
  const names = Object.keys(settings.routing.sets);
  return {
    why: `no set \`${options.set}\` in ${SETTINGS_FILE} (${names.length === 0 ? "it has no `sets:`" : `its sets: ${names.join(", ")}`})`,
    code: 2,
  };
}

/** What a job may give another run at most, as JSON: one with larger outputs is run again. */
const GIVEN_MOST = 64 * 1024;

/** What the jobs of one run may give in all, as JSON: the first that end. */
const RESULTS_MOST = 1024 * 1024;

/** How long nothing of a run on a standby goes on before it ends for now: something of it may be about to. */
const REST_MS = 1000;

/**
 * How long a standby has to take a run, before that gives up with nothing queued: its push is tried again. Less than who
 * started it waits for its word (`DETACH_WAIT_MS`), which says why then.
 */
const KNOWN_MS = 20_000;

/** The job that a name in the queue is of: its own, or the one whose matrix has that entry (`ci/test (1)`). */
export const keyOf = (name: string): string => name.replace(/ \(.*$/s, "");

/** Which job of its project one of this name is, and which entry of its matrix. */
export function jobNamed(name: string): { job: string; entry?: string } {
  const job = keyOf(name);
  return job === name ? { job } : { job, entry: name };
}

/** The entries of a job's matrix that a run was asked for alone (`--entry`), by name. */
const onlyOf = (options: Options, key: string): string[] =>
  options.entries?.filter((name) => name.startsWith(`${key} (`)) ?? [];

/**
 * What the jobs that passed for a run's commit gave, by key, and each entry of a matrix by name, for one that reuses it
 * (`--reuse`): the last run of each says so. One that failed since, or that a run has still, has nothing to give; nor has
 * any with no agent to ask.
 */
export async function reusedOf(
  options: Options,
  dir: string,
  sys: System,
  commit = options.commit,
): Promise<ReadonlyMap<string, Given>> {
  const given = new Map<string, Given>();
  if (!options.reuse || commit === undefined) return given;
  const full = (await gitWith(sys.env)(["rev-parse", "--verify", "--quiet", `${commit}^{commit}`], sys.cwd)).out;
  const project = options.project ?? projectOf(sys.cwd);
  try {
    const path = `/v1/commits/${full}?results=1`;
    const res = await new AgentClient(paths(dir).socket).request("GET", path, undefined, AbortSignal.timeout(5000));
    if (!res.ok) return given;
    for (const run of ((await res.json()) as CommitHere).runs) {
      if (run.project !== project) continue;
      // What the run has as its own is as it says: an entry it ran anew, the job as a whole isn't what it was.
      for (const name of run.planned) {
        for (const other of [...given.keys()]) {
          if (other === name || other === keyOf(name) || other.startsWith(`${name} (`)) given.delete(other);
        }
      }
      for (const [name, its] of Object.entries(run.results ?? {})) given.set(name, its);
    }
  } catch {
    // They are run again.
  }
  return given;
}

/** Of these jobs, those to run for `keys`: they, and what they need but for what is `given` already. */
export function stillRun<Of extends { key: string; needs: string[]; workflow?: { name: string } }>(
  keys: readonly string[],
  jobs: readonly Of[],
  given: ReadonlyMap<string, Given>,
): Of[] {
  const byKey = new Map(jobs.map((job) => [job.key, job]));
  const run = new Set<string>();
  const add = (key: string) => {
    const job = byKey.get(key);
    if (job === undefined || run.has(key)) return;
    run.add(key);
    // A workflow's job names those it needs by their id; a run's, by their key.
    for (const id of job.needs) {
      const need = job.workflow === undefined ? id : `${job.workflow.name}/${id}`;
      if (!given.has(need)) add(need);
    }
  };
  for (const key of keys) add(key);
  return jobs.filter((job) => run.has(job.key));
}

/** `towerline run --job J` or `--set S`: those jobs, and the ones they need, as `runList` runs them. */
export async function runJobs(
  options: Options,
  io: Io,
  sys: System,
  dir: string,
  background?: Background,
): Promise<number> {
  const keys = await jobsOf(options, sys, background === undefined ? undefined : options.commit);
  if (!Array.isArray(keys)) {
    io.err(`towerline run: ${keys.why}\n`);
    return keys.code;
  }
  return runList(keys, options, io, sys, dir, background);
}

/** A job of a run: a workflow's, or one command of the settings (`run:`). */
interface Planned {
  key: string;
  /** The keys of the jobs it needs. */
  needs: string[];
  settings: Settings;
  /** A workflow's job; none for a command. */
  job?: WorkflowJob;
  /** Whether it takes its turn with the run's others that may run here (`runList`). */
  inTurn: boolean;
  /** Whether it runs elsewhere, as this machine doesn't have its labels: it takes no turn. */
  away?: true;
}

/** How a job of a run ended: its result and outputs, for those that need it, and the code a run of it exits with. */
interface JobEnded {
  result: JobResult;
  outputs: Record<string, string>;
  code: number;
  /** The entry its code is of, in a background run. */
  as?: BackgroundJob;
  /** Whether an entry of it never was in the queue, though it should have run. */
  partial?: true;
  /** Whether it is of some entries of its matrix only (`--entry`): it says nothing of the job as a whole. */
  some?: true;
  /** Whether nothing of it ran, as each of its entries had passed already (`--reuse`). */
  reused?: true;
}

/** A place in the order a run queues its jobs: `ready` once those before it are queued, `done` once this one is. */
interface Turn {
  ready: Promise<unknown>;
  done(): void;
  /** Told the job it was queued as, for one that asks (`runEntries`), which then says it is done. */
  queued?(job: Job): void;
}

/** What the jobs of one run share. */
interface Run {
  /** Told each job of the queue that its job `key` is, as it is queued. */
  queued(key: string, job: Job): void;
  /** Told a job of the queue whose failure doesn't fail its own (`continue-on-error`). */
  allowed(id: string): void;
  /** Told the names of a job's matrix entries, once they are known: those it has in the queue. */
  entries(key: string, names: string[]): void;
  /**
   * Told as something of it goes on (`1`), or not (`-1`): a job of its, but while that waits for its entries, and an entry,
   * but while that waits for machines of the user's alone, none of which is there.
   */
  goes(by: 1 | -1): void;
  /** Told what an entry of a job's matrix gave, by name, once it passed: here, or before (`given`). */
  gave(name: string, given: Given): void;
  /** What passed already for its commit (`reusedOf`). */
  given: ReadonlyMap<string, Given>;
  /** The run it goes on with, whose process is gone (`--finish`). */
  before: Before | undefined;
  /** Its id, when the agent hears of it. */
  id: string | undefined;
  /** Whether it was asked for this job by name, rather than for one that needs it. */
  asked(key: string): boolean;
  /** Whether another of its jobs needs this one. */
  needed(key: string): boolean;
  options: Options;
  /** With the repository's root as its folder. */
  sys: System;
  /** What `local` is, for where its jobs go: this machine, but on a standby (`localAs`). It runs nothing by it. */
  local: System;
  dir: string;
  background: Background | undefined;
  /** Whether it has several jobs in the queue: several jobs, or a matrix with several entries. */
  several: boolean;
  /** What the run says, of itself or of its job `name`: named when the run has several. */
  io(name?: string): Io;
  say(line: string): void;
  turn(): Turn;
  /** The ids of its jobs in the queue. */
  siblings: Set<string>;
  /** The stop signal it heard. */
  readonly signal: StopSignal | undefined;
  /** The targets the agent has: the systems each runs. */
  known: KnownTarget[] | undefined;
  /** A folder of its own, for its jobs' recipes and results. */
  temp: string;
  /** What a workflow's jobs see of the run, worked out once for each workflow. */
  contextOf(workflow: Workflow): Promise<WorkflowContext>;
}

interface WorkflowContext {
  github: Record<string, Value>;
  inputs: Record<string, Value>;
  /** Whether its commit is pushed: a target that runs a commit needs it there (a pre-push hook's run holds it back). */
  pushed: boolean;
}

/** Places in a run's order, each after the last: the queue is first come, first served, so it is the jobs' order. */
function turns(): () => Turn {
  let last: Promise<unknown> = Promise.resolve();
  return () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const ready = last;
    last = Promise.all([ready, promise]);
    return { ready, done: resolve };
  };
}

/**
 * Jobs run together: those of a set or of `--job`, or those a pull request runs (`pulls.ts`), and the ones they need,
 * each once (docs/plan/routing.md › Routing › Sets). Every job is checked before the first is queued. Then each is
 * queued as soon as those it needs ended, in the run's order, and the scheduler gives it the first of its targets with
 * room.
 *
 * In the foreground, those that may run here take turns, in that order: they run in one folder, the working tree. So do
 * all of a run started from a job, which runs in that job's slot. A background run's have a checkout each.
 *
 * Exits with the code of the first job, in the run's order, that didn't pass. One that fails or is canceled stops only
 * those that need it; a stop signal, or a newer run that replaces one of them, and no other is queued.
 */
export async function runList(
  keys: readonly string[],
  options: Options,
  io: Io,
  sys: System,
  dir: string,
  background?: Background,
): Promise<number> {
  const say = (line: string) => io.err(`towerline run: ${line}\n`);
  const commit = background === undefined ? undefined : options.commit;
  const planned = new Map<string, Planned>();
  /** The jobs each key named runs, itself last. */
  const asked: string[][] = [];
  // What its settings ask that a target doesn't give: said once for the run.
  const notes = new Set<string>();
  let root = sys.cwd;
  const plans: JobPlan[] = [];
  for (const key of keys) {
    const found = await jobPlan({ ...options, job: key }, sys, commit);
    if ("why" in found) {
      say(found.why);
      return found.code;
    }
    plans.push(found);
    root = found.root;
    const { settings } = found;
    const inTurn = (name: string, job?: WorkflowJob) => {
      if (background !== undefined || sys.env.TOWERLINE_JOB) return background === undefined;
      const routing = jobRouting(settings.routing, name);
      return (
        placesOf({ key: name, settings, ...(job === undefined ? {} : { job }) }, options, sys).includes(LOCAL) &&
        commandSuits(routing.runsOn, platformOf(name, settings, options, sys), sys)
      );
    };
    const its =
      found.command === undefined
        ? found.jobs.map((job) => ({
            key: job.key,
            needs: job.needs.map((id) => `${job.workflow.name}/${id}`),
            settings,
            job,
            inTurn: inTurn(job.key, job),
          }))
        : [{ key: found.command, needs: [], settings, inTurn: inTurn(found.command) }];
    for (const job of its) if (!planned.has(job.key)) planned.set(job.key, job);
    asked.push(its.map((job) => job.key));
  }
  const before = options.finish === undefined ? undefined : await Before.of(dir, options.finish);
  // What passed for this commit isn't run again, nor what only that needed. A run that goes on with another has its jobs,
  // however they ended (each as it is come to), and what those gave: not those that a later run made pass.
  const reused = await reusedOf(options, dir, { ...sys, cwd: root });
  const given = new Map([...reused].filter(([key]) => before?.isOver(key) !== true));
  for (const [name, its] of Object.entries(before?.results ?? {})) given.set(name, its);
  const done = (key: string) => before !== undefined && Object.hasOwn(before.results, key);
  const run = new Set(stillRun(keys, [...planned.values()], given).flatMap(({ key }) => (done(key) ? [] : [key])));
  for (const key of [...planned.keys()]) if (!run.has(key)) planned.delete(key);
  for (const found of plans) {
    // Of those that run: where one that ended already would go is of no matter.
    if (found.command !== undefined && before?.isOver(found.command)) continue;
    const its = { ...found, jobs: found.jobs.filter(({ key }) => run.has(key) && before?.isOver(key) !== true) };
    const misplaced = await misplacement(its, options, dir, sys, background !== undefined, (text) => notes.add(text));
    if (misplaced === undefined) continue;
    say(misplaced);
    return 2;
  }
  for (const text of notes) say(text);
  for (const { key, job } of planned.values()) for (const note of job?.notes ?? []) say(`${key}: note: ${note}`);

  // One in the background can be finished once its process is gone: told by a lock, which that lets go of.
  const id = options.finish ?? crypto.randomUUID();
  const lasts = background !== undefined && options.args !== undefined;
  const holds = lasts ? holdsOn(paths(dir).going, id) : undefined;
  if (options.finish !== undefined && holds === undefined) {
    say("the run it is to go on with is there still, or its lock can't be taken: left to itself");
    return RUN_EXIT.failed;
  }
  let signal: StopSignal | undefined;
  const stopping = new AbortController();
  /** Who hears of a stop signal: this process's, or the one that it gives itself (`rest`). */
  const hearing = new Set<(heard: StopSignal) => void>();
  const onSignal: System["onSignal"] = (handler) => {
    hearing.add(handler);
    const off = sys.onSignal(handler);
    return () => {
      hearing.delete(handler);
      off();
    };
  };
  const off = onSignal((heard) => {
    signal ??= heard;
    stopping.abort();
  });
  // The log of a job that ran elsewhere is shown once no job runs here: never in the middle of that one's output.
  let here: Planned | undefined;
  const held: (() => void)[] = [];
  const show = () => {
    for (const log of held.splice(0)) log();
  };
  // A background run's jobs may run once its folder is gone.
  const at = { ...sys, onSignal, cwd: background?.from?.at ?? root };
  const contexts = new Map<string, Promise<WorkflowContext>>();
  const temp = mkdtempSync(join(tmpdir(), "towerline-run-"));
  const ended = new Map<string, JobEnded>(
    [...given].filter(([key]) => !run.has(key)).map(([key, its]) => [key, { ...its, code: 0 }]),
  );
  let replaced = false;
  let broken: { error: unknown } | undefined;
  /** Whether it runs on a standby, and may be gone on with elsewhere; and whether it ends for now (`rest`). */
  let stands = false;
  let rests = false;
  const left = new Set(planned.values());
  /** The jobs of the queue each of its jobs is. */
  const queuedAs = new Map<string, string[]>();
  /** Those it hasn't settled: that didn't end, or should have run and never were in the queue. */
  const unsettled = new Set(planned.keys());
  /** The names of each job's entries, once known: one that came to the queue is told from one that never did. */
  const entriesOf = new Map<string, string[]>();
  /** What the run is of, as it began. */
  let made: Awaited<ReturnType<typeof madeFor>> | undefined;
  /** Those that ran changes of the working tree, or another commit, made since then: they say nothing of its commit. */
  const changed = new Set<string>();
  const allowed: string[] = [...(before?.allowed ?? [])];
  /** What its jobs gave, for a run that reuses it. */
  const results: Record<string, Given> = { ...before?.results };
  let size = Object.values(results).reduce((sum, its) => sum + JSON.stringify(its).length, 0);
  const keep = (name: string, its: Given) => {
    const more = JSON.stringify(its).length;
    if (more > GIVEN_MOST || size + more > RESULTS_MOST) return;
    size += more;
    results[name] = its;
  };
  /** A job by the names the agent hears: its own, or those of the entries it was asked for alone. */
  const namesOf = (key: string) => {
    const only = onlyOf(options, key);
    return only.length === 0 ? [key] : only;
  };
  const settle = ({ key, needs }: Planned, { result, outputs, partial, some, reused }: JobEnded) => {
    // Skipped by its own `if:`, there is nothing to run; as one it needs didn't pass, there is.
    const held = needs.some(
      (name) => unsettled.has(name) || !["success", "skipped"].includes(ended.get(name)?.result ?? ""),
    );
    const ran = queuedAs.has(key) || reused !== undefined;
    if (result === "skipped" ? held : !ran || changed.has(key) || partial !== undefined) return;
    unsettled.delete(key);
    if ((result === "success" || result === "skipped") && some === undefined) keep(key, { result, outputs });
  };
  /** How the agent goes on with it, were its process gone: only for one in the background, which nobody sits at. */
  const how: RunHow | undefined = lasts
    ? {
        args: options.args as string[],
        // A folder that has a working tree: git's own, which a bare repository's worktrees have, runs none of its jobs.
        root: background?.from?.repo ?? root,
      }
    : undefined;
  const saysItself = async () => {
    const [found, dirty] = await Promise.all([madeFor(options, at), background === undefined ? hasChanges(at) : false]);
    made = found;
    return {
      project: options.project ?? projectOf(root),
      ...found,
      ...(options.pushedBy === undefined ? {} : { pushedBy: options.pushedBy }),
      ...(dirty ? { dirty } : {}),
      planned: [...planned.keys()].flatMap(namesOf),
      ...(how === undefined ? {} : { how }),
      ...(options.replace === undefined ? {} : { replaces: true }),
      ...(options.finish === undefined ? {} : { goesOn: true }),
    };
  };
  /** The agent took it for gone, and has another process go on with it: this one queues nothing more. */
  let taken = false;
  // In the slot of the job that started them, its jobs are none of the queue's.
  const telling =
    sys.env.TOWERLINE_JOB && background === undefined
      ? undefined
      : new Telling(paths(dir).socket, saysItself, {
          id,
          taken: () => {
            if (how === undefined) return;
            say("the agent took this run for gone, and another goes on with it: it queues no other job");
            taken = true;
          },
        });
  /** What it hasn't settled, by the names its jobs have in the queue, the failures it allows, and what its jobs gave. */
  const now = () => ({
    left: [...unsettled].flatMap((key) => entriesOf.get(key) ?? namesOf(key)),
    allowed: [...allowed],
    results: { ...results },
    ...(rests ? { rests } : {}),
  });
  /** Whether it queues no other job. One that is cut short has some left, for the agent to go on with. */
  const stops = () => signal !== undefined || replaced || taken || broken !== undefined;
  const cut = () => signal !== undefined && how !== undefined && !replaced && !taken && broken === undefined;
  /** The jobs it is still to queue, and what each waits for: those it needs, or its turn here. */
  const toCome = () =>
    [...(stops() && !cut() ? [] : left)].flatMap(({ key, needs, settings, job, inTurn }) => {
      const needed = needs.filter((name) => !ended.has(name) || (cut() && ended.get(name)?.result === "cancelled"));
      const after = needed.length > 0 ? needed : inTurn && here !== undefined ? [here.key] : [];
      if (after.length === 0) return [];
      return {
        name: key,
        targets: placesOf({ key, settings, ...(job === undefined ? {} : { job }) }, options, sys),
        after: after.map((name) => ({ name, jobs: queuedAs.get(name) ?? [] })),
      };
    });
  const tellToCome = () => telling?.say({ jobs: toCome(), ...now() });
  /** How much of it goes on (`Run.goes`). */
  let going = 0;
  let resting: ReturnType<typeof setTimeout> | undefined;
  /**
   * On a standby, once all that is left of it waits for machines of the user's: it ends, as if it had been cut short, and
   * the router goes on with it. Only when the agent has heard so: it would start it again otherwise, or take it for over.
   */
  const rest = async () => {
    rests = true;
    await tellToCome();
    if (going === 0 && telling?.heard === true) {
      say("what is left of it waits for machines that are away: their router goes on with it");
      for (const hears of [...hearing]) hears("SIGTERM");
      return;
    }
    rests = false;
    await tellToCome();
    goes(0);
  };
  const goes = (by: number) => {
    going += by;
    clearTimeout(resting);
    if (going === 0 && stands && signal === undefined) resting = setTimeout(rest, REST_MS);
  };
  try {
    const known = await agentTargets(options, dir, sys, stopping.signal);
    const shared: Run = {
      queued(key, job) {
        queuedAs.set(key, [...(queuedAs.get(key) ?? []), job.id]);
        if (job.dirty || (made !== undefined && job.commit !== made.commit)) changed.add(key);
        void tellToCome();
      },
      allowed(id) {
        allowed.push(id);
        void tellToCome();
      },
      entries: (key, names) => void entriesOf.set(key, names),
      goes,
      gave(name, its) {
        if (changed.has(keyOf(name))) return;
        keep(name, its);
        void tellToCome();
      },
      given,
      before,
      id: telling?.id,
      asked: (key) => keys.includes(key),
      needed: (key) => [...planned.values()].some((job) => job.needs.includes(key)),
      options,
      sys: at,
      local: localAs(at, known),
      dir,
      background,
      several: planned.size > 1,
      io: (name) => ({
        out: (text) => {
          const log = () => {
            if (shared.several && name !== undefined && background === undefined) say(`${name}: its log:`);
            io.out(text);
          };
          if (here === undefined) log();
          else held.push(log);
        },
        err: (text) =>
          io.err(
            shared.several && name !== undefined ? text.replace(/^towerline run: /, `towerline run: ${name}: `) : text,
          ),
      }),
      say,
      turn: turns(),
      siblings: new Set(),
      get signal() {
        return signal;
      },
      known,
      temp,
      contextOf(workflow) {
        const before = contexts.get(workflow.file);
        if (before !== undefined) return before;
        const context = workflowContext(workflow, options, at);
        contexts.set(workflow.file, context);
        return context;
      },
    };
    // None of them is to run here on a standby, where `local` is another machine: none holds up another.
    if (shared.local !== at) for (const job of planned.values()) job.inTurn = false;
    stands = shared.local !== at && how !== undefined;
    // One that this machine doesn't have the labels for takes no turn with those that run here. With changes in the
    // working tree it runs nowhere, as no other machine takes it either: the queue says so.
    const inTree = background === undefined && !sys.env.TOWERLINE_JOB;
    const unlabelled = [...planned.values()].filter(
      ({ key, settings }) => inTree && !hereHas(labelsNeeded(jobRouting(settings.routing, key), sys), shared.known),
    );
    if (unlabelled.length > 0 && !(await hasChanges(at))) {
      for (const job of unlabelled) Object.assign(job, { inTurn: false, away: true });
    }
    // The agent knows of the run before it queues its first job: between two of them it isn't over, and once that agent is
    // gone the next one goes on with it. It is given a moment for it, git's included, and no more; but on a standby, which
    // may be gone at any time, nothing is queued of one that it doesn't know: the rest of its push would never run.
    // Its folder says that it is one, not its agent, which may be too slow to: then which machine `local` is isn't known.
    const onStandby = how !== undefined && existsSync(paths(dir).standby);
    const enough = AbortSignal.any([stopping.signal, AbortSignal.timeout(onStandby ? KNOWN_MS : TELL_MS)]);
    const waited = new Promise((resolve) => enough.addEventListener("abort", resolve, { once: true }));
    if (signal === undefined && telling !== undefined) {
      let isKnown = true;
      // One that is given up is told to no one: its end would be said too, and the run it goes on with would be over.
      if (onStandby && known === undefined) isKnown = false;
      else if (how === undefined) await Promise.race([tellToCome(), waited]);
      else isKnown = await telling.known({ jobs: toCome(), ...now() }, enough);
      if (onStandby && !isKnown && !stops()) {
        say("the standby didn't take this run in time: nothing of it was queued");
        return RUN_EXIT.failed;
      }
    }
    const live = new Set<Promise<void>>();
    for (;;) {
      for (const job of left) {
        if (stops()) break;
        if (!job.needs.every((key) => ended.has(key)) || (job.inTurn && here !== undefined)) continue;
        left.delete(job);
        if (job.inTurn) here = job;
        const going = runPlanned(job, ended, shared)
          .then(({ replaced: newer, ...how }) => {
            ended.set(job.key, how);
            settle(job, how);
            replaced ||= newer;
          })
          .catch((error) => {
            broken ??= { error };
          })
          .finally(() => {
            live.delete(going);
            if (here !== job) return;
            here = undefined;
            show();
          });
        live.add(going);
      }
      void tellToCome();
      if (live.size === 0) break;
      await Promise.race(live);
    }
  } finally {
    clearTimeout(resting);
    await telling?.end({ jobs: toCome(), ...now() }, cut());
    holds?.();
    off();
    rmSync(temp, { recursive: true, force: true });
  }
  if (broken !== undefined) throw broken.error;
  // In the run's order, whichever ended first: the same jobs failing is always the same code.
  const failed = [...planned.keys()].flatMap((key) => ended.get(key) ?? []).filter((job) => job.code !== 0);
  const first = failed[0];
  if (first !== undefined) {
    // What its user hears of: one that failed, rather than one canceled.
    const named = failed.find((job) => job.result === "failure") ?? first;
    background?.failed(named.as, named.code);
    return first.code;
  }
  if (signal !== undefined)
    return planned.size > 1 || options.set !== undefined ? 128 + (constants.signals[signal] ?? 0) : 0;
  for (const its of asked) {
    const key = its.at(-1) as string;
    if (ended.get(key)?.result === "skipped") say(`${key} was skipped: nothing ran`);
  }
  return 0;
}

/**
 * Holds a run's lock for as long as this process is there, whatever ends it: what lets it go. Nothing of a run that is
 * another process's fails it: it is only not finished after a crash.
 */
function holdsOn(folder: string, run: string): (() => void) | undefined {
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const held = lock(holdOf(folder, run));
    if (held === undefined) return undefined;
    return () => {
      held.close();
      letGo(folder, run);
    };
  } catch {
    return undefined;
  }
}

/** What a workflow's jobs see of the run: its commit, branch and event, and the inputs' defaults. */
async function workflowContext(workflow: Workflow, options: Options, sys: System): Promise<WorkflowContext> {
  const github = await githubContext(workflow, options, sys);
  const branch = typeof github.ref_name === "string" && github.ref_name !== "" ? github.ref_name : undefined;
  return {
    github,
    inputs: dispatchInputs(workflow),
    pushed:
      typeof github.sha === "string" &&
      github.sha !== "" &&
      (options.onRemote === true || (await isPushed(github.sha, sys, branch))),
  };
}

/** Runs one job of a run, those it needs ended: how it ended, and whether a newer run replaced it. */
async function runPlanned(
  planned: Planned,
  ended: ReadonlyMap<string, JobEnded>,
  run: Run,
): Promise<JobEnded & { replaced: boolean }> {
  // Its place in the queue's order is taken now, before anything is awaited.
  const turn = run.turn();
  const stopped: Stopped = {
    yes: false,
    get signal() {
      return run.signal;
    },
  };
  let newer = false;
  run.goes(1);
  try {
    const { job } = planned;
    const how =
      job === undefined
        ? await runCommandJob(planned, run, turn, stopped)
        : await runWorkflowJob(job, planned, ended, run, turn, () => {
            newer = true;
          });
    return { ...how, replaced: newer || stopped.replaced === true };
  } finally {
    run.goes(-1);
    turn.done();
  }
}

/** One job of the queue, after those before it in the run's order: how its run exits, and its place in a background run. */
async function queueJob(
  key: string,
  options: Options,
  routing: JobRouting,
  env: System["env"],
  run: Run,
  turn: Turn,
  stopped: Stopped,
): Promise<{ code: number; as?: BackgroundJob }> {
  const as = run.background?.job();
  let away = false;
  await turn.ready;
  const code = await runHere(
    {
      ...placed(run.options, routing, run.sys),
      ...options,
      stopped,
      siblings: run.siblings,
      ...(run.id === undefined ? {} : { run: run.id }),
      onQueued: (job) => {
        run.queued(key, job);
        (turn.queued ?? turn.done)(job);
      },
      onAway: (now) => {
        if (now !== away) run.goes(now ? -1 : 1);
        away = now;
      },
    },
    run.io(options.name),
    { ...run.sys, env },
    run.dir,
    as,
  );
  turn.done();
  // Canceled, it didn't pass, however its command took it.
  return {
    code: stopped.yes && code === 0 ? 128 + constants.signals.SIGTERM : code,
    ...(as === undefined ? {} : { as }),
  };
}

/**
 * How a job that ended in the run before this one did (`--finish`), as if it had just: nothing of it runs again. `gives`:
 * whether it says outputs, which only what it gave tells.
 */
function endedBefore(
  { job, gave }: EndedBefore,
  { key, gives }: { key: string; gives: boolean },
  run: Run,
  turn: Turn,
  stopped: Stopped,
): EntryEnded {
  run.queued(key, job);
  (turn.queued ?? turn.done)(job);
  turn.done();
  const outputs = gave?.outputs ?? {};
  if (job.state === "canceled") {
    stopped.yes = true;
    return { result: "cancelled", outputs, code: 128 + constants.signals.SIGTERM };
  }
  if (job.state === "passed" && (gave !== undefined || !gives || !run.needed(key)))
    return { result: "success", outputs, code: 0 };
  if (job.state === "passed")
    run.say(`${job.name}: it passed, but what it gave isn't known: what needs it doesn't run`);
  const never = job.state !== "failed" || job.why !== undefined;
  return { result: "failure", outputs, code: job.exitCode || RUN_EXIT.failed, ...(never ? { unrun: true } : {}) };
}

/** A one-command job (`run:` in towerline.yml): its command, through the queue, with its env and `TOWERLINE=1`. */
async function runCommandJob(
  { key, settings, away }: Planned,
  run: Run,
  turn: Turn,
  stopped: Stopped,
): Promise<JobEnded> {
  const ended = run.before?.ended(key);
  if (ended !== undefined) return endedBefore(ended, { key, gives: false }, run, turn, stopped);
  const routing = jobRouting(settings.routing, key);
  const asked = targetsOf(run.options, routing);
  const container = containerOf(run.options, routing, run.sys);
  const platform = platformOf(key, settings, run.options, run.local);
  const runsOn = commandSystems({ ...routing, container });
  let could = commandPlaces(key, asked, runsOn, knownTo(container, run.known), platform, run.local);
  if (typeof could !== "string" && container !== undefined) {
    const contained = await containerPlaces(key, could, run.options, run.known, run.local);
    could = typeof contained === "string" ? contained : contained.places;
  }
  if (typeof could === "string") {
    // Since it was checked: the machine it could run on was removed.
    run.say(could);
    return { result: "failure", outputs: {}, code: RUN_EXIT.failed };
  }
  const pushed = could.includes(MACHINE) && (await commitPushed(run));
  const labels = labelsNeeded(routing, run.sys);
  const here = hereHas(labels, run.known);
  const sent = placesSent(could, asked, pushed, run.options, run.background !== undefined, here);
  const places = away && pushed ? placesAway(sent, labels, run.known) : sent;
  const file = join(run.temp, encodeURIComponent(key));
  const { code, as } = await queueJob(
    key,
    {
      name: key,
      again: { job: key, ...once(run.options) },
      ...(container === undefined
        ? { command: ["sh", "-c", routing.run as string] }
        : contained(container, { command: key }, routing, file, run)),
      targets: places,
      // For another machine, where `towerline steps` reads the command from the commit's settings.
      ...(places.includes(MACHINE)
        ? {
            steps: {
              request: {
                spec: { command: key },
                runsOn: runsOn as string[],
                command: true,
                ...(container === undefined ? {} : { container }),
                ...(pushed ? { pushed: true } : {}),
              },
              result: `${file}.result.json`,
            },
          }
        : {}),
    },
    routing,
    // A container's steps have its `env` inside: out here it would change how Towerline makes it (`PATH`).
    { ...run.sys.env, ...(container === undefined ? routing.env : {}), TOWERLINE: "1" },
    run,
    turn,
    stopped,
  );
  return {
    result: stopped.yes ? "cancelled" : code === 0 ? "success" : "failure",
    outputs: {},
    code,
    ...(as === undefined ? {} : { as }),
  };
}

/**
 * What this machine runs for a job in a container: Towerline, which makes it, runs its steps (`steps`) there and
 * removes it. Its result comes where theirs would (`file`).
 */
function contained(
  container: Container,
  steps: Record<string, unknown>,
  routing: JobRouting,
  file: string,
  { options, known, sys }: Pick<Run, "options" | "known" | "sys">,
): Pick<Options, "command" | "contained"> {
  const slots = known?.find((k) => k.name === LOCAL)?.slots ?? 1;
  const share = weightAway({ weight: options.weight ?? routing.weight }) / Math.max(1, slots);
  const spec: ContainSpec = {
    ...{ container, share, steps },
    ...{ result: `${file}.result.json`, files: `${file}.files` },
  };
  writeFileSync(`${file}.contain.json`, JSON.stringify(spec), { mode: 0o600 });
  return { command: [...sys.self, "contain", `${file}.contain.json`], contained: true };
}

/**
 * A job's places, without the user's other machines when its settings only mean them by `local` and its commit may never
 * reach its remote, where they get it from: it waits for this one rather than for a push no one makes. `sent`: the
 * commit is there. `here`: this machine has the labels it needs, or would never run it.
 */
export function placesSent(
  places: string[],
  asked: readonly string[],
  sent: boolean,
  { report }: Pick<Options, "report">,
  background: boolean,
  here = true,
): string[] {
  // The run of a push (`--detach --report`) is queued as it goes: canceled on this machine too when it never comes.
  if (sent || (background && report === true) || asked.includes(MACHINE) || !here || !places.includes(LOCAL))
    return places;
  return places.filter((name) => name !== MACHINE);
}

/** Whether the run's commit is on its remote already (`WorkflowContext.pushed`), for a command. */
async function commitPushed({ options, sys }: Pick<Run, "options" | "sys">): Promise<boolean> {
  if (options.onRemote === true) return true;
  const { commit, branch } = await madeFor(options, sys);
  return commit !== undefined && (await isPushed(commit, sys, branch));
}

/**
 * A workflow's job: each matrix entry a job of the queue that runs its steps (`towerline steps`), as `runEntries` says.
 * Skipped when its `if` says so, or a job it needs didn't pass.
 */
async function runWorkflowJob(
  job: WorkflowJob,
  planned: Planned,
  ended: ReadonlyMap<string, JobEnded>,
  run: Run,
  first: Turn,
  replaced: () => void,
): Promise<JobEnded> {
  const { say, options } = run;
  const { settings } = planned;
  const needs: Needs = Object.fromEntries(
    job.needs.map((id) => {
      const { result, outputs } = ended.get(`${job.workflow.name}/${id}`) as JobEnded;
      return [id, { result, outputs }];
    }),
  );
  const results = Object.values(needs).map((n) => n.result);
  const status: Status = results.includes("cancelled")
    ? "cancelled"
    : results.includes("failure")
      ? "failure"
      : results.includes("skipped")
        ? "skipped"
        : "success";
  const context = await run.contextOf(job.workflow);
  const { github, inputs } = context;
  const contexts: Record<string, Value> = { github, inputs, vars: {}, secrets: {}, needs };
  // No workspace: GitHub gives a job's if, matrix and strategy no `hashFiles` (and a detached run's isn't here).
  const scope: Scope = { contexts, status };
  const routing = jobRouting(settings.routing, job.key);
  const asked = targetsOf(options, routing);
  const container = containerOf(options, routing, run.sys);
  const labels = labelsNeeded(routing, run.sys);
  const hasLabels = hereHas(labels, run.known);
  const able = runnable(job, settings, queueTargets(asked, othersRun(run.known)), options, run.sys);
  if (typeof able === "string") {
    // Since it was checked: the machine that could run it was removed.
    say(able);
    return { result: "failure", outputs: {}, code: RUN_EXIT.failed };
  }
  let wanted = able.places;
  const passed = barredSaid(able.barred);
  if (container !== undefined) {
    const contained = await containerPlaces(job.key, wanted, options, run.known, run.local);
    if (typeof contained === "string") {
      // Since it was checked: its engine stopped.
      say(contained);
      return { result: "failure", outputs: {}, code: RUN_EXIT.failed };
    }
    wanted = contained.places;
  }
  let all: Entry[];
  let entries: { entry: Entry; targets: string[]; given?: Given }[];
  /** Whether it is of some entries of its matrix only: `--entry`, and what the others gave isn't known. */
  let some = false;
  const nameOf = (entry: Entry) => `${job.key}${entryName(entry)}`;
  let strategy: Strategy;
  let runsOnFor: (entry: Entry) => Value = () => null;
  try {
    // A needed job that didn't pass skips this one, as GitHub's default `if: success()` does.
    if (!truthy(evaluate(condition(job.if), scope))) {
      say(`${job.key}: skipped (${job.if === undefined ? "a job it needs didn't pass" : `its if: ${job.if.trim()}`})`);
      return { result: "skipped", outputs: {}, code: 0 };
    }
    const runsOn = field(job.token, "runs-on");
    all = matrixOf(job, scope);
    runsOnFor = (entry) => valueOf(runsOn, { ...scope, contexts: { ...contexts, matrix: entry } });
    // Each entry's runs-on is read here: one that can't be fails the job before any entry is queued. This machine
    // runs the entries `entriesHere` picks (runs-on a notice there, as ever); another target, those whose runs-on
    // names a system it runs. A job only for the user's machines runs this one's entries only (those its others run,
    // when this one runs no jobs, or can't run this one): which run never depends on what is connected.
    const here = entriesHere(all, runsOnFor, container === undefined ? run.local.platform : "linux");
    const suited = (entry: Entry) => container === undefined || containerSuits(runsOnFor(entry), run.local);
    const local = onlyOwn(asked);
    // A pull request's machine runs the entries its plan gave it, of the jobs it named; `--entry`, those it names.
    const only = options.pull?.entries[job.key];
    const named = onlyOf(options, job.key);
    const none = named.filter((name) => !all.some((entry) => nameOf(entry) === name));
    if (none.length > 0) {
      // One it doesn't have is no job of the commit's: nothing is left to run of it.
      const its = named.filter((name) => !none.includes(name));
      run.entries(job.key, its);
      throw new MatrixFailure(`its matrix has no \`${none[0]}\``);
    }
    const known = knownTo(container, run.known);
    const systemsOf = (name: string) => known?.find((k) => k.name === name)?.systems;
    // Of the user's others, those that have its labels, when one it may go to does: then this machine's own entries are
    // left out unless this one has them.
    const having = knownTo(container, knownWith(labels, run.known))?.find((k) => k.name === MACHINE)?.systems;
    const theirs = all.filter((entry) => runsOnSystems(runsOnFor(entry), having));
    const labelled = hasLabels || !wanted.includes(MACHINE) || !otherHas(labels, run.known);
    const runsHere = runsJobsHere(run.known ?? []) && able.barred[LOCAL] === undefined && labelled;
    const own = runsHere || theirs.length === 0 ? here : theirs;
    // One asked for by name is never left out: with no target that runs it, it fails, saying so.
    const asks = (entry: Entry) => named.includes(nameOf(entry));
    // What passed already isn't run again, but for what was asked for: the entries named, or the job.
    const had = (entry: Entry) =>
      asks(entry) || (named.length === 0 && run.asked(job.key)) ? undefined : run.given.get(nameOf(entry));
    // Where one that passed already could run is of no matter: what it gave counts.
    let mine = all.filter(
      (entry) =>
        asks(entry) ||
        had(entry) !== undefined ||
        ((!local || own.includes(entry)) && (only === undefined || only.includes(entryKey(entry)))),
    );
    // Those for other systems are left out here as ever, and yet are the job's.
    some = named.length > 0 && all.some((entry) => !mine.includes(entry));
    const others = named.length === 0 ? [] : mine.filter((entry) => !asks(entry) && had(entry) === undefined);
    if (others.length > 0 && run.needed(job.key)) {
      // Those that need it would get what some of its entries gave as if it were all.
      say(`${job.key}: runs ${others.map(nameOf).join(", ")} too: what it gave isn't known, and another job needs it`);
    } else if (others.length > 0) {
      some = true;
      mine = mine.filter((entry) => !others.includes(entry));
    }
    entries = mine.map((entry) => {
      const given = had(entry);
      if (given !== undefined) return { entry, targets: [], given };
      const could = wanted.filter((t) =>
        t === LOCAL ? here.includes(entry) && suited(entry) : runsOnSystems(runsOnFor(entry), systemsOf(t)),
      );
      const sent = placesSent(could, asked, context.pushed, options, run.background !== undefined, hasLabels);
      return { entry, targets: planned.away && context.pushed ? placesAway(sent, labels, run.known) : sent };
    });
    const given = field(job.token, "strategy");
    strategy = {
      failFast: truthy(valueOf(field(given, "fail-fast"), scope) ?? true),
      maxParallel: Number(valueOf(field(given, "max-parallel"), scope) ?? entries.length) || entries.length,
    };
  } catch (error) {
    if (!(error instanceof ExpressionFailure || error instanceof MatrixFailure)) throw error;
    // Its if, matrix or strategy can't be read (a needed job's output that isn't there): it fails, saying why.
    say(`${job.key}: can't run: ${(error as Error).message}`);
    return { result: "failure", outputs: {}, code: 1 };
  }
  if (entries.length === 0) {
    say(`${job.key}: skipped (its matrix's \`exclude\` leaves no entry)`);
    return { result: "skipped", outputs: {}, code: 0 };
  }
  const running = entries.filter(({ given }) => given === undefined);
  if (running.length > 1) run.several = true;
  run.entries(
    job.key,
    running.map(({ entry }) => nameOf(entry)),
  );
  const how = await runEntries(
    entries.map(({ entry, targets, given }) => {
      const name = nameOf(entry);
      return {
        name,
        ...(given === undefined ? {} : { given }),
        ...(run.before?.ended(name) === undefined ? {} : { before: true as const }),
        // A job with no matrix has one, named as the job: what that gave is said of the job.
        gave: (its: Given) => (name === job.key ? undefined : run.gave(name, its)),
        // As the run's jobs do: in the working tree, or in the slot of the job that started the run.
        inTurn: planned.inTurn && (Boolean(run.sys.env.TOWERLINE_JOB) || targets.includes(LOCAL)),
        lenient: () => continuesOnError(job, scope, entry),
        start: async (turn, stopped) => {
          const ended = run.before?.ended(name);
          if (ended !== undefined) {
            const gives = field(job.token, "outputs") !== undefined;
            return endedBefore(ended, { key: job.key, gives }, run, turn, stopped);
          }
          if (targets.length > 0) {
            const runsOn = labelsOf(runsOnFor(entry));
            // As GitHub numbers them: among all the job's entries, those for other systems too.
            const [index, total] = [all.indexOf(entry), all.length];
            const given = { job, settings, entry, targets, runsOn, index, total, strategy, needs, context };
            return runEntry(given, run, turn, stopped);
          }
          // Never passed for not running: it fails, saying where it could have.
          const where = `none of its targets (${asked.join(", ")}) runs ${text(runsOnFor(entry))}`;
          say(
            `${name}: can't run: ${where}${container === undefined ? "" : `, in the container it asks for (Linux, ${archOf(run.local)})`}${passed === "" ? "" : `; it can't run ${passed}`}`,
          );
          return { result: "failure", outputs: {}, code: RUN_EXIT.failed, unrun: true };
        },
      };
    }),
    strategy,
    run,
    first,
    replaced,
  );
  return { ...how, ...(some ? { some } : {}), ...(running.length === 0 ? { reused: true } : {}) };
}

/** How one entry ended; `unrun` when its steps never ran. */
type EntryEnded = JobEnded & { unrun?: true };

/** A matrix entry to run (`runEntries`). */
interface EntryToRun {
  name: string;
  /** Whether it takes its turn with the job's others that do. */
  inTurn: boolean;
  /** What it gave, when it passed already (`--reuse`): it doesn't run. */
  given?: Given;
  /** Whether it ended in the run before this one (`--finish`): how is known before any other is queued. */
  before?: true;
  /** Told what it gave, once it passed. */
  gave(given: Given): void;
  /** Whether the job goes on when it fails (`continue-on-error`). */
  lenient(): boolean;
  start(turn: Turn, stopped: Stopped): Promise<EntryEnded>;
}

/**
 * A job's matrix entries, at the same time, in their order: as many as its `max-parallel` says, those that take turns
 * one by one. With `fail-fast`, the first that fails cancels those that run or wait, and no other starts. One canceled
 * by its user stops only itself. The job failed when an entry did, with the code of the first in their order that did.
 */
async function runEntries(
  entries: readonly EntryToRun[],
  { failFast, maxParallel }: Strategy,
  run: Run,
  first: Turn,
  replaced: () => void,
): Promise<JobEnded> {
  const ended = new Map<EntryToRun, EntryEnded>();
  for (const entry of entries) {
    if (entry.given === undefined) continue;
    ended.set(entry, { ...entry.given, code: 0 });
    entry.gave(entry.given);
  }
  const left = new Set(
    entries.filter((entry) => !ended.has(entry)).sort((a, b) => Number(b.before === true) - Number(a.before === true)),
  );
  /** Those that came to the queue, now or before. */
  const came = new Set<EntryToRun>(ended.keys());
  /** Those that run or wait, and how fail-fast cancels each. */
  const live = new Map<EntryToRun, { going: Promise<void>; cut(): void }>();
  let failedFirst: EntryToRun | undefined;
  let newer = false;
  let broken: { error: unknown } | undefined;
  let next: Turn | undefined = first;
  for (;;) {
    for (const entry of left) {
      if (run.signal !== undefined || newer || broken !== undefined || failedFirst !== undefined) break;
      if (live.size >= maxParallel) break;
      if (entry.before === undefined && [...live.keys()].some((other) => other.before)) break;
      if (entry.inTurn && [...live.keys()].some((other) => other.inTurn)) continue;
      left.delete(entry);
      const turn = next ?? run.turn();
      next = undefined;
      // Canceled for another's failure: through the agent, as `towerline cancel` does, wherever it runs. One not in the
      // queue yet doesn't come in, or is canceled as it does.
      let cut = false;
      let id: string | undefined;
      const cancel = () => {
        if (cut && id !== undefined) void cancelJob(run.dir, id);
      };
      const stopped: Stopped = {
        yes: false,
        get signal() {
          return run.signal ?? (cut ? "SIGTERM" : undefined);
        },
      };
      const queued = (job: Job) => {
        id = job.id;
        came.add(entry);
        turn.done();
        cancel();
      };
      run.goes(1);
      const going = entry
        .start({ ...turn, queued }, stopped)
        .then((how) => {
          if (stopped.replaced) {
            newer = true;
            replaced();
          }
          if (cut && how.result !== "success") return;
          ended.set(entry, how);
          if (how.result === "cancelled") return;
          if (how.result === "success" && how.code === 0) {
            entry.gave({ result: "success", outputs: how.outputs });
            return;
          }
          // The job's failure, not Towerline's: an entry that never ran fails the job all the same.
          if (how.unrun === undefined && entry.lenient()) {
            run.say(`${entry.name} failed; the job goes on (continue-on-error)`);
            if (id !== undefined) run.allowed(id);
            ended.set(entry, { ...how, result: "success", code: 0 });
            entry.gave({ result: "success", outputs: how.outputs });
            return;
          }
          if (!failFast || failedFirst !== undefined) return;
          failedFirst = entry;
          for (const [other, { cut }] of live) if (other !== entry) cut();
        })
        .catch((error) => {
          broken ??= { error };
        })
        .finally(() => {
          run.goes(-1);
          turn.done();
          live.delete(entry);
        });
      live.set(entry, {
        going,
        cut() {
          cut = true;
          run.say(`${entry.name}: canceled (fail-fast: ${failedFirst?.name} failed)`);
          cancel();
        },
      });
    }
    if (live.size === 0) break;
    run.goes(-1);
    await Promise.race([...live.values()].map(({ going }) => going));
    run.goes(1);
  }
  if (broken !== undefined) throw broken.error;
  if (failedFirst !== undefined) {
    for (const { name } of left) run.say(`${name}: not run (fail-fast: ${failedFirst.name} failed)`);
  }
  const all = entries.flatMap((entry) => ended.get(entry) ?? []);
  // Each entry says every output of the job, an empty one for what it didn't set: that replaces none, as on GitHub.
  const outputs: Record<string, string> = {};
  for (const how of all)
    for (const [name, text] of Object.entries(how.outputs))
      if (text !== "" || outputs[name] === undefined) outputs[name] = text;
  // One that failed says how the job ended, before one canceled.
  const bad = all.filter((how) => how.result !== "success" || how.code !== 0);
  const worst = bad.find((how) => how.result !== "cancelled") ?? bad[0];
  const partial = came.size < entries.length ? { partial: true as const } : {};
  if (worst !== undefined) {
    return {
      ...partial,
      result: worst.result === "cancelled" ? "cancelled" : "failure",
      outputs,
      code: worst.code === 0 ? 1 : worst.code,
      ...(worst.as === undefined ? {} : { as: worst.as }),
    };
  }
  // Stopped before every entry ran: it didn't pass.
  if (left.size > 0) {
    return { ...partial, result: "cancelled", outputs, code: 128 + constants.signals[run.signal ?? "SIGTERM"] };
  }
  return { ...partial, result: "success", outputs, code: 0 };
}

/** Asks the agent to cancel a job of the run's: one that ended meanwhile, or an agent that went away, has none to. */
async function cancelJob(dir: string, id: string): Promise<void> {
  try {
    const path = `/v1/jobs/${encodeURIComponent(id)}/cancel`;
    await new AgentClient(paths(dir).socket).request("POST", path, undefined, AbortSignal.timeout(5000));
  } catch {
    // Its run goes on to its own end.
  }
}

/** One matrix entry of a workflow's job, as its run works it out. */
interface EntryRun {
  job: WorkflowJob;
  settings: Settings;
  entry: Entry;
  targets: string[];
  runsOn: string[];
  index: number;
  total: number;
  strategy: Strategy;
  needs: Needs;
  context: WorkflowContext;
}

/** One matrix entry of a job, run through the queue: how it ended, from what its step runner wrote. */
async function runEntry(
  { job, settings, entry, targets, runsOn, index, total, strategy, needs, context }: EntryRun,
  run: Run,
  turn: Turn,
  stopped: Stopped,
): Promise<EntryEnded> {
  const { github, inputs, pushed } = context;
  const routing = jobRouting(settings.routing, job.key);
  const container = containerOf(run.options, routing, run.sys);
  // By its workflow too: two of them may each have a `check`.
  const file = join(run.temp, `${encodeURIComponent(job.key)}-${index}`);
  const result = `${file}.result.json`;
  // A pull request's run on GitHub's machine is another target's: what it kept there would go with that machine.
  const files = run.sys.env[HERE_VAR] ? {} : { files: `${file}.files` };
  const spec: StepsSpec = {
    file: job.workflow.file,
    job: job.id,
    entry,
    needs,
    github: { ...github, job: job.id },
    inputs,
    strategy: {
      "fail-fast": strategy.failFast,
      "job-index": index,
      "job-total": total,
      "max-parallel": strategy.maxParallel,
    },
    result,
    ...files,
  };
  const specFile = `${file}.json`;
  writeFileSync(specFile, JSON.stringify(spec), { mode: 0o600 });
  // For a target that runs it itself: the same, but nothing of this machine's (its folder, its user, the paths here of
  // its result and files), which its step runner there says for itself.
  const { result: _, files: __, ...there } = spec;
  // The tools to set up first, by name and version: each target installs them its own way.
  const tools = toolsOf(
    job,
    { ...ACTIONS, ...settings.actions },
    {
      contexts: { github, inputs, needs, matrix: entry, strategy: spec.strategy, vars: {}, secrets: {} },
      status: "success",
    },
    routing.env,
  );
  const request = {
    spec: { ...there, github: { ...spec.github, workspace: "", actor: "" } },
    runsOn,
    ...(Object.keys(tools).length === 0 ? {} : { tools }),
    ...(pushed ? { pushed: true } : {}),
    ...(settings.dispatcher === undefined ? {} : { dispatcher: settings.dispatcher }),
    ...(container === undefined ? {} : { container }),
  };
  const { code, as } = await queueJob(
    job.key,
    {
      name: `${job.key}${entryName(entry)}`,
      again: {
        job: job.key,
        ...(entryName(entry) === "" ? {} : { entry: `${job.key}${entryName(entry)}` }),
        ...once(run.options),
      },
      ...(container === undefined
        ? { command: [...run.sys.self, "steps", specFile] }
        : contained(container, request.spec, routing, file, run)),
      targets,
      steps: { request, result, ...files },
    },
    routing,
    run.sys.env,
    run,
    turn,
    stopped,
  );
  const its = as === undefined ? {} : { as };
  if (existsSync(result)) {
    const ended = JSON.parse(readFileSync(result, "utf8")) as { result: JobResult; outputs: Record<string, string> };
    return { ...ended, ...(stopped.yes ? { result: "cancelled" as const } : {}), code, ...its };
  }
  // It never ran its steps: it left the queue, was canceled while it waited, or Towerline couldn't run it.
  return {
    result: stopped.yes || code === 130 || code === 143 ? "cancelled" : "failure",
    outputs: {},
    code: code === 0 ? 1 : code,
    unrun: true,
    ...its,
  };
}

/** What a run says of its jobs this once, over their settings: kept, for when one is run again. */
function once({ on, container, weight, locks }: Options): Omit<Again, "job" | "entry" | "folder"> {
  return {
    ...(on === undefined ? {} : { on }),
    ...(container === undefined ? {} : { container }),
    ...(weight === undefined ? {} : { weight }),
    ...(locks === undefined ? {} : { locks }),
  };
}

/** Where a job may go: `--on` this once, else its settings' targets. */
function targetsOf(options: Options, routing: JobRouting): string[] {
  return options.on === undefined ? routing.targets : [options.on];
}

/** The queue's targets a job of a run may go to: a workflow's, those that can run it. */
function placesOf(
  { key, settings, job }: Pick<Planned, "key" | "settings" | "job">,
  options: Options,
  sys: Pick<System, "env">,
): string[] {
  const listed = targetsOf(options, jobRouting(settings.routing, key));
  const places = queueTargets(listed);
  if (job === undefined) return places;
  const able = runnable(job, settings, places, options, sys);
  if (typeof able !== "string") return able.places;
  // `local` is the user's other machines too: one of them may take what this one can't.
  const theirs = runnable(job, settings, queueTargets(listed, true), options, sys);
  return typeof theirs === "string" ? places : theirs.places;
}

/**
 * Says, as a blocker, where a job can't go against the agent's targets (this machine's slots when none runs): what
 * `run` checks before it queues anything, so a listing never says "runs here" of a job a run refuses. With no agent,
 * a cloud target is taken as able: whether it can run jobs now (GitHub's login), and takes a run's commit (pushed,
 * clean), is the agent's to say when it runs.
 */
export async function placeJobs(found: readonly ProjectJob[], sys: System): Promise<KnownTarget[]> {
  const known = await knownTargets(sys);
  const own = localAs(sys, known);
  // Asked of git once for each workflow, not for each of its jobs.
  const contexts = new Map<Workflow, Promise<Record<string, Value>>>();
  const contextOf = (workflow: Workflow) => {
    const context = contexts.get(workflow) ?? githubContext(workflow, { command: [] }, sys);
    contexts.set(workflow, context);
    return context;
  };
  for (const job of found) {
    if (own !== sys) job.local = { platform: own.platform, arch: archOf(own) };
    // A command whose targets have none of the user's machines is said as such by the listing.
    if (job.run !== undefined && !runsCommand(job)) continue;
    const places =
      job.run === undefined
        ? queueTargets(job.targets, othersRun(known))
        : commandPlaces(
            job.key,
            job.targets,
            commandSystems(job),
            knownTo(job.container, known),
            systemOf(job) ?? own.platform,
            own,
          );
    const { barred = {} } = job;
    const open = typeof places === "string" ? places : places.filter((name) => barred[name] === undefined);
    if (open.length === 0) {
      // None of them can run it: this machine's own reasons are its blockers already.
      if (job.blockers.length === 0) job.blockers.push(`it can't run ${barredSaid(barred)}`);
      else {
        // A target there is that has reasons of its own.
        const own = Object.entries(barred).filter(
          ([name, reasons]) =>
            known.some((k) => k.name === name) && reasons.join("; ") !== (barred[LOCAL] ?? []).join("; "),
        );
        if (own.length > 0) job.notes.push(`nor ${barredSaid(Object.fromEntries(own))}`);
      }
      continue;
    }
    const labelled = typeof open === "string" ? open : labelledPlaces(job, open, known);
    const able =
      typeof labelled === "string" || job.container === undefined
        ? labelled
        : await containerPlaces(job.key, labelled, {}, known, sys);
    const suited = typeof able === "string" ? able : await containedPlaces(job, able, known, own, contextOf);
    const problem = typeof suited === "string" ? suited : placementProblem(job.key, suited.places, job.weight, known);
    if (problem !== undefined) job.blockers.push(problem.slice(job.key.length).replace(/^: /, "").trim());
    else {
      if (typeof suited === "object" && suited.why !== undefined) {
        job.uncontained = true;
        job.notes.push(`not here, where it would be in a container: ${suited.why}`);
      }
      const without = lacking(job.labels, known.find((k) => k.name === LOCAL)?.labels ?? job.labels);
      if (without.length > 0 && listedHere(job)) {
        job.unlabelled = true;
        job.notes.push(`not here: this machine doesn't have ${labelsNamed(without)}`);
      }
      if (job.run === undefined) job.notes.push(...awayNotes(queueTargets(job.targets), known));
      // Of those there are: a target this machine didn't turn on is no one's to miss.
      const missed = Object.entries(barred).filter(([name]) => known.some((k) => k.name === name));
      if (missed.length > 0) job.notes.push(`not ${barredSaid(Object.fromEntries(missed))}`);
      if (job.blockers.length > 0 && job.barred !== undefined) job.elsewhere = true;
    }
  }
  return known;
}

/** Of the places of a listed job, those that have its labels: a cloud needs none. Or why it has none. */
export function labelledPlaces(
  { key, labels, run, runsOn, container }: Pick<ProjectJob, "key" | "labels" | "run" | "runsOn" | "container">,
  places: string[],
  known: readonly KnownTarget[],
): string[] | string {
  // A command's system is its settings' to say; a workflow's job may have an entry for each.
  const named = run === undefined || container !== undefined ? new Set() : systemsNamed(runsOn ?? []);
  const runs = (system: string) => named.size === 0 || named.has(system);
  const able = places.filter((name) =>
    name === LOCAL ? hereHas(labels, known) : name !== MACHINE || otherHas(labels, known, runs),
  );
  if (labels.length === 0 || able.length > 0) return able;
  const others = (known.find((k) => k.name === MACHINE)?.machines ?? []).filter((its) => runs(its.system));
  const has = known.find((k) => k.name === LOCAL)?.labels ?? [];
  return `${key}: ${noneHas(labels, [has, ...others.map((its) => its.labels)])}`;
}

/**
 * Of the places of a listed job, those its entries go to once it is in a container, as its run finds them: this
 * machine's is Linux, on its processor. Why this one isn't among them, or why an entry has none.
 */
async function containedPlaces(
  { key, job, container, targets }: ProjectJob,
  able: string[] | { places: string[]; why?: string },
  known: readonly KnownTarget[],
  own: Pick<System, "arch">,
  contextOf: (workflow: Workflow) => Promise<Record<string, Value>>,
): Promise<{ places: string[]; why?: string } | string> {
  const { places, ...rest } = Array.isArray(able) ? { places: able } : able;
  const asks = job && asksBefore(job, "linux", await contextOf(job.workflow));
  // Unknown yet, or none at all: its run skips one whose `exclude` leaves no entry.
  if (asks === undefined || asks.length === 0) return { places, ...rest };
  const theirs = knownTo(container, known);
  const goes = (name: string, { runsOn, here }: Ask) =>
    name === LOCAL
      ? here && containerSuits(runsOn, own)
      : runsOnSystems(runsOn, theirs?.find((k) => k.name === name)?.systems);
  // One for the user's machines alone leaves out its entries for other systems, as its run does.
  const mine = onlyOwn(targets) ? asks.filter(({ here }) => here) : asks;
  const said = (some: Ask[]) => [...new Set(some.map(({ runsOn }) => labelsOf(runsOn).join(", ")))].join("; ");
  const nowhere = mine.filter((ask) => !places.some((name) => goes(name, ask)));
  if (nowhere.length > 0) {
    return `${key}: none of its targets (${targets.join(", ")}) runs ${said(nowhere)}, in the container it asks for (Linux, ${archOf(own)})`;
  }
  const suited = places.filter((name) => mine.some((ask) => goes(name, ask)));
  if (!places.includes(LOCAL) || suited.includes(LOCAL)) return { places: suited, ...rest };
  return { places: suited, why: `it runs on ${said(mine)}, and this machine's are Linux ${archOf(own)}` };
}

/**
 * The targets the agent has, without starting one: with none running, this machine's `local` and its slots, and the
 * cloud targets an agent started here would have (`TOWERLINE_TARGETS`, else `config.json`'s `targets`).
 */
async function knownTargets(sys: System): Promise<KnownTarget[]> {
  const dir = folder(sys.env, sys.platform, sys.home);
  const info = await new AgentClient(paths(dir).socket).info(1000).catch(() => undefined);
  if (info !== undefined) {
    return keysHere(await targetsHereFor(info, {}, dir, sys), sys.env, serviceOf(info));
  }
  let config: Config | undefined;
  try {
    config = readConfig(paths(dir));
  } catch {
    // A config.json that can't be read: the slots are the agent's to say when it starts.
  }
  const cloud = cloudTargetNames(sys.env, config?.targets).flatMap((name) => {
    const kind = cloudTargetKind(name);
    return kind === undefined ? [] : [{ name, systems: [...kind.systems] }];
  });
  return [
    config === undefined
      ? { name: LOCAL }
      : {
          name: LOCAL,
          slots: config.slots,
          // A runner's are its router's to say.
          labels: (config.router === undefined ? config.labels : readRouter(paths(dir).router)?.labels) ?? [],
          ...(config.slots === 0 ? { unavailable: NO_SLOTS } : {}),
        },
    ...(config?.listen === undefined ? [] : [{ name: MACHINE }]),
    ...cloud,
  ];
}

/**
 * Why the jobs of a plan can't be queued where they go (`placementProblem`), against the targets the agent has: asked
 * before the first is queued, so a run never stops halfway for it. Nothing when they can, or when no agent answers
 * (queueing says why then).
 */
export async function misplacement(
  found: { settings: Settings; jobs: readonly WorkflowJob[]; command?: string },
  options: Options,
  dir: string,
  sys: System,
  background: boolean,
  note: (text: string) => void,
): Promise<string | undefined> {
  const known = await agentTargets(options, dir, sys);
  if (known === undefined) return undefined;
  const own = localAs(sys, known);
  const keys = found.command === undefined ? found.jobs.map((job) => job.key) : [found.command];
  // Each note once, whatever number of its jobs it is true of.
  const said = new Set<string>();
  const once = (text: string) => {
    if (!said.has(text)) note(text);
    said.add(text);
  };
  // What its settings ask that a target doesn't give: the target's own limit holds.
  for (const text of roomNotes(found.settings.routing.maxJobs, known)) once(text);
  let pushed: boolean | undefined;
  for (const key of keys) {
    const routing = jobRouting(found.settings.routing, key);
    const listed = targetsOf(options, routing);
    const container = containerOf(options, routing, sys);
    const platform = platformOf(key, found.settings, options, own);
    let places =
      found.command === undefined
        ? queueTargets(listed, othersRun(known))
        : commandPlaces(
            key,
            listed,
            commandSystems({ ...routing, container }),
            knownTo(container, known),
            platform,
            own,
          );
    if (typeof places === "string") return places;
    const job = found.jobs.find((one) => one.key === key);
    const able = job === undefined ? { places, barred: {} } : runnable(job, found.settings, places, options, sys);
    if (typeof able === "string") return able;
    places = able.places;
    // Of the targets there are: one this machine didn't turn on is no one's to miss.
    const barred = barredSaid(
      Object.fromEntries(Object.entries(able.barred).filter(([name]) => known.some((k) => k.name === name))),
    );
    if (container !== undefined) {
      const contained = await containerPlaces(key, places, options, known, sys);
      if (typeof contained === "string") return contained;
      if (contained.why !== undefined)
        once(`${key} needs a container, and ${contained.why}: it goes to ${contained.places.join(", ")}`);
      places = contained.places;
    }
    // Only where it will be sent: the room of a machine that won't get it is none.
    if (places.includes(MACHINE)) pushed ??= await commitPushed({ options, sys });
    const here = hereHas(labelsNeeded(routing, sys), known);
    const sent = placesSent(places, listed, pushed === true, options, background, here);
    const problem = placementProblem(key, sent, options.weight ?? routing.weight, known);
    if (problem !== undefined) return barred === "" ? problem : `${problem}; it can't run ${barred}`;
    if (barred !== "") {
      const to = sent.filter((name) => known.some((k) => k.name === name));
      once(`${key} can't run ${barred}: it goes to ${to.join(", ")}`);
    }
    // Of those its settings list: the user's others, which `local` has too, are no one's to miss. A command runs on the
    // user's machines only, whatever else its targets list.
    if (found.command === undefined) for (const text of awayNotes(queueTargets(listed), known)) once(text);
    const every = lockList([...(options.locks ?? []), ...routing.locks]);
    if (sent.some((on) => new Set(locksAt({ ...routing, locks: every }, on)).size > MAX_LOCKS))
      return `\`${key}\` would name more than ${MAX_LOCKS} locks: its own (${SETTINGS_FILE}) and the run's \`--lock\``;
  }
  return undefined;
}

/** An agent's targets for the jobs of this folder's repository, or the run's: other machines may run only some. */
async function targetsHereFor(
  info: AgentInfo,
  options: Pick<Options, "commit" | "branch" | "repo" | "pr">,
  dir: string,
  sys: System,
): Promise<KnownTarget[]> {
  const all = info.targets ?? [{ name: LOCAL, slots: info.slots }];
  if (!othersRun(all)) return all;
  const { repo } = await madeFor(options, sys);
  return (repo === undefined ? undefined : await new AgentClient(paths(dir).socket).targetsFor(repo)) ?? all;
}

/**
 * The agent's targets, started when none runs; nothing when it can't be (queueing says why then), or on `signal`, which
 * ends the wait for it.
 */
export async function agentTargets(
  options: Options,
  dir: string,
  sys: System,
  signal?: AbortSignal,
): Promise<KnownTarget[] | undefined> {
  try {
    const info = await ensureAgent(dir, {
      self: sys.self,
      start: starter(sys),
      ...(signal === undefined ? {} : { signal }),
    });
    return keysHere(await targetsHereFor(info, options, dir, sys), sys.env, serviceOf(info));
  } catch {
    return undefined;
  }
}

/** A queue job's options for a job of the project: the run's, with the job's weight and targets unless it says them. */
function placed(options: Options, routing: JobRouting, sys: Pick<System, "env">): Options {
  const { job: _, on: __, container: ___, ...rest } = options;
  const locks = lockList([...(options.locks ?? []), ...routing.locks]);
  const labels = labelsNeeded(routing, sys);
  return {
    ...rest,
    weight: options.weight ?? routing.weight,
    targets: queueTargets(targetsOf(options, routing)),
    ...(locks.length === 0 ? {} : { locks }),
    ...(routing.locksOn === undefined ? {} : { locksOn: routing.locksOn }),
    ...(labels.length === 0 ? {} : { labels }),
    // Its project's most jobs at once on its targets: `--on` runs it there this once, under the same limit.
    ...(routing.maxJobs === undefined ? {} : { maxJobs: routing.maxJobs }),
  };
}

/** Whether a job's `continue-on-error` holds for an entry: its failure then fails neither the job nor the run. */
function continuesOnError(job: WorkflowJob, scope: Scope, entry: Entry): boolean {
  try {
    const given = field(job.token, "continue-on-error");
    return truthy(valueOf(given, { ...scope, contexts: { ...scope.contexts, matrix: entry } }));
  } catch {
    return false;
  }
}

/** A `runs-on` as the labels of the runner it asks for: `{ group, labels }` names its runners by their labels. */
function labelsOf(runsOn: Value): string[] {
  const labels =
    runsOn !== null && typeof runsOn === "object" && !Array.isArray(runsOn) ? (runsOn.labels ?? []) : (runsOn ?? []);
  return (Array.isArray(labels) ? labels : [labels]).map((label) => text(label));
}

/** The `github` context of a run here: its commit, branch and repository, and the event (a dispatch when it can be). */
export async function githubContext(workflow: Workflow, options: Options, sys: System): Promise<Record<string, Value>> {
  const made = await madeFor(options, sys);
  const repository = made.repo === undefined ? "" : (/[:/]([^/:]+\/[^/]+?)(?:\.git)?$/.exec(made.repo)?.[1] ?? "");
  // A pull request's run (`towerline pull-request run`): its event, and the branches it is between.
  const pull = options.pull?.event.pull_request as { head?: { ref?: unknown }; base?: { ref?: unknown } } | undefined;
  return {
    event_name: options.pull !== undefined ? "pull_request" : workflow.dispatch ? "workflow_dispatch" : "push",
    event: options.pull?.event ?? {},
    sha: made.commit ?? "",
    ref: made.branch === undefined ? "" : `refs/heads/${made.branch}`,
    ref_name: made.branch ?? "",
    ref_type: "branch",
    head_ref: typeof pull?.head?.ref === "string" ? pull.head.ref : "",
    base_ref: typeof pull?.base?.ref === "string" ? pull.base.ref : "",
    repository,
    repository_owner: repository.split("/")[0] ?? "",
    workspace: sys.cwd,
    workflow: workflow.title ?? workflow.file,
    actor: sys.env.USER ?? "",
    run_id: "1",
    run_number: "1",
    run_attempt: "1",
    server_url: "https://github.com",
    action: "",
    token: "",
  };
}

/** A dispatch's inputs, each its default: what `inputs` says when the job is started by hand with none given. */
function dispatchInputs(workflow: Workflow): Record<string, Value> {
  const inputs = field(field(field(workflow.root, "on"), "workflow_dispatch"), "inputs");
  const none: Scope = { contexts: {}, status: "success" };
  const said = valueOf(inputs, none);
  if (said === null || typeof said !== "object" || Array.isArray(said)) return {};
  return Object.fromEntries(
    Object.entries(said).map(([name, input]) => [
      name,
      input !== null && typeof input === "object" && !Array.isArray(input)
        ? ((input as Record<string, Value>).default ?? "")
        : "",
    ]),
  );
}
