import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Agent, startAgent } from "../src/agent.ts";
import { cli } from "../src/cli.ts";
import { AgentClient } from "../src/client.ts";
import { paths } from "../src/paths.ts";
import { install, installed, marked, serves, startedBy, starter, Unsupported, uninstall } from "../src/service.ts";
import { realSystem, type System } from "../src/system.ts";
import { UNIT, unit, unitPath } from "../src/systemd.ts";
import { holdJob } from "./fixtures/launchd.ts";
import { until } from "./until.ts";

let home: string;
let dir: string;
let agents: Set<Agent>;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "tl-sysd-"));
  dir = join(home, "towerline");
  agents = new Set();
});
afterEach(async () => {
  for (const agent of agents) await agent.stop();
  rmSync(home, { recursive: true, force: true });
});

/** A made-up Linux whose systemd starts the agent in this process, as its unit would. `says` answers first. */
function linux(says: (command: string) => { code: number; out?: string; err?: string } | undefined = () => undefined) {
  const ran: string[] = [];
  const launch = () => {
    if (agents.size > 0) return;
    try {
      const agent = startAgent({ dir, service: "systemd", checkMs: 10 });
      agents.add(agent);
      void agent.left.then(() => (agents.delete(agent) ? agent.stop() : undefined));
    } catch {
      // Another agent holds the folder: the service's leaves.
    }
  };
  const link = join(dirname(unitPath(home)), "default.target.wants", UNIT);
  const sys: System = {
    ...realSystem(),
    env: { PATH: "/opt/node/bin:/usr/bin", MY_SECRET: "s3cret", TOWERLINE_HOME: dir },
    platform: "linux",
    home,
    uid: 1000,
    self: ["/opt/towerline/towerline"],
    stopped: () => Promise.resolve(),
    async exec(command) {
      const said = command.join(" ");
      ran.push(said);
      const told = says(said);
      if (told !== undefined) return { out: "", err: "", ...told };
      const ok = { code: 0, out: "", err: "" };
      if (said === `systemctl --user enable ${UNIT}`) {
        mkdirSync(dirname(link), { recursive: true });
        rmSync(link, { force: true });
        symlinkSync(unitPath(home), link);
      } else if (said === `systemctl --user start ${UNIT}`) launch();
      else if (said === `systemctl --user is-active ${UNIT}`) return { ...ok, code: agents.size > 0 ? 0 : 3 };
      else if (said === `systemctl --user stop ${UNIT}`) {
        for (const agent of [...agents]) {
          agents.delete(agent);
          await agent.stop();
        }
      }
      return ok;
    },
  };
  const linked = () => lstatSync(link, { throwIfNoEntry: false }) !== undefined;
  return { sys, ran, linked };
}
const client = () => new AgentClient(paths(dir).socket);

describe("the systemd unit", () => {
  it("runs `towerline agent`, again only after a crash and however often, logging to the agent's log", () => {
    expect(unit(["/opt/towerline"], "/d/agent.log", { PATH: "/usr/bin" })).toBe(`[Unit]
Description=Towerline's agent (https://towerline.dev)
StartLimitIntervalSec=0

[Service]
Type=exec
ExecStart="/opt/towerline" "agent"
Environment="PATH=/usr/bin"
Restart=on-failure
RestartSec=1
KillMode=mixed
StandardOutput=append:/d/agent.log
StandardError=append:/d/agent.log

[Install]
WantedBy=default.target
`);
  });

  it("keeps what systemd would read otherwise: a specifier, a variable, a quote, a backslash", () => {
    const text = unit(['/a "b"/$c/100%\\x'], "/l%h/agent.log", { PATH: "/$x/%h bin" });
    expect(text).toContain('ExecStart="/a \\"b\\"/$$c/100%%\\\\x" "agent"\n');
    expect(text).toContain('Environment="PATH=/$x/%%h bin"\n');
    expect(text).toContain("StandardOutput=append:/l%%h/agent.log\n");
  });
});

describe("the systemd service", () => {
  it("is installed as the user's own, serves with nobody signed in, and is uninstalled without a trace", async () => {
    const { sys, ran, linked } = linux();
    expect(installed(sys)).toBeUndefined();
    expect(await install(sys, dir)).toBe(
      `installed: the agent starts with this machine, and runs with nobody signed in (${unitPath(home)}); \`towerline agent status\` says whether it runs`,
    );
    expect(ran).toEqual([
      "systemctl --user show --property=Version",
      `systemctl --user stop ${UNIT}`,
      "systemctl --user daemon-reload",
      "systemctl --user daemon-reload",
      `systemctl --user enable ${UNIT}`,
      `systemctl --user start ${UNIT}`,
      "loginctl show-user 1000 --property=Linger",
      "loginctl enable-linger 1000",
    ]);
    expect(unitPath(home)).toBe(join(home, ".config/systemd/user/towerline-agent.service"));
    const text = readFileSync(unitPath(home), "utf8");
    expect(text).toContain('Environment="TOWERLINE_SYSTEMD=1"\n');
    expect(text).toContain(`Environment="TOWERLINE_HOME=${dir}"\n`);
    expect(text).toContain('Environment="PATH=/opt/node/bin:/usr/bin"\n');
    expect(text).not.toContain("s3cret");
    expect([installed(sys), serves(sys, dir), serves(sys, join(home, "other")), marked(sys)]).toEqual([
      "systemd",
      true,
      false,
      true,
    ]);
    expect(await client().info()).toMatchObject({ service: "systemd", launchd: false });
    expect(await uninstall(sys, dir)).toContain("uninstalled");
    expect(existsSync(unitPath(home))).toBe(false);
    expect(linked()).toBe(false);
    expect(await client().info()).toBeUndefined();
    expect(await uninstall(sys, dir)).toBe("not installed: nothing to do");
  });

  it("is told its folder, whatever variable of the shell it came from: systemd's own environment has none", async () => {
    const { sys } = linux();
    await install({ ...sys, env: { XDG_STATE_HOME: home } }, dir);
    expect(readFileSync(unitPath(home), "utf8")).toContain(`Environment="TOWERLINE_HOME=${dir}"\n`);
  });

  it("says how to keep it running when this user may not linger", async () => {
    const { sys } = linux((c) =>
      c.startsWith("loginctl enable-linger") ? { code: 1, err: "Access denied\n" } : undefined,
    );
    expect(await install(sys, dir)).toContain(
      "the agent runs while you are signed in only: `sudo loginctl enable-linger $USER` keeps it running after (asked without sudo, it was refused: Access denied)",
    );
    expect((await client().info())?.service).toBe("systemd");
    // On already, by an administrator: not asked for.
    const on = linux((c) => (c.startsWith("loginctl show-user") ? { code: 0, out: "Linger=yes\n" } : undefined));
    expect(await install(on.sys, dir)).toContain("runs with nobody signed in");
    expect(on.ran.filter((c) => c.includes("enable-linger"))).toEqual([]);
  });

  it("is refused before anything changes where there is no systemd, or none for this user", async () => {
    const none = linux(() => {
      throw new Error("Executable not found in $PATH: systemctl");
    });
    await expect(install(none.sys, dir)).rejects.toThrow(Unsupported);
    await expect(install(none.sys, dir)).rejects.toThrow(
      "systemd doesn't answer this user here (Executable not found in $PATH: systemctl). Without one, the CLI starts",
    );
    const away = linux(() => ({ code: 1, err: "Failed to connect to bus: No medium found" }));
    await expect(install(away.sys, dir)).rejects.toThrow(
      "(Failed to connect to bus: No medium found): sign in as this user, over ssh for example and not with `su`, or `sudo loginctl enable-linger $USER` and `export XDG_RUNTIME_DIR=/run/user/1000` first",
    );
    expect(existsSync(join(home, ".config"))).toBe(false);
    // Installed while it answered: it can't be taken out now.
    await install(linux().sys, dir);
    await expect(uninstall(away.sys, dir)).rejects.toThrow("first: it is still installed (");
    expect(serves(away.sys, dir)).toBe(true);
  });

  it("leaves nothing behind when systemd won't load it, and puts back the one before", async () => {
    let refusing = true;
    const { sys, linked } = linux((c) =>
      refusing && c.includes(" enable ") ? { code: 1, err: "Failed to enable unit" } : undefined,
    );
    await expect(install(sys, dir, { retryMs: 1 })).rejects.toThrow(
      "systemctl couldn't load it: Failed to enable unit",
    );
    expect(existsSync(unitPath(home))).toBe(false);
    expect(linked()).toBe(false);
    refusing = false;
    await install(sys, dir);
    const before = readFileSync(unitPath(home), "utf8");
    let starts = 0;
    const once: System = {
      ...sys,
      self: ["/elsewhere/towerline"],
      exec: async (command) =>
        command[2] === "start" && ++starts <= 4 ? { code: 1, out: "", err: "Failed to start" } : sys.exec(command),
    };
    await expect(install(once, dir, { retryMs: 1 })).rejects.toThrow(
      "Failed to start; the one installed before is back, and serves",
    );
    expect(readFileSync(unitPath(home), "utf8")).toBe(before);
  });

  it("stays installed, saying so, when systemd won't stop it", async () => {
    const { sys, linked } = linux();
    await install(sys, dir);
    const stuck: System = {
      ...sys,
      exec: async (c) => (c[2] === "stop" ? { code: 1, out: "", err: "Job failed" } : { code: 0, out: "", err: "" }),
    };
    await expect(uninstall(stuck, join(home, "other"))).rejects.toThrow(
      "systemctl couldn't unload it: Job failed; it is still installed",
    );
    expect([installed(sys), linked()]).toEqual(["systemd", true]);
  });

  it("takes over from an agent a run started, once its job ends, and is what a run starts after", async () => {
    const { sys, ran } = linux();
    const own = startAgent({ dir, checkMs: 10 });
    void own.left.then(() => own.stop());
    const job = await holdJob(paths(dir).socket);
    const installing = install(sys, dir);
    await job.end();
    expect(await installing).toContain("installed");
    expect((await client().info())?.service).toBe("systemd");
    await client().request("POST", "/v1/agent/stop", { restart: true });
    await until(async () => (await client().probe()) === "absent");
    ran.length = 0;
    await starter(sys)(dir, [join(home, "missing")]);
    expect(ran).toEqual([`systemctl --user start ${UNIT}`]);
    expect((await client().info())?.service).toBe("systemd");
  });

  it("is said by `agent status`, in words and in JSON, once it is installed", async () => {
    const { sys } = linux();
    const status = async (...args: string[]) => {
      let out = "";
      await cli(["agent", "status", ...args], { out: (t) => (out += t), err: () => {} }, sys);
      return out;
    };
    expect(await status()).not.toContain("systemd");
    await install(sys, dir);
    expect(await status()).toContain("systemd: installed, and serving\n");
    expect(JSON.parse(await status("--json"))).toMatchObject({
      launchd: false,
      service: "systemd",
      agent: { launchd: false, service: "systemd" },
    });
    await uninstall(sys, dir);
    const own = startAgent({ dir });
    agents.add(own);
    writeFileSync(unitPath(home), unit(sys.self, paths(dir).log, { TOWERLINE_SYSTEMD: "1" }));
    expect(await status()).toContain("(`towerline agent restart` hands over to systemd's)\n");
  });

  it("tells its agent which one started it", () => {
    expect([startedBy({ TOWERLINE_SYSTEMD: "1" }), startedBy({ TOWERLINE_LAUNCHD: "1" }), startedBy({})]).toEqual([
      "systemd",
      "launchd",
      undefined,
    ]);
  });
});
