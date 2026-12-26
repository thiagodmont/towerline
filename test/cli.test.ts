import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, startAgent } from "../src/agent.ts";
import { cli, EXIT } from "../src/cli.ts";
import { AgentClient } from "../src/client.ts";
import { plist, plistPath } from "../src/launchd.ts";
import { paths } from "../src/paths.ts";
import { Store } from "../src/store.ts";
import { realSystem, type System } from "../src/system.ts";
import { VERSION } from "../src/version.ts";
import { fakeLaunchd, holdJob } from "./fixtures/launchd.ts";
import { until } from "./until.ts";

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
  let launchd: ReturnType<typeof fakeLaunchd>;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tl-"));
    home = mkdtempSync(join(tmpdir(), "tl-home-"));
    launchd = fakeLaunchd(() => dir);
  });
  afterEach(async () => {
    await running?.stop();
    running = undefined;
    await launchd.stopAll();
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  /** A made-up machine on Towerline's folder `dir`, which is asked to stop when `stop` is called. */
  function machine(platform = "darwin") {
    let stop = () => {};
    const stopped = new Promise<void>((resolve) => {
      stop = resolve;
    });
    const sys: System = {
      ...realSystem(),
      env: { TOWERLINE_HOME: dir, TOWERLINE_TARGETS: "" },
      platform,
      home,
      uid: 501,
      self: ["/opt/towerline"],
      exec: launchd.exec,
      stopped: () => stopped,
      // The agent runs in the tests' own process here, which stays where it is.
      enter: () => {},
    };
    return { sys, stop, ran: launchd.ran };
  }

  /**
   * `towerline agent …`, as it runs: `said` waits for a message of it, and `ended` is how it went. `said` gives up in
   * the end, and throws nothing: the test ends the job it holds all the same, and its check of the messages fails.
   */
  function agentCalling(sys: System, ...args: string[]) {
    let out = "";
    let err = "";
    const ended = cli(["agent", ...args], { out: (t) => (out += t), err: (t) => (err += t) }, sys).then((code) => ({
      code,
      out,
      err,
    }));
    const said = async (text: string) => {
      await until(() => err.includes(text)).catch(() => {});
    };
    return { ended, said };
  }

  function agentCall(sys: System, ...args: string[]) {
    return agentCalling(sys, ...args).ended;
  }

  it("serves the queue until it's asked to stop", async () => {
    const { sys, stop } = machine();
    const serving = agentCall(sys);
    const client = new AgentClient(paths(dir).socket);
    await until(async () => (await client.info()) !== undefined);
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
    const { code, err } = await agentCall({
      ...sys,
      env: { TOWERLINE_HOME: join(dir, "x".repeat(120)), TOWERLINE_TARGETS: "" },
    });
    expect(code).toBe(EXIT.error);
    expect(err).toContain("past the 103 a socket allows");
  });

  it("says whether it runs, in words or JSON, with exit code 1 when it doesn't", async () => {
    const { sys } = machine();
    let res = await agentCall(sys, "status");
    expect(res.code).toBe(EXIT.error);
    expect(res.out).toBe(`not running (${paths(dir).socket})\nlaunchd: not installed (\`towerline agent install\`)\n`);
    res = await agentCall(sys, "status", "--json");
    const none = { running: false, socket: paths(dir).socket, launchd: false, service: null, agent: null };
    expect(JSON.parse(res.out)).toEqual({ ...none, present: false });
    // One that is there and doesn't answer isn't "not running".
    const mute = Bun.serve({ unix: paths(dir).socket, fetch: () => new Promise<Response>(() => {}) });
    try {
      writeFileSync(paths(dir).pid, `${process.pid}\n`);
      const [words, json, restart] = await Promise.all([
        agentCall(sys, "status"),
        agentCall(sys, "status", "--json"),
        agentCall(sys, "restart"),
      ]);
      expect(words.code).toBe(EXIT.error);
      expect(words.out).toStartWith(`the agent (pid ${process.pid}) is there but doesn't answer (`);
      expect(json.code).toBe(EXIT.error);
      expect(JSON.parse(json.out)).toEqual({ ...none, present: true });
      expect(restart.code).toBe(EXIT.error);
      expect(restart.err).toContain(`the agent (pid ${process.pid}) is there but doesn't answer: try again`);
    } finally {
      mute.stop(true);
      rmSync(paths(dir).socket, { force: true });
    }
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
      "slots: the default (`towerline config set slots 2` changes it)\n",
    );
    await running.stop();
    writeFileSync(paths(dir).config, '{"slots": 2}');
    running = startAgent({ dir });
    expect((await agentCall(sys, "status")).out).toContain(`slots: from ${paths(dir).config}\n`);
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
    const { out } = await agentCall({ ...sys, env: { ...sys.env, PATH: "/nowhere" } }, "status");
    // Without the launcher, which this one came without.
    expect(out).toMatch(/^launchd: installed, and serving; macOS asks again at each upgrade .*, to be asked once$/m);
    // Whether a job can have a container here, or why not: nothing is asked of an engine that isn't there.
    expect(out).toMatch(/^containers: (Docker isn't|Apple's `container` isn't|a Mac runs containers with) /m);
    expect((await agentCall(sys, "uninstall")).out).toContain("uninstalled");
    // Its agent left first, as asked: bootout found nothing loaded, and print said so.
    expect(ran.map((c) => c[1])).toEqual(["bootout", "bootstrap", "bootout", "print"]);
  });

  it("leaves when asked: exit code 75 to be started again (launchd does), else 0", async () => {
    const { sys } = machine();
    const client = new AgentClient(paths(dir).socket);
    const wait = async () => {
      await until(async () => (await client.info()) !== undefined);
    };
    let serving = agentCall(sys);
    await wait();
    await client.request("POST", "/v1/agent/stop", { restart: true });
    expect(await serving).toMatchObject({ code: EXIT.restart, err: expect.stringContaining("to be started again") });
    serving = agentCall(sys);
    await wait();
    await client.request("POST", "/v1/agent/stop");
    expect(await serving).toMatchObject({ code: EXIT.ok, err: expect.stringContaining("stopped, as asked") });
  });

  it("restarts the agent once its jobs end, through launchd when it serves", async () => {
    const { sys } = machine();
    // None runs: one is started.
    let res = await agentCall(
      { ...sys, self: [process.execPath, join(import.meta.dir, "..", "src", "main.ts")] },
      "restart",
    );
    expect(res).toMatchObject({ code: EXIT.ok, out: expect.stringMatching(/^started: pid \d+, Towerline /) });
    const client = new AgentClient(paths(dir).socket);
    const first = await client.info();
    if (first !== undefined) process.kill(first.pid, "SIGTERM");
    await until(async () => (await client.probe()) === "absent");
    // launchd's, with a job: it waits for it, then launchd starts the next.
    await agentCall(sys, "install");
    const job = await holdJob(paths(dir).socket);
    const restarting = agentCall(sys, "restart");
    await until(async () => (await client.info())?.leaving);
    expect((await agentCall(sys, "status")).out).toContain(
      "leaving: stops once its 1 running job end (it takes no new one: new runs wait for the next agent)",
    );
    await job.end();
    res = await restarting;
    expect(res.err).toContain("waiting for the agent's 1 running job to end; new runs wait too");
    expect(res.out).toMatch(/^restarted: pid \d+, Towerline /);
    expect((await client.info())?.launchd).toBe(true);
  });

  it("says when the agent is leaving, or is another version than this one", async () => {
    const { sys } = machine();
    let said = { version: VERSION, leaving: null as unknown, launchd: false as boolean | undefined };
    const fake = Bun.serve({
      unix: paths(dir).socket,
      fetch: () =>
        Response.json({ api: 1, pid: 7, startedAt: 0, slots: 1, running: 1, queued: 2, slotsFrom: "default", ...said }),
    });
    const status = async () => (await agentCall(sys, "status")).out;
    try {
      expect(await status()).not.toContain("leaving");
      said = { ...said, leaving: { why: "upgrade", version: "9.9.9" } };
      expect(await status()).toContain(
        "leaving: restarts as Towerline 9.9.9 once nothing runs or waits (it takes jobs meanwhile)\n",
      );
      said = { ...said, leaving: { why: "asked" } };
      expect(await status()).toContain("leaving: stops once its 1 running and 2 waiting jobs end");
      said = { ...said, leaving: null, version: "0.0.1" };
      expect(await status()).toContain(
        `this is Towerline ${VERSION}, the agent 0.0.1: \`towerline agent restart\` starts this one\n`,
      );
      said = { version: "0.0.1", leaving: undefined, launchd: undefined };
      expect(await status()).toContain("the agent 0.0.1, which doesn't restart on its own");
    } finally {
      fake.stop(true);
    }
  });

  it("says which repositories' jobs a target takes none of, beside that it is ready for the others", async () => {
    const { sys } = machine();
    const again = Date.now() - 1;
    const refusal = { why: "payments have failed", again };
    const github = (full: object[]) => [{ name: "github", room: 20, full }];
    let targets: object[] = [];
    const fake = Bun.serve({
      unix: paths(dir).socket,
      fetch: () =>
        Response.json({ api: 1, version: VERSION, pid: 7, startedAt: 0, slots: 1, running: 0, queued: 0, targets }),
    });
    const now = (of: string) => `takes no job${of} now: payments have failed; asked again now`;
    try {
      targets = github([
        { ...refusal, repo: "acme/web" },
        { ...refusal, repo: "acme/api" },
      ]);
      expect((await agentCall(sys, "status")).out).toContain(
        `target github: ready, at most 20 at a time; ${now(" of acme/web")}; ${now(" of acme/api")}\n`,
      );
      targets = github([refusal]);
      expect((await agentCall(sys, "status")).out).toContain(`target github: ${now("")}, at most 20 at a time\n`);
    } finally {
      fake.stop(true);
    }
  });

  it("says how much disk the checkouts of background jobs take, once there are some", async () => {
    const { sys } = machine();
    running = startAgent({ dir });
    expect((await agentCall(sys, "status")).out).not.toContain("checkouts:");
    const { checkouts } = paths(dir);
    mkdirSync(join(checkouts, "web-0123456789", "1"), { recursive: true });
    expect((await agentCall(sys, "status")).out).toContain(`checkouts: 1 for background jobs (${checkouts})\n`);
    await running.stop();
    running = startAgent({ dir });
    const client = new AgentClient(paths(dir).socket);
    await until(async () => (await client.info())?.checkouts?.bytes !== undefined);
    expect((await agentCall(sys, "status")).out).toContain(`checkouts: 1 for background jobs, 0.0 GB (${checkouts})\n`);
    expect(JSON.parse((await agentCall(sys, "status", "--json")).out).agent.checkouts.count).toBe(1);
  });

  it("says whether launchd's agent is the one serving", async () => {
    const { sys } = machine();
    await agentCall(sys, "install");
    const client = new AgentClient(paths(dir).socket);
    await client.request("POST", "/v1/agent/stop");
    await until(async () => (await client.probe()) === "absent");
    running = startAgent({ dir });
    // Started by the launcher, as one installed by a towerline that has it is.
    const program = [paths(dir).launcher, ...sys.self];
    writeFileSync(plistPath(home), plist(program, paths(dir).log, { TOWERLINE_LAUNCHD: "1" }));
    const byRun =
      "launchd: installed, but the agent serving was started by a run (`towerline agent restart` hands over to launchd's)";
    expect((await agentCall(sys, "status")).out).toContain(`${byRun}\n`);
    // Installed before the service asked for a normal speed: only installing again updates it. Which agent serves is
    // still said.
    const now = plist(program, paths(dir).log, { TOWERLINE_LAUNCHD: "1" });
    const update =
      "; an older Towerline installed it, and macOS slows down the jobs it starts: `towerline agent install` again, to update it\n";
    writeFileSync(plistPath(home), now.replace("  <key>ProcessType</key>\n  <string>Interactive</string>\n", ""));
    expect((await agentCall(sys, "status")).out).toContain(`${byRun}${update}`);
    await running.stop();
    running = undefined;
    expect((await agentCall(sys, "status")).out).toContain(`launchd: installed${update}`);
    writeFileSync(plistPath(home), now);
    expect((await agentCall(sys, "status")).out).toContain("launchd: installed\n");
    // Installed for another folder.
    writeFileSync(plistPath(home), plist(sys.self, join(home, "elsewhere", "agent.log"), { TOWERLINE_LAUNCHD: "1" }));
    expect((await agentCall(sys, "status")).out).toContain(
      "launchd: installed for another Towerline folder, not this one (`towerline agent install` here)\n",
    );
    // Installed by 0.1.0: its agent can't say it is launchd's, and only installing again updates it.
    writeFileSync(plistPath(home), plist(sys.self, paths(dir).log));
    expect((await agentCall(sys, "status")).out).toContain(
      "launchd: installed by Towerline 0.1.0: `towerline agent install` again, to update it\n",
    );
  });

  it("says what install and uninstall wait for: the agent's jobs, before it hands over", async () => {
    const { sys } = machine();
    const ondemand = startAgent({ dir, checkMs: 5 });
    void ondemand.left.then(() => ondemand.stop());
    const waiting = "towerline agent: waiting for the agent's 1 running job to end";
    let job = await holdJob(paths(dir).socket);
    const installing = agentCalling(sys, "install");
    await installing.said(waiting);
    await job.end();
    expect((await installing.ended).err).toContain(waiting);
    job = await holdJob(paths(dir).socket);
    const uninstalling = agentCalling(sys, "uninstall");
    await uninstalling.said(waiting);
    await job.end();
    const res = await uninstalling.ended;
    expect(res.err).toContain(waiting);
    expect(res.out).toContain("uninstalled");
  });

  it("refuses to install a service where there is no manager of them it knows", async () => {
    const { code, err } = await agentCall(machine("freebsd").sys, "install");
    expect(code).toBe(EXIT.error);
    expect(err).toContain("there is none Towerline knows on freebsd");
  });

  it("refuses an unknown command or option", async () => {
    const { sys } = machine();
    expect(await agentCall(sys, "reload")).toMatchObject({
      code: EXIT.usage,
      err: expect.stringContaining("unknown command `reload`"),
    });
    expect(await agentCall(sys, "install", "--json")).toMatchObject({
      code: EXIT.usage,
      err: expect.stringContaining("unknown option `--json`"),
    });
    expect(await agentCall(sys, "status", "--all")).toMatchObject({ code: EXIT.usage });
  });
});
