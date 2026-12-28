import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lends, type RouterView } from "../src/beats.ts";
import { gitWith } from "../src/checkout.ts";
import { AgentClient } from "../src/client.ts";
import { Coming } from "../src/coming.ts";
import type { Ended } from "../src/model.ts";
import { hashOf } from "../src/starterapi.ts";
import { Store } from "../src/store.ts";
import { readTold } from "../src/takeback.ts";
import { fetchCommit, startCommand } from "../src/watch.ts";
import { FolderHost } from "./fixtures/folderhost.ts";
import { type Computer, Place, REPO } from "./fixtures/place.ts";
import { until } from "./until.ts";

/*
 * A router and its standby on one computer: two folders with an agent each, a starter whose host is a third, and what
 * they say to each other over http. The cloud and the code host are the test's. Two minutes are two seconds here.
 */

const PACE = 60;
const KEY = "k".repeat(43);
const HASH = await hashOf(KEY);

const passed = (outputs: Record<string, string> = {}): Ended => ({
  state: "passed",
  exitCode: 0,
  result: { result: "success", outputs },
});

let place: Place;
let host: FolderHost;
/** The standbys that were started, the last of them the one there is. */
let standbys: Computer[];
let router: Computer | undefined;
/**
 * The time, which goes on only while this process does: one that a busy computer held up for two seconds would have been silent
 * for two minutes, and another standby would take over.
 */
let time = 1_000_000;
let ticked = performance.now();
const now = () => time;
const ticks = setInterval(() => {
  const at = performance.now();
  time += Math.min(at - ticked, 50) * PACE;
  ticked = at;
}, 5);
afterAll(() => clearInterval(ticks));
/** The time on the router's clock, when that stands still. */
let stands: number | undefined;

beforeEach(() => {
  place = new Place();
  standbys = [];
  stands = undefined;
  host = new FolderHost({
    ...{ folder: join(place.root, "kept"), hash: HASH, now, pace: PACE },
    make: async () => {
      let its: Computer | undefined;
      let load = "";
      return {
        run: async (args, input) => {
          if (args.join(" ") === "standby load") {
            load = input;
            return "";
          }
          return JSON.stringify(await (its as Computer).look(JSON.parse(input)));
        },
        serve: async () => {
          its = place.standby(JSON.parse(load), { lookMs: 200, heartbeatMs: 100, starterTimes: { now } });
          standbys.push(its);
        },
        end: async () => its?.crash(),
      };
    },
  });
});
afterEach(async () => {
  await host.close();
  await place.close();
});

/** Its only job runs on the user's own computer alone. */
const ONLY_HERE = {
  ".towerline/workflows/ci.yml": `
on: push
jobs:
  mine: { runs-on: ubuntu-latest, steps: [{ run: "true" }] }
`,
  ".towerline/towerline.yml": `
sets:
  all: [ci/mine]
watch: { main: all }
`,
};

/** Its only job runs on a cloud. */
const ONLY_CLOUD = {
  ".towerline/workflows/ci.yml": ONLY_HERE[".towerline/workflows/ci.yml"].replaceAll("mine", "check"),
  ".towerline/towerline.yml": `
defaults: { targets: [instabox] }
sets:
  all: [ci/check]
watch: { main: all }
`,
};

/** The computer is on, as it was left. */
function wakes(watch?: Parameters<Place["router"]>[2]): Computer {
  writeFileSync(place.laptop().starter, JSON.stringify({ address: host.address, key: KEY }), { mode: 0o600 });
  router = place.router(undefined, { starterTimes: { now: () => stands ?? now(), pace: PACE } }, watch);
  return router;
}
/** One that has watched its branches for a while, and whose starter knows the head it dealt with. */
async function watching(files?: Record<string, string>): Promise<Computer> {
  const head = place.push(files);
  const its = wakes();
  await until("the starter to know its head", async () => (await host.read("router"))?.includes(head));
  return its;
}
const sleeps = async () => {
  await router?.crash();
  router = undefined;
};
const said = (text: string) => until(`"${text}"`, () => place.said.some((line) => line.includes(text)));
const standby = () => until("a standby", () => standbys.at(-1));

describe("a router and its standby", () => {
  it("run what is pushed while the computer is away, and what waited for it once it is back, there", async () => {
    await watching();
    await sleeps();
    const commit = place.push();
    const build = await place.started("ci/build");
    place.cloud.end(build.id, passed({ word: "yes" }), "built\n");
    const test = await place.started("ci/test");
    place.cloud.end(test.id, passed(), "tested\n");
    await until("each to be said", () => {
      const { test, mine } = place.last(commit);
      return test === "success" && mine !== undefined;
    });
    expect(place.last(commit)).toEqual({ build: "success", test: "success", mine: "pending" });
    expect(place.statuses.get(commit)?.get("mine")?.description).toContain("mac");

    const back = wakes();
    await until("the rest to run here", () => place.last(commit).mine === "success");
    expect(back.jobs().map(({ name, state, target }) => [name, state, target])).toEqual([
      ["ci/build", "passed", "instabox"],
      ["ci/test", "passed", "instabox"],
      ["ci/mine", "canceled", null],
      ["ci/mine", "passed", "local"],
    ]);
    // It is all over there: the container, and what was kept of it.
    await until("no container", () => host.container === undefined);
    await until("what was given to be let go", () => !existsSync(join(place.root, "kept", `copy-0`)));
    // The next push is this one's again.
    const next = place.push();
    await until("it to run here", () => back.jobs().some((job) => job.commit === next));
    expect(place.cloud.started.filter((job) => job.commit === next)).toHaveLength(1);
    expect(standbys).toHaveLength(1);
  });

  it("keep no program for a push that only waits for the computer, and run them all once it is back", async () => {
    // Of each push two jobs wait for the computer, one with an entry that waits for the other, and one for those; and one
    // never runs, as what it needs failed.
    const files = {
      ".towerline/workflows/ci.yml": `
on: push
jobs:
  build: { runs-on: ubuntu-latest, steps: [{ run: "true" }] }
  test: { needs: build, runs-on: ubuntu-latest, steps: [{ run: "true" }] }
  mine: { runs-on: ubuntu-latest, steps: [{ run: "true" }] }
  after: { needs: mine, runs-on: ubuntu-latest, steps: [{ run: "true" }] }
  each:
    strategy: { max-parallel: 1, matrix: { on: [a, b] } }
    runs-on: ubuntu-latest
    steps: [{ run: "true" }]
`,
      ".towerline/towerline.yml": `
defaults: { targets: [instabox] }
jobs:
  ci/mine: { targets: [local] }
  ci/each: { targets: [local] }
sets:
  all: [ci/build, ci/test, ci/mine, ci/after, ci/each]
watch: { "*": all }
`,
    };
    await watching(files);
    await sleeps();
    await standby();
    const done = new Set<string>();
    const endAll = () => {
      for (const { id, name } of place.cloud.started) {
        if (done.has(id)) continue;
        done.add(id);
        place.cloud.end(id, name === "ci/build" ? { state: "failed", exitCode: 1 } : passed());
      }
    };
    const waits = { build: "failure", mine: "pending", "each (a)": "pending" };
    const rest = (commits: string[]) =>
      until("each to wait with no program", () => {
        endAll();
        const said = commits.every((commit) => Bun.deepEquals(place.last(commit), waits));
        return said && standbys.at(-1)?.programs().length === 0;
      });
    const branches = ["one", "two", "three"];
    const older = branches.map((branch) => place.push({ [branch]: "1" }, branch));
    await rest(older);
    expect(place.statuses.get(older[0] as string)?.get("mine")?.description).toBe("waiting for mac, which is away");
    // They go on, for whoever asks: `towerline wait`, and a push of another branch at the same commit.
    const its = await new AgentClient((standbys[0] as Computer).p.socket).request("GET", `/v1/commits/${older[0]}`);
    expect(((await its.json()) as { runs: { going: boolean }[] }).runs.map(({ going }) => going)).toEqual([true]);

    // Nor does one start again as another container takes the place of this one.
    await standbys.at(-1)?.crash();
    await until("another in its place", () => standbys.length === 2);
    const newer = place.push({ [branches[0] as string]: "2" }, branches[0]);
    await rest([newer]);
    expect(place.said.filter((line) => line.includes("goes on with what is left"))).toEqual([]);
    // The newer push of a branch has the jobs of the one before it.
    const replaced = () => place.statuses.get(older[0] as string)?.get("mine")?.description;
    await until("the older to be replaced", () => replaced() === "canceled: a newer run has its jobs");

    wakes();
    await until("all of them to run here", () => {
      endAll();
      return [newer, ...older.slice(1)].every((commit) => {
        const { build: _, ...rest } = place.last(commit);
        return Bun.deepEquals(rest, {
          mine: "success",
          after: "success",
          "each (a)": "success",
          "each (b)": "success",
        });
      });
    });
    expect(place.last(older[0] as string)).toEqual({ build: "failure", mine: "error", "each (a)": "error" });
    const started = place.cloud.started.map(({ commit, name }) => `${commit} ${name}`);
    expect(started).toEqual([...new Set(started)]);
    expect(place.cloud.started.map(({ name }) => name)).not.toContain("ci/test");
  }, 120_000);

  it("lose no push whose run couldn't say that it only waits", async () => {
    await watching(ONLY_HERE);
    await sleeps();
    const its = await standby();
    // The disk is full, say.
    let full = true;
    let tries = 0;
    const { add, set } = Coming.prototype;
    const refuses = (rests: boolean | undefined) => {
      if (rests !== true) return;
      tries++;
      if (full) throw new Error("no space left on the disk");
    };
    Coming.prototype.add = function (run) {
      refuses(run.rests);
      return add.call(this, run);
    };
    Coming.prototype.set = function (id, now) {
      refuses(now.rests);
      return set.call(this, id, now);
    };
    try {
      const commit = place.push({ "x.txt": "1" });
      await until("it to say so", () => tries > 0);
      // Longer than a run that ends tries to say so.
      await Bun.sleep(3500);
      expect([its.programs("main.ts").length, place.last(commit)]).toEqual([1, { mine: "pending" }]);
      full = false;
      await until("no program", () => its.programs().length === 0);
      wakes();
      await until("it to run here", () => place.last(commit).mine === "success");
    } finally {
      Object.assign(Coming.prototype, { add, set });
    }
  });

  it("lose nothing of a push that the standby had just begun when it was ended", async () => {
    await watching();
    await sleeps();
    const its = await standby();
    // It can't take a run's word for now.
    const { add } = Coming.prototype;
    let tries = 0;
    Coming.prototype.add = () => {
      tries++;
      throw new Error("no space left on the disk");
    };
    let commit = "";
    try {
      commit = place.push();
      await until("it to be asked again and again", () => tries > 3);
      // Were a job of it in the queue, the next one would take the push for run, and know nothing of the rest.
      expect([its.jobs(), place.last(commit)]).toEqual([[], {}]);
      await its.crash();
    } finally {
      Object.assign(Coming.prototype, { add });
    }
    const build = await place.started("ci/build");
    place.cloud.end(build.id, passed({ word: "yes" }));
    place.cloud.end((await place.started("ci/test")).id, passed());
    await until("all of it", () => place.last(commit).test === "success");
    expect(standbys).toHaveLength(2);
  });

  it("know at once whose the pushes are, and which head was dealt with", async () => {
    const head = place.push();
    writeFileSync(place.laptop().starter, JSON.stringify({ address: host.address, key: KEY }), { mode: 0o600 });
    rmSync(place.laptop().told);
    // Neither looks again by itself: what it knows, it knows as it happened.
    place.router(undefined, { starterTimes: { now, pace: 0.001 } }, { everyMs: 3_600_000 });
    await until("the starter to know its head", async () => (await host.read("router"))?.includes(head));
    // Which repositories its standby may give jobs back of is kept, too.
    expect([...readTold(place.laptop().told)]).toEqual([[REPO, "web"]]);
  });

  it("say to the router what its standby's token isn't enough for, before the computer is away", async () => {
    place.push();
    host.keys = { lacks: { [REPO]: "it is expired" }, ends: 5 };
    writeFileSync(place.laptop().starter, JSON.stringify({ address: host.address, key: KEY }), { mode: 0o600 });
    const { p } = place.router(undefined, { starterTimes: { now, pace: PACE } });
    const says = async () => (await new AgentClient(p.socket).request("GET", "/v1/router")).json();
    let said: Partial<RouterView> = {};
    await until("it to be said", async () => {
      said = (await says()) as RouterView;
      return said.missing?.length === 1;
    });
    const why = "the standby's GitHub token isn't enough: it is expired";
    expect([said.hears, said.missing, said.standby?.tokenEnds]).toEqual([[], [{ project: "web", why, repo: REPO }], 5]);
  });

  it("changes nothing when the computer wakes for a moment", async () => {
    await watching();
    await sleeps();
    await standby();
    wakes();
    await said("its standby has the watched branches");
    // From here on it isn't heard, however long its programs take to end.
    host.hears = false;
    await sleeps();
    const commit = place.push();
    const build = await place.started("ci/build");
    place.cloud.end(build.id, passed({ word: "no" }));
    await until("it to be said", () => place.last(commit).build === "success");
    expect(standbys).toHaveLength(1);
  });

  it("run a push once when they can't hear each other, by its status", async () => {
    const its = await watching();
    host.hears = false;
    await said("doesn't answer");
    await standby();
    // Both look 25 times a second. The router's clock stands still: a status takes a while to be there, and how long this
    // computer needs for it, with all that it does at a time, isn't what is asked here.
    stands = now();
    const commit = place.push();
    // The router sees it at its next look, and leaves it to the other.
    await until("it to be seen", () => readFileSync(its.p.watched, "utf8").includes(commit));
    expect([its.jobs(), place.cloud.started.length]).toEqual([[], 1]);
    await said("not run: another Towerline has its jobs already");
    stands = undefined;
    // Heard again, each goes on with its own.
    host.hears = true;
    await said("the starter of its standby answers again");
  });

  it("lend the pushes to the standby though the computer is awake: what was being started goes on here", async () => {
    // A run that takes its time to be started, as a big repository's does.
    let slow = false;
    let starting = Promise.withResolvers<void>();
    const goesOn = Promise.withResolvers<void>();
    const env = () => ({ ...process.env, GIT_CONFIG_GLOBAL: place.gitconfig, TOWERLINE_HOME: place.laptop().dir });
    const start = async (command: readonly string[], cwd: string) => {
      if (slow) {
        starting.resolve();
        await goesOn.promise;
      }
      return startCommand(command, cwd, { ...env(), TOWERLINE_NOTIFY: "0", TOWERLINE_JOB: "" });
    };
    place.push(ONLY_CLOUD);
    const its = wakes({ start });
    await until("its branches to be watched", () => existsSync(its.p.watched));
    await until("the pushes to be its own", async () => (await its.router()).takes);
    slow = true;
    starting = Promise.withResolvers();
    const first = place.push();
    await starting.promise;
    lends(its.p.starter, 1);
    await until("it to take no more", async () => !(await its.router()).takes);
    const second = place.push({ "x.txt": "2" });
    // Nobody takes it until the one before is started, however long that is.
    await Bun.sleep(500);
    expect([place.cloud.started.length, standbys.length]).toEqual([0, 0]);
    goesOn.resolve();
    await until("each to be started", () => place.cloud.started.length === 2);
    expect(place.cloud.started.map(({ commit }) => commit).sort()).toEqual([first, second].sort());
    expect(its.jobs().map(({ commit }) => commit)).toEqual([first]);
    expect(standbys.map((one) => one.jobs().map(({ commit }) => commit))).toEqual([[second]]);
    const { standby: there } = await its.router();
    expect(there).toMatchObject({ lent: 1, lends: true, paused: false });
    await until("it to say what runs there", async () => (await its.router()).standby?.stands?.jobs?.running === 1);

    // What this computer's own hook runs is said in a moment, and is left to it.
    const own = place.push({ "x.txt": "3" });
    place.statuses.set(own, new Map([["check", { state: "pending" } as never]]));
    await said("not run: another Towerline has its jobs already");
    expect(place.cloud.started).toHaveLength(2);

    // What is set here meanwhile counts there: another container goes by it, and goes on with what runs.
    const settings = ONLY_CLOUD[".towerline/towerline.yml"].replace("{ main: all }", "{ main: all, dev: all }");
    place.push({ ...ONLY_CLOUD, ".towerline/towerline.yml": settings }, "dev");
    writeFileSync(join(place.root, "web", ".towerline", "towerline.yml"), settings);
    await until("another container", () => standbys.length === 2);
    await said("watching web dev from");
    const more = place.push({ "x.txt": "3" }, "dev");
    await until("it to run there", () => place.cloud.started.some(({ commit }) => commit === more));
    expect((standbys[1] as Computer).jobs().map(({ commit, state }) => [commit, state])).toEqual([
      [second, "running"],
      [more, "running"],
    ]);
    place.cloud.end((place.cloud.started.find(({ commit }) => commit === second) as { id: string }).id, passed());
    await until("its status", () => place.last(second).build === "success");

    // Taken back, all that ran there is here too, once it ended.
    lends(its.p.starter, undefined);
    await until("it to take them again", async () => (await its.router()).takes);
    const last = place.push({ "x.txt": "4" });
    await until("it to run here", () => its.jobs().some(({ commit }) => commit === last));
    for (const { id } of place.cloud.started) place.cloud.end(id, passed());
    await until("all of it to be here", () => its.jobs().filter(({ state }) => state === "passed").length === 4);
    expect(place.cloud.started.map(({ commit }) => commit).sort()).toEqual([first, second, more, last].sort());
    await until("no container", () => host.container === undefined);
    expect(standbys).toHaveLength(2);
  });

  it("are the router alone when no starter answers", async () => {
    place.push();
    host.hears = false;
    const its = wakes();
    await said("it goes on without");
    await until("its branches to be watched", () => existsSync(its.p.watched));
    const commit = place.push();
    const build = await place.started("ci/build");
    place.cloud.end(build.id, passed({ word: "yes" }));
    place.cloud.end((await place.started("ci/test")).id, passed());
    await until("all of it", () => Object.values(place.last(commit)).filter((s) => s === "success").length === 3);
    expect(standbys).toEqual([]);
  });

  it("lose no push, and run none twice, wherever the standby is ended", async () => {
    await watching();
    await sleeps();
    await standby();
    // At another moment of what it does each time: as it hears the push, starts its run, its jobs, says how they ended.
    const commits: string[] = [];
    for (const ms of [0, 150, 400, 700, 1100]) {
      commits.push(place.push());
      await Bun.sleep(ms);
      const { length } = standbys;
      await standbys.at(-1)?.crash();
      await until("another in its place", () => standbys.length > length);
    }
    const last = commits.at(-1) as string;
    const done = new Set<string>();
    const endAll = () => {
      for (const { id } of place.cloud.started) {
        if (done.has(id)) continue;
        done.add(id);
        place.cloud.end(id, passed({ word: "yes" }));
      }
    };
    await until("the last push to be over", () => {
      endAll();
      const { build, test } = place.last(last);
      return build === "error" || test === "success" || test === "error";
    });
    // The computer has all of it once it is back, and goes on with what is left.
    const back = wakes();
    await until("no container", () => {
      // Of an older push, one may have begun after the last one's: a standby goes once none of its jobs runs.
      endAll();
      return host.container === undefined;
    });
    await said("the standby gave back");
    const jobs = back.jobs().filter((job) => job.commit === last);
    expect(jobs.map(({ name }) => name)).toContain("ci/build");
    await until("nothing to wait", () => {
      endAll();
      return Object.values(place.last(last)).every((state) => state !== "pending");
    });
    // No job of a push was started twice, on any of them, the computer too.
    const started = place.cloud.started.map(({ commit, name }) => `${commit} ${name}`);
    expect(started).toEqual([...new Set(started)]);
  }, 120_000);
});

describe("an agent that starts", () => {
  it("finishes a push's run that had no job yet, and runs the push no second time", async () => {
    const seen = place.push();
    const commit = place.push();
    // The one before it had fetched it, and was gone right after the run had begun: the head isn't kept as dealt with.
    const root = join(place.root, "web");
    await fetchCommit(root, commit, gitWith({ ...process.env, GIT_CONFIG_GLOBAL: place.gitconfig }));
    const { state } = place.laptop();
    const store = new Store(state);
    const planned = ["ci/build", "ci/test", "ci/mine"];
    const args = ["--report", "--on-remote", "--replace", "--project", "web", "--set", "all"];
    store.runBegan({
      ...{ id: "r1", project: "web", commit, branch: "main", repo: REPO, replaces: true },
      ...{ planned, left: planned, allowed: [], results: {} },
      how: { args: [...args, "--commit", commit, "--branch", "main", "--repo", REPO], root },
    });
    store.close();
    const its = place.router({ main: seen }, { lookMs: 500 });
    const build = await place.started("ci/build");
    await until("the head to be kept", () => readFileSync(its.p.watched, "utf8").includes(commit));
    place.cloud.end(build.id, passed({ word: "yes" }));
    place.cloud.end((await place.started("ci/test")).id, passed());
    await until("all of it", () => Object.values(place.last(commit)).filter((s) => s === "success").length === 3);
    expect(its.jobs().map(({ name, run }) => [name, run])).toEqual([
      ["ci/build", "r1"],
      ["ci/test", "r1"],
      ["ci/mine", "r1"],
    ]);
  });
});

describe("an agent that stops", () => {
  it("leaves a push that it was looking at to the next one", async () => {
    const seen = place.push();
    let fetches = () => {};
    let goOn = () => {};
    const looking = new Promise<void>((resolve) => {
      fetches = resolve;
    });
    const stopped = new Promise<void>((resolve) => {
      goOn = resolve;
    });
    const ran: (readonly string[])[] = [];
    const git = gitWith({ ...process.env, GIT_CONFIG_GLOBAL: place.gitconfig });
    const its = place.router(
      { main: seen },
      {},
      {
        git: async (args, cwd) => {
          const done = await git(args, cwd);
          if (args[0] === "fetch") {
            fetches();
            await stopped;
          }
          return done;
        },
        start: async (command) => {
          ran.push(command);
          return { code: 0, out: "", err: "" };
        },
      },
    );
    const commit = place.push();
    await looking;
    const over = its.agent.stop();
    goOn();
    await over;
    await Bun.sleep(300);
    // Its run would have found no agent, and started one. The head isn't kept as dealt with.
    expect([ran, readFileSync(its.p.watched, "utf8").includes(commit)]).toEqual([[], false]);
  });
});
