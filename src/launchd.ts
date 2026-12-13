import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { paths } from "./paths.ts";
import type { System } from "./system.ts";

/** The agent's launchd label. */
export const LABEL = "dev.towerline.agent";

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

/**
 * Makes the agent on `dir` a launchd service, started with the session and now. Says what it did. Loading it right
 * after taking out the one installed before can fail while launchd is still taking that out: it tries a few times.
 */
export async function install(sys: System, dir: string, retryMs = 250): Promise<string> {
  macOnly(sys);
  const path = plistPath(sys.home);
  mkdirSync(join(sys.home, "Library", "LaunchAgents"), { recursive: true });
  // launchd opens the agent's log, in Towerline's folder, before it starts the agent: the folder must be there.
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const env = sys.env.TOWERLINE_HOME ? { TOWERLINE_HOME: dir } : {};
  writeFileSync(path, plist(sys.self, paths(dir).log, env));
  // Installed before: take the old one out first (it may not be loaded, which is fine).
  await sys.exec(["launchctl", "bootout", `gui/${sys.uid}/${LABEL}`]);
  let loaded = await sys.exec(["launchctl", "bootstrap", `gui/${sys.uid}`, path]);
  for (let attempt = 1; attempt < 4 && loaded.code !== 0; attempt++) {
    await Bun.sleep(retryMs * attempt);
    loaded = await sys.exec(["launchctl", "bootstrap", `gui/${sys.uid}`, path]);
  }
  if (loaded.code !== 0) {
    rmSync(path, { force: true });
    throw new Error(`launchctl couldn't load it: ${(loaded.err || loaded.out).trim() || `exit code ${loaded.code}`}`);
  }
  return `installed: the agent starts with your session (${path})`;
}

/** Stops the launchd service and removes it. Says what it did. */
export async function uninstall(sys: System): Promise<string> {
  macOnly(sys);
  const path = plistPath(sys.home);
  if (!existsSync(path)) return "not installed: nothing to do";
  await sys.exec(["launchctl", "bootout", `gui/${sys.uid}/${LABEL}`]);
  rmSync(path, { force: true });
  return `uninstalled: the agent no longer starts with your session (removed ${path})`;
}
