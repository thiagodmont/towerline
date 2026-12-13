import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, startAgent } from "../src/agent.ts";
import { cli, EXIT } from "../src/cli.ts";
import { AgentClient } from "../src/client.ts";
import { paths } from "../src/paths.ts";
import { Store } from "../src/store.ts";
import { realSystem, type System } from "../src/system.ts";
import { VERSION } from "../src/version.ts";

async function call(...args: string[]) {
  let out = "";
  let err = "";
  const code = await cli(args, { out: (t) => (out += t), err: (t) => (err += t) });
  return { code, out, err };
}

describe("the command line", () => {
  it("shows its help with no command, --help, -h or help", async () => {
    for (const args of [[], ["--help"], ["-h"], ["help"]]) {
      const { code, out, err } = await call(...args);
      expect(code).toBe(EXIT.ok);
      expect(out).toContain("Usage:");
      expect(err).toBe("");
    }
  });

  it("says its version, from package.json", async () => {
    const { code, out } = await call("--version");
    expect(code).toBe(EXIT.ok);
    expect(out).toBe(`${VERSION}\n`);
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("says a planned command isn't built yet, on stderr", async () => {
    const { code, out, err } = await call("ls");
    expect(code).toBe(EXIT.error);
    expect(out).toBe("");
    expect(err).toContain("isn't built yet");
  });

  it("refuses an unknown command as a usage mistake", async () => {
    const { code, err } = await call("launch");
    expect(code).toBe(EXIT.usage);
    expect(err).toContain("unknown command `launch`");
  });
});

describe("the program", () => {
  it("runs as a process and exits with the command's code", async () => {
    const proc = Bun.spawn([process.execPath, `${import.meta.dir}/../src/main.ts`, "--version"], { stdout: "pipe" });
    expect(await proc.exited).toBe(0);
    expect(await new Response(proc.stdout).text()).toBe(`${VERSION}\n`);
  });
});

describe("towerline agent", () => {
  let dir: string;
  let home: string;
  let running: Agent | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tl-"));
    home = mkdtempSync(join(tmpdir(), "tl-home-"));
  });
  afterEach(async () => {
    await running?.stop();
    running = undefined;
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  /** A made-up machine on Towerline's folder `dir`, which is asked to stop when `stop` is called. */
  function machine(platform = "darwin") {
    let stop = () => {};
    const stopped = new Promise<void>((resolve) => {
      stop = resolve;
    });
    const ran: string[][] = [];
    const sys: System = {
      ...realSystem(),
      env: { TOWERLINE_HOME: dir },
      platform,
      home,
      uid: 501,
      self: ["/opt/towerline"],
      async exec(command) {
        ran.push([...command]);
        return { code: 0, out: "", err: "" };
      },
      stopped: () => stopped,
    };
    return { sys, stop, ran };
  }

  async function agentCall(sys: System, ...args: string[]) {
    let out = "";
    let err = "";
    const code = await cli(["agent", ...args], { out: (t) => (out += t), err: (t) => (err += t) }, sys);
    return { code, out, err };
  }

  it("serves the queue until it's asked to stop", async () => {
    const { sys, stop } = machine();
    const serving = agentCall(sys);
    const client = new AgentClient(paths(dir).socket);
    for (let i = 0; i < 200 && (await client.info()) === undefined; i++) await Bun.sleep(5);
    expect((await client.info())?.pid).toBe(process.pid);
    stop();
    const { code, err } = await serving;
    expect(code).toBe(EXIT.ok);
    expect(err).toContain(`serving ${paths(dir).socket}`);
    expect(err).toContain("stopped");
    expect(await client.info()).toBeUndefined();
  });

  it("says which jobs it ended from before it started", async () => {
    const store = new Store(paths(dir).state);
    const job = store.add({ project: "p", name: "n", command: ["true"], weight: 1, targets: ["local"] });
    store.start(job.id, "local");
    store.close();
    const { sys, stop } = machine();
    stop();
    const { err } = await agentCall(sys);
    expect(err).toContain(`ended the jobs left from before it started: ${job.id} lost`);
  });

  it("leaves, without failing, when an agent already serves the folder", async () => {
    running = startAgent({ dir });
    const { code, err } = await agentCall(machine().sys);
    expect(code).toBe(EXIT.ok);
    expect(err).toContain(`already running (pid ${process.pid}), on ${dir}`);
  });

  it("says why it can't serve a folder", async () => {
    const { sys } = machine();
    const { code, err } = await agentCall({ ...sys, env: { TOWERLINE_HOME: join(dir, "x".repeat(120)) } });
    expect(code).toBe(EXIT.error);
    expect(err).toContain("past the 103 a socket allows");
  });

  it("says whether it runs, in words or JSON, with exit code 1 when it doesn't", async () => {
    const { sys } = machine();
    let res = await agentCall(sys, "status");
    expect(res.code).toBe(EXIT.error);
    expect(res.out).toBe(`not running (${paths(dir).socket})\nlaunchd: not installed (\`towerline agent install\`)\n`);
    res = await agentCall(sys, "status", "--json");
    expect(JSON.parse(res.out)).toEqual({ running: false, socket: paths(dir).socket, launchd: false, agent: null });
    running = startAgent({ dir, slots: 2 });
    res = await agentCall({ ...sys, platform: "linux" }, "status");
    expect(res.code).toBe(EXIT.ok);
    expect(res.out).toContain(
      `running: pid ${process.pid}, Towerline ${VERSION} (API v1), 0 running, 0 waiting, 2 slots`,
    );
    expect(res.out).toContain("slots: given when the agent started\n");
    expect(res.out).not.toContain("launchd");
    res = await agentCall(sys, "status", "--json");
    expect(JSON.parse(res.out)).toMatchObject({
      running: true,
      launchd: false,
      agent: { pid: process.pid, api: 1, slots: 2, running: 0, queued: 0 },
    });
    await running.stop();
    running = startAgent({ dir });
    expect((await agentCall(sys, "status")).out).toContain(", 1 slot\n");
    await running.stop();
    running = startAgent({ dir: dir });
    // Started with no option: the slots come from the folder's config, here none.
    expect((await agentCall(sys, "status")).out).toContain(
      `slots: the default (set "slots" in ${paths(dir).config}, then restart the agent)\n`,
    );
    await running.stop();
    writeFileSync(paths(dir).config, '{"slots": 2}');
    running = startAgent({ dir });
    expect((await agentCall(sys, "status")).out).toContain(
      `slots: from ${paths(dir).config} (read when the agent started)\n`,
    );
    await running.stop();
    running = undefined;
    // An agent from before config.json, which doesn't say where its slots came from.
    const old = Bun.serve({
      unix: paths(dir).socket,
      fetch: () => Response.json({ api: 1, version: "0.0.0", pid: 1, startedAt: 0, slots: 1, running: 0, queued: 0 }),
    });
    try {
      expect((await agentCall(sys, "status")).out).toContain(
        "slots: not said by this agent (it is from before config.json: restart it)\n",
      );
    } finally {
      old.stop(true);
    }
  });

  it("installs and uninstalls the launchd service", async () => {
    const { sys, ran } = machine();
    expect((await agentCall(sys, "install")).out).toContain("installed: the agent starts with your session");
    expect((await agentCall(sys, "status")).out).toContain("launchd: installed\n");
    expect((await agentCall(sys, "uninstall")).out).toContain("uninstalled");
    expect(ran.map((c) => c[1])).toEqual(["bootout", "bootstrap", "bootout"]);
  });

  it("refuses to install a launchd service off macOS", async () => {
    const { code, err } = await agentCall(machine("linux").sys, "install");
    expect(code).toBe(EXIT.error);
    expect(err).toContain("which is macOS's");
  });

  it("refuses an unknown command or option", async () => {
    const { sys } = machine();
    expect(await agentCall(sys, "restart")).toMatchObject({
      code: EXIT.usage,
      err: expect.stringContaining("unknown command `restart`"),
    });
    expect(await agentCall(sys, "install", "--json")).toMatchObject({
      code: EXIT.usage,
      err: expect.stringContaining("unknown option `--json`"),
    });
    expect(await agentCall(sys, "status", "--all")).toMatchObject({ code: EXIT.usage });
  });
});
