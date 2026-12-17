import { appendFileSync, readFileSync } from "node:fs";
import { ACTIONS } from "./actions.ts";
import type { Io } from "./cli.ts";
import { type Scope, type Value, valueOf } from "./expressions.ts";
import { githubContext, type ProjectJob, runList, settingsSource, workflowSource } from "./jobs.ts";
import { systemsOf } from "./model.ts";
import { folder } from "./paths.ts";
import { GITHUB, HERE_VAR, jobRouting, LOCAL } from "./routing.ts";
import { readSettings, type Settings } from "./settings.ts";
import type { System } from "./system.ts";
import {
  type Entry,
  field,
  matrixOf,
  readWorkflows,
  repoRoot,
  systemsNamed,
  toolsOf,
  type WorkflowJob,
} from "./workflows.ts";

/** The systems GitHub's machines run Towerline on, and the machine each pull request's jobs of it run on. */
const MACHINES: Record<string, string> = { linux: "ubuntu-latest", macos: "macos-latest" };

/** A pull request's jobs on GitHub's machines (docs/PLAN.md › Pull requests): whether they run, and where. */
export interface PullPlan {
  /** Whether its jobs run on GitHub's machines; why not, when they don't. */
  runs: boolean;
  why: string;
  /** One machine for each system its jobs run on: its `runs-on`, and the tools its jobs set up. */
  cells: { system: string; "runs-on": string; tools: Record<string, Record<string, string>> }[];
  /** The jobs each system's machine runs (those they need run there too, first). */
  jobs: Record<string, string[]>;
  /** The jobs that don't run on a pull request, and why: never passed for not running. */
  notRun: { job: string; why: string }[];
}

/** What GitHub says of the pull request (`GITHUB_EVENT_PATH`): whether it comes from outside, or why it can't be read. */
export function fromOutside(event: unknown): { outside: boolean; who: string } | string {
  const pr = (event as { pull_request?: unknown } | null)?.pull_request as
    | {
        user?: { type?: unknown; login?: unknown };
        head?: { repo?: { full_name?: unknown } | null };
        base?: { repo?: { full_name?: unknown } };
      }
    | undefined;
  if (pr === undefined || pr === null || typeof pr !== "object") return "the event isn't a pull request's";
  if (pr.user?.type === "Bot") return { outside: true, who: `a bot's (${String(pr.user.login ?? "")})` };
  const head = pr.head?.repo?.full_name;
  const base = pr.base?.repo?.full_name;
  // A fork deleted since has no head repository: it was one.
  if (typeof head !== "string" || head !== base) return { outside: true, who: "a fork's" };
  return { outside: false, who: "the repository's own" };
}

/**
 * Plans a pull request's jobs: those whose targets have `github`, with nothing that keeps them from running, and all
 * they need too. Each runs on the machine of the systems its `runs-on` names (Linux when it names none).
 */
export async function planPull(root: string, sys: System, event: unknown): Promise<PullPlan | string> {
  const settings = readSettings(root);
  if (typeof settings === "string") return settings;
  const from = fromOutside(event);
  if (typeof from === "string") return from;
  const empty = { cells: [], jobs: {}, notRun: [] };
  if (!from.outside && (settings.pullRequests ?? "forks") === "forks") {
    return {
      runs: false,
      why: `${from.who} pull request: its pushes run its jobs (towerline.yml's \`pull_requests: all\` runs them here too)`,
      ...empty,
    };
  }
  const read = workflowSource.read(root);
  if (read.problems.length > 0) return read.problems[0] as string;
  const all: ProjectJob[] = [...read.jobs, ...settingsSource.read(root).jobs];
  const byKey = new Map(all.map((job) => [job.key, job]));
  const workflows = readWorkflows(root, settings);
  const workflowJob = new Map(workflows.flatMap((w) => w.jobs.map((job) => [job.key, job] as const)));
  const github = await githubContext(
    workflows[0] ?? { name: "", file: "", errors: [], dispatch: false, jobs: [] },
    { command: [] },
    sys,
  );

  // Why a job doesn't run here, or nothing when it does (a job it needs that doesn't keeps it from running).
  const whyNot = new Map<string, string | undefined>();
  const notRunning = (key: string, seen: ReadonlySet<string> = new Set()): string | undefined => {
    if (whyNot.has(key)) return whyNot.get(key);
    const job = byKey.get(key) as ProjectJob;
    let why: string | undefined;
    if (job.run !== undefined) why = "a one-command job runs only where its run is";
    else if (!job.targets.includes(GITHUB)) why = `its targets (${job.targets.join(", ")}) don't have \`github\``;
    else if (job.blockers.length > 0) why = job.blockers[0];
    else {
      const group = key.slice(0, key.indexOf("/"));
      for (const id of job.needs) {
        const needed = `${group}/${id}`;
        if (seen.has(needed) || !byKey.has(needed)) continue;
        if (notRunning(needed, new Set([...seen, key])) !== undefined) {
          why = `it needs ${needed}, which doesn't run here`;
          break;
        }
      }
    }
    whyNot.set(key, why);
    return why;
  };

  const plan: PullPlan = { runs: true, why: `${from.who} pull request`, cells: [], jobs: {}, notRun: [] };
  const tools = new Map<string, Record<string, Record<string, string>>>();
  for (const job of all) {
    const why = notRunning(job.key);
    if (why !== undefined) {
      plan.notRun.push({ job: job.key, why });
      continue;
    }
    const wjob = workflowJob.get(job.key) as WorkflowJob;
    const { systems, windows } = systemsOfJob(wjob, github);
    if (windows) plan.notRun.push({ job: `${job.key} (its Windows entries)`, why: "Towerline has no Windows build" });
    if (systems.length === 0) continue;
    for (const system of systems) {
      plan.jobs[system] = [...(plan.jobs[system] ?? []), job.key];
      const cell = tools.get(system) ?? {};
      for (const [tool, said] of Object.entries(toolsOfAll(wjob, settings, github, workflowJob))) cell[tool] ??= said;
      tools.set(system, cell);
    }
  }
  plan.cells = Object.keys(MACHINES)
    .filter((system) => plan.jobs[system] !== undefined)
    .map((system) => ({ system, "runs-on": MACHINES[system] as string, tools: tools.get(system) ?? {} }));
  return plan;
}

/** The systems a job's entries run on (Linux for those whose `runs-on` names none), and whether some are Windows'. */
function systemsOfJob(job: WorkflowJob, github: Record<string, Value>): { systems: string[]; windows: boolean } {
  const contexts: Record<string, Value> = { github, inputs: {}, vars: {}, secrets: {}, needs: {} };
  const scope: Scope = { contexts, status: "success" };
  let entries: Entry[];
  try {
    entries = matrixOf(job, scope);
  } catch {
    // A matrix read from what a job it needs says: its entries are known only there.
    entries = [{}];
  }
  const found = new Set<string>();
  let windows = false;
  for (const entry of entries) {
    let runsOn: Value = null;
    try {
      runsOn = valueOf(field(job.token, "runs-on"), { ...scope, contexts: { ...contexts, matrix: entry } });
    } catch {
      runsOn = null;
    }
    const named = [...systemsNamed(runsOn)];
    const ours = named.filter((s) => s in MACHINES);
    if (named.length > 0 && ours.length === 0) windows = true;
    for (const system of named.length === 0 ? ["linux"] : ours) found.add(system);
  }
  return { systems: Object.keys(MACHINES).filter((s) => found.has(s)), windows };
}

/** The tools a job's steps set up, and those of the jobs it needs, on GitHub's machines (its settings there). */
function toolsOfAll(
  job: WorkflowJob,
  settings: Settings,
  github: Record<string, Value>,
  byKey: ReadonlyMap<string, WorkflowJob>,
  seen: Set<string> = new Set(),
): Record<string, Record<string, string>> {
  if (seen.has(job.key)) return {};
  seen.add(job.key);
  const group = job.key.slice(0, job.key.indexOf("/"));
  const tools: Record<string, Record<string, string>> = {};
  for (const id of job.needs) {
    const needed = byKey.get(`${group}/${id}`);
    if (needed !== undefined) Object.assign(tools, toolsOfAll(needed, settings, github, byKey, seen));
  }
  const contexts: Record<string, Value> = { github, inputs: {}, vars: {}, secrets: {}, needs: {} };
  let entries: Entry[];
  try {
    entries = matrixOf(job, { contexts, status: "success" });
  } catch {
    entries = [{}];
  }
  const env = jobRouting(settings.routing, job.key, GITHUB).env;
  for (const entry of entries) {
    const scope: Scope = { contexts: { ...contexts, matrix: entry }, status: "success" };
    for (const [tool, said] of Object.entries(toolsOf(job, { ...ACTIONS, ...settings.actions }, scope, env))) {
      tools[tool] ??= said;
    }
  }
  return tools;
}

/** The plan as GitHub's run shows it (`GITHUB_STEP_SUMMARY`): what runs where, and what doesn't run, and why. */
export function summaryOf(plan: PullPlan): string {
  const lines = ["## Towerline", ""];
  if (!plan.runs) return `${[...lines, `Its jobs don't run here: ${plan.why}.`].join("\n")}\n`;
  for (const cell of plan.cells) {
    lines.push(`- **${cell["runs-on"]}**: ${(plan.jobs[cell.system] ?? []).map((k) => `\`${k}\``).join(", ")}`);
  }
  if (plan.cells.length === 0) lines.push("No job of it runs on GitHub's machines.");
  if (plan.notRun.length > 0) {
    lines.push("", "Not run here (never passed for it):", "");
    for (const { job, why } of plan.notRun) lines.push(`- \`${job}\`: ${why}`);
  }
  return `${lines.join("\n")}\n`;
}

const USAGE = "towerline pull-request plan [--json] | towerline pull-request run";

/**
 * `towerline pull-request plan|run`: on GitHub's machine, in a run of the dispatcher started by a pull request. `plan`
 * says which jobs run there, on which systems, with which tools (`cells` in `GITHUB_OUTPUT`, the rest in the run's
 * summary); `run` runs this system's, after the jobs they need, each through the queue of an agent of its own, as
 * `towerline run --set` does, the machine being `github` to them. Exits with the first failure's code.
 */
export async function pullRequest(args: readonly string[], io: Io, sys: System): Promise<number> {
  const [what, ...rest] = args;
  const json = rest.includes("--json");
  const unknown = rest.find((a) => a !== "--json" || what !== "plan");
  if ((what !== "plan" && what !== "run") || unknown !== undefined) {
    io.err(`towerline pull-request: usage: ${USAGE}\n`);
    return 2;
  }
  const say = (line: string) => io.err(`towerline pull-request: ${line}\n`);
  const root = repoRoot(sys.cwd);
  if (root === undefined) {
    say("it runs in the pull request's checkout: no git repository here");
    return 2;
  }
  const eventPath = sys.env.GITHUB_EVENT_PATH;
  let event: unknown;
  try {
    event = eventPath === undefined ? undefined : JSON.parse(readFileSync(eventPath, "utf8"));
  } catch (error) {
    say(`GitHub's event (${eventPath}) can't be read: ${(error as Error).message}`);
    return 2;
  }
  if (event === undefined) {
    say("it runs in a run GitHub started for a pull request: no GITHUB_EVENT_PATH");
    return 2;
  }
  const plan = await planPull(root, { ...sys, cwd: root }, event);
  if (typeof plan === "string") {
    say(plan);
    return 2;
  }
  if (what === "plan") {
    if (sys.env.GITHUB_OUTPUT) appendFileSync(sys.env.GITHUB_OUTPUT, `cells=${JSON.stringify(plan.cells)}\n`);
    if (sys.env.GITHUB_STEP_SUMMARY) appendFileSync(sys.env.GITHUB_STEP_SUMMARY, summaryOf(plan));
    io.out(json ? `${JSON.stringify(plan)}\n` : summaryOf(plan));
    // On GitHub, each job not run is a warning on the pull request too: never a pass it didn't earn.
    if (!json && sys.env.GITHUB_ACTIONS === "true") {
      for (const { job, why } of plan.notRun) io.out(`::warning::${job}: not run on this pull request: ${why}\n`);
    }
    return 0;
  }
  if (!plan.runs) {
    say(`its jobs don't run here: ${plan.why}`);
    return 0;
  }
  const system = systemsOf(sys.platform)[0];
  const keys = system === undefined ? [] : (plan.jobs[system] ?? []);
  for (const { job, why } of plan.notRun) say(`${job}: not run here: ${why}`);
  if (keys.length === 0) {
    say(`no job of it runs on ${system ?? sys.platform}`);
    return 0;
  }
  // This machine is GitHub's to the jobs (their settings there, `TOWERLINE_TARGET`), and runs them itself.
  const here: System = { ...sys, cwd: root, env: { ...sys.env, [HERE_VAR]: GITHUB } };
  return runList(keys, { command: [], on: LOCAL }, io, here, folder(sys.env, sys.platform, sys.home));
}
