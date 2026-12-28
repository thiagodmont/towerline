import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cli } from "../src/cli.ts";
import { readRouter } from "../src/link.ts";
import { type Paths, paths } from "../src/paths.ts";
import { hashOf } from "../src/starterapi.ts";
import { keeps, readStarter } from "../src/starterfile.ts";
import { realSystem } from "../src/system.ts";
import { VERSION } from "../src/version.ts";
import { Clock, hostsWith } from "./fixtures/hosts.ts";
import { PACE } from "./fixtures/pair.ts";
import { type Computer, Place, REPO } from "./fixtures/place.ts";
import { Told } from "./fixtures/told.ts";
import { freePort } from "./port.ts";
import { until } from "./until.ts";

/*
 * A router whose standby is on another of its machines (docs/plan/machine-host.md › How it is asked for), as its user sets it up:
 * both agents, the way between them and the standby are the real ones, on one computer.
 */

const HERE = process.platform === "darwin" ? "macos-latest" : "ubuntu-latest";
/** One job runs on the user's own computer, and the other on another machine of theirs. */
const FILES = {
  ".towerline/workflows/ci.yml": `
on: push
jobs:
  mine: { runs-on: ${HERE}, steps: [{ run: "true" }] }
  there: { runs-on: ${HERE}, steps: [{ run: "true" }] }
`,
  ".towerline/towerline.yml": `
defaults: { targets: [local] }
jobs:
  ci/there: { targets: [machine] }
sets: { all: [ci/mine, ci/there] }
watch: { main: all }
`,
};
const KEY = "c".repeat(43);

let place: Place;
let clock: Clock;
let cloudflare: Told;
let listen: string;
let port: number;
beforeEach(async () => {
  place = new Place();
  clock = new Clock();
  cloudflare = new Told(await hashOf(KEY));
  cloudflare.answers = [{ turn: 1, prepared: { version: VERSION, sent: "s", keys: { lacks: {} } } }];
  [listen, port] = [`127.0.0.1:${await freePort()}`, await freePort()];
});
afterEach(async () => {
  await place.close();
  await cloudflare.server.stop(true);
  clock.stop();
});

/** An ask is held for longer than anything here is waited for: what a machine is to hear at once, it doesn't hear by its next. */
const quick = { addresses: async () => [], holdMs: 100_000, retryMs: 10, listenAgainMs: 20 };
const mac = (): Computer =>
  place.router(undefined, {
    network: { name: "mac", ...quick },
    ...{ starterTimes: { now: clock.now, pace: PACE }, changeTimes: { pollMs: 5 } },
  });
const phone = (): Computer =>
  place.machine("phone", {
    ...{ network: { name: "phone", ...quick }, hosting: hostsWith(place, clock, port) },
    ...{ standbyTimes: { pace: PACE }, workerTimes: { reportMs: 50 } },
  });

async function towerline(p: Paths, ...args: string[]) {
  let [out, err] = ["", ""];
  const sys = { ...realSystem(), env: { TOWERLINE_HOME: p.dir }, terminal: () => false };
  const code = await cli(args, { out: (t) => (out += t), err: (t) => (err += t) }, sys);
  return { code, out, err };
}
const at = () => readStarter(place.laptop().starter);
const hosting = () => paths(join(place.root, "phone")).hosting;

/** Both, once the phone has joined. */
async function joined(): Promise<{ router: Computer; machine: Computer }> {
  const [router, machine] = [mac(), phone()];
  expect((await towerline(router.p, "config", "set", "listen", listen)).code).toBe(0);
  const added = await towerline(router.p, "machines", "add", "phone");
  const code = /towerline join (tl_\S+)/.exec(added.out)?.[1] as string;
  expect((await towerline(machine.p, "config", "set", "router", code)).code).toBe(0);
  await until("the phone to be connected", () => router.agent && connected(router));
  return { router, machine };
}
const connected = async ({ p }: Computer) =>
  JSON.parse((await towerline(p, "machines", "--json")).out).machines.some(
    (its: { name: string; connected: boolean }) => its.name === "phone" && its.connected,
  );

describe("a router whose standby is on another of its machines", () => {
  it("has it there when its user asks, with nothing to do on that machine, and what is pushed while it is away runs", async () => {
    place.push(FILES);
    const { router, machine } = await joined();
    const added = await towerline(router.p, "router", "add", "phone", "--yes");
    expect(added.err).toContain("It hears the pushes of web\n");
    expect(added.err).toContain(`\n✓ phone hosts it, at https://127.0.0.1:${port}\n`);
    expect(added.err).toContain("\n✓ It is ready: ");
    expect(added.code).toBe(0);
    const status = (await towerline(router.p, "router")).out;
    expect(status).toContain(`\nstandby: ready, with Towerline ${VERSION}\n`);
    expect(status).toContain(`\nstarter: https://127.0.0.1:${port}, on phone, which answered `);
    expect(JSON.parse((await towerline(router.p, "router", "--json")).out)).toMatchObject({
      standby: { machine: "phone" },
      ...{ keys: null, places: [{ machine: "phone", inUse: true, isThere: true, why: null }] },
    });
    // Asked for again, it is what there is.
    expect((await towerline(router.p, "router", "add", "Phone", "--yes")).code).toBe(0);
    // It can't be left with a standby that hears less than all, or with none, unsaid.
    for (const args of [
      ["limit", "phone", REPO],
      ["remove", "phone"],
      ["remove", "--all"],
    ]) {
      const { code, err } = await towerline(router.p, "machines", ...args);
      expect([code, err]).toEqual([1, expect.stringContaining("`towerline router remove phone` first")]);
    }
    await until("the phone to ask it too", async () => {
      const { router: its } = JSON.parse((await towerline(machine.p, "agent", "status", "--json")).out).agent;
      return its.standby !== undefined;
    });
    // It hears of each change as that is made, and not with its next ask: this router may be away from the next moment on.
    const knows = () => readRouter(machine.p.router)?.standby !== undefined;
    for (const [its, does] of [
      ["pause", false],
      ["resume", true],
    ] as const) {
      expect((await towerline(router.p, "router", its)).code).toBe(0);
      await until(`the phone to hear of ${its}`, () => knows() === does);
    }

    await router.crash();
    const pushed = place.push({ "x.txt": "1" });
    await until("the phone to run its job", () =>
      machine.jobs().some((job) => job.commit === pushed && job.name === "ci/there" && job.state === "passed"),
    );
    const back = mac();
    // It takes 20 seconds here: what is asked of the standby is held for that long (`WAIT_MS`), at no faster clock.
    await until("both jobs to be here", () =>
      ["ci/mine", "ci/there"].every((name) =>
        back.jobs().some((job) => job.commit === pushed && job.name === name && job.state === "passed"),
      ),
    );
    await until("the standby to be over", () => !existsSync(join(hosting(), "home")));

    const removed = await towerline(back.p, "router", "remove", "phone");
    expect(removed).toMatchObject({ code: 0, err: expect.stringContaining("Nothing takes over while this machine") });
    expect(at()).toBeUndefined();
    await until("nothing of it to be left there", () => !existsSync(hosting()));
    expect((await towerline(back.p, "router")).out).toBe("pushes: this machine's\nstandby: none is set up\n");
    expect((await towerline(back.p, "machines", "remove", "phone")).code).toBe(0);
  });

  it("is on one of two places at a time, and changes over when its user says so", async () => {
    place.push(FILES);
    const { router, machine } = await joined();
    keeps(router.p.starter, { address: cloudflare.address, key: KEY });
    const use = (where: string) => towerline(router.p, "router", "use", where);
    expect((await use("phone")).err).toBe(
      "towerline router: no standby is set up on phone: `towerline router add phone` does\n",
    );
    const added = await towerline(router.p, "router", "add", "phone", "--yes");
    expect(added).toMatchObject({ code: 0, err: expect.stringContaining("is the one on Cloudflare still: ") });
    expect(at()).toMatchObject({ address: cloudflare.address, key: KEY, aside: { machine: expect.any(String) } });
    expect((await towerline(router.p, "router")).out).toContain(
      "\nalso set up: one on phone, which `towerline router use phone` changes over to\n",
    );
    // While its own is put aside, the phone asks none: its user never had it run jobs for the one on Cloudflare.
    const asks = async () => {
      const { machines } = JSON.parse((await towerline(router.p, "machines", "--json")).out);
      return machines.find((its: { name: string }) => its.name === "phone").standby === true;
    };
    const told = () => readRouter(machine.p.router)?.standby;
    await until("the phone to hear of the other", () => told() !== undefined && told()?.cert === undefined);
    await until("it to say that it asks none", async () => !(await asks()));
    const { router: its } = JSON.parse((await towerline(machine.p, "agent", "status", "--json")).out).agent;
    expect(its.standby).toBeUndefined();
    // Nothing starts there: it never heard of a router that was there.
    await Bun.sleep(300);
    expect(existsSync(join(hosting(), "home"))).toBe(false);

    const over = await use("phone");
    expect(over.err).toContain("✓ The standby is the one on phone now. The one on Cloudflare stays set up");
    expect(over).toMatchObject({ code: 0, err: expect.stringContaining("✓ It is ready: ") });
    // The one before heard that it stands in no more before the other was asked anything.
    expect(cloudflare.beats.at(-1)?.stand).toBe(false);
    expect(at()).toMatchObject({ paused: false, aside: { key: KEY } });
    const kept = JSON.parse(readFileSync(router.p.host, "utf8"));
    expect(at()?.machine).toBe(kept.machine);
    expect((await use("phone")).err).toBe("✓ The standby is the one on phone already\n");
    await until("the phone to ask its own", asks);

    // Neither what is handed over nor a pause is over unsaid.
    expect((await towerline(router.p, "router", "hand-over")).code).toBe(0);
    expect((await use("cloudflare")).err).toContain(
      "are handed over to the one on phone: `towerline router take-back`",
    );
    expect((await towerline(router.p, "router", "take-back")).code).toBe(0);
    expect((await towerline(router.p, "router", "pause")).code).toBe(0);
    expect((await use("cloudflare")).err).toContain("the standby is paused: `towerline router resume` first");
    expect((await towerline(router.p, "router", "resume")).code).toBe(0);

    // Without the machine, the one on Cloudflare is in use again.
    const removed = await towerline(router.p, "router", "remove", "phone");
    expect(removed).toMatchObject({ code: 0, err: expect.stringContaining("is the one on Cloudflare now") });
    expect(at()).toEqual({ address: cloudflare.address, key: KEY, paused: false });
    await until("nothing of it to be left there", () => !existsSync(hosting()));
  });
});
