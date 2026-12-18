import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AgentInfo, ServiceName } from "./api.ts";
import { AgentClient, spawnAgent, stopAgent } from "./client.ts";
import { readConfig } from "./config.ts";
import { LAUNCHD_ENV, launchd } from "./launchd.ts";
import { ownFolder, paths, socketTooLong } from "./paths.ts";
import type { System } from "./system.ts";
import { SYSTEMD_ENV, systemd } from "./systemd.ts";

/** What a program said as it ended. */
export interface Said {
  code: number;
  out: string;
  err: string;
}

/**
 * The system's manager of services, which starts the agent with the session and again after a crash: launchd on macOS,
 * systemd on Linux. What it has of the agent is one file.
 */
export interface Manager {
  readonly name: ServiceName;
  /** The program that answers for it, as a message names it. */
  readonly tool: string;
  /** The service's file. */
  readonly path: string;
  /** The file of the agent that logs to `log`, started with `env`. */
  text(program: readonly string[], log: string, env: Readonly<Record<string, string>>): string;
  /** Whether a file is the service of the agent that logs to `log`. */
  serves(text: string, log: string): boolean;
  /** Why it can't have a service here, or nothing. */
  missing(): Promise<string | undefined>;
  /** Loads the service from its file, and starts it. */
  load(): Promise<Said>;
  /** Stops the service, and forgets it. It may not be loaded. */
  unload(): Promise<Said>;
  loaded(): Promise<boolean>;
  /** Starts the service it has loaded: nothing when it runs. */
  start(): Promise<Said>;
  /** When the service's agent runs, in words, once all is done for it to run as much as it can. */
  runs(): Promise<string>;
}

/** This system's manager of services: none where Towerline knows none. */
export function managerOf(sys: System): Manager | undefined {
  if (sys.platform === "darwin") return launchd(sys);
  return sys.platform === "linux" ? systemd(sys) : undefined;
}

/** The service that started this agent, as its environment says. */
export function startedBy(env: System["env"]): ServiceName | undefined {
  if (env[LAUNCHD_ENV] === "1") return "launchd";
  return env[SYSTEMD_ENV] === "1" ? "systemd" : undefined;
}

/** The service that started the agent that says `info`: one from before 0.18.0 says launchd's only. */
export function serviceOf(info: AgentInfo): ServiceName | undefined {
  return info.launchd === true ? "launchd" : (info.service ?? undefined);
}

/** How long one look at the agent waits for its answer, at least, however little of the wait is left. */
const ANSWER_MS = 1000;

/** What `install` and `uninstall` may be told. */
export interface ServiceOptions {
  /** Says what it waits for (the agent's jobs, before it hands over). */
  say?: (text: string) => void;
  /** How long to wait between tries to load the service. */
  retryMs?: number;
  /** How long to wait for the service's agent to answer. */
  waitMs?: number;
}

/** No manager of services Towerline knows: there's nothing to install. */
export class Unsupported extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Unsupported";
  }
}

/** This system's manager of services, once it is known to have one that answers. */
async function managed(sys: System): Promise<Manager> {
  const manager = managerOf(sys);
  const why = manager === undefined ? `there is none Towerline knows on ${sys.platform}` : await manager.missing();
  if (manager === undefined || why !== undefined) {
    throw new Unsupported(
      `\`towerline agent install\` makes a service of launchd (macOS) or systemd (Linux), and ${why}. Without one, the CLI starts the agent when it's needed; to keep it running, run \`towerline agent\` under what starts this machine's programs`,
    );
  }
  return manager;
}

/** The service's file, when it is installed. */
function fileOf(sys: System): string | undefined {
  const path = managerOf(sys)?.path;
  return path !== undefined && existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

/** The manager the agent is installed as a service of, or nothing. */
export function installed(sys: System): ServiceName | undefined {
  return fileOf(sys) === undefined ? undefined : managerOf(sys)?.name;
}

/** Whether the service installed is the agent of the folder `dir`: it logs to that folder's log. */
export function serves(sys: System, dir: string): boolean {
  const text = fileOf(sys);
  return text !== undefined && managerOf(sys)?.serves(text, paths(dir).log) === true;
}

/** Whether the service installed says so to its agent (`startedBy`): one installed by 0.1.0 doesn't. */
export function marked(sys: System): boolean {
  const text = fileOf(sys);
  return text?.includes(LAUNCHD_ENV) === true || text?.includes(SYSTEMD_ENV) === true;
}

/**
 * What the service gives its agent. `PATH` is the installing shell's: a manager's own is short, and a job that another
 * machine's router sends finds its tools there. Only its whole paths: the agent runs in another folder. No other variable
 * of the shell is written down: one may be a secret.
 */
function serviceEnv(sys: System, dir: string, name: ServiceName): Record<string, string> {
  const path = (sys.env.PATH ?? "").split(":").filter((folder) => folder.startsWith("/"));
  return {
    [name === "launchd" ? LAUNCHD_ENV : SYSTEMD_ENV]: "1",
    ...(sys.env.TOWERLINE_HOME ? { TOWERLINE_HOME: dir } : {}),
    ...(path.length === 0 ? {} : { PATH: [...new Set(path)].join(":") }),
  };
}

/**
 * How the CLI starts the agent of `dir` (`ensureAgent`): through its service when that is installed, so the agent
 * serving is the service's; else here. Here too when its manager doesn't start it, or its agent doesn't answer within
 * `serviceMs`.
 */
export function starter(sys: System, serviceMs = 2000): (dir: string, self: readonly string[]) => Promise<void> {
  return async (dir, self) => {
    if (serves(sys, dir)) {
      // It may be held back a while (a service started again too soon): not past `serviceMs`.
      const started = await Promise.race([managerOf(sys)?.start(), Bun.sleep(serviceMs).then(() => undefined)]);
      if (started?.code === 0 && (await answers(new AgentClient(paths(dir).socket), serviceMs)) === undefined) return;
    }
    await spawnAgent(dir, self);
  };
}

/**
 * Has the agent serving leave once its jobs end (`stopAgent`), with the service's file out of the way meanwhile: a run
 * that comes then starts an agent of its own, not the service's, which unloading it would stop with the job
 * it took. The file is put back when the agent can't be asked to leave.
 */
async function handOver(
  path: string,
  client: AgentClient,
  previous: string | undefined,
  say: (text: string) => void,
): Promise<void> {
  rmSync(path, { force: true });
  try {
    await stopAgent(client, { restart: false, say });
  } catch (error) {
    if (previous !== undefined) writeFileSync(path, previous);
    throw error;
  }
}

/**
 * Makes the agent on `dir` a service of this system's manager, started with the session and now. Says what it did. The agent serving
 * hands over first: it leaves once its jobs end (`stopAgent`), so none is lost. Then the service is loaded, and checked
 * until its agent answers; one that doesn't, and the service installed before (if any) is put back.
 */
export async function install(
  sys: System,
  dir: string,
  { say = () => {}, retryMs = 250, waitMs = 10_000 }: ServiceOptions = {},
): Promise<string> {
  const manager = await managed(sys);
  const { name, path } = manager;
  // An agent that would refuse its folder: don't take out the one installed before for it.
  const tooLong = socketTooLong(paths(dir).socket);
  if (tooLong !== undefined) throw new Error(tooLong);
  mkdirSync(dirname(path), { recursive: true });
  // The manager opens the agent's log, in Towerline's folder, before it starts the agent: the folder must be there, and
  // be the user's alone.
  ownFolder(paths(dir));
  // An agent that would refuse its configuration: don't take out the one installed before for it.
  readConfig(paths(dir));
  const previous = existsSync(path) ? readFileSync(path, "utf8") : undefined;
  const client = new AgentClient(paths(dir).socket);
  await handOver(path, client, previous, say);
  // Installed before: take the old one out first (it may not be loaded, which is fine).
  await manager.unload();
  writeFileSync(path, manager.text(sys.self, paths(dir).log, serviceEnv(sys, dir, name)));
  const loaded = await load(manager, retryMs);
  const failed =
    loaded === undefined ? await itServes(manager, client, dir, waitMs) : `${manager.tool} couldn't load it: ${loaded}`;
  if (failed === undefined || typeof failed === "object") {
    const runs = `installed: the agent ${await manager.runs()} (${path})`;
    return `${runs}; ${failed?.note ?? "`towerline agent status` says whether it runs"}`;
  }
  await manager.unload();
  if (previous === undefined) {
    rmSync(path, { force: true });
    throw new Error(failed);
  }
  // Put back the service that was there, so a failed reinstall leaves what worked: loaded, and its agent serving.
  writeFileSync(path, previous);
  const back = await load(manager, retryMs);
  if (back !== undefined) throw new Error(`${failed}; nor the one installed before: ${back}`);
  // One for another folder is back, and that is all this can tell: its agent serves elsewhere.
  if (!serves(sys, dir)) throw new Error(`${failed}; the one installed before is back (for another folder)`);
  const serving = await itServes(manager, client, dir, waitMs, !marked(sys));
  const after =
    typeof serving === "string"
      ? `nor the one installed before: ${serving}`
      : serving === undefined
        ? "the one installed before is back, and serves"
        : "the one installed before is back, and serves once the jobs of the agent serving now (started by a run) end";
  throw new Error(`${failed}; ${after}`);
}

/**
 * Waits for the service's agent to serve `dir`: nothing once it does. An agent a run started in between (on demand) hands
 * over to it, once its jobs end: a note saying so when they haven't within `waitMs`. Else why it doesn't serve.
 */
async function itServes(
  manager: Manager,
  client: AgentClient,
  dir: string,
  waitMs: number,
  /** For a service installed by 0.1.0, whose agent can't say it is launchd's: any but one a run started is. */
  unmarked = false,
): Promise<string | { note: string } | undefined> {
  try {
    return await waitForIt(manager, client, dir, waitMs, unmarked);
  } catch (error) {
    // A socket that isn't the user's (\`ForeignSocket\`): no agent of theirs to check.
    return `couldn't check its agent: ${(error as Error).message}`;
  }
}

async function waitForIt(
  manager: Manager,
  client: AgentClient,
  dir: string,
  waitMs: number,
  unmarked: boolean,
): Promise<string | { note: string } | undefined> {
  const until = Date.now() + waitMs;
  const left = () => Math.max(1, until - Date.now());
  // Each look at the agent has time to be answered, the last too: one given what is left, near nothing at the end,
  // would say an agent that answers didn't, on a slow machine.
  const answerMs = () => Math.max(ANSWER_MS, left());
  for (let info = await client.info(answerMs()); ; info = await client.info(answerMs())) {
    if (info !== undefined) {
      const its = serviceOf(info) === manager.name;
      if ((its || (unmarked && info.launchd === undefined)) && info.leaving?.why !== "asked") return undefined;
    }
    if (info !== undefined && info.launchd !== undefined && info.leaving === null) {
      // Started by a run, while the service was loading: the service's found it there, and left.
      try {
        await client.request("POST", "/v1/agent/stop", { restart: false }, AbortSignal.timeout(answerMs()));
      } catch {
        // Gone: the next look says so.
      }
    }
    // The service's agent left (an agent held the folder), or hasn't been started: start it now. Nothing when it runs.
    // It may be held back: not past the time left.
    if (info === undefined) await Promise.race([manager.start(), Bun.sleep(left())]);
    if (Date.now() >= until) {
      if (info?.leaving?.why === "asked") {
        return {
          note: `${manager.name}'s agent serves once the jobs of the one serving now (started by a run) end`,
        };
      }
      return `${manager.name} loaded it, but its agent didn't answer within ${waitMs / 1000} s: see \`${paths(dir).log}\``;
    }
    await Bun.sleep(100);
  }
}

/** Waits for an agent to answer: nothing once one does, else why not. */
async function answers(client: AgentClient, waitMs: number): Promise<string | undefined> {
  const until = Date.now() + waitMs;
  while ((await client.info()) === undefined) {
    if (Date.now() >= until) return `its agent didn't answer within ${waitMs / 1000} s`;
    await Bun.sleep(100);
  }
  return undefined;
}

/**
 * Stops the service and removes it. Says what it did. Its agent leaves first, once its jobs end, so none is
 * lost; the next run starts one on its own.
 */
export async function uninstall(sys: System, dir: string, { say = () => {} }: ServiceOptions = {}): Promise<string> {
  const manager = managerOf(sys);
  if (manager === undefined || !existsSync(manager.path)) return "not installed: nothing to do";
  const { path } = manager;
  const why = await manager.missing();
  if (why !== undefined) throw new Error(`${why}: it is still installed (${path})`);
  const previous = readFileSync(path, "utf8");
  if (serves(sys, dir)) await handOver(path, new AgentClient(paths(dir).socket), previous, say);
  else rmSync(path, { force: true });
  const out = await manager.unload();
  // It fails when the service isn't loaded, which is fine; not when it is still there.
  if (out.code !== 0 && (await manager.loaded())) {
    writeFileSync(path, previous);
    throw new Error(`${manager.tool} couldn't unload it: ${said(out)}; it is still installed (${path})`);
  }
  return `uninstalled: the agent no longer starts with your session (removed ${path})`;
}

/** Loads the service, a few times while its manager is still taking out the old one. Nothing, or why not. */
async function load(manager: Manager, retryMs: number): Promise<string | undefined> {
  let out = await manager.load();
  for (let attempt = 1; attempt < 4 && out.code !== 0; attempt++) {
    await Bun.sleep(retryMs * attempt);
    out = await manager.load();
  }
  return out.code === 0 ? undefined : said(out);
}

export function said(out: Said): string {
  return (out.err || out.out).trim() || `exit code ${out.code}`;
}
