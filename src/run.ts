import { accessSync, constants, existsSync, statSync } from "node:fs";
import { constants as os } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { Ahead, Event } from "./api.ts";
import type { Io } from "./cli.ts";
import { AgentClient, ensureAgent, events } from "./client.ts";
import { hostOf, type PullRequest, parsePullRequest, repoUrl } from "./codehost.ts";
import { starter } from "./launchd.ts";
import { LogFile, logOf, ownLogs } from "./logs.ts";
import type { Job, JobRequest } from "./model.ts";
import { folder, paths } from "./paths.ts";
import { Pipe } from "./pipe.ts";
import type { Output, StopSignal, System } from "./system.ts";

/**
 * `towerline run`'s own exit codes, apart from the command's: as `env` and `timeout` have them, so a hook can tell a
 * test that failed from a Towerline that did.
 */
export const RUN_EXIT = {
  /** Towerline couldn't run it (no agent, a full disk). */
  failed: 125,
  /** The command is there but couldn't be started. */
  cannotRun: 126,
  /** The command isn't there. */
  notFound: 127,
} as const;

/** Less free space than this where the command runs, and it isn't started: a full disk would fail it anyway. */
export const MIN_FREE_BYTES = 1024 ** 3;

const USAGE =
  "towerline run [--name N] [--weight W] [--project P] [--log] [--commit SHA] [--branch B] [--repo URL] [--pr N|URL] -- <command>";

/** The flags that take a value, and the option each sets. */
const VALUED = {
  "--name": "name",
  "--weight": "weight",
  "--project": "project",
  "--commit": "commit",
  "--branch": "branch",
  "--repo": "repo",
  "--pr": "pr",
} as const;

interface Options {
  name?: string;
  weight?: number;
  project?: string;
  /** What it was run for, when the run says it rather than git: the commit, branch, repository and pull request. */
  commit?: string;
  branch?: string;
  repo?: string;
  pr?: PullRequest;
  /** Keep the command's output as the job's log. */
  log?: boolean;
  command: string[];
}

/** `towerline run`'s arguments: everything after `--` is the command, word for word. Or why they aren't right. */
export function parseRun(args: readonly string[]): Options | string {
  const split = args.indexOf("--");
  if (split < 0) return `put the command after \`--\`: ${USAGE}`;
  const command = args.slice(split + 1);
  if (command.length === 0) return `no command after \`--\`: ${USAGE}`;
  const options: Options = { command };
  const flags = args.slice(0, split);
  for (let i = 0; i < flags.length; i += 2) {
    const [flag, value] = [flags[i] as string, flags[i + 1]];
    if (flag === "--log") {
      options.log = true;
      i -= 1;
      continue;
    }
    if (!Object.hasOwn(VALUED, flag)) return `unknown option \`${flag}\``;
    if (value === undefined) return `\`${flag}\` needs a value`;
    const option = VALUED[flag as keyof typeof VALUED];
    if (option === "weight") {
      const weight = Number(value);
      if (!Number.isInteger(weight) || weight < 1) return "`--weight` is a whole number, at least 1";
      options.weight = weight;
    } else if (option === "pr") {
      const pr = parsePullRequest(value);
      if (typeof pr === "string") return pr;
      options.pr = pr;
    } else if (option === "commit") {
      if (!/^[0-9a-f]{7,64}$/i.test(value)) return "`--commit` is a commit's hash";
      options.commit = value.toLowerCase();
    } else if (option === "branch") {
      const branch = value.replace(/^refs\/heads\//, "");
      if (branch.trim() === "") return "`--branch` is a branch's name";
      options.branch = branch;
    } else if (option === "repo") {
      if (value.trim() === "") return "`--repo` is a repository's URL";
      options.repo = repoUrl(value);
    } else options[option] = value;
  }
  return options;
}

/** The project a command run in `cwd` belongs to: its git repository's folder name, or else the folder's own. */
export function projectOf(cwd: string): string {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return basename(dir);
    if (dirname(dir) === dir) return basename(cwd) || cwd;
  }
}

/**
 * Why `program` can't be run, with the exit code that says so, or nothing when it can: a path must be a file that can
 * be run, a name must be one on `PATH` (which finds only those). Checked before the wait, not after it.
 */
function unrunnable(program: string, env: System["env"], cwd: string): [string, number] | undefined {
  if (!program.includes("/")) {
    // Looked up as the command will be: on its PATH, or with none, on the one a program gets by default.
    return Bun.which(program, env.PATH === undefined ? { cwd } : { PATH: env.PATH, cwd }) === null
      ? [`command not found: ${program}`, RUN_EXIT.notFound]
      : undefined;
  }
  const path = resolve(cwd, program);
  if (!existsSync(path)) return [`command not found: ${program}`, RUN_EXIT.notFound];
  try {
    accessSync(path, constants.X_OK);
    if (statSync(path).isFile()) return undefined;
  } catch {
    // Not executable: said below.
  }
  return [`can't run \`${program}\`: it isn't an executable file`, RUN_EXIT.cannotRun];
}

/**
 * `towerline run -- <command>`: waits for a slot, runs the command here (this terminal, environment and folder), and
 * exits with its code (docs/PLAN.md › Local jobs run where they were asked for). It says nothing unless it has to wait.
 */
export async function run(args: readonly string[], io: Io, sys: System): Promise<number> {
  const options = parseRun(args);
  if (typeof options === "string") {
    io.err(`towerline run: ${options}\n`);
    return 2;
  }
  const { command } = options;
  const program = command[0] as string;
  const why = unrunnable(program, sys.env, sys.cwd);
  if (why !== undefined) {
    io.err(`towerline run: ${why[0]}\n`);
    return why[1];
  }
  const full = diskFull(sys);
  if (full !== undefined) {
    io.err(`towerline run: ${full}\n`);
    return RUN_EXIT.failed;
  }
  const dir = folder(sys.env, sys.platform, sys.home);
  // Run from a job that holds a slot still: waiting for another would wait on itself. When the agent can't say,
  // the slot is taken as held: queueing behind its own job could wait forever, running at once can't.
  const parent = sys.env.TOWERLINE_JOB ? await jobState(dir, sys.env.TOWERLINE_JOB) : "ended";
  if (parent === "unknown") {
    io.err("towerline run: couldn't ask the agent whether this job's slot is held: running it in that slot\n");
  }
  if (parent !== "ended") return exitOf(await runChild(command, sys.env, sys, io));
  const request: JobRequest = {
    project: options.project ?? projectOf(sys.cwd),
    name: options.name ?? command.join(" ").slice(0, 80),
    command,
    weight: options.weight ?? 1,
    targets: ["local"],
    ...(await madeFor(options, sys)),
    ...(options.log ? { keepLog: true } : {}),
  };
  // The agent may go away while the run waits (restarted, or stopped): ask the next one once.
  let held = await hold(dir, request, io, sys);
  if (held.kind === "lost") {
    io.err(`towerline run: the agent went away (${held.why}): asking again\n`);
    held = await hold(dir, request, io, sys);
  }
  switch (held.kind) {
    case "refused":
      io.err(`towerline run: ${held.why}\n`);
      return 2;
    case "lost":
      io.err(`towerline run: no slot: the agent went away (${held.why})\n`);
      return RUN_EXIT.failed;
    case "left":
      io.err("towerline run: left the queue\n");
      return 128 + signo(held.signal);
    case "canceled":
      // As a command stopped by SIGTERM would: it was asked to stop before it started.
      io.err("towerline run: canceled while it waited (`towerline cancel`)\n");
      return 128 + signo("SIGTERM");
    case "started":
      // The command run is the one given here and checked above: the agent only gives the slot.
      return runHeld(held, command, dir, sys, io, options.log === true);
  }
}

type Held =
  | { kind: "started"; job: Job; token: string; abort: AbortController; rest: AsyncGenerator<Event, void> }
  | { kind: "refused"; why: string }
  | { kind: "lost"; why: string }
  | { kind: "left"; signal: StopSignal }
  | { kind: "canceled" };

/**
 * Submits the job to the agent, started when none runs. An agent that is leaving (an upgrade, `agent restart`)
 * refuses it (503) until it has gone: this tries again, with the next agent. Says the answer; why there is none; or
 * nothing on `signal`.
 */
async function submit(
  dir: string,
  request: JobRequest,
  io: Io,
  sys: System,
  signal: AbortSignal,
): Promise<Response | string | undefined> {
  const client = new AgentClient(paths(dir).socket);
  let told = false;
  // A connection that fails, with an agent answering: tried a few times (it was leaving), then it's what happened.
  for (let failed = 0; ; ) {
    try {
      await ensureAgent(dir, { self: sys.self, start: starter(sys) });
    } catch (error) {
      // Asked to stop meanwhile: that, not a failure to try again.
      if (signal.aborted) return undefined;
      return (error as Error).message;
    }
    if (signal.aborted) return undefined;
    let res: Response | undefined;
    try {
      res = await client.request("POST", "/v1/jobs", request, signal);
    } catch (error) {
      if (signal.aborted) return undefined;
      if (++failed >= 3) return (error as Error).message;
    }
    if (res !== undefined && res.status !== 503) return res;
    if (!told) io.err("towerline run: the agent is restarting: waiting for the next one\n");
    told = true;
    await sleep(RETRY_MS, signal);
    if (signal.aborted) return undefined;
  }
}

/** How long a run waits before it asks again an agent that is leaving. */
const RETRY_MS = 250;

/** Resolves after `ms`, or as soon as `signal` aborts. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done);
  });
}

/** Queues the job and waits for its slot, saying who it waits behind. A stop signal while it waits leaves the queue. */
async function hold(dir: string, request: JobRequest, io: Io, sys: System): Promise<Held> {
  const abort = new AbortController();
  let left: StopSignal | undefined;
  const off = sys.onSignal((signal) => {
    left = signal;
    abort.abort();
  });
  try {
    const res = await submit(dir, request, io, sys, abort.signal);
    if (res === undefined) return { kind: "left", signal: left as StopSignal };
    if (typeof res === "string") return { kind: "lost", why: res };
    if (!res.ok) {
      const { error } = (await res.json()) as { error: string };
      return res.status === 400 ? { kind: "refused", why: error } : { kind: "lost", why: error };
    }
    const stream = events(res);
    let token = "";
    let since: number | undefined;
    let told = "";
    for (let next = await stream.next(); !next.done; next = await stream.next()) {
      const event = next.value;
      if (event.event === "queued") token = event.token;
      if (event.event === "queued" || event.event === "waiting") {
        const behind = describe(event.ahead);
        if (behind !== "" && behind !== told) {
          since ??= Date.now();
          io.err(`towerline run: waiting for a slot, behind ${behind}\n`);
        }
        told = behind;
      }
      if (event.event === "canceled") return { kind: "canceled" };
      if (event.event === "started") {
        if (since !== undefined) io.err(`towerline run: got a slot after ${duration(Date.now() - since)}\n`);
        return { kind: "started", job: event.job, token, abort, rest: stream };
      }
    }
    return { kind: "lost", why: "its stream ended" };
  } catch (error) {
    if (left !== undefined) return { kind: "left", signal: left };
    return { kind: "lost", why: (error as Error).message };
  } finally {
    off();
  }
}

/** Runs the command of a job that has its slot, then reports how it ended. Its exit code is the run's. */
async function runHeld(
  held: Extract<Held, { kind: "started" }>,
  command: readonly string[],
  dir: string,
  sys: System,
  io: Io,
  keepLog: boolean,
): Promise<number> {
  const log = keepLog ? openJobLog(held.job, dir, io) : undefined;
  // Keep reading the stream (heartbeats) while the command runs; it ends when the agent closes it or goes away.
  // Asked to stop (`towerline cancel`): the command is stopped as SIGTERM would stop it.
  const cancel: Cancel = { asked: false };
  const drained = (async () => {
    try {
      for (let next = await held.rest.next(); !next.done; next = await held.rest.next()) {
        if (next.value.event === "cancel" && !cancel.asked) {
          cancel.asked = true;
          io.err("towerline run: canceled (`towerline cancel`): stopping the command\n");
          cancel.stop?.();
        }
      }
    } catch {
      // The agent went away, or the run hung up: the report below says what that means.
    }
  })();
  // The disk may have filled while the job waited (the job before it writing): checked again before it starts.
  const full = diskFull(sys);
  const ended =
    full === undefined
      ? await runChild(
          command,
          { ...sys.env, TOWERLINE_JOB: held.job.id },
          sys,
          io,
          cancel,
          log === undefined ? undefined : { log, dir: paths(dir).logs },
        )
      : undefined;
  if (full !== undefined) {
    io.err(`towerline run: ${full}\n`);
    log?.note(full);
  }
  log?.close();
  const exitCode =
    ended === undefined ? RUN_EXIT.failed : (ended.code ?? (ended.signal === null ? RUN_EXIT.cannotRun : null));
  try {
    const res = await new AgentClient(paths(dir).socket).request(
      "POST",
      `/v1/jobs/${encodeURIComponent(held.job.id)}/end`,
      { exitCode, token: held.token },
      AbortSignal.timeout(5000),
    );
    if (!res.ok) throw new Error(((await res.json()) as { error: string }).error);
  } catch (error) {
    io.err(`towerline run: couldn't tell the agent how it ended (${(error as Error).message}): its job is lost\n`);
  }
  held.abort.abort();
  await drained;
  return ended === undefined ? RUN_EXIT.failed : exitOf(ended);
}

/**
 * The log the agent gave the job, created: the file `logOf` names in Towerline's folder, and none other. Without one
 * (an agent from before `--log`, a file that can't be made), the command runs all the same, and this says why.
 */
function openJobLog(job: Job, dir: string, io: Io): LogFile | undefined {
  const logs = paths(dir).logs;
  if (job.log !== logOf(logs, job.id)) {
    io.err(
      "towerline run: the agent keeps no log: it is from an older Towerline (`towerline agent restart`), or can't use its logs folder (its agent.log says why)\n",
    );
    return undefined;
  }
  try {
    ownLogs(logs);
    return LogFile.create(job.log);
  } catch (error) {
    io.err(`towerline run: can't keep its log (${(error as Error).message}): running it without\n`);
    return undefined;
  }
}

/** How long the output of a command that ended is still read: a process it left running may hold it open. */
const DRAIN_MS = 2000;

/** A command's log, and the folder its pipes are made in. */
interface Capture {
  log: LogFile;
  dir: string;
}

/**
 * The pipes a command writes to instead of this process's outputs, to be kept in its log too. A terminal is left as
 * it is (colours, progress bars, its size), and its output isn't kept. Two outputs that go to the same place (a git
 * hook's, `2>&1`) share one pipe, which keeps their order.
 */
function pipesFor({ log, dir }: Capture, sys: System): Map<Output, Pipe> {
  const kept = (["stdout", "stderr"] as const).filter((output) => {
    if (!sys.terminal(output)) return true;
    log.note(`its ${output} went to a terminal, which Towerline leaves as it is: not kept here`);
    return false;
  });
  const pipes = new Map<Output, Pipe>();
  try {
    if (kept.length === 2 && sys.sameOutputs()) {
      const shared = Pipe.open(dir);
      pipes.set("stdout", shared).set("stderr", shared);
    } else for (const output of kept) pipes.set(output, Pipe.open(dir));
  } catch (error) {
    for (const pipe of pipes.values()) pipe.close();
    log.note(`its output isn't kept: ${(error as Error).message}`);
    return new Map();
  }
  return pipes;
}

/**
 * Passes on what a command writes to `pipe`, as it comes, to `output` and its log. When no one reads `output` any more
 * (a `| head` that ended), the pipe is closed: the command finds that out as it would without Towerline (SIGPIPE).
 */
async function pass(pipe: Pipe, output: Output, log: LogFile, sys: System, io: Io): Promise<void> {
  try {
    for await (const bytes of pipe.read()) {
      log.write(bytes);
      try {
        await sys.write(output, bytes);
      } catch {
        pipe.close();
        return;
      }
    }
  } catch (error) {
    // The command's output can't be read: it is cut off, as it would be by a reader that went away.
    pipe.close();
    log.note(`its output couldn't be read any more: ${(error as Error).message}`);
    io.err(`towerline run: its output couldn't be read any more (${(error as Error).message})\n`);
  }
}

/** Why the disk the command runs on is too full to start it, or nothing. */
function diskFull(sys: System): string | undefined {
  let free: number;
  try {
    free = sys.freeBytes(sys.cwd);
  } catch (error) {
    return `can't tell how much space is free on the disk of ${sys.cwd}: ${(error as Error).message}`;
  }
  if (free >= MIN_FREE_BYTES) return undefined;
  return (
    `only ${Math.floor(free / 1024 ** 2)} MB free on the disk of ${sys.cwd}: ` +
    "free some space first (a full disk fails the run anyway)"
  );
}

/**
 * Whether the job `id` runs still, as the agent says: a nested run may use its slot only then. A job that ended, or
 * that the agent doesn't know (a leftover TOWERLINE_JOB), is `ended`; an agent that doesn't answer, `unknown`.
 */
async function jobState(dir: string, id: string): Promise<"running" | "ended" | "unknown"> {
  try {
    const res = await new AgentClient(paths(dir).socket).request(
      "GET",
      `/v1/jobs/${encodeURIComponent(id)}`,
      undefined,
      AbortSignal.timeout(2000),
    );
    if (res.status === 404) return "ended";
    if (!res.ok) return "unknown";
    return ((await res.json()) as { job: Job }).job.state === "running" ? "running" : "ended";
  } catch {
    return "unknown";
  }
}

/**
 * Runs `command` in this terminal and waits for it. A stop signal doesn't stop `towerline run` before its command:
 * SIGTERM and SIGHUP are passed on to it, and SIGINT isn't, since a Ctrl-C in the terminal reaches it already.
 */
async function runChild(
  command: readonly string[],
  env: System["env"],
  sys: System,
  io: Io,
  cancel: Cancel = { asked: false },
  capture?: Capture,
): Promise<{ code: number | null; signal: string | null }> {
  const log = capture?.log;
  const pipes = capture === undefined ? new Map<Output, Pipe>() : pipesFor(capture, sys);
  const unique = [...new Set(pipes.values())];
  let child: ReturnType<System["spawn"]>;
  try {
    child = sys.spawn(
      command,
      env,
      sys.cwd,
      Object.fromEntries([...pipes].map(([output, pipe]) => [output, pipe.writer])),
    );
  } catch (error) {
    for (const pipe of unique) pipe.close();
    log?.note(`couldn't start \`${command[0]}\`: ${(error as Error).message}`);
    io.err(`towerline run: couldn't start \`${command[0]}\`: ${(error as Error).message}\n`);
    return { code: null, signal: null };
  }
  // Set before the stream is read again: a cancel that came while it was being started is read after this.
  // Asked to stop: what is left of its output is waited for DRAIN_MS at most, however slowly it is read.
  let stopping = false;
  cancel.stop = () => {
    stopping = true;
    child.kill("SIGTERM");
  };
  const off = sys.onSignal((signal) => {
    stopping = true;
    if (signal !== "SIGINT") child.kill(signal);
  });
  // The command has its own ends now: the pipes end when its are closed.
  for (const pipe of unique) pipe.closeWriter();
  const passing = unique.map((pipe) =>
    pass(pipe, pipes.get("stdout") === pipe ? "stdout" : "stderr", log as LogFile, sys, io),
  );
  try {
    return await child.exited;
  } finally {
    off();
    // Ended: a cancel that comes now has nothing to stop (and its pid may be another process's soon).
    delete cancel.stop;
    // What the command wrote is passed on to the end, however slowly it is read (`| less`); a process it left that
    // holds a pipe open is waited for DRAIN_MS at most.
    for (const pipe of unique) pipe.finish(DRAIN_MS);
    await (stopping ? Promise.race([Promise.all(passing), Bun.sleep(DRAIN_MS)]) : Promise.all(passing));
    for (const pipe of unique) pipe.close();
    if (log?.stopped !== undefined) io.err(`towerline run: its log stopped early: ${log.stopped}\n`);
  }
}

/** A cancel of the running job: whether it was asked, and how to stop the command once it runs. */
interface Cancel {
  asked: boolean;
  stop?: () => void;
}

/** The exit code of a command that ended so: its own, 128 + the signal's number, or 126 when it never started. */
function exitOf({ code, signal }: { code: number | null; signal: string | null }): number {
  if (code !== null) return code;
  return signal === null ? RUN_EXIT.cannotRun : 128 + signo(signal);
}

function signo(signal: string): number {
  return os.signals[signal as keyof typeof os.signals] ?? 0;
}

/**
 * What a run is for: its commit, branch, repository and pull request. What the run says (`--commit`…) wins; the rest
 * comes from the git repository the command runs in, when there is one. A detached head has no branch; the repository
 * is the branch's remote's (or `origin`'s), without credentials. The pull request is the agent's to find.
 */
export async function madeFor(
  options: Pick<Options, "commit" | "branch" | "repo" | "pr">,
  sys: System,
): Promise<Pick<JobRequest, "commit" | "branch" | "repo" | "pr">> {
  const git = async (...args: string[]): Promise<string | undefined> => {
    try {
      const { code, out } = await sys.exec(["git", "-C", sys.cwd, ...args]);
      return code === 0 && out.trim() !== "" ? out.trim() : undefined;
    } catch {
      return undefined;
    }
  };
  const [commit, head] = await Promise.all([
    options.commit ?? git("rev-parse", "HEAD"),
    options.branch === undefined || options.repo === undefined ? git("rev-parse", "--abbrev-ref", "HEAD") : undefined,
  ]);
  const branch = options.branch ?? (head === "HEAD" ? undefined : head);
  let repo = options.repo;
  if (repo === undefined && (commit !== undefined || head !== undefined)) {
    // The remote the branch pushes to (the one the run named, else the one checked out), else `origin`.
    const remote = (branch === undefined ? undefined : await git("config", `branch.${branch}.remote`)) ?? "origin";
    const url = await git("remote", "get-url", remote);
    repo = url === undefined ? undefined : repoUrl(url);
  }
  // A number alone gets its page when the code host is known.
  const pr =
    options.pr === undefined || options.pr.url !== null || repo === undefined
      ? options.pr
      : { number: options.pr.number, url: hostOf(repo)?.pullUrl(options.pr.number) ?? null };
  return {
    ...(commit === undefined ? {} : { commit }),
    ...(branch === undefined ? {} : { branch }),
    ...(repo === undefined ? {} : { repo }),
    ...(pr === undefined ? {} : { pr }),
  };
}

/** Who a job waits behind, in a few words: "web › e2e (running), api › unit (waiting) and 2 more". */
export function describe(ahead: readonly Ahead[]): string {
  const named = ahead
    .slice(0, 3)
    .map((a) => `${printable(a.project)} › ${printable(a.name)} (${a.state === "running" ? "running" : "waiting"})`)
    .join(", ");
  return ahead.length > 3 ? `${named} and ${ahead.length - 3} more` : named;
}

/** Another job's words, safe to print to this terminal: control characters (escapes, new lines) shown as `?`. */
export function printable(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
}

/** A wait, in words: "45 s", "2 min 13 s". */
export function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}
