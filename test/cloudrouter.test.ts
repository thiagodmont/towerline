import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, EXIT } from "../src/cli.ts";
import type { Ended, Job } from "../src/model.ts";
import { realSystem } from "../src/system.ts";
import { Pair } from "./fixtures/pair.ts";
import type { Computer, Place } from "./fixtures/place.ts";
import { until } from "./until.ts";

/*
 * A router whose standby routes for it (docs/plan/cloud-router.md), on one computer: the standby has its pushes, and what `local` is
 * there is the router itself, which asks it for jobs and has their commits itself.
 */

const HERE = process.platform === "darwin" ? "macos-latest" : "ubuntu-latest";

/** What the router's own machine does waits for the test's own word: a file. */
const files = (gate: string) => ({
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
          echo "it said \${{ needs.build.outputs.word }}, at $(git rev-parse HEAD), for $TOWERLINE_TARGET"
          until [ -e '${gate}' ]; do sleep 0.02; done
          echo "over"
`,
  ".towerline/towerline.yml": `
defaults: { targets: [instabox] }
jobs:
  ci/there: { targets: [local], locks: [phone] }
  own/check: { run: 'echo "checked $(git rev-parse HEAD)"', targets: [local] }
sets: { all: [ci/build, ci/there, own/check] }
watch: { main: all }
`,
});

const passed = (word: string): Ended => ({
  ...{ state: "passed", exitCode: 0 },
  result: { result: "success", outputs: { word } },
});

let pair: Pair;
let place: Place;
let gate: string;
beforeEach(() => {
  pair = new Pair({ standbyTimes: { holdMs: 300, thereMs: 1500 } });
  place = pair.place;
  gate = join(place.root, "gate");
});
afterEach(async () => {
  opens();
  opens("-own");
  await pair.close();
});

async function towerline(computer: Computer, ...args: string[]): Promise<string> {
  let out = "";
  const sys = { ...realSystem(), env: { TOWERLINE_HOME: computer.p.dir }, terminal: () => false };
  const code = await cli(args, { out: (t) => (out += t), err: (t) => (out += t) }, sys);
  expect([code, code === EXIT.ok ? "" : out]).toEqual([EXIT.ok, ""]);
  return out;
}

const named = (computer: Computer | undefined, name: string, state?: Job["state"]): Job | undefined =>
  computer?.jobs().findLast((job) => job.name === name && (state === undefined || job.state === state));
const log = (job: Job | undefined) => (job?.log == null || !existsSync(job.log) ? "" : readFileSync(job.log, "utf8"));
const OWN = { "towerline/own/check": "success" };
const opens = (which = "") => writeFileSync(`${gate}${which}`, "");

/** The router, which hears its project and has a standby that is ready. */
async function ready(): Promise<Computer> {
  const head = place.push(files(gate));
  const mac = pair.wakes(undefined, { standbyTimes: { pace: 100 }, workerTimes: { reportMs: 50 } });
  await pair.knows(head);
  await until("its standby to be ready", async () => (await towerline(mac, "router")).includes("standby: ready"));
  return mac;
}

describe("a router whose standby routes for it", () => {
  it("runs what is for itself, from its commits, and has it all once the pushes are its own again", async () => {
    const mac = await ready();
    await towerline(mac, "router", "hand-over", "--keep-working");
    await until("the pushes to be the standby's", () => pair.standbys.length === 1);
    const standby = pair.standbys[0];
    const commit = place.push({ "x.txt": "1" });
    place.cloud.end((await place.started("ci/build")).id, passed("yes"));
    await until("it to run on the router's own machine", () => named(mac, "ci/there")?.state === "running");
    const there = named(mac, "ci/there") as Job;
    expect([there.commit, there.project, there.given, there.locks]).toEqual([commit, "web", "its standby", ["phone"]]);
    const line = `it said yes, at ${commit}, for local`;
    await until("its log to be there", () => log(named(standby, "ci/there")).includes(line));
    expect(named(standby, "ci/there")).toMatchObject({ state: "running", target: "local", remote: { id: "mac" } });
    // A command that doesn't say what it runs on is the router's own too.
    await until("the command to have run", () => named(standby, "own/check")?.state === "passed");
    expect(log(named(standby, "own/check"))).toContain(`checked ${commit}`);
    expect(place.last(commit)).toEqual({ build: "success", there: "pending", ...OWN });
    // It was never said to run before the router had it.
    expect(place.posted).not.toContain("running on local");
    // By this machine's name, as whoever reads it is anywhere.
    expect(place.statuses.get(commit)?.get("there")?.description).toBe("running on mac");

    // The pushes are taken back in the middle of it: it goes on there to its end.
    await towerline(mac, "router", "take-back");
    await until("the pushes to be the router's", async () => (await mac.router()).takes);
    expect([named(mac, "ci/there")?.state, pair.host.container === undefined]).toEqual(["running", false]);
    opens();
    await until("it all to be here", () => pair.host.container === undefined && named(mac, "ci/build") !== undefined);
    expect(place.last(commit)).toEqual({ build: "success", there: "success", ...OWN });
    // Here it is one of its own, as any that ran on this machine.
    const its = mac.jobs().filter(({ name }) => name === "ci/there");
    expect(its.map(({ given, state, target, remote }) => [given ?? "", state, target, remote]).sort()).toEqual([
      ["", "passed", "local", undefined],
      ["its standby", "passed", "local", undefined],
    ]);
    // All of the commit is this machine's to say, though its standby gave it one of the jobs.
    expect(await towerline(mac, "wait", "--commit", commit, "--timeout", "30s")).toContain("passed: 3 jobs");
  }, 120_000);

  it("is given nothing until its user says that it goes on running jobs, and its own jobs hold the same locks", async () => {
    const mac = await ready();
    await towerline(mac, "router", "hand-over");
    await until("the pushes to be the standby's", () => pair.standbys.length === 1);
    const commit = place.push({ "x.txt": "1" });
    place.cloud.end((await place.started("ci/build")).id, passed("yes"));
    const there = () => place.statuses.get(commit)?.get("there")?.description;
    await until("it to wait for the router", () => there() === "waiting for mac, which is away");
    expect(mac.jobs().filter(({ given }) => given !== undefined)).toEqual([]);

    // One of the router's own has the lock that it needs, as it is said to go on.
    const own = towerline(
      mac,
      "run",
      "--lock",
      "phone",
      "--",
      "sh",
      "-c",
      `until [ -e '${gate}-own' ]; do sleep 0.02; done`,
    );
    await until("the other to run", () =>
      mac.jobs().some(({ locks, state }) => locks?.[0] === "phone" && state === "running"),
    );
    await towerline(mac, "router", "hand-over", "--keep-working");
    await until("it to be here", () => named(mac, "ci/there") !== undefined);
    expect(named(mac, "ci/there")).toMatchObject({ state: "queued", given: "its standby" });
    opens("-own");
    await own;
    const says = () => log(named(pair.standbys.at(-1), "ci/there")).includes(`it said yes, at ${commit}, for local`);
    await until("its log to be there", says);
    await until("it to be kept that it runs here", async () =>
      (await pair.host.read("state"))?.includes('"running":1'),
    );

    // The container is another in the middle of it: the job goes on here, and its log is there from the start.
    const count = pair.standbys.length;
    await pair.standbys.at(-1)?.crash();
    await until("another container", () => pair.standbys.length > count);
    await until("its log to be there too", says);
    expect(named(pair.standbys.at(-1), "ci/there")).toMatchObject({ state: "running", target: "local" });
    opens();
    await until("both to have passed", () => {
      const last = place.last(commit);
      return last.there === "success" && last["towerline/own/check"] === "success";
    });
    expect(
      mac
        .jobs()
        .filter(({ given }) => given !== undefined)
        .map(({ name }) => name)
        .sort(),
    ).toEqual(["ci/there", "own/check"]);
  }, 120_000);
});
