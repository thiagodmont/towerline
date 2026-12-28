import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, startAgent } from "../src/agent.ts";
import { withoutGitEnv } from "../src/checkout.ts";
import { cli } from "../src/cli.ts";
import * as client from "../src/client.ts";
import { AgentClient } from "../src/client.ts";
import type { CodeHost, CommitStatus } from "../src/codehost.ts";
import { Coming } from "../src/coming.ts";
import { localAs } from "../src/jobs.ts";
import type { Looked } from "../src/look.ts";
import { handedBy, type Job, LocalTarget, type Placed, type Steps, systemsOf, type Target } from "../src/model.ts";
import { paths } from "../src/paths.ts";
import { statusOf } from "../src/report.ts";
import { MIN_FREE_BYTES, RUN_EXIT } from "../src/run.ts";
import { schedule } from "../src/scheduler.ts";
import { type Machine, machinesAway, parseStandsFor, readStandsFor, type StandsFor } from "../src/standby.ts";
import { realSystem, type StopSignal, type System } from "../src/system.ts";
import { estimates } from "../src/views.ts";
import { Keeper } from "./fixtures/keeper.ts";
import { LastingTarget } from "./fixtures/target.ts";
import { until } from "./until.ts";

const main = join(import.meta.dir, "..", "src", "main.ts");
const REMOTE = "https://github.com/acme/web.git";

const HERE = { system: systemsOf(process.platform)[0] as string, arch: process.arch as string };
/** The router is another kind of machine than the one the tests run on: what is planned by this one's shows. */
const THERE = { system: HERE.system === "macos" ? "linux" : "macos", arch: HERE.arch === "arm64" ? "x64" : "arm64" };
const router: Machine = { name: "mac", ...THERE, slots: 4, containers: true, labels: ["chrome"] };
const phone: Machine = { name: "phone", ...HERE, slots: 1, containers: false, labels: ["gpu"] };
const standsFor: StandsFor = {
  router,
  machines: [{ ...phone, projects: null }],
  targets: ["instabox"],
  repositories: [],
};

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "tl-home-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("whom a standby stands in for", () => {
  it("is what its folder says, read whole or not at all", () => {
    const file = paths(home).standby;
    expect(readStandsFor(file)).toBeUndefined();
    writeFileSync(file, JSON.stringify({ ...standsFor, router: { ...router, labels: ["chrome", "chrome"], more: 1 } }));
    expect(readStandsFor(file)).toEqual(standsFor);
    writeFileSync(file, "{");
    expect(() => readStandsFor(file)).toThrow("doesn't say whom this standby stands in for");
    writeFileSync(file, "{}");
    expect(() => readStandsFor(file)).toThrow("`router`: a machine is said as an object");
    rmSync(file);
    mkdirSync(file);
    expect(() => readStandsFor(file)).toThrow();
  });

  it("is refused, saying what is wrong", () => {
    const said = (its: object, machines: unknown = []) =>
      parseStandsFor({ ...standsFor, router: { ...router, ...its }, machines });
    for (const [its, why] of [
      [{ name: "a b" }, "`name`"],
      [{ system: "mac os" }, "`system`"],
      [{ arch: 1 }, "`arch`"],
      [{ slots: -1 }, "`slots`"],
      [{ containers: "yes" }, "`containers`"],
      [{ labels: ["macos"] }, "`macos` isn't a label"],
    ] as const) {
      expect(said(its)).toContain(why);
    }
    expect(parseStandsFor([])).toBe("it isn't an object");
    expect(said({}, "phone")).toContain("`machines` is a list");
    expect(said({}, new Array(101).fill(phone))).toContain("100 at most");
    expect(said({}, [{ ...phone, name: "" }])).toContain("`machines`: a machine's `name`");
    expect(said({}, [{ ...phone, projects: [1] }])).toContain("`projects`");
    for (const wrong of [{ asks: "x" }, { asks: 1 }, { paused: false }, { most: 0 }, { most: "2" }])
      expect(said({}, [{ ...phone, ...wrong }])).toContain(`\`${Object.keys(wrong)[0]}\``);
    const its = { ...phone, asks: "0123456789abcdef".repeat(2), paused: true, most: 1 };
    expect(said({}, [its])).toEqual({ ...standsFor, machines: [{ ...its, projects: null }] } as never);
    expect(said({}, [phone])).toEqual(standsFor);
    // The router itself, when it asks for jobs too.
    expect(said({ asks: "x" })).toBe("`router`: `asks` is what its starter knows it by");
    expect(said({ asks: its.asks })).toEqual({ ...standsFor, router: { ...router, asks: its.asks }, machines: [] });
    const all = (its: object) => parseStandsFor({ ...standsFor, ...its });
    const web = {
      project: "web",
      repo: REMOTE,
      watch: { main: "all", "tmp/*": false },
      heads: { main: "a".repeat(40) },
    };
    for (const [its, why] of [
      [1, "is said as an object"],
      [{ ...web, project: "--x" }, "`project`"],
      [{ ...web, repo: "/a/folder" }, "`repo`"],
      [{ ...web, repo: "ext::sh -c id" }, "`repo`"],
      [{ ...web, watch: { main: "--set" } }, "`watch`"],
      [{ ...web, watch: [] }, "`watch`"],
      [{ ...web, heads: { main: "HEAD" } }, "`heads`"],
      [{ ...web, heads: { "a b": "a".repeat(40) } }, "`heads`"],
    ] as const) {
      expect(all({ repositories: [its] })).toContain(why);
    }
    expect(all({ repositories: [{ ...web, repo: REMOTE.replace("https://", "https://me:t0ken@") }] })).toMatchObject({
      repositories: [web],
    });
    expect(all({ repositories: {} })).toContain("`repositories` is a list");
    expect(all({ targets: ["instabox", "instabox"] })).toMatchObject({ targets: ["instabox"] });
    const limits = { most: { instabox: 2 }, size: { instabox: "8x16" } };
    expect(all(limits)).toEqual({ ...standsFor, ...limits });
    // What this version can't go by is left out, as from a router with a cloud that it doesn't have.
    expect(all({ most: { instabox: 2, moon: 3, boat: 0 }, size: { boat: "8x16" } })).toEqual({
      ...standsFor,
      most: { instabox: 2 },
    });
    expect(all({ most: 2, size: [] })).toEqual(standsFor);
    for (const targets of ["instabox", ["a b"], [1], new Array(21).fill("a")]) {
      expect(all({ targets })).toContain("`targets` is a list");
    }
  });

  it("has its other machines in the list, none of them there", () => {
    expect(machinesAway(standsFor.machines, "1.2.3")).toMatchObject([
      { name: "phone", ...HERE, slots: 1, labels: ["gpu"], connected: false, here: false, version: "1.2.3" },
    ]);
    const rests = {
      ...standsFor,
      machines: standsFor.machines.map((its) => ({ ...its, paused: true as const, most: 1 })),
    };
    expect(
      [standsFor, rests].flatMap((its) => machinesAway(its.machines, "1").map(({ paused, most }) => [paused, most])),
    ).toEqual([
      [false, null],
      [true, 1],
    ]);
  });
});

describe("the router's machine on a standby", () => {
  const local = new LocalTarget({ slots: 0, away: router, labels: () => ["mine"] });
  const job = { id: "j", weight: 4 };

  it("takes what it could run, and never has room", () => {
    expect([local.slots, local.systems, local.labels]).toEqual([4, [THERE.system], ["chrome"]]);
    expect([local.unavailable(), local.fits(job), local.hasRoom(job, [])]).toEqual([undefined, true, false]);
    expect(local.hasRoom({ weight: 0 }, [])).toBe(false);
    expect([local.awaits(job), local.awaits({ ...job, weight: 5 })]).toEqual([["mac"], []]);
    expect(new LocalTarget({ slots: 4 }).awaits(job)).toEqual([]);
    // Its slots are its own to change.
    local.resize(0);
    expect(local.slots).toBe(4);
  });

  it("is handed its jobs once it asks for them, none of which is asked about again", async () => {
    const seen: unknown[] = [];
    let waits: string[] = [];
    const sees =
      <T>(what: string, answer: T) =>
      (its: { id?: string; steps?: Steps }, ...more: unknown[]) => {
        seen.push([what, its.id, its.steps, ...more.filter((one) => Array.isArray(one))]);
        return answer;
      };
    const by = {
      ...{ name: "machine", systems: ["any"], fits: () => false, refuses: () => "never" },
      awaits: (its: Placed) => sees("awaits", waits)(its),
      ...{ hasRoom: sees("hasRoom", true), start: sees("start", Promise.resolve({ log: null })) },
      ...{ status: sees("status", Promise.resolve({ state: "running" })), logs: sees("logs", Promise.resolve("log")) },
      ...{ cancel: sees("cancel", Promise.resolve()), abandon: sees("abandon", Promise.resolve()) },
      ...{ kept: sees("kept", undefined), follow: sees("follow", undefined) },
    } as unknown as Target;
    const handed = handedBy(local, by);
    expect([handed.name, handed.systems, handed.unavailable?.(), handed.runsJobs, handed.runsCommands]).toEqual([
      ...["local", [router.system], undefined, true, true],
    ]);
    const steps: Steps = { spec: { job: "check" }, runsOn: ["windows-latest"], command: true };
    const its = { id: "j1", weight: 4, labels: ["chrome"], steps } as unknown as Job;
    // Which jobs it may have is the router's own machine's to say, and whether it has room now is the other's.
    expect([handed.refuses?.(its), handed.refuses?.({ ...its, labels: ["mine"] })]).toEqual([
      undefined,
      "this machine doesn't have the label `mine`",
    ]);
    expect([handed.fits(its), handed.fits({ ...its, weight: 5 })]).toEqual([true, false]);
    expect(handed.labelsFor?.(its)).toEqual([["chrome"]]);
    expect([handed.awaits?.(its), handed.hasRoom(its, [its], [its])]).toEqual([[], true]);
    waits = ["x"];
    expect([handed.awaits?.(its), handed.hasRoom({ ...its, weight: 5 }, [])]).toEqual([["mac"], false]);
    await handed.start(its);
    handed.follow?.(its);
    expect([await handed.status(its), await handed.logs(its)]).toEqual([{ state: "running" }, "log"]);
    await handed.cancel(its);
    await handed.abandon?.(its);
    handed.kept?.(its);
    const bare = { spec: { job: "check" }, runsOn: [] };
    expect(seen).toEqual([
      ["awaits", "j1", bare],
      ["hasRoom", "j1", bare, [{ ...its, steps: bare }], [{ ...its, steps: bare }]],
      ["awaits", "j1", bare],
      ["start", "j1", bare],
      ...["follow", "status", "logs", "cancel", "abandon", "kept"].map((what) => [what, "j1", steps]),
    ]);
    // One of this kind that takes nothing up again says so, as any.
    expect(handedBy(local, { ...by, follow: undefined } as never).follow).toBeUndefined();
  });

  it("has a job that it can't be given from there hold up none that it can", () => {
    const by = { name: "machine", awaits: () => [], hasRoom: (its: Placed) => its.id !== "a" } as unknown as Target;
    const queued = (id: string) =>
      ({ ...job, steps: {}, id, name: `ci/${id}`, state: "queued", targets: ["local"], weight: 1 }) as never;
    expect(schedule([queued("a"), queued("b")], [handedBy(local, by)])).toEqual([{ job: "b", target: "local" }]);
  });

  it("says no time for the jobs that wait for it", () => {
    const queued = { ...job, name: "ci/a", project: "web", state: "queued", targets: ["local"], weight: 1 };
    const starts = (away: object) => {
      const info = { slots: 4, targets: [{ name: "local", ...away }] };
      return estimates(info as never, [queued as never], new Map([["j", 1000]]), 5).get("j");
    };
    expect([starts({}), starts({ away: router })]).toEqual([5, undefined]);
  });

  it("is what a run plans its jobs by", () => {
    const sys = realSystem();
    expect(localAs(sys, undefined)).toBe(sys);
    expect(localAs(sys, [{ name: "local" }])).toBe(sys);
    for (const [system, platform] of [
      ["macos", "darwin"],
      ["linux", "linux"],
    ] as const) {
      expect(localAs(sys, [{ name: "local", away: { ...router, system } }])).toMatchObject({
        platform,
        arch: THERE.arch,
      });
    }
  });
});

describe("a run on a standby", () => {
  let repo: string;
  let agent: Agent | undefined;
  let keeper: Keeper | undefined;
  let cloud: LastingTarget;
  let posted: CommitStatus[];
  const stops = new Set<(signal: StopSignal) => void>();
  /** Where a run in the background says how its first job is: none is, without it. */
  let detached = "";
  const error = console.error;

  beforeEach(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), "tl-repo-")));
    cloud = new LastingTarget("instabox", 5);
    posted = [];
    console.error = () => {};
  });
  afterEach(async () => {
    console.error = error;
    // Its runs first: one that finds no agent starts another.
    const log = paths(home).detachedLog;
    const runs = existsSync(log) ? [...readFileSync(log, "utf8").matchAll(/^\S+ \[(\d+)\]/gm)] : [];
    for (const pid of new Set(runs.map((m) => Number(m[1])))) {
      // One in the background of the test itself.
      if (pid === process.pid) continue;
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Over already.
      }
    }
    await agent?.stop();
    await keeper?.stop();
    agent = keeper = undefined;
    rmSync(repo, { recursive: true, force: true });
  });

  const start = (its: StandsFor = standsFor) => {
    writeFileSync(paths(home).standby, JSON.stringify(its));
    agent = startAgent({
      dir: home,
      targets: [cloud],
      followMs: 5,
      self: [process.execPath, main],
      env: { ...process.env, TOWERLINE_NOTIFY: "0" },
      hostOf: () =>
        ({
          pullRequest: async () => undefined,
          pullUrl: () => "",
          postStatus: async (_: string, status: CommitStatus) => {
            posted.push(status);
            return "posted";
          },
        }) as unknown as CodeHost,
      lookMs: 50,
    });
    // Without anyone who keeps what it did, it does nothing outside.
    keeper = new Keeper(async (ask) => {
      const res = await new AgentClient(paths(home).socket).request("POST", "/v1/standby/look", ask);
      return (await res.json()) as Looked;
    });
    keeper.start();
    return agent;
  };

  async function towerline(...args: string[]) {
    const sys: System = {
      ...realSystem(),
      env: {
        ...process.env,
        ...{ TOWERLINE_HOME: home, TOWERLINE_JOB: "", TOWERLINE_NOTIFY: "0", TOWERLINE_DETACHED: detached },
      },
      cwd: repo,
      self: [process.execPath, main],
      enter: () => {},
      freeBytes: () => MIN_FREE_BYTES * 10,
      onSignal: (stop) => {
        stops.add(stop);
        return () => stops.delete(stop);
      },
    };
    const out = { out: "", err: "" };
    const code = await cli(args, { out: (t) => (out.out += t), err: (t) => (out.err += t) }, sys);
    return { code, ...out };
  }

  function committed(files: Record<string, string>) {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(repo, name, ".."), { recursive: true });
      writeFileSync(join(repo, name), text);
    }
    for (const args of [
      ["init", "-q", "-b", "main"],
      ["remote", "add", "origin", REMOTE],
      ["add", "-A"],
      ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "one"],
    ]) {
      const done = Bun.spawnSync(["git", "-C", repo, ...args], { env: withoutGitEnv(process.env) });
      if (done.exitCode !== 0) throw new Error(done.stderr.toString());
    }
  }

  const job = (runsOn: string, more = "") => `{ runs-on: ${runsOn}, ${more}steps: [{ run: "true" }] }`;
  const ITS = `[self-hosted, ${THERE.system}, ${THERE.arch}]`;
  const CI = {
    ".towerline/workflows/ci.yml": `
on: push
jobs:
  box: ${job("ubuntu-latest")}
  either: ${job("ubuntu-latest")}
  mine: ${job(ITS)}
  labelled: ${job("self-hosted")}
  boxed: ${job("ubuntu-latest")}
  each: ${job('"\${{ matrix.on }}"', "strategy: { matrix: { on: [macos-latest, ubuntu-latest] } }, ")}
`,
    ".towerline/towerline.yml": `
jobs:
  ci/box: { targets: [instabox] }
  ci/either: { targets: [local, instabox] }
  ci/mine: { targets: [local] }
  ci/labelled: { targets: [local], labels: [gpu] }
  ci/boxed: { targets: [local], container: "node:22" }
  ci/each: { targets: [local] }
  build/all: { targets: [local], run: make }
  build/there: { targets: [local], runs-on: [${THERE.system}, ${THERE.arch}], run: make }
  build/not: { targets: [local], runs-on: ${HERE.system}, run: make }
sets:
  two: [ci/mine, ci/either]
  all: [ci/box, ci/either, ci/mine, ci/labelled, ci/boxed, ci/each, build/all, build/there]
`,
  };

  it("sends to a cloud what may go there, and has the rest wait for the user's own machines", async () => {
    committed(CI);
    const { queue } = start();
    expect(await towerline("run", "--detach", "--report", "--set", "all")).toMatchObject({ code: 0 });
    await until("all of them", () => queue.list().length === 8 && queue.list("running").length === 2);
    const each = THERE.system === "macos" ? "macos-latest" : "ubuntu-latest";
    const away = Object.fromEntries(
      queue.list("queued").map((job) => [job.name, [job.targets.join(), queue.away([job]).get(job.id)?.join()]]),
    );
    expect(away).toEqual({
      "ci/mine": ["local", "mac"],
      "ci/labelled": ["local,machine", "phone"],
      "ci/boxed": ["local", "mac"],
      [`ci/each (${each})`]: ["local", "mac"],
      "build/all": ["local", "mac"],
      "build/there": ["local", "mac"],
    });
    expect(cloud.started.map((job) => job.name).sort()).toEqual(["ci/box", "ci/either"]);
    // Sent there this once, a job waits for it too.
    expect(await towerline("run", "--detach", "--on", "here", "--job", "ci/box")).toMatchObject({ code: 0 });
    await until("its job", () => queue.list().filter((job) => job.name === "ci/box").length === 2);
    const said = () => posted.find(({ context }) => context === "towerline/ci/mine");
    await until("its status", said);
    expect(said()).toMatchObject({ state: "pending", description: "waiting for mac, which is away" });
  });

  it("lists the project's jobs as it runs them", async () => {
    committed(CI);
    start({ ...standsFor, machines: [] });
    const { jobs } = JSON.parse((await towerline("jobs", "--json")).out) as {
      jobs: { key: string; runsHere: boolean; blockers: string[]; local?: unknown }[];
    };
    const of = (key: string) => jobs.find((job) => job.key === key);
    expect(of("build/there")).toMatchObject({ runsHere: true, blockers: [] });
    expect(of("build/there")).not.toHaveProperty("local");
    expect(of("build/not")?.blockers).toEqual([expect.stringContaining(`${THERE.system} ${THERE.arch}`)]);
  });

  it("says that more jobs come when the router's system has more of a matrix, and only then", async () => {
    const of = (system: string) => (system === "macos" ? "macos" : "ubuntu");
    const matrix = (on: string[]) => job('"\${{ matrix.on }}"', `strategy: { matrix: { on: [${on.join(", ")}] } }, `);
    committed({
      ".towerline/workflows/ci.yml": `
on: push
jobs:
  two: ${matrix([`${of(THERE.system)}-latest`, `${of(THERE.system)}-14`, `${of(HERE.system)}-latest`])}
  one: ${matrix([`${of(THERE.system)}-latest`, `${of(HERE.system)}-14`, `${of(HERE.system)}-latest`])}
`,
    });
    const { queue } = start();
    const said = async (key: string) => (await towerline("run", "--detach", "--job", key)).err;
    expect([await said("ci/two"), await said("ci/one")]).toEqual([
      expect.stringContaining("the rest of"),
      expect.not.stringContaining("the rest of"),
    ]);
    // Whatever became of them: a run whose jobs all wait for the router leaves the queue a second later.
    await until("all three", () => queue.list().length === 3);
    expect(
      queue
        .list()
        .map((job) => job.name)
        .sort(),
    ).toEqual([
      `ci/one (${of(THERE.system)}-latest)`,
      `ci/two (${of(THERE.system)}-14)`,
      `ci/two (${of(THERE.system)}-latest)`,
    ]);
  });

  it("queues nothing of a run that the standby doesn't take, and says so", async () => {
    committed(CI);
    const { queue } = start();
    const sha = Bun.spawnSync(["git", "-C", repo, "rev-parse", "HEAD"], { env: withoutGitEnv(process.env) });
    const { timeout } = AbortSignal;
    const limit = spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout.call(AbortSignal, ms / 20));
    detached = join(home, "ready.json");
    const failsAs = async () => {
      const { code } = await towerline("run", "--job", "ci/box", "--commit", sha.stdout.toString().trim());
      return { code, ...JSON.parse(readFileSync(detached, "utf8")), jobs: queue.list() };
    };
    const error = "the standby didn't take this run in time: nothing of it was queued";
    const nothing = { code: RUN_EXIT.failed, error, jobs: [] };
    try {
      const refuses = spyOn(Coming.prototype, "add").mockImplementation(() => {
        throw new Error("no space left on the disk");
      });
      expect(await failsAs()).toEqual(nothing);
      expect(refuses.mock.calls.length).toBeGreaterThan(1);
      refuses.mockRestore();
      // Nor when it doesn't say what `local` is there. It isn't told of the run then: that one would be over, for good.
      const takes = spyOn(Coming.prototype, "add");
      const asks = spyOn(client, "ensureAgent").mockRejectedValue(new Error("it doesn't answer"));
      expect(await failsAs()).toEqual(nothing);
      expect(takes).not.toHaveBeenCalled();
      asks.mockRestore();
      takes.mockRestore();
    } finally {
      detached = "";
      limit.mockRestore();
    }
  });

  it("isn't over when its program is ended: its cloud's job goes on, and the standby goes on with it", async () => {
    committed({
      ".towerline/workflows/ci.yml": `
on: push
jobs:
  one: ${job("ubuntu-latest")}
  two: ${job("ubuntu-latest", "needs: one, ")}
`,
      ".towerline/towerline.yml": "defaults: { targets: [instabox] }\n",
    });
    start();
    const said: string[] = [];
    console.error = (line: string) => said.push(line);
    expect(await towerline("run", "--detach", "--job", "ci/one", "--job", "ci/two")).toMatchObject({ code: 0 });
    const one = await until("the first on the cloud", () => cloud.started[0]);
    const pid = Number(readFileSync(paths(home).detachedLog, "utf8").match(/^\S+ \[(\d+)\]/)?.[1]);
    process.kill(pid, "SIGKILL");
    await until("it to be said", () => said.some((line) => line.includes("it is gone on with in 30 s")));
    // The half a minute until then is over at once.
    const { now } = Date;
    const clock = spyOn(Date, "now").mockImplementation(() => now.call(Date) + 60_000);
    try {
      expect(cloud.canceled).toEqual([]);
      cloud.end(one.id, { state: "passed", exitCode: 0, result: { result: "success", outputs: {} } });
      const two = await until("the second there", () => cloud.started[1]);
      expect([two.name, two.run, cloud.started.length]).toEqual(["ci/two", one.run, 2]);
    } finally {
      clock.mockRestore();
    }
    // As the standby itself stops, its runs are the next one's.
    await agent?.stop();
    await Bun.sleep(20);
    expect(said.filter((line) => line.includes("it is gone on with in 30 s"))).toHaveLength(1);
  });

  it("holds up no job for another that waits for the router, when someone runs a set there", async () => {
    committed(CI);
    start();
    const going = towerline("run", "--set", "two");
    await until("the second on the cloud", () => cloud.started.some((job) => job.name === "ci/either"));
    for (const stop of stops) stop("SIGINT");
    expect((await going).code).not.toBe(0);
  });

  it("refuses what the router would, by what that one is", async () => {
    committed(CI);
    const { queue } = start({ ...standsFor, router: { ...router, containers: false }, machines: [] });
    const { code, err } = await towerline("run", "--detach", "--job", "build/not");
    expect([code, err]).toEqual([2, expect.stringContaining(`this machine is ${THERE.system} ${THERE.arch}`)]);
    const boxed = await towerline("run", "--detach", "--job", "ci/boxed");
    expect([boxed.code, boxed.err]).toEqual([
      2,
      expect.stringContaining("needs a container, and mac, which it would wait for, can't make one"),
    ]);
    await towerline("run", "--detach", "--job", "ci/labelled");
    expect(queue.list()).toMatchObject([
      { name: "ci/labelled", state: "failed", why: expect.stringContaining("no machine of yours that can run it") },
    ]);
  });

  it("goes to one of the router's other machines, as that one said last that it can make a container", async () => {
    committed({
      ...CI,
      ".towerline/towerline.yml": 'jobs:\n  ci/boxed: { targets: [machine], container: "node:22" }\n',
    });
    const { queue } = start({ ...standsFor, machines: [{ ...phone, containers: true, projects: null }] });
    expect(await towerline("run", "--detach", "--job", "ci/boxed")).toMatchObject({ code: 0 });
    const [job] = await until("it to wait", () => queue.list("queued").length > 0 && queue.list("queued"));
    expect(queue.away().get(job?.id as string)).toEqual(["phone"]);
  });
});

describe("the status of a job that waits for a machine", () => {
  it("says which, once it is in the queue alone", () => {
    const job = { name: "ci/a", state: "queued", target: null, targets: ["local"], startedAt: null, endedAt: null };
    const of = (its: object, away: string[]) => statusOf({ ...job, ...its } as never, false, away).description;
    expect(of({}, ["mac", "phone"])).toBe("waiting for mac or phone, which are away");
    expect(of({ state: "passed" }, ["mac"])).toBe("passed");
  });
});
