import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentClient, spawnAgent, stopAgent } from "./client.ts";
import { readConfig } from "./config.ts";
import { ownFolder, paths, socketTooLong } from "./paths.ts";
import type { System } from "./system.ts";

/** The agent's launchd label. */
export const LABEL = "dev.towerline.agent";

/** Set by the service, so its agent knows launchd started it (`AgentInfo.launchd`). */
export const LAUNCHD_ENV = "TOWERLINE_LAUNCHD";

/** What `install` and `uninstall` may be told. */
export interface ServiceOptions {
  /** Says what it waits for (the agent's jobs, before it hands over). */
  say?: (text: string) => void;
  /** How long to wait between tries to load the service. */
  retryMs?: number;
  /** How long to wait for launchd's agent to answer. */
  waitMs?: number;
}

/** launchd is macOS's: elsewhere there's nothing to install. */
export class Unsupported extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Unsupported";
  }
}

export function plistPath(home: string): string {
  return join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
}

/** The launchd job: `towerline agent`, started with the session, started again only when it crashed. */
export function plist(program: readonly string[], log: string, env: Readonly<Record<string, string>> = {}): string {
  const strings = (values: readonly string[]) => values.map((v) => `    <string>${xml(v)}</string>`).join("\n");
  const vars = Object.entries(env);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${strings([...program, "agent"])}
  </array>${
    vars.length === 0
      ? ""
      : `
  <key>EnvironmentVariables</key>
  <dict>
${vars.map(([k, v]) => `    <key>${xml(k)}</key>\n    <string>${xml(v)}</string>`).join("\n")}
  </dict>`
  }
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
</dict>
</plist>
`;
}

function xml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function macOnly(sys: System): void {
  if (sys.platform !== "darwin") {
    throw new Unsupported(
      "`towerline agent install` makes a launchd service, which is macOS's; elsewhere the CLI starts the agent when it's needed",
    );
  }
}

/** Whether the agent is installed as a launchd service. */
export function installed(sys: System): boolean {
  return sys.platform === "darwin" && existsSync(plistPath(sys.home));
}

/** Whether the service installed is the agent of the folder `dir`: it logs to that folder's log. */
export function serves(sys: System, dir: string): boolean {
  if (!installed(sys)) return false;
  return readFileSync(plistPath(sys.home), "utf8").includes(`<string>${xml(paths(dir).log)}</string>`);
}

/**
 * How the CLI starts the agent of `dir` (`ensureAgent`): through launchd when its service is that agent, so the agent
 * serving is the service's; else (or when launchd doesn't start it) here.
 */
export function starter(sys: System): (dir: string, self: readonly string[]) => Promise<void> {
  return async (dir, self) => {
    if (serves(sys, dir) && (await sys.exec(["launchctl", "kickstart", target(sys)])).code === 0) return;
    await spawnAgent(dir, self);
  };
}

/**
 * Makes the agent on `dir` a launchd service, started with the session and now. Says what it did. The agent serving
 * hands over first: it leaves once its jobs end (`stopAgent`), so none is lost. Then the service is loaded, and checked
 * until its agent answers; one that doesn't, and the service installed before (if any) is put back.
 */
export async function install(
  sys: System,
  dir: string,
  { say = () => {}, retryMs = 250, waitMs = 10_000 }: ServiceOptions = {},
): Promise<string> {
  macOnly(sys);
  // An agent that would refuse its folder: don't take out the one installed before for it.
  const tooLong = socketTooLong(paths(dir).socket);
  if (tooLong !== undefined) throw new Error(tooLong);
  const path = plistPath(sys.home);
  mkdirSync(join(sys.home, "Library", "LaunchAgents"), { recursive: true });
  // launchd opens the agent's log, in Towerline's folder, before it starts the agent: the folder must be there, and
  // be the user's alone.
  ownFolder(paths(dir));
  // An agent that would refuse its configuration: don't take out the one installed before for it.
  readConfig(paths(dir));
  const env = { [LAUNCHD_ENV]: "1", ...(sys.env.TOWERLINE_HOME ? { TOWERLINE_HOME: dir } : {}) };
  const previous = existsSync(path) ? readFileSync(path, "utf8") : undefined;
  const client = new AgentClient(paths(dir).socket);
  await stopAgent(client, { restart: false, say });
  writeFileSync(path, plist(sys.self, paths(dir).log, env));
  // Installed before: take the old one out first (it may not be loaded, which is fine).
  await sys.exec(["launchctl", "bootout", target(sys)]);
  const loaded = await load(sys, path, retryMs);
  const failed =
    loaded === undefined ? await launchdServes(sys, client, dir, waitMs) : `launchctl couldn't load it: ${loaded}`;
  if (failed === undefined) {
    return `installed: the agent starts with your session (${path}); \`towerline agent status\` says whether it runs`;
  }
  if (typeof failed === "object") return failed.note;
  await sys.exec(["launchctl", "bootout", target(sys)]);
  if (previous === undefined) {
    rmSync(path, { force: true });
    throw new Error(failed);
  }
  // Put back the service that was there, so a failed reinstall leaves what worked: loaded, and its agent answering.
  writeFileSync(path, previous);
  const back = await load(sys, path, retryMs);
  const answer = back === undefined ? await answers(client, waitMs) : back;
  throw new Error(
    `${failed}; ${answer === undefined ? "the one installed before is back, and serves" : `nor the one installed before: ${answer}`}`,
  );
}

/**
 * Waits for launchd's agent to serve `dir`: nothing once it does. An agent a run started in between (on demand) hands
 * over to it, once its jobs end: a note saying so when they haven't within `waitMs`. Else why it doesn't serve.
 */
async function launchdServes(
  sys: System,
  client: AgentClient,
  dir: string,
  waitMs: number,
): Promise<string | { note: string } | undefined> {
  const until = Date.now() + waitMs;
  for (let info = await client.info(); ; info = await client.info()) {
    if (info?.launchd === true && info.leaving?.why !== "asked") return undefined;
    if (info !== undefined && info.launchd === false && info.leaving === null) {
      // Started by a run, while the service was loading: launchd's found it there, and left.
      await client.request("POST", "/v1/agent/stop", { restart: false }, AbortSignal.timeout(5000));
    }
    // launchd's agent left (an agent held the folder), or hasn't been started: start it now. Nothing when it runs.
    if (info === undefined) await sys.exec(["launchctl", "kickstart", target(sys)]);
    if (Date.now() >= until) {
      if (info?.leaving?.why === "asked") {
        return {
          note:
            `installed (${plistPath(sys.home)}): launchd's agent serves once the jobs of the one serving now ` +
            "(started by a run) end",
        };
      }
      return `launchd loaded it, but its agent didn't answer within ${waitMs / 1000} s: see \`${paths(dir).log}\``;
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
 * Stops the launchd service and removes it. Says what it did. Its agent leaves first, once its jobs end, so none is
 * lost; the next run starts one on its own.
 */
export async function uninstall(sys: System, dir: string, { say = () => {} }: ServiceOptions = {}): Promise<string> {
  macOnly(sys);
  const path = plistPath(sys.home);
  if (!existsSync(path)) return "not installed: nothing to do";
  if (serves(sys, dir)) await stopAgent(new AgentClient(paths(dir).socket), { restart: false, say });
  const out = await sys.exec(["launchctl", "bootout", target(sys)]);
  // bootout fails when the service isn't loaded, which is fine; not when it is still there.
  if (out.code !== 0 && (await sys.exec(["launchctl", "print", target(sys)])).code === 0) {
    throw new Error(`launchctl couldn't unload it: ${said(out)}; it is still installed (${path})`);
  }
  rmSync(path, { force: true });
  return `uninstalled: the agent no longer starts with your session (removed ${path})`;
}

function target(sys: System): string {
  return `gui/${sys.uid}/${LABEL}`;
}

/** Loads the service at `path`, a few times while launchd is still taking out the old one. Nothing, or why not. */
async function load(sys: System, path: string, retryMs: number): Promise<string | undefined> {
  let out = await sys.exec(["launchctl", "bootstrap", `gui/${sys.uid}`, path]);
  for (let attempt = 1; attempt < 4 && out.code !== 0; attempt++) {
    await Bun.sleep(retryMs * attempt);
    out = await sys.exec(["launchctl", "bootstrap", `gui/${sys.uid}`, path]);
  }
  return out.code === 0 ? undefined : said(out);
}

function said(out: { code: number; out: string; err: string }): string {
  return (out.err || out.out).trim() || `exit code ${out.code}`;
}
