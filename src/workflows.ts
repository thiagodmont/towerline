import { existsSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import {
  isBasicExpression,
  isMapping,
  isSequence,
  isString,
  NoOperationTraceWriter,
  parseWorkflow,
} from "@actions/workflow-parser";
import type { MappingToken } from "@actions/workflow-parser/templates/tokens/mapping-token";
import type { TemplateToken } from "@actions/workflow-parser/templates/tokens/template-token";
import { parseDocument, visit } from "yaml";
import { ACTIONS, type ActionUse, actionName, RUST_PARTS, rustParts, unrunnableAction, withRef } from "./actions.ts";
import { ifOf, type Scope, text, type Value, valueOf } from "./expressions.ts";
import { systemsOf } from "./model.ts";
import { type JobRouting, jobRouting, LOCAL, skipped } from "./routing.ts";
import {
  type Files,
  isWorkflow,
  NO_SETTINGS,
  type Settings,
  TOWERLINE_DIR,
  treeFiles,
  WORKFLOWS_DIR,
} from "./settings.ts";

export { WORKFLOWS_DIR };

/** A workflow file in `.towerline/workflows`, read. */
export interface Workflow {
  /** Its file's name without `.yml`: the first half of its jobs' names. */
  name: string;
  /** Its path from the repository's root. */
  file: string;
  /** Its `name:`, when it says one plainly. */
  title?: string;
  /** What GitHub's parser found wrong in it: then it has no jobs. */
  errors: string[];
  /** Whether it can be started by hand (`workflow_dispatch`): then `github.event_name` is that. */
  dispatch: boolean;
  root?: MappingToken;
  jobs: WorkflowJob[];
}

/** A job of a workflow. */
export interface WorkflowJob {
  /** `<workflow>/<job id>`: how `towerline run --job` names it. */
  key: string;
  id: string;
  workflow: Workflow;
  /** Its `name:`, when it says one plainly. */
  title?: string;
  /** The jobs of its workflow it needs, by id. */
  needs: string[];
  /** Its `if:`, as written. */
  if?: string;
  token: MappingToken;
  /** What keeps it from running here, by name: services, a container, a reusable workflow, actions, secrets. */
  blockers: string[];
  /** What it does here that GitHub wouldn't: said, never hidden (`sudo`, runs-on). */
  notes: string[];
}

/** A job's steps, by what names them: each one's `id` and its `name`, those it has (either is what `skip:` takes). */
export function stepNames(job: WorkflowJob): string[] {
  const steps = job.token.find("steps");
  if (steps === undefined || !isSequence(steps)) return [];
  const names: string[] = [];
  for (let i = 0; i < steps.count; i++) {
    const step = steps.get(i);
    for (const key of ["id", "name"]) {
      const said = literal(field(step, key));
      if (said !== undefined) names.push(said);
    }
  }
  return names;
}

/** The folder of the git repository `cwd` is in (its working tree's), or nothing. */
export function repoRoot(cwd: string): string | undefined {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

/** A mapping's value at `key`, when the mapping has one. */
export function field(token: TemplateToken | undefined, key: string): TemplateToken | undefined {
  return token !== undefined && isMapping(token) ? token.find(key) : undefined;
}

/** A mapping's keys; none for what isn't one. */
export function keysOf(token: TemplateToken | undefined): string[] {
  if (token === undefined || !isMapping(token)) return [];
  return [...token].flatMap(({ key }) => (isString(key) ? [key.value] : []));
}

/** A plain string's value (no expression in it), or nothing. */
export function literal(token: TemplateToken | undefined): string | undefined {
  return token !== undefined && isString(token) ? token.value : undefined;
}

/** The workflows in `.towerline/workflows` of the project at `root`, by name, as its settings are on `target`. */
export function readWorkflows(
  root: string,
  settings: Settings = NO_SETTINGS,
  files: Files = treeFiles(root),
  target: string = LOCAL,
): Workflow[] {
  return files
    .list(WORKFLOWS_DIR)
    .filter(isWorkflow)
    .sort()
    .map((name) => readWorkflow(root, join(WORKFLOWS_DIR, name), settings, files, target));
}

/**
 * A workflow file whose texts with an expression are each on one line (`"a\nb"`). The library takes one of several lines as
 * it is in the file, with its indentation, and GitHub its value: a heredoc in a `run: |` never ended.
 */
function onOneLine(content: string): string {
  const doc = parseDocument(content);
  visit(doc, {
    Scalar(_, node) {
      if (typeof node.value === "string" && node.value.includes("${{")) node.type = "QUOTE_DOUBLE";
    },
  });
  return doc.toString({ doubleQuotedAsJSON: true, lineWidth: 0 });
}

/** One workflow file (`file` from the repository's root), read. */
export function readWorkflow(
  root: string,
  file: string,
  settings: Settings = NO_SETTINGS,
  files: Files = treeFiles(root),
  target: string = LOCAL,
): Workflow {
  const name = basename(file, extname(file));
  const workflow: Workflow = { name, file, errors: [], dispatch: false, jobs: [] };
  let content: string | undefined;
  try {
    content = files.read(file);
  } catch (error) {
    workflow.errors.push(`can't be read: ${(error as Error).message}`);
    return workflow;
  }
  if (content === undefined) {
    workflow.errors.push(`no such file: ${file}`);
    return workflow;
  }
  const parse = (content: string) => parseWorkflow({ name: file, content }, new NoOperationTraceWriter());
  let parsed = parse(content);
  // What is wrong is said by its line in the file as it is.
  if (parsed.context.errors.count === 0) parsed = parse(onOneLine(content));
  workflow.errors = parsed.context.errors.getErrors().map((e) => e.message);
  if (workflow.errors.length > 0 || parsed.value === undefined || !isMapping(parsed.value)) {
    if (workflow.errors.length === 0) workflow.errors.push("it isn't a workflow");
    return workflow;
  }
  const rootToken = parsed.value;
  workflow.root = rootToken;
  const title = literal(rootToken.find("name"));
  if (title !== undefined) workflow.title = title;
  workflow.dispatch = triggers(rootToken.find("on")).includes("workflow_dispatch");
  const jobs = rootToken.find("jobs");
  if (jobs === undefined || !isMapping(jobs)) return workflow;
  for (const { key, value } of jobs) {
    if (!isString(key) || !isMapping(value)) continue;
    const id = key.value;
    const needs = field(value, "needs");
    const job: WorkflowJob = {
      key: `${name}/${id}`,
      id,
      workflow,
      needs: needs === undefined ? [] : isSequence(needs) ? strings(needs) : [literal(needs) ?? ""].filter(Boolean),
      token: value,
      blockers: [],
      notes: [],
    };
    const jobTitle = literal(value.find("name"));
    if (jobTitle !== undefined) job.title = jobTitle;
    const condition = ifOf(value.find("if"));
    if (condition !== undefined) job.if = condition;
    inspect(job, { ...ACTIONS, ...settings.actions }, jobRouting(settings.routing, job.key, target));
    workflow.jobs.push(job);
  }
  return workflow;
}

/** The events of `on:`, by name. */
function triggers(on: TemplateToken | undefined): string[] {
  if (on === undefined) return [];
  if (isString(on)) return [on.value];
  if (isSequence(on)) return strings(on);
  if (isMapping(on)) return keysOf(on);
  return [];
}

function strings(sequence: TemplateToken): string[] {
  if (!isSequence(sequence)) return [];
  const out: string[] = [];
  for (let i = 0; i < sequence.count; i++) {
    const value = literal(sequence.get(i));
    if (value !== undefined) out.push(value);
  }
  return out;
}

/** The secrets an expression in `token` (or below it) names. */
export function secretsIn(token: TemplateToken | undefined): string[] {
  return namesIn(token, "secrets");
}

/** The repository variables (`vars.X`) a token reads: empty here, as GitHub's are when not set. */
export function varsIn(token: TemplateToken | undefined): string[] {
  return namesIn(token, "vars");
}

/**
 * The names a token reads from a context: `ctx.NAME` and `ctx['NAME']`, and `<dynamic>` for one it reads otherwise
 * (`ctx[matrix.name]`, `toJSON(ctx)`).
 */
function namesIn(token: TemplateToken | undefined, context: string): string[] {
  if (token === undefined) return [];
  if (isBasicExpression(token)) {
    const reads = new RegExp(
      String.raw`(?<![.\w])${context}\b(?:\s*\.\s*([A-Za-z_][\w-]*)|\s*\[\s*'([^']*)'\s*\])?`,
      "gi",
    );
    // Read outside strings: `'vars.X'` is text.
    return [...token.expression.replace(/(?<!\[\s*)'(?:[^']|'')*'/g, "''").matchAll(reads)].map(
      (m) => m[1] ?? m[2] ?? "<dynamic>",
    );
  }
  if (isSequence(token)) {
    const out: string[] = [];
    for (let i = 0; i < token.count; i++) out.push(...namesIn(token.get(i), context));
    return out;
  }
  if (isMapping(token)) return [...token].flatMap(({ value }) => namesIn(value, context));
  return [];
}

/**
 * What keeps a job from running here, by name, as far as can be told before it runs: a reusable workflow, services, a
 * container, and the actions and secrets of steps that don't opt out (an `if:` naming `TOWERLINE` decides as it runs).
 */
function inspect(job: WorkflowJob, actions: Readonly<Record<string, ActionUse>>, routing: JobRouting): void {
  const { token } = job;
  const uses = literal(token.find("uses"));
  if (uses !== undefined) job.blockers.push(`it calls the reusable workflow \`${uses}\` (not yet)`);
  const services = token.find("services");
  if (services !== undefined && isMapping(services)) {
    const names = [...services].flatMap(({ key }) => (isString(key) ? [key.value] : []));
    job.blockers.push(`services (${names.join(", ")}): Towerline starts none`);
  }
  if (token.find("container") !== undefined)
    job.blockers.push("a `container:` of its workflow's: towerline.yml says the one a job runs in here");
  // The workflow's env is every job's: a secret there is the job's too.
  const secrets = new Set([...secretsIn(field(job.workflow.root, "env")), ...secretsIn(token.find("env"))]);
  const vars = new Set([...varsIn(field(job.workflow.root, "env")), ...varsIn(token)]);
  const steps = token.find("steps");
  if (steps !== undefined && isSequence(steps)) {
    for (let i = 0; i < steps.count; i++) {
      const step = steps.get(i);
      if (/TOWERLINE/.test(ifOf(field(step, "if")) ?? "")) continue;
      const named = { id: literal(field(step, "id")), name: literal(field(step, "name")) };
      if (skipped(routing.skip, named)) continue;
      const used = literal(field(step, "uses"));
      if (used !== undefined) {
        const why = unrunnableAction(used);
        if (why !== undefined) job.blockers.push(why);
        else if (actions[actionName(used)] === undefined) job.blockers.push(`the action \`${used}\``);
      }
      for (const secret of secretsIn(step)) secrets.add(secret);
      const run = field(step, "run");
      const script = literal(run) ?? (run !== undefined && isBasicExpression(run) ? run.expression : "");
      if (/(^|[\s;&|(`])sudo\s/m.test(script)) {
        job.notes.push(
          routing.sudo && routing.container === undefined
            ? `step ${i + 1} runs \`sudo\` (towerline.yml allows it)`
            : `step ${i + 1} runs \`sudo\`, which Towerline refuses`,
        );
      }
    }
  }
  if (secrets.size > 0) {
    job.blockers.push(`the secret${secrets.size === 1 ? "" : "s"} ${[...secrets].map((s) => `\`${s}\``).join(", ")}`);
  }
  if (vars.size > 0) {
    const names = [...vars].map((v) => `\`${v}\``).join(", ");
    job.notes.push(`it reads the repository variable${vars.size === 1 ? "" : "s"} ${names}, empty here`);
  }
}

/** What keeps a job from running on `target`, as its settings are there (`blockers`: where it was read for). */
export function blockersOn(job: WorkflowJob, settings: Settings, target: string): string[] {
  const there = { ...job, blockers: [], notes: [] };
  inspect(there, { ...ACTIONS, ...settings.actions }, jobRouting(settings.routing, job.key, target));
  return there.blockers;
}

/** A matrix that isn't one GitHub would make: the job can't run, as one whose expression fails can't. */
export class MatrixFailure extends Error {}

/** The most combinations of a matrix, before `exclude`: GitHub runs 256 jobs of one at most. */
const MOST_COMBINATIONS = 1000;

/** A matrix entry: its values by key. */
export type Entry = Record<string, Value>;

/**
 * A job's matrix entries, as GitHub makes them: every combination of its axes, less those `exclude` names, with
 * `include`'s added to those they fit or on their own. One empty entry for a job without a matrix, none when `exclude`
 * leaves nothing.
 */
export function matrixOf(job: WorkflowJob, scope: Scope): Entry[] {
  const matrix = valueOf(field(field(job.token, "strategy"), "matrix"), scope);
  if (matrix === null) return [{}];
  if (typeof matrix !== "object" || Array.isArray(matrix))
    throw new MatrixFailure(`${job.key}: its matrix isn't a mapping`);
  const { include = [], exclude = [], ...axes } = matrix;
  if (!Array.isArray(include) || !Array.isArray(exclude)) {
    throw new MatrixFailure(`${job.key}: its matrix's \`include\` and \`exclude\` are lists`);
  }
  if (Object.keys(axes).length === 0 && include.length === 0) return [{}];
  let entries: Entry[] = [{}];
  for (const [key, values] of Object.entries(axes)) {
    if (!Array.isArray(values)) throw new MatrixFailure(`${job.key}: its matrix's \`${key}\` isn't a list`);
    if (entries.length * values.length > MOST_COMBINATIONS)
      throw new MatrixFailure(`${job.key}: its matrix has more than ${MOST_COMBINATIONS} combinations`);
    entries = entries.flatMap((entry) => values.map((value) => ({ ...entry, [key]: value })));
  }
  if (Object.keys(axes).length === 0) entries = [];
  const same = (a: Value, b: Value) => JSON.stringify(a) === JSON.stringify(b);
  entries = entries.filter(
    (entry) =>
      !exclude.some(
        (out) =>
          typeof out === "object" &&
          out !== null &&
          Object.entries(out as Entry).every(([key, value]) => same(entry[key] as Value, value)),
      ),
  );
  const original = entries.map((entry) => ({ ...entry }));
  for (const added of include) {
    if (typeof added !== "object" || added === null || Array.isArray(added)) continue;
    let fitted = false;
    // Added to the axes' combinations only: one `include` made on its own is its own entry.
    original.forEach((combination, i) => {
      const fits = Object.entries(added).every(
        ([key, value]) => !(key in axes) || same(combination[key] as Value, value),
      );
      if (fits) {
        Object.assign(entries[i] as Entry, added);
        fitted = true;
      }
    });
    if (!fitted) entries.push({ ...(added as Entry) });
  }
  // None when `exclude` takes every combination: the job has nothing to run.
  return entries;
}

/** What a job's steps ask of a tool: its `version`, or the `file` that says it, and what its action takes more. */
export type Asked = Record<string, string>;

/**
 * A tool asked for twice, as one that does for both: Rust's toolchain with the targets and components of each. Nothing
 * when they ask anything else differently, its version first: one machine has one of a tool.
 */
export function bothAsked(a: Asked, b: Asked): Asked | undefined {
  const both = { ...a, ...b };
  for (const { name } of RUST_PARTS) {
    const names = new Set([a[name], b[name]].flatMap((said) => said?.split(",") ?? []));
    if (names.size > 0) both[name] = [...names].join(",");
  }
  const lists: readonly string[] = RUST_PARTS.map(({ name }) => name);
  return Object.keys(both).every((key) => lists.includes(key) || a[key] === b[key]) ? both : undefined;
}

/**
 * The tools a job's steps set up (`uses:` an action the table maps to a tool), by the tool's name, each with the
 * version its inputs ask for (`version`) or the file that says it (`file`), as far as they can be read before it runs:
 * what GitHub's dispatcher installs first (a box installs each as its step is reached: `src/tools.ts`). One whose inputs
 * can't be read is asked for with no version (its own default, or `packageManager` for pnpm). Of two steps that ask for
 * different versions of one, the last's: the other step says that it isn't the one it asked for.
 */
export function toolsOf(
  job: WorkflowJob,
  actions: Readonly<Record<string, ActionUse>>,
  scope: Scope,
  settingsEnv: Record<string, string> = {},
): Record<string, Asked> {
  const steps = job.token.find("steps");
  const tools: Record<string, Asked> = {};
  if (steps === undefined || !isSequence(steps)) return tools;
  // What its steps see, as `towerline steps` reads it: the workflow's env, the job's, the settings'; a step's `with`
  // sees its own env, then the settings' again, then `TOWERLINE=1`.
  const read = (token: TemplateToken | undefined, env: Record<string, string>) => {
    try {
      return valueOf(token, { ...scope, contexts: { ...scope.contexts, env } });
    } catch {
      // Read where it runs: its step runner says what it found.
      return undefined;
    }
  };
  // An env entry by entry: one that can't be read drops itself only (one that reads null is "", as its steps see it).
  const readEnv = (token: TemplateToken | undefined, env: Record<string, string>) => {
    const out: Record<string, string> = {};
    if (token === undefined || !isMapping(token)) return out;
    for (const { key, value } of token) {
      const said = isString(key) ? read(value, env) : undefined;
      if (isString(key) && said !== undefined) out[key.value] = text(said);
    }
    return out;
  };
  const workflowEnv = readEnv(field(job.workflow.root, "env"), {});
  const jobEnv = { ...workflowEnv, ...readEnv(field(job.token, "env"), workflowEnv), ...settingsEnv };
  for (let i = 0; i < steps.count; i++) {
    const step = steps.get(i);
    const uses = literal(field(step, "uses"));
    const use = uses === undefined ? undefined : actions[actionName(uses)];
    if (use?.kind !== "tool") continue;
    const marked = { ...jobEnv, TOWERLINE: "1" };
    const stepEnv = { ...jobEnv, ...readEnv(field(step, "env"), marked), ...settingsEnv, TOWERLINE: "1" };
    const inputs = read(field(step, "with"), stepEnv);
    const given =
      inputs !== undefined && inputs !== null && typeof inputs === "object" && !Array.isArray(inputs) ? inputs : {};
    const words = Object.fromEntries(Object.entries(given).map(([key, value]) => [key, text(value)]));
    const asked = withRef(use, uses as string, words);
    const said = (key: string | undefined) => (key === undefined ? undefined : asked[key] || undefined);
    // One passed along by its own name says it already.
    const named = (use.version ?? []).filter((key) => !use.carry?.includes(key));
    const version = named.map(said).find((v) => v !== undefined);
    const file = said(use.versionFile);
    const carried = (use.carry ?? []).flatMap((key) => {
      const value = said(key);
      return value === undefined ? [] : [[key, value] as const];
    });
    // Of several Rust toolchains, the last is the default: the dispatcher sets up one, `stable` when none is named.
    if (use.tool === "cargo") {
      const names = (said("toolchain") ?? "").split(",").map((name) => name.trim());
      carried.push(["toolchain", names.filter(Boolean).at(-1) ?? "stable"]);
    }
    const parts = (use.tool === "cargo" ? RUST_PARTS : []).flatMap((part) => {
      const names = rustParts(part, asked);
      return names.length === 0 ? [] : [[part.name, names.join(",")] as const];
    });
    const now: Asked = {
      ...(version === undefined ? {} : { version }),
      ...(file === undefined ? {} : { file }),
      ...Object.fromEntries([...carried, ...parts]),
    };
    tools[use.tool] = bothAsked(tools[use.tool] ?? now, now) ?? now;
  }
  return tools;
}

/** An entry, told from every other of its matrix (`1` from `"1"` too): its values as JSON, by key. */
export function entryKey(entry: Entry): string {
  return JSON.stringify(
    Object.keys(entry)
      .sort()
      .map((key) => [key, entry[key]]),
  );
}

/** A matrix entry as GitHub names it: its values, in order (`test (macos-latest, 20)`). */
export function entryName(entry: Entry): string {
  const values = Object.values(entry).map((value) => text(value));
  return values.length === 0 ? "" : ` (${values.join(", ")})`;
}

/**
 * Whether a `runs-on` names this machine's system: macOS here for `macos-*`, Linux for `ubuntu-*` or `linux*`. A runner
 * has every label it asks for, so each label that names a system must name this one (`[self-hosted, macOS, ARM64]` is
 * a Mac, `[macos-latest, ubuntu-latest]` nothing).
 */
export function runsHere(runsOn: Value, platform: string): boolean {
  const named = systemsNamed(runsOn);
  const mine = systemsOf(platform);
  return named.size > 0 && [...named].every((system) => mine.includes(system));
}

/**
 * Whether a target that runs these systems (any, when it doesn't say) runs a `runs-on`: a runner has every label it asks
 * for, so the systems its labels name (none: any system) must be one, and the target's.
 */
export function runsOnSystems(runsOn: Value, systems: readonly string[] | undefined): boolean {
  const named = systemsNamed(runsOn);
  if (named.size === 0) return systems === undefined || systems.length > 0;
  return named.size === 1 && (systems === undefined || systems.includes([...named][0] as string));
}

/** The processors a `runs-on`'s labels name, as `process.arch` does: `x64`, `arm64`, GitHub's `…-arm` and `…-intel`. */
export function archsNamed(runsOn: readonly string[]): Set<string> {
  return new Set(
    runsOn.flatMap((label) =>
      /^(arm64|aarch64)$|-arm$/i.test(label) ? ["arm64"] : /^(x64|amd64)$|-intel$/i.test(label) ? ["x64"] : [],
    ),
  );
}

/**
 * Whether a machine runs what a job asks for. A workflow job's labels are what one runner must have, all of them; a
 * command's are what it may run on: any of the systems it names, and any of the processors, when it names some. One that
 * names no system runs on any (its own `labels` say what it needs).
 */
export function suits(
  { runsOn, command }: { runsOn: readonly string[]; command?: true },
  machine: { system: string; arch: string | null },
): boolean {
  const archs = archsNamed(runsOn);
  if (archs.size > 0 && (machine.arch === null || !archs.has(machine.arch))) return false;
  if (command) return runsOn.length === 0 || systemsNamed([...runsOn]).has(machine.system);
  return archs.size <= 1 && runsOnSystems([...runsOn], [machine.system]);
}

/** The systems a `runs-on`'s labels name, by how they start: `macos` macOS, `ubuntu` or `linux` Linux, `windows` Windows. */
export function systemsNamed(runsOn: Value): Set<string> {
  const labels = (Array.isArray(runsOn) ? runsOn : [runsOn]).map((label) => text(label).toLowerCase());
  const named = new Set<string>();
  for (const label of labels) {
    if (/^macos/.test(label)) named.add("macos");
    else if (/^(ubuntu|linux)/.test(label)) named.add("linux");
    else if (/^windows/.test(label)) named.add("windows");
  }
  return named;
}

/**
 * The entries to run here: when `runs-on` changes with the matrix, those for this machine's system, or those of its
 * first `runs-on` when none is; all of them otherwise. `runs-on` never leaves a job out.
 */
export function entriesHere(entries: Entry[], runsOn: (entry: Entry) => Value, platform: string): Entry[] {
  const said = entries.map((entry) => JSON.stringify(runsOn(entry)));
  if (new Set(said).size <= 1) return entries;
  const here = entries.filter((entry) => runsHere(runsOn(entry), platform));
  return here.length > 0 ? here : entries.filter((_, i) => said[i] === said[0]);
}

/**
 * The jobs to run for `key`, in order: those it needs (and theirs) first. Or why not: no such job, or a `needs` that
 * names none or goes round.
 */
export function plan(workflows: readonly Workflow[], key: string): WorkflowJob[] | string {
  const [name, id] = [key.slice(0, key.indexOf("/")), key.slice(key.indexOf("/") + 1)];
  const workflow = workflows.find((w) => w.name === name);
  if (!key.includes("/") || workflow === undefined) {
    return `no workflow \`${name}\` in ${WORKFLOWS_DIR} (\`towerline jobs\` lists the jobs)`;
  }
  if (workflow.errors.length > 0) return `${workflow.file}: ${workflow.errors[0]}`;
  const order: WorkflowJob[] = [];
  const visiting = new Set<string>();
  const visit = (jobId: string, from: string | undefined): string | undefined => {
    const job = workflow.jobs.find((j) => j.id === jobId);
    if (job === undefined) {
      return from === undefined
        ? `no job \`${jobId}\` in ${workflow.file} (\`towerline jobs\` lists the jobs)`
        : `${workflow.name}/${from} needs \`${jobId}\`, which ${workflow.file} doesn't have`;
    }
    if (order.includes(job)) return undefined;
    if (visiting.has(jobId)) return `${workflow.file}: its jobs' \`needs\` go round (${jobId})`;
    visiting.add(jobId);
    for (const need of job.needs) {
      const why = visit(need, jobId);
      if (why !== undefined) return why;
    }
    visiting.delete(jobId);
    order.push(job);
    return undefined;
  };
  return visit(id, undefined) ?? order;
}
