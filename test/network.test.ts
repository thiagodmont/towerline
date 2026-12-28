import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { X509Certificate } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inTailscale, onNetwork, ownAddress, tailscaleAddress } from "../src/address.ts";
import { type Agent, type AgentOptions, startAgent } from "../src/agent.ts";
import type { AgentInfo } from "../src/api.ts";
import { type Certificate, keptCertificate, makeCertificate } from "../src/certificate.ts";
import { cli } from "../src/cli.ts";
import { AgentClient } from "../src/client.ts";
import { CloudSettings } from "../src/clouds.ts";
import { type Code, codeText, MOST_ADDRESSES, parseCode } from "../src/code.ts";
import { machines } from "../src/commands.ts";
import { changeConfig, readConfig } from "../src/config.ts";
import { configView, joinedText, joining } from "../src/configure.ts";
import { readHome, writeHome } from "../src/home.ts";
import { Hosted } from "../src/hosted.ts";
import { join as joinRouter, Link, type RouterFile, reach, readRouter, routerSide } from "../src/link.ts";
import {
  type About,
  CODE_MS,
  CONNECTED_MS,
  keyHash,
  Machines,
  type MachinesView,
  type MachineView,
  machineName,
  machinesText,
  olderOf,
  ownName,
  parseAbout,
} from "../src/machines.ts";
import { type AsksStandby, Network, networkText, type PushedThere } from "../src/network.ts";
import { routerPage } from "../src/pages.ts";
import { paths } from "../src/paths.ts";
import { MACHINE_NAME } from "../src/routing.ts";
import type { StandbyLink, StandbyState } from "../src/standbylink.ts";
import { readStarter } from "../src/starterfile.ts";
import { realSystem, type System } from "../src/system.ts";
import { systemd } from "../src/systemd.ts";
import { VERSION } from "../src/version.ts";
import { freePort } from "./port.ts";
import { until } from "./until.ts";

const about: About = { version: "1.0.0", system: "linux", arch: "arm64", slots: 1, used: 0, running: [] };
const sample = JSON.parse(
  readFileSync(join(import.meta.dir, "..", "docs", "samples", "machines.json"), "utf8"),
) as MachinesView;

let root: string;
let agents: Agent[];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tl-net-"));
  agents = [];
});
afterEach(async () => {
  await Promise.all(agents.map((agent) => agent.stop()));
  rmSync(root, { recursive: true, force: true });
});

/** What a machine has for its router's standby, where that isn't what is tested. */
const asksNone = {
  ...{ state: { asks: false, connected: false }, changed: () => {}, stop: async () => {} },
  work: { jobs: [], weight: 0, weightOver: 0, take: () => {}, stop: async () => {} },
} as unknown as StandbyLink;

const home = (name: string) => join(root, name);
/** An agent of a machine called `name`, which asks and tries again quickly. */
function machine(
  name: string,
  addresses: () => Promise<string[]> = async () => [],
  holdMs = 100,
  more: Pick<AgentOptions, "branches"> = {},
): Agent {
  // With no cloud target, as its environment says: its settings never ask for a restart over them.
  const targets = { targets: [], clouds: new CloudSettings({ TOWERLINE_TARGETS: "" }, {}, "") };
  const agent = startAgent({
    dir: home(name),
    ...targets,
    ...more,
    network: { name, addresses, holdMs, retryMs: 10, listenAgainMs: 20 },
  });
  agents.push(agent);
  return agent;
}
/** The system of a machine called `name`, with no terminal, wherever these tests run. */
const system = (name: string, over: Partial<System> = {}): System => ({
  ...realSystem(),
  env: { TOWERLINE_HOME: home(name), TOWERLINE_TARGETS: "" },
  terminal: () => false,
  ...over,
});
async function towerline(name: string, ...args: string[]) {
  const said = { out: "", err: "" };
  const sys = system(name);
  const code = await cli(args, { out: (t) => (said.out += t), err: (t) => (said.err += t) }, sys);
  return { code, ...said };
}
const list = async (name: string) => JSON.parse((await towerline(name, "machines", "--json")).out) as MachinesView;
/** Joins with a code as the command does, but for the settings. */
const joinWith = (code: string, its = about, name = "phone", ms?: number) =>
  joinRouter(parseCode(code) as Code, its, name, ms);
/** A router called `mac`, and the code it gives a machine called `phone`. */
async function router(holdMs?: number): Promise<{ address: string; line: string }> {
  machine("mac", undefined, holdMs);
  const address = `127.0.0.1:${await freePort()}`;
  expect((await towerline("mac", "config", "set", "listen", address)).code).toBe(0);
  return { address, line: await added("phone") };
}
async function added(name: string): Promise<string> {
  const { code, out } = await towerline("mac", "machines", "add", name);
  expect(code).toBe(0);
  return (/^towerline join (tl_\S+)\n$/.exec(out) as RegExpExecArray)[1] as string;
}

describe("the router's certificate", () => {
  it("is made once, kept for its user alone, and read again as it was", () => {
    const path = join(root, "certificate.pem");
    const made = keptCertificate(path);
    expect(new X509Certificate(made.cert).fingerprint256.replaceAll(":", "").toLowerCase()).toBe(made.fingerprint);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(keptCertificate(path)).toEqual(made);
    expect(makeCertificate().fingerprint).not.toBe(made.fingerprint);
  });

  it("is never made again over one that can't be read: the runners trust that one", () => {
    const path = join(root, "certificate.pem");
    const [one, other] = [makeCertificate(), makeCertificate()];
    for (const text of ["not one", one.cert + other.key]) {
      writeFileSync(path, text);
      expect(() => keptCertificate(path)).toThrow("isn't this machine's certificate any more: remove it");
      expect(readFileSync(path, "utf8")).toBe(text);
    }
    expect(() => keptCertificate(root)).toThrow();
  });
});

describe("the machines a router knows", () => {
  it("join with a code that works once, for 15 minutes, for a key kept only as a hash", () => {
    const file = join(root, "machines.json");
    let now = 1_000_000;
    const machines = new Machines(file, () => now);
    const { code, until: end } = machines.code("phone");
    expect(code).toMatch(/^[0-9a-f]{32}$/);
    expect(end).toBe(now + CODE_MS);
    expect(machines.join("0".repeat(32), about, "x")).toBeUndefined();
    const joined = machines.join(code, about, "x");
    expect(joined?.name).toBe("phone");
    expect(machines.join(code, about, "x")).toBeUndefined();
    const key = joined?.key as string;
    expect(machines.of(key)).toBe("phone");
    expect(machines.of("0".repeat(64))).toBeUndefined();
    expect(readFileSync(file, "utf8")).not.toContain(key);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // Joined, which a command does: not connected before its agent asks.
    expect(machines.views()).toMatchObject([{ connected: false, seenAt: now }]);
    // Another agent on the same folder knows it too, but not that it is connected.
    const again = new Machines(file, () => now);
    expect(again.of(key)).toBe("phone");
    expect(again.views()[0]).toMatchObject({ connected: false, seenAt: now, system: "linux", used: null });
    // A code too old, or replaced by a later one for the same name.
    const late = machines.code("old").code;
    now += CODE_MS + 1;
    expect(machines.join(late, about, "x")).toBeUndefined();
    const first = machines.code("old").code;
    expect(machines.join(machines.code("OLD").code, about, "x")?.name).toBe("OLD");
    expect(machines.join(first, about, "x")).toBeUndefined();
    expect(() => machines.code("Phone")).toThrow("there is a machine called `Phone` already");
    expect(() => machines.code("a b")).toThrow("1 to 32 letters, digits and `-`");
    // Removed, its key opens nothing, and a code waiting for that name neither.
    const waiting = machines.code("laptop").code;
    expect([machines.remove("PHONE"), machines.remove("phone"), machines.remove("laptop")]).toEqual([
      true,
      false,
      false,
    ]);
    expect(machines.of(key)).toBeUndefined();
    expect(machines.join(waiting, about, "x")).toBeUndefined();
    expect(new Machines(file).views().map((m) => m.name)).toEqual(["OLD"]);
  });

  it("are connected for a minute after they were heard, and say what they run only then", () => {
    let now = 5_000_000;
    const machines = new Machines(join(root, "machines.json"), () => now);
    machines.join(machines.code("phone").code, about, "x");
    const running = [{ project: "web", name: "e2e" }];
    machines.heard("phone", { ...about, used: 1, running });
    machines.heard("nobody", about);
    expect(machines.views()).toMatchObject([{ name: "phone", connected: true, used: 1, running }]);
    now += CONNECTED_MS + 1;
    expect(machines.views()).toMatchObject([
      { connected: false, seenAt: 5_000_000, slots: 1, used: null, running: [] },
    ]);
  });

  it("aren't forgotten over a file that can't be read, nor kept in one that can't be written", () => {
    const file = join(root, "machines.json");
    writeFileSync(file, "{}");
    expect(() => new Machines(file)).toThrow("isn't the list of machines it was");
    expect(readFileSync(file, "utf8")).toBe("{}");
    expect(() => new Machines(root)).toThrow();
    const machines = new Machines(join(root, "kept.json"));
    const { key } = machines.join(machines.code("phone").code, about, "x") as { key: string };
    const { code } = machines.code("laptop");
    rmSync(root, { recursive: true });
    expect(() => machines.join(code, about, "x")).toThrow();
    expect(() => machines.remove("phone")).toThrow();
    expect(() => machines.heard("phone", { ...about, slots: 4 })).toThrow();
    expect(machines.of(key)).toBe("phone");
    expect(machines.views()).toMatchObject([{ name: "phone", slots: 1 }]);
  });

  it("say what they are in words a terminal can show", () => {
    expect(parseAbout(about)).toEqual(about);
    const heardOf = (upgrade: unknown) => (parseAbout({ ...about, upgrade }) as About).upgrade;
    expect(heardOf({ to: "0.31.0" })).toEqual({ to: "0.31.0" });
    expect(heardOf({ to: "0.31.0", why: `no\u001b[2J${"x".repeat(300)}` })?.why).toHaveLength(200);
    expect(heardOf({ to: "0.31.0", why: "no\u001b[2J" })?.why).not.toContain("\u001b");
    for (const wrong of ["0.31.0", { to: "a b" }, { why: "no" }, null]) expect(heardOf(wrong)).toBeUndefined();
    const wrong: unknown[] = [
      null,
      [],
      {},
      { ...about, version: "\u001b[2J" },
      { ...about, slots: -1 },
      { ...about, used: "1" },
      { ...about, running: {} },
      { ...about, running: [null] },
      { ...about, running: [{ project: "a" }] },
    ];
    for (const value of wrong) expect(typeof parseAbout(value)).toBe("string");
    // A job's name is its user's: over several lines, long, or among many, the machine is heard all the same.
    const job = { project: "", name: `sh -c 'a\nb\u001b[2J'${"x".repeat(900)}` };
    const heard = (parseAbout({ ...about, running: Array(21).fill(job) }) as About).running;
    expect(heard).toHaveLength(20);
    expect(heard[0]?.name).toStartWith("sh -c 'a?b?[2J'xxx");
    expect(heard[0]?.name).toHaveLength(200);
  });

  it("are named after their host, short and without their user's own name", () => {
    const mac = { user: "asouza", system: "macos", release: "25.0.0" };
    for (const [host, name] of [
      ["Anas-MacBook-Pro-2.local", "macbook-pro"],
      ["MacBook-Air-de-Ana.local", "macbook-air"],
      ["Anas-MacBook.local", "macbook"],
      ["Ana-Souzas-Mac-mini", "mac-mini"],
      ["Anas-iMac", "imac"],
      ["Anas-Mac", "mac"],
      ["Mac", "mac"],
      ["machine-shop", "machine-shop"],
      ["localhost", "mac"],
    ] as const) {
      expect(machineName(host, mac)).toBe(name);
    }
    const linux = { user: "ana", system: "linux", release: "6.8.0-generic" };
    for (const [host, name] of [
      ["ana-ThinkPad-X1", "thinkpad-x1"],
      ["my_box!.lan", "my-box"],
      ["nas", "nas"],
      ["Anas-Mac", "mac"],
      ["ana", "linux"],
      ["ana-2", "linux"],
      ["...", "linux"],
      [`${"a".repeat(31)}-b`, "a".repeat(31)],
    ] as const) {
      expect(machineName(host, linux)).toBe(name);
    }
    // One that says nothing of its user but in words they aren't called by here stays whole.
    expect(machineName("maria-pc", { ...linux, user: "mgarcia" })).toBe("maria-pc");
    // A user with two letters is no part of every word.
    expect(machineName("pixel", { ...linux, user: "pi" })).toBe("pixel");
    expect(machineName("localhost", { ...linux, release: "6.17.0-PRoot-Distro" })).toBe("android");
    // This one's, whatever it is.
    expect(ownName({})).toMatch(MACHINE_NAME);
    expect(ownName({ name: "desk" })).toBe("desk");
  });

  it("keep a limit through another code for it, a new name, and a restart", () => {
    const file = join(root, "machines.json");
    const machines = new Machines(file);
    const web = "https://example.com/acme/web.git";
    const other = "https://example.com/acme/other.git";
    // Joining by name takes another code in place of the first (`again`).
    const { id } = machines.code(undefined, false, [web]);
    machines.join(machines.again(id) as string, about, "phone");
    machines.change("phone", { name: "pixel" });
    for (const its of [machines, new Machines(file)]) {
      expect([its.mayRun("pixel", web), its.mayRun("pixel", other), its.mayRun("phone", web)]).toEqual([
        true,
        false,
        false,
      ]);
    }
  });

  it("keep the labels their user gave them, all of them each time, through a new name and a restart", () => {
    const file = join(root, "machines.json");
    const machines = new Machines(file);
    for (const name of ["phone", "nas"]) machines.join(machines.code(name).code, about, "x");
    expect(machines.views().map((m) => m.labels)).toEqual([[], []]);
    expect(machines.change("PHONE", { labels: ["gpu", "chrome", "gpu"] })).toEqual({ name: "phone", labels: [] });
    machines.change("phone", { name: "pixel" });
    // What it says of itself changes nothing of them.
    machines.heard("pixel", { ...about, labels: ["cloudflare"] } as never);
    for (const its of [machines, new Machines(file)]) {
      expect([its.labels("Pixel"), its.labels("nas"), its.labels("phone")]).toEqual([["chrome", "gpu"], [], []]);
      expect(its.views().map((m) => [m.name, m.labels])).toEqual([
        ["nas", []],
        ["pixel", ["chrome", "gpu"]],
      ]);
    }
    expect(machines.change("pixel", { labels: ["db"] })).toEqual({ name: "pixel", labels: ["chrome", "gpu"] });
    expect(() => machines.change("nobody", { labels: [] })).toThrow("no machine is called `nobody`");
    // Those that can't be read are never none; those that can't be kept leave the ones before.
    const kept = readFileSync(file, "utf8");
    for (const wrong of ['"db"', "null", "[1]", '["a b"]', '["macos"]']) {
      writeFileSync(file, kept.replace(/"labels": \[[^\]]*\]/, `"labels": ${wrong}`));
      expect(() => new Machines(file)).toThrow("isn't the list of machines it was");
    }
    writeFileSync(file, kept);
    // They go with the machine: another of its name has none.
    machines.remove("pixel");
    machines.join(machines.code("pixel").code, about, "x");
    expect(machines.labels("pixel")).toEqual([]);
    rmSync(root, { recursive: true });
    expect(() => machines.change("nas", { labels: ["db"] })).toThrow();
    expect(machines.labels("nas")).toEqual([]);
  });

  it("take another name with the same key, unless another has it or may join with it", () => {
    const file = join(root, "machines.json");
    const machines = new Machines(file);
    const { code, id } = machines.code("phone", true);
    const key = machines.join(code, about, "x")?.key as string;
    machines.heard("phone", { ...about, used: 1 });
    expect(machines.change("PHONE", { name: "pixel" }).name).toBe("phone");
    expect([machines.of(key), machines.mayPush("pixel"), machines.joined(id)]).toEqual(["pixel", true, "pixel"]);
    expect(machines.views()).toMatchObject([{ name: "pixel", connected: true, used: 1 }]);
    expect(new Machines(file).of(key)).toBe("pixel");
    // Only its letters' case: no other machine's.
    machines.change("pixel", { name: "Pixel" });
    machines.code("nas");
    machines.join(machines.code("mini").code, about, "x");
    expect(() => machines.change("pixel", { name: "MINI" })).toThrow("there is a machine called `MINI` already");
    expect(() => machines.change("pixel", { name: "nas" })).toThrow(
      "a machine may still join as `nas`: `towerline machines remove nas`",
    );
    expect(() => machines.change("pixel", { name: "a b" })).toThrow("1 to 32 letters, digits and `-`");
    expect(() => machines.change("phone", { name: "other" })).toThrow("no machine is called `phone`");
    expect(machines.of(key)).toBe("Pixel");
    // Its old name is free, for a machine with a key of its own.
    expect(machines.join(machines.code("phone").code, about, "x")?.name).toBe("phone");
    expect(machines.of(key)).toBe("Pixel");
  });

  it("run only the projects they are limited to, from the moment they join, whatever they are called", () => {
    const file = join(root, "machines.json");
    const [web, api] = ["https://github.com/acme/web", "https://github.com/acme/api"];
    const machines = new Machines(file);
    const { id } = machines.code("phone", false, [web]);
    // A code made in place of another keeps what that one said.
    machines.join(machines.again(id) as string, about, "x");
    machines.join(machines.code("nas").code, about, "x");
    const may = (of: Machines, name: string) => [web, api, undefined].map((repo) => of.mayRun(name, repo));
    expect(may(machines, "phone")).toEqual([true, false, false]);
    expect(may(machines, "nas")).toEqual([true, true, true]);
    expect(may(machines, "nobody")).toEqual([false, false, false]);
    machines.change("phone", { name: "pixel" });
    expect(may(new Machines(file), "pixel")).toEqual([true, false, false]);
    machines.heard("pixel", { ...about, slots: 3 });
    expect(machines.views().map((m) => [m.name, m.projects])).toEqual([
      ["nas", null],
      ["pixel", [web]],
    ]);
    expect(machines.change("PIXEL", { projects: [api] }).name).toBe("pixel");
    expect(may(new Machines(file), "pixel")).toEqual([false, true, false]);
    machines.change("pixel", { projects: null });
    expect(may(new Machines(file), "pixel")).toEqual([true, true, true]);
    expect(() => machines.change("nobody", { projects: null })).toThrow("no machine is called `nobody`");
    // One that can't be read is never no limit; one that can't be kept leaves the one before.
    machines.change("pixel", { projects: [web] });
    const kept = readFileSync(file, "utf8");
    for (const wrong of ['"all"', "null", "{}", "[1]", '[""]', '["a b"]']) {
      writeFileSync(file, kept.replace(/"projects": \[[^\]]*\]/, `"projects": ${wrong}`));
      expect(() => new Machines(file)).toThrow("isn't the list of machines it was");
    }
    // Nor are two of one name, where a key could have the other's.
    writeFileSync(file, kept.replace('"nas"', '"Pixel"'));
    expect(() => new Machines(file)).toThrow("isn't the list of machines it was");
    rmSync(root, { recursive: true });
    expect(() => machines.change("pixel", { projects: null })).toThrow();
    expect(may(machines, "pixel")).toEqual([true, false, false]);
  });

  it("are paused, and used up to a number of slots, through anything else that is said of them", () => {
    const file = join(root, "machines.json");
    const web = "https://github.com/acme/web";
    const machines = new Machines(file);
    for (const name of ["phone", "nas"]) machines.join(machines.code(name).code, about, "x");
    const is = (of: Machines) => of.views().map((m) => [m.name, m.paused, m.most]);
    expect(is(machines)).toEqual([
      ["nas", false, null],
      ["phone", false, null],
    ]);
    machines.change("phone", { most: 2 });
    machines.change("PHONE", { paused: true });
    machines.change("phone", { projects: [web] });
    machines.change("phone", { labels: ["gpu"] });
    machines.change("phone", { name: "pixel" });
    machines.heard("pixel", { ...about, slots: 3, paused: false, most: 9 } as never);
    for (const its of [machines, new Machines(file)]) {
      expect(is(its)).toEqual([
        ["nas", false, null],
        ["pixel", true, 2],
      ]);
      expect([its.isPaused("Pixel"), its.isPaused("nas"), its.isPaused("phone")]).toEqual([true, false, false]);
      expect([its.labels("pixel"), its.mayRun("pixel", web)]).toEqual([["gpu"], true]);
    }
    // All of it at once, or nothing.
    const kept = readFileSync(file, "utf8");
    expect(() => machines.change("pixel", { paused: false, most: 3, name: "nas" })).toThrow(
      "there is a machine called `nas` already",
    );
    for (const most of [0, -1, 1.5, 1001]) {
      expect(() => machines.change("pixel", { paused: false, most })).toThrow(
        "how many slots at most is a whole number",
      );
    }
    expect(readFileSync(file, "utf8")).toBe(kept);
    expect(is(machines)[1]).toEqual(["pixel", true, 2]);
    // What can't be read is never that it is not paused, or that all may be used.
    for (const [its, wrong] of [
      ['"paused": true', '"paused": "yes"'],
      ['"paused": true', '"paused": false'],
      ['"most": 2', '"most": 0'],
      ['"most": 2', '"most": "2"'],
    ] as const) {
      expect(kept).toContain(its);
      writeFileSync(file, kept.replace(its, wrong));
      expect(() => new Machines(file)).toThrow("isn't the list of machines it was");
    }
    writeFileSync(file, kept);
    machines.change("pixel", { most: null, paused: false });
    expect(readFileSync(file, "utf8")).not.toMatch(/"(most|paused)"/);
    // They go with the machine: another of its name has none.
    machines.change("pixel", { most: 1, paused: true });
    machines.remove("pixel");
    machines.join(machines.code("pixel").code, about, "x");
    expect(is(machines)[1]).toEqual(["pixel", false, null]);
  });

  it("gives each machine that may push an id of its own, kept before it is used", () => {
    const file = join(root, "machines.json");
    const kept = (...machines: object[]) =>
      writeFileSync(
        file,
        JSON.stringify({
          machines: machines.map((m, i) => ({
            key: `${i}`.repeat(64),
            seenAt: null,
            about: null,
            mayPush: true,
            ...m,
          })),
        }),
      );
    // They joined a Towerline that gave none.
    kept({ name: "a" }, { name: "b" }, { name: "c", mayPush: false });
    const machines = new Machines(file);
    const [a, b] = ["a", "b"].map((name) => machines.pusher(name)?.by);
    expect(a).toMatch(/^[0-9a-f-]{36}$/);
    expect(b).not.toBe(a);
    expect(machines.pusher("c")).toBeUndefined();
    expect(machines.pusher("d")).toBeUndefined();
    expect(new Machines(file).pusher("a")?.by).toBe(a);
    // Two of one id would see each other's.
    for (const ids of [
      ["x", "x"],
      ["", "x"],
      [1, "x"],
    ]) {
      kept({ name: "a", id: ids[0] }, { name: "b", id: ids[1] });
      expect(() => new Machines(file)).toThrow("isn't the list of machines it was");
    }
    // One that can't be kept isn't given: it would be another after a restart.
    kept({ name: "a" });
    const again = new Machines(file);
    rmSync(root, { recursive: true });
    expect(() => again.pusher("a")).toThrow();
    expect(() => again.pusher("a")).toThrow();
  });
});

describe("the list of machines", () => {
  const now = 1_800_000_000_000;
  it("says how each one is, what it runs, and what it needs", () => {
    expect(machinesText(sample, now)).toBe(
      [
        "NAME        STATUS                     SLOTS   MAY RUN  LABELS              NOW",
        "mac (here)  router                     1 of 2  -        chrome, cloudflare  web › e2e",
        "old-mac     offline for 3 h, may push  2       all      -                   -",
        "phone       needs upgrade              0 of 1  web      -                   to 0.18.0",
        "",
      ].join("\n"),
    );
    const [mac, , phone] = sample.machines as [MachinesView["machines"][0], unknown, MachinesView["machines"][0]];
    const running = [mac, mac].flatMap((m) => m.running);
    const others = machinesText(
      {
        schema: 1,
        machines: [
          { ...mac, role: { router: true, runner: false }, running, version: "0.18.0" },
          { ...phone, version: "0.18.1-rc" },
          { ...phone, name: "new", connected: false, seenAt: null, system: null, version: null, slots: null },
        ],
      },
      now,
    );
    expect(others).toContain("web › e2e and 1 more\n");
    expect(others).toMatch(/phone +needs upgrade +0 of 1 +web +- +the router to 0\.18\.1-rc\n/);
    // One that upgrades itself: under way, or why it couldn't yet; an answer to another version of the router's is over.
    const upgrading = (upgrade: MachinesView["machines"][0]["upgrade"]) =>
      machinesText(
        {
          schema: 1,
          machines: [
            { ...mac, version: "0.18.0" },
            { ...phone, upgrade },
          ],
        },
        now,
      );
    expect(upgrading({ to: "0.18.0", why: null })).toMatch(/phone +upgrading itself +0 of 1 +web +- +to 0\.18\.0\n/);
    expect(upgrading({ to: "0.18.0", why: "no release" })).toMatch(
      /phone +needs upgrade +0 of 1 +web +- +to 0\.18\.0 \(it couldn't by itself: no release\)\n/,
    );
    expect(upgrading({ to: "0.17.5", why: null })).toMatch(/phone +needs upgrade +0 of 1 +web +- +to 0\.18\.0\n/);
    expect(others).toMatch(/new +never connected +- +web +- +-\n/);
    // As its runner sees it.
    const its = [
      { ...mac, here: false, connected: false, seenAt: now - 3 * 3600_000, used: null, labels: null },
      { ...phone, here: true, version: "0.18.0", mayPush: true, projects: null },
    ];
    expect(machinesText({ schema: 1, machines: its }, now)).toMatch(
      /mac +router, offline for 3 h +2 +-\nphone \(here\) +runner, may push +0 of 1 +idle\n/,
    );
  });

  it("is a page of the dashboard too, with nothing of a name taken as HTML", () => {
    const page = (view: MachinesView) => routerPage(view, { running: 0, queued: 0, targets: [] }, now, String).text;
    const text = page(sample);
    const row = (html: string, name: string) =>
      /<tr[^>]*>(.*?)<\/tr>/.exec(html.slice(html.indexOf(`data-key="${name}"`) - 5))?.[1];
    expect(row(text, "mac")).toStartWith(
      '<td><span aria-hidden="true" class="mark on"></span><b>mac</b> <span class="sub">this machine</span></td><td class="is">Router, runs <b>web › e2e</b></td><td class="used">1 of 2</td><td class="may none">-</td><td class="labels">chrome, cloudflare</td>',
    );
    expect(row(text, "phone")).toStartWith(
      '<td><span aria-hidden="true" class="mark on"></span><b>phone</b> <span class="sub">Linux arm64</span></td><td class="is"><b>Needs upgrade</b> <span class="sub">Gets no job: upgrade it to 0.18.0</span></td><td class="used">0 of 1</td><td class="may">web</td><td class="labels none">-</td>',
    );
    expect(text).toContain("Offline for 3 h, may push");
    expect(text).toContain("<b>web › e2e</b>");
    expect(text).toContain("towerline machines add</code>");
    const [one, , other] = sample.machines as MachinesView["machines"];
    const newer = page({ schema: 1, machines: [one, { ...other, version: "0.19.0" }] } as never);
    expect(newer).toContain("Gets no job: upgrade the router to 0.19.0");
    const [mac, , phone] = sample.machines as MachinesView["machines"];
    const runner = page({
      schema: 1,
      machines: [
        { ...mac, here: false, system: "plan9" },
        { ...phone, here: true, name: "<b>" },
      ] as never,
    });
    expect(runner).toContain("&lt;b&gt;");
    expect(runner).toContain("plan9 arm64");
    expect(runner).toContain("A runner knows its router and itself.");
    // Which isn't told what it may run.
    expect(runner).not.toContain("May run");
    const unknown = {
      ...phone,
      connected: false,
      seenAt: null,
      system: null,
      version: null,
      slots: null,
      used: null,
    } as never;
    expect(row(page({ schema: 1, machines: [unknown] }), "phone")).toStartWith(
      '<td><span aria-hidden="true" class="mark"></span><b>phone</b> <span class="sub"></span></td><td class="is">Never connected</td><td class="used">-</td><td class="may">web</td>',
    );
  });
});

describe("the code that joins a machine", () => {
  const its: Code = {
    addresses: ["192.168.1.10:7433", "100.64.1.2:7433", "[::1]:80", "mac.local:65535"],
    fingerprint: `00${"a".repeat(62)}`,
    secret: `00${"b".repeat(30)}`,
  };
  it("has the router's addresses, its certificate's whole fingerprint and a secret, in one word", () => {
    const text = codeText(its);
    expect(text).toMatch(/^tl_[1-9A-HJ-NP-Za-km-z]+$/);
    expect(parseCode(text)).toEqual(its);
    // As it may come from a narrow screen.
    expect(parseCode(` ${text.slice(0, 40)}\n${text.slice(40)}\n`)).toEqual(its);
    const usual = codeText({ ...its, addresses: its.addresses.slice(0, 2) });
    expect(usual.length).toBeLessThan(100);
  });

  it("tells nothing of its secret in its end but a checksum, which might be given alone and taken for a name", () => {
    const usual = { ...its, addresses: its.addresses.slice(0, 1) };
    const [one, two] = [its.secret, "f".repeat(32)].map((secret) => codeText({ ...usual, secret })) as [string, string];
    // All after the secret's own letters is the same number for any secret, but for the checksum's 4 bytes.
    const letters = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    const rest = (text: string) =>
      [...text.slice("tl_".length + 24)].reduce((all, letter) => all * 58n + BigInt(letters.indexOf(letter)), 0n) >>
      32n;
    expect(one.length - "tl_".length - 24).toBeGreaterThan(32);
    expect(rest(one)).toBe(rest(two));
    expect(one.slice(0, 27)).not.toBe(two.slice(0, 27));
    // Whatever the secret, the first part has as many letters.
    for (const secret of ["0".repeat(32), "f".repeat(32)])
      expect(parseCode(codeText({ ...its, secret }))).toEqual({ ...its, secret });
  });

  it("is known to be cut or mistyped before anything is asked of the network, and isn't repeated", () => {
    const text = codeText(its);
    const wrong = [text.slice(0, -1), `${text}1`, "tl_", "tl_0", `tl_${"z".repeat(2000)}`, "tl_1111111"];
    for (let at = 3; at < text.length; at++) {
      wrong.push(text.slice(0, at) + (text[at] === "2" ? "3" : "2") + text.slice(at + 1));
    }
    for (const one of wrong) expect(parseCode(one)).toBe("that code isn't whole, or has a letter wrong: copy it again");
    for (const none of ["", "mac", "https://mac:7433", "-x"]) expect(parseCode(none)).toContain("that isn't a code");
    // Whole, and of no address, or one that is none.
    for (const addresses of [[], ["a b:1"], ["mac:0"], ["mac/x:1"], ["0177.0.0.1:1"], Array(9).fill("mac:1")]) {
      expect(parseCode(codeText({ ...its, addresses }))).toContain("that code is another version's");
    }
  });

  it("sends its secret to the router alone, whoever else answers at one of its addresses", async () => {
    const [own, other] = [makeCertificate(), makeCertificate()];
    const heard: string[] = [];
    let answer = () => Response.json({});
    const serve = (name: string, { cert, key }: Certificate) =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        tls: { cert, key },
        fetch: () => {
          heard.push(name);
          return answer();
        },
      });
    const impostor = serve("impostor", other);
    const real = serve("real", own);
    const at = (server: { port?: number | undefined }) => `127.0.0.1:${server.port}`;
    const code = (...addresses: string[]) => codeText({ ...its, fingerprint: own.fingerprint, addresses });
    const nowhere = `127.0.0.1:${await freePort()}`;
    try {
      await expect(joinWith(code(at(impostor), nowhere))).rejects.toThrow(
        `the machine at https://${at(impostor)} isn't the router that made this code (its certificate is another): nothing was sent to it`,
      );
      expect(heard).toEqual([]);
      // The right one, whose answer isn't a router's.
      const all = code(at(impostor), nowhere, at(real));
      await expect(joinWith(all)).rejects.toThrow("are both the same version?");
      answer = () => new Response("<html>", { status: 502 });
      await expect(joinWith(all)).rejects.toThrow("the router refused: 502");
      answer = () => Response.json({ error: "\u001b[2Jno" }, { status: 400 });
      await expect(joinWith(all)).rejects.toThrow("the router refused: ?[2Jno");
      expect(heard).toEqual(["real", "real", "real"]);
    } finally {
      await Promise.all([impostor.stop(true), real.stop(true)]);
    }
    await expect(joinWith(code(nowhere))).rejects.toThrow(
      `can't reach the router at https://${nowhere}: nothing listens there\n`,
    );
    const mute = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    await expect(joinWith(code(at(mute), nowhere), about, "phone", 100)).rejects.toThrow(
      `https://${at(mute)}: no answer`,
    );
    mute.stop(true);
  });
});

describe("a runner whose environment turns certificates' checks off", () => {
  it("still sends its key to its router alone", async () => {
    const [own, other] = [makeCertificate(), makeCertificate()];
    let heard = 0;
    const impostor = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: other.cert, key: other.key },
      fetch: () => {
        heard++;
        return Response.json({});
      },
    });
    const script = join(root, "runner.ts");
    const kept = { address: `https://127.0.0.1:${impostor.port}`, name: "phone", cert: own.cert, key: "c".repeat(64) };
    writeFileSync(
      script,
      `import { Link, routerSide } from ${JSON.stringify(join(import.meta.dir, "..", "src", "link.ts"))};
       const said = Promise.withResolvers();
       const link = new Link({ router: ${JSON.stringify(kept)}, about: () => (${JSON.stringify(about)}), say: said.resolve, work: { ask: () => ({ free: 1, jobs: [] }), take() {} } });
       console.log(await said.promise);
       await link.stop();
       // Past that check too, only its certificate would do.
       await routerSide(${JSON.stringify(kept)}).report("j1", { at: 0, log: "" }).then(() => console.log("sent"), () => console.log("not sent"));`,
    );
    const env = { ...process.env, NODE_TLS_REJECT_UNAUTHORIZED: "0" };
    const runner = Bun.spawn([process.execPath, script], { env, stdout: "pipe", stderr: "ignore" });
    try {
      expect(await new Response(runner.stdout).text()).toMatch(
        /^not connected to the router: the machine at https:\/\/127\.0\.0\.1:[0-9]+ isn't it \(its certificate is another\).*\nnot sent\n$/,
      );
      expect(heard).toBe(0);
    } finally {
      runner.kill();
      await impostor.stop(true);
    }
  });
});

describe("two machines", () => {
  it("connect: each lists both, with which is the router, and the runner's key is in a file of its own", async () => {
    const { address, line } = await router();
    machine("other");
    const set = await towerline("other", "config", "set", "router", line);
    expect({ code: set.code, err: set.err }).toEqual({ code: 0, err: "" });
    expect(set.out).toStartWith("joined mac as phone: it takes 1 job at a time\n");
    expect((await towerline("other", "config")).out).toContain(`router: https://${address}\n`);
    const p = paths(home("other"));
    const key = readRouter(p.router)?.key as string;
    expect(statSync(p.router).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(p.config, "utf8"))).toEqual({ router: `https://${address}` });
    const seen = await until("the runner to connect", async () => {
      const { machines } = await list("other");
      return machines[0]?.connected && machines;
    });
    // As the router named it, not as its host does.
    const both = [
      { name: "mac", role: { router: true, runner: true }, version: VERSION, slots: 1, used: 0 },
      { name: "phone", role: { router: false, runner: true }, version: VERSION, slots: 1, used: 0 },
    ];
    expect(seen).toMatchObject([both[0], { ...both[1], here: true }] as never);
    const theirs = await list("mac");
    expect(theirs.machines).toMatchObject([
      { ...both[0], here: true },
      { ...both[1], here: false, connected: true },
    ] as never);
    expect((await towerline("mac", "machines")).out).toMatch(
      /^NAME .*\nmac \(here\) +router .* idle\nphone +connected /,
    );
    // What it runs of its own is seen there, for as long as it runs.
    const done = join(root, "done");
    const wait = ["sh", "-c", `until [ -e '${done}' ]; do sleep 0.02; done`];
    const ran = towerline("other", "run", "--project", "web", "--name", "e2e\nall", "--", ...wait);
    const phone = async () => (await list("mac")).machines[1];
    await until("its job to be seen", async () => (await phone())?.used === 1);
    expect((await phone())?.running).toEqual([{ project: "web", name: "e2e?all" }]);
    writeFileSync(done, "");
    expect((await ran).code).toBe(0);
    await until("its job to be over", async () => (await phone())?.running.length === 0);
    // Each has what docs/samples shows: scripts read it.
    for (const m of (await list("mac")).machines)
      expect(Object.keys(m)).toEqual(Object.keys(sample.machines[0] as object));
    // Nothing anyone is shown has the key.
    for (const name of ["mac", "other"]) {
      for (const args of [
        ["machines", "--json"],
        ["config", "--json"],
        ["agent", "status", "--json"],
      ]) {
        expect((await towerline(name, ...args)).out).not.toContain(key);
      }
    }
    expect((await towerline("mac", "agent", "status")).out).toContain(`listening on ${address} for other machines\n`);
    const status = (await towerline("other", "agent", "status")).out;
    expect(status).toContain("role: runner: it runs jobs for its router, and those asked for here\n");
    expect(status).toContain(`connected to the router mac, at https://${address}\n`);
    // The code worked once.
    machine("third");
    const twice = await towerline("third", "config", "set", "router", line);
    expect(twice.code).toBe(1);
    expect(twice.err).toContain("it works once, for 15 minutes");
    expect(existsSync(paths(home("third")).config)).toBe(false);
    // What can't go with a router is refused, with nothing changed.
    expect((await towerline("other", "config", "set", "slots", "0")).err).toContain("needs a slot");
    expect((await towerline("other", "config", "set", "listen", "127.0.0.1")).err).toContain("don't go together");
    expect((await towerline("other", "machines", "add", "x")).err).toContain(`runs jobs for https://${address}`);
    // Removed there, it is told so; unset here, it routes its own queue again and keeps no key.
    expect((await towerline("mac", "machines", "remove", "phone")).err).toContain("phone may connect no more");
    await until("the runner to hear it was removed", async () =>
      (await towerline("other", "agent", "status")).out.includes("it doesn't know this machine any more"),
    );
    expect((await list("mac")).machines).toHaveLength(1);
    expect((await towerline("other", "config", "unset", "router")).out).toStartWith("role: router and runner");
    expect(existsSync(p.router)).toBe(false);
    expect((await list("other")).machines).toMatchObject([{ name: "other", here: true }]);
  });

  it("connect again by themselves after either starts again", async () => {
    const { line } = await router();
    // With no agent, the command joins and the next agent connects.
    const set = await towerline("other", "config", "set", "router", line);
    expect(set.out).toStartWith(
      "joined mac as phone: it takes 1 job at a time\nNext:\n  `towerline agent install` keeps it",
    );
    expect(set.out).toContain("`towerline agent`, left open");
    const other = machine("other");
    const phone = async () => (await list("mac")).machines.find((m) => m.name === "phone");
    await until("the runner to connect", async () => (await phone())?.connected);
    // It connects before it hears its router's name: until then it calls it by its address.
    const itsRouter = async () => (await list("other")).machines[0];
    await until("the runner to know its name", async () => (await itsRouter())?.name === "mac");
    const [mac] = agents as [Agent, Agent];
    await mac.stop();
    await until("the runner to notice", async () =>
      (await towerline("other", "agent", "status")).out.includes("not connected to the router"),
    );
    expect(await itsRouter()).toMatchObject({ name: "mac", connected: false });
    agents = [other];
    machine("mac");
    await until("the runner to connect again", async () => (await itsRouter())?.connected);
    await until("the router to say so too", async () => (await phone())?.connected);
  });
});

describe("a router with two addresses", () => {
  it("is found at the other when one is gone, and says which it can't listen on", async () => {
    // Two addresses of this machine that all its systems have: one is its network's here, the other Tailscale's.
    const [home1, home2] = [`127.0.0.1:${await freePort()}`, `[::1]:${await freePort()}`];
    machine("mac");
    const listen = (value: string) => towerline("mac", "config", "set", "listen", value);
    expect((await listen(`${home1}, ${home2}`)).out).toStartWith(`listening on ${home1} and ${home2} for your other`);
    const code = await added("phone");
    expect(parseCode(code)).toMatchObject({ addresses: [home1, home2] });
    machine("other");
    expect((await towerline("other", "join", code)).code).toBe(0);
    const kept = readRouter(paths(home("other")).router);
    expect(kept?.addresses).toEqual([`https://${home1}`, `https://${home2}`]);
    const phone = async () => (await list("mac")).machines[1];
    await until("it to connect", async () => (await phone())?.connected);
    const status = async (name: string) => (await towerline(name, "agent", "status")).out;
    // Wherever it was found, that address goes: the other is tried by itself.
    for (const stays of [home2, home1]) {
      await listen(stays);
      await until("it to connect again", async () => (await status("other")).includes(`mac, at https://${stays}\n`));
    }
    const [seen] = (await list("other")).machines;
    expect(seen).toMatchObject({ name: "mac", connected: true });
    // One it can't listen on is said, and the other serves.
    const said = await listen(`${home1},192.0.2.7:7433`);
    const gone = "192.0.2.7:7433 now: this machine doesn't have that address now";
    expect(said.out).toStartWith(`listening on ${home1} for your other machines\n`);
    expect(said.out).toContain(`can't listen on ${gone.replace(" now:", " now, and tries again:")}`);
    expect(await status("mac")).toContain(`listening on ${home1} for other machines\ncan't listen on ${gone}`);
    expect(parseCode(await added("nas"))).toMatchObject({ addresses: [home1] });
    await listen("192.0.2.7:7433,192.0.2.8:7433");
    expect(await status("mac")).toContain(
      "can't listen on 192.0.2.7:7433 and 192.0.2.8:7433 now: this machine doesn't",
    );
  });

  it("listens only where the settings last said, however fast they change, with its last certificate", async () => {
    const at = [`127.0.0.1:${await freePort()}`, `127.0.0.1:${await freePort()}`] as const;
    const p = paths(home("mac"));
    mkdirSync(p.dir, { recursive: true });
    const network = new Network({ paths: p, name: "mac", about: () => about, say: () => {} } as never);
    const open = async (address: string) =>
      fetch(`https://${address}/`, { tls: { rejectUnauthorized: false } }).then(
        () => true,
        () => false,
      );
    try {
      for (const last of [undefined, at[0], at[1]]) {
        await network.follow({ listen: at[0] });
        await Promise.all([
          network.follow({ listen: at[1] }),
          network.follow({ listen: at[0] }),
          network.follow(last === undefined ? {} : { listen: last }),
        ]);
        expect(await Promise.all(at.map(open))).toEqual(at.map((address) => address === last));
      }
      // Whatever step of the first the second falls on.
      for (let steps = 0; steps < 12; steps++) {
        await network.follow({ listen: at[1] });
        const first = network.follow({ listen: at[0] });
        for (let i = 0; i < steps; i++) await Promise.resolve();
        await Promise.all([first, network.follow({ listen: at[1] })]);
        expect(network.status().listen).toEqual({ address: at[1] });
        const again = network.follow({ listen: at[0] });
        for (let i = 0; i < steps; i++) await Promise.resolve();
        await Promise.all([again, network.stop()]);
        expect(await open(at[0])).toBe(false);
      }
      await Promise.all([network.follow({ listen: at[0] }), network.removeAll(), network.follow({ listen: at[1] })]);
      const { fingerprint } = keptCertificate(p.certificate);
      expect((await reach([`https://${at[1]}`], fingerprint)).address).toBe(`https://${at[1]}`);
      expect(await open(at[0])).toBe(false);
    } finally {
      await network.stop();
    }
  });

  it("keeps no page waiting for its router: it gives what that one said last", async () => {
    const p = paths(home("mac"));
    const worker = () => ({ jobs: [], weight: 0, weightOver: 0, take: () => {}, stop: async () => {} });
    const own = { paths: p, name: "mac", about: () => about, say: () => {} };
    const network = new Network({ ...own, worker, free: () => 1, asking: () => asksNone } as never);
    const list = { waiting: [], jobs: [], toCome: [] };
    const said = (router: string): PushedThere => ({ router, ...list });
    const answers: ((router: string) => Promise<void>)[] = [];
    network.askPushed = () =>
      new Promise((resolve) => {
        answers.push(async (router) => {
          resolve({ router, res: Response.json(list) });
          await Bun.sleep(5);
        });
      });
    // Each question a while after the one before, which is asked again then.
    const lately = (ms: number) => {
      setSystemTime(Date.now() + 10_000);
      return network.pushedLately(ms);
    };
    try {
      // Nothing yet, then what came after that page was made.
      expect(await lately(1)).toBeUndefined();
      await answers[0]?.("first");
      expect(await lately(1)).toEqual(said("first"));
      const now = lately(60_000);
      await answers[2]?.("third");
      expect(await now).toEqual(said("third"));
      // The second question's answer comes only now: it is older than the third's.
      await answers[1]?.("second");
      expect(await lately(1)).toEqual(said("third"));
      // Of another router it knows nothing until that one says it.
      const address = "https://127.0.0.1:1";
      mkdirSync(p.dir, { recursive: true });
      writeFileSync(p.router, JSON.stringify({ address, name: "mac", cert: makeCertificate().cert, key: "k" }));
      await network.follow({ router: address });
      expect(await network.pushedLately(1)).toBeUndefined();
    } finally {
      setSystemTime();
      await network.stop();
    }
  });

  it("says that Tailscale runs when it doesn't listen there", async () => {
    machine("mac", async () => ["127.0.0.1", "100.64.1.2"]);
    await towerline("mac", "config", "set", "listen", `127.0.0.1:${await freePort()}`);
    const { err } = await towerline("mac", "machines", "add");
    expect(err).toStartWith("On the other machine, with git and Towerline ");
    expect(err).toContain("Tailscale runs here: `towerline config set listen` has your machines connect over it too.");
  });
});

describe("every machine removed at once", () => {
  it("opens nothing with any key, code or the old certificate, and the machines may be added again", async () => {
    const { line } = await router();
    machine("other");
    await towerline("other", "join", line);
    await until("it to connect", async () => (await list("mac")).machines[1]?.connected);
    const unused = await added("nas");
    const before = readFileSync(paths(home("mac")).certificate, "utf8");
    // One that isn't there now doesn't hear of it, and is said.
    await joinWith(await added("tablet"));
    const { code, err } = await towerline("mac", "machines", "remove", "--all");
    expect({ code, err }).toEqual({
      code: 0,
      err: "towerline machines: phone, tablet may connect no more. This one has a new certificate: add again those you keep\ntowerline machines: tablet may not have heard of it. One that hosted a standby of this machine's before may have it still: `towerline config unset router` there ends that, with its agent running\n",
    });
    expect((await list("mac")).machines).toHaveLength(1);
    expect(readFileSync(paths(home("mac")).certificate, "utf8")).not.toBe(before);
    expect(statSync(paths(home("mac")).certificate).mode & 0o777).toBe(0o600);
    await expect(joinWith(unused)).rejects.toThrow("isn't the router that made this code");
    // What had joined sends its key to it no more: it is no longer the router it knew.
    await until("the runner to see it", async () =>
      (await towerline("other", "agent", "status")).out.includes("its certificate is another): join it again"),
    );
    expect((await towerline("other", "join", await added("phone"))).code).toBe(0);
    await until("it to connect again", async () => (await list("mac")).machines[1]?.connected);
    expect((await towerline("other", "machines", "remove", "--all")).err).toContain("it has no machines of its own");
    await towerline("mac", "machines", "remove", "phone");
    expect((await towerline("mac", "machines", "remove", "--all")).err).toContain("there was no machine to remove");
  });
});

describe("towerline join", () => {
  /** Runs it as a person at a terminal who answers with these lines would, or with these lines piped to it. */
  async function joins(args: string[], lines: string[], over: Partial<System> = {}) {
    const said = { out: "", err: "" };
    const io = { out: (t: string) => (said.out += t), err: (t: string) => (said.err += t) };
    // No manager of services, unless the test has one: a real one would be installed.
    const sys = system("other", { platform: "none", line: async () => lines.shift(), ...over });
    return { code: await cli(["join", ...args], io, sys), ...said };
  }
  const person: Partial<System> = { terminal: () => true };
  const asks = "The code `towerline machines add` made on the other machine: ";

  it("joins under the name it says, and asks for the code so that it is in no history", async () => {
    await router();
    const code = (await towerline("mac", "machines", "add")).out.split(" ").at(-1) as string;
    machine("other");
    const { err, ...rest } = await joins([], [code], person);
    expect(rest).toEqual({
      code: 0,
      out: expect.stringMatching(/^✓ Joined mac as [A-Za-z0-9-]+, over your network\n$/),
    });
    expect(err).toStartWith(
      `${asks}The machine this code is of decides what runs here, as your user: join only one of`,
    );
    expect(err).toContain("keep `towerline agent` open here.\nIt takes 1 job at a time. For more: ");
    expect((await list("mac")).machines[1]?.name).toBe(readRouter(paths(home("other")).router)?.name);
    // Piped, nothing is asked.
    expect((await joins([], [await added("again")])).out).toBe("✓ Joined mac as again, over your network\n");
  });

  it("starts nothing for what isn't a code, and says how it is used", async () => {
    for (const args of [
      ["--name", "x"],
      ["a", "b"],
    ])
      expect((await joins(args, [])).code).toBe(2);
    expect((await joins([], [])).err).toContain("towerline join: that isn't a code");
    expect((await joins(["l_x"], [])).err).toContain("that isn't a code, nor a machine's name or address");
    expect(existsSync(home("other"))).toBe(false);
  });

  it("offers to keep the agent running where a service can, and joined whatever comes of it", async () => {
    await router();
    machine("other");
    const ran: string[] = [];
    const linux = (missing: boolean): Partial<System> => ({
      ...person,
      platform: "linux",
      home: join(root, "user"),
      exec: async (command) => {
        ran.push(command.join(" "));
        return { code: missing || ran.length > 1 ? 1 : 0, out: "running\n", err: "no systemd here" };
      },
    });
    const joined = async (answers: string[], over: Partial<System>) => {
      ran.length = 0;
      return joins([await added(`m${Math.random().toString(36).slice(2, 8)}`)], answers, over);
    };
    const how = "`towerline agent install` keeps it running after a restart.\n";
    const asked = "Keep it running after a restart? [Y/n] ";
    for (const answer of ["n", "what"]) expect((await joined([answer], linux(false))).err).toContain(asked + how);
    expect((await joined([], linux(false))).err).toContain(asked + how);
    // No one there to say yes: it isn't asked.
    const piped = await joined([], { ...linux(false), terminal: () => false });
    expect(piped.err).toContain(how);
    expect(piped.err).not.toContain(asked);
    const failed = await joined(["y"], linux(false));
    expect(failed.code).toBe(0);
    expect(failed.err).toContain("It couldn't be made a service: ");
    expect((await joined([], linux(true))).err).toContain("keep `towerline agent` open here.");
    // A service that is another folder's agent stays so; this folder's own leaves nothing to say.
    const unit = join(root, "user", ".config", "systemd", "user", "towerline-agent.service");
    const { log } = paths(home("other"));
    for (const [dir, said] of [
      [root, true],
      [home("other"), false],
    ] as const) {
      const text = systemd({ exec: async () => ({ code: 0, out: "", err: "" }), home: join(root, "user"), uid: 1 });
      mkdirSync(join(unit, ".."), { recursive: true });
      writeFileSync(unit, text.text(["towerline"], paths(dir).log, {}));
      const { err } = await joined(["y"], linux(false));
      expect(err.includes("keep `towerline agent` open here.")).toBe(said);
      expect(err).not.toContain(asked);
      expect(readFileSync(unit, "utf8").includes(log)).toBe(!said);
    }
  });
});

describe("a runner that leaves its router", () => {
  it("is busy, and isn't stopped, until what it ran for it has ended there", async () => {
    const p = paths(join(root, "runner"));
    mkdirSync(p.dir, { recursive: true });
    const address = "https://127.0.0.1:1";
    writeFileSync(p.router, JSON.stringify({ address, name: "mac", cert: makeCertificate().cert, key: "k" }));
    const told = Promise.withResolvers<void>();
    const network = new Network({
      paths: p,
      name: "phone",
      about: () => about,
      say: () => {},
      work: {
        next: async () => undefined,
        report: () => ({}) as never,
        bundle: () => undefined,
        removed: () => {},
        renamed: () => {},
        limited: () => [],
        told: () => {},
        jobsOf: () => [],
      },
      free: () => 1,
      push: () => false,
      pushed: undefined as never,
      worker: () => ({ jobs: [], weight: 0, weightOver: 0, take: () => {}, stop: () => told.promise }),
      asking: () => asksNone,
    });
    await network.follow({ router: address });
    expect(network.busy).toBe(false);
    const left = network.follow({});
    expect(network.busy).toBe(true);
    const stopped = network.stop().then(() => "stopped");
    expect(await Promise.race([stopped, Bun.sleep(50).then(() => "waits")])).toBe("waits");
    told.resolve();
    expect(await stopped).toBe("stopped");
    await left;
    expect(network.busy).toBe(false);
  });
});

describe("a runner's asks", () => {
  it("say what it heard last, also labels that it doesn't take: its router says it until it does", async () => {
    const says: unknown[] = [[], ["gpu"], ["macos"]];
    const heard: unknown[] = [];
    const rests: unknown[] = [];
    const held = Promise.withResolvers<void>();
    const { cert, key } = makeCertificate();
    const mac = Bun.serve({
      ...{ hostname: "127.0.0.1", port: 0, tls: { cert, key } },
      fetch: async (req) => {
        const asked = (await req.json()) as { labels?: unknown; paused?: unknown };
        heard.push(asked.labels ?? "none");
        rests.push(asked.paused ?? "none");
        if (says.length === 0) await held.promise;
        const paused = says.length === 2 ? { paused: true } : {};
        const answer = { name: "phone", router: { name: "mac", about }, mayPush: false, ...paused };
        return Response.json({ ...answer, labels: says.shift() });
      },
    });
    const its: RouterFile = { address: `https://127.0.0.1:${mac.port}`, name: "phone", cert, key: "c".repeat(64) };
    const work = { ask: () => ({ free: 1, jobs: [] }), take: () => {} };
    const link = new Link({ router: its, about: () => about, say: () => {}, work, retryMs: 10 });
    try {
      await until("it to have heard them all", () => heard.length === 4);
      expect([heard, its.labels]).toEqual([["none", [], ["gpu"], ["macos"]], ["gpu"]]);
      expect(rests).toEqual(["none", false, true, false]);
    } finally {
      await link.stop();
      held.resolve();
      await mac.stop(true);
    }
  });
});

describe("a runner that asks its router's standby too", () => {
  it("says what it heard of it last, also what it can't take, and keeps it while its router says nothing else", async () => {
    const its = { address: "https://standby.example", machine: "a".repeat(32), key: "b".repeat(64), repositories: [] };
    const one = { id: "1".repeat(32), ...its };
    const other = { id: "2".repeat(32), ...its };
    const says = [
      { standby: one },
      { lent: true },
      { standby: { id: "new" } },
      { standby: other },
      { standby: null },
      {},
    ];
    const heard: unknown[] = [];
    let held = Promise.withResolvers<void>();
    const { cert, key } = makeCertificate();
    const mac = Bun.serve({
      ...{ hostname: "127.0.0.1", port: 0, tls: { cert, key } },
      fetch: async (req) => {
        const asked = (await req.json()) as { standby?: unknown; lent?: unknown };
        heard.push([asked.standby, asked.lent]);
        if (says.length === 0) await held.promise;
        const answer = { name: "phone", router: { name: "mac", about }, mayPush: false, labels: [] };
        return Response.json({ ...answer, ...says.shift() });
      },
    });
    const router: RouterFile = { address: `https://127.0.0.1:${mac.port}`, name: "phone", cert, key: "c".repeat(64) };
    const kept: unknown[] = [];
    let asks = true;
    const link = new Link({
      ...{ router, about: () => about, say: () => {}, work: { ask: () => ({ free: 1, jobs: [] }), take: () => {} } },
      ...{ retryMs: 10, asksStandby: () => asks, kept: ({ standby }) => void kept.push(standby?.id) },
    });
    try {
      await until("it to have heard them all", () => heard.length === 7);
      expect(heard).toEqual([
        ...[
          ["", false],
          [one.id, false],
          [one.id, true],
          ["new", false],
          [other.id, false],
        ],
        ...[
          ["", false],
          ["", false],
        ],
      ]);
      // The first is as it joined (its labels); each other is a change of this.
      expect(kept).toEqual([one.id, undefined, other.id, undefined]);
      // With its setting off it says nothing of it, and forgets what it had.
      says.push({ standby: one }, {}, {});
      held.resolve();
      await until("it to have it again", () => router.standby?.id === one.id && says.length === 0);
      held = Promise.withResolvers();
      asks = false;
      says.push({}, {});
      link.changed();
      // At once, also while its router doesn't answer: a key that is for nothing isn't kept.
      expect([router.standby, kept.at(-1)]).toEqual([undefined, undefined]);
      await until("its router to hear so", () => says.length === 0 && heard.at(-1)?.toString() === ",");
      expect(router.standby).toBeUndefined();
    } finally {
      held.resolve();
      await link.stop();
      await mac.stop(true);
    }
  });
});

describe("a machine that may host its router's standby", () => {
  it("says at each ask what it hosts, and hosts what its router says: nothing once that one doesn't know it", async () => {
    const hash = "a".repeat(64);
    const says: (object | undefined)[] = [
      ...[{}, { host: { hash } }, { host: { hash: "not one" } }, { host: 5 }, { host: null }, { host: { hash } }],
      undefined,
    ];
    const heard: unknown[] = [];
    const wanted: (string | undefined)[] = [];
    const over = Promise.withResolvers<void>();
    const { cert, key } = makeCertificate();
    const mac = Bun.serve({
      ...{ hostname: "127.0.0.1", port: 0, tls: { cert, key } },
      fetch: async (req) => {
        heard.push(((await req.json()) as { hosts?: unknown }).hosts);
        if (says.length === 0) await over.promise;
        const next = says.shift();
        if (next === undefined) return Response.json({ error: "no machine has this key" }, { status: 401 });
        return Response.json({ name: "phone", router: { name: "mac", about }, mayPush: false, labels: [], ...next });
      },
    });
    const router = { address: `https://127.0.0.1:${mac.port}`, name: "phone", cert, key: "c".repeat(64) };
    const its = { hash, cert: "", addresses: [] };
    const link = new Link({
      ...{ router, about: () => about, say: () => {}, work: { ask: () => ({ free: 1, jobs: [] }), take: () => {} } },
      retryMs: 10,
      hosting: {
        get said() {
          return wanted.at(-1) === undefined ? undefined : its;
        },
        wants: (of) => wanted.push(of),
      },
    });
    try {
      await until("it to have heard them all", () => heard.length === 8);
      // What isn't known as an answer changes nothing.
      expect(wanted).toEqual([hash, undefined, hash, undefined]);
      expect(heard).toEqual([null, null, its, its, its, null, its, null]);
    } finally {
      over.resolve();
      await link.stop();
      await mac.stop(true);
    }
  });

  it("hears that it is to host one until it says that it does, and stays one that may, as long as it does", async () => {
    const p = paths(home("mac"));
    mkdirSync(p.dir, { recursive: true });
    const hosted = new Hosted({ p, say: () => {}, changed: () => {} });
    let held = () => {};
    /** Hears that an ask is held. */
    let holds = (_: "held") => {};
    const told: string[] = [];
    const said: string[] = [];
    const address = `127.0.0.1:${await freePort()}`;
    const network = new Network({
      ...{ paths: p, name: "mac", about: () => about, say: (line: string) => said.push(line), hosted },
      addresses: async () => [],
      work: {
        next: (_: string, __: unknown, over?: AbortSignal) =>
          over &&
          new Promise<void>((done) => {
            held = done;
            over.addEventListener("abort", () => done());
            holds("held");
          }),
        ...{ report: () => ({}), bundle: () => undefined, removed: () => {}, renamed: () => {}, limited: () => [] },
        told: (name: string) => {
          told.push(name);
          held();
        },
      },
    } as never);
    try {
      await network.follow({ listen: address });
      const { code } = await network.add("phone");
      const { key, cert } = await joinWith(code, { ...about, version: VERSION });
      /** What an ask is answered, or `held` once it is: with `untilAnswered`, only what it is answered. */
      const asks = async (hosts?: unknown, its: Partial<About> = {}, untilAnswered = false) => {
        const cut = new AbortController();
        const isHeld = new Promise<"held">((resolve) => (holds = resolve));
        const answer = fetch(`https://${address}/runner/v1/next`, {
          ...{ method: "POST", headers: { authorization: `Bearer ${key}` }, signal: cut.signal },
          body: JSON.stringify({
            ...{ about: { ...about, version: VERSION, ...its }, free: 1, jobs: [], labels: [], wait: true, hosts },
          }),
          tls: { ca: cert, checkServerIdentity: () => undefined },
        }).then(async (res) => ((await res.json()) as { host?: unknown }).host);
        const first = await (untilAnswered ? answer : Promise.race([answer, isHeld]));
        cut.abort();
        await answer.catch(() => {});
        return first;
      };
      expect(() => network.host("tablet", true)).toThrow("no machine is called `tablet`");
      expect(() => network.host("phone", true)).toThrow("phone isn't connected now");
      expect([await asks(), await asks(null)]).toEqual(["held", "held"]);
      await asks(null, { version: "0.1.0" });
      expect(() => network.host("phone", true)).toThrow(
        `phone has Towerline 0.1.0, and this machine ${VERSION}: both are to have the same`,
      );
      await asks(null);
      network.change("phone", { projects: [] });
      expect(() => network.host("phone", true)).toThrow(
        "phone may run only some projects, and a standby hears of all: `towerline machines limit phone --off` first",
      );
      network.change("phone", { projects: null });

      const waits = asks(null, {}, true);
      await Bun.sleep(50);
      told.length = 0;
      network.host("Phone", true);
      expect(told).toEqual(["phone"]);
      const hash = hosted.wants(network.standbyId("phone"))?.hash;
      expect(await waits).toEqual({ hash });
      // The answer may have been lost: it is said until that machine says that it hosts for this router.
      expect(await asks(null)).toEqual({ hash });
      const none = { cert: "", addresses: [] };
      expect(await asks({ ...none, hash: "0".repeat(64) })).toEqual({ hash });
      // One from before this says nothing of it: it is told nothing, and holds as any other.
      expect(await asks()).toBe("held");
      expect(hosted.state?.why).toBe("its Towerline is from before this: upgrade it");
      expect(await asks({ ...none, hash, why: "its port is taken" })).toBe("held");
      expect(hosted.state?.why).toBe("its port is taken");
      const at = "https://10.0.0.7:7433";
      expect(await asks({ hash, cert, addresses: [at] })).toBe("held");
      expect(readStarter(p.starter)).toMatchObject({ address: at, machine: network.standbyId("phone") });

      // It is the same one under another name, and can't be left without the standby knowing.
      network.change("phone", { name: "pixel" } as never);
      expect(network.nameOf(hosted.state?.machine ?? "")).toBe("pixel");
      told.length = 0;
      network.tells();
      expect(told).toEqual(["pixel"]);
      const first = "`towerline router remove pixel` first";
      expect(() => network.remove("pixel")).toThrow(
        `pixel hosts this machine's standby, so it can't be removed: ${first}`,
      );
      expect(() => network.change("pixel", { projects: [] })).toThrow(`it can't be limited to some projects: ${first}`);
      network.host("pixel", false);
      expect([hosted.state, readStarter(p.starter)]).toEqual([undefined, undefined]);
      expect(await asks({ hash, cert, addresses: [at] })).toBeNull();
      expect(said.slice(-2)).toEqual([expect.stringContaining("called"), "pixel hosts this machine's standby no more"]);
      // Nor can all of them be removed: with another certificate here, that one hears nothing, and goes on with it by itself.
      network.host("pixel", true);
      await expect(network.removeAll()).rejects.toThrow(
        `pixel hosts this machine's standby, and would go on with it: ${first}`,
      );
      expect([network.machines().length, existsSync(p.host)]).toEqual([1, true]);
      network.host("pixel", false);
      // Heard a moment ago, but nothing since: it may have it still.
      expect(network.machines()[0]?.connected).toBe(true);
      expect(await network.removeAll()).toEqual({ removed: ["pixel"], away: ["pixel"] });
    } finally {
      await network.stop();
    }
  });

  it("hosts nothing once it leaves its router, or joins another, and asks the standby that it hosts", async () => {
    const p = paths(home("phone"));
    mkdirSync(p.dir, { recursive: true });
    const [one, other] = ["https://127.0.0.1:1", "https://127.0.0.1:2"];
    const joins = (address: string, key: string) =>
      writeFileSync(p.router, JSON.stringify({ address, name: "phone", cert: makeCertificate().cert, key }));
    let hash: string | undefined;
    /** The key by which the router that it hosts for knows it. */
    let by = "k";
    const wanted: unknown[] = [];
    let stopped = false;
    const starts = () =>
      new Network({
        ...{ paths: p, name: "phone", about: () => about, say: () => {}, retryMs: 60_000, free: () => 1 },
        worker: () => ({ jobs: [], weight: 0, weightOver: 0, take: () => {}, stop: async () => {} }),
        asking: () => asksNone,
        hosting: {
          get said() {
            return hash === undefined ? undefined : { hash, cert: "", addresses: [] };
          },
          isBy: (key: string) => (hash === undefined ? undefined : key === by),
          wants: (of: string | undefined) => {
            // An array that ends with another `undefined` is equal to one that doesn't, to a test.
            wanted.push(of ?? "nobody");
            hash = of;
          },
          stop: async () => void (stopped = true),
        },
      } as never);
    const network = starts();
    joins(one, "k");
    await network.follow({ router: one });
    expect(wanted).toEqual([]);
    hash = "a".repeat(64);
    // The same router at another setting is no other one.
    await network.follow({ router: one, labels: ["gpu"] });
    expect(wanted).toEqual([]);
    // Nor is it at another of its addresses, or while the file that says which one it is can't be read.
    joins(other, "k");
    await network.follow({ router: other });
    writeFileSync(p.router, "{");
    await network.follow({ router: other }, true);
    joins(other, "k");
    await network.follow({ router: other }, true);
    expect(wanted).toEqual([]);
    joins(one, "k2");
    await network.follow({ router: one });
    expect(wanted).toEqual(["nobody"]);
    // Another where that one was: it may say nothing of what is hosted here.
    [hash, by] = ["b".repeat(64), "k2"];
    joins(one, "k3");
    await network.follow({ router: one }, true);
    expect(wanted).toEqual(["nobody", "nobody"]);
    [hash, by] = ["b".repeat(64), "k3"];
    await network.follow({});
    expect(wanted).toEqual(["nobody", "nobody", "nobody"]);
    await network.stop();
    expect(stopped).toBe(true);
    // It joined another while no agent ran here: what it hosts is of the one before, by the first that is known of either.
    for (const [key, ends] of [
      ["k3", []],
      ["k4", ["nobody"]],
    ] as const) {
      [hash, by, wanted.length] = ["b".repeat(64), "k3", 0];
      joins(other, key);
      const next = starts();
      await next.follow({ router: other });
      expect(wanted).toEqual([...ends]);
      await next.stop();
    }
    // One with no standby to have hosts none.
    expect(() => network.host("tablet", true)).toThrow("this machine can have no standby");
  });
});

describe("a machine that has jobs of its router and of that one's standby", () => {
  it("asks that one only as its user and its router say, and counts both for its slots and as busy", async () => {
    const p = paths(join(root, "phone"));
    mkdirSync(p.dir, { recursive: true });
    const free: unknown[] = [];
    let says: object = {};
    const { cert, key } = makeCertificate();
    const mac = Bun.serve({
      ...{ hostname: "127.0.0.1", port: 0, tls: { cert, key } },
      fetch: async (req) => {
        free.push(((await req.json()) as { free: number }).free);
        await Bun.sleep(5);
        return Response.json({
          name: "phone",
          router: { name: "mac", about },
          mayPush: false,
          labels: ["gpu"],
          ...says,
        });
      },
    });
    const address = `https://127.0.0.1:${mac.port}`;
    const standby = {
      id: "1".repeat(32),
      address: "https://standby.example",
      machine: "a".repeat(32),
      key: "b".repeat(64),
    };
    const kept = { address, name: "phone", cert, key: "c".repeat(64), standby: { ...standby, repositories: [] } };
    writeFileSync(p.router, JSON.stringify(kept));
    const has = (jobs: string[], weight: number, weightOver: number) => ({
      ...{ jobs, weight, weightOver, take: () => {}, stop: async () => {} },
    });
    const work = has([], 2, 1);
    let its: AsksStandby | undefined;
    const said: string[] = [];
    const network = new Network({
      ...{ paths: p, name: "phone", about: () => about, say: (line: string) => said.push(line), retryMs: 10 },
      free: ({ weight, weightOver }: { weight: number; weightOver: number }) => 100 - 10 * weight - weightOver,
      worker: () => has([], 3, 4),
      asking: (options: AsksStandby) => {
        its = options;
        return { ...asksNone, work };
      },
    } as never);
    const left = async (now: boolean, answer: object) => {
      says = answer;
      await until(`it to be left to the standby: ${now}`, () => its?.isLeft() === now);
    };
    try {
      await network.follow({ router: address, standby: true });
      const isOn = () => its?.isOn?.({ ...standby, repositories: [] });
      // As it connects still, nothing is known of its router.
      expect([its?.isLeft(), its?.name(), its?.told()?.id]).toEqual([false, "phone", standby.id]);
      await left(true, { lent: true });
      expect([its?.free(), free.at(-1), its?.labels()]).toEqual([45, 45, ["gpu"]]);
      await left(false, { lent: true, paused: true });
      // Kept, for an agent that starts again while its router is away.
      await until("it to be kept", () => readRouter(p.router)?.paused === true);
      await left(true, { lent: true });
      await until("it to be over there too", () => readRouter(p.router)?.paused === undefined);
      await left(false, {});
      expect(network.busy).toBe(false);
      work.jobs.push("j1");
      expect(network.busy).toBe(true);
      work.jobs.length = 0;
      await mac.stop(true);
      await left(true, {});
      expect([its?.told()?.id, isOn()]).toEqual([standby.id, true]);
      // Its user has it ask none any more.
      await network.follow({ router: address });
      expect([its?.told(), isOn(), readRouter(p.router)?.standby]).toEqual([undefined, false, undefined]);
      // One whose router has it rest, and is away as its agent starts: it is left to nobody.
      await network.follow({});
      writeFileSync(p.router, JSON.stringify({ ...kept, paused: true }));
      said.length = 0;
      await network.follow({ router: address, standby: true });
      await until("it to know that its router is away", () => /not connected/.test(said.join()));
      expect([its?.told()?.id, its?.isLeft()]).toEqual([standby.id, false]);
    } finally {
      await network.stop();
      await mac.stop(true);
    }
  });
});

describe("a machine that hosts a standby, and wasn't told to ask one", () => {
  it("asks that one alone: not the one on Cloudflare that is in use while its own is put aside", async () => {
    const p = paths(join(root, "phone"));
    mkdirSync(p.dir, { recursive: true });
    const [{ cert, key }, its] = [makeCertificate(), makeCertificate()];
    const cloudflare = {
      ...{ id: "1".repeat(32), address: "https://standby.example", machine: "a".repeat(32), key: "b".repeat(64) },
      repositories: [],
    };
    const at = "https://10.0.0.7:7433";
    const own = { ...cloudflare, id: "2".repeat(32), address: at, addresses: [at], cert: its.cert };
    let standby: object | null = cloudflare;
    const heard: { standby?: unknown }[] = [];
    const mac = Bun.serve({
      ...{ hostname: "127.0.0.1", port: 0, tls: { cert, key } },
      fetch: async (req) => {
        heard.push((await req.json()) as { standby?: unknown });
        await Bun.sleep(5);
        return Response.json({ name: "phone", router: { name: "mac", about }, mayPush: false, labels: [], standby });
      },
    });
    const address = `https://127.0.0.1:${mac.port}`;
    writeFileSync(p.router, JSON.stringify({ address, name: "phone", cert, key: "c".repeat(64) }));
    let asks: AsksStandby | undefined;
    const hosting = { said: undefined as object | undefined, isBy: () => true, wants: () => {}, stop: async () => {} };
    const network = new Network({
      ...{ paths: p, name: "phone", about: () => about, say: () => {}, retryMs: 10, free: () => 1, hosting },
      worker: () => ({ jobs: [], weight: 0, weightOver: 0, take: () => {}, stop: async () => {} }),
      asking: (options: AsksStandby) => {
        asks = options;
        return asksNone;
      },
    } as never);
    // What it asks now, and whose jobs it runs: Cloudflare's, and those of the one that it hosts.
    const runs = () => [cloudflare, own].map((from) => asks?.isOn?.(from));
    const now = () => [asks?.told()?.id, ...runs(), network.asksStandby];
    const knows = (id: string | undefined) =>
      until(`it to be told of ${id}`, () => readRouter(p.router)?.standby?.id === id);
    try {
      await network.follow({ router: address });
      await until("it to be connected", () => heard.length > 1);
      expect([now(), heard.at(-1)?.standby]).toEqual([[undefined, false, false, false], undefined]);
      // It says which it heard of, so that it is told of another: whether that is its own is for this machine to see.
      hosting.said = { hash: "a".repeat(64), addresses: [], cert: "", why: "it is just beginning" };
      await knows(cloudflare.id);
      expect(now()).toEqual([undefined, false, false, false]);
      hosting.said = { hash: "a".repeat(64), addresses: [at], cert: its.cert };
      await until("it to say so", () => heard.at(-1)?.standby === cloudflare.id);
      expect(now()).toEqual([undefined, false, true, false]);
      standby = own;
      await knows(own.id);
      expect(now()).toEqual([own.id, false, true, true]);
      // Its router is back and has none in use (paused, or being removed): it waits for the jobs that this one's gave to end.
      standby = null;
      await knows(undefined);
      expect(now()).toEqual([undefined, false, true, true]);
      standby = cloudflare;
      await knows(cloudflare.id);
      expect(now()).toEqual([undefined, false, true, false]);
      // Its user says otherwise.
      await network.follow({ router: address, standby: true });
      expect(now()).toEqual([cloudflare.id, true, true, true]);
    } finally {
      await network.stop();
      await mac.stop(true);
    }
  });
});

describe("a router whose address changed", () => {
  it("says all that changed of one at once under its new name, to what gives it jobs", async () => {
    const p = paths(home("mac"));
    mkdirSync(p.dir, { recursive: true });
    const known = new Machines(p.machines);
    known.join(known.code("phone").code, about, "x");
    const heard: string[][] = [];
    const note =
      (what: string) =>
      (...names: string[]) =>
        void heard.push([what, ...names]);
    const network = new Network({
      paths: p,
      name: "mac",
      about: () => about,
      say: () => {},
      work: {
        next: async () => undefined,
        report: () => ({}) as never,
        bundle: () => undefined,
        removed: note("removed"),
        renamed: note("renamed"),
        limited: (name) => {
          note("limited")(name);
          return [{ project: "web", name: "e2e" }];
        },
        told: note("told"),
        jobsOf: () => [],
      },
      free: () => 1,
      push: () => false,
      pushed: undefined as never,
      worker: () => ({ jobs: [], weight: 0, weightOver: 0, take: () => {}, stop: async () => {} }),
      asking: () => asksNone,
    });
    await network.follow({});
    const all = { name: "pixel", projects: [], labels: ["db"], most: 1, paused: true };
    expect(network.change("phone", all)).toEqual({
      name: "phone",
      labels: [],
      running: [{ project: "web", name: "e2e" }],
    });
    expect(heard).toEqual([
      ["renamed", "phone", "pixel"],
      ["limited", "pixel"],
      ["told", "pixel"],
    ]);
    // What isn't changed is said to no one.
    network.change("pixel", { most: null });
    expect(heard.slice(3)).toEqual([["limited", "pixel"]]);
    expect(() => network.change("pixel", { ...all, name: "MAC" })).toThrow("`MAC` is this machine's own name");
    expect(heard).toHaveLength(4);
    await network.stop();
  });

  it("is found again by its runner on its networks, trusted by its certificate alone, and kept", async () => {
    const { address, line } = await router();
    const kept = await joinWith(line);
    const dead = `https://127.0.0.1:${await freePort()}`;
    const asked: [string, readonly number[]][] = [];
    const keeps: RouterFile[] = [];
    const said: string[] = [];
    const its = { ...kept, address: dead, addresses: [dead] };
    // The first answer leads to another machine, which isn't taken.
    const other = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: makeCertificate(), fetch: () => new Response() });
    let answers = [`127.0.0.1:${other.port}`];
    const link = new Link({
      router: its,
      about: () => about,
      say: (text) => said.push(text),
      work: { ask: () => ({ free: 1, jobs: [] }), take: () => {} },
      find: async (hash, ports) => {
        asked.push([hash, ports]);
        const found = answers;
        answers = [address];
        return found;
      },
      kept: (router) => keeps.push(structuredClone(router)),
      retryMs: 10,
    });
    try {
      await until("it to connect", () => link.state.connected);
      expect(asked[0]).toEqual([keyHash(kept.key), [Number(dead.split(":").at(-1))]]);
      expect(said).toContain(`found the router again at https://${address}`);
      // Kept, and then told by the router where it is: its address first, the one that is gone after.
      expect(keeps[0]?.addresses).toEqual([`https://${address}`, dead]);
      expect(its.addresses).toEqual([`https://${address}`, dead]);
      expect(said.join()).not.toContain(String(other.port));
    } finally {
      await link.stop();
      await other.stop(true);
    }
  });

  it("listens at its new home address only behind the same gateway, as `config set listen` would", async () => {
    const p = paths(home("mac"));
    mkdirSync(p.dir, { recursive: true });
    const port = await freePort();
    const said: string[] = [];
    const follows: string[] = [];
    let gateway: string | undefined = "a".repeat(64);
    const goneHosts = new Set<string>();
    const network = (addresses: string[], listenAgainMs = 60_000) =>
      new Network({
        paths: p,
        name: "mac",
        about: () => about,
        say: (text) => said.push(text),
        work: {
          next: async () => undefined,
          report: () => ({}) as never,
          bundle: () => undefined,
          removed: () => {},
          renamed: () => {},
          limited: () => [],
          told: () => {},
          jobsOf: () => [],
        },
        free: () => 1,
        push: () => false,
        pushed: undefined as never,
        worker: () => ({ jobs: [], weight: 0, weightOver: 0, take: () => {}, stop: async () => {} }),
        asking: () => asksNone,
        addresses: async () => addresses,
        gateway: async () => gateway,
        follow: async (listen) => {
          follows.push(listen);
        },
        gone: (host) => goneHosts.has(host),
        listenAgainMs,
      });
    // At home: it knows its network by its gateway, and keeps only a hash of it; once it knows the gateway, if not as
    // it began to listen.
    gateway = undefined;
    const atHome = network(["127.0.0.1", "100.64.1.2"], 50);
    await atHome.follow({ listen: `127.0.0.1:${port}` });
    await Bun.sleep(150);
    expect(readHome(p.home)).toBeUndefined();
    gateway = "a".repeat(64);
    await until("its home to be kept", () => readHome(p.home));
    expect(readHome(p.home)).toEqual({ address: "127.0.0.1", gateway: "a".repeat(64) });
    await atHome.stop();
    // Another network that gave it the same address isn't its home, unless it is told to listen there.
    gateway = "b".repeat(64);
    const cafe = network(["127.0.0.1"], 50);
    await cafe.follow({ listen: `127.0.0.1:${port}` });
    await Bun.sleep(100);
    expect(readHome(p.home)?.gateway).toBe("a".repeat(64));
    const chosen = `127.0.0.1:${await freePort()}`;
    await cafe.follow({ listen: chosen });
    await until("it to be its home", () => readHome(p.home)?.gateway === "b".repeat(64));
    // Told once: listening there again later, on yet another network, doesn't make that one its home.
    gateway = "c".repeat(64);
    const listened = () => said.filter((line) => line === `listening on ${chosen} for other machines`).length;
    goneHosts.add("127.0.0.1");
    await until("it to let it go", () => said.some((line) => line.startsWith(`can't listen on ${chosen}`)));
    goneHosts.delete("127.0.0.1");
    await until("it to listen there again", () => listened() === 2);
    await Bun.sleep(50);
    expect(readHome(p.home)?.gateway).toBe("b".repeat(64));
    // Told while its gateway couldn't be found: that network is its home once it is, but not another it goes to.
    gateway = undefined;
    await cafe.follow({ listen: `127.0.0.1:${port}` });
    await until("it to listen", () => said.at(-1) === `listening on 127.0.0.1:${port} for other machines`);
    const before = said.length;
    goneHosts.add("127.0.0.1");
    await until("it to let it go", () => said.slice(before).some((line) => line.startsWith("can't listen")));
    gateway = "d".repeat(64);
    goneHosts.delete("127.0.0.1");
    await until("it to listen there again", () => said.slice(before).some((line) => line.startsWith("listening")));
    await Bun.sleep(150);
    expect(readHome(p.home)?.gateway).toBe("b".repeat(64));
    gateway = undefined;
    await cafe.follow({ listen: chosen });
    await Bun.sleep(150);
    expect(readHome(p.home)?.gateway).toBe("b".repeat(64));
    gateway = "f".repeat(64);
    await until("its home to be where it was told", () => readHome(p.home)?.gateway === "f".repeat(64));
    // Nor when it listens again for another reason: all its machines removed.
    gateway = "e".repeat(64);
    const again = said.length;
    await cafe.removeAll();
    await until("it to listen there again", () => said.slice(again).some((line) => line.startsWith("listening")));
    await Bun.sleep(50);
    expect(readHome(p.home)?.gateway).toBe("f".repeat(64));
    await cafe.stop();
    gateway = "a".repeat(64);
    writeHome(p.home, { address: "127.0.0.1", gateway });
    // Its address goes while it listens there: it sees so, lets it go, and listens at its new one.
    const addresses = ["127.0.0.1"];
    const moving = network(addresses, 50);
    await moving.follow({ listen: `127.0.0.1:${port}` });
    await until("it to listen", () => said.at(-1) === `listening on 127.0.0.1:${port} for other machines`);
    goneHosts.add("127.0.0.1");
    addresses[0] = "192.0.2.80";
    await until("it to follow", () => follows.length === 1);
    expect(follows).toEqual([`192.0.2.80:${port}`]);
    expect(said.join("\n")).toContain(`can't listen on 127.0.0.1:${port} for other machines: this machine doesn't`);
    await moving.stop();
    follows.length = 0;
    // Its address there is gone: on the same network it follows, elsewhere it doesn't, nor for one it didn't find.
    const gone = "192.0.2.77";
    goneHosts.add(gone);
    writeHome(p.home, { address: gone, gateway: "a".repeat(64) });
    const tries = async (addresses: string[], listen: string, over = () => Bun.sleep(100)) => {
      const one = network(addresses);
      await one.follow({ listen });
      await over();
      await one.stop();
    };
    await tries(["100.64.1.2", "192.0.2.78"], `${gone}:${port},100.64.1.2:${port}`, async () => {
      await until("it to follow", () => follows.length > 0);
    });
    expect(follows).toEqual([`192.0.2.78:${port},100.64.1.2:${port}`]);
    expect(said).toContain(
      `this machine's address at home is 192.0.2.78 now, on the same network: it listens there instead of ${gone}`,
    );
    gateway = "b".repeat(64);
    await tries(["192.0.2.78"], `${gone}:${port}`);
    gateway = undefined;
    await tries(["192.0.2.78"], `${gone}:${port}`);
    gateway = "a".repeat(64);
    await tries(["192.0.2.78"], `192.0.2.79:${port}`);
    await tries([], `${gone}:${port}`);
    await tries(["192.0.2.78"], `${gone}:${port},192.0.2.78:${port}`);
    expect(follows).toHaveLength(1);
  });
});

describe("a router's address", () => {
  it("isn't needed for the rest: one taken is said, and tried again", async () => {
    const taken = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    machine("mac");
    const address = `127.0.0.1:${taken.port}`;
    expect((await towerline("mac", "config", "set", "listen", address)).code).toBe(0);
    const status = async () => (await towerline("mac", "agent", "status")).out;
    expect(await status()).toContain(`can't listen on ${address} now: `);
    expect((await towerline("mac", "machines", "add", "phone")).err).toContain(`can't listen on ${address} now`);
    await taken.stop(true);
    await until("it to listen", async () => (await status()).includes(`listening on ${address}`));
    // Nowhere again: a runner finds no one there.
    expect((await towerline("mac", "config", "unset", "listen")).out).toContain("listen: none (the default)\n");
    await expect(fetch(`https://${address}/runner/v1/next`)).rejects.toThrow();
  });

  it("serves runners only, with a key, over TLS", async () => {
    // An ask is held for longer than a test may take: it is answered by the removal alone.
    const { address, line } = await router(60_000);
    const { key, cert } = await joinWith(line);
    const ask = (path: string, body?: unknown, given: string | null = key, method = "POST") =>
      fetch(`https://${address}${path}`, {
        method,
        headers: given === null ? {} : { authorization: `Bearer ${given}` },
        ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
        tls: { ca: cert, checkServerIdentity: () => undefined },
      });
    const status = async (...args: Parameters<typeof ask>) => (await ask(...args)).status;
    // None of the agent's own paths, whatever the key.
    for (const path of ["/v1/agent", "/v1/jobs", "/v1/history?since=0", "/v1/config", "/v1/machines", "/"]) {
      expect(await status(path, {})).toBe(404);
    }
    expect(await status("/runner/v1/next", undefined, key, "GET")).toBe(405);
    expect(await status("/runner/v1/next", { about }, null)).toBe(401);
    expect(await status("/runner/v1/next", { about }, "0".repeat(64))).toBe(401);
    expect(await status("/runner/v1/next", "{")).toBe(400);
    expect(await status("/runner/v1/next", { about: {} })).toBe(400);
    expect(await status("/runner/v1/join", {}, null)).toBe(401);
    expect(await status("/runner/v1/next", { about, free: 1, jobs: [], wait: false })).toBe(200);
    expect(await status("/runner/v1/next", { about, wait: false })).toBe(400);
    await expect(fetch(`http://${address}/runner/v1/next`)).rejects.toThrow();
    // Removed while its ask waits: it isn't answered as one of the machines.
    const waiting = ask("/runner/v1/next", { about, free: 1, jobs: [] });
    await Bun.sleep(20);
    await towerline("mac", "machines", "remove", "phone");
    expect((await waiting).status).toBe(401);
  });

  it("tells a machine its labels, and that it is paused, again and again until it says that it heard, and holds its ask then", async () => {
    const { address, line } = await router(60_000);
    const { key, cert } = await joinWith(line);
    const asks = async (labels?: unknown, paused?: boolean) => {
      const over = new AbortController();
      const said = fetch(`https://${address}/runner/v1/next`, {
        ...{ method: "POST", headers: { authorization: `Bearer ${key}` }, signal: over.signal },
        body: JSON.stringify({ about, free: 1, jobs: [], ...(labels === undefined ? {} : { labels }), paused }),
        tls: { ca: cert, checkServerIdentity: () => undefined },
      }).then(async (res) => ((await res.json()) as { labels: string[] }).labels);
      const first = await Promise.race([said, Bun.sleep(300).then(() => "held")]);
      over.abort();
      await said.catch(() => {});
      return first;
    };
    expect(await asks([])).toBe("held");
    expect((await towerline("mac", "machines", "label", "phone", "gpu", "chrome")).code).toBe(0);
    // The first answer may have been lost.
    for (const heard of [[], [], ["gpu"], "chrome,gpu", null]) expect(await asks(heard)).toEqual(["chrome", "gpu"]);
    expect(await asks(["chrome", "gpu"])).toBe("held");
    // One from before labels says nothing of them.
    expect(await asks()).toBe("held");
    const has = ["chrome", "gpu"];
    for (const what of ["pause", "resume"]) {
      expect((await towerline("mac", "machines", what, "phone")).code).toBe(0);
      const isPaused = what === "pause";
      for (const _ of [1, 2]) expect(await asks(has, !isPaused)).toEqual(has);
      expect([await asks(has, isPaused), await asks(has)]).toEqual(["held", "held"]);
    }
  });

  it("hears nothing of a machine removed while what it says comes", async () => {
    const { address, line } = await router();
    const { key, cert } = await joinWith(line);
    const removed = Promise.withResolvers<void>();
    const body = new ReadableStream({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode('{"at": 0, '));
        await removed.promise;
        controller.enqueue(new TextEncoder().encode('"log": ""}'));
        controller.close();
      },
    });
    const said = fetch(`https://${address}/runner/v1/jobs/j1/report`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
      body,
      tls: { ca: cert, checkServerIdentity: () => undefined },
    });
    await Bun.sleep(50);
    await towerline("mac", "machines", "remove", "phone");
    // Its name is another machine's now.
    await joinWith(await added("phone"));
    removed.resolve();
    expect((await said).status).toBe(401);
  });

  it("says it failed, and no more, when it can't keep a machine", async () => {
    const { line } = await router();
    rmSync(home("mac"), { recursive: true });
    await expect(joinWith(line)).rejects.toThrow(/^the router refused: the router failed$/);
  });

  it("is said in the settings only as one that can be followed", () => {
    const p = paths(root);
    const set = (change: unknown) => changeConfig(p, change);
    expect(set({ listen: "192.168.1.10" }).config.listen).toBe("192.168.1.10:7433");
    expect(set({ listen: "[::1]:80" }).config.listen).toBe("[::1]:80");
    expect(set({ listen: "[fd7a::1], mac.local:1" }).config.listen).toBe("[fd7a::1]:7433,mac.local:1");
    // Not one that is every network's, or another to each program that reads it, nor one twice.
    const odd = [
      "0",
      "0:1",
      "0177.0.0.1",
      "127.1",
      "0x7f.0.0.0x1",
      "1.2.3.4.",
      "[1.2.3.4]:1",
      "[::1%en0]:1",
      "mac:1,mac:1",
      "mac:1,",
    ];
    for (const listen of ["", "a b:1", "mac:99999", 7433, ...odd])
      expect(() => set({ listen })).toThrow("`listen` is this");
    for (const router of ["http://mac:1", "https://mac", "https://mac:0"]) {
      expect(() => set({ router })).toThrow("`router` is the router's address");
    }
    expect(() => set({ router: "https://mac:1", slots: 0 })).toThrow("needs a slot");
    writeFileSync(p.config, '{"router": "https://mac:1", "listen": "mac:1"}');
    expect(() => readConfig(p)).toThrow("don't go together");
  });

  it("is joined only for a change that can be made, with the whole code", async () => {
    const p = paths(root);
    const never = () => Promise.reject(new Error("the line was used"));
    const code = codeText({ addresses: ["mac:7433"], fingerprint: "a".repeat(64), secret: "b".repeat(32) });
    const joins = (change: unknown) => joining(p, change, about, "phone", undefined, never);
    await expect(joins({ router: "https://mac:7433" })).rejects.toThrow("that isn't a code");
    await expect(joins({ router: `${code}2` })).rejects.toThrow("isn't whole");
    await expect(joins({ router: code, slots: 0 })).rejects.toThrow("needs a slot");
    const other = { slots: 2 };
    expect((await joins(other)).change).toBe(other);
  });

  it("isn't joined when a waiting job keeps the change from being made: the line is still good", async () => {
    const { line } = await router();
    const { queue } = machine("other");
    const slots = (n: string) => towerline("other", "config", "set", "slots", n);
    await slots("2");
    for (const name of ["runs", "waits"]) {
      queue.submit({ project: "p", name, command: ["true"], weight: 2, targets: ["local"] }, () => {});
    }
    const change = { router: line, slots: 1 };
    const res = await new AgentClient(paths(home("other")).socket).request("POST", "/v1/config", change);
    expect(res.status).toBe(409);
    expect((await list("mac")).machines).toHaveLength(1);
    expect((await towerline("other", "config", "set", "router", line)).code).toBe(0);
  });

  it("is this machine's on a network when it listens on all of them", async () => {
    let addresses = ["192.168.1.10", "100.64.1.2"];
    machine("mac", async () => addresses);
    const port = await freePort();
    await towerline("mac", "config", "set", "listen", `0.0.0.0:${port}`);
    expect(parseCode(await added("phone"))).toMatchObject({
      addresses: [`192.168.1.10:${port}`, `100.64.1.2:${port}`],
    });
    expect((await towerline("mac", "machines", "add", "MAC")).err).toContain("is this machine's own name");
    // However many there are, the code has as many as it is read with.
    addresses = Array.from({ length: 20 }, (_, i) => `192.168.1.${i + 1}`);
    expect(parseCode(await added("nas"))).toMatchObject({ addresses: { length: MOST_ADDRESSES } });
    // On no network, there is no code another machine could use.
    addresses = [];
    const none = await towerline("mac", "machines", "add", "other");
    expect({ code: none.code, out: none.out }).toEqual({ code: 1, out: "" });
    expect(none.err).toContain("couldn't find this machine's address");
  });

  it("is said to have no key when the file was written by hand", async () => {
    machine("mac");
    const p = paths(home("other"));
    await towerline("other", "config", "set", "slots", "1");
    writeFileSync(p.config, '{"router": "https://mac:7433"}');
    machine("other");
    expect((await towerline("other", "agent", "status")).out).toContain("this machine has no key for it: join it");
    expect((await list("other")).machines).toMatchObject([
      { name: "https://mac:7433", connected: false },
      { here: true },
    ]);
    expect(networkText({})).toEqual([]);
  });

  it("says how it is with its router's standby, for as long as that one is asked", () => {
    const text = (standby?: StandbyState) =>
      networkText({ router: { address: "https://mac:7433", connected: false, why: "gone", standby } } as never);
    const away = "not connected to the router at https://mac:7433: gone";
    const asks = "asks its router's standby for jobs meanwhile";
    expect(text()).toEqual([away]);
    expect(text({ asks: false, connected: false })).toEqual([away]);
    expect(text({ asks: true, connected: true })).toEqual([away, asks]);
    expect(text({ asks: true, connected: false })).toEqual([away, `${asks}: connecting`]);
    expect(text({ asks: true, connected: false, why: "none works now" })).toEqual([away, `${asks}: none works now`]);
  });
});

describe("this machine's address", () => {
  it("is the one the system sends from, never this machine's to itself, and none when it is on no network", async () => {
    const own = await ownAddress();
    expect(own === undefined || /^[0-9.]+$/.test(own)).toBe(true);
    expect(await ownAddress("127.0.0.1", {})).toBeUndefined();
    // An address of another kind, which this socket can't send to.
    expect(await ownAddress("::1", {})).toBeUndefined();
  });

  it("is Tailscale's too when it runs, and not an internet provider's in the same range", () => {
    const at = (...addresses: string[]) => addresses.map((address) => ({ address })) as never;
    const en0 = at("100.70.0.1", "fe80::1");
    expect(tailscaleAddress({ en0, utun4: at("fe80::2", "100.64.1.2", "fd7a:115c:a1e0::1") })).toBe("100.64.1.2");
    expect(tailscaleAddress({ en0, utun4: undefined })).toBeUndefined();
    expect(["100.64.0.1", "100.127.255.255"].every(inTailscale)).toBe(true);
    expect(["100.63.0.1", "100.128.0.1", "192.168.1.10", "100.64.1.2.example.com", "mac"].some(inTailscale)).toBe(
      false,
    );
  });

  it("is a card's, not that of a VPN that takes all traffic, and is found on a network with no way out", () => {
    const at = (address: string, internal = false) => [{ address, internal, family: "IPv4" }] as never;
    const lan = { lo0: at("127.0.0.1", true), bridge100: at("192.168.64.1"), en0: at("192.168.1.10") };
    const vpn = { ...lan, utun3: at("10.8.0.2") };
    expect(onNetwork("192.168.1.10", vpn)).toBe("192.168.1.10");
    expect(onNetwork("10.8.0.2", vpn)).toBe("192.168.1.10");
    expect(onNetwork(undefined, lan)).toBe("192.168.1.10");
    // The only one there is, whatever it is; and one a card gave itself, with no network, is none.
    expect(onNetwork("10.8.0.2", { utun3: at("10.8.0.2"), en0: at("169.254.7.7"), en1: undefined })).toBe("10.8.0.2");
    expect(onNetwork(undefined, { en0: at("169.254.7.7") })).toBeUndefined();
    // Any other the system sends from is right, whatever its interface is called.
    expect(onNetwork("192.168.1.20", { ...lan, br0: at("192.168.1.20") })).toBe("192.168.1.20");
  });

  it("is found by `config set listen`, which keeps the port and says what is next", async () => {
    const said = { out: "", err: "" };
    const listen = (name: string, address: string | undefined, ...args: string[]) => {
      Object.assign(said, { out: "", err: "" });
      const io = { out: (t: string) => (said.out += t), err: (t: string) => (said.err += t) };
      const addresses = async () => (address === undefined ? [] : [address]);
      return cli(["config", "set", "listen", ...args], io, system(name, { addresses }));
    };
    const next = "Next: `towerline machines add`, which says what to do on the other machine\n";
    // With no agent, it is for the next one.
    expect(await listen("mac", "192.168.1.10")).toBe(0);
    expect(said.out).toBe(
      `will listen on 192.168.1.10:7433 (found by itself) for your other machines, once the agent runs\n${next}`,
    );
    const port = await freePort();
    expect(await listen("mac", undefined, `127.0.0.1:${port}`)).toBe(0);
    machine("mac");
    expect(await listen("mac", "127.0.0.1")).toBe(0);
    expect(said.out).toBe(`listening on 127.0.0.1:${port} (found by itself) for your other machines\n${next}`);
    // Found on no network, nothing changes.
    expect(await listen("mac", undefined)).toBe(1);
    expect(said.err).toContain("couldn't find this machine's address: is it on a network?");
    expect(readConfig(paths(home("mac"))).listen).toBe(`127.0.0.1:${port}`);
    expect(await listen("mac", "127.0.0.1", "--json")).toBe(0);
    expect(JSON.parse(said.out)).toMatchObject({ schema: 1, listen: { value: `127.0.0.1:${port}` } });
    // One that moved says who must join again, and one this machine doesn't have says that, not that its port is in use.
    expect(await listen("mac", undefined, `127.0.0.1:${await freePort()}`)).toBe(0);
    expect(said.out).toEndWith(next);
    const line = await added("phone");
    expect((await towerline("other", "config", "set", "router", line)).code).toBe(0);
    expect(await listen("mac", undefined, "192.0.2.7:7433")).toBe(0);
    expect(said.out).toStartWith("can't listen on 192.0.2.7:7433 now, and tries again: this machine doesn't have that");
    expect(said.out).toMatch(/\nWhat joined at 127\.0\.0\.1:[0-9]+ alone has to join again \(phone: /);
    expect((await towerline("mac", "machines", "add", "third")).err).toContain(
      "can't listen on 192.0.2.7:7433 now: this machine doesn't have that address now (`towerline config set listen`",
    );
  });
});

describe("the dashboard", () => {
  it("has the machines, and sets where this one listens, from the agent that knows them", async () => {
    machine("mac");
    const { url } = /^(?<url>http:\S+)\n$/.exec((await towerline("mac", "dashboard", "--no-open")).out)?.groups as {
      url: string;
    };
    const [at, key] = url.split("/#key=") as [string, string];
    const headers = { authorization: `Bearer ${key}`, origin: at };
    expect(await (await fetch(`${at}/api/router`, { headers })).text()).toContain("<b>mac</b>");
    const listen = `127.0.0.1:${await freePort()}`;
    const set = await fetch(`${at}/api/settings`, { method: "POST", headers, body: JSON.stringify({ listen }) });
    expect(await set.text()).toContain(`Listening on ${listen} for other machines`);
    const no = await fetch(`${at}/api/settings`, { method: "POST", headers, body: '{"router": "https://mac:1"}' });
    expect(no.status).toBe(400);
    expect(await no.text()).toContain("isn't a code");
    // Its machines, as `towerline machines` changes them: added, waited for, edited, paused and removed.
    const change = async (path: string, body: unknown) => {
      const res = await fetch(`${at}/api/machines/${path}`, { method: "POST", headers, body: JSON.stringify(body) });
      return res.ok ? res.json() : `${res.status} ${await res.text()}`;
    };
    // An add asked for again, on this page or another, waits by name in the place of the one before.
    const before = (await change("add", {})) as { id: string };
    const { code, id } = (await change("add", { mayPush: true })) as { code: string; id: string };
    const page = async (of = id) => (await fetch(`${at}/api/router?join=${of}`, { headers })).text();
    expect(await page(before.id)).toContain("No machine may join by name now");
    expect(await page()).toContain(`towerline join mac:${listen.split(":")[1]}</code>`);
    // What it may run is kept as it is chosen, with nothing ticked yet too; and once it joined, for the machine itself.
    const web = "https://example.com/acme/web.git";
    expect(await page()).toContain('value="all" checked>');
    for (const only of [[web], [], null, [web]]) {
      expect(await change(`joins/${id}/limit`, { only })).toEqual({});
      expect(await page()).toContain(only === null ? 'value="all" checked>' : 'value="only" checked>');
    }
    expect(await page()).toContain(`value="${web}" checked>`);
    expect(await change(`joins/${"0".repeat(36)}/limit`, { only: null })).toBe(
      "409 this code is no longer good: add the machine again",
    );
    // None asks: it says nothing of a number.
    expect(await change(`joins/${id}`, { n: 1, number: "123456" })).toEqual({ right: null });
    await joinWith(code);
    expect(await page()).toContain("<b>phone joined.</b>");
    const mayRun = async () => (await list("mac")).machines[1]?.projects;
    expect(await mayRun()).toEqual([web]);
    expect(await change(`joins/${id}/limit`, { only: [] })).toEqual({});
    expect(await mayRun()).toEqual([]);
    expect(await change("edit", { name: "phone", only: [] })).toBe(
      "400 tick one project at least, or choose every one",
    );
    expect(await change("edit", { name: "phone", only: null })).toEqual({ waiting: [] });
    expect(await mayRun()).toBeNull();
    expect(await change(`joins/${id}`, { n: 1, number: null })).toEqual({ right: null });
    expect((await list("mac")).machines[1]?.mayPush).toBe(false);
    // All that is asked of one at once, or nothing of it; and this one too, but for what is the others' alone.
    const its = async (n: number) => {
      const { name, labels, most, projects, slots, paused } = (await list("mac")).machines[n] as MachineView;
      return { name, labels, most, projects, slots, paused };
    };
    const before1 = await its(1);
    expect(await change("edit", { name: "phone", to: "mac", labels: ["db"], most: 1, only: [web] })).toBe(
      "409 `mac` is this machine's own name",
    );
    expect(await its(1)).toEqual(before1);
    expect(await change("edit", { name: "phone", to: "pixel", labels: ["db"], most: 1, only: [web] })).toEqual({
      waiting: [],
    });
    expect(await its(1)).toEqual({ ...before1, name: "pixel", labels: ["db"], most: 1, projects: [web] });
    const own = await its(0);
    expect(await change("edit", { name: "mac", to: "pixel", labels: ["gpu"], most: 5 })).toBe(
      "409 there is a machine called `pixel` already: `towerline machines remove pixel` first",
    );
    expect(await change("edit", { name: "mac", labels: ["gpu"], only: null })).toBe(
      "409 `mac` is this machine itself: a limit is for one of the others",
    );
    expect(await its(0)).toEqual(own);
    expect(await change("edit", { name: "mac", labels: ["gpu"], most: 5 })).toEqual({ waiting: [] });
    expect(await its(0)).toEqual({ ...own, labels: ["gpu"], slots: 5 });
    expect(await change("pause", { name: "pixel", paused: true })).toEqual({ waiting: [] });
    expect((await its(1)).paused).toBe(true);
    expect(await change("pause", { name: "pixel", paused: false })).toEqual({ waiting: [] });
    expect((await its(1)).paused).toBe(false);
    expect(await change("remove", { name: "pixel" })).toEqual({});
    expect((await list("mac")).machines.map((m) => m.name)).toEqual(["mac"]);
  });
});

describe("towerline machines", () => {
  it("says how it is used, and what it can't do", async () => {
    machine("mac");
    for (const args of [
      ["list"],
      ["remove"],
      ["add", "--json"],
      ["add", "--all"],
      ["remove", "a", "b"],
      ["remove", "--all", "a"],
      ["rename", "a"],
      ["rename", "a", "b", "c"],
      ["limit"],
      ["limit", "a"],
      ["limit", "a", ""],
      ["limit", "a", "b", "--off"],
      ["limit", "a", "--json"],
      ["label"],
      ["label", "a"],
      ["label", "a", "b", "--off"],
      ["add", "a", "--only"],
      ["add", "--only", "--may-push"],
      ["add", "a", "--only", ""],
      ["limit", "--off"],
      ["slots", "a"],
      ["slots", "a", "two"],
      ["slots", "a", "-1"],
      ["slots", "a", "1", "--off"],
      ["pause"],
      ["pause", "--end"],
      ["pause", "a", "b"],
      ["pause", "a", "--end", "--end"],
      ["resume", "a", "--end"],
      ["constructor", "a"],
    ]) {
      const { code, err } = await towerline("mac", "machines", ...args);
      expect({ code, err }).toEqual({
        code: 2,
        err: "towerline machines: usage: towerline machines [--json] | machines add [name] [--may-push] [--only <project>]... | machines limit <name> <project>... | machines limit <name> --off | machines label <name> <label>... | machines label <name> --off | machines slots <name> <number> | machines slots <name> --off | machines pause <name> [--end] | machines resume <name> | machines rename <name> <new name> | machines remove <name> | machines remove --all\n",
      });
    }
    // A request that can't be read isn't one for a machine with no name.
    const { socket: unix } = paths(home("mac"));
    for (const body of ["{", "[]", "null", '"phone"', ""]) {
      const res = await fetch("http://agent/v1/machines", { unix, method: "POST", body });
      expect(res.status).toBe(400);
    }
    expect(readConfig(paths(home("mac"))).listen).toBeUndefined();
    const none = await towerline("mac", "machines", "remove", "phone");
    expect({ code: none.code, err: none.err }).toEqual({
      code: 1,
      err: "towerline machines: no machine is called `phone`\n",
    });
  });

  it("adds one though nothing listened yet, with what to do there and the command alone on stdout", async () => {
    const listen = `127.0.0.1:${await freePort()}`;
    machine("mac", async () => [listen]);
    const { code, out, err } = await towerline("mac", "machines", "add", "phone");
    expect(code).toBe(0);
    expect(out).toMatch(/^towerline join tl_[A-Za-z0-9]+\n$/);
    expect(err).toMatch(new RegExp(`^This machine now listens on ${listen} \\(found by itself; `));
    expect(err).toContain(
      `On phone, with git and Towerline ${VERSION} (https://towerline.dev/docs/quickstart), run this.\n`,
    );
    expect(err).toContain("It can read the code of the jobs it runs: add only a machine of yours.\n");
    expect(err).toContain("`towerline machines` says when it is connected.\n");
    expect(err).not.toContain("Waiting");
    expect(readConfig(paths(home("mac"))).listen).toBe(listen);
    // The next one finds it listening.
    expect((await towerline("mac", "machines", "add", "other")).err).toStartWith("On other, ");
  });

  it("renames one, which hears it and keeps it, and this one itself", async () => {
    const { line } = await router();
    const phone = machine("other");
    await towerline("other", "config", "set", "router", line);
    const its = async (name: string) => (await list(name)).machines.map((m) => `${m.name} ${m.connected}`);
    const both = (...names: string[]) =>
      until(`both to say ${names}`, async () =>
        [await its("mac"), await its("other")].every((said) => `${said}` === `${names.map((n) => `${n} true`)}`),
      );
    await both("mac", "phone");
    const rename = (...names: string[]) => towerline("mac", "machines", "rename", ...names);
    expect(await rename("phone", "pixel")).toEqual({ code: 0, out: "", err: "✓ phone is pixel now\n" });
    await both("mac", "pixel");
    await until("it to be kept", () => readRouter(paths(home("other")).router)?.name === "pixel");
    // Its agent starts again, and knows it before it hears it.
    await phone.stop();
    agents = agents.filter((agent) => agent !== phone);
    // A standby that it had before it joined this queue is said to be its own by that name too.
    const starter = { address: "http://127.0.0.1:9", key: "a".repeat(64), lent: 5 };
    writeFileSync(paths(home("other")).starter, JSON.stringify(starter));
    const again = machine("other", undefined, undefined, { branches: { self: ["false"], env: {} } });
    expect((await its("other"))[1]).toStartWith("pixel ");
    const says = async (path: string) => (await new AgentClient(again.socket).request("GET", path)).json();
    expect(((await says("/v1/agent")) as AgentInfo).standby?.of).toBe("pixel");
    // What it knows nothing of isn't said to be there: whoever asks more is answered by its router.
    expect(await says(`/v1/commits/${"a".repeat(40)}`)).toMatchObject({ router: null, pushed: false });
    // This machine's own name is a setting, its machines hear it, and it goes on listening.
    expect(await rename("mac", "desk")).toMatchObject({ code: 0, err: "✓ mac is desk now\n" });
    expect(readConfig(paths(home("mac"))).name).toBe("desk");
    await both("desk", "pixel");
    for (const [from, to, why] of [
      ["pixel", "DESK", "`DESK` is this machine's own name"],
      ["desk", "Pixel", "there is a machine called `Pixel` already"],
      ["desk", "a b", "a machine's name is 1 to 32 letters"],
      ["pixel", "Cloudflare", "no machine can be called `Cloudflare`"],
      ["mac", "x", "no machine is called `mac`"],
    ] as const) {
      const { code, err } = await rename(from, to);
      expect(code).toBe(1);
      expect(err).toStartWith(`towerline machines: ${why}`);
    }
    const there = await towerline("other", "machines", "rename", "pixel", "x");
    expect(there.err).toBe(
      "towerline machines: this machine runs jobs for desk, which names it: run `towerline machines rename` there\n",
    );
    const { socket: unix } = paths(home("mac"));
    const path = "http://agent/v1/machines/pixel/rename";
    expect((await fetch(path, { unix })).status).toBe(405);
    expect((await fetch(path, { unix, method: "POST", body: "{}" })).status).toBe(400);
  });

  it("is called otherwise than a machine it knows already, until it is given a name", async () => {
    // As an upgrade leaves it: a machine added before has the name this one's host gives it now.
    const known = new Machines(paths(home("mac")).machines);
    mkdirSync(home("mac"), { recursive: true });
    known.join(known.code("Mac").code, about, "x");
    // Nor as what a standby on Cloudflare is called, whatever it calls itself.
    expect(known.free("cloudflare")).toBe("cloudflare-2");
    machine("mac");
    const names = async () => (await list("mac")).machines.map((m) => m.name);
    expect(await names()).toEqual(["mac-2", "Mac"]);
    expect((await towerline("mac", "machines", "rename", "mac-2", "desk")).code).toBe(0);
    expect(await names()).toEqual(["desk", "Mac"]);
  });

  it("says that a new name couldn't be kept on the machine that has it", async () => {
    const { line } = await router();
    const said: string[] = [];
    const errors = console.error;
    console.error = (text: string) => void said.push(text);
    try {
      machine("other");
      await towerline("other", "config", "set", "router", line);
      await until("it to connect", async () => (await list("other")).machines[0]?.connected);
      chmodSync(home("other"), 0o500);
      await towerline("mac", "machines", "rename", "phone", "pixel");
      await until("it to be said", () => said.some((text) => text.includes("couldn't keep what the router said")));
    } finally {
      chmodSync(home("other"), 0o700);
      console.error = errors;
    }
  });

  it("removes one whatever it is called", async () => {
    await router();
    for (const name of ["joined", "remove", "machines"]) {
      await joinWith(await added(name));
      const { code, err } = await towerline("mac", "machines", "remove", name);
      expect({ code, err }).toEqual({ code: 0, err: `towerline machines: ${name} may connect no more\n` });
    }
    expect((await list("mac")).machines).toHaveLength(1);
  });

  it("asks for a restart of an agent from before codes", async () => {
    const p = paths(home("mac"));
    mkdirSync(p.dir, { recursive: true, mode: 0o700 });
    const { version, ...info } = { api: 1, version: "0.21.0", pid: process.pid, slots: 1, leaving: null };
    const before = Bun.serve({
      unix: p.socket,
      fetch: async (req) => {
        if (!req.url.endsWith("/v1/machines")) return Response.json({ ...info, version });
        const { name } = (await req.json()) as { name?: string };
        return name === undefined
          ? Response.json({ error: "`name` is a string" }, { status: 400 })
          : Response.json({ line: "https://…", until: 0, version });
      },
    });
    try {
      for (const args of [[], ["phone"]]) {
        const { code, out, err } = await towerline("mac", "machines", "add", ...args);
        expect({ code, out }).toEqual({ code: 1, out: "" });
        expect(err).toBe("towerline machines: the agent is from before this: `towerline agent restart`\n");
      }
    } finally {
      await before.stop(true);
    }
  });

  it("shows no code of an agent from before limits, which would let the machine run every project", async () => {
    const p = paths(home("mac"));
    mkdirSync(p.dir, { recursive: true, mode: 0o700 });
    const info = { api: 1, version: "0.22.0", pid: process.pid, slots: 1, leaving: null };
    const before = Bun.serve({
      unix: p.socket,
      fetch: (req) => {
        const { pathname } = new URL(req.url);
        if (pathname === "/v1/agent") return Response.json(info);
        if (pathname === "/v1/machines")
          return Response.json({ code: "tl_open", until: 0, id: "x", version: "0.22.0" });
        return Response.json({ error: `no such endpoint: ${req.method} ${pathname}` }, { status: 404 });
      },
    });
    try {
      for (const args of [
        ["add", "phone", "--only", "https://example.com/acme/web.git"],
        ["limit", "phone", "https://example.com/acme/web.git"],
        ["limit", "phone", "--off"],
      ]) {
        const said = await towerline("mac", "machines", ...args);
        const err = "towerline machines: the agent is from before this: `towerline agent restart`\n";
        expect(said).toEqual({ code: 1, out: "", err });
      }
    } finally {
      await before.stop(true);
    }
  });

  it("listens no more than before when one can't be added", async () => {
    const taken = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    let address: string | undefined;
    machine("mac", async () => (address === undefined ? [] : [address]));
    const fails = async (name: string, why: string) => {
      const { code, out, err } = await towerline("mac", "machines", "add", name);
      expect({ code, out }).toEqual({ code: 1, out: "" });
      expect(err).toContain(why);
      expect(readConfig(paths(home("mac"))).listen).toBeUndefined();
    };
    try {
      await fails("phone", "couldn't find this machine's address");
      address = `127.0.0.1:${taken.port}`;
      await fails("no good", "a machine's name is 1 to 32");
      await fails("mac", "is this machine's own name");
      await fails(
        "phone",
        `can't listen on ${address} now: another program has port ${taken.port} here (\`towerline config set listen 127.0.0.1:`,
      );
    } finally {
      await taken.stop(true);
    }
  });

  it("in a terminal, waits for the one it adds, and says when it joined and when it is connected", async () => {
    await router();
    const add = (name: string, now: () => number = Date.now) => {
      const said = { out: "", err: "", code: undefined as number | undefined };
      const io = { out: (t: string) => (said.out += t), err: (t: string) => (said.err += t) };
      const sys = system("mac", { terminal: () => true });
      const ended = machines(["add", name], io, sys, now, 5).then((code) => {
        said.code = code;
      });
      return { said, ended };
    };
    const line = (out: string) => (/^ {2}towerline join (tl_\S+)\n$/.exec(out) as RegExpExecArray)[1] as string;
    const one = add("one");
    await until("it to wait", () => one.said.err.includes("Waiting for one… (Ctrl-C stops waiting"));
    await towerline("one", "config", "set", "router", line(one.said.out));
    await until("it to have joined", () => one.said.err.includes("✓ one joined. Its agent isn't connected yet\n"));
    machine("one");
    await one.ended;
    expect(one.said.code).toBe(0);
    expect(one.said.err).toMatch(/✓ one is connected: (macos|linux) \S+, 1 job at a time\n$/);

    // One of another version is connected, and gets no job: which to upgrade is said.
    const old = add("old");
    await until("it to wait", () => old.said.err.includes("Waiting"));
    const asks = new Link({
      router: await joinWith(line(old.said.out), { ...about, version: "0.1.0" }),
      about: () => ({ ...about, version: "0.1.0", slots: 2 }),
      say: () => {},
      work: { ask: () => ({ free: 2, jobs: [] }), take: () => {} },
    });
    await old.ended;
    await asks.stop();
    expect(old.said.err).toEndWith(
      `✓ old is connected: linux arm64, 2 jobs at a time. It gets no job yet: upgrade it to ${VERSION}\n`,
    );

    const late = add("late", () => Date.now() + CODE_MS);
    await late.ended;
    expect(late.said).toMatchObject({ code: 1 });
    expect(late.said.err).toContain(
      "late didn't join within 15 minutes: `towerline machines add late` makes another code",
    );

    const gone = add("gone");
    await until("it to wait", () => gone.said.err.includes("Waiting"));
    await towerline("gone", "config", "set", "router", line(gone.said.out));
    await until("it to have joined", () => gone.said.err.includes("✓ gone joined"));
    await towerline("mac", "machines", "remove", "gone");
    await gone.ended;
    expect(gone.said.err).toEndWith("towerline machines: gone was removed\n");

    let later = 0;
    const idle = add("idle", () => Date.now() + later);
    await until("it to wait", () => idle.said.err.includes("Waiting"));
    await towerline("idle", "config", "set", "router", line(idle.said.out));
    await until("it to have joined", () => idle.said.err.includes("✓ idle joined"));
    later = CODE_MS;
    await idle.ended;
    expect(idle.said.err).toContain("idle joined, but no agent of its connected: run `towerline agent install` there");

    const stops = add("stops");
    await until("it to wait", () => stops.said.err.includes("Waiting"));
    await Promise.all(agents.map((agent) => agent.stop()));
    agents = [];
    await stops.ended;
    expect(stops.said.err).toContain("the agent stopped. If stops hadn't joined yet, its code is no longer good");
  });

  it("says at once when the other machine has another version, on both", async () => {
    const { line } = await router();
    const mine = { ...about, version: "0.1.0" };
    const kept = await joinWith(line, mine);
    expect(kept.router).toEqual({ name: "mac", version: VERSION });
    // The same file, as a router of a later version would leave it.
    const p = paths(home("other"));
    expect((await towerline("other", "config", "set", "router", await added("other"))).code).toBe(0);
    const view = configView(p);
    writeFileSync(p.router, JSON.stringify({ ...kept, router: { name: "mac", version: "999.0.0" } }));
    const text = joinedText({ ...view, slots: { ...view.slots, value: 0 } }, p, system("other"));
    expect(text).toStartWith("joined mac as phone: it takes no job (its `slots` are 0)\n");
    expect(text).toContain(
      `This machine has Towerline ${VERSION}, the router 999.0.0: it gets no job until you upgrade this one to 999.0.0\n`,
    );
    // One that upgrades itself has nothing for its user to do, but for a router that is the older one.
    const itself = { ...view, upgrade: { value: "router", set: true, running: null } };
    expect(joinedText(itself, p, system("other"))).toContain(
      `This machine has Towerline ${VERSION}: it upgrades itself to the router's, 999.0.0, and gets no job until then\n`,
    );
    writeFileSync(p.router, JSON.stringify({ ...kept, router: { name: "mac", version: "0.1.0" } }));
    expect(joinedText(itself, p, system("other"))).toContain("it gets no job until you upgrade the router to ");
    expect(olderOf("0.19.0", "0.18.0")).toBe("the router to 0.19.0");
  });
});
