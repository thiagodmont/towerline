import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, startAgent } from "../src/agent.ts";
import { cli } from "../src/cli.ts";
import { AgentClient } from "../src/client.ts";
import { LABEL, LAUNCHD_ENV, plist, plistPath } from "../src/launchd.ts";
import { LAUNCHER } from "../src/launcher.ts";
import { paths } from "../src/paths.ts";
import {
  asksAgain,
  asksAgainText,
  install,
  installed,
  marked,
  serves,
  starter,
  Unsupported,
  uninstall,
} from "../src/service.ts";
import { realSystem, type System } from "../src/system.ts";
import { fakeLaunchd, holdJob } from "./fixtures/launchd.ts";

let home: string;
/** Towerline's folder, not made yet. */
let dir: string;
const folder = () => dir;
let launchds: ReturnType<typeof fakeLaunchd>[] = [];
/** Agents started as a run would, stopped once when they leave, or at the end. */
let others: (() => Promise<void> | undefined)[] = [];

/** An agent started as a run would start it (not launchd's): it stops when it leaves (`Agent.left`). */
function onDemand(): Agent {
  const agent = startAgent({ dir: folder(), checkMs: 10 });
  let stopping: Promise<void> | undefined;
  const stop = () => {
    stopping ??= agent.stop();
    return stopping;
  };
  void agent.left.then(stop);
  others.push(stop);
  return agent;
}
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "tl-home-"));
  dir = join(home, "towerline");
});
afterEach(async () => {
  for (const launchd of launchds) await launchd.stopAll();
  for (const stop of others) await stop();
  launchds = [];
  others = [];
  rmSync(home, { recursive: true, force: true });
});

/** A made-up macOS, with a made-up launchd (`fakeLaunchd`) that answers `bootstrap` to bootstrap. */
function mac(bootstrap = 0, env: Record<string, string> = {}, starts = true) {
  const launchd = fakeLaunchd(folder, { bootstrap, starts });
  launchds.push(launchd);
  const sys: System = {
    ...realSystem(),
    env,
    platform: "darwin",
    home,
    uid: 501,
    self: ["/opt/towerline/bin/towerline"],
    exec: launchd.exec,
    stopped: () => Promise.resolve(),
  };
  return { sys, ran: launchd.ran, launchd };
}

const client = () => new AgentClient(paths(folder()).socket);

describe("the launchd service", () => {
  it("runs `towerline agent`, from the session's start, again only after a crash, logging to the agent's log", () => {
    const text = plist(["/bin/bun", "/a & b/main.ts"], "/d/agent.log");
    expect(text).toContain(`<string>${LABEL}</string>`);
    expect(text).toContain(
      "<string>/bin/bun</string>\n    <string>/a &amp; b/main.ts</string>\n    <string>agent</string>",
    );
    // Else macOS slows down the jobs of watched branches, which are the agent's.
    expect(text).toContain("<key>ProcessType</key>\n  <string>Interactive</string>");
    expect(text).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(text).toContain("<key>SuccessfulExit</key>\n    <false/>");
    expect(text).toContain("<key>ThrottleInterval</key>\n  <integer>1</integer>");
    expect(text).toContain("<key>StandardErrorPath</key>\n  <string>/d/agent.log</string>");
    expect(text).not.toContain("EnvironmentVariables");
    expect(plist(["/t"], "/l", { TOWERLINE_HOME: "/x<y" })).toContain(
      "<key>EnvironmentVariables</key>\n  <dict>\n    <key>TOWERLINE_HOME</key>\n    <string>/x&lt;y</string>",
    );
  });

  it("is installed in the user's LaunchAgents and loaded into their session", async () => {
    const { sys, ran } = mac();
    expect(installed(sys)).toBeUndefined();
    expect(await install(sys, folder())).toContain("installed: the agent starts with your session");
    // launchd opens the agent's log there before starting it.
    expect(statSync(folder()).mode & 0o777).toBe(0o700);
    expect(installed(sys)).toBe("launchd");
    expect(plistPath(home)).toBe(join(home, "Library", "LaunchAgents", "dev.towerline.agent.plist"));
    expect(readFileSync(plistPath(home), "utf8")).toContain("<string>/opt/towerline/bin/towerline</string>");
    expect(readFileSync(plistPath(home), "utf8")).toContain(`<key>${LAUNCHD_ENV}</key>\n    <string>1</string>`);
    expect(ran).toEqual([
      ["launchctl", "bootout", "gui/501/dev.towerline.agent"],
      ["launchctl", "bootstrap", "gui/501", plistPath(home)],
    ]);
    // Checked: launchd's agent serves.
    expect((await client().info())?.launchd).toBe(true);
    expect(serves(sys, folder())).toBe(true);
    expect(serves(sys, join(home, "elsewhere"))).toBe(false);
    expect(marked(sys)).toBe(true);
    // One installed by 0.1.0 doesn't tell its agent it is launchd's.
    writeFileSync(plistPath(home), plist(sys.self, paths(folder()).log));
    expect(marked(sys)).toBe(false);
  });

  it("starts the agent through the launcher in Towerline's folder, which an upgrade leaves as it is", async () => {
    const launcher = join(home, LAUNCHER);
    writeFileSync(launcher, "#!/bin/sh\necho towerline-launcher 1\n", { mode: 0o755 });
    const { sys: bare, launchd } = mac();
    // A program is asked for real; launchctl isn't.
    const exec: System["exec"] = (command) =>
      command[0] === "launchctl" ? launchd.exec(command) : realSystem().exec(command);
    const sys = { ...bare, exec };
    const p = paths(folder());
    // Installed by a towerline without one: macOS asks again at each upgrade, and what to do is said.
    const missing =
      "keep `towerline-launcher`, which comes with it, beside `towerline`, then `towerline agent install`";
    expect(await install(sys, folder())).toContain(missing);
    expect(existsSync(p.launcher)).toBe(false);
    expect(asksAgain(sys, folder())).toBe(true);
    expect(asksAgainText(sys)).toContain(missing);
    // One that can't be put there leaves the service that works as it is.
    const before = readFileSync(plistPath(home), "utf8");
    const pid = (await client().info())?.startedAt;
    mkdirSync(p.launcher, { recursive: true });
    await expect(install(sys, folder())).rejects.toThrow("isn't a file of yours");
    rmSync(p.launcher, { recursive: true });
    expect(readFileSync(plistPath(home), "utf8")).toBe(before);
    expect((await client().info())?.startedAt).toBe(pid as number);
    const upgraded = { ...sys, env: { TOWERLINE_LAUNCHER: launcher } };
    expect(asksAgain(upgraded, folder())).toBe(true);
    let out = "";
    const env = { ...upgraded.env, TOWERLINE_HOME: folder() };
    await cli(["agent", "status"], { out: (t) => (out += t), err: () => {} }, { ...upgraded, env });
    expect(out).toContain(
      "macOS asks again at each upgrade whether it may use a folder such as Documents: `towerline agent install` again",
    );

    expect(await install(upgraded, folder())).not.toContain("macOS asks again");
    expect(readFileSync(plistPath(home), "utf8")).toContain(
      `<array>\n    <string>${p.launcher}</string>\n    <string>/opt/towerline/bin/towerline</string>\n    <string>agent</string>\n  </array>`,
    );
    expect(asksAgain(upgraded, folder())).toBe(false);
    expect(serves(upgraded, folder())).toBe(true);
    // Another folder's service isn't this one's to say.
    expect(asksAgain(upgraded, join(home, "elsewhere"))).toBe(false);
    await uninstall(upgraded, folder());
    expect(existsSync(p.launcher)).toBe(false);
    expect(asksAgain(upgraded, folder())).toBe(false);
  });

  it("carries TOWERLINE_HOME when it was set", async () => {
    dir = join(home, "elsewhere");
    const { sys } = mac(0, { TOWERLINE_HOME: dir });
    await install(sys, dir);
    expect(readFileSync(plistPath(home), "utf8")).toContain(`<string>${dir}</string>`);
  });

  it("tries loading again while launchd is still taking out the old one", async () => {
    const { sys, ran } = mac();
    let refusals = 2;
    const busy: System = {
      ...sys,
      async exec(command) {
        if (command[1] === "bootstrap" && refusals-- > 0) {
          ran.push([...command]);
          return { code: 5, out: "", err: "Bootstrap failed: 5" };
        }
        return sys.exec(command);
      },
    };
    expect(await install(busy, folder(), { retryMs: 1 })).toContain("installed");
    expect(ran.filter((c) => c[1] === "bootstrap")).toHaveLength(3);
  });

  it("says why launchctl refused it, and leaves nothing behind", async () => {
    const { sys, ran } = mac(5);
    await expect(install(sys, folder(), { retryMs: 1 })).rejects.toThrow(
      "launchctl couldn't load it: Bootstrap failed: 5",
    );
    expect(ran.filter((c) => c[1] === "bootstrap")).toHaveLength(4);
    expect(existsSync(plistPath(home))).toBe(false);
    const silent: System = { ...sys, exec: async () => ({ code: 9, out: "", err: "" }) };
    await expect(install(silent, folder(), { retryMs: 1 })).rejects.toThrow("launchctl couldn't load it: exit code 9");
  });

  it("is uninstalled: unloaded and removed, or nothing to do", async () => {
    const { sys, ran } = mac();
    expect(await uninstall(sys, folder())).toBe("not installed: nothing to do");
    await install(sys, folder());
    ran.length = 0;
    // Its agent leaves first, once its job ends: bootout finds it gone (not loaded), and print finds nothing.
    const job = await holdJob(paths(folder()).socket);
    const uninstalling = uninstall(sys, folder());
    await Bun.sleep(30);
    // Meanwhile a run starts an agent of its own, not the service's, which the bootout would stop.
    expect(serves(sys, folder())).toBe(false);
    await job.end();
    expect(await uninstalling).toContain("uninstalled");
    expect(await client().info()).toBeUndefined();
    expect(ran).toEqual([
      ["launchctl", "bootout", "gui/501/dev.towerline.agent"],
      ["launchctl", "print", "gui/501/dev.towerline.agent"],
    ]);
    expect(existsSync(plistPath(home))).toBe(false);
  });

  it("stays installed, saying so, when launchd won't unload it", async () => {
    const { sys } = mac();
    await install(sys, folder());
    const stuck: System = {
      ...sys,
      exec: async (command) =>
        command[1] === "bootout" ? { code: 5, out: "", err: "Boot-out failed: 5" } : { code: 0, out: "", err: "" },
    };
    await expect(uninstall(stuck, join(home, "other"))).rejects.toThrow(
      "launchctl couldn't unload it: Boot-out failed: 5; it is still installed",
    );
    expect(existsSync(plistPath(home))).toBe(true);
  });

  it("puts back the service installed before when the new one won't load", async () => {
    const { sys } = mac();
    await install(sys, folder());
    const before = readFileSync(plistPath(home), "utf8");
    let bootstraps = 0;
    const refusing: System = {
      ...sys,
      self: ["/elsewhere/towerline"],
      async exec(command) {
        // The new one is refused four times; the one put back loads.
        if (command[1] === "bootstrap" && ++bootstraps <= 4) return { code: 5, out: "", err: "Bootstrap failed: 5" };
        return sys.exec(command);
      },
    };
    await expect(install(refusing, folder(), { retryMs: 1 })).rejects.toThrow(
      "Bootstrap failed: 5; the one installed before is back, and serves",
    );
    expect(readFileSync(plistPath(home), "utf8")).toBe(before);
    expect((await client().info())?.launchd).toBe(true);
    const never: System = { ...refusing, exec: async () => ({ code: 5, out: "", err: "no" }) };
    await expect(install(never, folder(), { retryMs: 1 })).rejects.toThrow("no; nor the one installed before: no");
  });

  it("refuses a folder whose agent couldn't serve, before touching what is installed", async () => {
    const { sys, ran } = mac();
    await expect(install(sys, join(home, "x".repeat(120)))).rejects.toThrow("past the 103 a socket allows");
    expect(ran).toEqual([]);
    expect(existsSync(plistPath(home))).toBe(false);
  });

  it("refuses a folder others can write to, where launchd would open the log", async () => {
    const { sys, ran } = mac();
    mkdirSync(folder(), { mode: 0o700 });
    chmodSync(folder(), 0o777);
    await expect(install(sys, folder())).rejects.toThrow("can be written by other users");
    expect(ran).toEqual([]);
  });

  it("refuses a configuration the agent would refuse, before touching what is installed", async () => {
    const { sys, ran } = mac();
    mkdirSync(folder(), { mode: 0o700 });
    writeFileSync(join(folder(), "config.json"), '{"slot": 2}');
    await expect(install(sys, folder())).rejects.toThrow("has a setting Towerline doesn't know: `slot`");
    expect(ran).toEqual([]);
    expect(existsSync(plistPath(home))).toBe(false);
  });

  it("waits for the agent serving to hand over once its jobs end, so none is lost", async () => {
    const { sys } = mac();
    onDemand();
    const job = await holdJob(paths(folder()).socket);
    const said: string[] = [];
    const installing = install(sys, folder(), { say: (t) => said.push(t) });
    for (let i = 0; i < 200 && said.length === 0; i++) await Bun.sleep(5);
    expect(said).toEqual(["waiting for the agent's 1 running job to end; new runs wait too"]);
    // Meanwhile it takes no new job: a run tries again, with the next agent.
    const res = await client().request("POST", "/v1/jobs", { project: "p", name: "n", command: ["x"] });
    expect(res.status).toBe(503);
    expect(((await (await job.end()).json()) as { job: { state: string } }).job.state).toBe("passed");
    expect(await installing).toContain("installed");
    expect((await client().info())?.launchd).toBe(true);
  });

  it("takes over from an agent a run started while the service was loading", async () => {
    const { sys, launchd } = mac();
    const racing: System = {
      ...sys,
      async exec(command) {
        // A run starts its agent first: launchd's finds the folder held, and leaves.
        if (command[1] === "bootstrap") {
          onDemand();
        }
        return launchd.exec(command);
      },
    };
    expect(await install(racing, folder())).toContain("installed: the agent starts with your session");
    expect((await client().info())?.launchd).toBe(true);
    expect(launchd.ran.map((c) => c[1])).toContain("kickstart");
  });

  it("isn't installed when another user's program holds its agent's socket, whose word is worth nothing", async () => {
    const { sys, launchd } = mac();
    const getuid = process.getuid as () => number;
    const taken: System = {
      ...sys,
      async exec(command) {
        const out = await launchd.exec(command);
        // The socket is there, and this user is another than the one it belongs to.
        if (command[1] === "bootstrap") {
          for (let i = 0; i < 200 && !existsSync(paths(folder()).socket); i++) await Bun.sleep(5);
          process.getuid = () => 4242;
        }
        return out;
      },
    };
    try {
      await expect(install(taken, folder())).rejects.toThrow("couldn't check its agent: ");
    } finally {
      process.getuid = getuid;
    }
    expect(existsSync(plistPath(home))).toBe(false);
  });

  it("says when that agent still has jobs: launchd's serves once they end", async () => {
    const { sys, launchd } = mac();
    let job: Awaited<ReturnType<typeof holdJob>> | undefined;
    const racing: System = {
      ...sys,
      async exec(command) {
        if (command[1] === "bootstrap") {
          onDemand();
          job = await holdJob(paths(folder()).socket);
        }
        return launchd.exec(command);
      },
    };
    // Waited out (the run's agent keeps its job): long enough for that agent to answer on a slow machine (CI's).
    expect(await install(racing, folder(), { waitMs: 1500 })).toContain(
      "launchd's agent serves once the jobs of the one serving now (started by a run) end",
    );
    await job?.end();
  }, 15_000);

  it("takes the service out again when its agent never answers, or puts back the one before", async () => {
    const { sys } = mac(0, {}, false);
    await expect(install(sys, folder(), { waitMs: 50 })).rejects.toThrow(
      `launchd loaded it, but its agent didn't answer within 0.05 s: see \`${paths(folder()).log}\``,
    );
    expect(existsSync(plistPath(home))).toBe(false);
    // One installed before for this folder, whose agent doesn't answer either once put back.
    const before = plist(sys.self, paths(folder()).log, { [LAUNCHD_ENV]: "1" });
    writeFileSync(plistPath(home), before);
    await expect(install(sys, folder(), { waitMs: 50 })).rejects.toThrow(
      "nor the one installed before: launchd loaded it, but its agent didn't answer within 0.05 s",
    );
    expect(readFileSync(plistPath(home), "utf8")).toBe(before);
    // One installed before for another folder: back, and that's all this can tell.
    writeFileSync(plistPath(home), "before");
    await expect(install(sys, folder(), { waitMs: 50 })).rejects.toThrow(
      "the one installed before is back (for another folder)",
    );
    expect(readFileSync(plistPath(home), "utf8")).toBe("before");
  });

  it("puts back a service installed by 0.1.0, whose agent can't say it is launchd's, and checks it serves", async () => {
    const { sys, launchd } = mac();
    mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
    const before = plist(sys.self, paths(folder()).log);
    writeFileSync(plistPath(home), before);
    let bootstraps = 0;
    const refusing: System = {
      ...sys,
      async exec(command) {
        // The new one loads, but its agent never comes; the one put back loads, and its agent (0.1.0's) answers.
        if (command[1] === "bootstrap" && ++bootstraps === 1) return { code: 0, out: "", err: "" };
        if (command[1] === "kickstart" && bootstraps === 1) return new Promise(() => {});
        if (command[1] === "bootstrap") {
          // 0.1.0's agent: it says neither `launchd` nor `leaving`.
          const old = Bun.serve({
            unix: paths(folder()).socket,
            fetch: () =>
              Response.json({ api: 1, version: "0.1.0", pid: 1, startedAt: 0, slots: 1, running: 0, queued: 0 }),
          });
          others.push(async () => void (await old.stop(true)));
          return { code: 0, out: "", err: "" };
        }
        return launchd.exec(command);
      },
    };
    await expect(install(refusing, folder(), { waitMs: 100 })).rejects.toThrow(
      /^launchd loaded it, but its agent didn't answer within 0\.1 s: .*; the one installed before is back, and serves$/,
    );
    expect(readFileSync(plistPath(home), "utf8")).toBe(before);
  });

  it("says when the service put back serves only once the jobs of an agent a run started end", async () => {
    const { sys, launchd } = mac();
    mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
    const before = plist(sys.self, paths(folder()).log, { [LAUNCHD_ENV]: "1" });
    writeFileSync(plistPath(home), before);
    let bootstraps = 0;
    let job: Awaited<ReturnType<typeof holdJob>> | undefined;
    const refusing: System = {
      ...sys,
      async exec(command) {
        // The new one loads, but its agent never comes. As the one before is put back, a run starts an agent, and
        // its job runs still when the check gives up.
        if (command[1] === "bootstrap" && ++bootstraps === 1) return { code: 0, out: "", err: "" };
        if (command[1] === "kickstart" && bootstraps === 1) return new Promise(() => {});
        if (command[1] === "bootstrap") {
          onDemand();
          job = await holdJob(paths(folder()).socket);
        }
        return launchd.exec(command);
      },
    };
    await expect(install(refusing, folder(), { waitMs: 150 })).rejects.toThrow(
      "the one installed before is back, and serves once the jobs of the agent serving now (started by a run) end",
    );
    expect(readFileSync(plistPath(home), "utf8")).toBe(before);
    await job?.end();
  });

  it("leaves an agent from before 0.2.0 alone while it has jobs; stops it when it has none", async () => {
    const { sys, ran } = mac();
    mkdirSync(folder(), { recursive: true, mode: 0o700 });
    const sleeper = Bun.spawn(["sleep", "30"]);
    let jobs = 1;
    const old = Bun.serve({
      unix: paths(folder()).socket,
      fetch: (req) =>
        new URL(req.url).pathname === "/v1/agent" && sleeper.exitCode === null && sleeper.signalCode === null
          ? Response.json({
              api: 1,
              version: "0.1.0",
              pid: sleeper.pid,
              startedAt: 1,
              slots: 1,
              running: jobs,
              queued: 0,
            })
          : new Response("{}", { status: 404 }),
    });
    try {
      await expect(install(sys, folder())).rejects.toThrow(
        `the agent (Towerline 0.1.0, pid ${sleeper.pid}) is from before 0.2.0, which can't be asked to wait for its jobs, and has 1 running job`,
      );
      expect(ran).toEqual([]);
      expect(existsSync(plistPath(home))).toBe(false);
      // Installed before: its file is put back as it was.
      mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
      writeFileSync(plistPath(home), "before");
      await expect(install(sys, folder())).rejects.toThrow("is from before 0.2.0");
      expect(readFileSync(plistPath(home), "utf8")).toBe("before");
      rmSync(plistPath(home));
      jobs = 0;
      const installing = install(sys, folder());
      await sleeper.exited;
      // It was stopped (SIGTERM); its socket goes with it.
      old.stop(true);
      expect(await installing).toContain("installed");
    } finally {
      old.stop(true);
      sleeper.kill();
    }
  });

  it("starts the agent through launchd when its service serves the folder, else here", async () => {
    const { sys, ran } = mac();
    const spawned: string[] = [];
    const start = starter(sys);
    // Not installed: started here (a program that isn't there says so).
    await expect(start(folder(), [join(home, "missing")])).rejects.toThrow("couldn't start the agent");
    await install(sys, folder());
    await client().request("POST", "/v1/agent/stop", { restart: true });
    for (let i = 0; i < 200 && (await client().info()) !== undefined; i++) await Bun.sleep(5);
    ran.length = 0;
    await start(folder(), [join(home, "missing")]);
    expect(ran).toEqual([["launchctl", "kickstart", "gui/501/dev.towerline.agent"]]);
    expect((await client().info())?.launchd).toBe(true);
    // launchd says it started it, but its agent doesn't answer: started here.
    const { sys: silent } = mac(0, {}, false);
    await client().request("POST", "/v1/agent/stop");
    for (let i = 0; i < 200 && (await client().info()) !== undefined; i++) await Bun.sleep(5);
    await expect(starter(silent, 50)(folder(), [join(home, "missing")])).rejects.toThrow("couldn't start the agent");
    // launchd holds it back past the time given: started here.
    const slow = starter({ ...sys, exec: () => new Promise(() => {}) }, 20);
    await expect(slow(folder(), [join(home, "missing")])).rejects.toThrow("couldn't start the agent");
    // launchd refuses: started here.
    const refusing = starter({ ...sys, exec: async () => ({ code: 113, out: "", err: "no such service" }) });
    await expect(refusing(folder(), [join(home, "missing")])).rejects.toThrow("couldn't start the agent");
    expect(spawned).toEqual([]);
  });

  it("keeps the PATH of the shell it is installed from, its whole folders once, and no other variable", async () => {
    const { sys } = mac(0, { PATH: "/a b/bin:node_modules/.bin:/usr/bin:/a b/bin:", CI_BOAT_KEY: "k3y" });
    await install(sys, folder());
    const text = readFileSync(plistPath(home), "utf8");
    expect(text).toContain("<key>PATH</key>\n    <string>/a b/bin:/usr/bin</string>");
    expect(text).not.toContain("k3y");
  });

  it("is none on a system whose services Towerline doesn't know", async () => {
    const { sys } = mac();
    const other = { ...sys, platform: "freebsd" };
    await expect(install(other, folder())).rejects.toThrow(Unsupported);
    await expect(install(other, folder())).rejects.toThrow("there is none Towerline knows on freebsd");
    expect(await uninstall(other, folder())).toBe("not installed: nothing to do");
    expect(installed(other)).toBeUndefined();
    expect(serves(other, folder())).toBe(false);
  });
});
