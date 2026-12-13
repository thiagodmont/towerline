import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import type { AgentInfo } from "./api.ts";
import { paths } from "./paths.ts";

/** Talks to the agent over its socket. */
export class AgentClient {
  constructor(readonly socket: string) {}

  /** Asks the agent `method path`, with a JSON body when given. Throws when no agent answers. */
  request(method: string, path: string, body?: unknown): Promise<Response> {
    return fetch(`http://towerline${path}`, {
      unix: this.socket,
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    });
  }

  /** What the agent says about itself, or nothing when no agent answers. */
  async info(): Promise<AgentInfo | undefined> {
    try {
      const res = await this.request("GET", "/v1/agent");
      return res.ok ? ((await res.json()) as AgentInfo) : undefined;
    } catch {
      return undefined;
    }
  }
}

/**
 * How to start this program again: the compiled binary alone, or Bun with the script it runs. `main` is what Bun ran
 * (`Bun.main`), which in a compiled binary is a path inside it.
 */
export function selfCommand(main: string = Bun.main, execPath: string = process.execPath): string[] {
  return main.startsWith("/$bunfs/") || /^[A-Z]:[\\/]~BUN[\\/]/.test(main) ? [execPath] : [execPath, main];
}

/**
 * Starts an agent on Towerline's folder `dir`, on its own: detached from this process's session and terminal, its
 * output to the agent's log, so a git hook or a pipe waiting on this process isn't kept open by it.
 */
export function spawnAgent(dir: string, self: readonly string[]): void {
  const p = paths(dir);
  mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  const log = openSync(p.log, "a", 0o600);
  try {
    const [program, ...args] = self as [string, ...string[]];
    spawn(program, [...args, "agent"], {
      detached: true,
      stdio: ["ignore", log, log],
      env: { ...process.env, TOWERLINE_HOME: dir },
    }).unref();
  } finally {
    closeSync(log);
  }
}

/**
 * The agent serving `dir`, started when none answers (docs/PLAN.md › The local agent: the CLI starts it when it isn't
 * running). Two callers at once may each start one: the second finds the first's lock and leaves.
 */
export async function ensureAgent(
  dir: string,
  { self = selfCommand(), waitMs = 5000, start = spawnAgent }: Partial<EnsureOptions> = {},
): Promise<AgentInfo> {
  const client = new AgentClient(paths(dir).socket);
  const running = await client.info();
  if (running !== undefined) return running;
  start(dir, self);
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    await Bun.sleep(25);
    const info = await client.info();
    if (info !== undefined) return info;
  }
  throw new Error(`the agent didn't start within ${waitMs / 1000} s: see \`${paths(dir).log}\``);
}

export interface EnsureOptions {
  /** How to start this program (`selfCommand`). */
  self: readonly string[];
  /** How long to wait for a started agent to answer. */
  waitMs: number;
  /** Starts the agent (`spawnAgent`). */
  start: (dir: string, self: readonly string[]) => void;
}
