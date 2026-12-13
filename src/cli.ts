import { type Agent, AlreadyRunning, startAgent } from "./agent.ts";
import type { AgentInfo } from "./api.ts";
import { AgentClient } from "./client.ts";
import { command } from "./commands.ts";
import { install, installed, uninstall } from "./launchd.ts";
import { folder, paths } from "./paths.ts";
import { run } from "./run.ts";
import { realSystem, type System } from "./system.ts";
import { VERSION } from "./version.ts";

/** Where a command writes: results to `out`, messages to `err`. */
export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
}

/** Exit codes: 0 ok, 1 an error, 2 a mistake in how it was called. */
export const EXIT = { ok: 0, error: 1, usage: 2 } as const;

const HELP = `towerline: one queue for every project's CI jobs

Usage:
  towerline run [--name N] [--weight W] [--project P] -- <command>
                                                        wait for a slot, run the command here, exit with its
                                                        code (125: Towerline failed; 127: no such command)
  towerline ls [--json]                                 what runs and waits, by target
  towerline status <job> [--json]                       one job (its id, or the start of it)
  towerline logs <job> [--follow]                       a job's log, when its target keeps one
  towerline cancel <job>                                cancel a waiting job, or stop a running one
  towerline agent                                       run the agent here until stopped (the CLI starts it
                                                        when it's needed)
  towerline agent status [--json]                       whether the agent runs (exit code 1 when it doesn't)
  towerline agent install | uninstall                   start the agent with your session, or stop (macOS)
  towerline --version                                   this version

`;

/** Runs the command line \`args\` (without the program's name) and says the exit code. */
export async function cli(args: readonly string[], io: Io, sys: System = realSystem()): Promise<number> {
  const [first] = args;
  if (first === undefined || first === "--help" || first === "-h" || first === "help") {
    io.out(HELP);
    return EXIT.ok;
  }
  if (first === "--version" || first === "-v") {
    io.out(`${VERSION}\n`);
    return EXIT.ok;
  }
  if (first === "run") return run(args.slice(1), io, sys);
  if (first === "ls" || first === "status" || first === "logs" || first === "cancel") {
    return command(first, args.slice(1), io, sys);
  }
  if (first === "agent") return agent(args.slice(1), io, sys);
  io.err(`towerline: unknown command \`${first}\`: see \`towerline --help\`\n`);
  return EXIT.usage;
}

async function agent(args: readonly string[], io: Io, sys: System): Promise<number> {
  const dir = folder(sys.env, sys.platform, sys.home);
  const [sub, ...rest] = args;
  const options = sub === "status" ? ["--json"] : [];
  const unknown = rest.find((a) => !options.includes(a));
  const json = rest.includes("--json");
  if (unknown !== undefined) {
    io.err(`towerline agent: unknown option \`${unknown}\`: see \`towerline --help\`\n`);
    return EXIT.usage;
  }
  try {
    switch (sub) {
      case undefined:
        return await serve(dir, io, sys);
      case "status":
        return await status(dir, json, io, sys);
      case "install":
        io.out(`${await install(sys, dir)}\n`);
        return EXIT.ok;
      case "uninstall":
        io.out(`${await uninstall(sys)}\n`);
        return EXIT.ok;
      default:
        io.err(`towerline agent: unknown command \`${sub}\`: see \`towerline --help\`\n`);
        return EXIT.usage;
    }
  } catch (error) {
    io.err(`towerline agent: ${(error as Error).message}\n`);
    return EXIT.error;
  }
}

/** `towerline agent`: serves the queue until this process is asked to stop. */
async function serve(dir: string, io: Io, sys: System): Promise<number> {
  let running: Agent;
  try {
    running = startAgent({ dir });
  } catch (error) {
    if (!(error instanceof AlreadyRunning)) throw error;
    // Not a failure: the queue is served. launchd, too, leaves it there (it restarts the agent only on a failure).
    const info = await new AgentClient(paths(dir).socket).info();
    io.err(`towerline agent: already running${info === undefined ? "" : ` (pid ${info.pid})`}, on ${dir}\n`);
    return EXIT.ok;
  }
  io.err(`towerline agent: serving ${running.socket} (pid ${process.pid})\n`);
  if (running.abandoned.length > 0) {
    const ended = running.abandoned.map((j) => `${j.id} ${j.state}`).join(", ");
    io.err(`towerline agent: ended the jobs left from before it started: ${ended}\n`);
  }
  await sys.stopped();
  await running.stop();
  io.err("towerline agent: stopped\n");
  return EXIT.ok;
}

/** Where the agent's slot count came from, in words, with how to change it. */
function slotsFrom(info: AgentInfo, config: string): string {
  if (info.slotsFrom === undefined) return "not said by this agent (it is from before config.json: restart it)";
  if (info.slotsFrom === "default") return `the default (set "slots" in ${config}, then restart the agent)`;
  if (info.slotsFrom === "option") return "given when the agent started";
  return `from ${info.slotsFrom} (read when the agent started)`;
}

/** `towerline agent status`: whether an agent answers, and what it says. Exit code 1 when none does. */
async function status(dir: string, json: boolean, io: Io, sys: System): Promise<number> {
  const socket = paths(dir).socket;
  const info = await new AgentClient(socket).info();
  const launchd = installed(sys);
  if (json) {
    io.out(`${JSON.stringify({ running: info !== undefined, socket, launchd, agent: info ?? null })}\n`);
  } else if (info === undefined) {
    io.out(`not running (${socket})\n`);
  } else {
    io.out(
      `running: pid ${info.pid}, Towerline ${info.version} (API v${info.api}), ${info.running} running, ` +
        `${info.queued} waiting, ${info.slots} slot${info.slots === 1 ? "" : "s"}\n` +
        `slots: ${slotsFrom(info, paths(dir).config)}\n` +
        `socket: ${socket}\n`,
    );
  }
  if (!json && sys.platform === "darwin") {
    io.out(`launchd: ${launchd ? "installed" : "not installed (`towerline agent install`)"}\n`);
  }
  return info === undefined ? EXIT.error : EXIT.ok;
}
