import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AboutRouter, Beats, type BeatsOptions, heardOf, LET_LIE_MS, standsForOf } from "../src/beats.ts";
import { BREAK_EVERY_MS, THERE_FOR_MS } from "../src/breaks.ts";
import { makeCertificate } from "../src/certificate.ts";
import type { MachineView } from "../src/machines.ts";
import { parseStandsFor, type StandsFor } from "../src/standby.ts";
import { ANYWAY_MS, type Answer, BEAT_MS, type Beat, SILENT_MS, type Starter } from "../src/starter.ts";
import { hashOf, starterApi } from "../src/starterapi.ts";
import { lends, pauses, readStarter } from "../src/starterfile.ts";
import { type GivenBack, Refused } from "../src/takeback.ts";
import { type Listed, WATCH_MS, WATCHED, type Watched } from "../src/watch.ts";
import { Told } from "./fixtures/told.ts";
import { until } from "./until.ts";

const KEY = "k".repeat(43);
const REPO = "https://github.com/acme/web.git";
const OTHER = "https://github.com/acme/shut.git";
const HEAD = "a".repeat(40);
const PHONE = "0123456789abcdef".repeat(2);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-beats-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("what a standby would need", () => {
  const machine = (change: Partial<MachineView> = {}) =>
    ({
      ...{ name: "mac", system: "darwin", arch: "arm64", slots: 2, containers: null, labels: ["chrome"], here: true },
      ...{ projects: null, ...change },
    }) as MachineView;
  const listed = (now: Watched[], more: Partial<Listed> = {}): Listed => ({
    now,
    before: [],
    never: [],
    none: [],
    ...more,
  });
  const about = (change: Partial<AboutRouter> = {}): AboutRouter => ({
    ...{ machines: [machine()], containers: true, targets: ["instabox"], seen: {}, watched: listed([]), ...change },
  });

  it("is this machine, the others, and each repository once, with the heads it dealt with", () => {
    const watched = listed([
      { project: "web", root: "/web", repo: REPO, watch: { main: "all", "*": "ci" } },
      { project: "again", root: "/web2", repo: REPO, watch: {} },
    ]);
    const others = [
      machine({ name: "mini", here: false, containers: true, labels: null, projects: [REPO] }),
      machine({ name: "new", here: false, system: null }),
    ];
    const seen = { "/web\nmain": HEAD, "/web\n*": WATCHED, "/web2\nmain": "b".repeat(40), "/we\nx": HEAD };
    const limits = { most: { instabox: 2 }, size: { instabox: "8x16" } };
    const its = standsForOf(about({ watched, machines: [machine(), ...others], seen, limits }));
    expect(its).toEqual({
      router: { name: "mac", system: "darwin", arch: "arm64", slots: 2, containers: true, labels: ["chrome"] },
      machines: [
        {
          ...{ name: "mini", system: "darwin", arch: "arm64", slots: 2, containers: true, labels: [] },
          projects: [REPO],
        },
      ],
      targets: ["instabox"],
      ...limits,
      repositories: [
        { project: "web", repo: REPO, watch: { main: "all", "*": "ci" }, heads: { main: HEAD, "*": WATCHED } },
      ],
    });
    // As the standby checks it.
    expect(parseStandsFor(JSON.parse(JSON.stringify(its)))).toEqual(its);
  });

  it("leaves out what no standby could watch, saying so, and is nothing without this machine", () => {
    const left: string[] = [];
    const watched = listed(
      [
        { project: "here", root: "/here", repo: undefined, watch: { main: "all" } },
        { project: "far", root: "/far", repo: "https://git.example/a/b.git", watch: { main: "all" } },
        { project: "not", root: "/not", repo: "https://github.com/acme/not.git", watch: { main: false } },
        { project: "old", root: "/old", repo: "http://github.com/acme/old.git", watch: { main: "all" } },
        { project: "web", root: "/web", repo: REPO, watch: { main: "all" } },
      ],
      { before: [{ project: "shut", root: "/shut", repo: OTHER, watch: { "*": "all" } }], never: ["slow"] },
    );
    const its = standsForOf(about({ watched, left: (what) => void left.push(what) }));
    expect([its.repositories.map(({ project }) => project), left]).toEqual([
      ["web", "shut"],
      ["`slow`: its settings can't be read now", expect.stringContaining("`old`")],
    ]);
    expect(standsForOf(about({ watched })).repositories).toHaveLength(2);
    expect(() => standsForOf(about({ machines: [machine({ slots: null })] }))).toThrow("`slots`");
    expect(() => standsForOf(about({ machines: [] }))).toThrow();
  });
});

/** Whether it has a standby: one that has any head, then. */
const has = async (its: Beats) => (await its.elsewhere(HEAD, REPO, async () => true)) === true;

describe("the projects whose pushes a standby hears", () => {
  it("are those that watch a branch on a code host that is known, each repository once; the others say why not", () => {
    const its = (project: string, repo: string | undefined, main: string | false = "all"): Watched => ({
      ...{ project, root: `/${project}`, repo, watch: { main } },
    });
    const listed = {
      now: [its("web", REPO), its("again", REPO), its("far", "https://git.example/a/b.git"), its("not", REPO, false)],
      before: [its("slow", OTHER), its("own", undefined), its("bare", "github.com:acme/bare.git")],
      // Another folder of one that is heard says nothing of it.
      ...{ never: ["shut", "slow"], none: ["quiet", "web"] },
    };
    const none = "its `towerline.yml` watches no branch (`watch:`)";
    const host = "Towerline doesn't know its code host";
    expect(heardOf(listed)).toEqual({
      hears: [
        { project: "web", repo: REPO },
        { project: "slow", repo: OTHER },
      ],
      missing: [
        { project: "quiet", why: none },
        { project: "shut", why: "its settings can't be read now (the agent's log says why)" },
        ...[
          { project: "far", why: host },
          { project: "not", why: none },
          { project: "own", why: host },
        ],
        { project: "bare", why: "its `origin` isn't an https or ssh address" },
      ],
    });
  });
});

describe("the repositories that a standby's GitHub token isn't enough for", () => {
  it("are not heard, and say why, with their address", () => {
    const watch = { main: "all" };
    const its = (project: string, repo: string): Watched => ({ project, root: "/", repo, watch });
    const listed = { now: [its("web", REPO), its("api", OTHER)], before: [], never: [], none: ["docs"] };
    const none = "its `towerline.yml` watches no branch (`watch:`)";
    expect(heardOf(listed, { [OTHER]: "it is expired", toString: "no" })).toEqual({
      hears: [{ project: "web", repo: REPO }],
      missing: [
        { project: "docs", why: none },
        { project: "api", why: "the standby's GitHub token isn't enough: it is expired", repo: OTHER },
      ],
    });
  });
});

describe("a router's beats", () => {
  let told: Told;
  let beats: Beats | undefined;
  let said: string[];
  let adopted: unknown[];
  let given: GivenBack[];
  let holds: number;
  /** Its clock is the test's: beats are as fast as they can be. */
  let now: number;
  const file = () => join(dir, "starter.json");
  const at = (change: object = {}) =>
    writeFileSync(file(), JSON.stringify({ address: told.address, key: KEY, ...change }));
  const starts = (change: Partial<BeatsOptions> = {}) => {
    beats = new Beats({
      ...{ file: file(), version: "1.2.3", say: (line) => void said.push(line), now: () => now, pace: 10_000 },
      standsFor: async (containers) => ({ containers, repositories: [] }) as unknown as StandsFor,
      containers: async () => true,
      adopt: async (heads) => void adopted.push(heads),
      takeBack: async (its) => void given.push(its),
      onHolds: () => void holds++,
      settled: async () => {},
      ...change,
    });
    void beats.start();
    return beats;
  };
  /** Waits for what a silence of the starter's brings, with the clock going on: a second for each thousandth of one. */
  const inTime = async (what: string, ask: () => unknown) => {
    const ticking = setInterval(() => void (now += 1000), 1);
    await until(what, ask).finally(() => clearInterval(ticking));
  };
  const heard = (n: number) => until(`${n} beats`, () => told.beats.length >= n);
  beforeEach(async () => {
    told = new Told(await hashOf(KEY));
    [said, adopted, given, holds, now] = [[], [], [], 0, 1_000_000];
  });
  afterEach(async () => {
    beats?.stop();
    await told.server.stop(true);
  });

  it("are none without a starter, and it takes all that is pushed", async () => {
    const its = starts();
    await Bun.sleep(50);
    expect([its.takes, await has(its), told.beats]).toEqual([true, false, []]);
    // It has one from the next on, and none again once that is gone.
    at();
    await until("it to hold", () => holds === 1);
    expect([its.takes, await has(its)]).toEqual([true, true]);
    rmSync(file());
    await until("it to have none", async () => !(await has(its)));
    const { length } = told.beats;
    await Bun.sleep(50);
    expect([its.takes, told.beats.length]).toEqual([true, length]);
  });

  it("say what a standby would need, and which round it holds once it has the heads of that", async () => {
    at({ paused: true });
    const heads = { [REPO]: { main: HEAD } };
    told.answers = [{ round: 4, heads }];
    let letGo = () => {};
    const its = starts({
      adopt: (heads) => {
        adopted.push(heads);
        return new Promise((resolve) => {
          letGo = resolve;
        });
      },
    });
    expect([its.takes, await has(its)]).toEqual([false, true]);
    await heard(3);
    // Not before it has taken them on, and once however often they are said.
    expect([its.takes, adopted]).toEqual([false, [heads]]);
    const { length } = told.beats;
    letGo();
    await until("it to hold", () => its.takes);
    await heard(length + 3);
    expect(told.beats[0]).toEqual({
      ...{ schema: 1, version: "1.2.3", stand: false, lend: { on: false, turn: -1 } },
      standsFor: { containers: true, repositories: [] } as unknown as StandsFor,
    });
    expect([told.beats.at(-1)?.holds, holds, adopted.length]).toEqual([4, 1, 1]);
    // Its time runs out by itself, unless it is said anew.
    now += SILENT_MS;
    expect(its.takes).toBe(false);
  });

  it("say how its standby is, as the last answer has it", async () => {
    const none = starts();
    await none.asks();
    expect(none.view()).toBeNull();
    none.stop();
    at();
    const its = starts();
    const { address } = told;
    const quiet = {
      address,
      paused: false,
      lent: null,
      machine: null,
      lends: false,
      works: false,
      brings: false,
      heard: null,
      wrong: null,
      stands: null,
      stood: null,
      owes: false,
      prepared: null,
      tokenEnds: null,
    };
    expect(its.view()).toEqual(quiet);
    const before = Date.now();
    // Each is asked at once, and is over once it was answered.
    const view = async (answer: Partial<Answer> | Error) => {
      told.answers = [answer];
      await its.asks();
      return its.view();
    };
    const well = await view({});
    expect(well?.heard).toBeWithin(before, Date.now() + 1);
    const heard = { ...quiet, heard: expect.any(Number) };
    expect(well).toEqual(heard);
    const stands = { since: 5, why: null, jobs: null };
    expect(await view({ yours: false })).toEqual({ ...heard, owes: true });
    expect(await view({ yours: false, standby: { since: 5 } })).toEqual({ ...heard, stands, owes: true });
    const why = "no room";
    const broken = await view({ standby: { since: 5, why }, prepared: { version: "1.2.3", sent: "s1", why } });
    const ready = { version: "1.2.3", sent: "s1" };
    expect(broken).toEqual({ ...heard, stands: { ...stands, why }, owes: true, prepared: { ...ready, why } });
    const stood = { month: "2026-12", ms: 5, before: 0, since: 1 };
    expect(await view({ stood: { ...stood, more: "of another version" } as never })).toEqual({ ...heard, stood });
    // Lent the pushes a moment ago, a standby did nothing yet.
    expect(await view({ yours: false, lent: true, turn: 1 })).toEqual({ ...heard, lends: true });
    const jobs = { running: 4, waiting: 2 };
    expect(await view({ yours: false, lent: true, turn: 1, standby: { since: 5, jobs } })).toEqual({
      ...{ ...heard, lends: true, stands: { ...stands, jobs }, owes: true },
    });
    const keys = { lacks: { [REPO]: "it is expired" }, ends: 9 };
    expect(its.lacks).toEqual({});
    expect(await view({ prepared: { ...ready, keys } })).toEqual({
      ...{ ...heard, prepared: { ...ready, why: null }, tokenEnds: 9 },
    });
    expect(its.lacks).toEqual(keys.lacks);
    const short = "its standby's GitHub token isn't enough for 1 of the repositories: `towerline router` says why";
    await view({ prepared: { ...ready, keys } });
    expect(said.filter((line) => line === short)).toHaveLength(1);
    await view({ prepared: { ...ready, keys: { lacks: {} } } });
    await view({ prepared: { ...ready, keys } });
    expect(said.filter((line) => line === short)).toHaveLength(2);
    // It has gone, and what it did isn't taken in yet; then it is.
    told.parcels = { w1: "{}" };
    const parcel = { id: "w1", logs: [] };
    expect(await view({ parcel, prepared: ready })).toEqual({
      ...{ ...heard, owes: given.length === 0, prepared: { ...ready, why: null } },
    });
    await until("it to be taken in", () => its.view()?.owes === false);
    // What it said last isn't forgotten as it goes silent.
    const wrong = expect.stringContaining("it answers 500");
    expect(await view(new Error("broken"))).toEqual({ ...heard, wrong, prepared: { ...ready, why: null } });
    at({ paused: true });
    expect(await view({})).toEqual({ ...heard, paused: true });
    // Of another starter it knows nothing yet.
    at({ address: "http://127.0.0.1:1" });
    const other = { ...quiet, address: "http://127.0.0.1:1", wrong: expect.any(String) };
    expect(await view({})).toEqual(other);
    writeFileSync(file(), "{");
    const unread = { ...quiet, address: null, wrong: expect.stringContaining("isn't JSON") };
    expect(await view({})).toEqual(unread);
    its.stop();
    await its.asks();
    // Nor does one that stops leave anyone waiting for its next.
    at();
    const slow = starts({ standsFor: () => new Promise(() => {}) });
    const asked = slow.asks();
    slow.stop();
    await asked;
  });

  it("have it leave the pushes to a standby, say so once, and take none for an answer that came before", async () => {
    at();
    let letGo = () => {};
    told.answers = [{}, { yours: false, round: 1, standby: { since: 5, why: "no room" } }];
    const its = starts({
      adopt: () =>
        new Promise((resolve) => {
          letGo = resolve;
        }),
    });
    await heard(3);
    letGo();
    await heard(6);
    expect([its.takes, holds]).toEqual([false, 0]);
    expect(said).toEqual([
      "its standby has the watched branches: they are this router's again in a minute",
      "its standby doesn't work: no room",
    ]);
    told.answers = [{ round: 1 }];
    await heard(told.beats.length + 2);
    letGo();
    await until("it to hold", () => its.takes);
    expect(said.at(-1)).toBe("the watched branches are this router's again");
  });

  it("lend its pushes, from when none is being started here any more, and say what was started till then", async () => {
    at();
    const turns = (beat: Beat): Partial<Answer> => {
      const on = beat.lend?.turn === 7 && beat.lend.on;
      return { turn: 7, yours: !on, ...(on ? { lent: true } : {}) };
    };
    told.answers = [turns];
    const starting = Promise.withResolvers<void>();
    let started = false;
    const its = starts({
      pace: 100,
      settled: () => starting.promise,
      standsFor: async () => ({ repositories: [], started }) as unknown as StandsFor,
    });
    await until("it to hold", () => its.takes);
    lends(file(), 5);
    await its.asks();
    // It takes none from here on; and it goes on saying that it is there, and nothing yet of what it lends.
    expect([its.takes, its.view()?.lent]).toEqual([false, 5]);
    await heard(told.beats.length + 2);
    expect(told.beats.at(-1)).toMatchObject({ lend: { on: true, turn: -1 }, standsFor: { started: false } });
    expect(told.beats.some(({ lend }) => lend?.on === true && lend.turn === 7)).toBe(false);
    started = true;
    starting.resolve();
    await until("it to be lent", () => said.length > 0);
    const first = told.beats.find(({ lend }) => lend?.on === true && lend.turn === 7);
    expect(first).toMatchObject({ standsFor: { started: true } });
    expect([its.takes, said]).toEqual([
      false,
      ["its standby has the watched branches, as it was lent them: `towerline router take-back` ends it"],
    ]);
    // One that is paused lends nothing.
    lends(file(), undefined);
    await until("it to have them again", () => its.takes);
    expect([told.beats.at(-1)?.lend, said.at(-1)]).toEqual([
      { on: false, turn: 7 },
      "the watched branches are this router's again",
    ]);
    at({ lent: 5, paused: true });
    await its.asks();
    await heard(told.beats.length + 1);
    expect([told.beats.at(-1)?.lend, its.takes]).toEqual([{ on: false, turn: 7 }, true]);
  });

  it("have what a standby did that routes for good come here now and then, though its pushes stay lent", async () => {
    const jobs = { running: 0, waiting: 0, ended: 2 };
    const prepared = { version: "1.2.3", sent: "s1" };
    const here = { turn: 7, prepared };
    const lent = { ...here, yours: false, lent: true as const, standby: { since: 5, jobs } };
    at({ lent: 5, works: true });
    told.answers = [lent];
    let bringing: boolean | undefined;
    const its = starts({
      pace: 1,
      takeBack: async (one) => {
        bringing = beats?.brings;
        given.push(one);
      },
      standsFor: async () =>
        ({ repositories: [{ project: "web", repo: REPO, watch: {}, heads: {} }] }) as unknown as StandsFor,
    });
    /** For that long, with a beat each half minute. */
    const passes = async (ms: number) => {
      for (let left = ms; left > 0; left -= BEAT_MS) {
        now += BEAT_MS;
        await its.asks();
      }
    };
    await its.asks();
    now = BREAK_EVERY_MS - THERE_FOR_MS;
    await its.asks();
    await passes(THERE_FOR_MS);
    expect([its.brings, its.takes, its.works, told.beats.at(-1)?.lend]).toEqual([
      ...[false, false, true],
      { on: true, turn: 7 },
    ]);
    // The answer that says so is the last while they are lent, and the next beat says otherwise.
    told.answers = [(beat) => (beat.lend?.on ? lent : { ...here, yours: false, standby: { since: 5 } })];
    await passes(BEAT_MS);
    expect([its.brings, its.view()?.brings, its.view()?.lent, its.works, readStarter(file())?.lent]).toEqual([
      ...[true, true, 5, true],
      5,
    ]);
    await its.asks();
    expect([told.beats.at(-1)?.lend, its.takes, said]).toEqual([
      ...[{ on: false, turn: 7 }, false],
      [
        "its standby has the watched branches, as it was lent them: `towerline router take-back` ends it",
        "what its standby did comes here: the watched branches are this router's meanwhile",
        "its standby has the watched branches: they are this router's again in a minute",
      ],
    ]);
    // Not lent again before that is here.
    told.parcels = { w1: JSON.stringify({ state: "its state", asked: [] }) };
    told.answers = [({ took }) => ({ ...here, ...(took === "w1" ? {} : { parcel: { id: "w1", logs: [] } }) })];
    await its.asks();
    await until("it to be taken in", () => given.length === 1);
    await its.asks();
    await until("it to be over", () => !its.brings);
    expect([bringing, told.beats.at(-1)?.took, its.view()?.lent]).toEqual([true, "w1", 5]);
    told.answers = [lent];
    await its.asks();
    expect([told.beats.at(-1)?.lend, its.takes, its.view()?.brings]).toEqual([{ on: true, turn: 7 }, false, false]);
    // Whoever takes the pushes back, or lends them no more for good, ends it.
    for (const change of [{}, { lent: 5 }, { lent: 5, works: true, paused: true }]) {
      at({ lent: 5, works: true });
      await its.asks();
      await passes(BREAK_EVERY_MS);
      expect(its.brings).toBe(true);
      at(change);
      await its.asks();
      expect(its.brings).toBe(false);
    }
  });

  it("say at once again what its starter has otherwise, and a few times at most", async () => {
    // It was lent before this agent started, which doesn't know the turn yet.
    at({ lent: 5 });
    told.answers = [{ turn: 7 }, { turn: 8, yours: false, lent: true }];
    const its = starts({ pace: 20 });
    expect(its.takes).toBe(false);
    await heard(2);
    expect(told.beats.map(({ lend }) => lend)).toEqual([
      { on: true, turn: -1 },
      { on: true, turn: 7 },
    ]);
    await Bun.sleep(500);
    expect(told.beats).toHaveLength(2);
    told.answers = [{ turn: 9 }];
    await its.asks();
    await Bun.sleep(500);
    expect(told.beats).toHaveLength(6);
  });

  it("take its pushes back by itself from a starter that knows of no lending, and from a standby that doesn't work", async () => {
    at({ lent: 5 });
    let its = starts();
    await until("it to hold", () => its.takes);
    const line = "the watched branches aren't lent to its standby any more: ";
    expect([said, readStarter(file())?.lent]).toEqual([[`${line}its starter is from before this`], undefined]);
    its.stop();
    said.length = 0;
    const lent = { turn: 1, yours: false, lent: true } as const;
    for (const [standby, why] of [
      [{ since: 5, why: "no\u001b room" }, "its standby doesn't work: no? room"],
      [undefined, "no standby could start"],
    ] as const) {
      at({ lent: 5 });
      told.answers = [{ ...lent, ...(standby === undefined ? {} : { standby }) }];
      its = starts({ pace: 1 });
      await its.asks();
      now += ANYWAY_MS - 1;
      // By beats: a computer that slept meanwhile begins anew.
      await its.asks();
      expect(readStarter(file())?.lent).toBe(5);
      for (let beats = 0; beats < 21; beats++) {
        now += 30_000;
        await its.asks();
      }
      expect([readStarter(file())?.lent, its.view()?.lent, said.at(-1)]).toEqual([undefined, null, `${line}${why}`]);
      its.stop();
    }
    // That it couldn't be kept is said too.
    at({ lent: 5 });
    told.answers = [
      () => {
        rmSync(file());
        return {};
      },
    ];
    its = starts();
    await until("it to say so", () => said.at(-1)?.includes("couldn't be kept") === true);
    expect(said.at(-1)).toBe(
      `${line}its starter is from before this (and that couldn't be kept: no standby is set up from this machine)`,
    );
    its.stop();
  });

  it("are lent no more once that was over, though it couldn't be written, until it is asked for anew", async () => {
    at({ lent: 5 });
    told.answers = [{}];
    chmodSync(dir, 0o500);
    try {
      const its = starts({ pace: 1 });
      await until("it to say so", () => said.some((line) => line.includes("couldn't be kept: ")));
      told.answers = [{ turn: 3 }];
      await its.asks();
      await until("its pushes to be its own", () => its.takes);
      expect([readStarter(file())?.lent, its.view()?.lent, told.beats.at(-1)?.lend?.on]).toEqual([5, null, false]);
      chmodSync(dir, 0o700);
      lends(file(), 6);
      await its.asks();
      expect([its.takes, its.view()?.lent, told.beats.at(-1)?.lend?.on]).toEqual([false, 6, true]);
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it("have it go on without a starter that keeps the pushes for too long, and say each thing once", async () => {
    at();
    const wrong = new Error("broken");
    told.answers = [wrong];
    const its = starts();
    await inTime("it to go on alone", () => its.takes && said.length > 0);
    // The first answer after a silence says only that there is one again.
    told.answers = [{}];
    await until("it to be answered", () => its.view()?.wrong === null);
    await heard(told.beats.length + 3);
    expect(said.slice(1)).toEqual(["the starter of its standby answers again"]);
    const keeps = async (round: number) => {
      told.answers = [{ yours: false, round }];
      await until("it to leave them", () => !its.takes);
      const ticking = setInterval(() => void (now += 5000), 1);
      await until("it to go on", () => its.takes).finally(() => clearInterval(ticking));
      await heard(told.beats.length + 5);
    };
    await keeps(1);
    const tooLong = "the starter of its standby keeps the watched branches for too long: it goes on without";
    expect(said.slice(2)).toEqual([
      "its standby has the watched branches: they are this router's again in a minute",
      tooLong,
    ]);
    // It is said again of another time.
    told.answers = [{ round: 1 }];
    await until("it to have them", () => said.at(-1) === "the watched branches are this router's again");
    await keeps(2);
    expect(said.filter((line) => line === tooLong)).toHaveLength(2);
  });

  it("have it go on alone after a while with no answer, whatever the reason, and say so once", async () => {
    at();
    for (const [answer, why] of [
      [new Error("broken"), "it answers 500"],
      [{ schema: 2 }, "what answers there isn't a starter"],
      [{ yours: "yes" }, "isn't a starter"],
      [{ heads: { [REPO]: { main: "x" } } }, "isn't a starter"],
      [{ parcel: { id: "w0", logs: [1] } }, "isn't a starter"],
      [{ standby: {} }, "isn't a starter"],
      [{ standby: { since: 1, jobs: { running: 1 } } }, "isn't a starter"],
      [{ lent: "yes" }, "isn't a starter"],
      [{ stood: "long" }, "isn't a starter"],
      [{ stood: { month: "2026-12\n", ms: 1, before: 1, since: 1 } }, "isn't a starter"],
      [{ stood: { month: "2026-12", ms: -1, before: 1, since: 1 } }, "isn't a starter"],
      [{ stood: { month: "2026-12", ms: 1, since: 1 } }, "isn't a starter"],
      [{ turn: 1.5 }, "isn't a starter"],
      [{ prepared: { sent: "s1" } }, "isn't a starter"],
      [{ prepared: { version: "1.2.3" } }, "isn't a starter"],
      // Its reasons are words, or nothing would be said of it any more.
      ...[5, null, { a: 1 }].flatMap((why) => [
        [{ yours: true, standby: { since: 1, why } }, "isn't a starter"],
        [{ prepared: { version: "1.2.3", sent: "s1", why } }, "isn't a starter"],
      ]),
      [{ prepared: { version: "1".repeat(1001), sent: "s1" } }, "isn't a starter"],
      [{ prepared: { version: "1.2.3", sent: "1".repeat(1001) } }, "isn't a starter"],
      [{ parcel: { id: "w".repeat(1001), logs: [] } }, "isn't a starter"],
      [{ parcel: { id: "w0", logs: ["j".repeat(1001)] } }, "isn't a starter"],
      ...[{}, { lacks: { a: 1 } }, { lacks: {}, ends: "soon" }, { lacks: [] }, null].map((keys) => [
        { prepared: { version: "1.2.3", sent: "s1", keys } },
        "isn't a starter",
      ]),
    ] as unknown as [Partial<Answer>, string][]) {
      told.answers = [answer];
      const its = starts();
      expect(its.takes).toBe(false);
      await inTime("it to go on alone", () => its.takes);
      await heard(told.beats.length + 2);
      expect(said).toEqual([expect.stringContaining(why)]);
      its.stop();
      said.length = 0;
    }
    // A key that it doesn't know, and a file that says none.
    at({ key: "x".repeat(43) });
    let its = starts();
    await inTime("it to go on alone", () => its.takes);
    expect(said).toEqual([expect.stringContaining("a key it doesn't know")]);
    its.stop();
    writeFileSync(file(), "{");
    its = starts();
    await inTime("it to go on alone", () => its.takes);
    expect([await has(its), said.at(-1)]).toEqual([true, expect.stringContaining("isn't JSON")]);
    // Put right, it is as any other.
    told.answers = [{}];
    at();
    await until("it to hold", () => holds > 0);
    expect(said.at(-1)).toBe("the starter of its standby answers again");
  });

  it("have it go on alone no sooner when it is asked for more beats meanwhile", async () => {
    at();
    told.answers = [new Error("broken")];
    const its = starts({ pace: 1 });
    for (let more = 0; more < 6; more++) await its.asks();
    expect(its.takes).toBe(false);
    now += 43_999;
    await its.asks();
    expect(its.takes).toBe(false);
    now += 1;
    await its.asks();
    expect(its.takes).toBe(true);
    // An answer in between is one: the silence begins anew.
    told.answers = [{ yours: false }, new Error("broken")];
    await its.asks();
    now += 30_000;
    await its.asks();
    expect(its.takes).toBe(false);
  });

  it("have it go on alone no later when each keeps it waiting before it isn't answered", async () => {
    at();
    told.answers = [new Error("slow")];
    // At its own pace: another wait between two of them would be 15 seconds of this test.
    const its = starts({
      pace: 1,
      standsFor: async () => {
        now += 15_000;
        return {} as StandsFor;
      },
    });
    await until("it to go on alone", () => its.takes);
    its.stop();
  });

  it("let a new head lie while a standby may take it too, and leave it to that one once it has a status", async () => {
    at();
    const its = starts();
    const asks = (head: string, status?: boolean, repo = REPO) => its.elsewhere(head, repo, async () => status);
    await until("it to hold", () => holds === 1);
    // The pushes are this router's alone.
    expect([await asks("a", false), await asks("a", true)]).toEqual([false, true]);
    for (const answer of [{ shared: true }, new Error("broken")] as const) {
      told.answers = [answer];
      await inTime("both to take them", async () => (await asks("a", false)) === "later");
      for (const ms of [WATCH_MS, WATCH_MS]) {
        now += ms;
        expect(await asks("a", false)).toBe("later");
      }
      now += LET_LIE_MS - 2 * WATCH_MS - 1;
      expect([await asks("a", false), await asks("b")]).toEqual(["later", "later"]);
      now += 1;
      // It had none, or it isn't known: this router's then. The other one began to lie later.
      expect([await asks("a", false), await asks("a"), await asks("b")]).toEqual([false, false, "later"]);
      expect(await asks("a", false, OTHER)).toBe("later");
      expect(await asks("b", true)).toBe(true);
      told.answers = [{}];
      await until("them to be its own again", async () => (await asks("c", false)) === false);
    }
  });

  it("let a head lie anew when the starter answered in between, though nobody asked for one then", async () => {
    at();
    const its = starts();
    const asks = () => its.elsewhere("a", REPO, async () => false);
    await until("it to hold", () => holds === 1);
    const alone = async () => {
      said.length = 0;
      told.answers = [new Error("broken")];
      await inTime("it to go on alone", () => said.some((line) => line.includes("it goes on without")));
    };
    await alone();
    expect(await asks()).toBe("later");
    now += LET_LIE_MS - 1;
    expect(await asks()).toBe("later");
    told.answers = [{}];
    await heard(told.beats.length + 3);
    await alone();
    expect(await asks()).toBe("later");
  });

  it("say at once what changed, and not that this machine makes containers when it can't be known", async () => {
    at();
    const its = starts({ pace: 1, containers: async () => Promise.reject(new Error("no engine")) });
    await until("it to hold", () => holds === 1);
    expect(told.beats).toHaveLength(1);
    its.soon();
    await heard(2);
    expect(told.beats[1]?.standsFor).toMatchObject({ containers: false });
  });

  it("bring what a standby gave back, with the logs there are, and say that it is here", async () => {
    at();
    const copy = { state: "its state", asked: [] };
    told.parcels = { w1: JSON.stringify(copy), "w1/j1": "one" };
    // It stood in since then: by the time its work comes, it is there no more.
    told.answers = [{ standby: { since: 5 } }, { parcel: { id: "w1", logs: ["j1", "j2"] } }];
    let fail = true;
    const sinces = new Set<number | undefined>();
    starts({
      takeBack: async (its, since) => {
        sinces.add(since);
        given.push(its);
        if (fail) throw new Error("the disk is full");
      },
    });
    await until("it to have failed twice", () => given.length >= 2);
    expect(said).toEqual(["couldn't take in what its standby did: the disk is full"]);
    expect(told.beats.some((beat) => beat.took !== undefined)).toBe(false);
    fail = false;
    await until("it to be said", () => told.beats.some((beat) => beat.took === "w1"));
    expect(given.at(-1)).toEqual({ copy, logs: { j1: "one" } });
    expect([...sinces]).toEqual([5]);
    // Once is enough, however often it is given, and however long it takes.
    const { length } = given;
    await heard(told.beats.length + 2);
    expect(given).toHaveLength(length);
    // One of its logs that can't be had now is asked for again, with the rest.
    told.parcels = { ...told.parcels, w3: "{}", "w3/j1": "broken" };
    told.answers = [{ parcel: { id: "w3", logs: ["j1"] } }];
    await until("it to be said", () => said.some((line) => line.includes("it answers 500")));
    expect(given).toHaveLength(length);
    // One that its starter has no more is said to be here too, or it would be asked for forever.
    told.answers = [{ parcel: { id: "w2", logs: [] } }];
    await until("the other to be said", () => told.beats.some((beat) => beat.took === "w2"));
    expect(said.at(-1)).toContain("is lost");
  });

  it("leave out what can't be used, saying why as text, and ask for what came after it", async () => {
    at();
    const parcel = (id: string) => ({ parcel: { id, logs: [] } });
    told.parcels = { w1: '{"state":"bad"}', w2: "no JSON", w3: "x".repeat(200), w4: '{"state":"good"}' };
    const its = starts({
      parcelMost: 100,
      takeBack: async (one) => {
        if (one.copy.state === "bad") throw new Refused("it has\n\u001b[31mno rows");
        given.push(one);
      },
    });
    // Each is asked for later than the one before it was: whoever gives those only would keep this machine at them.
    for (const [id, wait] of [
      ["w1", 0],
      ["w2", 60_000],
      ["w3", 120_000],
      ["w4", 240_000],
    ] as const) {
      told.answers = [parcel(id)];
      if (wait > 0) {
        now += wait - 1;
        await heard(told.beats.length + 4);
        expect(told.asked).not.toContain(`/parcels/${id}`);
        now += 1;
      }
      await until(`${id} to be done with`, () => told.beats.at(-1)?.took === id);
    }
    const left = "what its standby did last is left out, as it can't be used: ";
    expect(said).toEqual([`${left}it has??[31mno rows`, `${left}it isn't JSON`, `${left}it is over 256 MB`]);
    expect(given.map(({ copy }) => copy.state)).toEqual(["good"]);
    // One that was good, or another starter, begins anew.
    for (const [id, wait] of [
      ["w1", 0],
      ["w2", 60_000],
    ] as const) {
      told.answers = [parcel(id)];
      now += wait;
      await until(`${id} to be done with`, () => told.beats.at(-1)?.took === id);
    }
    const other = new Told(await hashOf(KEY));
    [other.parcels, other.answers] = [{ v1: "{}" }, [parcel("v1")]];
    writeFileSync(file(), JSON.stringify({ address: other.address, key: KEY }));
    await until("the other's to be done with", () => other.beats.at(-1)?.took === "v1");
    its.stop();
    await other.server.stop(true);
  });

  it("read no more of a starter than it may say, and say its words as text", async () => {
    at();
    const why = "\u001b[31mno room\nall is well";
    told.answers = [{ standby: { since: 5, why } }, { heads: { [REPO]: { ["x".repeat(17 * 1024 ** 2)]: HEAD } } }];
    const its = starts();
    await until("the first to be said", () => said.length > 0);
    expect(said).toEqual(["its standby doesn't work: ?[31mno room?all is well"]);
    const long = "y".repeat(5000);
    told.answers = [
      {
        standby: { since: 5, why: long },
        prepared: { version: "1", sent: "s", why: long, keys: { lacks: { r: long } } },
      },
      ...told.answers,
    ];
    let [lacks, prepared]: [string?, string?] = [];
    await until("the long one to be said", () => {
      [lacks, prepared] = [its.lacks.r ?? lacks, its.view()?.prepared?.why ?? prepared];
      return lacks !== undefined && prepared !== undefined && said.some((line) => line.includes("yyy"));
    });
    const [cut] = said.filter((line) => line.includes("yyy"));
    expect(cut).toBe(`its standby doesn't work: ${"y".repeat(1000)}`);
    expect(`${lacks} ${prepared}`).toBe(`${"y".repeat(1000)} ${"y".repeat(1000)}`);
    await until("the second to be too much", () => its.view()?.wrong === "it says more than a starter does");
    its.stop();
    // Of what was given back, the logs that are too much alone are left out.
    told.parcels = { w1: '{"asked":[]}', "w1/j1": "x".repeat(1000), "w1/j2": "2".repeat(80), "w1/j3": "3".repeat(80) };
    told.answers = [{ parcel: { id: "w1", logs: ["j1", "j2", "j3"] } }];
    starts({ parcelMost: 100 });
    await until("it to be brought", () => given.length === 1);
    expect(given[0]?.logs).toEqual({ j2: "2".repeat(80) });
    expect(said).toContain("what its standby gave back has more logs than are kept: 2 are left out");
  });

  it("say at once that something was taken in, and take in one at a time", async () => {
    at();
    told.parcels = { w1: "{}" };
    told.answers = [{ parcel: { id: "w1", logs: [] } }];
    let done = () => {};
    const its = starts({
      pace: 1,
      takeBack: (one) => {
        given.push(one);
        return new Promise((resolve) => {
          done = resolve;
        });
      },
    });
    await until("it to be brought", () => given.length === 1);
    its.soon();
    await heard(2);
    await Bun.sleep(50);
    expect([given.length, told.asked.length]).toEqual([1, 1]);
    done();
    // Its next beat by itself is half a minute away.
    await heard(3);
    expect(told.beats[2]?.took).toBe("w1");
    // One that has more each time hears so with the beats, at their own pace.
    told.parcels = { w2: "{}" };
    told.answers = [{ parcel: { id: "w2", logs: [] } }];
    now += 29_999;
    its.soon();
    await until("the next to be brought", () => given.length === 2);
    done();
    await Bun.sleep(50);
    expect(told.beats).toHaveLength(4);
    now += 1;
    told.parcels = { w3: "{}" };
    told.answers = [{ parcel: { id: "w3", logs: [] } }];
    its.soon();
    await until("the last to be brought", () => given.length === 3);
    done();
    await heard(6);
    expect(told.beats.slice(3).map(({ took }) => took)).toEqual(["w1", "w2", "w3"]);
  });

  it("say since when one stood in as what it did began to come, whatever starter is there by its end", async () => {
    at();
    told.parcels = { w1: "{}", "w1/j1": "one" };
    told.answers = [{ standby: { since: 5 }, parcel: { id: "w1", logs: ["j1"] } }];
    told.holds = Promise.withResolvers<void>();
    const sinces: (number | undefined)[] = [];
    const its = starts({ takeBack: async (_, since) => void sinces.push(since) });
    await until("it to be asked for", () => told.asked.length > 0);
    const other = new Told(await hashOf(KEY));
    other.answers = [{ standby: { since: 9 } }];
    writeFileSync(file(), JSON.stringify({ address: other.address, key: KEY }));
    await until("the other to be heard", () => its.view()?.stands?.since === 9);
    told.holds.resolve();
    await until("it to be taken in", () => sinces.length > 0);
    expect(sinces).toEqual([5]);
    its.stop();
    await other.server.stop(true);
  });

  it("know nothing of one starter with another", async () => {
    at();
    told.parcels = { w1: "{}" };
    told.answers = [{ round: 7, parcel: { id: "w1", logs: [] } }];
    const its = starts();
    await until("it to say its round", () => told.beats.at(-1)?.holds === 7 && told.beats.at(-1)?.took === "w1");
    const other = new Told(await hashOf(KEY));
    writeFileSync(file(), JSON.stringify({ address: other.address, key: KEY }));
    await until("the other to be heard", () => other.beats.length > 0);
    expect(Object.keys(other.beats[0] as Beat).sort()).toEqual(["lend", "schema", "stand", "standsFor", "version"]);
    its.stop();
    await other.server.stop(true);
  });

  it("know a starter on a machine again at another of its addresses, by its certificate", async () => {
    const on = makeCertificate();
    const answers = [{ round: 7, parcel: { id: "w1", logs: [] } }];
    const all = [new Told(await hashOf(KEY), on), new Told(await hashOf(KEY), on)] as const;
    const another = makeCertificate();
    const other = new Told(await hashOf(KEY), another);
    for (const its of all) Object.assign(its, { parcels: { w1: "{}" }, answers });
    const is = ({ address }: Told, { cert } = on, more: Told[] = []) => ({
      ...{ address, cert, addresses: [address, ...more.map((its) => its.address)], machine: PHONE },
    });
    at(is(all[0]));
    const repositories = [{ project: "web", repo: REPO, watch: {}, heads: {} }];
    const its = starts({ standsFor: async () => ({ repositories }) as unknown as StandsFor });
    await until("it to say its round", () => all[0].beats.at(-1)?.took === "w1");
    const { machine, ...where } = is(all[0]);
    expect([its.there, machine]).toEqual([expect.objectContaining({ ...where, key: KEY }), PHONE]);
    await all[0].server.stop(true);
    at(is(all[1]));
    await until("it to be heard there", () => all[1].beats.length > 0);
    expect(all[1].beats[0]).toMatchObject({ holds: 7, took: "w1" });
    // With another certificate it is another, though its key and its address are the same.
    at(is(all[1], another, [other]));
    await until("the other to be heard", () => other.beats.length > 0);
    expect(other.beats[0]).not.toHaveProperty("took");
    its.stop();
    await Promise.all([all[1], other].map(({ server }) => server.stop(true)));
  });

  it("say at once that what its machines hear of its standby is another, once each time it is known", async () => {
    at();
    const heard: string[] = [];
    let repositories: object[] = [{ project: "web", repo: REPO, watch: {}, heads: {} }];
    const its = starts({
      standsFor: async () => ({ repositories }) as unknown as StandsFor,
      onThere: () => {
        const { there } = its;
        heard.push(typeof there === "object" ? `${there.repositories.length}${there.lent ? " lent" : ""}` : `${there}`);
      },
    });
    // Its user may have this machine away from the moment on that it is said to be ready.
    await its.asks();
    expect(heard).toEqual(["1"]);
    await its.asks();
    await its.asks();
    expect(heard).toEqual(["1"]);
    repositories = [...repositories, { project: "api", repo: OTHER, watch: {}, heads: {} }];
    await its.asks();
    at({ lent: 5 });
    await its.asks();
    at({ paused: true });
    await its.asks();
    expect(heard).toEqual(["1", "2", "2 lent", "undefined"]);
    // One that can't be asked isn't known, and nobody hears that.
    at({ address: "http://127.0.0.1:1" });
    await its.asks();
    expect([its.there, heard.length]).toEqual(["unknown", 4]);
  });

  it("say so too once the pushes are this router's again, which is when all that the standby dealt with is known", async () => {
    at();
    const heard: (boolean | string)[] = [];
    let knows = () => {};
    told.answers = [{ yours: false, round: 1, standby: { since: 5, jobs: { running: 1, waiting: 0 } } }];
    const repositories = [{ project: "web", repo: REPO, watch: {}, heads: {} }];
    const its = starts({
      standsFor: async () => ({ repositories }) as unknown as StandsFor,
      // A beat of its own would say so as well, later.
      pace: 1,
      adopt: () => new Promise<void>((resolve) => void (knows = resolve)),
      onThere: () => void heard.push(typeof its.there === "object" ? its.there.lent : `${its.there}`),
    });
    await its.asks();
    expect(heard).toEqual([true]);
    told.answers = [{ round: 2 }];
    await its.asks();
    expect(heard).toEqual([true]);
    knows();
    await until("that to be said", () => heard.length > 1);
    expect([heard, told.beats.length]).toEqual([[true, false], 3]);
  });

  it("don't say to another starter that they have what the one before gave", async () => {
    at();
    told.parcels = { w1: "{}" };
    told.answers = [{ parcel: { id: "w1", logs: [] } }];
    let done = () => {};
    const its = starts({
      takeBack: (one) => {
        given.push(one);
        return new Promise((resolve) => {
          done = resolve;
        });
      },
    });
    await until("it to be brought", () => given.length === 1);
    // The other's first has the same name.
    const other = new Told(await hashOf(KEY));
    other.parcels = { w1: '{"asked":[]}' };
    other.answers = [{ parcel: { id: "w1", logs: [] } }];
    writeFileSync(file(), JSON.stringify({ address: other.address, key: KEY }));
    await until("the other to be heard", () => other.beats.length > 0);
    done();
    await until("the other's to be brought", () => given.length === 2);
    expect([given[1]?.copy, other.beats.some((beat) => beat.took !== undefined)]).toEqual([
      { asked: [] },
      false,
    ] as never);
    done();
    await until("that to be said", () => other.beats.at(-1)?.took === "w1");
    its.stop();
    await other.server.stop(true);
  });
});

describe("what a starter answers over the web", () => {
  const starter = {
    hear: async () => ({ schema: 1, yours: true, round: 0 }),
    parcel: async (id: string) => (id === "w1" ? "copy" : undefined),
    log: async (id: string, job: string) => (id === "w1" && job === "j1" ? "log" : undefined),
  } as unknown as Starter;
  const beat = { schema: 1, version: "1.0.0", standsFor: { repositories: [] }, stand: true };
  const ask = async (path: string, init: RequestInit = {}, key: string | undefined = KEY) => {
    const headers = key === undefined ? {} : { authorization: key.includes(" ") ? key : `Bearer ${key}` };
    const api = starterApi(starter, await hashOf(KEY));
    const res = await api(new Request(`https://its.example${path}`, { headers, ...init }));
    return [res.status, await res.text()];
  };
  const post = (body: string) => ({ method: "POST", body });

  it("is a beat's answer, a parcel's copy and its logs", async () => {
    expect(await ask("/beat", post(JSON.stringify(beat)))).toEqual([200, '{"schema":1,"yours":true,"round":0}']);
    expect(await ask("/parcels/w1")).toEqual([200, "copy"]);
    expect(await ask("/parcels/w1/logs/j1")).toEqual([200, "log"]);
    expect([await ask("/parcels/w2"), await ask("/parcels/w1/logs/j2")]).toEqual([
      [410, "gone\n"],
      [410, "gone\n"],
    ]);
  });

  it("is the same without the key as where nothing is, whatever is asked", async () => {
    const nothing = [404, "not found\n"];
    const its = JSON.stringify(beat);
    for (const key of ["x".repeat(43), `Basic ${KEY}`, `Bearer ${KEY} x`, `Bearer ${await hashOf(KEY)}`])
      expect([key, await ask("/beat", post(its), key), await ask("/", {}, key)]).toEqual([key, nothing, nothing]);
    const api = starterApi(starter, await hashOf(KEY));
    expect((await api(new Request("https://its.example/beat", post(its)))).status).toBe(404);
    for (const path of ["/", "/beat", "/parcels", "/parcels/../state", "/parcels/w1/logs/a.b", "/parcels/w1/other/j1"])
      expect([path, await ask(path)]).toEqual([path, nothing]);
    expect(await ask("/parcels/w1", post(""))).toEqual(nothing);
    // Nor with a `Host` that is no name, as only a stranger says.
    const strange = await api({ url: "http://a b%%[/beat", method: "GET", headers: new Headers() } as Request);
    expect([strange.status, await strange.text()]).toEqual(nothing);
    expect(() => starterApi(starter, KEY)).toThrow("the hash");
  });

  it("says what is wrong with a beat to whom has the key, and reads no more than one may be", async () => {
    expect(await ask("/beat", post("{"))).toEqual([400, "it isn't JSON\n"]);
    expect(await ask("/beat", post('{"schema":2}'))).toEqual([400, "it isn't what a router says\n"]);
    expect(await ask("/beat", { method: "POST" })).toEqual([400, "it isn't JSON\n"]);
    expect(await ask("/beat", post(" ".repeat(16 * 1024 * 1024 + 1)))).toEqual([413, "it is too long\n"]);
  });
});
