import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { startAgent } from "../src/agent.ts";
import { LENT_LIE_MS } from "../src/heard.ts";
import { type Looked, parseLook } from "../src/look.ts";
import type { Ended, Job } from "../src/model.ts";
import { cloneOf } from "../src/pushes.ts";
import type { StandsFor } from "../src/standby.ts";
import { startCommand } from "../src/watch.ts";
import { Keeper } from "./fixtures/keeper.ts";
import { type Computer, Place, REPO } from "./fixtures/place.ts";
import { until } from "./until.ts";

const passed = (outputs: Record<string, string> = {}): Ended => ({
  state: "passed",
  exitCode: 0,
  result: { result: "success", outputs },
});

describe("a standby", () => {
  let place: Place;
  let container: Computer;
  let keeper: Keeper;

  beforeEach(() => {
    place = new Place();
    keeper = new Keeper((ask) => container.look(ask));
  });
  afterEach(async () => {
    await keeper.stop();
    await place.close();
  });

  const push = (files?: Record<string, string>) => place.push(files);
  const standsFor = (heads: Record<string, string>) => place.standsFor(heads);
  const last = (commit: string) => place.last(commit);
  const start = (name: string) => place.started(name);
  const look = (ask: unknown) => container.look(ask);

  /** A new container, filled with what the router said and what was kept, and its agent. */
  function boot(its: StandsFor): void {
    const { copy, logs } = keeper;
    container = place.standby({ standsFor: its, ...(copy === undefined ? {} : { copy }) });
    keeper = Object.assign(new Keeper((ask) => container.look(ask)), { copy, logs });
  }

  /** The container is gone, its processes with it: nothing of it is heard any more, and its folder is lost. */
  async function crash(): Promise<void> {
    await keeper.stop();
    await container.crash();
    rmSync(container.p.dir, { recursive: true, force: true });
  }

  /** The same once where that job runs was kept: with a copy from before, it may have run, and isn't run again. */
  async function crashWith({ id }: { id: string }): Promise<void> {
    await until("where it runs to be known", () => container.agent.queue.get(id)?.remote !== undefined);
    await keeper.stop();
    await keeper.once();
    await crash();
  }

  it("runs what is pushed while its router is away, and has what only that one may run wait", async () => {
    const before = push();
    boot(standsFor({ main: before }));
    keeper.start();
    const commit = push();
    const build = await start("ci/build");
    expect(build).toMatchObject({ project: "web", repo: REPO, commit, branch: "main", report: true });
    place.cloud.end(build.id, passed({ word: "yes" }), "built\n");
    const test = await start("ci/test");
    await until("the other to wait", () => container.waits("ci/mine"));
    expect(keeper.last?.quiet).toBe(false);
    place.cloud.end(test.id, passed(), "tested\n");
    await until("its statuses", () => last(commit).test === "success" && last(commit).mine === "pending");
    expect(place.statuses.get(commit)?.get("mine")?.description).toBe("waiting for mac, which is away");
    expect(last(before)).toEqual({});
    await until("all to be kept", () => Object.keys(keeper.logs).length === 2 && keeper.last?.quiet);
    expect(keeper.copy?.heads).toEqual({ [REPO]: { main: commit } });
    expect(new TextDecoder().decode(Bun.gunzipSync(Buffer.from(keeper.logs[build.id] as string, "base64")))).toEndWith(
      "built\n",
    );
  });

  it("does nothing outside before the copy that says so is kept", async () => {
    boot(standsFor({ main: push() }));
    await keeper.once();
    const commit = push();
    await until("its job", () => container.jobs().some((job) => job.state === "running"));
    // What is given and never said to be kept lets nothing go.
    const { has } = keeper;
    for (let i = 0; i < 3; i++) await look({ has, take: 1, hand: false });
    expect([place.cloud.started, last(commit)]).toEqual([[], {}]);
    keeper.start();
    await start("ci/build");
    await until("its status", () => last(commit).build === "pending");
  });

  it("does nothing outside as its agent stops, and the next one does it, unless it may be done already", async () => {
    for (const isKept of [false, true]) {
      keeper = new Keeper(look);
      place.cloud.started.length = 0;
      const before = push();
      boot(standsFor({ main: before }));
      await keeper.once();
      const commit = push();
      await until("its job", () => container.jobs().some((job) => job.state === "running"));
      // A copy that says it starts: lost on its way, or kept, and the answer lost.
      await (isKept ? keeper.once() : look({ has: keeper.has, take: 1, hand: false }));
      await crash();
      expect([place.cloud.started, last(commit)]).toEqual([[], {}]);
      boot(standsFor({ main: before }));
      keeper.start();
      const how = isKept ? "error" : "pending";
      await until("its status", () => last(commit).build === how);
      expect(place.cloud.started).toHaveLength(isKept ? 0 : 1);
      await crash();
    }
  });

  it("goes on in another folder from what was kept, wherever it stopped", async () => {
    boot(standsFor({ main: push() }));
    keeper.start();
    const commit = push();
    const build = await start("ci/build");
    await crashWith(build);
    // It ends while nothing is there, and another push comes.
    place.cloud.end(build.id, passed({ word: "yes" }), "built\n");
    boot(standsFor({ main: "0".repeat(40) }));
    keeper.start();
    const test = await start("ci/test");
    expect(container.agent.queue.get(build.id)?.log).toBe(join(container.p.logs, `${build.id}.log`));
    await crashWith(test);
    place.cloud.end(test.id, passed(), "tested\n");
    boot(standsFor({ main: "0".repeat(40) }));
    keeper.start();
    await until("its statuses", () => last(commit).test === "success" && last(commit).mine === "pending");
    expect(last(commit).build).toBe("success");
    // Each once, and the push once.
    expect(place.cloud.started.map((job) => job.name).sort()).toEqual(["ci/build", "ci/test"]);
    expect(new TextDecoder().decode(Bun.gunzipSync(Buffer.from(keeper.logs[build.id] as string, "base64")))).toEndWith(
      "built\n",
    );
    expect(readFileSync(container.p.watched, "utf8")).toContain(cloneOf(container.p.pushed, REPO));
  });

  it("gives its work back once nothing of it runs, and does nothing more", async () => {
    boot(standsFor({ main: push() }));
    keeper.start();
    const commit = push();
    const build = await start("ci/build");
    await keeper.stop();
    // Its router is back: one pushed now is that one's.
    const later = push({ "a.txt": "a" });
    const busy = await until("it to take no more", async () => {
      const looked = await keeper.once({ take: false, hand: true });
      return !looked.takes && looked;
    });
    // Its heads are newer than its router's still, as it took pushes last in that round.
    expect([busy.quiet, busy.handed, busy.took]).toEqual([false, undefined, 1]);
    place.cloud.end(build.id, { state: "failed", exitCode: 1, result: { result: "failure", outputs: {} } }, "no\n");
    const handed = await until("it to be given", async () => {
      const looked = await keeper.once({ take: false, hand: true });
      return looked.handed && looked;
    });
    expect(handed).toMatchObject({ quiet: true, handed: true });
    expect(keeper.copy?.heads).toEqual({ [REPO]: { main: commit } });
    // Asked again, as when the answer was lost.
    const again = await look({ hand: true });
    expect(again).toMatchObject({ handed: true, copy: { heads: keeper.copy?.heads } });
    // How its last job ended was said first: no one else knows it yet.
    expect(last(commit).build).toBe("failure");
    const before = last(commit);
    await Bun.sleep(100);
    expect([last(commit), last(later), place.cloud.started.length]).toEqual([before, {}, 1]);
  });

  it("gives its work while a cloud's jobs go on, to whoever goes on from it, once nothing is being started", async () => {
    const goes = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const reached = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const holds = async (at: number) => {
      reached[at]?.resolve();
      await goes[at]?.promise;
    };
    const { start: starts } = place.cloud;
    place.cloud.start = async (...its) => {
      await holds(1);
      return starts.apply(place.cloud, its);
    };
    const env = () => ({ ...process.env, GIT_CONFIG_GLOBAL: place.gitconfig, TOWERLINE_HOME: container.p.dir });
    const run = async (command: readonly string[], cwd: string) => {
      await holds(0);
      return startCommand(command, cwd, { ...env(), TOWERLINE_NOTIFY: "0", TOWERLINE_JOB: "" });
    };
    container = place.standby({ standsFor: standsFor({ main: push() }) }, {}, { start: run });
    keeper.start();
    push();
    const asks = async () => (await keeper.once({ take: false, hand: true, goesOn: true })).handed;
    // The push's run is being started, and then its job is, on its cloud.
    for (const at of [0, 1]) {
      await reached[at]?.promise;
      // What it says of it is kept: that isn't what it waits for.
      await Bun.sleep(300);
      await keeper.stop();
      expect([at, await asks(), await asks()]).toEqual([at, undefined, undefined]);
      keeper.start();
      goes[at]?.resolve();
    }
    const build = await start("ci/build");
    await keeper.stop();
    const handed = await until("it to be given", async () => (await asks()) && keeper.last);
    expect([handed.quiet, container.agent.queue.get(build.id)?.state]).toEqual([false, "running"]);
    // One that goes on from it has the job, and how it ends.
    boot(standsFor({ main: "0".repeat(40) }));
    keeper.start();
    place.cloud.end(build.id, passed({ word: "yes" }), "built\n");
    await start("ci/test");
    expect(place.cloud.started).toHaveLength(2);
  });

  it("has a job's log kept before what the job has on a cloud goes", async () => {
    const cleared: [string, boolean][] = [];
    const clear = async (job: Pick<Job, "id" | "name">) =>
      void cleared.push([job.name, keeper.logs[job.id] !== undefined]);
    Object.assign(place.cloud, { clear });
    boot(standsFor({ main: push() }));
    keeper.start();
    push();
    const build = await start("ci/build");
    place.cloud.end(build.id, passed({ word: "yes" }), "built\n");
    await until("its end", () => container.states()["ci/build"] === "passed");
    expect(cleared).toEqual([["ci/build", true]]);
    // Not given once more with its end.
    await keeper.stop();
    const { logs } = await look({ hand: false });
    expect(logs).toEqual({});
  });

  it("starts no job while it is to give its work back, and goes on when its router leaves again", async () => {
    boot(standsFor({ main: push() }));
    keeper.start();
    push();
    const build = await start("ci/build");
    // What runs beside it, so that nothing is given back yet.
    const { queue } = container.agent;
    const other = { project: "web", name: "x", command: ["x"], weight: 1, targets: ["instabox"] };
    queue.submit({ ...other, steps: { spec: {}, runsOn: [] } }, () => {});
    await start("x");
    await keeper.stop();
    keeper.start({ take: false, hand: true });
    place.cloud.end(build.id, passed({ word: "yes" }), "built\n");
    await until("the next to wait", () => queue.list("queued").some((job) => job.name === "ci/test"));
    await Bun.sleep(100);
    expect(place.cloud.started.map((job) => job.name)).toEqual(["ci/build", "x"]);
    await keeper.stop();
    keeper.start();
    await start("ci/test");
  });

  it("starts nothing that it queued once it gave its work back", async () => {
    boot(standsFor({ main: push() }));
    await keeper.once();
    // Not while it looks at the branches, as it does at first: asked again.
    await until("it to be given", async () => (await keeper.once({ take: false, hand: true })).handed === true);
    const { id } = container.agent.queue.submit(
      { project: "web", name: "x", command: ["x"], weight: 1, targets: ["instabox"], steps: { spec: {}, runsOn: [] } },
      () => {},
    );
    await Bun.sleep(20);
    expect(container.agent.queue.get(id)?.state).toBe("queued");
  });

  it("runs no push that another Towerline has already", async () => {
    boot(standsFor({ main: push() }));
    keeper.start({ take: false });
    const commit = push();
    place.statuses.set(
      commit,
      new Map([["checks", { state: "pending", context: "towerline/checks", description: "" }]]),
    );
    await keeper.stop();
    keeper.start();
    await until("it to be left", () => keeper.copy?.heads[REPO]?.main === commit);
    expect([
      container.jobs(),
      place.said.some((line) => line.includes("another Towerline has its jobs already")),
    ]).toEqual([[], true]);
  });

  it("has a new push lie while its router is there too, whose own hook may be starting it", async () => {
    let now = Date.now();
    const before = push();
    container = place.standby({ standsFor: standsFor({ main: before }) }, { starterTimes: { now: () => now } });
    keeper = new Keeper(look);
    keeper.start({ lies: true });
    const commit = push();
    await until("it to be asked after", () => place.asked.includes(commit));
    now += LENT_LIE_MS - 1;
    await Bun.sleep(300);
    expect([container.jobs(), place.said]).toEqual([[], []]);
    now += 1;
    expect((await start("ci/build")).commit).toBe(commit);
    // Once its router is away none lies.
    await keeper.stop();
    keeper.start();
    await until("it to hear that", () => container.agent.queue.list("running").length === 1 && keeper.last?.takes);
    const next = push();
    await until("it to be started", () => place.cloud.started.some((job) => job.commit === next));
  });

  it("watches no repository that its login may not push to, or that no code host it knows has", async () => {
    place.mayPush = false;
    const before = push();
    const elsewhere = { project: "other", repo: "https://example.com/other.git", watch: { main: "all" }, heads: {} };
    const its = standsFor({ main: before });
    boot({ ...its, repositories: [...its.repositories, elsewhere] });
    keeper.start();
    push();
    await until("it to be said", () => place.said.some((line) => line.includes("may not push to it")));
    await Bun.sleep(100);
    expect(container.jobs()).toEqual([]);
  });

  it("gives no copy once it stops: its queue has how that ends its jobs", async () => {
    container = place.standby({ standsFor: standsFor({ main: push() }) }, { lookMs: 60_000 });
    let { boot, at } = await look({ hand: false });
    // Until one waits for something new.
    let waits: Promise<Looked>;
    for (;;) {
      waits = look({ has: { boot, at }, hand: false });
      const early = await Promise.race([waits, Bun.sleep(500)]);
      if (early === undefined) break;
      ({ boot, at } = early);
    }
    const stops = container.agent.stop();
    await expect(waits).rejects.toThrow("this standby stops");
    await stops;
  });

  it("answers no look when it is no standby, nor one that says nothing", async () => {
    boot(standsFor({}));
    await expect(look([])).rejects.toThrow("a look is a JSON object");
    await container.crash();
    rmSync(container.p.standby);
    const agent = startAgent({ dir: container.p.dir });
    try {
      await expect(look({ hand: false })).rejects.toThrow();
    } finally {
      await agent.stop();
    }
  });
});

describe("what a look asks", () => {
  it("is read whole, or refused", () => {
    expect(parseLook({ hand: false })).toEqual({ hand: false });
    expect(parseLook({ take: 2, lies: 1, hand: true })).toEqual({ take: 2, hand: true });
    expect(parseLook({ take: 2, lies: true, hand: true, has: { boot: "a", at: 3, more: 1 } })).toEqual({
      ...{ take: 2, lies: true, hand: true },
      has: { boot: "a", at: 3 },
    });
    for (const wrong of [null, [], {}, { take: true, hand: false }, { hand: 1 }, { hand: true, has: {} }]) {
      expect(parseLook(wrong)).toBeString();
    }
  });
});
