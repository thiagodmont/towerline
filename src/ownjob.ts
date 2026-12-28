import { dirname } from "node:path";
import type { Commits } from "./boxes.ts";
import type { Git } from "./checkout.ts";
import { dispatchInputs, githubOf, labelsOf, statusOf, strategyOf } from "./contexts.ts";
import { condition, ExpressionFailure, evaluate, type Scope, truthy, type Value, valueOf } from "./expressions.ts";
import { labelsNamed, lacking } from "./labels.ts";
import type { GivenJob } from "./machine.ts";
import { badLock, lockList, locksAt, MAX_LOCKS, weightAway } from "./model.ts";
import { printable } from "./printable.ts";
import { commandSystems, jobRouting, LOCAL, MACHINE, queueTargets } from "./routing.ts";
import { commitFiles, readSettings, type Settings, watchedBy } from "./settings.ts";
import type { Heard } from "./standby.ts";
import type { StepsSpec } from "./steps.ts";
import { headOf } from "./watch.ts";
import { isJobId, Refusal, type RouterSide } from "./worker.ts";
import {
  blockersOn,
  type Entry,
  entriesHere,
  entryName,
  field,
  keysOf,
  MatrixFailure,
  matrixOf,
  plan,
  readWorkflows,
  suits,
  type WorkflowJob,
} from "./workflows.ts";

/*
 * What a machine does itself for a job that a standby gives it (docs/plan/standby-machines.md › What the machine checks). Whoever
 * may change what runs in the account that a standby is in says what a standby says. So one only names a job, and how those that it
 * needs ended: the commit comes from the code host, and what is run is worked out here, from that commit.
 */

export type Needs = StepsSpec["needs"];

/** What a standby says of a job that it gives a machine: which it is, and no more. */
export interface AskedJob extends Pick<GivenJob, "id" | "name" | "weight" | "commit" | "repo"> {
  branch: string;
  /** How the jobs that it needs ended, and what they gave: the one thing that is believed. */
  needs: Needs;
  /** On the router itself, the locks that it holds there: this machine's own jobs wait for them too. */
  locks?: readonly string[];
}

/** A repository of its router's, as that one told this machine of it: what a standby may ask for is of these. */
export type ToldRepository = Pick<Heard, "project" | "repo" | "watch">;

/** This machine, as far as a job asks for one: its system as a machine says it, and what its router says that it has. */
export interface ThisMachine {
  system: string;
  arch: string;
  labels: readonly string[];
  /** It is the router itself, whose pushes that standby has (docs/plan/cloud-router.md): it runs what goes to `local` there. */
  isRouter?: boolean;
}

/** What a machine works with. */
export interface OwnWork {
  git: Git;
  commits: Commits;
  env: Readonly<Record<string, string | undefined>>;
  here: () => ThisMachine;
  /** By which address this machine reads a repository, when not by its own. */
  by?: (repo: string) => string;
}

/** How long a commit has to come, as from a router. */
const COMMIT_MS = 10 * 60_000;

/** The longest output of a job that is believed. */
const MOST_OUTPUT = 64 * 1024;

/**
 * One word, or none: a name, a number, a version, a path in the job's own folder, or some of these with a comma between them, each of
 * which a script may take by itself. It is no option of a command (`-x`, `+x`), names nothing outside that folder (`/x`, `..`,
 * `https:`), and has no space, so that no other word comes of it, whatever stands beside it in a script.
 */
const PART = String.raw`(?!\.{1,2}(?:[/",]|$))[\p{L}\p{N}._+-]+`;
const ONE = `(?:(?![-+])${PART}(?:/${PART})*)?`;
const WORD = `${ONE}(?:,${ONE})*`;
const PLAIN = new RegExp(`^${WORD}$`, "u");
/**
 * A list of these as JSON has it, with no space, as a matrix is made from it. With no quotes around it a shell takes it for a
 * pattern of one character, and it is itself, or the files of the job's folder that are called by one: harmless both. An object
 * isn't taken: of its braces a shell makes several words, whatever is in the folder.
 */
const LISTED = new RegExp(String.raw`^\[(?:"${WORD}"|\d+(?:\.\d+)?(?![\d.])|true|false|null|[\[\],])*\]$`, "u");

/**
 * Whether what a job gave is one word to a shell's script that has it, or what `LISTED` says. A script has an output's text in it as
 * if somebody had typed it there, so what isn't known to be harmless isn't: a quote that is never closed changes what comes after it.
 * What a script does with that word is its own (docs/plan/standby-machines.md › What is left to whoever has the standby).
 */
export function isPlain(text: string): boolean {
  if (text.length > MOST_OUTPUT) return false;
  if (PLAIN.test(text)) return true;
  if (!LISTED.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Whether all that these jobs gave is that: a machine takes no other from a standby, so none is given one. */
export const arePlain = (needs: Needs): boolean =>
  Object.values(needs).every(({ outputs }) => Object.values(outputs).every(isPlain));

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const RESULTS: readonly unknown[] = ["success", "failure", "cancelled", "skipped"];

function isNeeds(value: unknown): value is Needs {
  return (
    isObject(value) &&
    Object.values(value).every(
      (its) =>
        isObject(its) &&
        RESULTS.includes(its.result) &&
        isObject(its.outputs) &&
        Object.values(its.outputs).every((text) => typeof text === "string"),
    )
  );
}

/** A name as `towerline ls` shows it, and a command's words have it. */
const isName = (value: unknown): value is string =>
  typeof value === "string" && /^[^-\s\u0000-\u001f\u007f-\u009f][^\u0000-\u001f\u007f-\u009f]{0,254}$/.test(value);

/** What a standby gave, checked as far as it says itself, or what is wrong with it. */
export function parseAsked(value: unknown): AskedJob | string {
  if (!isObject(value)) return "a job is said as an object";
  const { id, name, weight, commit, branch, repo, needs, locks } = value;
  if (typeof id !== "string" || !isJobId(id)) return "a job's `id` is small letters, digits and `-`";
  if (!isName(name)) return "a job's `name` is one of its commit's";
  if (!Number.isSafeInteger(weight) || (weight as number) < 0) return "`weight` is a number of slots";
  if (typeof commit !== "string" || !/^[0-9a-f]{40}$/.test(commit)) return "`commit` is a commit's full id";
  if (!isName(branch)) return "`branch` is a branch's name";
  if (typeof repo !== "string") return "`repo` is a repository's address";
  if (!isNeeds(needs)) return "`needs` says how each job that it needs ended";
  const isLock = (lock: unknown) => typeof lock === "string" && badLock(lock) === undefined;
  if (locks !== undefined && !(Array.isArray(locks) && locks.length <= MAX_LOCKS && locks.every(isLock)))
    return `\`locks\` is a list of ${MAX_LOCKS} locks' names at most`;
  // Of each no more than that: a script may have all of them in it (`toJSON(needs)`).
  const its = Object.entries(needs).map(([job, { result, outputs }]) => [job, { result, outputs }]);
  return {
    ...{ id, name, weight: weight as number, commit, branch, repo, needs: Object.fromEntries(its) as Needs },
    ...(locks === undefined ? {} : { locks: lockList(locks as string[]) }),
  };
}

/** What its router told this machine of a job's repository, whose branch it watches. Throws when it told it of none. */
export function toldOf({ repo, branch }: Pick<AskedJob, "repo" | "branch">, told: readonly ToldRepository[]) {
  const its = told.find((one) => one.repo === repo);
  if (its === undefined) throw new Refusal("its repository isn't one that this machine's router told it of");
  if (!watchedBy(its.watch, branch)?.set) throw new Refusal(`its router watches no branch \`${branch}\` there`);
  return its;
}

/**
 * Has a job's commit, as a git bundle, from its code host, asked with this machine's own sign-in. It is the head of its branch as
 * the code host says it now, or it isn't taken: the middle of a merged pull request is on the branch too, and nobody looked at
 * that one alone, and a deploy that a newer one took the place of.
 */
export async function bringCommit(
  job: AskedJob,
  to: string,
  { told, git, commits, by }: { told: readonly ToldRepository[] } & Pick<OwnWork, "git" | "commits" | "by">,
  signal?: AbortSignal,
): Promise<void> {
  const { id, repo, branch, commit } = job;
  toldOf(job, told);
  const into = dirname(to);
  const from = by?.(repo) ?? repo;
  const head = await headOf(into, branch, (args, cwd) => git(args, cwd, signal), from);
  if (head === undefined) throw new Refusal(`its branch \`${branch}\` is gone`, "canceled");
  if (head !== commit) throw new Refusal(`a newer commit is on \`${branch}\``, "canceled");
  if (!(await commits.bundle(from, commit, `job/${id}`, into, signal)))
    throw new Error(`${commit.slice(0, 12)} isn't on ${repo}`);
}

/**
 * What this machine runs for a job, from its commit's own files (`work` is its checkout): the job is one that this commit runs
 * for its branch, on a machine like this one, and each thing that its steps may see is worked out as a run here does. Throws
 * `Refusal` when it isn't.
 */
export async function recipeOf(
  { name, repo, branch, commit, weight, needs, locks = [] }: AskedJob,
  work: string,
  { env, here }: Pick<OwnWork, "env" | "here">,
): Promise<Pick<GivenJob, "spec" | "container">> {
  const files = await commitFiles(work, commit, env);
  const settings = typeof files === "string" ? files : (files.refused ?? readSettings(work, files));
  if (typeof files === "string" || typeof settings === "string")
    throw new Refusal(`its commit's settings can't be read: ${settings}`);
  const set = watchedBy(settings.watch ?? {}, branch)?.set;
  if (!set) throw new Refusal(`its commit's settings run nothing for \`${branch}\``);
  const workflows = readWorkflows(work, settings, files);
  const all = (settings.routing.sets[set] ?? []).flatMap((key) => jobsFor(key, workflows, settings));
  const key = all.map((one) => one.key).find((one) => one === name || name.startsWith(`${one} (`));
  if (key === undefined)
    throw new Refusal(`it isn't in \`${set}\`, the set that its commit's settings run for \`${branch}\``);
  const job = all.find((one) => one.key === key)?.job;
  const its = here();
  // What `local` is on the standby, for the router itself: where a job may go is asked of it as of itself.
  const place = its.isRouter === true ? LOCAL : MACHINE;
  const routing = jobRouting(settings.routing, key, place);
  if (!queueTargets(routing.targets, true).includes(place))
    throw new Refusal("its commit's settings keep it from this machine (`targets:`)");
  const lacks = lacking(routing.labels, its.labels);
  if (lacks.length > 0) throw new Refusal(`this machine doesn't have ${labelsNamed(lacks)}, which it needs`);
  if (weight !== weightAway(routing))
    throw new Refusal(`its commit's settings give it a weight of ${routing.weight}, not ${weight}`);
  // It waited its turn here by those that were said: with one left out it would run beside what it never may.
  const holds = place === LOCAL ? lockList(locksAt(routing, LOCAL)) : [];
  if (!Bun.deepEquals(lockList(locks), holds)) {
    const said = (all: readonly string[]) => (all.length === 0 ? "none" : all.map((lock) => `\`${lock}\``).join(", "));
    throw new Refusal(`its commit's settings give it these locks: ${said(holds)}, not ${said(locks)}`);
  }
  const container = routing.container === undefined ? {} : { container: routing.container };
  // In a container it has Linux, on whatever makes one.
  const machine = { system: routing.container === undefined ? its.system : "linux", arch: its.arch };
  if (job === undefined) {
    if (name !== key) throw new Refusal("a command has no matrix");
    const runsOn = commandSystems(routing);
    if (runsOn === undefined && place === MACHINE)
      throw new Refusal("it doesn't say what it runs on (`runs-on`), so it stays on its router's own machine");
    if (runsOn !== undefined && !suits({ runsOn, command: true }, machine)) throw new Refusal(otherSystem(runsOn));
    return { spec: { command: key }, ...container };
  }
  const barred = blockersOn(job, settings, place);
  if (barred.length > 0) throw new Refusal(`a machine can't run it: ${printable(barred.join("; "))}`);
  try {
    const inContainer = routing.container !== undefined;
    const runs = (all: Entry[], runsOnFor: (entry: Entry) => Value, entry: Entry) =>
      place === MACHINE || inContainer
        ? suits({ runsOn: labelsOf(runsOnFor(entry)) }, machine)
        : entriesHere(all, runsOnFor, its.system === "macos" ? "darwin" : its.system).includes(entry);
    return { spec: specOf(job, name, needs, { repo, branch, commit }, runs), ...container };
  } catch (error) {
    if (error instanceof ExpressionFailure || error instanceof MatrixFailure)
      throw new Refusal(`it can't be worked out from its commit: ${error.message}`);
    throw error;
  }
}

/** The jobs that a set's key runs, those that it needs too; or the command that it is. */
function jobsFor(
  key: string,
  workflows: ReturnType<typeof readWorkflows>,
  { routing }: Settings,
): { key: string; job?: WorkflowJob }[] {
  if (routing.jobs[key]?.run !== undefined) return [{ key }];
  const planned = plan(workflows, key);
  return typeof planned === "string" ? [] : planned.map((job) => ({ key: job.key, job }));
}

/** What `towerline steps` is told to run for one entry of a workflow's job. */
function specOf(
  job: WorkflowJob,
  name: string,
  needs: Needs,
  made: Pick<AskedJob, "repo" | "branch" | "commit">,
  runs: (all: Entry[], runsOnFor: (entry: Entry) => Value, entry: Entry) => boolean,
): Omit<StepsSpec, "result"> & Record<string, unknown> {
  checkNeeds(job, needs);
  const { workflow } = job;
  // The folder and the user are its steps' to say.
  const github = githubOf(workflow, made, { workspace: "", actor: "" });
  const inputs = dispatchInputs(workflow);
  const contexts: Record<string, Value> = { github, inputs, vars: {}, secrets: {}, needs };
  const scope: Scope = { contexts, status: statusOf(needs) };
  if (!truthy(evaluate(condition(job.if), scope))) throw new Refusal("its `if:` skips it, after those that it needs");
  const all = matrixOf(job, scope);
  const index = all.findIndex((entry: Entry) => `${job.key}${entryName(entry)}` === name);
  if (index < 0) throw new Refusal(`its matrix has no \`${name}\``);
  const entry = all[index] as Entry;
  const runsOnFor = (entry: Entry) =>
    valueOf(field(job.token, "runs-on"), { ...scope, contexts: { ...contexts, matrix: entry } });
  if (!runs(all, runsOnFor, entry)) throw new Refusal(otherSystem(labelsOf(runsOnFor(entry))));
  const { failFast, maxParallel } = strategyOf(job, scope, all.length);
  return {
    file: workflow.file,
    job: job.id,
    entry,
    needs,
    github: { ...github, job: job.id },
    inputs,
    strategy: { "fail-fast": failFast, "job-index": index, "job-total": all.length, "max-parallel": maxParallel },
  };
}

const otherSystem = (runsOn: readonly string[]) =>
  `it runs on ${printable(runsOn.join(", "))} (\`runs-on\`), which this machine isn't`;

/** Throws unless what is said of the jobs that one needs is of those alone, and what they gave is outputs of theirs. */
function checkNeeds(job: WorkflowJob, needs: Needs): void {
  const said = Object.keys(needs);
  // One may be named twice there.
  if (said.length !== new Set(job.needs).size || !job.needs.every((id) => Object.hasOwn(needs, id)))
    throw new Refusal("what is said of the jobs that it needs isn't of those");
  for (const id of job.needs) {
    const its = job.workflow.jobs.find((one) => one.id === id);
    const known = keysOf(field(its?.token, "outputs"));
    for (const [output, text] of Object.entries((needs[id] as Needs[string]).outputs)) {
      if (!known.includes(output)) throw new Refusal(`\`${id}\` gives no output \`${output}\``);
      if (!isPlain(text))
        throw new Refusal(
          `what \`${id}\` gave as \`${output}\` isn't one plain word, or a list of these: a machine takes no other from a standby`,
        );
    }
  }
}

/**
 * What a machine asks of a standby about its jobs, with its own work in the place of what a router would send. `asked`: a job that
 * one gave, with what this machine's router told it of.
 */
export function ownSide(
  report: RouterSide["report"],
  asked: (id: string) => { job: AskedJob; told: readonly ToldRepository[] } | undefined,
  own: OwnWork,
): RouterSide {
  const its = (id: string) => {
    const one = asked(id);
    if (one === undefined) throw new Refusal("nothing is known of it here");
    return one;
  };
  return {
    report,
    bundle: async (id, to, signal) => {
      const over = AbortSignal.any([signal, AbortSignal.timeout(COMMIT_MS)]);
      // It may wait for what another job has git do there: not once it is over.
      const isOver = new Promise<never>((_, reject) =>
        over.addEventListener("abort", () => reject(new Error("it took too long")), { once: true }),
      );
      const { job, told } = its(id);
      return Promise.race([bringCommit(job, to, { ...own, told }, over), isOver]);
    },
    recipe: async (id, work) => recipeOf(its(id).job, work, own),
  };
}
