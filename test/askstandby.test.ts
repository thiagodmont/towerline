import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentOptions } from "../src/agent.ts";
import { cli } from "../src/cli.ts";
import { readRouter } from "../src/link.ts";
import type { Ended, Job } from "../src/model.ts";
import type { StandsFor } from "../src/standby.ts";
import { realSystem } from "../src/system.ts";
import { PACE, Pair } from "./fixtures/pair.ts";
import type { Computer, Place } from "./fixtures/place.ts";
import { freePort } from "./port.ts";
import { until } from "./until.ts";

/*
 * A router, its standby and another of the user's machines, on one computer: the machine's jobs come through the starter while the
 * router is away, and it has their commits from the project's remote itself.
 */

const HERE = process.platform === "darwin" ? "macos-latest" : "ubuntu-latest";

/** What the machine does waits for the test's own word: a file. */
const files = (gate: string, more = "") => ({
  ".towerline/workflows/ci.yml": `
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    outputs: { word: "\${{ steps.x.outputs.word }}" }
    steps: [{ id: x, run: "true" }]
  there:
    needs: build
    runs-on: ${HERE}
    steps:
      - run: |
          echo "it said \${{ needs.build.outputs.word }}, at $(git rev-parse HEAD)"
          until [ -e '${gate}' ]; do sleep 0.02; done
          echo "over"
`,
  ".towerline/towerline.yml": `
defaults: { targets: [instabox] }
jobs:
  ci/there: { targets: [machine] }
sets: { all: [ci/build, ci/there] }
watch: { main: all }
${more}`,
});

const passed = (word: string): Ended => ({
  ...{ state: "passed", exitCode: 0 },
  result: { result: "success", outputs: { word } },
});

let pair: Pair;
let place: Place;
let gate: string;
let port: number;
let phone: Computer | undefined;
beforeEach(async () => {
  pair = new Pair({ standbyTimes: { holdMs: 300, thereMs: 1500 } });
  place = pair.place;
  gate = join(place.root, "gate");
  port = await freePort();
});
afterEach(() => pair.close());

const network = { addresses: async () => [], holdMs: 100, retryMs: 10, listenAgainMs: 20 };
async function towerline(computer: Computer, ...args: string[]): Promise<string> {
  let out = "";
  const sys = { ...realSystem(), env: { TOWERLINE_HOME: computer.p.dir }, terminal: () => false };
  const code = await cli(args, { out: (t) => (out += t), err: (t) => (out += t) }, sys);
  expect([code, code === 0 ? "" : out]).toEqual([0, ""]);
  return out;
}

const wakes = () => pair.wakes(undefined, { network });
const phoneIs = (options: Partial<AgentOptions> = {}) =>
  place.machine("phone", {
    ...{ network, standbyTimes: { pace: 100 }, workerTimes: { reportMs: 50 }, ...options },
  });

/** The router, and its phone, whose user has it ask the standby too; and the router's starter knows of both. */
async function both(its = files(gate)): Promise<Computer> {
  const head = place.push(its);
  const mac = wakes();
  phone = phoneIs();
  await towerline(mac, "config", "set", "listen", `127.0.0.1:${port}`);
  const code = /towerline join (tl_\S+)/.exec(await towerline(mac, "machines", "add", "phone"))?.[1] as string;
  await towerline(phone, "config", "set", "router", code);
  await towerline(phone, "config", "set", "standby", "on");
  await pair.knows(head);
  await until("the phone to know of the standby", () => readRouter(phone?.p.router as string)?.standby !== undefined);
  // Not that anyone does: the router itself asks too, what goes on there.
  await until("the starter to know that the phone asks", async () => {
    const said = JSON.parse((await pair.host.read("router")) ?? "{}") as Partial<StandsFor>;
    return said.machines?.some(({ asks }) => asks !== undefined);
  });
  return phone;
}

const named = (computer: Computer | undefined, name: string): Job | undefined =>
  computer?.jobs().findLast((job) => job.name === name);
const log = (job: Job | undefined) => (job?.log == null || !existsSync(job.log) ? "" : readFileSync(job.log, "utf8"));
const opens = () => writeFileSync(gate, "");

describe("a machine whose router is away", () => {
  it("runs what that one's standby gives it, by itself from its commit, and the router has it all once it is back", async () => {
    const phone = await both();
    await pair.sleeps();
    const commit = place.push({ "x.txt": "1" });
    const build = await place.started("ci/build");
    place.cloud.end(build.id, passed("yes"));
    await until("it to run on the phone", () => named(phone, "ci/there")?.state === "running");
    const there = named(phone, "ci/there") as Job;
    expect([there.commit, there.project, there.given]).toEqual([commit, "web", "mac"]);
    const standby = pair.standbys.at(-1);
    await until("its log to be there", () => log(named(standby, "ci/there")).includes(`it said yes, at ${commit}`));
    await until("where it runs to be kept", () => named(standby, "ci/there")?.remote?.id === "phone");
    expect(named(standby, "ci/there")).toMatchObject({ state: "running", target: "machine" });
    expect(place.last(commit)).toEqual({ build: "success", there: "pending" });

    // The router is back in the middle of it: the job is followed to its end there, and is that one's then.
    const mac = wakes();
    await until(
      "the phone to be connected again",
      () => pair.place.said.filter((line) => line.includes("connected to the router mac")).length > 1,
    );
    await until("the pushes to be the router's", async () => (await mac.router()).takes);
    expect(named(phone, "ci/there")?.state).toBe("running");
    expect(pair.host.container).toBeDefined();
    opens();
    await until("it all to be here", () => named(mac, "ci/there")?.state === "passed");
    expect(named(mac, "ci/there")).toMatchObject({ target: "machine", remote: { id: "phone" }, commit });
    expect(log(named(mac, "ci/there"))).toContain("\nover\n");
    expect(place.last(commit)).toEqual({ build: "success", there: "success" });
    await until("no container", () => pair.host.container === undefined);
    expect(phone.jobs().filter(({ name }) => name === "ci/there")).toHaveLength(1);
    await until("nothing of it to be left there", () => !existsSync(join(phone.p.standbyRuns, there.id)));
  }, 120_000);

  it("is waited for by a push that needs it, which goes on once it is there, also from another container", async () => {
    const phone = await both();
    await pair.sleeps();
    await phone.crash();
    const commit = place.push({ "x.txt": "1" });
    place.cloud.end((await place.started("ci/build")).id, passed("yes"));
    const waits = () => place.statuses.get(commit)?.get("there")?.description;
    await until("it to wait for the phone", () => waits() === "waiting for phone, which is away");
    await until("it to wait with no program", () => pair.standbys.at(-1)?.programs().length === 0);
    // The phone is on again.
    const again = phoneIs();
    await until("it to run on the phone", () => named(again, "ci/there")?.state === "running");
    await until("its log to be there", () => log(named(pair.standbys.at(-1), "ci/there")).includes("it said yes"));
    expect(pair.standbys).toHaveLength(1);
    await until("it to be kept that it runs there", async () =>
      (await pair.host.read("state"))?.includes('"running":1'),
    );

    // The container is another in the middle of it: the phone's job goes on, and its log is there from the start.
    await pair.standbys[0]?.crash();
    await until("another container", () => pair.standbys.length === 2);
    const standby = pair.standbys[1];
    await until("its log to be there too", () => log(named(standby, "ci/there")).includes("it said yes"));
    expect(named(standby, "ci/there")?.state).toBe("running");
    opens();
    await until("it to have passed", () => place.last(commit).there === "success");
    expect(log(named(standby, "ci/there"))).toContain("\nover\n");
    expect(
      again
        .jobs()
        .filter(({ name }) => name === "ci/there")
        .map(({ state }) => state),
    ).toEqual(["passed"]);
  }, 120_000);

  it("isn't given what it wouldn't take: that waits for the router, which gives it to the machine as ever", async () => {
    const phone = await both();
    await pair.sleeps();
    const commit = place.push({ "x.txt": "1" });
    // Not one plain word: a script would have it as it is.
    place.cloud.end((await place.started("ci/build")).id, passed("yes, twice"));
    const waits = () => place.statuses.get(commit)?.get("there")?.description;
    await until("it to wait for the router", () => waits() === "waiting for mac, which is away");
    await pair.said("connected to the standby");
    expect(named(phone, "ci/there")).toBeUndefined();
    opens();
    wakes();
    await until("it to run on the phone", () => place.last(commit).there === "success");
    expect(log(named(pair.router, "ci/there"))).toContain("it said yes, twice, at");
    expect(named(phone, "ci/there")).toMatchObject({ state: "passed", given: "mac" });
  }, 120_000);
});
