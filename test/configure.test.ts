import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, startAgent } from "../src/agent.ts";
import type { AgentInfo, Event } from "../src/api.ts";
import { cli, EXIT } from "../src/cli.ts";
import { AgentClient, events } from "../src/client.ts";
import { CloudSettings } from "../src/clouds.ts";
import { changeConfig } from "../src/config.ts";
import { configView } from "../src/configure.ts";
import type { Target } from "../src/model.ts";
import { paths } from "../src/paths.ts";
import { realSystem } from "../src/system.ts";
import { until } from "./until.ts";

let dir: string;
let agent: Agent | undefined;
let old: ReturnType<typeof Bun.serve> | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-"));
});
afterEach(async () => {
  await agent?.stop();
  agent = undefined;
  await old?.stop(true);
  old = undefined;
  rmSync(dir, { recursive: true, force: true });
});

async function config(...args: string[]) {
  let out = "";
  let err = "";
  const sys = { ...realSystem(), env: { TOWERLINE_HOME: dir } };
  const code = await cli(["config", ...args], { out: (t) => (out += t), err: (t) => (err += t) }, sys);
  return { code, out, err };
}
const file = () => JSON.parse(readFileSync(paths(dir).config, "utf8"));
const client = () => new AgentClient(paths(dir).socket);

/** A cloud target that takes any job, and never starts one. */
const cloud = (name: string, key?: Target["key"]): Target => ({
  name,
  runsJobs: true,
  fits: () => true,
  hasRoom: () => false,
  start: () => Promise.reject(new Error("it starts none")),
  status: async () => ({ state: "running" }),
  cancel: async () => {},
  logs: async () => null,
  ...(key === undefined ? {} : { key }),
});

/** Queues a job and reads its events until one is `until`: the stream stays open, holding its place. */
async function hold(body: Record<string, unknown>, until: Event["event"]) {
  const left = new AbortController();
  const res = await client().request(
    "POST",
    "/v1/jobs",
    { project: "p", name: "n", command: ["true"], ...body },
    left.signal,
  );
  expect(res.status).toBe(200);
  const stream = events(res);
  const next = async (event: Event["event"]) => {
    for (;;) {
      const { value, done } = await stream.next();
      if (done) throw new Error(`the stream ended before \`${event}\``);
      if (value.event === event) return value;
    }
  };
  await next(until);
  return { next, leave: () => left.abort() };
}

describe("towerline config", () => {
  it("has it upgrade itself to its router's version, where its program is its own to replace", async () => {
    const program = join(dir, "towerline");
    writeFileSync(program, "");
    const as = async (self: string[], ...args: string[]) => {
      const said = { out: "", err: "" };
      const io = { out: (t: string) => (said.out += t), err: (t: string) => (said.err += t) };
      const code = await cli(["config", ...args], io, {
        ...realSystem(),
        env: { TOWERLINE_HOME: dir },
        home: dir,
        self,
      });
      return { code, ...said };
    };
    expect(await as(["bun", "main.ts"], "set", "upgrade", "router")).toMatchObject({
      code: EXIT.error,
      err: "towerline config: Towerline can't upgrade itself on this machine: it runs from its source here\n",
    });
    expect((await as([join(dir, "gone")], "set", "upgrade", "router")).err).toContain("can't be read");
    expect(existsSync(paths(dir).config)).toBe(false);
    const on = await as([program], "set", "upgrade", "router");
    expect(on.code).toBe(EXIT.ok);
    expect(on.out).toContain("\nupgrade: router\n");
    expect(on.err).toContain("it has no router yet: it upgrades itself once it joined one\n");
    expect(on.err).toContain("that takes a service (`towerline agent install`, or your own)\n");
    expect(file()).toEqual({ upgrade: "router" });
    expect(await config("set", "upgrade", "latest")).toMatchObject({
      code: EXIT.usage,
      err: expect.stringContaining("`upgrade` is `router`"),
    });
    expect((await config("unset", "upgrade")).out).toContain("\nupgrade: by hand (the default)\n");
    expect(file()).toEqual({});
    writeFileSync(paths(dir).config, '{"upgrade": "latest"}');
    expect((await config()).err).toContain("`upgrade` is `router` (to its router's version, by itself), or not there");
  });

  it("has it run its router's standby's jobs too, or not, as its user says here alone", async () => {
    expect((await config("set", "standby", "on")).out).toContain("\nstandby: on\n");
    expect(file()).toEqual({ standby: true });
    for (const off of [
      ["set", "standby", "off"],
      ["unset", "standby"],
    ]) {
      writeFileSync(paths(dir).config, '{"standby": true}');
      expect((await config(...off)).out).toContain("\nstandby: off (the default)\n");
      expect(file()).toEqual({});
    }
    expect(await config("set", "standby", "yes")).toMatchObject({
      ...{ code: EXIT.usage, err: expect.stringContaining("`standby` is `on` (") },
    });
    // Said to the agent as it is: false is as not there.
    writeFileSync(paths(dir).config, '{"standby": true, "slots": 2}');
    changeConfig(paths(dir), { standby: false }).write();
    expect(file()).toEqual({ slots: 2 });
    writeFileSync(paths(dir).config, '{"standby": "on"}');
    expect((await config()).err).toContain("`standby` is true (it runs its router's standby's jobs too), or not there");
  });

  it("says each setting, its default when the file doesn't say it, and starts no agent", async () => {
    const { code, out, err } = await config();
    expect(code).toBe(EXIT.ok);
    expect(out).toBe(
      "role: router and runner: it decides where jobs go, and runs some itself\nslots: 1 (the default)\ntargets: github (the default)\nkeys.instabox: CI_INSTABOX_KEY (the default)\n" +
        `keys.boat: CI_BOAT_KEY (the default)\nkeys.celesto: CI_CELESTO_KEY (the default)\nlisten: none (the default)\nrouter: none (the default)\nupgrade: by hand (the default)\nstandby: off (the default)\nfile: ${paths(dir).config}\n`,
    );
    expect(err).toBe("");
    expect(existsSync(paths(dir).socket)).toBe(false);
    expect(existsSync(paths(dir).config)).toBe(false);
  });

  it("says them as JSON, with what the agent runs with", async () => {
    agent = startAgent({ dir });
    const { out } = await config("--json");
    const nothing = { value: null, set: false, running: null };
    expect(JSON.parse(out)).toEqual({
      schema: 1,
      file: paths(dir).config,
      role: { router: true, runner: true },
      slots: { value: 1, set: false, running: 1 },
      targets: { value: ["github"], set: false, running: [] },
      keys: {
        instabox: { value: "CI_INSTABOX_KEY", set: false, running: null },
        boat: { value: "CI_BOAT_KEY", set: false, running: null },
        celesto: { value: "CI_CELESTO_KEY", set: false, running: null },
      },
      most: Object.fromEntries(["github", "instabox", "boat", "celesto"].map((name) => [name, nothing])),
      size: { instabox: nothing },
      listen: { value: null, set: false, running: null },
      router: { value: null, set: false, running: null },
      upgrade: { value: null, set: false, running: null },
      standby: { value: false, set: false, running: null },
      targetsOver: null,
      restart: true,
    });
  });

  it("changes the file when no agent runs", async () => {
    expect((await config("set", "slots", "3")).out).toContain("slots: 3\n");
    expect((await config("set", "targets", "github, boat")).out).toContain("targets: github,boat\n");
    expect((await config("set", "keys.boat", "MY_BOAT_KEY")).err).toBe("");
    expect(file()).toEqual({ slots: 3, targets: ["github", "boat"], keys: { boat: "MY_BOAT_KEY" } });
    expect((await config("set", "targets", "none")).out).toContain("targets: none\n");
    expect((await config("unset", "keys.boat")).out).toContain("keys.boat: CI_BOAT_KEY (the default)\n");
    await config("unset", "targets");
    expect(file()).toEqual({ slots: 3 });
    await config("unset", "slots");
    expect(file()).toEqual({});
  });

  it("refuses what it doesn't know, or can't be, changing nothing", async () => {
    const usage: string[][] = [["get"], ["set", "slots"], ["unset"], ["set", "slots", "1", "2"]];
    for (const args of usage) {
      const { code, err } = await config(...args);
      expect(code).toBe(EXIT.usage);
      expect(err).toContain("usage: towerline config");
    }
    expect((await config("set", "slot", "2")).err).toContain(
      "no setting is called `slot` (slots, targets, keys.instabox, keys.boat, keys.celesto, most.github, most.instabox, most.boat, most.celesto, size.instabox, listen, router, upgrade, standby)",
    );
    expect((await config("set", "slots", "two")).code).toBe(EXIT.usage);
    expect(await config("set", "most.boat", "many")).toMatchObject({
      code: EXIT.usage,
      err: "towerline config: `most.boat` is a whole number, 1 or more\n",
    });
    const { code, err } = await config("set", "targets", "mars");
    expect(code).toBe(EXIT.error);
    expect(err).toContain("no cloud target is called `mars`");
    // What may be a key, pasted where its variable's name goes, is never said again.
    const pasted = await config("set", "keys.boat", "bk_abcdef234567");
    expect(pasted.code).toBe(EXIT.error);
    expect(pasted.err + pasted.out).not.toContain("abcdef");
    expect(existsSync(paths(dir).config)).toBe(false);
  });

  it("turns one cloud target on or off, leaving the others: `github` too, which is on with nothing set", async () => {
    const on = await config("add", "targets", "boat");
    expect(on).toMatchObject({ code: EXIT.ok, err: "" });
    expect(on.out).toContain("targets: github,boat\n");
    expect((await config("add", "targets", "instabox")).out).toContain("targets: github,boat,instabox\n");
    expect((await config("remove", "targets", "github")).out).toContain("targets: boat,instabox\n");
    // Several at once, and what `set` takes back is the whole list still.
    expect((await config("remove", "targets", "boat, instabox")).out).toContain("targets: none\n");
    expect(file()).toEqual({ targets: [] });
    const all = await config("add", "targets", "github,boat", "--json");
    expect(JSON.parse(all.out).targets).toEqual({ value: ["github", "boat"], set: true, running: null });
    expect((await config("set", "targets", "boat")).out).toContain("targets: boat\n");
  });

  it("says of a cloud target that it is on already, or off, and writes nothing", async () => {
    const on = await config("add", "targets", "github");
    expect(on).toMatchObject({ code: EXIT.ok, err: "towerline config: github is on already\n" });
    expect(on.out).toContain("targets: github (the default)\n");
    const off = await config("remove", "targets", "boat,instabox", "--json");
    expect(off).toMatchObject({ code: EXIT.ok, err: "towerline config: boat, instabox are off already\n" });
    expect(JSON.parse(off.out).targets).toEqual({ value: ["github"], set: false, running: null });
    expect(existsSync(paths(dir).config)).toBe(false);
    const both = await config("add", "targets", "github,boat");
    expect(both.err).toBe("towerline config: github is on already\n");
    expect(file()).toEqual({ targets: ["github", "boat"] });
  });

  it("turns on or off no target it doesn't know, unless the file names it", async () => {
    for (const what of ["add", "remove"]) {
      const { code, err } = await config(what, "targets", "boat,mars");
      expect(code).toBe(EXIT.error);
      expect(err).toBe("towerline config: no cloud target is called `mars` (github, instabox, boat, celesto)\n");
      expect((await config(what, "targets", "none")).err).toContain("no cloud target is called `none`");
      expect((await config(what, "targets", "local")).err).toContain("`local`, this machine, is always on");
      expect((await config(what, "targets", "machine")).err).toContain("`machine` is on while this machine listens");
      const slots = await config(what, "slots", "2");
      expect(slots.code).toBe(EXIT.usage);
      expect(slots.err).toContain(`\`${what}\` is for \`targets\``);
      for (const args of [["targets"], ["targets", ","], ["targets", "boat", "instabox"], []]) {
        const wrong = await config(what, ...args);
        expect(wrong.code).toBe(EXIT.usage);
        expect(wrong.err).toContain("config add targets <name>");
      }
    }
    expect(existsSync(paths(dir).config)).toBe(false);
    writeFileSync(paths(dir).config, '{"targets": ["github", "mars"]}');
    // It keeps no other from being turned on or off, and isn't one to turn on.
    expect((await config("add", "targets", "boat")).out).toContain("targets: github,mars,boat\n");
    expect((await config("remove", "targets", "github")).out).toContain("targets: mars,boat\n");
    expect((await config("add", "targets", "mars")).err).toContain("no cloud target is called `mars`");
    expect((await config("remove", "targets", "mars")).out).toContain("targets: boat\n");
    expect(file()).toEqual({ targets: ["boat"] });
  });

  it("says why a file is wrong, and doesn't write over it", async () => {
    writeFileSync(paths(dir).config, '{"slot": 2}');
    for (const args of [[], ["set", "slots", "3"]]) {
      const { code, err } = await config(...args);
      expect(code).toBe(EXIT.error);
      expect(err).toContain("has a setting Towerline doesn't know: `slot`");
    }
    expect(file()).toEqual({ slot: 2 });
  });

  it("gives a running agent its slots at once: a job that waits for one starts", async () => {
    agent = startAgent({ dir, targets: [cloud("github")] });
    await hold({ name: "a" }, "started");
    const waiting = await hold({ name: "b" }, "queued");
    const { code, err } = await config("set", "slots", "2");
    expect({ code, err }).toEqual({ code: EXIT.ok, err: "" });
    await waiting.next("started");
    expect(await client().info()).toMatchObject({ slots: 2, slotsFrom: paths(dir).config, running: 2 });
    // Fewer: what runs goes on.
    await config("unset", "slots");
    expect(await client().info()).toMatchObject({ slots: 1, slotsFrom: "default", running: 2 });
  });

  it("keeps the slots a waiting job needs, saying which, unless another target takes it", async () => {
    agent = startAgent({ dir, slots: 3, targets: [cloud("github")] });
    await hold({ name: "a" }, "started");
    const elsewhere = await hold(
      { name: "c", weight: 3, targets: ["local", "github"], steps: { spec: {}, runsOn: ["ubuntu-latest"] } },
      "queued",
    );
    expect((await config("set", "slots", "2")).code).toBe(EXIT.ok);
    elsewhere.leave();
    await config("set", "slots", "3");
    await hold({ name: "b", weight: 3 }, "queued");
    await hold({ name: "b", weight: 3 }, "queued");
    const { code, err } = await config("set", "slots", "2");
    expect(code).toBe(EXIT.error);
    expect(err).toContain("(p b) and 1 more waits for 3 slots: it would never start with 2");
    expect(file()).toEqual({ slots: 3 });
    expect(await client().info()).toMatchObject({ slots: 3 });
    // Another setting isn't held back by it.
    expect((await config("set", "targets", "github")).code).toBe(EXIT.ok);
  });

  it("makes this machine a router only with 0 slots, at once, and a runner again with some", async () => {
    agent = startAgent({ dir, targets: [cloud("github")] });
    const running = await hold({ name: "a" }, "started");
    const only = await hold({ name: "only here" }, "queued");
    const refused = await config("set", "slots", "0");
    expect(refused.code).toBe(EXIT.error);
    expect(refused.err).toContain("(p only here) waits for 1 slot: it would never start with 0");
    only.leave();
    // One that takes no slot, waiting for its lock: with none here, it would never run either.
    const holder = await hold({ name: "holds", weight: 0, locks: ["db"] }, "started");
    const tiny = await hold({ name: "tiny", weight: 0, locks: ["db"] }, "queued");
    expect((await config("set", "slots", "0")).err).toContain(
      "(p tiny) waits to run here: it would never start with 0",
    );
    tiny.leave();
    holder.leave();
    await until(() => agent?.queue.list("queued").length === 0);
    const { code, out, err } = await config("set", "slots", "0");
    expect({ code, err }).toEqual({ code: EXIT.ok, err: "" });
    expect(out).toStartWith("role: router only: it decides where jobs go, and runs none itself\nslots: 0\n");
    // What runs goes on; a job only for here is refused, and one with another target waits for that one.
    expect(await client().info()).toMatchObject({ slots: 0, running: 1, role: { router: true, runner: false } });
    const job = { project: "p", name: "n", command: ["true"], weight: 1 };
    const no = await client().request("POST", "/v1/jobs", { ...job, targets: ["local"] });
    expect(no.status).toBe(400);
    expect(((await no.json()) as { error: string }).error).toContain(
      "`local` doesn't take it: this machine runs no jobs",
    );
    const steps = { spec: {}, runsOn: ["ubuntu-latest"] };
    const elsewhere = await hold({ name: "c", targets: ["local", "github"], steps }, "queued");
    running.leave();
    await until(() => agent?.queue.list("running").length === 0);
    expect(agent.queue.list("queued").map((j) => j.name)).toEqual(["c"]);
    let status = "";
    const sys = { ...realSystem(), env: { TOWERLINE_HOME: dir } };
    await cli(["agent", "status"], { out: (text) => (status += text), err: () => {} }, sys);
    expect(status).toContain("role: router only: it decides where jobs go, and runs none itself\n");
    // With a slot again, the one that waits runs here.
    expect((await config("unset", "slots")).out).toContain("role: router and runner");
    await elsewhere.next("started");
  });

  it("says when the agent takes a change only once restarted", async () => {
    agent = startAgent({ dir, targets: [cloud("github"), cloud("boat", { variable: "CI_BOAT_KEY", set: false })] });
    expect((await config("set", "targets", "boat,github")).err).toBe("");
    const fewer = await config("set", "targets", "boat");
    expect(fewer.out).toContain("targets: boat; the agent runs with github,boat\n");
    expect(fewer.err).toContain("`towerline agent restart`");
    // Back to what it runs with: nothing to restart for.
    expect((await config("add", "targets", "github")).err).toBe("");
    // On already, but only in the file: it is still said what is left to do.
    await config("add", "targets", "instabox");
    const again = await config("add", "targets", "instabox");
    expect(again.err).toContain("instabox is on already\n");
    expect(again.err).toContain("`towerline agent restart`");
    await config("remove", "targets", "instabox");
    const key = await config("set", "keys.boat", "MY_BOAT_KEY");
    expect(key.out).toContain("keys.boat: MY_BOAT_KEY; the agent runs with CI_BOAT_KEY\n");
    expect(key.err).toContain("`towerline agent restart`");
  });

  it("says when the agent's targets are its environment's, over the file: a restart isn't asked for", async () => {
    agent = startAgent({
      dir,
      targets: [cloud("boat")],
      clouds: new CloudSettings({ TOWERLINE_TARGETS: "boat" }, {}, ""),
    });
    const { out, err } = await config("set", "targets", "github");
    expect(out).toContain("targets: github; the agent runs with boat, as TOWERLINE_TARGETS said where it started\n");
    expect(err).toBe("");
    const added = await config("add", "targets", "boat");
    expect(added.out).toContain(
      "targets: github,boat; the agent runs with boat, as TOWERLINE_TARGETS said where it started\n",
    );
    expect(added.err).toBe("");
    let status = "";
    const sys = { ...realSystem(), env: { TOWERLINE_HOME: dir } };
    await cli(["agent", "status"], { out: (text) => (status += text), err: () => {} }, sys);
    expect(status).toContain(
      "not turned on: github, instabox, celesto (the agent was started with TOWERLINE_TARGETS, which names those that are)\n",
    );
  });

  it("changes the file itself for an agent from before it, which takes it once restarted", async () => {
    const info = { api: 1, version: "0.14.0", pid: 1, startedAt: 1, slots: 1, running: 0, queued: 0 };
    old = Bun.serve({
      unix: paths(dir).socket,
      fetch: (req) =>
        new URL(req.url).pathname === "/v1/agent"
          ? Response.json(info)
          : Response.json({ error: "no such endpoint" }, { status: 404 }),
    });
    const { code, out, err } = await config("set", "slots", "2");
    expect(code).toBe(EXIT.ok);
    expect(out).toContain("slots: 2; the agent runs with 1\n");
    expect(err).toContain("`towerline agent restart`");
    expect(file()).toEqual({ slots: 2 });
  });

  it("changes nothing when the agent doesn't answer as one, or fails", async () => {
    old = Bun.serve({ unix: paths(dir).socket, fetch: () => new Response("?", { status: 500 }) });
    const { code, err } = await config("set", "slots", "2");
    expect(code).toBe(EXIT.error);
    expect(err).toContain("doesn't answer: nothing was changed");
    expect(existsSync(paths(dir).config)).toBe(false);
  });
});

describe("the agent's /v1/config", () => {
  it("takes a change by POST only, and says what is wrong with one", async () => {
    agent = startAgent({ dir });
    expect((await client().request("GET", "/v1/config")).status).toBe(405);
    expect((await client().request("POST", "/v1/config")).status).toBe(400);
    expect((await client().request("POST", "/v1/config", { slots: -1 })).status).toBe(400);
    writeFileSync(paths(dir).config, "{");
    expect((await client().request("POST", "/v1/config", { slots: 2 })).status).toBe(500);
  });
});

describe("the dashboard's settings page", () => {
  it("shows the agent's settings, and gives it what is saved there: its slots at once", async () => {
    agent = startAgent({ dir, targets: [cloud("github")] });
    const { url } = (await (await client().request("POST", "/v1/dashboard")).json()) as { url: string };
    const [at, key] = url.split("/#key=") as [string, string];
    const ask = (init: RequestInit = {}) =>
      fetch(`${at}/api/settings`, { ...init, headers: { authorization: `Bearer ${key}`, origin: at } });
    const page = await (await ask()).text();
    expect(page).toContain("0 of 1 slot in use now");
    expect(page).toContain(paths(dir).config);
    const saved = await ask({ method: "POST", body: '{"slots": 2}' });
    expect(saved.status).toBe(200);
    expect(await saved.text()).toContain("0 of 2 slots in use now");
    expect(await client().info()).toMatchObject({ slots: 2 });
    expect(file()).toEqual({ slots: 2 });
    // A job that waits keeps its slots, here too.
    await hold({ name: "a" }, "started");
    await hold({ name: "b", weight: 2 }, "queued");
    const refused = await ask({ method: "POST", body: '{"slots": 1}' });
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("it would never start with 1");
  });
});

describe("the settings' view", () => {
  it("is what docs/samples shows: scripts read it", () => {
    const sample = JSON.parse(readFileSync(join(import.meta.dir, "..", "docs", "samples", "config.json"), "utf8"));
    writeFileSync(
      paths(dir).config,
      '{"slots": 3, "targets": ["github", "boat"], "keys": {"boat": "MY_BOAT_KEY"}, "most": {"github": 5}, "listen": "192.168.1.10:7433"}',
    );
    const info = {
      slots: 3,
      targets: [
        { name: "local", slots: 3 },
        { name: "github", most: 5, room: 5 },
      ],
      listen: { address: "192.168.1.10:7433" },
    } as unknown as AgentInfo;
    expect({ ...configView(paths(dir), info), file: sample.file }).toEqual(sample);
  });

  it("doesn't ask for a restart over a target no agent has", () => {
    writeFileSync(paths(dir).config, '{"targets": ["github", "mars"]}');
    const info = { slots: 1, targets: [{ name: "local", slots: 1 }, { name: "github" }] } as AgentInfo;
    expect(configView(paths(dir), info).restart).toBe(false);
  });
});
