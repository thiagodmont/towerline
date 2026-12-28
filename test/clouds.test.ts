import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, type AgentOptions, startAgent } from "../src/agent.ts";
import { cli, cloudTargets, EXIT } from "../src/cli.ts";
import { AgentClient } from "../src/client.ts";
import { CloudSettings, sizeText } from "../src/clouds.ts";
import type { MachinesView } from "../src/machines.ts";
import type { Job, JobRequest, Target } from "../src/model.ts";
import { paths } from "../src/paths.ts";
import { Queue } from "../src/queue.ts";
import type { Beat } from "../src/starter.ts";
import { Store } from "../src/store.ts";
import { realSystem } from "../src/system.ts";
import type { CloudTargetKind } from "../src/targets.ts";
import { until } from "./until.ts";

describe("what the settings say of the clouds", () => {
  it("are the variable's names over the file's, and each cloud's own limit and size", () => {
    const file = { targets: ["boat"], most: { boat: 2 }, size: { instabox: "8x16" } };
    const its = new CloudSettings({}, file, "/t/config.json");
    expect([its.names(), its.from, its.isOn("boat"), its.isOn("github")]).toEqual([
      ["boat"],
      "/t/config.json",
      true,
      false,
    ]);
    expect([its.most("boat"), its.most("github"), its.size("instabox"), its.size("boat")]).toEqual([
      2,
      undefined,
      "8x16",
      undefined,
    ]);
    its.take({});
    expect([its.names(), its.from, its.most("boat"), its.size("instabox")]).toEqual([
      ["github"],
      "default",
      undefined,
      undefined,
    ]);
    const over = new CloudSettings({ TOWERLINE_TARGETS: "" }, file, "/t/config.json");
    expect([over.names(), over.from, over.most("boat")]).toEqual([[], "TOWERLINE_TARGETS", 2]);
  });

  it("say a size in words", () => {
    expect([sizeText("1x2"), sizeText("16x32"), sizeText("big")]).toEqual([
      "1 processor, 2 GB",
      "16 processors, 32 GB",
      "big",
    ]);
  });
});

/** A cloud whose jobs run until they are ended: how it is, and what it was asked. */
class Cloud implements Target {
  readonly runsJobs = true;
  readonly asked: string[] = [];
  readonly sizes: readonly string[] = ["4x8", "8x16"];
  why: string | undefined;
  constructor(
    readonly name: string,
    readonly plan: number,
    readonly limit: () => number | undefined = () => undefined,
    readonly its: () => string | undefined = () => undefined,
  ) {}
  get most() {
    return this.limit();
  }
  get size() {
    return this.its();
  }
  get room() {
    return Math.min(this.limit() ?? this.plan, this.plan);
  }
  /** What each check waits for. */
  checks: Promise<void> | undefined;
  async check() {
    await this.checks;
    this.asked.push("check");
  }
  unavailable() {
    return this.asked.includes("check") ? this.why : "not checked yet";
  }
  fits = () => true;
  hasRoom = (_: unknown, running: readonly unknown[]) => running.length < this.room;
  async start(job: Job) {
    this.asked.push(`start ${job.name}`);
    return { log: null, remote: { id: job.name } };
  }
  readonly ended = new Set<string>();
  async status(job: Job) {
    this.asked.push(`status ${job.name}`);
    return this.ended.has(job.name)
      ? ({ state: "canceled", exitCode: null } as const)
      : ({ state: "running" } as const);
  }
  follow = (job: Job) => void this.asked.push(`follow ${job.name}`);
  async cancel(job: Job) {
    this.ended.add(job.name);
  }
  logs = async () => null;
  async tidy() {
    this.asked.push("tidy");
  }
}

const job = (name: string, targets: string[]): JobRequest => ({
  ...{ project: "web", name, command: ["true"], weight: 1, targets, background: true },
  steps: { spec: {}, runsOn: ["ubuntu-latest"] } as unknown as NonNullable<JobRequest["steps"]>,
});

describe("a cloud that is turned on and off as the agent runs", () => {
  let dir: string;
  let agent: Agent | undefined;
  let boat: Cloud;
  let instabox: Cloud;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tl-"));
  });
  afterEach(async () => {
    await agent?.stop();
    agent = undefined;
    rmSync(dir, { recursive: true, force: true });
  });
  const file = () => JSON.parse(readFileSync(paths(dir).config, "utf8"));
  const started = (name: string) => () => boat.asked.includes(`start ${name}`);
  const running = () => agent?.queue.list("running").map((its) => its.name);

  /** An agent with these two clouds, as `towerline agent` makes them. */
  async function start(config: object = {}, env: Record<string, string> = {}, more: Partial<AgentOptions> = {}) {
    writeFileSync(paths(dir).config, JSON.stringify(config));
    let said = "";
    const io = { out: () => {}, err: (text: string) => (said += text) };
    const clouds = new CloudSettings(env, config, paths(dir).config);
    const kinds: Record<string, CloudTargetKind> = {
      boat: { systems: ["linux"], make: (its) => (boat = new Cloud("boat", 3, () => its.clouds?.most("boat"))) },
      instabox: {
        systems: ["linux"],
        make: ({ clouds: its }) =>
          (instabox = new Cloud(
            "instabox",
            5,
            () => its?.most("instabox"),
            () => its?.size("instabox"),
          )),
      },
    };
    const targets = await cloudTargets(env, io, dir, { kinds, clouds });
    agent = startAgent({ dir, targets, clouds, followMs: 5, checkTargetsMs: 60_000, ...more });
    return said;
  }
  async function config(...args: string[]) {
    const said = { out: "", err: "" };
    const io = { out: (text: string) => (said.out += text), err: (text: string) => (said.err += text) };
    const code = await cli(["config", ...args], io, { ...realSystem(), env: { TOWERLINE_HOME: dir } });
    return { code, ...said };
  }

  it("is asked nothing while it is off, and is there at once when it is on", async () => {
    await start({ targets: ["boat"] });
    expect([boat.asked[0], instabox.asked.filter((what) => what !== "tidy")]).toEqual(["check", []]);
    const none = await new AgentClient(paths(dir).socket).request("POST", "/v1/jobs", job("e2e", ["instabox"]));
    expect([none.status, await none.text()]).toEqual([
      400,
      expect.stringContaining("`instabox` isn't turned on here (`towerline config add targets instabox`, unless"),
    ]);
    const on = await config("add", "targets", "instabox");
    expect(on).toEqual({
      code: EXIT.ok,
      out: expect.stringContaining("targets: boat,instabox\n"),
      err: "towerline config: instabox: ready, at most 5 at a time\n",
    });
    expect(instabox.asked).toContain("check");
    agent?.queue.submit(job("e2e", ["instabox"]), () => {});
    await until(() => running()?.includes("e2e"));
    // One that can't run jobs is on all the same, and says why.
    await config("remove", "targets", "boat");
    boat.why = "Boat isn't signed in";
    expect((await config("add", "targets", "boat")).err).toBe(
      "towerline config: boat: can't run jobs now: Boat isn't signed in\n",
    );
  });

  it("runs what it has to its end once it is off, for the next agent too, and says what waits for nothing", async () => {
    await start({ targets: ["boat"], most: { boat: 1 } });
    const [one, two] = ["one", "two"].map((name) => agent?.queue.submit(job(name, ["boat"]), () => {}));
    await until(started("one"));
    const off = await config("remove", "targets", "boat", "--json");
    expect(JSON.parse(off.out)).toMatchObject({
      targets: { value: [], set: true, running: [] },
      goesOn: [{ id: one?.id, project: "web", name: "one" }],
      waiting: [{ id: two?.id, project: "web", name: "two" }],
      restart: false,
    });
    expect(off.err).toBe(
      `towerline config: web › one runs there still, to its end: \`towerline cancel ${one?.id}\` stops it\n` +
        `towerline config: web › two waits, and can run nowhere now: \`towerline cancel ${two?.id}\`\n`,
    );
    const asked = boat.asked.length;
    await until(() => boat.asked.length > asked + 2);
    expect([running(), started("two")()]).toEqual([["one"], false]);
    // Off when the next agent starts, it is followed on.
    await agent?.stop();
    await start(file());
    expect(boat.asked).toContain("follow one");
    expect(running()).toEqual(["one"]);
    expect(boat.asked).not.toContain("check");
    boat.ended.add("one");
    await until(() => running()?.length === 0);
  });

  it("has its limit and its size changed at once, and refuses a size that its plan hasn't", async () => {
    await start({ targets: ["boat", "instabox"], most: { boat: 1 } });
    for (const name of ["one", "two"]) agent?.queue.submit(job(name, ["boat"]), () => {});
    await until(started("one"));
    await Bun.sleep(20);
    expect(started("two")()).toBe(false);
    expect((await config("set", "most.boat", "2")).out).toContain("\nmost.boat: 2\n");
    await until(started("two"));
    expect((await config("set", "size.instabox", "8x16")).out).toContain("\nsize.instabox: 8x16\n");
    expect(file()).toEqual({ targets: ["boat", "instabox"], most: { boat: 2 }, size: { instabox: "8x16" } });
    let status = "";
    const sys = { ...realSystem(), env: { TOWERLINE_HOME: dir } };
    await cli(["agent", "status"], { out: (text) => (status += text), err: () => {} }, sys);
    expect(status).toContain("target instabox: ready, at most 5 at a time, each with 8 processors, 16 GB\n");
    expect(await config("set", "size.instabox", "32x64")).toMatchObject({
      code: EXIT.error,
      err: "towerline config: its plan has no box of 32 processors, 64 GB: it has 4x8, 8x16\n",
    });
    expect(file().size).toEqual({ instabox: "8x16" });
    const { err } = await config("unset", "size.instabox");
    expect([err, instabox.size, (await config("unset", "most.boat")).err, boat.room]).toEqual(["", undefined, "", 3]);
    expect(file()).toEqual({ targets: ["boat", "instabox"] });
    // Changed by hand, it counts once the agent is started again.
    writeFileSync(paths(dir).config, '{"targets": ["boat", "instabox"], "most": {"boat": 1}}');
    expect((await config()).err).toContain("`towerline agent restart`");
  });

  it("undoes nothing that is changed while it is looked at", async () => {
    await start({ targets: ["boat"] });
    const looked = Promise.withResolvers<void>();
    instabox.checks = looked.promise;
    const client = new AgentClient(paths(dir).socket);
    const on = client.request("POST", "/v1/config", { targets: ["boat", "instabox"] });
    await until(() => file().targets.length === 2);
    expect((await client.request("POST", "/v1/config", { labels: ["chrome"], most: { boat: 1 } })).status).toBe(200);
    looked.resolve();
    expect((await on).status).toBe(200);
    const { machines } = (await (await client.request("GET", "/v1/machines")).json()) as MachinesView;
    expect([machines[0]?.labels, boat.room, instabox.room]).toEqual([["chrome"], 1, 5]);
  });

  it("is said to be the variable's to turn on, where the agent was started with one", async () => {
    expect(await start({}, { TOWERLINE_TARGETS: "boat,mars" })).toContain("no target is called `mars`");
    const { out, err } = await config("add", "targets", "instabox");
    expect([out, err]).toEqual([
      expect.stringContaining("the agent runs with boat, as TOWERLINE_TARGETS said where it started\n"),
      "",
    ]);
    // Its limit is the file's all the same.
    expect((await config("set", "most.boat", "1")).err).toBe("");
    expect(boat.room).toBe(1);
  });

  it("is changed on the dashboard as by the command, and what runs there is ended when that is asked", async () => {
    await start({ targets: ["boat", "github"] });
    const res = await new AgentClient(paths(dir).socket).request("POST", "/v1/dashboard");
    const [base, key] = ((await res.json()) as { url: string }).url.split("/#key=") as [string, string];
    const change = async (name: string, asked: object) => {
      const headers = { authorization: `Bearer ${key}`, origin: base };
      const its = await fetch(`${base}/api/clouds/${name}`, { method: "POST", headers, body: JSON.stringify(asked) });
      return [its.status, its.status === 200 ? await its.json() : await its.text()];
    };
    expect(await change("boat", { most: 1 })).toEqual([200, { why: null, waiting: [] }]);
    expect([boat.room, file()]).toEqual([1, { targets: ["boat", "github"], most: { boat: 1 } }]);
    // The file says no order: one turned on is the last, and only once.
    expect(await change("instabox", { on: true, size: "8x16" })).toEqual([200, { why: null, waiting: [] }]);
    expect(await change("instabox", { on: true, size: null, most: 2 })).toEqual([200, { why: null, waiting: [] }]);
    expect(file()).toEqual({ targets: ["boat", "github", "instabox"], most: { boat: 1, instabox: 2 } });

    const [one, two] = ["one", "two"].map((name) => agent?.queue.submit(job(name, ["boat"]), () => {}));
    await until(started("one"));
    const waiting = [{ id: two?.id, project: "web", name: "two" }];
    expect(await change("boat", { on: false })).toEqual([200, { why: null, waiting }]);
    expect([running(), [...boat.ended]]).toEqual([["one"], []]);
    // Off already, and what still runs there can be ended.
    expect(await change("boat", { on: false, end: true })).toEqual([200, { why: null, waiting: [] }]);
    await until(() => running()?.length === 0);
    expect(agent?.queue.get(one?.id as string)?.state).toBe("canceled");
    expect(file().targets).toEqual(["github", "instabox"]);
  });

  it("isn't turned on or off on the dashboard, where the agent was started with the variable", async () => {
    await start({}, { TOWERLINE_TARGETS: "boat" });
    const res = await new AgentClient(paths(dir).socket).request("POST", "/v1/dashboard");
    const [base, key] = ((await res.json()) as { url: string }).url.split("/#key=") as [string, string];
    const init = { method: "POST", headers: { authorization: `Bearer ${key}`, origin: base } };
    const off = await fetch(`${base}/api/clouds/boat`, { ...init, body: '{"on": false}' });
    expect([off.status, await off.text()]).toEqual([
      400,
      "the agent was started with TOWERLINE_TARGETS, which names the clouds that are on",
    ]);
    expect((await fetch(`${base}/api/clouds/boat`, { ...init, body: '{"most": 2}' })).status).toBe(200);
    expect(boat.room).toBe(2);
  });

  it("is told to its standby as it is: which are on, how many jobs each runs at most, and the size of its machines", async () => {
    let told: Partial<Beat["standsFor"]> = {};
    const starter = Bun.serve({
      ...{ hostname: "127.0.0.1", port: 0 },
      fetch: async (req) => {
        told = ((await req.json()) as Beat).standsFor;
        return Response.json({ schema: 1, yours: true, round: 0 });
      },
    });
    try {
      const at = { address: `http://127.0.0.1:${starter.port}`, key: "k".repeat(43) };
      writeFileSync(paths(dir).starter, JSON.stringify(at), { mode: 0o600 });
      await start(
        { targets: ["boat"], most: { boat: 2 } },
        {},
        { branches: { self: ["true"] }, starterTimes: { pace: 1000 } },
      );
      await until(() => told.targets !== undefined);
      expect(told).toMatchObject({ targets: ["boat"], most: { boat: 2 } });
      expect(told).not.toHaveProperty("size");
      await config("add", "targets", "instabox");
      await config("set", "size.instabox", "8x16");
      await config("unset", "most.boat");
      await until(() => told.size !== undefined && told.most === undefined);
      expect(told).toMatchObject({ targets: ["boat", "instabox"], size: { instabox: "8x16" } });
    } finally {
      await starter.stop(true);
    }
  });
});

describe("the queue", () => {
  it("asks a cloud that is off nothing, but to delete what it made for jobs no one follows", async () => {
    const boat: Cloud & Pick<Target, "off"> = new Cloud("boat", 1);
    let off = true;
    boat.off = () => off;
    const q = new Queue(new Store(":memory:"), { targets: [boat], checkMs: 5 });
    q.recover();
    await until(() => boat.asked.length >= 3);
    expect(new Set(boat.asked)).toEqual(new Set(["tidy"]));
    await q.lookAt("boat");
    expect(boat.asked).not.toContain("check");
    off = false;
    await until(() => boat.asked.includes("check"));
    // One that waits for it, or for a slot here, has only the slot once it is off again: this machine can't go without.
    boat.hasRoom = () => false;
    const { id } = q.submit({ ...job("one", ["local", "boat"]), weight: 2 }, () => {});
    expect([q.stranded(0), q.nowhere()]).toEqual([[], []]);
    off = true;
    expect([q.stranded(0), q.nowhere()].map((jobs) => jobs.map((one) => one.id))).toEqual([[id], [id]]);
    q.close();
  });
});
