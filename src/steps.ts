import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isBasicExpression, isMapping, isSequence } from "@actions/workflow-parser";
import type { TemplateToken } from "@actions/workflow-parser/templates/tokens/template-token";
import {
  ACTIONS,
  type ActionUse,
  actionName,
  askedVersion,
  OWN_VERSION,
  unrunnableAction,
  VERSION_ARGS,
  versionMatches,
  versionSaid,
  withRef,
} from "./actions.ts";
import type { Io } from "./cli.ts";
import {
  condition,
  ExpressionFailure,
  evaluate,
  ifOf,
  type Scope,
  type Status,
  text,
  textOf,
  truthy,
  type Value,
  valueOf,
} from "./expressions.ts";
import { Pack } from "./files.ts";
import { CONTAINER_VAR, type JobRouting, jobRouting, LOCAL, skipped, TARGET_VAR } from "./routing.ts";
import { NO_SETTINGS, readSettings } from "./settings.ts";
import type { System } from "./system.ts";
import { type Installed, Installer, TOOLS_VAR } from "./tools.ts";
import { BadUpload, upload } from "./uploads.ts";
import { type Entry, field, literal, readWorkflow, secretsIn, type WorkflowJob } from "./workflows.ts";

/** How a job (one matrix entry) ended, as `needs` sees it. */
export type JobResult = "success" | "failure" | "cancelled" | "skipped";

/** What the run gives the step runner, in a file (`towerline steps <spec>`): the job, its entry, and what it needs. */
export interface StepsSpec {
  /** The workflow file, from the repository's root (the folder it runs in). */
  file: string;
  job: string;
  entry: Entry;
  /** The `needs` context: each job it needs, its result and outputs. */
  needs: Record<string, { result: JobResult; outputs: Record<string, string> }>;
  /** The `github` context. */
  github: Record<string, Value>;
  /** The `inputs` context (a dispatch's inputs, their defaults). */
  inputs: Record<string, Value>;
  strategy: { "fail-fast": boolean; "job-index": number; "job-total": number; "max-parallel": number };
  /** Where it writes how the job ended: `{ result, outputs }`. */
  result: string;
  /** Where it packs the files its steps keep (`Pack`): without it, whoever runs the job takes none. */
  files?: string;
}

/** A command of the settings (`run:`), as another of the user's machines runs it: by its key, read from the commit's. */
export interface CommandSpec {
  command: string;
  /** As a workflow job's. */
  result: string;
}

/** The exit code of a job that couldn't run here (an action, a secret): Towerline's own, as for a run (125). */
const CANT_RUN = 125;

/**
 * `towerline steps <spec>`: runs a workflow job's steps here, one after the other, in this folder (the repository's
 * root), and exits with the first failing step's code. Started by `towerline run --job` as its queued job's command,
 * so it runs in that job's slot, and is signaled and logged as any command is. Not for people to run.
 */
export async function steps(args: readonly string[], io: Io, sys: System): Promise<number> {
  if (args.length !== 1) {
    io.err("towerline steps: usage: towerline steps <spec> (towerline run --job runs it)\n");
    return 2;
  }
  let spec: StepsSpec | CommandSpec;
  try {
    spec = JSON.parse(readFileSync(args[0] as string, "utf8")) as StepsSpec | CommandSpec;
  } catch (error) {
    io.err(`towerline steps: can't read ${args[0]}: ${(error as Error).message}\n`);
    return 2;
  }
  const settings = readSettings(sys.cwd);
  if (typeof settings === "string") {
    io.err(`towerline steps: ${settings}\n`);
    return 2;
  }
  if ("command" in spec) {
    const routing = jobRouting(settings.routing, spec.command, sys.env[TARGET_VAR] || LOCAL);
    if (routing.run === undefined) {
      io.err(`towerline steps: no command \`${spec.command}\` in the project's settings\n`);
      return 2;
    }
    return say(spec, await runCommand(spec.command, routing as JobRouting & { run: string }, io, sys), io);
  }
  const workflow = readWorkflow(sys.cwd, spec.file, settings);
  const job = workflow.jobs.find((j) => j.id === spec.job);
  if (job === undefined) {
    io.err(
      `towerline steps: no job \`${spec.job}\` in ${spec.file}${workflow.errors[0] ? `: ${workflow.errors[0]}` : ""}\n`,
    );
    return 2;
  }
  const ended = await runSteps(
    job,
    spec,
    { ...ACTIONS, ...settings.actions },
    io,
    sys,
    // The target it runs on, as whoever started it says (GitHub's dispatcher, a slot here): its settings there.
    jobRouting(settings.routing, job.key, sys.env[TARGET_VAR] || LOCAL),
    // Never in a container of the user's machines, whatever its image's variables say.
    sys.env[TOOLS_VAR] && sys.env[CONTAINER_VAR] === undefined ? new Installer(sys.env[TOOLS_VAR], sys) : undefined,
  );
  return say(spec, ended, io);
}

/** Writes how a job ended where its run looks for it; its exit code. */
function say(spec: { result: string }, ended: Ended, io: Io): number {
  try {
    writeFileSync(spec.result, JSON.stringify({ result: ended.result, outputs: ended.outputs }), { mode: 0o600 });
  } catch (error) {
    io.err(`towerline steps: can't say how it ended: ${(error as Error).message}\n`);
  }
  return ended.code;
}

/** Runs a command of the settings here, with its env: as its run does on the machine it was asked for on. */
async function runCommand(key: string, routing: JobRouting & { run: string }, io: Io, sys: System): Promise<Ended> {
  const tell = (line: string) => io.err(`towerline: ${line}\n`);
  let child: ReturnType<System["spawn"]> | undefined;
  let stopped = false;
  const off = sys.onSignal((signal) => {
    stopped = true;
    if (signal !== "SIGINT") child?.kill(signal);
  });
  tell(`${key}: runs here, on ${sys.platform === "darwin" ? "macOS" : "Linux"} ${process.arch}`);
  try {
    const env = { ...sys.env, ...routing.env, TOWERLINE: "1", [TARGET_VAR]: routing.target };
    const code = await spawnStep(["sh", "-c", routing.run], env, sys.cwd, [], sys, (c) => (child = c), tell);
    return { result: stopped ? "cancelled" : code === 0 ? "success" : "failure", outputs: {}, code };
  } finally {
    off();
  }
}

/** A step as it ended, for the `steps` context. */
interface StepEnded {
  outcome: "success" | "failure" | "cancelled" | "skipped";
  conclusion: "success" | "failure" | "cancelled" | "skipped";
  outputs: Record<string, string>;
}

/** How the job ended: its result, outputs and exit code. */
export interface Ended {
  result: JobResult;
  outputs: Record<string, string>;
  code: number;
}

/** The files a step writes to talk back (`GITHUB_ENV`…), made new for each step. */
const FILES = ["GITHUB_ENV", "GITHUB_OUTPUT", "GITHUB_PATH", "GITHUB_STEP_SUMMARY"] as const;

/** Runs a job's steps (docs/plan/workflows.md › Workflow jobs): what it says is on stderr, prefixed `towerline:`. */
export async function runSteps(
  job: WorkflowJob,
  spec: StepsSpec,
  actions: Readonly<Record<string, ActionUse>>,
  io: Io,
  sys: System,
  routing: JobRouting = jobRouting(NO_SETTINGS.routing, job.key),
  installer?: Pick<Installer, "has" | "lacks" | "install">,
): Promise<Ended> {
  const say = (line: string) => io.err(`towerline: ${line}\n`);
  const workspace = sys.cwd;
  const temp = mkdtempSync(join(tmpdir(), "towerline-steps-"));
  const runner = {
    os: sys.platform === "darwin" ? "macOS" : sys.platform === "linux" ? "Linux" : sys.platform,
    arch: process.arch === "arm64" ? "ARM64" : process.arch === "x64" ? "X64" : process.arch.toUpperCase(),
    name: "towerline",
    environment: "self-hosted",
    temp,
    tool_cache: temp,
  };
  const stepsContext: Record<string, StepEnded> = {};
  let status: Status = "success";
  let firstCode: number | undefined;
  let current: ReturnType<System["spawn"]> | undefined;
  let stopped: string | undefined;
  /** Stops what a step does here itself, as a signal stops its command. */
  const stopping = new AbortController();
  let pack: Pack | undefined;
  /** Where its steps' files go, made for the first that keeps some; or why none are kept. */
  const packed = async () => {
    if (spec.files === undefined) return `Towerline takes none from \`${routing.target}\` yet`;
    try {
      pack ??= await Pack.create(spec.files);
      return pack;
    } catch (error) {
      return (error as Error).message;
    }
  };
  const off = sys.onSignal((signal) => {
    // Canceled (or Ctrl-C): no step starts after it; the one running is stopped (Ctrl-C reached it already).
    stopped ??= signal;
    stopping.abort();
    status = "cancelled";
    if (signal !== "SIGINT") current?.kill(signal);
  });
  // Its workspace is where its steps run: in the background, a checkout of the commit, not the working tree.
  const base = {
    github: { ...spec.github, workspace },
    inputs: spec.inputs,
    vars: {},
    secrets: {},
    needs: spec.needs,
    runner,
  };
  const scopeWith = (contexts: Record<string, Value>): Scope => ({ contexts, status, workspace });
  try {
    // The workflow's env, then the job's: each read with what is known at its level.
    const workflowEnv = strings(valueOf(field(job.workflow.root, "env"), scopeWith({ ...base, env: {} })));
    const jobScope = { ...base, matrix: spec.entry, strategy: spec.strategy, job: { status } };
    const jobEnv = strings(valueOf(field(job.token, "env"), scopeWith({ ...jobScope, env: workflowEnv })));
    // Then the settings' (towerline.yml): what this machine needs, over what the workflow says.
    const env: Record<string, string> = { ...workflowEnv, ...jobEnv, ...routing.env };
    const defaults = { ...runDefaults(job.workflow.root), ...runDefaults(job.token) };
    const added: Record<string, string> = {};
    const paths: string[] = [];
    const summaries: string[] = [];
    const runsOn = valueOf(field(job.token, "runs-on"), scopeWith({ ...jobScope, env }));
    say(
      `${job.key}${entryText(spec.entry)}: runs here, on ${runner.os}${runsOn === null ? "" : ` (runs-on: ${text(runsOn)})`}`,
    );
    const timeoutMs = minutes(valueOf(field(job.token, "timeout-minutes"), scopeWith({ ...jobScope, env })));
    const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
    const list = field(job.token, "steps");
    const all: TemplateToken[] = [];
    if (list !== undefined && isSequence(list)) for (let i = 0; i < list.count; i++) all.push(list.get(i));
    for (const [i, step] of all.entries()) {
      const id = literal(field(step, "id")) ?? `__step_${i + 1}`;
      const contexts = (): Record<string, Value> => ({
        ...jobScope,
        job: { status },
        // The settings' env last, as in the step's own environment: `${{ env.X }}` is what `$X` is. `TOWERLINE` is
        // Towerline's, over all of them.
        env: { ...env, ...added, ...routing.env, TOWERLINE: "1", [TARGET_VAR]: routing.target },
        steps: stepsContext as unknown as Value,
      });
      const uses = literal(field(step, "uses"));
      const run = field(step, "run");
      const label = (() => {
        const named = field(step, "name");
        if (named !== undefined) {
          try {
            return textOf(named, scopeWith(contexts()));
          } catch {
            // Said as written below.
          }
        }
        return uses !== undefined
          ? uses
          : `Run ${firstLine(literal(run) ?? (run !== undefined && isBasicExpression(run) ? (run.source ?? "") : ""))}`;
      })();
      const where = `step ${i + 1} of ${all.length}, ${label}`;
      const ended: StepEnded = { outcome: "skipped", conclusion: "skipped", outputs: {} };
      stepsContext[id] = ended;
      // Left out by the settings before anything of it is read: its `if` too.
      if (skipped(routing.skip, { id: literal(field(step, "id")), name: literal(field(step, "name")) })) {
        say(`${where}: skipped: towerline.yml says to (\`skip\`)`);
        continue;
      }
      let go: boolean;
      try {
        go = stopped === undefined && truthy(evaluate(condition(ifOf(field(step, "if"))), scopeWith(contexts())));
      } catch (error) {
        say(`${where}: its \`if\` can't be read: ${(error as Error).message}`);
        go = false;
        ended.outcome = ended.conclusion = "failure";
        status = "failure";
        firstCode ??= 1;
        continue;
      }
      if (!go) continue;
      if (deadline !== undefined && Date.now() >= deadline) {
        say(`${where}: not run: the job's timeout-minutes passed`);
        ended.outcome = ended.conclusion = "failure";
        status = "failure";
        firstCode ??= 1;
        continue;
      }
      let code: number;
      const timeLeft = () => {
        const its = minutes(valueOf(field(step, "timeout-minutes"), scopeWith(contexts())));
        const jobs = deadline === undefined ? undefined : deadline - Date.now();
        return [its, jobs].filter((ms): ms is number => ms !== undefined);
      };
      try {
        const scope = scopeWith(contexts());
        const stepEnv = strings(valueOf(field(step, "env"), scope));
        const secrets = secretsIn(step);
        if (secrets.length > 0) throw new CantRun(`it uses the secret \`${secrets[0]}\`, and Towerline has none`);
        if (uses !== undefined) {
          const inputs = strings(
            valueOf(
              field(step, "with"),
              scopeWith({
                ...contexts(),
                env: {
                  ...(contexts().env as Record<string, Value>),
                  ...stepEnv,
                  ...routing.env,
                  TOWERLINE: "1",
                  [TARGET_VAR]: routing.target,
                },
              }),
            ),
          );
          const limits = timeLeft().map((ms) => AbortSignal.timeout(Math.max(0, ms)));
          const signal = AbortSignal.any([stopping.signal, ...limits]);
          const tell = (line: string) => say(`${where}: ${line}`);
          code = await useAction(uses, inputs, actions, {
            workspace,
            say: tell,
            sys,
            env: { ...sys.env, ...env, ...added, ...routing.env, PATH: pathOf(paths, sys) },
            packed,
            signal,
            installer,
            installed: ({ paths: more, env: its }) => {
              paths.unshift(...more);
              Object.assign(added, its);
            },
          });
        } else {
          const script = textOf(run, scope);
          const contained = sys.env[CONTAINER_VAR] !== undefined;
          if ((!routing.sudo || contained) && /(^|[\s;&|(`])sudo\s/m.test(script)) {
            if (contained) {
              throw new CantRun(
                "it runs `sudo`, and a container has none: put what it installs in the image; `if: ${{ !env.TOWERLINE }}` skips it here",
              );
            }
            throw new CantRun(
              `it runs \`sudo\`, which Towerline doesn't on \`${routing.target}\` unless towerline.yml allows it (\`sudo: true\`, or \`on: { ${routing.target}: { sudo: true } }\`); \`if: \${{ !env.TOWERLINE }}\` skips it here`,
            );
          }
          say(where);
          const files = Object.fromEntries(FILES.map((name) => [name, join(temp, `${name.toLowerCase()}-${i + 1}`)]));
          for (const path of Object.values(files)) writeFileSync(path, "");
          const shell = textOf(field(step, "shell"), scope) || defaults.shell;
          const folder = textOf(field(step, "working-directory"), scope) || defaults["working-directory"];
          const ms = timeLeft();
          const command = shellCommand(shell || undefined, join(temp, `step-${i + 1}`), script, sys.env.PATH);
          const childEnv: Record<string, string | undefined> = {
            ...sys.env,
            ...env,
            ...added,
            ...stepEnv,
            ...routing.env,
            ...files,
            ...githubEnv(spec.github, runner, workspace, job.id),
            TOWERLINE: "1",
            [TARGET_VAR]: routing.target,
            // This runner's own: a run that a step starts installs nothing.
            [TOOLS_VAR]: undefined,
            PATH: pathOf(paths, sys),
          };
          code = await spawnStep(
            command,
            childEnv,
            folder ? resolve(workspace, folder) : workspace,
            ms,
            sys,
            (child) => {
              current = child;
            },
            (line) => say(`${where}: ${line}`),
          );
          current = undefined;
          Object.assign(added, keyValues(readFileSync(files.GITHUB_ENV as string, "utf8")));
          ended.outputs = keyValues(readFileSync(files.GITHUB_OUTPUT as string, "utf8"));
          paths.unshift(
            ...readFileSync(files.GITHUB_PATH as string, "utf8")
              .split("\n")
              .map((line) => line.trim())
              .filter(Boolean)
              .reverse(),
          );
          const summary = readFileSync(files.GITHUB_STEP_SUMMARY as string, "utf8");
          if (summary.trim() !== "") summaries.push(summary);
        }
      } catch (error) {
        if (!(error instanceof CantRun || error instanceof ExpressionFailure || error instanceof BadUpload))
          throw error;
        say(`${where}: ${error instanceof BadUpload ? "" : "can't run here: "}${error.message}`);
        code = error instanceof CantRun ? CANT_RUN : 1;
      }
      const passed = code === 0;
      ended.outcome = stopped !== undefined && !passed ? "cancelled" : passed ? "success" : "failure";
      let continueOnError = false;
      try {
        continueOnError = truthy(valueOf(field(step, "continue-on-error"), scopeWith(contexts())));
      } catch {
        // Read as false.
      }
      ended.conclusion = ended.outcome === "failure" && continueOnError ? "success" : ended.outcome;
      if (ended.conclusion === "failure") {
        say(`${where}: failed (exit ${code})`);
        status = "failure";
        firstCode ??= code;
      } else if (ended.outcome === "failure") say(`${where}: failed (exit ${code}), and goes on (continue-on-error)`);
    }
    for (const summary of summaries) io.err(`\n${summary.trimEnd()}\n\n`);
    if (stopped !== undefined) {
      say(`${job.key}: canceled (${stopped})`);
      return {
        result: "cancelled",
        outputs: {},
        code: 128 + (stopped === "SIGINT" ? 2 : stopped === "SIGHUP" ? 1 : 15),
      };
    }
    let outputs: Record<string, string> = {};
    try {
      outputs = strings(
        valueOf(field(job.token, "outputs"), scopeWith({ ...jobScope, env, steps: stepsContext as unknown as Value })),
      );
    } catch (error) {
      say(`${job.key}: its outputs can't be read: ${(error as Error).message}`);
    }
    return status === "success"
      ? { result: "success", outputs, code: 0 }
      : { result: "failure", outputs, code: firstCode === 0 || firstCode === undefined ? 1 : firstCode };
  } catch (error) {
    if (!(error instanceof ExpressionFailure)) throw error;
    say(`${job.key}: ${error.message}`);
    return { result: "failure", outputs: {}, code: 1 };
  } finally {
    off();
    await pack?.close();
    rmSync(temp, { recursive: true, force: true });
  }
}

/** The `PATH` of a step: the folders the ones before it added (`GITHUB_PATH`, a tool installed), then this machine's. */
const pathOf = (added: readonly string[], sys: System) => [...added, sys.env.PATH ?? ""].filter(Boolean).join(":");

/** A step that can't run here: said by name, and the job stops as failed (125). */
class CantRun extends Error {}

/** A matrix entry, as said in a line. */
function entryText(entry: Entry): string {
  const values = Object.values(entry).map((value) => text(value));
  return values.length === 0 ? "" : ` (${values.join(", ")})`;
}

function firstLine(script: string): string {
  return script.trim().split("\n")[0] ?? "";
}

/** A value as strings by key (`env`, `with`, `outputs`): what isn't a mapping is none. */
function strings(value: Value): Record<string, string> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, text(v)]));
}

/** Minutes as ms, or nothing for none. */
function minutes(value: Value): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" && value !== "" ? Number(value) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n * 60_000 : undefined;
}

/** `defaults.run` of a workflow or job: its shell and folder. */
function runDefaults(token: TemplateToken | undefined): Record<string, string> {
  const run = field(field(token, "defaults"), "run");
  if (run === undefined || !isMapping(run)) return {};
  const out: Record<string, string> = {};
  for (const key of ["shell", "working-directory"]) {
    const value = literal(run.find(key));
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** The variables GitHub gives a step that scripts read, from the `github` and `runner` contexts. Not `GITHUB_ACTIONS`. */
function githubEnv(
  github: Record<string, Value>,
  runner: Record<string, string>,
  workspace: string,
  job: string,
): Record<string, string> {
  const out: Record<string, string> = {
    GITHUB_WORKSPACE: workspace,
    GITHUB_JOB: job,
    RUNNER_OS: runner.os as string,
    RUNNER_ARCH: runner.arch as string,
    RUNNER_TEMP: runner.temp as string,
  };
  for (const key of [
    "sha",
    "ref",
    "ref_name",
    "event_name",
    "repository",
    "repository_owner",
    "workflow",
    "server_url",
  ]) {
    const value = github[key];
    if (typeof value === "string" && value !== "") out[`GITHUB_${key.toUpperCase()}`] = value;
  }
  return out;
}

/**
 * The command that runs a step's script, as GitHub's shells do: `bash -e` when none is said (`sh -e` without bash),
 * `bash --noprofile --norc -eo pipefail` for `bash`, `sh -e`, `python`, `pwsh`, or a command with `{0}` for the file.
 */
export function shellCommand(
  shell: string | undefined,
  file: string,
  script: string,
  path: string | undefined,
): string[] {
  const named = shell?.trim();
  const has = (program: string) => Bun.which(program, path === undefined ? {} : { PATH: path }) !== null;
  let template: string[];
  let ext = ".sh";
  if (named === undefined || named === "") template = has("bash") ? ["bash", "-e", "{0}"] : ["sh", "-e", "{0}"];
  else if (named === "bash") template = ["bash", "--noprofile", "--norc", "-eo", "pipefail", "{0}"];
  else if (named === "sh") template = ["sh", "-e", "{0}"];
  else if (named === "python") {
    template = [has("python") ? "python" : "python3", "{0}"];
    ext = ".py";
  } else if (named === "pwsh" || named === "powershell") {
    template = [named, "-command", ". '{0}'"];
    ext = ".ps1";
  } else if (named.includes("{0}")) template = named.split(/\s+/);
  else throw new CantRun(`the shell \`${named}\` (a command with \`{0}\` for the script runs here)`);
  writeFileSync(file + ext, script, { mode: 0o700 });
  return template.map((word) => word.replace("{0}", file + ext));
}

/** Runs a step's command to its end, stopped after `ms` (the shortest timeout) if given; its exit code. */
async function spawnStep(
  command: string[],
  env: Record<string, string | undefined>,
  cwd: string,
  ms: number[],
  sys: System,
  started: (child: ReturnType<System["spawn"]>) => void,
  say: (line: string) => void,
): Promise<number> {
  let child: ReturnType<System["spawn"]>;
  try {
    child = sys.spawn(command, env, cwd);
  } catch (error) {
    say(`couldn't start \`${command[0]}\`: ${(error as Error).message}`);
    return 127;
  }
  started(child);
  const limit = ms.length === 0 ? undefined : Math.max(0, Math.min(...ms));
  let timedOut = false;
  const timer =
    limit === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          child.kill("SIGTERM");
        }, limit);
  const { code, signal } = await child.exited;
  clearTimeout(timer);
  if (timedOut) say(`stopped: its timeout-minutes passed`);
  if (code !== null) return code;
  return 128 + (signal === "SIGKILL" ? 9 : signal === "SIGINT" ? 2 : signal === "SIGHUP" ? 1 : 15);
}

/** A step's `GITHUB_ENV` or `GITHUB_OUTPUT`: `NAME=value` lines, and `NAME<<END` … `END` for several lines. */
export function keyValues(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] as string).replace(/\r$/, "");
    const heredoc = /^([^=<\s][^=<]*)<<(.+)$/.exec(line);
    if (heredoc !== null) {
      const [, name, end] = heredoc as unknown as [string, string, string];
      const body: string[] = [];
      for (i++; i < lines.length && (lines[i] as string).replace(/\r$/, "") !== end; i++) body.push(lines[i] as string);
      out[name] = body.join("\n");
      continue;
    }
    const at = line.indexOf("=");
    if (at > 0) out[line.slice(0, at)] = line.slice(at + 1);
  }
  return out;
}

/** What a `uses:` step is given. */
interface Using {
  workspace: string;
  say: (line: string) => void;
  sys: System;
  /** The environment of the steps after it, its `PATH` too: a variable may choose a tool's version (`GOTOOLCHAIN`). */
  env: Record<string, string | undefined>;
  packed: () => Promise<Pack | string>;
  signal: AbortSignal;
  /** What installs a tool, on a machine made for this job: without it, only what is there is used. */
  installer: Pick<Installer, "has" | "lacks" | "install"> | undefined;
  /** Hears what a tool it installed changes for the steps after it. */
  installed: (its: Installed) => void;
}

/**
 * A `uses:` step: skipped, its files packed, or its tool looked for as the next steps will find it. One that isn't the
 * version asked for is installed when it can be here, else only said.
 */
async function useAction(
  uses: string,
  given: Record<string, string>,
  actions: Readonly<Record<string, ActionUse>>,
  { workspace, say, sys, env, packed, signal, installer, installed }: Using,
): Promise<number> {
  const why = unrunnableAction(uses);
  if (why !== undefined) throw new CantRun(why);
  const use = actions[actionName(uses)];
  if (use === undefined) {
    throw new CantRun(
      `Towerline doesn't run the action \`${uses}\`: map it in .towerline/towerline.yml (\`actions: { ${actionName(uses)}: skip }\`, or \`tool <program>\`)`,
    );
  }
  if (use.kind === "skip") {
    say(`skipped: ${use.why}`);
    return 0;
  }
  if (use.kind === "keep") {
    return upload(given, { cwd: workspace, home: sys.env.HOME || homedir() }, await packed(), say, signal);
  }
  /**
   * The one that a step with this environment finds: what it says of its version (no words when it doesn't run), or
   * nothing when there is none.
   */
  const look = async (its: Record<string, string | undefined>) => {
    const found = Bun.which(use.tool, its.PATH ? { PATH: its.PATH } : {});
    if (found === null) return undefined;
    try {
      const command = [found, ...(VERSION_ARGS[use.tool] ?? ["--version"])];
      // Where the one asked for can be installed, one that only hands over to it won't do.
      const own = installer?.has(use.tool) ? OWN_VERSION[use.tool] : undefined;
      const { code, out, err } = await sys.exec(command, { env: { ...its, ...own }, signal });
      // Java says before it which options it takes from its variables: they may have numbers.
      return code === 0 ? `${out}\n${err}`.replace(/^(?:NOTE: )?Picked up .*$/gm, "") : "";
    } catch {
      // It can't start (built for another machine, its interpreter gone), or it was stopped.
      return "";
    }
  };
  const stopped = () => {
    say("stopped: its timeout-minutes passed, or its job was stopped");
    return 1;
  };
  const inputs = withRef(use, uses, given);
  const asked = askedVersion(use, inputs, workspace);
  const file = use.versionFile === undefined ? undefined : inputs[use.versionFile];
  if (asked === undefined && file) {
    const there = existsSync(join(workspace, file));
    say(`\`${file}\` ${there ? `says no version of ${use.tool} that Towerline can read` : "isn't here"}: any will do`);
  }
  const said = await look(env);
  if (signal.aborted) return stopped();
  const version = said === undefined ? undefined : versionSaid(said);
  // Whether it is the one asked for: nothing when it can't be told, which one that installs makes sure of.
  const right =
    said === undefined ? false : version === undefined ? undefined : asked === undefined || versionMatches(asked, said);
  const lacks = right === true ? installer?.lacks(use.tool, asked, inputs, said as string) : undefined;
  if (installer?.has(use.tool) && (right !== true || lacks !== undefined)) {
    // Without the checksum that pnpm's may have.
    const which =
      (asked ?? "")
        .trim()
        .replace(/\+sha\d+\.\S+/g, "")
        .replace(/\s*\n\s*/g, ", ") || "(any version)";
    const here =
      said === undefined
        ? "there is none here"
        : version === undefined
          ? "the one here doesn't say its version"
          : `${version} is here${lacks === undefined ? "" : `, ${lacks}`}`;
    say(`installs ${use.tool} ${which}: ${here}`);
    const began = Date.now();
    let its: Installed;
    try {
      its = await installer.install(use.tool, asked, inputs, signal);
    } catch (error) {
      if (signal.aborted) return stopped();
      say(`couldn't install ${use.tool} ${which}: ${(error as Error).message}`);
      return 1;
    }
    installed(its);
    const PATH = [...its.paths, env.PATH].filter(Boolean).join(":");
    const now = versionSaid((await look({ ...env, ...its.env, PATH })) ?? "");
    if (signal.aborted) return stopped();
    say(`installed ${use.tool}${now === undefined ? "" : ` ${now}`}, in ${Math.round((Date.now() - began) / 1000)} s`);
    return 0;
  }
  if (said === undefined) throw new CantRun(`it sets up \`${use.tool}\`, which isn't installed here`);
  if (right === false) say(`uses the installed ${use.tool} ${version}, not ${asked} as asked`);
  else {
    const unsure = right === undefined && asked ? ` (${asked.replace(/\s*\n\s*/g, ", ")} is asked for)` : "";
    say(`uses the installed ${use.tool}${version === undefined ? "" : ` ${version}`}${unsure}`);
  }
  return 0;
}
