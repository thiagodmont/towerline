import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, EXIT } from "../src/cli.ts";
import type { Ended, Job } from "../src/model.ts";
import { lends } from "../src/starterfile.ts";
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
          echo "over" | tee said.txt
      - uses: actions/upload-artifact@v4
        with: { name: said, path: said.txt }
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

/** How a command ended, when that isn't as it should be. */
async function code(computer: Computer, ...args: string[]): Promise<[number, string]> {
  let out = "";
  const sys = { ...realSystem(), env: { TOWERLINE_HOME: computer.p.dir }, terminal: () => false };
  return [await cli(args, { out: (t) => (out += t), err: (t) => (out += t) }, sys), out];
}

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

    // The pushes are taken back in the middle of it: it goes on there to its end, and who waits for it goes on too.
    const waits = code(mac, "wait", "--json", "--commit", commit);
    await until("the standby to be asked", () => pair.asked.some((asked) => asked.includes(commit)));
    await towerline(mac, "router", "take-back");
    await until("the pushes to be the router's", async () => (await mac.router()).takes);
    expect([named(mac, "ci/there")?.state, pair.host.container === undefined]).toEqual(["running", false]);
    opens();
    await until("it all to be here", () => pair.host.container === undefined && named(mac, "ci/build") !== undefined);
    expect(place.last(commit)).toEqual({ build: "success", there: "success", ...OWN });
    const [ended, said] = await waits;
    const view = said.split("\n").find((line) => line.startsWith("{")) ?? "null";
    expect([ended, JSON.parse(view), said]).toMatchObject([
      EXIT.ok,
      { result: "passed", router: null },
      expect.any(String),
    ]);
    // Here it is one of its own, as any that ran on this machine: listed once, with the files that it left here.
    const its = mac.jobs().filter(({ name }) => name === "ci/there");
    expect(its.map(({ given, state, target, remote }) => [given ?? "", state, target, remote]).sort()).toEqual([
      ["", "passed", "local", undefined],
      ["its standby", "passed", "local", undefined],
    ]);
    const { id } = its.find(({ given }) => given === undefined) as Job;
    expect(
      mac.agent.queue
        .history(0)
        .filter(({ name }) => name === "ci/there")
        .map((job) => job.id),
    ).toEqual([id]);
    const { job, files } = JSON.parse(await towerline(mac, "files", "--json", id));
    expect([job, files]).toEqual([id, [{ path: "said/said.txt", size: 5 }]]);
    // All of the commit is this machine's to say, though its standby gave it one of the jobs.
    expect(await towerline(mac, "wait", "--commit", commit, "--timeout", "30s")).toContain("passed: 3 jobs");
  }, 120_000);

  it("has what was done there now and then, though the pushes stay the standby's", async () => {
    const mac = await ready();
    // As if they had been lent for long: one break is an hour from the next.
    lends(mac.p.starter, 1, true);
    await until("the pushes to be the standby's", () => pair.standbys.length === 1);
    opens();
    const commit = place.push({ "x.txt": "1" });
    place.cloud.end((await place.started("ci/build")).id, passed("yes"));
    const its = () => mac.jobs().filter(({ given, commit: of }) => given === undefined && of === commit);
    await until("it to be here", () => its().length === 3);
    expect(its().map(({ name, state }) => [name, state])).toEqual(
      expect.arrayContaining([
        ["ci/build", "passed"],
        ["ci/there", "passed"],
        ["own/check", "passed"],
      ]),
    );
    // Nobody was away, so nothing is said to have been done meanwhile.
    expect(existsSync(mac.p.back)).toBe(false);
    await until("another standby to have them", () => pair.standbys.length === 2);
    const next = place.push({ "x.txt": "2" });
    const build = await until("its job on the cloud", () => place.cloud.started.find((job) => job.commit === next));
    place.cloud.end(build.id, passed("yes"));
    await until("it to have run there", () => named(pair.standbys[1], "ci/there")?.state === "passed");
    // Another of its jobs may run still, and each is said a moment after its end.
    const all = { build: "success", there: "success", ...OWN };
    await until("both to be said", () => [commit, next].every((one) => Bun.deepEquals(place.last(one), all)));
    const { takes, standby } = await mac.router();
    expect([takes, standby?.lent, standby?.brings]).toEqual([false, 1, false]);
    expect(await towerline(mac, "wait", "--commit", commit, "--timeout", "30s")).toContain("passed: 3 jobs");
  }, 120_000);

  it("shows what goes on there as it does its own, with the logs, and ends it", async () => {
    const mac = await ready();
    expect(await towerline(mac, "ls")).not.toContain("pushed from here");
    await towerline(mac, "router", "hand-over", "--keep-working");
    await until("the pushes to be the standby's", () => pair.standbys.length === 1);
    const commit = place.push({ "x.txt": "1" });
    place.cloud.end((await place.started("ci/build")).id, passed("yes"));
    // The list is asked for now and then: once all is as it stays for a while.
    await until("the rest to have ended", () =>
      ["own/check", "ci/build"].every((name) => named(pair.standbys[0], name)?.state === "passed"),
    );
    const lines = async () => (await towerline(mac, "ls")).split("\n");
    const has = (line: RegExp) => async () => (await lines()).some((one) => line.test(one));
    await until("it to be listed", has(/^ {2}running {2}web › ci\/there +j\w+ {2}for \d+ s on mac {2}main$/));
    expect(await lines()).toContain("pushed from here, on the router standby");
    const { pushed } = JSON.parse(await towerline(mac, "ls", "--json"));
    expect(pushed.jobs.map((job: { name: string; state: string }) => [job.name, job.state]).sort()).toEqual([
      ["ci/build", "passed"],
      ["ci/there", "running"],
      ["own/check", "passed"],
    ]);
    const { id } = named(pair.standbys[0], "ci/there") as Job;
    const status = await towerline(mac, "status", id);
    for (const line of [/^router +standby, which runs what is pushed from here$/m, /^started +\d+ s ago, on mac$/m])
      expect(status).toMatch(line);
    await until("its log to be there", async () =>
      (await towerline(mac, "logs", id)).includes(`at ${commit}, for local`),
    );
    expect(await towerline(mac, "logs", (named(pair.standbys[0], "own/check") as Job).id)).toContain(
      `checked ${commit}`,
    );
    expect(await code(mac, "logs", `${id.slice(0, -4)}none`)).toEqual([EXIT.error, expect.stringContaining("no job")]);

    expect(await towerline(mac, "cancel", id)).toContain(`canceled ${id}`);
    await until("it to have ended here", () => named(mac, "ci/there")?.state === "canceled");
    expect(place.last(commit)).toEqual({ build: "success", there: "error", ...OWN });
    // Everything of that commit has ended there: that is known here, with nothing taken back.
    const [ended, said] = await code(mac, "wait", "--commit", commit, "--timeout", "60s");
    expect(ended).toBe(EXIT.error);
    expect(said).toMatch(/^canceled +web › ci\/there/m);
    expect(said).toContain(`rerun --failed --commit ${commit}\` once its work is back here`);
    const [no, why] = await code(mac, "rerun", "--failed", "--commit", commit);
    expect([no, why.includes("none of its jobs is here")]).toEqual([EXIT.error, true]);
    expect((await mac.router()).takes).toBe(false);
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
