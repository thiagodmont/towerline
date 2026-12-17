import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { ACTIONS, type ActionUse } from "./actions.ts";
import type { Io } from "./cli.ts";
import { AgentClient, ensureAgent } from "./client.ts";
import { type Config, readConfig } from "./config.ts";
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
import { starter } from "./launchd.ts";
import { lockList, MAX_LOCKS } from "./model.ts";
import { folder, paths } from "./paths.ts";
import {
  awayNotes,
  cloudTargetNames,
  type JobRouting,
  jobRouting,
  type KnownTarget,
  keysHere,
  LOCAL,
  placementProblem,
  roomNotes,
  routingProblems,
} from "./routing.ts";
import { type Background, isPushed, madeFor, type Options, RUN_EXIT, runHere, type Stopped } from "./run.ts";
import { commitFiles, NO_SETTINGS, readSettings, SETTINGS_FILE, type Settings, treeFiles } from "./settings.ts";
import type { JobResult, StepsSpec } from "./steps.ts";
import type { StopSignal, System } from "./system.ts";
import { cloudTargetKind } from "./targets.ts";
import {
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
  toolsOf,
  WORKFLOWS_DIR,
  type Workflow,
  type WorkflowJob,
} from "./workflows.ts";

/**
 * Where a project's jobs come from (docs/PLAN.md › Workflow jobs): its workflows in `.towerline/workflows` first;
 * one-command jobs from its settings next. Each source lists its jobs, with what keeps each from running here.
 */
export interface JobSource {
  read(root: string): { jobs: ProjectJob[]; problems: string[] };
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
  /** A one-command job's command. */
  run?: string;
}

/** The first source: the workflows in `.towerline/workflows`, read with GitHub's own parser. */
export const workflowSource: JobSource = {
  read(root) {
    const settings = readSettings(root);
    if (typeof settings === "string") return { jobs: [], problems: [settings] };
    const workflows = readWorkflows(root, settings);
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
        return [{ key, file: SETTINGS_FILE, needs: [], blockers: [], notes: [], ...placement(routing), run: job.run }];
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

function placement(routing: JobRouting): Pick<ProjectJob, "targets" | "weight" | "locks"> {
  return { targets: routing.targets, weight: routing.weight, locks: routing.locks };
}

export function projectJob(job: WorkflowJob, settings: Settings = NO_SETTINGS): ProjectJob {
  return {
    key: job.key,
    file: job.workflow.file,
    ...(job.title === undefined ? {} : { title: job.title }),
    needs: job.needs,
    blockers: job.blockers,
    notes: job.notes,
    ...placement(jobRouting(settings.routing, job.key)),
  };
}

/** Whether a job runs on this machine: nothing keeps it from it, and its targets have `local`. */
export function runsHereNow(job: ProjectJob): boolean {
  return job.blockers.length === 0 && job.targets.includes(LOCAL);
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
  const known = await placeJobs(found, sys);
  const problems = sources.flatMap((s) => s.problems);
  const settings = readSettings(root);
  const sets = typeof settings === "string" ? {} : settings.routing.sets;
  const watch = typeof settings === "string" ? {} : (settings.watch ?? {});
  const maxJobs = typeof settings === "string" ? {} : (settings.routing.maxJobs ?? {});
  if (json) {
    const listed = found.map((j) => ({ ...j, runsHere: runsHereNow(j) }));
    io.out(`${JSON.stringify({ schema: 1, root, jobs: listed, sets, watch, maxJobs, problems })}\n`);
  } else {
    for (const problem of problems) io.err(`towerline jobs: ${problem}\n`);
    if (found.length === 0 && problems.length === 0) {
      io.err(
        `towerline jobs: no jobs: a project's are the jobs of its workflows in ${WORKFLOWS_DIR} (GitHub Actions' syntax)\n`,
      );
    }
    listJobs(found, io);
    for (const [name, keys] of Object.entries(sets)) io.out(`set ${name}: ${keys.join(", ")}\n`);
    for (const [branch, set] of Object.entries(watch)) {
      io.out(`watch ${branch}: its new commits run the set ${set} (while the agent runs)\n`);
    }
    for (const [name, most] of Object.entries(maxJobs)) {
      io.out(`target ${name}: at most ${most} of its jobs at once\n`);
    }
    for (const note of roomNotes(maxJobs, known)) io.err(`towerline jobs: ${note}\n`);
  }
  return problems.length > 0 ? 1 : 0;
}

/** Jobs as `towerline jobs` lists them: one a line, its key padded, then whether it runs here, its needs and notes. */
export function listJobs(found: readonly ProjectJob[], io: Io): void {
  const width = Math.max(0, ...found.map((j) => j.key.length));
  for (const job of found) {
    const local = job.targets.includes(LOCAL);
    const said = [
      job.blockers.length > 0
        ? `can't run here: ${job.blockers.join("; ")}`
        : local
          ? "runs here"
          : job.run === undefined
            ? "runs elsewhere"
            : "doesn't run here (its targets don't have `local`)",
      ...(job.targets.length === 1 && local ? [] : [`on ${job.targets.join(", ")}`]),
      ...(job.weight === 1 ? [] : [`weight ${job.weight}`]),
      ...(job.locks.length === 0 ? [] : [`locks ${job.locks.join(", ")}`]),
      ...(job.run === undefined ? [] : [`runs \`${job.run}\``]),
      ...(job.needs.length === 0 ? [] : [`needs ${job.needs.join(", ")}`]),
      ...job.notes,
    ];
    io.out(`${job.key.padEnd(width)}  ${said.join(" · ")}\n`);
  }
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
  const job = planned[0] as WorkflowJob;
  const contexts = { github, inputs: dispatchInputs(job.workflow), vars: {}, secrets: {}, needs: {} };
  const scope: Scope = { contexts, status: "success" };
  try {
    const runsOn = field(job.token, "runs-on");
    const here = entriesHere(
      matrixOf(job, scope),
      (entry) => valueOf(runsOn, { ...scope, contexts: { ...contexts, matrix: entry } }),
      platform,
    );
    return here.length > 1;
  } catch {
    return true;
  }
}

/** Each job's result and outputs, for the `needs` of those after it. */
type Needs = StepsSpec["needs"];

/** A job's `strategy`, read. */
interface Strategy {
  failFast: boolean;
  maxParallel: number;
}

/**
 * `towerline run --job <workflow>/<job>`: the job, and those it needs before it, each matrix entry a job of the queue
 * that runs the steps here (`towerline steps`), in the repository's root. Exits with the first failing one's code.
 */
/**
 * The jobs `towerline run --job` runs, in order, as the project's `.towerline` files say them: the working tree's, or a
 * commit's (one run in a checkout of it). Or why not, with the exit code that says so.
 */
export async function jobPlan(
  options: Options,
  sys: System,
  commit?: string,
): Promise<
  { root: string; settings: Settings; jobs: WorkflowJob[]; command?: string } | { why: string; code: number }
> {
  const root = repoRoot(sys.cwd);
  if (root === undefined) {
    return { why: `\`--job\` runs a job of the project's ${WORKFLOWS_DIR}: run it in a git repository`, code: 2 };
  }
  const files = commit === undefined ? treeFiles(root) : await commitFiles(root, commit, sys.env);
  if (typeof files === "string") return { why: files, code: RUN_EXIT.failed };
  const settings = readSettings(root, files);
  if (typeof settings === "string") return { why: settings, code: 2 };
  const key = options.job as string;
  const workflows = readWorkflows(root, settings, files);
  const problems = settingsProblems(settings, workflows);
  if (problems.length > 0) return { why: problems[0] as string, code: 2 };
  // Where a command (`run:`) goes: `--on` this once, else its targets. Its run runs it, on this machine; a workflow
  // job may go to any target the agent has (`misplacement`).
  const elsewhere = (job: string) => {
    const targets = options.on === undefined ? jobRouting(settings.routing, job).targets : [options.on];
    if (targets.includes(LOCAL)) return undefined;
    const said =
      options.on === undefined ? `its targets in ${SETTINGS_FILE} are ${targets.join(", ")}` : `--on ${options.on}`;
    return {
      why: `${job} doesn't run on this machine (${said}): \`towerline run\` runs a job here, on \`${LOCAL}\` (\`--on ${LOCAL}\` runs it here this once)`,
      code: 2,
    };
  };
  if (settings.routing.jobs[key]?.run !== undefined)
    return elsewhere(key) ?? { root, settings, jobs: [], command: key };
  const planned = plan(workflows, key);
  if (typeof planned === "string") return { why: planned, code: 2 };
  const blocked = planned.find((job) => job.blockers.length > 0);
  if (blocked !== undefined) {
    return { why: `${blocked.key} can't run here: ${blocked.blockers.join("; ")}`, code: RUN_EXIT.failed };
  }
  return { root, settings, jobs: planned };
}

/** How a job of a set ended, by its key: one that several of the set's jobs need runs once. */
export type Done = Map<string, Needs[string]>;

/**
 * The jobs a run runs, by key: `--job`'s, or those of the set `--set` names in the settings (the working tree's, or
 * the commit's). Or why not, with the exit code that says so.
 */
export async function jobsOf(
  options: Options,
  sys: System,
  commit?: string,
): Promise<string[] | { why: string; code: number }> {
  if (options.set === undefined) return [options.job as string];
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

/**
 * `towerline run --job J` or `--set S`: each job in order (`runJob`), all of them, a job that several need run once.
 * Exits with the first failing one's code; a run that left the queue or was canceled stops there.
 */
export async function runJobs(options: Options, io: Io, sys: System, dir: string, background?: Background) {
  const keys = await jobsOf(options, sys, background === undefined ? undefined : options.commit);
  if (!Array.isArray(keys)) {
    io.err(`towerline run: ${keys.why}\n`);
    return keys.code;
  }
  // One job: its run, as it ends. The rest is a set's.
  if (options.set === undefined) return runJob(options, io, sys, dir, background);
  return runList(keys, options, io, sys, dir, background);
}

/** Jobs run as a set is (`runJobs`), each in turn: those of a set, or those a pull request runs (`pulls.ts`). */
export async function runList(
  keys: readonly string[],
  options: Options,
  io: Io,
  sys: System,
  dir: string,
  background?: Background,
): Promise<number> {
  // Each job checked before the first is queued: a set never stops halfway for one it can't run.
  const commit = background === undefined ? undefined : options.commit;
  // What its settings ask that a target doesn't give: said once for the set.
  const notes = new Set<string>();
  for (const key of keys) {
    const found = await jobPlan({ ...options, job: key }, sys, commit);
    const why =
      "why" in found ? found : await misplacement(found, { ...options, job: key }, dir, sys, (text) => notes.add(text));
    if (why !== undefined) {
      io.err(`towerline run: ${typeof why === "string" ? why : why.why}\n`);
      return typeof why === "string" ? 2 : why.code;
    }
  }
  for (const text of notes) io.err(`towerline run: ${text}\n`);
  const done: Done = new Map();
  // Stopped itself (Ctrl-C, SIGTERM): the job it runs stops as a run does, none is queued after, and the set stops
  // there, however that job's command then exits. Its exit codes alone never stop it: a command may exit 143.
  const stopped: Stopped = { yes: false };
  const off = sys.onSignal((heard) => {
    stopped.signal ??= heard;
    stopped.yes = true;
  });
  let failed: number | undefined;
  try {
    for (const key of keys) {
      const { set: _, ...rest } = options;
      const code = await runJob({ ...rest, job: key, stopped }, io, sys, dir, background, done);
      const { signal } = stopped;
      if (signal !== undefined) return code === 0 ? 128 + (constants.signals[signal] ?? 0) : code;
      if (stopped.yes) return code;
      if (code !== 0) failed ??= code;
    }
  } finally {
    off();
  }
  return failed ?? 0;
}

export async function runJob(options: Options, io: Io, sys: System, dir: string, background?: Background, done?: Done) {
  const say = (line: string) => io.err(`towerline run: ${line}\n`);
  // In the background (`--detach`), each job runs in a checkout of its commit: the commit's workflows say what it is.
  const found = await jobPlan(options, sys, background === undefined ? undefined : options.commit);
  if ("why" in found) {
    say(found.why);
    return found.code;
  }
  const { root, settings, jobs: planned } = found;
  // A set's job: the set said what its settings ask that a target doesn't give.
  const misplaced = await misplacement(found, options, dir, sys, done === undefined ? say : () => {});
  if (misplaced !== undefined) {
    say(misplaced);
    return 2;
  }
  if (found.command !== undefined) {
    return runCommandJob(
      found.command,
      jobRouting(settings.routing, found.command),
      options,
      io,
      { ...sys, cwd: root },
      dir,
      background,
    );
  }
  for (const job of planned) for (const note of job.notes) say(`${job.key}: note: ${note}`);
  const at = { ...sys, cwd: root };
  const workflow = (planned[0] as WorkflowJob).workflow;
  const github = await githubContext(workflow, options, at);
  const inputs = dispatchInputs(workflow);
  // Whether its commit is pushed: a target that runs a commit needs it there (a run in a pre-push hook holds it back).
  const branch = typeof github.ref_name === "string" && github.ref_name !== "" ? github.ref_name : undefined;
  const pushed = typeof github.sha === "string" && github.sha !== "" && (await isPushed(github.sha, at, branch));
  // The systems each target runs: each matrix entry goes where its runs-on is run.
  const known = await agentTargets(dir, sys);
  const systemsOfTarget = (name: string) => known?.find((k) => k.name === name)?.systems;
  const temp = mkdtempSync(join(tmpdir(), "towerline-run-"));
  const results: Needs = {};
  let failed: number | undefined;
  try {
    for (const job of planned) {
      // Run already, for a job of the set before this one: its result counts, it isn't run again.
      const before = done?.get(job.key);
      if (before !== undefined) {
        results[job.id] = before;
        continue;
      }
      const needs: Needs = Object.fromEntries(job.needs.map((id) => [id, results[id] as Needs[string]]));
      const ended = Object.values(needs).map((n) => n.result);
      const status: Status = ended.includes("cancelled")
        ? "cancelled"
        : ended.includes("failure")
          ? "failure"
          : ended.includes("skipped")
            ? "skipped"
            : "success";
      const contexts: Record<string, Value> = { github, inputs, vars: {}, secrets: {}, needs };
      // No workspace: GitHub gives a job's if, matrix and strategy no `hashFiles` (and a detached run's isn't here).
      const scope: Scope = { contexts, status };
      let all: Entry[];
      let entries: { entry: Entry; targets: string[] }[];
      let strategy: Strategy;
      let runsOnFor: (entry: Entry) => Value = () => null;
      try {
        // A needed job that didn't pass skips this one, as GitHub's default `if: success()` does.
        if (!truthy(evaluate(condition(job.if), scope))) {
          say(
            `${job.key}: skipped (${job.if === undefined ? "a job it needs didn't pass" : `its if: ${job.if.trim()}`})`,
          );
          results[job.id] = { result: "skipped", outputs: {} };
          continue;
        }
        const runsOn = field(job.token, "runs-on");
        all = matrixOf(job, scope);
        runsOnFor = (entry) => valueOf(runsOn, { ...scope, contexts: { ...contexts, matrix: entry } });
        // Each entry's runs-on is read here: one that can't be fails the job before any entry is queued. This machine
        // runs the entries `entriesHere` picks (runs-on a notice there, as ever); another target, those whose runs-on
        // names a system it runs. A job only for this machine runs only its entries.
        const targets = options.on === undefined ? jobRouting(settings.routing, job.key).targets : [options.on];
        const here = entriesHere(all, runsOnFor, sys.platform);
        const local = targets.length === 1 && targets[0] === LOCAL;
        // A pull request's machine runs the entries its plan gave it, of the jobs it named.
        const only = options.pull?.entries[job.key];
        const mine = (local ? here : all).filter((entry) => only === undefined || only.includes(entryKey(entry)));
        entries = mine.map((entry) => ({
          entry,
          targets: targets.filter((t) =>
            t === LOCAL ? here.includes(entry) : runsOnSystems(runsOnFor(entry), systemsOfTarget(t)),
          ),
        }));
        const given = field(job.token, "strategy");
        strategy = {
          failFast: truthy(valueOf(field(given, "fail-fast"), scope) ?? true),
          maxParallel: Number(valueOf(field(given, "max-parallel"), scope) ?? entries.length) || entries.length,
        };
      } catch (error) {
        if (!(error instanceof ExpressionFailure || error instanceof MatrixFailure)) throw error;
        // Its if, matrix or strategy can't be read (a needed job's output that isn't there): it fails, saying why.
        say(`${job.key}: can't run: ${(error as Error).message}`);
        results[job.id] = { result: "failure", outputs: {} };
        failed ??= 1;
        continue;
      }
      if (entries.length === 0) {
        say(`${job.key}: skipped (its matrix's \`exclude\` leaves no entry)`);
        results[job.id] = { result: "skipped", outputs: {} };
        continue;
      }
      const failFast = strategy.failFast;
      let result: JobResult = "success";
      let outputs: Record<string, string> = {};
      for (const { entry, targets } of entries) {
        const name = `${job.key}${entryName(entry)}`;
        if (result !== "success" && failFast) {
          say(`${name}: not run (fail-fast: an entry before it failed)`);
          continue;
        }
        const routing = jobRouting(settings.routing, job.key);
        if (targets.length === 0) {
          // Never passed for not running: it fails, saying where it could have.
          const wanted = options.on === undefined ? routing.targets : [options.on];
          say(`${name}: can't run: none of its targets (${wanted.join(", ")}) runs ${text(runsOnFor(entry))}`);
          failed ??= RUN_EXIT.failed;
          result = "failure";
          continue;
        }
        const ended = await runEntry(
          job,
          routing,
          entry,
          targets,
          { ...ACTIONS, ...settings.actions },
          labelsOf(runsOnFor(entry)),
          { pushed, ...(settings.dispatcher === undefined ? {} : { dispatcher: settings.dispatcher }) },
          // As GitHub numbers them: among all the job's entries, those for other systems too.
          all.indexOf(entry),
          all.length,
          strategy,
          needs,
          github,
          inputs,
          temp,
          options,
          io,
          at,
          dir,
          background,
        );
        // Canceled, or left the queue: nothing after it runs.
        if (ended.result === "cancelled") return ended.code;
        outputs = { ...outputs, ...ended.outputs };
        if (ended.code === 0 && ended.result === "success") continue;
        // The job's failure, not Towerline's: an entry the queue refused never ran, and fails the run all the same.
        if (ended.unrun === undefined && continuesOnError(job, scope, entry)) {
          say(`${name} failed; the job goes on (continue-on-error)`);
          continue;
        }
        if (failed === undefined && ended.code !== 0) {
          // The run's exit code is this entry's: a background run's notice names it.
          failed = ended.code;
          background?.failed();
        }
        result = "failure";
      }
      results[job.id] = { result, outputs };
    }
    for (const job of planned) {
      const ended = results[job.id];
      if (ended !== undefined) done?.set(job.key, ended);
    }
    const last = planned.at(-1) as WorkflowJob;
    if (results[last.id]?.result === "skipped" && failed === undefined) say(`${last.key} was skipped: nothing ran`);
    return failed ?? 0;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/**
 * Says, as a blocker, where a job can't go against the agent's targets (this machine's slots when none runs): what
 * `run` checks before it queues anything, so a listing never says "runs here" of a job a run refuses. With no agent,
 * a cloud target is taken as able: whether it can run jobs now (GitHub's login), and takes a run's commit (pushed,
 * clean), is the agent's to say when it runs.
 */
export async function placeJobs(found: readonly ProjectJob[], sys: System): Promise<KnownTarget[]> {
  const known = await knownTargets(sys);
  for (const job of found) {
    // A command (`run:`) runs only here, where its run is.
    const here = job.run === undefined || job.targets.includes(LOCAL);
    const problem = here ? placementProblem(job.key, job.targets, job.weight, known) : undefined;
    if (problem !== undefined) job.blockers.push(problem.slice(job.key.length + 2));
    else if (job.run === undefined) job.notes.push(...awayNotes(job.targets, known));
  }
  return known;
}

/**
 * The targets the agent has, without starting one: with none running, this machine's `local` and its slots, and the
 * cloud targets an agent started here would have (`TOWERLINE_TARGETS`, else `config.json`'s `targets`).
 */
async function knownTargets(sys: System): Promise<KnownTarget[]> {
  const dir = folder(sys.env, sys.platform, sys.home);
  const info = await new AgentClient(paths(dir).socket).info(1000).catch(() => undefined);
  if (info !== undefined) {
    return keysHere(info.targets ?? [{ name: LOCAL, slots: info.slots }], sys.env, info.launchd === true);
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
  return [config === undefined ? { name: LOCAL } : { name: LOCAL, slots: config.slots }, ...cloud];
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
  note: (text: string) => void,
): Promise<string | undefined> {
  const known = await agentTargets(dir, sys);
  if (known === undefined) return undefined;
  const keys = found.command === undefined ? found.jobs.map((job) => job.key) : [found.command];
  // Each note once, whatever number of its jobs it is true of.
  const said = new Set<string>();
  const once = (text: string) => {
    if (!said.has(text)) note(text);
    said.add(text);
  };
  // What its settings ask that a target doesn't give: the target's own limit holds.
  for (const text of roomNotes(found.settings.routing.maxJobs, known)) once(text);
  for (const key of keys) {
    const routing = jobRouting(found.settings.routing, key);
    const targets = options.on === undefined ? routing.targets : [options.on];
    const problem = placementProblem(key, targets, options.weight ?? routing.weight, known);
    if (problem !== undefined) return problem;
    // A command runs only here, whatever else its targets list.
    if (found.command === undefined) for (const text of awayNotes(targets, known)) once(text);
    if (lockList([...(options.locks ?? []), ...routing.locks]).length > MAX_LOCKS)
      return `\`${key}\` would name more than ${MAX_LOCKS} locks: its own (${SETTINGS_FILE}) and the run's \`--lock\``;
  }
  return undefined;
}

/** The agent's targets, started when none runs; nothing when it can't be (queueing says why then). */
async function agentTargets(dir: string, sys: System): Promise<KnownTarget[] | undefined> {
  try {
    const info = await ensureAgent(dir, { self: sys.self, start: starter(sys) });
    return keysHere(info.targets ?? [{ name: LOCAL, slots: info.slots }], sys.env, info.launchd === true);
  } catch {
    return undefined;
  }
}

/** A queue job's options for a job of the project: the run's, with the job's weight and targets unless it says them. */
function placed(options: Options, routing: JobRouting): Options {
  const { job: _, on, ...rest } = options;
  const locks = lockList([...(options.locks ?? []), ...routing.locks]);
  return {
    ...rest,
    weight: options.weight ?? routing.weight,
    targets: on === undefined ? routing.targets : [on],
    ...(locks.length === 0 ? {} : { locks }),
    // Its project's most jobs at once on its targets: `--on` runs it there this once, under the same limit.
    ...(routing.maxJobs === undefined ? {} : { maxJobs: routing.maxJobs }),
  };
}

/** A one-command job (`run:` in towerline.yml): its command, through the queue, with its env and `TOWERLINE=1`. */
async function runCommandJob(
  key: string,
  routing: JobRouting,
  options: Options,
  io: Io,
  sys: System,
  dir: string,
  background: Background | undefined,
): Promise<number> {
  background?.next();
  const env = { ...sys.env, ...routing.env, TOWERLINE: "1" };
  const code = await runHere(
    { ...placed(options, routing), name: key, command: ["sh", "-c", routing.run as string] },
    io,
    { ...sys, env },
    dir,
    background,
  );
  if (code !== 0) background?.failed();
  return code;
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

/** One matrix entry of a job, run through the queue: how it ended, from what its step runner wrote. */
async function runEntry(
  job: WorkflowJob,
  routing: JobRouting,
  entry: Entry,
  targets: string[],
  actions: Readonly<Record<string, ActionUse>>,
  runsOn: string[],
  given: { pushed: boolean; dispatcher?: string },
  index: number,
  total: number,
  strategy: Strategy,
  needs: Needs,
  github: Record<string, Value>,
  inputs: Record<string, Value>,
  temp: string,
  options: Options,
  io: Io,
  sys: System,
  dir: string,
  background: Background | undefined,
): Promise<{ result: JobResult; outputs: Record<string, string>; code: number; unrun?: true }> {
  const result = join(temp, `${job.id}-${index}.result.json`);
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
  };
  const specFile = join(temp, `${job.id}-${index}.json`);
  writeFileSync(specFile, JSON.stringify(spec), { mode: 0o600 });
  background?.next();
  // For a target that runs it itself: the same, but nothing of this machine's (its folder, its user, the result's
  // path here), which its step runner there says for itself.
  const { result: _, ...there } = spec;
  // The tools to set up first, by name and version: each target installs them its own way.
  const tools = toolsOf(
    job,
    actions,
    {
      contexts: { github, inputs, needs, matrix: entry, strategy: spec.strategy, vars: {}, secrets: {} },
      status: "success",
    },
    routing.env,
  );
  const steps = {
    request: {
      spec: { ...there, github: { ...spec.github, workspace: "", actor: "" } },
      runsOn,
      ...(Object.keys(tools).length === 0 ? {} : { tools }),
      ...(given.pushed ? { pushed: true } : {}),
      ...(given.dispatcher === undefined ? {} : { dispatcher: given.dispatcher }),
    },
    result,
  };
  const code = await runHere(
    {
      ...placed(options, routing),
      targets,
      name: `${job.key}${entryName(entry)}`,
      command: [...sys.self, "steps", specFile],
      steps,
    },
    io,
    sys,
    dir,
    background,
  );
  if (existsSync(result)) {
    const ended = JSON.parse(readFileSync(result, "utf8")) as { result: JobResult; outputs: Record<string, string> };
    return { ...ended, code };
  }
  // It never ran its steps: it left the queue, was canceled while it waited, or Towerline couldn't run it.
  return {
    result: code === 130 || code === 143 ? "cancelled" : "failure",
    outputs: {},
    code: code === 0 ? 1 : code,
    unrun: true,
  };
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
