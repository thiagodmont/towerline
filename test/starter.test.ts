import { describe, expect, it } from "bun:test";
import { LET_LIE_MS } from "../src/beats.ts";
import { BREAK_ANYWAY_MS, BREAK_EVERY_MS, Breaks, THERE_FOR_MS } from "../src/breaks.ts";
import { LENT_LIE_MS } from "../src/heard.ts";
import { ALONE_MS, Holding } from "../src/holding.ts";
import { WAIT_MS } from "../src/look.ts";
import {
  ANYWAY_MS,
  BACK_MS,
  BEAT_MS,
  type Beat,
  GAP_MS,
  parseBeat,
  SILENT_MS,
  type Stood,
  THERE_MS,
  WAKES_MS,
} from "../src/starter.ts";
import { WATCH_MS } from "../src/watch.ts";
import { REPO, World } from "./fixtures/world.ts";

const MINUTE = 60_000;
const API = "https://github.com/acme/api.git";

/** What a starter says of what a container starts from, once that is there. */
const KEYS = { keys: { lacks: {} } };
const PREPARED = { prepared: { version: "1.0.0", sent: "s1", ...KEYS } };
/** The turn of a router's next word, which each beat uses up. */
const TURN = expect.any(Number);
/** For how long there was a standby: its own tests are below. */
const STOOD = expect.any(Object);

/** A world whose router has been there for a while, having seen one push. */
async function world(seed?: number): Promise<World> {
  const its = new World(seed);
  its.outside.heads.main = "first";
  its.router.heads.main = "first";
  its.begin();
  await its.time.pass(5 * MINUTE);
  return its;
}

describe("whose a push is", () => {
  it("is the router's while it is there, with no container", async () => {
    const its = await world();
    const commit = its.push();
    await its.time.pass(5 * MINUTE);
    expect([its.taken, its.host.started]).toEqual([[["router", commit]], 0]);
    expect(its.router.last).toEqual({ schema: 1, yours: true, round: 0, turn: TURN, stood: STOOD, ...PREPARED });
  });

  it("is the standby's once the router is silent for two minutes, from the head that one dealt with", async () => {
    const its = await world();
    const before = its.push();
    await its.time.pass(MINUTE);
    its.router.sleeps();
    const commit = its.push();
    await its.time.pass(SILENT_MS - BEAT_MS - 5000);
    expect(its.host.started).toBe(0);
    await its.time.pass(MINUTE);
    expect(its.taken).toEqual([
      ["router", before],
      ["standby", commit],
    ]);
    expect([its.host.started, its.host.versions]).toEqual([1, ["1.0.0"]]);
    await its.time.pass(60 * MINUTE);
    expect(its.outside.started.get(commit)).toEqual(["standby"]);
  });

  it("is the router's again after a minute, once the standby takes no more, with what that one did", async () => {
    const its = await world();
    its.router.sleeps();
    const there = its.push();
    await its.time.pass(60 * MINUTE);
    its.router.wakes();
    await its.time.pass(1000);
    expect(its.router.last).toMatchObject({ yours: false, standby: { since: expect.any(Number) } });
    // It may sleep again in a moment.
    await its.time.pass(WAIT_MS + 4000);
    const meanwhile = its.push();
    await its.time.pass(BACK_MS - WAIT_MS - 6000);
    expect(its.taken).toEqual([
      ["standby", there],
      ["standby", meanwhile],
    ]);
    await its.time.pass(BEAT_MS + 3000);
    expect(its.router.last).toMatchObject({ yours: true });
    const here = its.push();
    await its.time.pass(10 * MINUTE);
    expect(its.taken.slice(2)).toEqual([["router", here]]);
    expect(its.router.jobs).toEqual({ [there]: "passed", [meanwhile]: "passed", [here]: "passed" });
    expect(its.router.logs).toEqual({ [there]: `log of ${there}`, [meanwhile]: `log of ${meanwhile}` });
    // All of it is over there: the container, and what was kept of it.
    expect([its.host.container, [...its.host.texts.keys()].sort()]).toEqual([undefined, ["router", "state"]]);
    expect(its.router.last).toEqual({ schema: 1, yours: true, round: 1, turn: TURN, stood: STOOD, ...PREPARED });
  });

  it("stays the standby's when the router wakes for less than a minute", async () => {
    const its = await world();
    its.router.sleeps();
    await its.time.pass(10 * MINUTE);
    its.router.wakes();
    await its.time.pass(40_000);
    its.router.sleeps();
    const commit = its.push();
    await its.time.pass(5 * MINUTE);
    expect([its.taken, its.host.started]).toEqual([[["standby", commit]], 1]);
  });

  it("stays the standby's all along when the router wakes for a moment again and again, as a Mac does asleep", async () => {
    const its = await world();
    its.router.sleeps();
    await its.time.pass(3 * MINUTE);
    const commits: string[] = [];
    for (const asleep of [80_000, 139_000, 100_000, 221_000]) {
      its.router.wakes();
      await its.time.pass(10_000);
      commits.push(its.push());
      await its.time.pass(35_000);
      its.router.sleeps();
      // One that comes as it wakes, and one between two wakes: each is taken in a moment.
      expect(its.taken).toEqual(commits.map((commit) => ["standby", commit]));
      commits.push(its.push());
      await its.time.pass(asleep);
      expect(its.taken).toEqual(commits.map((commit) => ["standby", commit]));
    }
    expect([its.host.started, its.both]).toEqual([1, []]);
    // Back for good, it has its pushes again within a minute and a half.
    its.router.wakes();
    await its.time.pass(BACK_MS + BEAT_MS + 1000);
    const here = its.push();
    await its.time.pass(20 * MINUTE);
    expect(its.taken.at(-1)).toEqual(["router", here]);
    expect([its.both, its.router.jobs]).toEqual([
      [],
      Object.fromEntries([...commits, here].map((commit) => [commit, "passed"])),
    ]);
  });

  it("is the router's at once when a standby still has work, and that comes once none of it runs", async () => {
    const its = await world();
    its.router.sleeps();
    const there = its.push();
    await its.time.pass(3 * MINUTE);
    // It runs for long.
    its.outside.start(there, "standby", 30 * MINUTE);
    its.router.wakes();
    await its.time.pass(3 * MINUTE);
    const here = its.push();
    await its.time.pass(3 * MINUTE);
    expect(its.taken.at(-1)).toEqual(["router", here]);
    expect([its.router.jobs[there], its.host.container === undefined]).toEqual([undefined, false]);
    await its.time.pass(30 * MINUTE);
    expect([its.router.jobs[there], its.host.container]).toEqual(["passed", undefined]);
  });

  it("is the router's when no starter answers, after a minute of it, also when it just woke", async () => {
    const its = await world();
    its.router.connected = false;
    const commit = its.push();
    await its.time.pass(MINUTE);
    expect(its.taken).toEqual([["router", commit]]);
    // The lease of the last answer ran out long ago: there was no moment without anyone.
    await its.time.pass(10 * MINUTE);
    expect(its.router.holding.holds(its.time.now)).toBe(true);
    // The starter doesn't hear it either, so there is a standby too: a push is the one's who sees it first.
    const next = its.push();
    await its.time.pass(MINUTE);
    expect(its.outside.started.get(next)).toHaveLength(1);
    its.router.sleeps();
    await its.time.pass(60 * MINUTE);
    // Not from what was so before it slept.
    its.router.wakes();
    await its.time.pass(30_000);
    expect(its.router.holding.holds(its.time.now)).toBe(false);
    await its.time.pass(MINUTE);
    expect(its.router.holding.holds(its.time.now)).toBe(true);
  });

  it("is the router's after ten minutes, whatever the standby does", async () => {
    const its = await world();
    its.router.sleeps();
    await its.time.pass(10 * MINUTE);
    its.failing.run = 1;
    its.failing.stop = 1;
    its.router.wakes();
    await its.time.pass(ANYWAY_MS - MINUTE);
    expect(its.router.last).toMatchObject({ yours: false, standby: { why: "stop failed" } });
    await its.time.pass(2 * MINUTE);
    expect(its.router.last).toMatchObject({ yours: true, shared: true });
    // It is stopped as soon as it can be.
    its.failing.stop = 0;
    await its.time.pass(6 * MINUTE);
    expect([its.host.container, its.router.last]).toEqual([
      undefined,
      { schema: 1, yours: true, round: 1, turn: TURN, stood: STOOD, ...PREPARED },
    ]);
  });

  it("is a standby's again after that, as those of a round that the router doesn't have", async () => {
    const its = await world();
    its.router.sleeps();
    await its.time.pass(10 * MINUTE);
    Object.assign(its.failing, { run: 1, stop: 1 });
    its.router.wakes();
    await its.time.pass(ANYWAY_MS + 2 * MINUTE);
    expect([its.router.last?.yours, its.router.holding.round]).toEqual([true, 1]);
    its.router.sleeps();
    await its.time.pass(3 * MINUTE);
    Object.assign(its.failing, { run: 0, stop: 0 });
    const there = its.push();
    await its.time.pass(10 * MINUTE);
    expect(its.outside.started.get(there)).toEqual(["standby"]);
    its.outside.start(there, "standby", 60 * MINUTE);
    its.router.wakes();
    await its.time.pass(5 * MINUTE);
    // It runs there still, and the router has its head.
    expect([its.router.heads.main, its.router.jobs, its.router.holding.round]).toEqual([there, {}, 2]);
    expect(its.taken.filter(([by]) => by === "router")).toEqual([]);
  });

  it("is the router's again, and never both's, when its short wakes go on for minutes with less than two between them", async () => {
    for (const asleep of [80_000, 100_000]) {
      const its = await world();
      its.router.sleeps();
      const commits = [its.push()];
      await its.time.pass(3 * MINUTE);
      // It works there all along, so its container is one that can be asked.
      its.outside.start(commits[0] as string, "standby", 60 * MINUTE);
      const shared: unknown[] = [];
      for (let wakes = 0; wakes < 12; wakes++) {
        its.router.wakes();
        for (let beats = 0; beats < 2; beats++) {
          await its.time.pass(20_000);
          shared.push(its.router.last?.shared);
        }
        commits.push(its.push());
        await its.time.pass(5000);
        its.router.sleeps();
        await its.time.pass(asleep);
      }
      expect([asleep, its.both, shared.filter((is) => is === true)]).toEqual([asleep, [], []]);
      // The first ones were the standby's, the last are the router's: it is there at least every two minutes.
      expect([its.taken.at(0)?.[0], its.taken.at(-1)?.[0]]).toEqual(["standby", "router"]);
      its.router.wakes();
      await its.time.pass(90 * MINUTE);
      // The first was given its long job above, beside its own start.
      const [, ...others] = commits.map((commit) => its.outside.started.get(commit));
      expect(others.map((by) => by?.length)).toEqual(others.map(() => 1));
      expect(commits.map((commit) => its.router.jobs[commit])).toEqual(commits.map(() => "passed"));
    }
  });

  it("stays the router's, once it has them, when it is silent for less than two minutes", async () => {
    // One whose standby still has work, and one whose standby can't be asked nor stopped.
    for (const failing of [{}, { run: 1, stop: 1 }]) {
      const its = await world();
      its.router.sleeps();
      const there = its.push();
      await its.time.pass(10 * MINUTE);
      its.outside.start(there, "standby", 90 * MINUTE);
      Object.assign(its.failing, failing);
      its.router.wakes();
      await its.time.pass(ANYWAY_MS + 2 * MINUTE);
      expect(its.router.last?.yours).toBe(true);
      its.router.sleeps();
      await its.time.pass(GAP_MS + 10_000);
      its.router.wakes();
      await its.time.pass(1000);
      expect(its.router.last?.yours).toBe(true);
      const here = its.push();
      await its.time.pass(2 * MINUTE);
      expect(its.taken.at(-1)).toEqual(["router", here]);
      // One that can't be asked may take the same (`Answer.shared`).
      if (!("run" in failing)) expect(its.both).toEqual([]);
    }
  });

  it("is the router's at once when its standby never started, however long that waits to be tried again", async () => {
    const its = await world();
    its.failing.start = 1;
    its.router.sleeps();
    await its.time.pass(60 * MINUTE);
    const commit = its.push();
    its.router.wakes();
    await its.time.pass(MINUTE);
    expect([its.taken, its.host.container]).toEqual([[["router", commit]], undefined]);
  });

  it("is no standby's when there is to be none", async () => {
    const its = await world();
    its.router.stand = false;
    await its.time.pass(MINUTE);
    its.router.sleeps();
    const commit = its.push();
    await its.time.pass(60 * MINUTE);
    expect([its.taken, its.host.started]).toEqual([[], 0]);
    its.router.wakes();
    await its.time.pass(MINUTE);
    expect(its.taken).toEqual([["router", commit]]);
  });
});

describe("what a container starts from", () => {
  it("is seen to while the router is there: at once for each version, and once a day", async () => {
    const its = await world();
    const { prepared } = its.host;
    expect([prepared, its.host.started]).toEqual([["1.0.0"], 0]);
    await its.time.pass(20 * 60 * MINUTE);
    expect(prepared).toHaveLength(1);
    await its.time.pass(5 * 60 * MINUTE);
    expect(prepared).toHaveLength(2);
    its.router.version = "1.1.0";
    await its.time.pass(3 * MINUTE);
    expect([prepared.slice(2), its.router.last?.prepared]).toEqual([
      ["1.1.0"],
      { version: "1.1.0", sent: "s1", ...KEYS },
    ]);
    // Never beside a container, however long that one stands.
    its.router.sleeps();
    await its.time.pass(3 * 24 * 60 * MINUTE);
    expect([prepared.length, its.host.started]).toEqual([3, 1]);
  });

  it("isn't needed for a standby that starts, and is tried ever less often while it can't be, saying why", async () => {
    const its = new World();
    let tries = 0;
    const { prepare } = its.host;
    its.host.prepare = (version) => {
      tries++;
      return prepare.call(its.host, version);
    };
    its.failing.prepare = 1;
    its.begin();
    await its.time.pass(3 * MINUTE);
    expect(its.router.last).toMatchObject({
      yours: true,
      prepared: { version: "1.0.0", sent: "s1", why: "prepare failed" },
    });
    await its.time.pass(24 * 60 * MINUTE);
    expect(tries).toBeGreaterThan(20);
    expect(tries).toBeLessThan(35);
    its.router.sleeps();
    await its.time.pass(10 * MINUTE);
    expect(its.host.started).toBe(1);
    its.router.wakes();
    its.failing.prepare = 0;
    await its.time.pass(2 * 60 * MINUTE);
    expect(its.router.last).toMatchObject(PREPARED);
    // Of another version, how often the one before failed says nothing.
    its.failing.prepare = 1;
    its.router.version = "1.1.0";
    await its.time.pass(10 * 60 * MINUTE);
    tries = 0;
    its.router.version = "1.2.0";
    await its.time.pass(5 * MINUTE);
    expect(tries).toBe(2);
  });

  it("is made again by a starter that was sent again, whatever the one before it said", async () => {
    const its = await world();
    let tries = 0;
    const { prepare } = its.host;
    its.host.prepare = (version) => {
      tries++;
      return prepare.call(its.host, version);
    };
    const again = async (sent: string) => {
      its.host.sent = sent;
      its.putAway();
      tries = 0;
      await its.time.pass(40_000);
      // What was prepared before isn't said to be ready now.
      expect(its.router.last).toEqual({ schema: 1, yours: true, round: 0, turn: TURN, stood: STOOD });
      await its.time.pass(5 * MINUTE);
    };
    await again("s2");
    expect([tries, its.router.last?.prepared]).toEqual([1, { version: "1.0.0", sent: "s2", ...KEYS }]);
    its.failing.prepare = 1;
    await again("s3");
    await its.time.pass(10 * 60 * MINUTE);
    const why = "prepare failed";
    expect(its.router.last?.prepared).toEqual({ version: "1.0.0", sent: "s3", why, ...KEYS });
    // Nor does it wait as long as after the last failure of the one before.
    await again("s4");
    expect([tries > 1, its.router.last?.prepared]).toEqual([true, { version: "1.0.0", sent: "s4", why, ...KEYS }]);
  });

  it("is seen to with the keys that a standby has: once a day, and each hour while they aren't enough", async () => {
    const its = await world();
    const { host, router } = its;
    const keys = () => router.last?.prepared?.keys;
    const hours = (n: number) => its.time.pass(n * 60 * MINUTE);
    expect([host.tried, keys()]).toEqual([[[REPO]], { lacks: {} }]);
    const expired = { lacks: { [REPO]: "it is expired" }, ends: 5 };
    host.keys = expired;
    await hours(20);
    expect(host.tried).toHaveLength(1);
    await hours(5);
    expect(router.last?.prepared).toEqual({ version: "1.0.0", sent: "s1", keys: expired });
    const { length } = host.tried;
    host.keys = { lacks: {}, ends: 9 };
    await hours(1.1);
    expect([host.tried.length, keys()]).toEqual([length + 1, { lacks: {}, ends: 9 }]);
    await hours(20);
    expect(host.tried).toHaveLength(length + 1);
    // What was known stays so while it can't be asked, which is tried each hour.
    its.failing.tries = 1;
    await hours(4.5);
    expect([host.tried.length, keys()]).toEqual([length + 2, { lacks: {}, ends: 9 }]);
    await hours(5.5);
    expect([host.tried.length, keys()]).toEqual([length + 7, { lacks: {}, ends: 9 }]);
    // Not with another sending, which may have other keys: until that is known it is asked each hour.
    host.sent = "s2";
    its.putAway();
    await hours(5.5);
    expect(router.last?.prepared).toEqual({ version: "1.0.0", sent: "s2" });
    expect(host.tried).toHaveLength(length + 13);
  });

  it("is no standby's for what its keys aren't enough for, as they were tried last", async () => {
    const its = await world();
    const { host, router } = its;
    const told: string[][] = [];
    const { run } = host;
    host.run = (args, input, ms) => {
      if (args[1] === "load")
        told.push(JSON.parse(input).standsFor.repositories.map((one: { repo: string }) => one.repo));
      return run.call(host, args, input, ms);
    };
    const away = async () => {
      router.sleeps();
      const commit = its.push();
      await its.time.pass(60 * MINUTE);
      router.wakes();
      await its.time.pass(5 * MINUTE);
      return its.outside.started.get(commit);
    };
    host.keys = { lacks: { [API]: "it doesn't have it" } };
    router.also(API);
    await its.time.pass(3 * MINUTE);
    expect([await away(), told]).toEqual([["standby"], [[REPO]]]);
    // With none left there would be nothing to do there: its pushes wait for the router.
    host.keys = { lacks: { [REPO]: "it is expired", [API]: "it is expired" } };
    await its.time.pass(61 * MINUTE);
    const { started } = host;
    expect([await away(), host.started, router.last?.standby]).toEqual([["router"], started, undefined]);
    // What they lack may be given while the router is away: that is asked at once, then each hour, and one is there after it.
    router.sleeps();
    const commit = its.push();
    const { length } = host.tried;
    await its.time.pass(5.5 * 60 * MINUTE);
    expect([host.tried.length - length, its.outside.started.get(commit)]).toEqual([6, undefined]);
    host.keys = { lacks: { [API]: "it doesn't have it" } };
    await its.time.pass(61 * MINUTE);
    expect([its.outside.started.get(commit), told.at(-1)]).toEqual([["standby"], [REPO]]);
    router.wakes();
    await its.time.pass(20 * MINUTE);
    // Nor is one told of less than it could be: they are tried again right before, which takes a moment.
    router.sleeps();
    host.keys = { lacks: {} };
    await its.time.pass(SILENT_MS + 20_000);
    expect(told.at(-1)).toEqual([REPO, API]);
    router.wakes();
    host.keys = { lacks: { [API]: "it doesn't have it" } };
    await its.time.pass(25 * 60 * MINUTE);
    expect(router.last?.prepared?.keys).toEqual(host.keys);
    // Nor is one started when they turn out to be enough for nothing then.
    router.sleeps();
    host.keys = { lacks: { [REPO]: "it is expired", [API]: "it is expired" } };
    const before = host.started;
    await its.time.pass(30 * MINUTE);
    expect(host.started).toBe(before);
    router.wakes();
    await its.time.pass(20 * MINUTE);
    told.length = 0;
    host.keys = { lacks: { [REPO]: "it is expired", [API]: "it is expired" } };
    await its.time.pass(25 * 60 * MINUTE);
    // Of another sending nothing is known yet: it may have other keys.
    host.sent = "s2";
    its.putAway();
    expect([await away(), told]).toEqual([["standby"], [[REPO, API]]]);
  });

  it("is tried again in an hour when its keys couldn't be, with what was known of them until then", async () => {
    const its = await world();
    const { host, router } = its;
    const lacks = { [REPO]: "it is expired" };
    host.keys = { lacks };
    await its.time.pass(25 * 60 * MINUTE);
    its.failing.tries = 1;
    router.also(API);
    await its.time.pass(3 * MINUTE);
    expect([host.tried.at(-1), router.last?.prepared?.keys]).toEqual([[REPO, API], { lacks }]);
    its.failing.tries = 0;
    host.keys = { lacks: { [API]: "it doesn't have it" } };
    await its.time.pass(62 * MINUTE);
    expect(router.last?.prepared?.keys).toEqual(host.keys);
    // Good for all as they were tried last, and then others are watched: it isn't good for those too.
    host.keys = { lacks: {} };
    await its.time.pass(62 * MINUTE);
    its.failing.tries = 1;
    router.also("https://github.com/acme/docs.git");
    await its.time.pass(3 * MINUTE);
    const { length } = host.tried;
    await its.time.pass(3 * 61 * MINUTE);
    expect(host.tried).toHaveLength(length + 3);
  });

  it("is seen to at once when the router has other repositories", async () => {
    const its = await world();
    const { tried } = its.host;
    its.router.also("https://github.com/acme/api.git");
    await its.time.pass(3 * MINUTE);
    expect(tried).toEqual([[REPO], [REPO, "https://github.com/acme/api.git"]]);
    // Those that it has as this is asked, not those that it had: this takes a minute.
    its.router.also("https://github.com/acme/docs.git");
    await its.time.pass(BEAT_MS + 1000);
    its.router.watched.pop();
    await its.time.pass(5 * MINUTE);
    expect(tried.at(-1)).toEqual([REPO, "https://github.com/acme/api.git"]);
    const { length } = tried;
    await its.time.pass(60 * MINUTE);
    expect(tried).toHaveLength(length);
  });

  it("isn't made for a router that wants no standby", async () => {
    const its = new World();
    its.router.stand = false;
    its.begin();
    await its.time.pass(60 * MINUTE);
    expect([its.host.prepared, its.router.last]).toEqual([
      [],
      { schema: 1, yours: true, round: 0, turn: TURN, stood: STOOD },
    ]);
  });
});

describe("what the router says that it holds", () => {
  it("counts for that round alone: the heads of a later one are said until it has those", async () => {
    const its = await world();
    its.router.sleeps();
    const commit = its.push();
    await its.time.pass(3 * MINUTE);
    its.outside.start(commit, "standby", 60 * MINUTE);
    const beat = { schema: 1, version: "1.0.0", standsFor: { repositories: [] }, stand: true } as unknown as Beat;
    const hear = async (more: Partial<Beat>) => {
      const answer = its.starter().hear({ ...beat, ...more });
      await its.time.pass(BEAT_MS);
      return answer;
    };
    for (let i = 0; i < 4; i++) await hear({});
    const heads = { [REPO]: { main: commit } };
    expect(await hear({ holds: 0 })).toMatchObject({ yours: true, round: 1, heads });
    expect(await hear({ holds: 1 })).not.toHaveProperty("heads");
    expect(await hear({})).not.toHaveProperty("heads");
  });

  it("leaves nothing of what a standby gave, in whatever order it has that", async () => {
    for (const order of [
      ["holds", "took"],
      ["took", "holds"],
    ]) {
      const its = await world();
      its.router.sleeps();
      its.push();
      await its.time.pass(30 * MINUTE);
      const beat = { schema: 1, version: "1.0.0", standsFor: { repositories: [] }, stand: true } as unknown as Beat;
      const hear = async (more: Partial<Beat>) => {
        const answer = its.starter().hear({ ...beat, ...more });
        await its.time.pass(BEAT_MS);
        return answer;
      };
      for (let i = 0; i < 4; i++) await hear({});
      const { parcel } = await hear({});
      expect([its.host.container, parcel?.logs.length, its.host.texts.size]).toEqual([undefined, 1, 5]);
      const has = { holds: { holds: 1 }, took: { took: parcel?.id } } as Record<string, Partial<Beat>>;
      for (const what of order) await hear(has[what] as Partial<Beat>);
      expect([...its.host.texts.keys()].sort()).toEqual(["router", "state"]);
    }
  });

  it("is nothing while a standby may take pushes that isn't heard any more", async () => {
    const its = await world();
    its.router.sleeps();
    const there = its.push();
    await its.time.pass(10 * MINUTE);
    its.outside.start(there, "standby", 60 * MINUTE);
    its.router.wakes();
    await its.time.pass(3 * MINUTE);
    expect([its.host.container?.takes, its.router.last?.yours]).toEqual([false, true]);
    its.router.sleeps();
    // It takes no more, then does again, which no one hears; and then it can't be asked nor stopped.
    await its.time.pass(SILENT_MS - 15_000);
    its.failing.answer = 1;
    while (its.host.container?.takes !== true) await its.time.pass(1000);
    Object.assign(its.failing, { run: 1, stop: 1 });
    its.router.wakes();
    await its.time.pass(5 * MINUTE);
    expect([its.host.started, its.host.container?.takes, its.router.last?.yours, its.both]).toEqual([
      ...[1, true, false],
      [],
    ]);
  });
});

describe("a standby that stands for long", () => {
  it("has its last copy kept, and those logs, and no other", async () => {
    const its = await world();
    its.router.sleeps();
    for (let i = 0; i < 10; i++) {
      its.push();
      await its.time.pass(20 * MINUTE);
    }
    const names = [...its.host.texts.keys()].map((name) => name.replace(/-.*/, "")).sort();
    expect(names).toEqual(["copy", "heads", "loaded", ...Array(10).fill("log"), "router", "state"]);
  });
});

describe("how long a standby stood in", () => {
  const HOUR = 60 * MINUTE;
  /** A world that begins at that time, for a while. */
  const from = async (at: number) => {
    const its = new World();
    its.time.now = at;
    its.begin();
    await its.time.pass(5 * MINUTE);
    return its;
  };
  /** Goes on until then, with nothing new meanwhile but for the last while. */
  const until = async (its: World, at: number) => {
    its.time.leap(at - 5 * MINUTE);
    await its.time.pass(5 * MINUTE);
  };
  /** Has its router sleep for so long, and be back for long enough. */
  const sleeps = async (its: World, ms: number) => {
    its.router.sleeps();
    await its.time.pass(ms);
    its.router.wakes();
    await its.time.pass(10 * MINUTE);
  };
  /** Its month, and the hours of it and of the one before. One starts after two minutes, and gives back in a few: some of a tenth. */
  const said = (its: World) => {
    const { month, ms, before } = its.router.last?.stood as Stood;
    return [month, ...[ms, before].map((time) => Math.round((10 * time) / HOUR) / 10)];
  };

  it("is counted while it is there, and added up over all there were", async () => {
    const its = await from(Date.UTC(2026, 11, 3));
    const began = its.router.last?.stood;
    expect(began).toEqual({ month: "2026-12", ms: 0, before: 0, since: expect.closeTo(Date.UTC(2026, 11, 3), -3) });
    // Silent for a moment, there is none.
    await sleeps(its, MINUTE);
    expect(its.router.last?.stood).toEqual(began as Stood);
    await sleeps(its, 5 * HOUR);
    const first = its.router.last?.stood as Stood;
    expect([said(its), first.since]).toEqual([["2026-12", 5, 0], began?.since as number]);
    // Not while the router is there.
    await its.time.pass(3 * HOUR);
    expect(its.router.last?.stood).toEqual(first);
    // The one that is there is counted too, before it ends, and once.
    its.router.sleeps();
    await its.time.pass(2 * HOUR);
    its.router.wakes();
    await its.time.pass(1000);
    expect([its.router.last?.standby === undefined, said(its)]).toEqual([false, ["2026-12", 7, 0]]);
    await its.time.pass(10 * MINUTE);
    expect([its.router.last?.standby === undefined, said(its)]).toEqual([true, ["2026-12", 7, 0]]);
  });

  it("is counted since the one that was there as the count began, with a starter from before it", async () => {
    // It comes while one stands in, and its router is heard before that one ends, or not.
    for (const isHeard of [true, false]) {
      const its = await from(Date.UTC(2026, 11, 3));
      const forget = () => {
        const { stood: _, ...older } = JSON.parse(its.host.texts.get("state") as string);
        its.host.texts.set("state", JSON.stringify(older));
      };
      its.router.sleeps();
      await its.time.pass(5 * HOUR);
      forget();
      its.router.wakes();
      while (!isHeard && its.host.container !== undefined) {
        await its.time.pass(1000);
        if (its.host.container !== undefined) forget();
      }
      await its.time.pass(10 * MINUTE);
      const { ms, since } = its.router.last?.stood as Stood;
      expect(said(its)).toEqual(["2026-12", 5, 0]);
      expect(since + ms).toBeLessThan(its.time.now);
    }
  });

  it("is each month's own, with the last one's beside it, and forgotten after that", async () => {
    const its = await from(Date.UTC(2026, 10, 28));
    await sleeps(its, 4 * HOUR);
    await until(its, Date.UTC(2026, 10, 30, 21));
    // Over the end of November: three hours of it, and two of December.
    await sleeps(its, 5 * HOUR);
    expect(said(its)).toEqual(["2026-12", 2, 7]);
    await until(its, Date.UTC(2027, 0, 1, 1));
    expect(said(its)).toEqual(["2027-01", 0, 2]);
    await sleeps(its, 3 * HOUR);
    await until(its, Date.UTC(2027, 2, 1, 1));
    expect(said(its)).toEqual(["2027-03", 0, 0]);
    // One that is there for all of a month and more.
    its.router.sleeps();
    await its.time.pass(10 * MINUTE);
    await until(its, Date.UTC(2027, 4, 1, 6));
    its.router.wakes();
    await its.time.pass(1000);
    expect(said(its)).toEqual(["2027-05", 6, 30 * 24]);
  });
});

describe("a host that sleeps, with its container", () => {
  /** A world whose standby stands in for its router, and whose host then slept for an hour, in which that one took a push. */
  const slept = async () => {
    const its = await world();
    const { router, host } = its;
    router.connected = false;
    router.sleeps();
    await its.time.pass(3 * MINUTE);
    const first = its.push();
    await its.time.pass(3 * MINUTE);
    host.sleeps();
    router.wakes();
    await its.time.pass(30 * MINUTE);
    const second = its.push();
    await its.time.pass(30 * MINUTE);
    host.wakes();
    return { its, first, second };
  };

  it("starts none for a router that only it didn't hear, and one once that is silent for two minutes more", async () => {
    const its = await world();
    const { router, host } = its;
    host.sleeps();
    await its.time.pass(60 * MINUTE);
    router.sleeps();
    host.wakes();
    await its.time.pass(SILENT_MS - 5000);
    expect(host.started).toBe(0);
    await its.time.pass(MINUTE);
    expect([host.started, host.container?.takes]).toEqual([1, true]);
  });

  it("goes on with the standby that it had, which takes no push until its router is heard or silent for long enough", async () => {
    const { its, first, second } = await slept();
    const { host, router } = its;
    await its.time.pass(MINUTE);
    const there = host.container;
    expect([host.started, there?.takes]).toEqual([1, false]);
    await its.time.pass(SILENT_MS - MINUTE - 5000);
    expect([host.container === there, there?.takes]).toEqual([true, false]);
    await its.time.pass(MINUTE);
    expect([host.container === there, there?.takes]).toEqual([true, true]);
    expect([its.outside.started.get(first), its.outside.started.get(second)]).toEqual([["standby"], ["router"]]);
    // It is heard at last, and all is that one's again.
    router.connected = true;
    await its.time.pass(30 * MINUTE);
    expect([host.container, router.jobs[first], router.last?.yours]).toEqual([undefined, "passed", true]);
  });

  it("gives all back when its router is heard as it wakes", async () => {
    const { its, first, second } = await slept();
    const { host, router } = its;
    router.connected = true;
    await its.time.pass(30 * MINUTE);
    expect([host.container, host.started]).toEqual([undefined, 1]);
    expect([router.jobs[first], router.jobs[second]]).toEqual(["passed", "passed"]);
  });
});

describe("a standby whose container is gone", () => {
  it("goes on from the last copy, and starts nothing twice", async () => {
    const its = await world();
    its.router.sleeps();
    const commit = its.push();
    await its.time.pass(3 * MINUTE);
    its.outside.start(commit, "standby", 30 * MINUTE);
    const { length } = its.outside.started.get(commit) as string[];
    its.host.crash();
    await its.time.pass(MINUTE);
    expect([its.host.started, its.host.container?.jobs]).toEqual([2, { [commit]: "running" }]);
    await its.time.pass(30 * MINUTE);
    expect(its.host.container?.jobs).toEqual({ [commit]: "passed" });
    expect(its.outside.started.get(commit)).toHaveLength(length);
  });

  it("goes on from the copy before when the starter is put away as it keeps the next", async () => {
    for (const what of ["copy", "heads", "log"]) {
      const its = await world();
      its.router.sleeps();
      const before = its.push();
      await its.time.pass(3 * MINUTE);
      its.outside.start(before, "standby", 5 * MINUTE);
      const { host } = its;
      const write = host.write.bind(host);
      let cut = false;
      host.write = async (name, text) => {
        if (cut || !name.startsWith(`${what}-`)) return write(name, text);
        cut = true;
        its.putAway();
        host.crash();
      };
      const commit = its.push();
      await its.time.pass(30 * MINUTE);
      const { jobs } = host.container ?? {};
      expect([what, cut, host.started, jobs?.[before], jobs?.[commit]]).toEqual([what, true, 2, "passed", "passed"]);
    }
  });

  it("isn't started again for a router that is there: that one goes on from the copy", async () => {
    const its = await world();
    its.router.sleeps();
    const commit = its.push();
    await its.time.pass(3 * MINUTE);
    its.outside.start(commit, "standby", 30 * MINUTE);
    its.host.crash();
    its.router.wakes();
    await its.time.pass(MINUTE);
    expect([its.host.started, its.router.jobs]).toEqual([1, { [commit]: "running" }]);
  });

  it("is tried again ever less often while it can't be started", async () => {
    const its = await world();
    its.failing.start = 1;
    its.router.sleeps();
    let tries = 0;
    const stop = its.host.stop.bind(its.host);
    its.host.stop = () => {
      tries++;
      return stop();
    };
    await its.time.pass(60 * MINUTE);
    expect(tries).toBeGreaterThan(10);
    expect(tries).toBeLessThan(30);
    its.failing.start = 0;
    const commit = its.push();
    await its.time.pass(6 * MINUTE);
    expect(its.outside.started.get(commit)).toEqual(["standby"]);
  });

  it("is given up after three looks that fail, however often it couldn't be started before", async () => {
    const its = await world();
    its.failing.start = 1;
    its.router.sleeps();
    await its.time.pass(30 * MINUTE);
    its.failing.start = 0;
    let fail = 0;
    const run = its.host.run.bind(its.host);
    its.host.run = async (args, input, ms) => {
      if (args[1] === "look" && fail-- > 0) throw new Error("its agent isn't there yet");
      return run(args, input, ms);
    };
    const after = async (looks: number) => {
      fail = looks;
      await its.time.pass(20 * MINUTE);
      return [its.host.started, its.host.container?.takes];
    };
    // It is slow to begin: its first two looks fail, and it is the same one that answers the third.
    expect(await after(2)).toEqual([1, true]);
    // Not those from before one that didn't, and not those at another.
    expect(await after(1)).toEqual([1, true]);
    expect(await after(3)).toEqual([2, true]);
    expect(await after(5)).toEqual([3, true]);
  });
});

describe("what was given back", () => {
  it("is gone on with by the next standby when the router never asked for it, and never once it did", async () => {
    for (const asked of [false, true]) {
      const its = await world();
      its.router.sleeps();
      const commit = its.push();
      await its.time.pass(30 * MINUTE);
      // Given back, and the router leaves before it says that it has it.
      const starter = its.starter();
      const parcel = starter.parcel.bind(starter);
      its.starter().parcel = async (id) => {
        if (asked) await parcel(id);
        its.router.sleeps();
        return "{}";
      };
      its.router.wakes();
      await its.time.pass(3 * MINUTE);
      starter.parcel = parcel;
      expect(its.router.jobs).toEqual({});
      await its.time.pass(10 * MINUTE);
      expect(its.host.container?.jobs).toEqual(asked ? {} : { [commit]: "passed" });
      its.router.wakes();
      await its.time.pass(5 * MINUTE);
      expect(its.router.jobs).toEqual({ [commit]: "passed" });
      expect([...its.host.texts.keys()].sort()).toEqual(["router", "state"]);
    }
  });
});

describe("a standby that gave its work back, the answer lost as its router left", () => {
  it("leaves the pushes that this one took meanwhile alone", async () => {
    const its = await world();
    its.router.sleeps();
    const there = its.push();
    await its.time.pass(3 * MINUTE);
    its.outside.start(there, "standby", 10 * MINUTE);
    its.router.wakes();
    await its.time.pass(3 * MINUTE);
    const here = its.push();
    await its.time.pass(MINUTE);
    expect(its.taken.at(-1)).toEqual(["router", here]);
    // It is heard once more with that head, and leaves as the last job ends.
    its.router.sleeps();
    its.outside.start(there, "standby", MINUTE);
    its.failing.answer = 1;
    await its.time.pass(SILENT_MS - 30_000);
    its.failing.answer = 0;
    await its.time.pass(10 * MINUTE);
    expect(its.host.container?.heads).toEqual({ main: here });
    expect(its.taken).toEqual([
      ["standby", there],
      ["router", here],
    ]);
  });
});

describe("pushes that a router lends to its standby", () => {
  it("are the standby's though it is there, until it takes them back, and what runs here goes on", async () => {
    const its = await world();
    const here = its.push();
    await its.time.pass(31_000);
    expect(its.router.jobs[here]).toBe("running");
    its.router.lends(true);
    expect(its.router.holding.holds(its.time.now)).toBe(false);
    const there = its.push();
    await its.time.pass(MINUTE);
    expect(its.router.last).toMatchObject({ yours: false, lent: true, standby: { since: expect.any(Number) } });
    expect(its.taken).toEqual([
      ["router", here],
      ["standby", there],
    ]);
    // For as long as that is so, and however long it is: also once the router is away and back, or its agent is another.
    // What its own hook runs has a moment to be said while it is there, and only then.
    const lies = [its.host.container?.lies];
    await its.time.pass(3 * ANYWAY_MS);
    its.router.sleeps();
    await its.time.pass(THERE_MS + WAIT_MS + 1000);
    lies.push(its.host.container?.lies);
    await its.time.pass(20 * MINUTE);
    its.router.wakes();
    await its.time.pass(5 * MINUTE);
    expect([...lies, its.host.container?.lies]).toEqual([true, false, true]);
    its.router.restarts();
    const later = its.push();
    await its.time.pass(3 * ANYWAY_MS);
    expect(its.outside.started.get(later)).toEqual(["standby"]);
    expect([its.router.holding.alone(its.time.now), its.router.overs, its.host.started]).toEqual([false, 0, 1]);
    expect(its.router.jobs[here]).toBe("passed");
    // Taken back, they are the router's in a minute, with what the standby did.
    its.router.lends(false);
    const long = its.time.now;
    while (!its.router.holding.holds(its.time.now)) await its.time.pass(1000);
    expect(its.time.now - long).toBeLessThan(MINUTE + WAIT_MS);
    expect([its.router.holding.shared(its.time.now), its.host.container?.takes === true]).toEqual([false, false]);
    const back = its.push();
    await its.time.pass(30 * MINUTE);
    expect(its.router.jobs).toEqual({ [here]: "passed", [there]: "passed", [later]: "passed", [back]: "passed" });
    expect([its.outside.started.get(back), its.host.container, its.both]).toEqual([["router"], undefined, []]);
  });

  it("are the standby's again when it is still ending what it did, from then on", async () => {
    const its = await world();
    its.router.lends(true);
    const first = its.push();
    while (!its.outside.started.has(first)) await its.time.pass(1000);
    its.outside.ends.set(first, its.time.now + 20 * MINUTE);
    its.router.lends(false);
    await its.time.pass(MINUTE + WAIT_MS);
    // Its container is there for as long as its job runs.
    expect([its.router.holding.holds(its.time.now), its.host.container?.takes]).toEqual([true, false]);
    const here = its.push();
    await its.time.pass(31_000);
    its.router.lends(true);
    const there = its.push();
    await its.time.pass(2 * MINUTE);
    expect(its.taken).toEqual([
      ["standby", first],
      ["router", here],
      ["standby", there],
    ]);
    expect([its.host.started, its.both]).toEqual([1, []]);
  });

  it("aren't lent by a word that comes late, nor taken back by one", async () => {
    const its = await world();
    const { time } = its;
    const starter = its.starter();
    const beat = (lend?: Beat["lend"], change: Partial<Beat> = {}): Beat => ({
      ...{ schema: 1, version: "1.0.0", stand: true, ...(lend === undefined ? {} : { lend }), ...change },
      standsFor: {
        repositories: [{ project: "web", repo: REPO, watch: {}, heads: {} }],
      } as unknown as Beat["standsFor"],
    });
    const says = async (...its: Parameters<typeof beat>) => {
      const said = starter.hear(beat(...its));
      await time.pass(1000);
      const { yours, lent = false, turn } = await said;
      return { yours, lent, turn: turn as number };
    };
    its.router.sleeps();
    const { turn } = await says({ on: false, turn: -1 });
    // The router asked for it, gave that beat up, and was told otherwise before it came: both said it with the same turn.
    const next = await says({ on: false, turn });
    expect(next).toEqual({ yours: true, lent: false, turn: turn + 1 });
    expect(await says({ on: true, turn })).toEqual(next);
    // Lent, what was said before comes too late as well. One whose word doesn't count hears what to say it with.
    const lent = { yours: false, lent: true, turn: turn + 2 };
    expect(await says({ on: true, turn: turn + 1 })).toEqual(lent);
    for (const old of [turn, turn + 1, -1]) expect(await says({ on: false, turn: old })).toEqual(lent);
    expect(await says({ on: true, turn: turn + 2 })).toEqual({ ...lent, turn: turn + 3 });
    // One that wants no standby has it so at once, and a router from before this lends nothing.
    expect((await says({ on: true, turn: turn + 3 }, { stand: false })).lent).toBe(false);
    expect((await says({ on: true, turn: turn + 4 })).lent).toBe(true);
    expect((await says()).lent).toBe(false);
  });

  it("are taken back by the router itself when no standby works for ten minutes, and not before", async () => {
    const its = await world();
    its.failing.start = 1;
    its.router.lends(true);
    const commit = its.push();
    await its.time.pass(ANYWAY_MS - MINUTE);
    expect([its.router.overs, its.taken]).toEqual([0, []]);
    // One that works for a moment begins that anew.
    its.failing.start = 0;
    await its.time.pass(6 * MINUTE);
    expect([its.router.overs, its.taken]).toEqual([0, [["standby", commit]]]);
    its.failing.start = 1;
    its.host.crash();
    await its.time.pass(ANYWAY_MS + 3 * MINUTE);
    expect([its.router.overs, its.router.lent]).toEqual([1, false]);
    const here = its.push();
    await its.time.pass(5 * MINUTE);
    expect(its.taken.at(-1)).toEqual(["router", here]);
    // Where nothing could be heard with its keys, none starts, and nobody waits for it for longer.
    const other = new World();
    other.host.keys = { lacks: { [REPO]: "it is expired" } };
    other.begin();
    await other.time.pass(5 * MINUTE);
    other.router.lends(true);
    await other.time.pass(ANYWAY_MS + MINUTE);
    expect([other.router.overs, other.host.started]).toEqual([1, 0]);
  });

  it("are run by what is set on the router now, though that changes meanwhile, and what runs goes on", async () => {
    const its = await world();
    its.router.lends(true);
    const first = its.push();
    while (!its.outside.started.has(first)) await its.time.pass(1000);
    its.outside.ends.set(first, its.time.now + 20 * MINUTE);
    const { router, host } = its;
    const isNew = async () => {
      const before = host.started;
      await its.time.pass(2 * MINUTE);
      return host.started > before;
    };
    // What says nothing of what is to run is no reason, nor a repository that can't be read for a moment.
    router.heads.other = "a head";
    router.containers = true;
    expect(await isNew()).toBe(false);
    router.also(API);
    expect(await isNew()).toBe(true);
    expect(host.container?.hears).toEqual({ [REPO]: {}, [API]: { main: "all" } });
    router.watched.reverse();
    expect(await isNew()).toBe(false);
    const web = router.watched.pop() as (typeof router.watched)[number];
    expect(await isNew()).toBe(false);
    router.watched.unshift(web);
    expect([await isNew(), host.started, host.container?.hears]).toEqual([
      ...[false, 2],
      { [REPO]: {}, [API]: { main: "all" } },
    ]);
    // Whatever a branch is called.
    web.watch = { containers: "all" };
    expect([await isNew(), host.container?.hears[REPO]]).toEqual([true, { containers: "all" }]);
    // Another Towerline there may not be on npm yet: it comes with what is another by its settings.
    router.version = "1.1.0";
    const second = its.push();
    expect(await isNew()).toBe(false);
    router.most = 1;
    expect(await isNew()).toBe(true);
    expect(host.versions).toEqual(["1.0.0", "1.0.0", "1.0.0", "1.1.0"]);
    // Its starter is put away as it hears of it, at whichever step: it is known all the same.
    its.failing.away = 0.3;
    for (let most = 2; most < 12; most++) {
      const before = host.started;
      router.most = most;
      await its.time.pass(6 * MINUTE);
      expect([most, host.started > before]).toEqual([most, true]);
    }
    its.failing.away = 0;
    expect([...its.outside.started]).toEqual([
      [first, ["standby"]],
      [second, ["standby"]],
    ]);
    expect(its.router.overs).toBe(0);
    await its.time.pass(ANYWAY_MS);
    const { started } = host;
    its.router.lends(false);
    await its.time.pass(30 * MINUTE);
    expect([its.router.jobs, host.started]).toEqual([{ [first]: "passed", [second]: "passed" }, started]);
  });

  it("keep their standby though a repository is watched that its token isn't enough for", async () => {
    const its = await world();
    its.host.keys = { lacks: { [API]: "it doesn't have it" } };
    its.router.also(API);
    await its.time.pass(3 * MINUTE);
    its.router.lends(true);
    await its.time.pass(30 * MINUTE);
    expect([its.host.started, its.host.container?.hears]).toEqual([1, { [REPO]: {} }]);
  });

  it("are the standby's still while the router is heard and hears nothing, whenever they come", async () => {
    const its = await world();
    its.router.lends(true);
    await its.time.pass(2 * MINUTE);
    its.failing["beat answered"] = 1;
    await its.time.pass(2 * MINUTE);
    expect(its.router.holding.alone(its.time.now)).toBe(true);
    const pushes: string[] = [];
    for (let i = 0; i < 100; i++) {
      pushes.push(its.push());
      await its.time.pass(2 * MINUTE + i * 700);
    }
    expect(its.taken).toEqual(pushes.map((commit) => ["standby", commit]));
  });

  it("are run by the router while its starter doesn't answer, and lent again once it does", async () => {
    const its = await world();
    its.router.lends(true);
    await its.time.pass(2 * MINUTE);
    its.router.connected = false;
    await its.time.pass(2 * MINUTE);
    expect(its.router.holding.alone(its.time.now)).toBe(true);
    its.router.connected = true;
    await its.time.pass(MINUTE);
    expect([its.router.holding.holds(its.time.now), its.router.last]).toEqual([
      false,
      expect.objectContaining({ lent: true, yours: false }),
    ]);
    // A starter from before this knows nothing of it.
    const { holding } = its.router;
    holding.asks(its.time.now);
    holding.answered(its.time.now, { yours: true, round: 0 });
    expect([holding.over, holding.isMisheard, holding.holds(its.time.now)]).toEqual([
      ...["its starter is from before this", false],
      false,
    ]);
  });
});

describe("what a standby does that routes for good", () => {
  /** A world whose router lends its pushes for good, and one push of it. */
  const lent = async () => {
    const its = await world();
    its.router.works = true;
    its.router.lends(true);
    const first = its.push();
    await its.time.pass(20 * MINUTE);
    return { its, first };
  };

  it("comes to the router once an hour, when it is quiet, and it goes on", async () => {
    const { its, first } = await lent();
    const { router, host } = its;
    expect([router.jobs, router.brought]).toEqual([{}, 0]);
    await its.time.pass(BREAK_EVERY_MS - 20 * MINUTE);
    expect(router.brought).toBe(0);
    await its.time.pass(BEAT_MS + 1000);
    expect([router.brought, router.lent]).toEqual([1, true]);
    // It takes no longer than a container takes to be started, and what is pushed meanwhile is that one's.
    const there = its.push();
    await its.time.pass(2 * MINUTE);
    expect([its.taken, router.jobs]).toEqual([
      [
        ["standby", first],
        ["standby", there],
      ],
      { [first]: "passed" },
    ]);
    await its.time.pass(20 * MINUTE);
    expect([router.breaks.on, host.started, host.container?.takes]).toEqual([false, 2, true]);
    await its.time.pass(BREAK_EVERY_MS);
    expect([router.jobs[there], router.brought]).toEqual(["passed", 2]);
    // With nothing done since, there is nothing to bring.
    await its.time.pass(5 * BREAK_EVERY_MS);
    expect([router.brought, host.started, router.overs, its.both]).toEqual([2, 3, 0, []]);
  });

  it("doesn't come to a router that woke for a moment, nor to one whose user takes the pushes back or only lends them", async () => {
    const { its, first } = await lent();
    const { router } = its;
    const isOn = () => router.breaks.on;
    await its.time.pass(10 * MINUTE);
    router.sleeps();
    await its.time.pass(BREAK_EVERY_MS);
    for (let wakes = 0; wakes < 5; wakes++) {
      router.wakes();
      await its.time.pass(THERE_FOR_MS - MINUTE);
      router.sleeps();
      await its.time.pass(3 * MINUTE);
    }
    expect([router.brought, router.jobs]).toEqual([0, {}]);
    router.works = false;
    router.wakes();
    await its.time.pass(3 * BREAK_EVERY_MS);
    expect(router.brought).toBe(0);
    router.works = true;
    while (!isOn()) await its.time.pass(1000);
    expect(router.brought).toBe(1);
    router.lends(false);
    expect(isOn()).toBe(false);
    await its.time.pass(10 * MINUTE);
    expect([router.jobs[first], isOn(), its.host.container]).toEqual(["passed", false, undefined]);
  });

  it("comes after half a day though it is never quiet, and it goes on after an hour of waiting for a job", async () => {
    const { its } = await lent();
    const { router, host } = its;
    const long = its.push();
    while (!its.outside.started.has(long)) await its.time.pass(1000);
    its.outside.ends.set(long, its.time.now + 24 * BREAK_EVERY_MS);
    await its.time.pass(BREAK_ANYWAY_MS - BREAK_EVERY_MS);
    expect(router.brought).toBe(0);
    await its.time.pass(BREAK_EVERY_MS);
    expect([router.brought, router.breaks.on]).toEqual([1, true]);
    await its.time.pass(BREAK_EVERY_MS + MINUTE);
    expect([router.breaks.on, router.jobs[long], host.started, host.container?.takes]).toEqual([
      false,
      undefined,
      1,
      true,
    ]);
    await its.time.pass(20 * BREAK_EVERY_MS);
    expect([router.jobs[long], router.lent, router.overs]).toEqual(["passed", true, 0]);
  });

  it("goes on with the router's new version, once one is ready", async () => {
    const { its } = await lent();
    const { router, host } = its;
    router.version = "1.1.0";
    its.failing.prepare = 1;
    await its.time.pass(BREAK_EVERY_MS);
    // None could start: the pushes stay the router's, and are lent still.
    const here = its.push();
    await its.time.pass(3 * ANYWAY_MS);
    expect([its.taken.at(-1), router.jobs[here]]).toEqual([["router", here], "passed"]);
    expect([router.breaks.on, router.lent, router.overs, router.holding.holds(its.time.now)]).toEqual([
      ...[true, true, 0],
      true,
    ]);
    its.failing.prepare = 0;
    await its.time.pass(BREAK_EVERY_MS);
    expect([router.breaks.on, host.versions]).toEqual([false, ["1.0.0", "1.1.0"]]);
  });

  it("is waited for by what the starter says, whatever else there is", () => {
    const its = { since: 0, version: "1.0.0", repositories: [REPO, API], took: "w1" };
    const prepared = { version: "1.0.0", sent: "s1", keys: { lacks: {} } };
    const jobs = { running: 0, waiting: 0, ended: 1 };
    const lent = { yours: false, lent: true as const, standby: { since: 0, jobs }, prepared };
    const H = BREAK_EVERY_MS;
    /** Whether one begins with that answer, for a router that is heard since `there`. */
    const begins = (answer: object, now = H, there = now - THERE_FOR_MS, change: object = {}) => {
      const breaks = new Breaks();
      for (let at = there; at < now; at += BEAT_MS) breaks.hears(at, its, { yours: false });
      return breaks.hears(now, { ...its, ...change }, { ...lent, ...answer }) && breaks.on;
    };
    const of = (change: object) => ({ standby: { since: 0, jobs: { ...jobs, ...change } } });
    expect([begins({}), begins({}, H - 1), begins({}, H, H - THERE_FOR_MS + 1)]).toEqual([true, false, false]);
    expect([{ lent: undefined }, { standby: undefined }, { standby: { since: 0 } }].map((one) => begins(one))).toEqual([
      ...[false, false],
      false,
    ]);
    expect([begins({ standby: { since: 0, jobs, why: "no" } }), begins({}, H, undefined, { since: 1 })]).toEqual([
      ...[false, false],
    ]);
    // Nothing done is no reason, but another version is, and a job that only waits: the router may be the one that can run it.
    expect([begins(of({ ended: 0 })), begins(of({ ended: undefined })), begins(of({ ended: 0, waiting: 1 }))]).toEqual([
      ...[false, false, true],
    ]);
    const old = { prepared: { ...prepared, version: "0.9.0" } };
    expect(begins({ ...old, ...of({ ended: 0 }) })).toBe(true);
    expect(begins({ ...of({ ended: 0 }), prepared: undefined })).toBe(true);
    expect([begins({ ...old, ...of({ running: 1 }) }), begins(of({ running: 1 }), BREAK_ANYWAY_MS)]).toEqual([
      ...[false, true],
    ]);
    // One that is on is over with this answer, so long after it began.
    const ends = (answer: object, after = MINUTE) => {
      const breaks = new Breaks();
      for (let at = 0; at <= H; at += BEAT_MS) breaks.hears(at, its, lent);
      expect(breaks.on).toBe(true);
      return breaks.hears(H + after, its, { yours: true, prepared, ...answer }) && !breaks.on;
    };
    expect([ends({}), ends({ parcel: { id: "w1", logs: [] } }), ends({ yours: false })]).toEqual([true, true, false]);
    expect([ends({ parcel: { id: "w2", logs: [] } }), ends({ prepared: undefined }), ends(old)]).toEqual([
      ...[false, false, false],
    ]);
    const lacks = (...repos: string[]) => ({
      prepared: { ...prepared, keys: { lacks: Object.fromEntries(repos.map((repo) => [repo, "no"])) } },
    });
    expect([ends(lacks(REPO)), ends(lacks(REPO, API))]).toEqual([true, false]);
    expect(ends({ prepared: { ...prepared, why: "no" } })).toBe(false);
    const { standby } = lent;
    expect([ends({ standby }, H - 1), ends({ standby }, H), ends({ standby: { since: 0, why: "no" } }, H)]).toEqual([
      ...[false, true, false],
    ]);
  });
});

describe("whatever happens", () => {
  it("each push runs once, no two hold them, and all ends with the router", async () => {
    let lost = 0;
    let there = 0;
    let aways = 0;
    let lent = 0;
    let brought = 0;
    let slept = 0;
    for (let seed = 1; seed <= 80; seed++) {
      const its = await world(seed);
      const { random, time, router, host } = its;
      Object.assign(its.failing, { start: 0.1, stop: 0.1, run: 0.05, answer: 0.05, beat: 0.1 });
      Object.assign(its.failing, { "beat answered": 0.1, parcel: 0.2, prepare: 0.3, away: 0.01, late: 0.05 });
      for (let hour = 0; hour < 60; hour++) {
        const what = random();
        if (what < 0.25) router.sleeps();
        else if (what < 0.4) router.wakes();
        else if (what < 0.5) {
          router.sleeps();
          for (let wakes = Math.ceil(random() * 4); wakes > 0; wakes--) {
            await time.pass(random() * 4 * MINUTE);
            router.wakes();
            if (random() < 0.5) its.push();
            await time.pass(random() * MINUTE);
            router.sleeps();
          }
        } else if (what < 0.55) host.crash();
        else if (what < 0.6) its.putAway();
        else if (what < 0.7) {
          router.works = random() < 0.7;
          router.lends(!router.lent);
        } else if (what < 0.73) router.restarts();
        else if (seed % 2 === 0 && what < 0.8) {
          // Its host is a machine of the user's own.
          host.sleeps();
          if (random() < 0.7) its.push();
          await time.pass(random() * (random() < 0.5 ? 5 : 600) * MINUTE);
          host.wakes();
        } else its.push(["main", "next", "fix"][Math.floor(random() * 3)]);
        const long = random();
        await time.pass(random() * (long < 0.5 ? 2 : long < 0.95 ? 15 : 240) * MINUTE);
      }
      for (const what of Object.keys(its.failing)) its.failing[what] = 0;
      if (router.lent) lent++;
      router.lends(false);
      router.wakes();
      await time.pass(60 * MINUTE);
      const at = `seed ${seed}`;
      const twice = [...its.outside.started].filter(([, by]) => by.length > 1);
      expect([at, twice, its.both]).toEqual([at, [], []]);
      // The last push of each branch, which no newer one took the place of, was run, or is said to be lost.
      for (const [branch, head] of Object.entries(its.outside.heads))
        expect([at, branch, head === "first" || ["passed", "lost"].includes(router.jobs[head] ?? "none")]).toEqual([
          ...[at, branch],
          true,
        ]);
      // All that ran anywhere is known here, and nothing is left there. One is `lost` when its container was gone before
      // it could say where it runs.
      for (const [commit] of its.outside.started)
        expect([at, commit, router.jobs[commit]]).toEqual([at, commit, expect.stringMatching(/^(passed|lost)$/)]);
      expect([at, host.container, router.last]).toEqual([
        at,
        undefined,
        { schema: 1, yours: true, round: expect.any(Number), turn: TURN, stood: STOOD, ...PREPARED },
      ]);
      expect([at, [...host.texts.keys()].sort()]).toEqual([at, ["router", "state"]]);
      aways += its.aways;
      slept += host.slept;
      brought += router.brought;
      lost += Object.values(router.jobs).filter((state) => state === "lost").length;
      there += its.taken.filter(([by]) => by === "standby").length;
    }
    // Only those whose container was gone as they were being started.
    expect([there > 100, lost < there / 5, aways > 1000, lent > 10, brought > 15, slept > 100]).toEqual([
      ...[true, true, true, true],
      ...[true, true],
    ]);
  }, 60_000);
});

describe("the times", () => {
  it("fit into each other", () => {
    // A look that says to take no more is answered before the router takes any.
    expect(WAIT_MS).toBeLessThan(BACK_MS);
    // One beat that is lost makes no router away.
    expect(2 * BEAT_MS).toBeLessThan(GAP_MS);
    expect(GAP_MS).toBeLessThan(SILENT_MS);
    // A standby that can be asked was told to take no more before its router takes them anyway.
    expect(WAKES_MS + SILENT_MS + WAIT_MS).toBeLessThan(ANYWAY_MS);
    // A push of a router that only lent them lies until the standby's next look at the branches, and no longer.
    expect(LENT_LIE_MS).toBeLessThan(WATCH_MS);
    // One beat that is lost doesn't make the standby take at once what its router's hook starts.
    expect(THERE_MS).toBeGreaterThan(BEAT_MS);
    // When a router that lent them hears no starter, the standby has dealt with a head before that one takes it: at most this long
    // after the last beat that arrived, and at least this long after it.
    const lies = Math.ceil(LET_LIE_MS / WATCH_MS) * WATCH_MS;
    expect(THERE_MS + WAIT_MS + WATCH_MS).toBeLessThan(BEAT_MS + ALONE_MS + lies);
    // When it is heard, and hears nothing, the standby lets each lie as long as that lasts: it has decided at its second look, and
    // each sees a push up to a look later than the other.
    expect(WATCH_MS + Math.ceil(LENT_LIE_MS / WATCH_MS) * WATCH_MS).toBeLessThan(lies);
  });

  it("end a router's hold before the starter calls it away, and when it slept", () => {
    const holding = new Holding();
    expect(holding.holds(0)).toBe(false);
    holding.asks(0);
    expect(holding.answered(0, { yours: true, round: 3 })).toBe(true);
    // Not before it has the heads.
    expect([holding.holds(1), holding.round]).toEqual([false, undefined]);
    holding.took(0, { round: 3 });
    expect([holding.holds(1), holding.round]).toEqual([true, 3]);
    expect([holding.holds(SILENT_MS - 20_000), holding.holds(SILENT_MS - 1)]).toEqual([true, false]);
    holding.asks(BEAT_MS);
    expect(holding.answered(BEAT_MS, { yours: true, round: 3 })).toBe(false);
    expect(holding.holds(SILENT_MS)).toBe(true);
    // Its clock was set back: how long ago it asked isn't known any more, also not once it asks again.
    expect(holding.holds(0)).toBe(false);
    holding.asks(0);
    expect(holding.holds(1)).toBe(false);
    expect(holding.answered(0, { yours: true, round: 3 })).toBe(true);
    holding.took(0, { round: 3 });
    expect([holding.holds(1), holding.shared(1)]).toEqual([true, false]);
    holding.answered(BEAT_MS, { yours: true, round: 3, shared: true });
    expect(holding.shared(BEAT_MS)).toBe(true);
    holding.asks(2 * BEAT_MS);
    expect(holding.answered(2 * BEAT_MS, { yours: false, round: 4 })).toBe(false);
    expect([holding.holds(2 * BEAT_MS), holding.shared(2 * BEAT_MS), holding.round]).toEqual([false, false, undefined]);
  });

  it("have a router go on without a starter that never gives the pushes back, by its clock, and only then", () => {
    const holding = new Holding();
    const theirs = (at: number, yours = false) => {
      holding.asks(at);
      holding.answered(at, { yours, round: 1 });
      return [holding.holds(at), holding.shared(at)];
    };
    const beats = (from: number, to: number) => {
      const taken: number[] = [];
      for (let at = from; at <= to; at += BEAT_MS) if (theirs(at)[0]) taken.push(at);
      return taken;
    };
    // Longer than the starter waits itself, and from then on, as one that a standby may take the same pushes beside.
    expect(beats(0, ANYWAY_MS + 4 * MINUTE)).toEqual([]);
    expect(theirs(ANYWAY_MS + 5 * MINUTE)).toEqual([true, true]);
    // Once it gives them back, or the computer slept, it has as long again.
    theirs(ANYWAY_MS + 6 * MINUTE, true);
    expect(beats(ANYWAY_MS + 7 * MINUTE, 2 * ANYWAY_MS + 11 * MINUTE)).toEqual([]);
    expect(beats(4 * ANYWAY_MS, 5 * ANYWAY_MS + 4 * MINUTE)).toEqual([]);
    // As it does when its clock was set back.
    expect(beats(0, ANYWAY_MS + 4 * MINUTE)).toEqual([]);
  });

  it("have a router that lends its pushes wait for them for as long as its standby works, and then have them anew", () => {
    const holding = new Holding();
    const is = { yours: false, round: 2, turn: 1, lent: true as const };
    const works = { since: 0 };
    const hears = (at: number, more: object = {}) => {
      holding.asks(at);
      holding.answered(at, { ...is, standby: works, ...more });
      return [holding.holds(at), holding.shared(at), holding.over];
    };
    holding.asks(0);
    holding.answered(0, { yours: true, round: 1, turn: 0 });
    holding.took(0, { round: 1 });
    holding.lends(true);
    // Its round is said until the starter knows, and nothing that comes late gives it the pushes.
    expect([holding.holds(1), holding.round, holding.isMisheard]).toEqual([false, 1, true]);
    expect([holding.lend(false), holding.lend(true)]).toEqual([
      { on: true, turn: -1 },
      { on: true, turn: 0 },
    ]);
    let at = BEAT_MS;
    for (; at <= 3 * ANYWAY_MS; at += BEAT_MS) expect(hears(at)).toEqual([false, false, undefined]);
    holding.took(at, { round: 2 });
    expect([holding.holds(at), holding.round, holding.isMisheard]).toEqual([false, undefined, false]);
    // One that doesn't work has as long as a starter waits, from the first that said so.
    const why = { standby: { since: 0, why: "no room" } };
    const from = at;
    for (; at < from + ANYWAY_MS; at += BEAT_MS) expect(hears(at, why)[2]).toBeUndefined();
    expect(hears(at, why)[2]).toBe("its standby doesn't work: no room");
    // Taken back, how long the starter had them doesn't count: they come in a minute, not at once.
    holding.lends(false);
    expect([holding.over, holding.lend(true)]).toEqual([undefined, { on: false, turn: 1 }]);
    expect(hears(at + BEAT_MS)).toEqual([false, false, undefined]);
    expect(hears(at + 2 * BEAT_MS, { yours: true, lent: undefined, standby: undefined })[0]).toBe(false);
    holding.took(at + 2 * BEAT_MS, { round: 3 });
    expect(holding.holds(at + 2 * BEAT_MS)).toBe(true);
  });

  it("have a router count anew for how long a starter keeps the pushes, once that one was silent", () => {
    const after = (silent: number) => {
      const holding = new Holding();
      const theirs = (at: number) => {
        holding.asks(at);
        holding.answered(at, { yours: false, round: 1 });
        return holding.holds(at);
      };
      theirs(0);
      // It says so again each half minute, but for this long.
      let at = BEAT_MS;
      for (; at <= silent; at += BEAT_MS / 2) {
        holding.asks(at);
        holding.unanswered();
      }
      for (; at < ANYWAY_MS + 5 * MINUTE; at += BEAT_MS) theirs(at);
      return theirs(ANYWAY_MS + 5 * MINUTE);
    };
    // A minute of silence is none for the starter, which counts from before it still.
    expect([after(MINUTE), after(4 * MINUTE)]).toEqual([true, false]);
  });

  it("have a router go on alone by its clock, also when that was set back", () => {
    const holding = new Holding();
    const silent = (at: number) => {
      holding.asks(at);
      holding.unanswered();
      return holding.holds(at);
    };
    expect([silent(500_000), silent(0), silent(15_000), silent(43_999), silent(44_000)]).toEqual([
      ...[false, false, false, false, true],
    ]);
  });
});

describe("what a router says", () => {
  it("is checked as far as it is used", () => {
    const beat = { schema: 1, version: "0.32.0", standsFor: { repositories: [{}] }, stand: true };
    expect(parseBeat({ ...beat, holds: 2, took: "w1", more: 1 })).toEqual({ ...beat, holds: 2, took: "w1" } as never);
    expect(parseBeat(beat)).toEqual(beat as never);
    for (const [its, why] of [
      [{ schema: 2 }, "isn't what a router says"],
      [{ version: "$(id)" }, "`version`"],
      [{ standsFor: { repositories: [1] } }, "`standsFor`"],
      [{ stand: 1 }, "`stand`"],
      [{ holds: "1" }, "`holds`"],
      [{ took: 1 }, "`took`"],
    ] as const) {
      expect(parseBeat({ ...beat, ...its })).toContain(why);
    }
  });
});
