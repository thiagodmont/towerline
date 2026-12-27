import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Ended } from "../src/model.ts";
import { hashOf } from "../src/starterapi.ts";
import { FolderHost } from "./fixtures/folderhost.ts";
import { type Computer, Place } from "./fixtures/place.ts";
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
const began = performance.now();
const now = () => 1_000_000 + (performance.now() - began) * PACE;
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
          its = place.standby(JSON.parse(load), { lookMs: 200 });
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

/** The computer is on, as it was left. */
function wakes(): Computer {
  writeFileSync(place.laptop().starter, JSON.stringify({ address: host.address, key: KEY }), { mode: 0o600 });
  router = place.router(undefined, { starterTimes: { now: () => stands ?? now(), pace: PACE } });
  return router;
}
/** One that has watched its branches for a while, and whose starter knows the head it dealt with. */
async function watching(): Promise<Computer> {
  const head = place.push();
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

  it("know at once whose the pushes are, and which head was dealt with", async () => {
    const head = place.push();
    writeFileSync(place.laptop().starter, JSON.stringify({ address: host.address, key: KEY }), { mode: 0o600 });
    // Neither looks again by itself: what it knows, it knows as it happened.
    place.router(undefined, { starterTimes: { now, pace: 0.001 } }, { everyMs: 3_600_000 });
    await until("the starter to know its head", async () => (await host.read("router"))?.includes(head));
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
