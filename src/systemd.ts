import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Manager, type Said, said } from "./manager.ts";
import type { System } from "./system.ts";

/** The agent's unit. */
export const UNIT = "towerline-agent.service";

/** Set by the service, so its agent knows systemd started it (`AgentInfo.service`). */
export const SYSTEMD_ENV = "TOWERLINE_SYSTEMD";

export function unitPath(home: string): string {
  return join(home, ".config", "systemd", "user", UNIT);
}

/**
 * The systemd unit: `towerline agent`, started again only when it crashed or left to be (exit code 75), after a second,
 * however often, as launchd does. When it is stopped, the agent is told first and stops its jobs; what is left of them
 * then is killed.
 */
export function unit(program: readonly string[], log: string, env: Readonly<Record<string, string>> = {}): string {
  // `$` is a variable's in a command only.
  const command = [...program, "agent"].map((word) => quoted(word).replaceAll("$", "$$$$"));
  return `[Unit]
Description=Towerline's agent (https://towerline.dev)
StartLimitIntervalSec=0

[Service]
Type=exec
ExecStart=${command.join(" ")}
${Object.entries(env)
  .map(([name, value]) => `Environment=${quoted(`${name}=${value}`)}\n`)
  .join("")}Restart=on-failure
RestartSec=1
KillMode=mixed
${logsTo(log)}
StandardError=append:${plain(log)}

[Install]
WantedBy=default.target
`;
}

const logsTo = (log: string) => `StandardOutput=append:${plain(log)}`;

/** `%` begins a specifier anywhere in a unit. */
const plain = (text: string) => text.replaceAll("%", "%%");

const quoted = (text: string) => `"${plain(text).replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

/** systemd, the user's own (docs/plan/agent.md › The local agent). */
export function systemd(sys: Pick<System, "exec" | "home" | "uid">): Manager {
  const path = unitPath(sys.home);
  /** A program that isn't there ends with 127, as a shell says. */
  const run = async (...command: string[]): Promise<Said> => {
    try {
      return await sys.exec(command);
    } catch (error) {
      return { code: 127, out: "", err: (error as Error).message };
    }
  };
  const ask = (...words: string[]) => run("systemctl", "--user", ...words);
  const loaded = async () => (await ask("is-active", UNIT)).code === 0;
  return {
    name: "systemd",
    tool: "systemctl",
    path,
    text: unit,
    serves: (text, log) => text.split("\n").includes(logsTo(log)),
    slowed: () => false,
    async missing() {
      const out = await ask("show", "--property=Version");
      if (out.code === 0) return undefined;
      const why = `systemd doesn't answer this user here (${said(out)})`;
      // It is there, and a shell that isn't of a sign-in (`su`, `sudo -u`) has no way to it.
      return out.code === 127
        ? why
        : `${why}: sign in as this user, over ssh for example and not with \`su\`, or \`sudo loginctl enable-linger $USER\` and \`export XDG_RUNTIME_DIR=/run/user/${sys.uid}\` first`;
    },
    async load() {
      for (const words of [["daemon-reload"], ["enable", UNIT]]) {
        const out = await ask(...words);
        if (out.code !== 0) return out;
      }
      return ask("start", UNIT);
    },
    async unload() {
      const out = await ask("stop", UNIT);
      if (out.code !== 0 && (await loaded())) return out;
      // What `enable` made: `disable` does nothing once the unit's file is gone.
      rmSync(join(dirname(path), "default.target.wants", UNIT), { force: true });
      await ask("daemon-reload");
      return out;
    },
    loaded,
    start: () => ask("start", UNIT),
    async runs() {
      // By its number: with none, loginctl asks for the session it is in, and a shell may be in none.
      const user = String(sys.uid);
      const now = await run("loginctl", "show-user", user, "--property=Linger");
      const out = now.out.trim() === "Linger=yes" ? now : await run("loginctl", "enable-linger", user);
      if (out.code === 0) return "starts with this machine, and runs with nobody signed in";
      return `runs while you are signed in only: \`sudo loginctl enable-linger $USER\` keeps it running after (asked without sudo, it was refused: ${said(out)})`;
    },
  };
}
