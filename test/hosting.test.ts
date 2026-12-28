import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Hosting, type HostingOptions, toldFirst } from "../src/hosting.ts";
import { programsOf } from "../src/programs.ts";
import type { Answer, Beat } from "../src/starter.ts";
import { hashOf } from "../src/starterapi.ts";
import { askStarter } from "../src/starterlink.ts";
import { VERSION } from "../src/version.ts";
import { Clock, hostsWith } from "./fixtures/hosts.ts";
import { PACE } from "./fixtures/pair.ts";
import { type Computer, Place } from "./fixtures/place.ts";
import { freePort } from "./port.ts";
import { until } from "./until.ts";

/*
 * A machine that hosts its router's standby (docs/plan/machine-host.md), on one computer: the starter, its server and the way to
 * it are the real ones, and so is the standby, a program of its own with its own runs. The code host doesn't answer.
 */

const KEY = "k".repeat(43);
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

/** The key that its router knows this machine by. */
const MINE = "m".repeat(43);

let place: Place;
let hosting: Hosting | undefined;
let hash: string;
let port: number;
let clock: Clock;
const said: string[] = [];
const refused: string[] = [];

beforeEach(async () => {
  place = new Place();
  clock = new Clock();
  hash = await hashOf(KEY);
  port = await freePort();
  said.length = 0;
  refused.length = 0;
});
afterEach(async () => {
  await hosting?.stop();
  hosting = undefined;
  await place.close();
  clock.stop();
});

const folder = () => join(place.root, "hosting");
const home = () => join(folder(), "home");

function hosts(options: Partial<HostingOptions> = {}): Hosting {
  hosting = new Hosting({
    ...{ folder: folder(), version: VERSION, ...hostsWith(place, clock, port) },
    say: (line) => said.push(line),
    strangers: { refused: (from, why) => refused.push(`${from}: ${why}`) },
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
  const [p, machine] = [place.laptop(), "ab".repeat(16)];
  writeFileSync(p.host, JSON.stringify({ schema: 1, machine, key: KEY }), { mode: 0o600 });
  writeFileSync(p.starter, JSON.stringify({ ...at(), key: KEY, machine }), { mode: 0o600 });
  return place.router(undefined, { starterTimes: { now: clock.now, pace: PACE } });
}

describe("a machine that hosts its router's standby", () => {
  it("does so for that router alone, from when it is wanted until it isn't", async () => {
    const its = hosts();
    expect([its.said, its.hash]).toEqual([undefined, undefined]);
    its.wants(hash, MINE);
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
    // Its router is the one that knows it by the same key: with another there is nobody to say that it is wanted no more.
    expect([again.isBy(MINE), again.isBy("n".repeat(43))]).toEqual([true, false]);
    await listens();
    expect(at().cert).toBe(cert);
    again.wants(hash, MINE);
    expect((await answers()).prepared).toMatchObject({ version: VERSION });
    // Another router's is another, which nothing of the one before is left for.
    const other = await hashOf("o".repeat(43));
    again.wants(other, MINE);
    await until("the other's", () => again.said?.hash === other && again.said.addresses.length === 1);
    expect([at().cert === cert, (await beats()).status]).toEqual([false, 404]);
    again.wants(undefined);
    await until("it to be over", () => !existsSync(folder()));
    expect([again.said, again.isBy(MINE)]).toEqual([undefined, undefined]);
    // Nor does what an agent that was killed left of one go on, as the next one starts.
    await again.stop();
    const env = { PATH: process.env.PATH, TOWERLINE_HOME: home() };
    const left = Bun.spawn([process.execPath, "-e", "await Bun.sleep(20_000)"], { env });
    await until("one that is left", () => programsOf(home()).length > 0);
    // Its folder isn't said to be for anyone: it was being made, or deleted.
    mkdirSync(home(), { recursive: true });
    hosts();
    expect(await left.exited).not.toBe(0);
    await until("its folder to go", () => !existsSync(folder()));
  });

  it("goes on saying each key of Celesto's that a standby had, also after another was given it with no router there", async () => {
    let celesto: string | undefined = "0123456789ab";
    const signIns = async () => ({ github: "token", clouds: {}, ...(celesto === undefined ? {} : { celesto }) });
    hosts({ signIns }).wants(hash, MINE);
    const says = (...keys: string[]) =>
      until("it to say them", () => Bun.deepEquals(hosting?.said?.celesto ?? [], keys));
    await says("0123456789ab");
    await hosting?.stop();
    celesto = "ba9876543210";
    hosts({ signIns });
    await says("0123456789ab", "ba9876543210");
    await hosting?.stop();
    celesto = undefined;
    hosts({ signIns });
    await says("0123456789ab", "ba9876543210");
    // For another router, none of them is.
    hosting?.wants(await hashOf("o".repeat(43)), MINE);
    await says();
  });

  it("keeps by which key each router knows this machine, also when another wants it before that one's has begun", async () => {
    const other = await hashOf("o".repeat(43));
    const kept: unknown[] = [];
    // Asked for as each begins.
    const signIns = async () => {
      const { hash, by } = JSON.parse(readFileSync(join(folder(), "hosting.json"), "utf8"));
      kept.push([hash, by]);
      return { github: "token", clouds: {} };
    };
    const its = hosts({ signIns });
    its.wants(hash, MINE);
    // It looks for what may run from that folder by then.
    await Bun.sleep(0);
    its.wants(other, "n".repeat(43));
    await until("the other's to begin", () => Object(kept.at(-1))[0] === other);
    expect(kept[0]).toEqual([hash, await hashOf(MINE)]);
    expect(kept.at(-1)).toEqual([other, await hashOf("n".repeat(43))]);
  });

  it("says why it can't, and does once it can", async () => {
    const other = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("") });
    let addresses = ["127.0.0.1"];
    let gone = false;
    const its = hosts({ addressesMs: 20, addresses: async () => addresses, gone: () => gone });
    its.wants(hash, MINE);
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
    again.wants(hash, MINE);
    again.wants(hash, MINE);
    await listens();
    await Bun.sleep(100);
    expect(said.filter((line) => line.startsWith("listening on"))).toHaveLength(1);
    expect([existsSync(join(folder(), "texts", "one")), (await beats()).status]).toEqual([true, 200]);
  });

  it("deletes nothing of what a standby did when it can't be read for whom that was, until none is wanted", async () => {
    mkdirSync(join(folder(), "texts"), { recursive: true });
    const [kept, one] = [join(folder(), "hosting.json"), join(folder(), "texts", "one")];
    writeFileSync(one, "1");
    for (const text of [
      "",
      `{"schema":2,"hash":"${hash}","by":"${hash}","sent":"s"}`,
      `{"schema":1,"hash":"${hash}","sent":"s"}`,
    ]) {
      writeFileSync(kept, text);
      const its = hosts();
      its.wants(hash, MINE);
      await until("why", () => its.said?.why?.includes("doesn't say for whom"));
      await its.stop();
      expect(existsSync(one)).toBe(true);
    }
    const its = hosts();
    its.wants(undefined);
    await until("it to go", () => !existsSync(folder()));
    expect(its.said).toBeUndefined();
    // And why it couldn't is nothing of the next one's.
    its.wants(hash, MINE);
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
    none.wants(hash, MINE);
    await until("why", () => none.said?.why?.includes("ENOTDIR"));
    await none.stop();
    let addresses = async () => ["127.0.0.1"];
    const its = hosts({ addressesMs: 20, addresses: () => addresses() });
    its.wants(hash, MINE);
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
    hosts().wants(hash, MINE);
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
    its.wants(hash, MINE);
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
