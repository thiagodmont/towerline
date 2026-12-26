import { appendFileSync, readFileSync } from "node:fs";
import { ACTIONS } from "./actions.ts";
import type { Io } from "./cli.ts";
import { type Value, valueOf } from "./expressions.ts";
import { githubContext, type ProjectJob, runList, settingsSource, workflowSource } from "./jobs.ts";
import { systemsOf } from "./model.ts";
import { folder } from "./paths.ts";
import { GITHUB, HERE, HERE_VAR, jobRouting, OUTSIDE } from "./routing.ts";
import { readSettings, type Settings } from "./settings.ts";
import type { System } from "./system.ts";
import {
  type Entry,
  entryKey,
  entryName,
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

/** A pull request's jobs on GitHub's machines (docs/plan/github.md › Pull requests): whether they run, and where. */
export interface PullPlan {
  /** Whether its jobs run on GitHub's machines; why not, when they don't. */
  runs: boolean;
  why: string;
  /**
   * The machines its jobs run on, by id (`linux`, `linux-2`): each a system's (its `runs-on`), with the tools its jobs
   * set up. One for each system, and one more for each version of a tool another of its jobs asks differently.
   */
  cells: { id: string; system: string; "runs-on": string; tools: Record<string, Record<string, string>> }[];
  /** The jobs each machine runs, by its id (those they need run there too, first). */
  jobs: Record<string, string[]>;
  /** The matrix entries of each job a machine runs, by its id and the job's (`entryKey`): only those run there. */
  entries: Record<string, Record<string, string[]>>;
  /** Their names, as GitHub gives them (`entryName`), in the same order: what the run's summary shows. */
  names: Record<string, Record<string, string[]>>;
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
 * Why GitHub's machines don't run a job for this pull request, by its settings; nothing when they do. For an outside
 * one, what `outside` says goes over its targets. For the repository's own (`pull_requests: all`), its targets alone
 * say: its pushes run its jobs where those say too.
 */
function settingsWhy(job: ProjectJob, outside: boolean): string | undefined {
  if (outside ? job.outside : job.targets.includes(GITHUB)) return undefined;
  if (outside && job.outsideSaid) return `its settings leave outside pull requests out (\`${OUTSIDE}: false\`)`;
  const listed = `its targets (${job.targets.join(", ")}) don't have \`github\``;
  return outside ? `${listed}, and it doesn't say \`${OUTSIDE}: true\`` : listed;
}

/**
 * Plans a pull request's jobs: those its settings let run there (`settingsWhy`), with nothing that keeps them from
 * running, and all they need too. Each runs on the machine of the systems its `runs-on` names (Linux when it names
 * none).
 */
export async function planPull(root: string, sys: System, event: unknown): Promise<PullPlan | string> {
  const settings = readSettings(root);
  if (typeof settings === "string") return settings;
  const from = fromOutside(event);
  if (typeof from === "string") return from;
  const empty = { cells: [], jobs: {}, entries: {}, names: {}, notRun: [] };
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
    { command: [], pull: { event: event as Record<string, Value>, entries: {} } },
    sys,
  );

  // Why a job doesn't run here, or nothing when it does (a job it needs that doesn't keeps it from running).
  const whyNot = new Map<string, string | undefined>();
  const notRunning = (key: string, seen: ReadonlySet<string> = new Set()): string | undefined => {
    if (whyNot.has(key)) return whyNot.get(key);
    const job = byKey.get(key) as ProjectJob;
    let why = job.run === undefined ? settingsWhy(job, from.outside) : "a one-command job runs only where its run is";
    if (why === undefined && job.blockers.length > 0) why = job.blockers[0];
    if (why === undefined) {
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

  const plan: PullPlan = {
    runs: true,
    why: `${from.who} pull request`,
    cells: [],
    jobs: {},
    entries: {},
    names: {},
    notRun: [],
  };
  const actions = { ...ACTIONS, ...settings.actions };
  for (const job of all) {
    const why = notRunning(job.key);
    if (why !== undefined) {
      plan.notRun.push({ job: job.key, why });
      continue;
    }
    const wjob = workflowJob.get(job.key) as WorkflowJob;
    // The tools of the jobs it needs, which run on its machine first; then each entry's own, over them.
    const needed = toolsOfNeeds(wjob, settings, github, workflowJob);
    const { entries, known } = entriesOf(wjob, github);
    let windows = false;
    for (const entry of entries) {
      const systems = systemsOfEntry(wjob, entry, github);
      if (systems.length === 0) {
        windows = true;
        continue;
      }
      const tools = { ...needed, ...toolsOfEntry(wjob, entry, settings, actions, github) };
      // A matrix known only where it runs (read from a job it needs): all its entries, on one machine.
      for (const system of systems) place(plan, system, tools, job.key, known ? entry : undefined);
    }
    if (windows) plan.notRun.push({ job: `${job.key} (its Windows entries)`, why: "Towerline has no Windows build" });
  }
  // A job waits for every entry of the jobs it needs: one whose entries run on several machines can't be waited for
  // on one, so it isn't run (nor those that need it).
  const machinesOf = (key: string) => plan.cells.filter((c) => plan.jobs[c.id]?.includes(key)).length;
  const split = (key: string, seen: Set<string> = new Set()): string | undefined => {
    const job = workflowJob.get(key) as WorkflowJob;
    const group = key.slice(0, key.indexOf("/"));
    for (const id of job.needs) {
      const needed = `${group}/${id}`;
      if (seen.has(needed) || !workflowJob.has(needed)) continue;
      seen.add(needed);
      if (machinesOf(needed) > 1) return needed;
      const deeper = split(needed, seen);
      if (deeper !== undefined) return deeper;
    }
    return undefined;
  };
  for (const job of all) {
    if (whyNot.get(job.key) !== undefined || !workflowJob.has(job.key)) continue;
    const needed = split(job.key);
    if (needed === undefined) continue;
    plan.notRun.push({ job: job.key, why: `it needs every entry of ${needed}, which run on several machines` });
    for (const cell of plan.cells) {
      plan.jobs[cell.id] = (plan.jobs[cell.id] ?? []).filter((key) => key !== job.key);
      delete plan.entries[cell.id]?.[job.key];
      delete plan.names[cell.id]?.[job.key];
    }
  }
  plan.cells = plan.cells.filter((cell) => (plan.jobs[cell.id] ?? []).length > 0);
  for (const id of Object.keys(plan.jobs)) {
    if (plan.cells.some((c) => c.id === id)) continue;
    delete plan.jobs[id];
    delete plan.entries[id];
    delete plan.names[id];
  }
  const order = Object.keys(MACHINES);
  plan.cells.sort((a, b) => order.indexOf(a.system) - order.indexOf(b.system));
  return plan;
}

/**
 * Puts a job's entry on a machine of its system whose tools agree with its own (none asks another version of one),
 * adding its tools there; or on a new one. So a matrix of a tool's versions gets a machine for each.
 */
function place(plan: PullPlan, system: string, tools: Tools, key: string, entry: Entry | undefined): void {
  let cell = plan.cells.find((c) => c.system === system && agree(c.tools, tools));
  if (cell === undefined) {
    const n = plan.cells.filter((c) => c.system === system).length;
    cell = { id: n === 0 ? system : `${system}-${n + 1}`, system, "runs-on": MACHINES[system] as string, tools: {} };
    plan.cells.push(cell);
    plan.jobs[cell.id] = [];
  }
  Object.assign(cell.tools, tools);
  const jobs = plan.jobs[cell.id] as string[];
  if (!jobs.includes(key)) jobs.push(key);
  if (entry !== undefined) {
    const entries = (plan.entries[cell.id] ??= {});
    entries[key] = [...(entries[key] ?? []), entryKey(entry)];
    const names = (plan.names[cell.id] ??= {});
    names[key] = [...(names[key] ?? []), entryName(entry)];
  }
}

/** Whether two sets of tools can be on one machine: each tool both name, asked the same way. */
function agree(a: Tools, b: Tools): boolean {
  return Object.keys(b).every((tool) => a[tool] === undefined || JSON.stringify(a[tool]) === JSON.stringify(b[tool]));
}

type Tools = Record<string, Record<string, string>>;

/** A job's matrix entries, as far as they can be read before it runs; one entry, unknown, when they can't. */
function entriesOf(job: WorkflowJob, github: Record<string, Value>): { entries: Entry[]; known: boolean } {
  const contexts: Record<string, Value> = { github, inputs: {}, vars: {}, secrets: {}, needs: {} };
  try {
    return { entries: matrixOf(job, { contexts, status: "success" }), known: true };
  } catch {
    // A matrix read from what a job it needs says: its entries are known only there.
    return { entries: [{}], known: false };
  }
}

/** The systems an entry runs on: those its `runs-on` names that GitHub's machines run Towerline on; Linux for none. */
function systemsOfEntry(job: WorkflowJob, entry: Entry, github: Record<string, Value>): string[] {
  const contexts: Record<string, Value> = { github, inputs: {}, vars: {}, secrets: {}, needs: {}, matrix: entry };
  let runsOn: Value = null;
  try {
    runsOn = valueOf(field(job.token, "runs-on"), { contexts, status: "success" });
  } catch {
    runsOn = null;
  }
  const named = [...systemsNamed(runsOn)];
  return named.length === 0 ? ["linux"] : named.filter((s) => s in MACHINES);
}

/** The tools an entry's steps set up, on GitHub's machines (its settings there). */
function toolsOfEntry(
  job: WorkflowJob,
  entry: Entry,
  settings: Settings,
  actions: Settings["actions"],
  github: Record<string, Value>,
): Tools {
  const contexts: Record<string, Value> = { github, inputs: {}, vars: {}, secrets: {}, needs: {}, matrix: entry };
  return toolsOf(job, actions, { contexts, status: "success" }, jobRouting(settings.routing, job.key, GITHUB).env);
}

/** The tools of the jobs a job needs, all their entries' (the first asked of each tool), and theirs, and so on. */
function toolsOfNeeds(
  job: WorkflowJob,
  settings: Settings,
  github: Record<string, Value>,
  byKey: ReadonlyMap<string, WorkflowJob>,
  seen: Set<string> = new Set([job.key]),
): Tools {
  const group = job.key.slice(0, job.key.indexOf("/"));
  const tools: Tools = {};
  const actions = { ...ACTIONS, ...settings.actions };
  for (const id of job.needs) {
    const needed = byKey.get(`${group}/${id}`);
    if (needed === undefined || seen.has(needed.key)) continue;
    seen.add(needed.key);
    const theirs = toolsOfNeeds(needed, settings, github, byKey, seen);
    for (const entry of entriesOf(needed, github).entries) {
      for (const [tool, said] of Object.entries(toolsOfEntry(needed, entry, settings, actions, github))) {
        theirs[tool] ??= said;
      }
    }
    for (const [tool, said] of Object.entries(theirs)) tools[tool] ??= said;
  }
  return tools;
}

/** The plan as GitHub's run shows it (`GITHUB_STEP_SUMMARY`): what runs where, and what doesn't run, and why. */
export function summaryOf(plan: PullPlan): string {
  const lines = ["## Towerline", ""];
  if (!plan.runs) return `${[...lines, `Its jobs don't run here: ${plan.why}.`].join("\n")}\n`;
  for (const cell of plan.cells) {
    const named = (key: string) => (plan.names[cell.id]?.[key] ?? [""]).map((name) => `\`${key}${name}\``).join(", ");
    lines.push(`- **${cell.id}** (${cell["runs-on"]}): ${(plan.jobs[cell.id] ?? []).map(named).join(", ")}`);
  }
  if (plan.cells.length === 0) lines.push("No job of it runs on GitHub's machines.");
  if (plan.notRun.length > 0) {
    lines.push("", "Not run here (never passed for it):", "");
    for (const { job, why } of plan.notRun) lines.push(`- \`${job}\`: ${why}`);
  }
  return `${lines.join("\n")}\n`;
}

const USAGE = "towerline pull-request plan [--json] | towerline pull-request run [--cell ID]";

/**
 * `towerline pull-request plan|run`: on GitHub's machine, in a run of the dispatcher started by a pull request. `plan`
 * says which jobs run there, on which systems, with which tools (`cells` in `GITHUB_OUTPUT`, the rest in the run's
 * summary); `run` runs this system's, after the jobs they need, each through the queue of an agent of its own, as
 * `towerline run --set` does, the machine being `github` to them. Exits with the first failure's code.
 */
export async function pullRequest(args: readonly string[], io: Io, sys: System): Promise<number> {
  const [what, ...rest] = args;
  const json = what === "plan" && rest.length === 1 && rest[0] === "--json";
  const cellId = what === "run" && rest.length === 2 && rest[0] === "--cell" ? rest[1] : undefined;
  const fits = rest.length === 0 || json || cellId !== undefined;
  if ((what !== "plan" && what !== "run") || !fits) {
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
  // This machine's: the one the plan gave it (`--cell`), else its system's first.
  const system = systemsOf(sys.platform)[0];
  const id = cellId ?? system ?? sys.platform;
  const cell = plan.cells.find((c) => c.id === id);
  for (const { job, why } of plan.notRun) say(`${job}: not run here: ${why}`);
  if (cell === undefined || cell.system !== system) {
    say(`no job of it runs on ${id}${system === undefined ? "" : ` (${system})`}`);
    return 0;
  }
  // This machine is GitHub's to the jobs (their settings there, `TOWERLINE_TARGET`), and runs them itself, one at a
  // time (each takes it whole: the machine is theirs alone).
  const here: System = { ...sys, cwd: root, env: { ...sys.env, [HERE_VAR]: GITHUB } };
  const options = {
    command: [],
    on: HERE,
    weight: 1,
    pull: { event: event as Record<string, Value>, entries: plan.entries[cell.id] ?? {} },
  };
  return runList(plan.jobs[cell.id] ?? [], options, io, here, folder(sys.env, sys.platform, sys.home));
}
