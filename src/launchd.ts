import { join } from "node:path";
import type { Manager } from "./manager.ts";
import type { System } from "./system.ts";

/** The agent's launchd label. */
export const LABEL = "dev.towerline.agent";

/** Set by the service, so its agent knows launchd started it (`AgentInfo.launchd`). */
export const LAUNCHD_ENV = "TOWERLINE_LAUNCHD";

/**
 * How launchd has the system treat the agent and all it starts. With none said, macOS holds back their CPU and disk, as
 * it does for upkeep nobody waits for. A watched branch's jobs are the agent's: measured on 2026-12-23, their CPU work took
 * over twice as long as the same started from a shell. `Interactive` is what an app gets.
 */
const PROCESS_TYPE = "<key>ProcessType</key>";

export function plistPath(home: string): string {
  return join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
}

/**
 * The launchd job: `towerline agent`, started with the session, started again only when it crashed or left to be
 * (exit code 75): after a second, not launchd's usual ten, so a restart doesn't keep the runs waiting.
 */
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
  ${PROCESS_TYPE}
  <string>Interactive</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>1</integer>
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
</dict>
</plist>
`;
}

/** A text as a property list has it. */
export function xml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

/** launchd, in the user's session (docs/plan/agent.md › The local agent). */
export function launchd(sys: Pick<System, "exec" | "home" | "uid">): Manager {
  const path = plistPath(sys.home);
  const domain = `gui/${sys.uid}`;
  const ask = (...words: string[]) => sys.exec(["launchctl", ...words]);
  return {
    name: "launchd",
    tool: "launchctl",
    path,
    text: plist,
    serves: (text, log) => text.includes(`<string>${xml(log)}</string>`),
    slowed: (text) => !text.includes(PROCESS_TYPE),
    missing: async () => undefined,
    load: () => ask("bootstrap", domain, path),
    unload: () => ask("bootout", `${domain}/${LABEL}`),
    loaded: async () => (await ask("print", `${domain}/${LABEL}`)).code === 0,
    start: () => ask("kickstart", `${domain}/${LABEL}`),
    runs: async () => "starts with your session",
  };
}
