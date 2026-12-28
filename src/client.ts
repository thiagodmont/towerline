import { spawn } from "node:child_process";
import { closeSync, existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AgentInfo, Event } from "./api.ts";
import { keysIn } from "./keys.ts";
import { openLog, ownFolder, paths } from "./paths.ts";
import { LINUX_VAR } from "./program.ts";

/** A socket in Towerline's folder that isn't the user's: not their agent, so not talked to. */
export class ForeignSocket extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ForeignSocket";
  }
}

/** An agent is there and doesn't answer: busy, or held up by the system. Not one to start another beside. */
export class Unanswering extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Unanswering";
  }
}

/** The agent of the folder `dir` when it doesn't answer, in words: with its pid, when that runs. */
export function unansweringText(dir: string): string {
  let pid = Number.NaN;
  try {
    pid = Number(readFileSync(paths(dir).pid, "utf8"));
    if (!Number.isInteger(pid) || pid <= 0) throw new Error("no pid");
    process.kill(pid, 0);
  } catch {
    return "the agent is there but doesn't answer";
  }
  return `the agent (pid ${pid}) is there but doesn't answer`;
}

/**
 * What a connection fails with when surely no agent listens: no socket there (nor its folder), one whose agent died,
 * something else in its place, or a path no socket can have. Any other failure may hide one.
 */
const NOBODY: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR", "ECONNREFUSED", "ENOTSOCK", "ENAMETOOLONG"]);

/** Talks to the agent over its socket. */
export class AgentClient {
  constructor(readonly socket: string) {}

  /**
   * Asks the agent `method path`, with a JSON body when given. Throws when no agent answers, or on `signal`, and
   * without asking when the socket is another user's.
   */
  request(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
    const owner = lstatSync(this.socket, { throwIfNoEntry: false })?.uid;
    if (owner !== undefined && owner !== process.getuid?.()) {
      return Promise.reject(new ForeignSocket(`\`${this.socket}\` belongs to another user: it isn't your agent`));
    }
    return fetch(`http://towerline${path}`, {
      unix: this.socket,
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
      ...(signal === undefined ? {} : { signal }),
    });
  }

  /** Its targets, as they are for the jobs of one repository, and of one machine; or nothing when it doesn't answer. */
  async targetsFor(repo: string, onMachine?: string, timeoutMs = 2000): Promise<AgentInfo["targets"]> {
    try {
      const path = `/v1/agent?${new URLSearchParams({ repo, ...(onMachine === undefined ? {} : { machine: onMachine }) })}`;
      const res = await this.request("GET", path, undefined, AbortSignal.timeout(timeoutMs));
      return res.ok ? ((await res.json()) as AgentInfo).targets : undefined;
    } catch {
      return undefined;
    }
  }

  /** What the agent says about itself, or nothing when no agent answers within `timeoutMs`. */
  async info(timeoutMs = 2000): Promise<AgentInfo | undefined> {
    const probe = await this.probe(timeoutMs);
    return typeof probe === "string" ? undefined : probe;
  }

  /**
   * What the agent says about itself; `absent` when surely none runs (no socket, or no one listening on it); `unknown`
   * when it didn't answer in time (or before `signal`), or not as an agent would.
   */
  async probe(timeoutMs = 2000, signal?: AbortSignal): Promise<AgentInfo | "absent" | "unknown"> {
    const timeout = AbortSignal.timeout(timeoutMs);
    try {
      const both = signal === undefined ? timeout : AbortSignal.any([timeout, signal]);
      const res = await this.request("GET", "/v1/agent", undefined, both);
      return res.ok ? ((await res.json()) as AgentInfo) : "unknown";
    } catch (error) {
      if (error instanceof ForeignSocket) throw error;
      return NOBODY.has(String((error as { code?: unknown }).code)) ? "absent" : "unknown";
    }
  }
}

/** An agent's jobs, in words: "2 running and 1 waiting jobs", "1 running job". */
export function jobsText({ running, queued }: Pick<AgentInfo, "running" | "queued">): string {
  const parts = [running > 0 ? `${running} running` : "", queued > 0 ? `${queued} waiting` : ""].filter(Boolean);
  if (parts.length === 0) return "jobs";
  return `${parts.join(" and ")} job${running + queued === 1 ? "" : "s"}`;
}

/**
 * Asks the agent to leave once its jobs end, taking no new one meanwhile (a run that comes waits for the next agent),
 * and waits until it has: `restart` to be started again by launchd, when its service started it. Says what the agent
 * was, or nothing when none runs. An agent from before 0.2.0 can't be asked: one with no job is stopped (SIGTERM), and
 * one with jobs is left alone, with an error saying so.
 */
export async function stopAgent(
  client: AgentClient,
  { restart, say, pollMs = 100 }: { restart: boolean; say?: (text: string) => void; pollMs?: number },
): Promise<AgentInfo | undefined> {
  let info = await client.probe();
  // Not answering isn't gone: it may be busy. Asked again a few times, then this says so.
  for (let tries = 1; info === "unknown" && tries < 3; tries++) info = await client.probe();
  if (info === "absent") return undefined;
  if (info === "unknown") {
    const dir = dirname(client.socket);
    throw new Unanswering(`${unansweringText(dir)}: try again, or see \`${paths(dir).log}\``);
  }
  const res = await client.request("POST", "/v1/agent/stop", { restart }, AbortSignal.timeout(5000));
  if (res.status === 404) {
    if (info.running + info.queued > 0) {
      throw new Error(
        `the agent (Towerline ${info.version}, pid ${info.pid}) is from before 0.2.0, which can't be asked to wait ` +
          `for its jobs, and has ${jobsText(info)}: try again once \`towerline ls\` shows none`,
      );
    }
    try {
      process.kill(info.pid, "SIGTERM");
    } catch {
      // Gone already.
    }
  } else if (!res.ok) {
    throw new Error(((await res.json()) as { error?: string }).error ?? `the agent answered ${res.status}`);
  } else {
    const now = (await res.json()) as AgentInfo;
    if (now.running + now.queued > 0) say?.(`waiting for the agent's ${jobsText(now)} to end; new runs wait too`);
  }
  // Until it is gone: another agent answers, or surely none runs. One that only didn't answer in time is still there.
  for (;;) {
    const now = await client.probe();
    if (now === "absent") return info;
    if (typeof now === "object" && (now.pid !== info.pid || now.startedAt !== info.startedAt)) return info;
    await Bun.sleep(pollMs);
  }
}

/**
 * How to start this program again: the compiled binary alone, or Bun with the script it runs. `main` is what Bun ran
 * (`Bun.main`), which in a compiled binary is a path inside it. Either is started in a project's folder, whose
 * `bunfig.toml` (it may name code to run) and `.env` are none of its own: Bun is told so here, a binary as it is built
 * (`APART` in scripts/release.ts).
 */
export function selfCommand(
  main: string = Bun.main,
  execPath: string = process.execPath,
  exists: (path: string) => boolean = existsSync,
): string[] {
  return main.startsWith("/$bunfs/") || /^[A-Z]:[\\/]~BUN[\\/]/.test(main)
    ? [lasting(execPath, exists)]
    : [execPath, "--config=/dev/null", "--no-env-file", main];
}

/**
 * A path to this binary that outlasts its version. Homebrew runs it from its keg (`…/Cellar/towerline/0.1.0/bin`),
 * which the next upgrade deletes: a launchd service, or an agent, started from there would be left without a
 * program. Its `opt` link (`…/opt/towerline/bin`) follows the version installed.
 */
export function lasting(execPath: string, exists: (path: string) => boolean = existsSync): string {
  const keg = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/([^/]+)$/.exec(execPath);
  if (keg === null) return execPath;
  const opt = `${keg[1]}/opt/${keg[2]}/bin/${keg[3]}`;
  return exists(opt) ? opt : execPath;
}

/**
 * Starts an agent on Towerline's folder `dir`, on its own: detached from this process's session and terminal, its
 * output to the agent's log, so a git hook or a pipe waiting on this process isn't kept open by it. Resolves once it
 * started; rejects, saying why, when it couldn't be (a program that isn't there).
 */
export function spawnAgent(
  dir: string,
  self: readonly string[],
  // Its providers' keys too, by the names it looks for them under: it can't ask for one later.
  env: Record<string, string> = { ...agentEnv(dir), ...keysIn(dir, process.env) },
): Promise<Started> {
  const p = paths(dir);
  // Checked here too: the log is opened before the agent can check anything.
  ownFolder(p);
  const log = openLog(p);
  const [program, ...args] = self as [string, ...string[]];
  const child = spawn(program, [...args, "agent"], {
    detached: true,
    stdio: ["ignore", log, log],
    env,
  });
  child.unref();
  const its: Started = { pid: child.pid ?? 0, ended: false };
  child.once("exit", () => {
    its.ended = true;
  });
  return new Promise((resolve, reject) => {
    child.once("spawn", () => {
      closeSync(log);
      resolve(its);
    });
    child.once("error", (error) => {
      closeSync(log);
      reject(new Error(`couldn't start the agent (\`${self.join(" ")} agent\`): ${error.message}`));
    });
  });
}

/** An agent's process, once started: whether it is over. */
export interface Started {
  pid: number;
  ended: boolean;
}

/** What a started agent needs from the environment, and no more: not the secrets a hook was given for its command. */
const AGENT_ENV = [
  "HOME",
  "USER",
  "LOGNAME",
  "PATH",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "XDG_STATE_HOME",
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  LINUX_VAR,
] as const;

export function agentEnv(
  dir: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const kept: Record<string, string> = { TOWERLINE_HOME: dir };
  for (const name of AGENT_ENV) {
    const value = env[name];
    if (value !== undefined) kept[name] = value;
  }
  return kept;
}

/** How long an agent has to answer: one that is there, and one just started, which a busy machine may take seconds for. */
const ANSWER_MS = 5000;
const START_MS = 15_000;

/**
 * The agent serving `dir`, started when none runs (docs/plan/agent.md › The local agent: the CLI starts it when it
 * isn't running). Two callers at once may each start one: the second finds the first's lock and leaves. So one that
 * ended as it started may be such a second: the other has the time of an agent that is there, and no more is waited for
 * one that can't start. One that is there but doesn't answer in time is `Unanswering`.
 */
export async function ensureAgent(
  dir: string,
  { self = selfCommand(), waitMs, start = spawnAgent, signal }: Partial<EnsureOptions> = {},
): Promise<AgentInfo> {
  const client = new AgentClient(paths(dir).socket);
  let until = Date.now() + (waitMs ?? ANSWER_MS);
  // Each question gets what is left of its time: an agent that is there but doesn't answer can't hold the caller. The
  // last one too has time to be answered, or none there would be taken for one that doesn't answer.
  const left = () => Math.max(250, until - Date.now());
  let started = false;
  let its: Started | undefined;
  for (;;) {
    const said = await client.probe(left(), signal);
    signal?.throwIfAborted();
    if (typeof said === "object") return said;
    if (its?.ended) {
      its = undefined;
      until = Math.min(until, Date.now() + ANSWER_MS);
    }
    if (said === "absent" && !started) {
      started = true;
      its = (await start(dir, self)) ?? undefined;
      until = Date.now() + (waitMs ?? START_MS);
    } else if (Date.now() >= until) {
      if (said === "unknown") throw new Unanswering(`${unansweringText(dir)}: see \`${paths(dir).log}\``);
      throw new Error(`the agent didn't start in time: see \`${paths(dir).log}\``);
    }
    await Bun.sleep(25);
  }
}

export interface EnsureOptions {
  /** How to start this program (`selfCommand`). */
  self: readonly string[];
  /** How long an agent has to answer, and one just started: `ANSWER_MS` and `START_MS` when not said. */
  waitMs: number;
  /** Starts the agent (`spawnAgent`). */
  start: (dir: string, self: readonly string[]) => void | Started | Promise<Started | undefined>;
  /** Ends the wait, with its reason. */
  signal: AbortSignal;
}

/** The events of a job's stream (`POST /v1/jobs`), one at a time: done when the stream ends. */
export async function* events(res: Response): AsyncGenerator<Event, void, undefined> {
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      if (line.trim() !== "") yield JSON.parse(line) as Event;
    }
  }
}
