import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { httpApi } from "../src/githubtoken.ts";
import { MachineHost, type MachineHostOptions } from "../src/machinehost.ts";
import { programsOf } from "../src/programs.ts";
import { savedIn } from "../src/targets.ts";
import { until } from "./until.ts";

let root: string;
let host: MachineHost;
let now: number;
const said: string[] = [];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tl-host-")));
  now = 1_000_000;
  said.length = 0;
});
afterEach(async () => {
  await host.close();
  rmSync(root, { recursive: true, force: true });
});

/** A program that says the environment it was given, in place of an agent; `code`: what it does then. */
const program = (code = "await Bun.sleep(600_000)") => [
  ...[process.execPath, "-e"],
  `await Bun.write(process.env.TOWERLINE_HOME + "/env.json", JSON.stringify([process.argv.at(-1), process.env])); ${code}`,
];

function hosts(options: Partial<MachineHostOptions> = {}): MachineHost {
  host = new MachineHost({
    ...{ folder: root, sent: "s1", version: "1.0.0", self: program(), step: async () => {}, now: () => now },
    signIns: async () => ({ github: "gho_x", clouds: { CI_INSTABOX_KEY: "ibk_x" } }),
    say: (line) => said.push(line),
    ...options,
  });
  return host;
}

describe("a machine as a standby's host", () => {
  it("keeps each text whole, and those that are named alone", async () => {
    const its = hosts();
    expect(await its.read("state")).toBeUndefined();
    await its.write("state", "one");
    await its.write("state", "twó");
    await its.write("copy-0", "x");
    expect([await its.read("state"), readdirSync(join(root, "texts")).toSorted()]).toEqual([
      ...["twó", ["copy-0", "state"]],
    ]);
    await its.removeBut(["state"]);
    expect([await its.read("copy-0"), await its.read("state")]).toEqual([undefined, "twó"]);
    rmSync(join(root, "texts"), { recursive: true });
    await expect(its.write("state", "x")).rejects.toThrow("ENOENT");
    writeFileSync(join(root, "texts"), "");
    await expect(its.read("state")).rejects.toThrow("ENOTDIR");
  });

  it("does one step after the other, at the time asked last, and again when one couldn't even say why it failed", async () => {
    const steps: number[] = [];
    let runs = 0;
    let fails = false;
    const its = hosts({
      pace: 1000,
      step: async () => {
        expect(++runs).toBe(1);
        steps.push(now);
        await Bun.sleep(10);
        runs--;
        if (fails) throw new Error("no room on the disk");
      },
    });
    await its.wake(now + 60_000);
    await its.wake(now);
    await its.wake(now + 5000);
    await Bun.sleep(80);
    expect(steps).toEqual([1_000_000]);
    // Asked for while one goes on, it is done after it.
    void its.wake(now);
    await Bun.sleep(3);
    void its.wake(now);
    await until("both", () => steps.length === 3 && runs === 0);
    fails = true;
    void its.wake(now);
    await until("it to be tried again", () => steps.length >= 5);
    expect(said[0]).toBe("the standby that this machine hosts: no room on the disk");
    fails = false;
    await until("the last", () => runs === 0);
    await its.close();
    const { length } = steps;
    await its.wake(now);
    await Bun.sleep(20);
    expect(steps.length).toBe(length);
  });

  it("knows since when it is awake, and does what was due while it slept", async () => {
    let steps = 0;
    const its = hosts({ pace: 1000, step: async () => void steps++ });
    expect(its.awake()).toBe(1_000_000);
    now += 30_000;
    expect(its.awake()).toBe(1_000_000);
    await its.wake(now + 36_000_000);
    now += 36_000_000;
    // Its timer doesn't know that yet: a machine asleep counts no time.
    await until("the step", () => steps === 1);
    expect(its.awake()).toBe(37_030_000);
  });

  it("starts one of its own version alone, with its own sign-ins, and ends it with all that it started", async () => {
    const its = hosts();
    await expect(its.prepare("1.0.1")).rejects.toThrow("that machine has Towerline 1.0.0, and its router 1.0.1");
    await expect(its.start("1.0.1")).rejects.toThrow("both are to have the same");
    expect(existsSync(its.home)).toBe(false);
    await expect(its.run(["standby", "look"], "{}", 1000)).rejects.toThrow("its agent ended");
    process.env.TOWERLINE_TARGETS = "github";
    process.env.CI_BOAT_KEY = "of this machine's agent";
    try {
      await its.start("1.0.0");
      await its.serve();
    } finally {
      delete process.env.TOWERLINE_TARGETS;
      delete process.env.CI_BOAT_KEY;
    }
    const file = join(its.home, "env.json");
    await until("what it was given", () => existsSync(file) && readFileSync(file, "utf8") !== "");
    const [what, env] = JSON.parse(readFileSync(file, "utf8"));
    expect(what).toBe("agent");
    expect(env).toMatchObject({ TOWERLINE_HOME: its.home, TOWERLINE_NOTIFY: "0", GH_TOKEN: "gho_x" });
    expect(env).toMatchObject({ CI_INSTABOX_KEY: "ibk_x", HOME: process.env.HOME });
    expect([env.TOWERLINE_TARGETS, env.CI_BOAT_KEY]).toEqual([undefined, undefined]);
    expect(programsOf(its.home)).toHaveLength(1);
    await Promise.all([its.stop(), its.stop()]);
    expect([programsOf(its.home), existsSync(its.home)]).toEqual([[], false]);
  });

  it("has it use no other sign-in for a cloud whose key is saved there and can't be read", async () => {
    let lost: string[] = ["boat"];
    const its = hosts({ signIns: async () => ({ github: "gho_x", clouds: {}, lost }) });
    const env = { PATH: process.env.PATH };
    const key = async (name: string) => {
      await its.start("1.0.0");
      await its.serve();
      // As its agent reads them (`towerline agent`), with no Keychain.
      const { keyOf } = await savedIn({ env, version: "1.0.0", dir: its.home });
      return keyOf(name);
    };
    const [boat, instabox] = [await key("boat"), await key("instabox")];
    expect(() => boat.value).toThrow("the key saved here can't be read: ");
    expect(instabox.value).toBeUndefined();
    // Read again as the next one starts.
    lost = [];
    expect((await key("boat")).value).toBeUndefined();
    await its.stop();
  });

  it("says that one whose agent ended is over, and takes its folder away", async () => {
    const its = hosts({ self: program("process.exit(1)"), signIns: async () => ({ github: undefined, clouds: {} }) });
    await its.start("1.0.0");
    await its.serve();
    await until("its end", () => existsSync(join(its.home, "env.json")));
    await until("it to be known", () => programsOf(its.home).length === 0);
    await Bun.sleep(50);
    await expect(its.run(["standby", "look"], "{}", 1000)).rejects.toThrow("its agent ended");
    expect(existsSync(its.home)).toBe(false);
  });

  // The system's own programs don't say their environment on a Mac.
  it("starts none that it couldn't find again", async () => {
    const its = hosts({ programs: () => [] });
    await its.start("1.0.0");
    await expect(its.serve()).rejects.toThrow("doesn't say which programs run there");
  });

  it("tries its GitHub token for the repositories, and says so when it has none", async () => {
    const asked: string[] = [];
    const api = ((token: string) => ({
      request: async (method: string, path: string) => {
        asked.push(`${token} ${method} ${path.split("/").slice(3).join("/")}`);
        if (method === "POST") return { status: path.endsWith("dispatches") ? 403 : 422, body: "" };
        return { status: 200, body: '{"permissions":{"push":true}}' };
      },
      ready: async () => undefined,
    })) as unknown as typeof httpApi;
    const its = hosts({ api });
    const web = "https://github.com/acme/web.git";
    expect(await its.tries([web])).toEqual({ lacks: {} });
    expect(asked.every((line) => line.startsWith("gho_x "))).toBe(true);
    // It is to start workflows when its router has jobs on GitHub's machines.
    await its.write("router", JSON.stringify({ targets: ["instabox", "github"] }));
    expect((await its.tries([web])).lacks[web]).toContain("it may not start its workflows");
    await its.close();
    const none = hosts({ api, signIns: async () => ({ github: undefined, clouds: {} }) });
    expect((await none.tries([web])).lacks).toEqual({ [web]: "that machine isn't signed in to GitHub" });
  });
});
