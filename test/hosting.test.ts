import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { httpApi } from "../src/githubtoken.ts";
import { Hosting, type HostingOptions, toldFirst } from "../src/hosting.ts";
import { programsOf } from "../src/programs.ts";
import type { Answer, Beat } from "../src/starter.ts";
import { hashOf } from "../src/starterapi.ts";
import { askStarter } from "../src/starterlink.ts";
import { VERSION } from "../src/version.ts";
import { PACE } from "./fixtures/pair.ts";
import { type Computer, Place } from "./fixtures/place.ts";
import { freePort } from "./port.ts";
import { until } from "./until.ts";

/*
 * A machine that hosts its router's standby (docs/plan/machine-host.md), on one computer: the starter, its server and the way to
 * it are the real ones, and so is the standby, a program of its own with its own runs. The code host doesn't answer.
 */

const KEY = "k".repeat(43);
const program = [
  ...[process.execPath, "--preload", join(import.meta.dir, "fixtures", "github.preload.ts")],
  join(import.meta.dir, "..", "src", "main.ts"),
];
const HERE = process.platform === "darwin" ? "macos-latest" : "ubuntu-latest";

/** What a push runs waits for the user's own computer. */
const FILES = {
  ".towerline/workflows/ci.yml": `
on: push
jobs:
  mine:
    runs-on: ${HERE}
    steps: [{ run: "echo ran" }]
`,
  ".towerline/towerline.yml": `
defaults: { targets: [local] }
sets: { all: [ci/mine] }
watch: { main: all }
`,
};

/** GitHub, as it answers a token that may do all of it. */
const github = (() => ({
  request: async (method: string, path: string) => {
    if (method === "POST") return { status: 422, body: "" };
    return { status: 200, body: path.startsWith("repos/") ? '{"permissions":{"push":true}}' : "{}" };
  },
  ready: async () => undefined,
})) as unknown as typeof httpApi;

let place: Place;
let hosting: Hosting | undefined;
let hash: string;
let port: number;
let time: { now: number; ticks: ReturnType<typeof setInterval> };
const said: string[] = [];
const refused: string[] = [];
const now = () => time.now;

beforeEach(async () => {
  place = new Place();
  mkdirSync(join(place.root, "bin"));
  writeFileSync(join(place.root, "bin", "instabox"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  hash = await hashOf(KEY);
  port = await freePort();
  said.length = 0;
  refused.length = 0;
  // It goes on only while this process does (`Pair`).
  let ticked = performance.now();
  const its = {
    now: 10_000_000,
    ticks: setInterval(() => {
      const at = performance.now();
      its.now += Math.min(at - ticked, 50) * PACE;
      ticked = at;
    }, 5),
  };
  time = its;
});
afterEach(async () => {
  await hosting?.stop();
  hosting = undefined;
  await place.close();
  clearInterval(time.ticks);
});

const folder = () => join(place.root, "hosting");
const home = () => join(folder(), "home");

function hosts(options: Partial<HostingOptions> = {}): Hosting {
  hosting = new Hosting({
    ...{ folder: folder(), version: VERSION, self: program, now, pace: PACE, api: github, port },
    signIns: async () => ({ github: "token", clouds: {} }),
    say: (line) => said.push(line),
    strangers: { refused: (from, why) => refused.push(`${from}: ${why}`) },
    addresses: async () => ["127.0.0.1"],
    // The project's address leads to the folder that stands for it, no cloud's program is there, and nothing else is reached.
    env: {
      ...{ GIT_CONFIG_SYSTEM: place.gitconfig, HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9" },
      PATH: `${join(place.root, "bin")}:${process.env.PATH}`,
    },
    ...options,
  });
  return hosting;
}

const at = () => {
  const { addresses, cert } = (hosting as Hosting).said as NonNullable<Hosting["said"]>;
  return { address: addresses[0] as string, cert, addresses };
};
/** One of its texts, or none. */
const text = (name: string) => {
  const file = join(folder(), "texts", name);
  return existsSync(file) ? readFileSync(file, "utf8") : "";
};
const listens = () => until("it to listen", () => hosting?.said?.addresses.length === 1);

/** What the router says to the starter there. */
async function beats(more: Partial<Beat> = {}, key = KEY): Promise<Response> {
  const beat: Beat = { schema: 1, version: VERSION, stand: true, standsFor: place.standsFor({}), ...more };
  return askStarter(at(), "/beat", {
    ...{ method: "POST", body: JSON.stringify(beat), signal: AbortSignal.timeout(5000) },
    headers: { authorization: `Bearer ${key}` },
  });
}
const answers = async (more?: Partial<Beat>) => (await beats(more)).json() as Promise<Answer>;

/** The user's computer, whose standby is there. */
function wakes(): Computer {
  writeFileSync(place.laptop().starter, JSON.stringify({ ...at(), key: KEY }), { mode: 0o600 });
  return place.router(undefined, { starterTimes: { now, pace: PACE } });
}

describe("a machine that hosts its router's standby", () => {
  it("does so for that router alone, from when it is wanted until it isn't", async () => {
    const its = hosts();
    expect([its.said, its.hash]).toEqual([undefined, undefined]);
    its.wants(hash);
    expect(its.said).toMatchObject({ hash, addresses: [], why: "it is just beginning" });
    await listens();
    expect(at().address).toBe(`https://127.0.0.1:${port}`);
    expect(await answers()).toMatchObject({ yours: true, round: 0 });
    const res = await beats({}, "x".repeat(43));
    expect([res.status, await res.text()]).toEqual([404, "not found\n"]);
    expect(refused).toEqual(["127.0.0.1: it has no key of the standby's that this machine hosts"]);
    // What it is for, and its certificate, are the same as this machine's agent starts again; its texts too.
    const { cert } = at();
    await its.stop();
    const again = hosts();
    expect(again.hash).toBe(hash);
    await listens();
    expect(at().cert).toBe(cert);
    again.wants(hash);
    expect((await answers()).prepared).toMatchObject({ version: VERSION });
    // Another router's is another, which nothing of the one before is left for.
    const other = await hashOf("o".repeat(43));
    again.wants(other);
    await until("the other's", () => again.said?.hash === other && again.said.addresses.length === 1);
    expect([at().cert === cert, (await beats()).status]).toEqual([false, 404]);
    again.wants(undefined);
    await until("it to be over", () => !existsSync(folder()));
    expect(again.said).toBeUndefined();
    // Nor does what an agent that was killed left of one go on, as the next one starts.
    await again.stop();
    const env = { PATH: process.env.PATH, TOWERLINE_HOME: home() };
    const left = Bun.spawn([process.execPath, "-e", "await Bun.sleep(20_000)"], { env });
    await until("one that is left", () => programsOf(home()).length > 0);
    hosts();
    expect(await left.exited).not.toBe(0);
  });

  it("says why it can't, and does once it can", async () => {
    const other = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("") });
    let addresses = ["127.0.0.1"];
    let gone = false;
    const its = hosts({ addressesMs: 20, addresses: async () => addresses, gone: () => gone });
    its.wants(hash);
    await until("why", () => its.said?.why?.startsWith(`another program has port ${port} there`));
    addresses = [];
    await until("that it is on no network", () => its.said?.why === "it is on no network now");
    await other.stop(true);
    addresses = ["127.0.0.1"];
    await listens();
    await until("no reason more", () => its.said?.why === undefined);
    // On another network, it listens there no more.
    const before = at();
    [addresses, gone] = [[], true];
    await until("its address to go", () => its.said?.addresses.length === 0);
    await expect(askStarter(before, "/beat", { signal: AbortSignal.timeout(5000) })).rejects.toThrow();
    [addresses, gone] = [["127.0.0.1"], false];
    await listens();
    await its.stop();
    // Its certificate can't be read: nothing of what it keeps is lost for that.
    const file = join(folder(), "certificate.pem");
    const kept = readFileSync(file);
    writeFileSync(file, "x");
    const again = hosts();
    await until("that", () => again.said?.why?.includes("isn't this machine's certificate any more"));
    expect(said.at(-1)).toContain("can't host its router's standby");
    writeFileSync(file, kept);
    writeFileSync(join(folder(), "texts", "one"), "1");
    said.length = 0;
    // Its router says so with each answer: it begins once.
    again.wants(hash);
    again.wants(hash);
    await listens();
    await Bun.sleep(100);
    expect(said.filter((line) => line.startsWith("listening on"))).toHaveLength(1);
    expect([existsSync(join(folder(), "texts", "one")), (await beats()).status]).toEqual([true, 200]);
  });

  it("deletes nothing of what a standby did when it can't be read for whom that was, until none is wanted", async () => {
    mkdirSync(join(folder(), "texts"), { recursive: true });
    const [kept, one] = [join(folder(), "hosting.json"), join(folder(), "texts", "one")];
    writeFileSync(one, "1");
    for (const text of ["", `{"schema":2,"hash":"${hash}","sent":"s"}`]) {
      writeFileSync(kept, text);
      const its = hosts();
      its.wants(hash);
      await until("why", () => its.said?.why?.includes("doesn't say for whom"));
      await its.stop();
      expect(existsSync(one)).toBe(true);
    }
    const its = hosts();
    its.wants(undefined);
    await until("it to go", () => !existsSync(folder()));
    expect(its.said).toBeUndefined();
    // And why it couldn't is nothing of the next one's.
    its.wants(hash);
    expect(its.said?.why).toBe("it is just beginning");
    await listens();
  });

  it("tells the addresses that it has now first, and no more than are taken", () => {
    const all = Array.from({ length: 9 }, (_, i) => `https://10.0.0.${i}:7433`);
    expect(toldFirst(["https://10.0.0.8:7433", "https://10.0.0.9:7433"], all)).toEqual([
      ...["https://10.0.0.8:7433", ...all.slice(0, 7)],
    ]);
  });

  it("fails alone, and says so, where its folder can't be written or its addresses can't be known", async () => {
    writeFileSync(join(place.root, "a file"), "");
    const none = hosts({ folder: join(place.root, "a file", "hosting") });
    none.wants(hash);
    await until("why", () => none.said?.why?.includes("ENOTDIR"));
    await none.stop();
    let addresses = async () => ["127.0.0.1"];
    const its = hosts({ addressesMs: 20, addresses: () => addresses() });
    its.wants(hash);
    await listens();
    expect((await beats()).status).toBe(200);
    rmSync(join(folder(), "texts"), { recursive: true });
    writeFileSync(join(folder(), "texts"), "");
    const res = await beats();
    expect([res.status, await res.text()]).toEqual([500, "the standby's starter failed\n"]);
    addresses = () => Promise.reject(new Error("no networks are said"));
    await until("that too", () => its.said?.why === "no networks are said");
  });

  it("starts one while its router is away, whose programs are its own, and gives back what it did", async () => {
    hosts().wants(hash);
    await listens();
    const first = place.push(FILES);
    const router = wakes();
    await until("the starter to know its head", () => text("router").includes(first));
    await router.crash();
    const second = place.push({ "x.txt": "1" });
    const store = () => existsSync(join(home(), "state.db"));
    await until("the standby", store);
    const programs = programsOf(home());
    expect(programs.length).toBeGreaterThan(0);
    // It has the job, which waits for that computer: that says so as it is back, and has it from then on.
    await until("what it did to be kept", () => text("state").includes('"waiting":1'));
    const back = wakes();
    await until("the job to come home", () =>
      back.jobs().some((job) => job.commit === second && job.name === "ci/mine" && job.state === "passed"),
    );
    await until("it to be over", () => !existsSync(home()));
    expect(programsOf(home())).toEqual([]);
    expect(place.cloud.started).toEqual([]);
  });

  it("starts another when that one's agent ends, and none is left as this machine's stops", async () => {
    const its = hosts();
    its.wants(hash);
    await listens();
    await answers();
    await until("the standby", () => existsSync(join(home(), "agent.pid")));
    const agent = () => Number(readFileSync(join(home(), "agent.pid"), "utf8"));
    const first = agent();
    await until("it to be asked", async () => (await answers({ stand: true })).standby?.jobs !== undefined);
    process.kill(first, "SIGKILL");
    await until("another", () => existsSync(join(home(), "agent.pid")) && agent() !== first);
    await its.stop();
    expect([programsOf(home()), existsSync(home())]).toEqual([[], false]);
    // It goes on by itself as this machine's agent starts again, though its router is away.
    hosts();
    await until("the standby again", () => existsSync(join(home(), "agent.pid")));
  });
});
