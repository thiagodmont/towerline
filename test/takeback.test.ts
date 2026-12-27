import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentClient } from "../src/client.ts";
import { copyOf, takeBack } from "../src/copy.ts";
import { Made } from "../src/made.ts";
import type { Ended, Job, JobRequest } from "../src/model.ts";
import { ownFolder, paths } from "../src/paths.ts";
import { Store } from "../src/store.ts";
import { MOST_MS, Unfinished } from "../src/unfinished.ts";
import { Keeper } from "./fixtures/keeper.ts";
import { CI, type Computer, Place, REPO } from "./fixtures/place.ts";
import { until } from "./until.ts";

const passed = (outputs: Record<string, string> = {}): Ended => ({
  state: "passed",
  exitCode: 0,
  result: { result: "success", outputs },
});

describe("what a standby gave back, on the router", () => {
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

  /** A push while the router is away, whose first job runs on the cloud. */
  async function pushed() {
    container = place.standby({ standsFor: place.standsFor({ main: place.push() }) });
    keeper.start();
    const commit = place.push();
    const build = await place.started("ci/build");
    return { commit, build };
  }
  const given = () => {
    const { heads: _, ...copy } = keeper.copy as NonNullable<Keeper["copy"]>;
    return { copy, logs: keeper.logs };
  };

  it("is there with all that it was, and what waited for the router runs, with what the others gave", async () => {
    const { commit, build } = await pushed();
    place.cloud.end(build.id, passed({ word: "yes" }), "built\n");
    const test = await place.started("ci/test");
    place.cloud.end(test.id, passed(), "tested\n");
    await until("the other to wait", () => container.waits("ci/mine"));
    await keeper.stop();
    await until("it to be given", async () => (await keeper.once({ take: false, hand: true })).handed === true);
    await container.crash();

    // As one that took on the heads its standby dealt with: it looks at that push no more by itself.
    const { agent, jobs, p } = place.router({ main: commit });
    await agent.takeBack(given());
    // An answer that was lost: given once more.
    await agent.takeBack(given());
    // Each says how it ended by itself.
    await until("the rest to run", () => Object.values(place.last(commit)).join() === "success,success,success");
    expect(jobs.call({ agent } as Computer).map(({ name, state, target }) => [name, state, target])).toEqual([
      ["ci/build", "passed", "instabox"],
      ["ci/test", "passed", "instabox"],
      ["ci/mine", "canceled", null],
      ["ci/mine", "passed", "local"],
    ]);
    expect(readFileSync(join(p.logs, `${build.id}.log`), "utf8")).toEndWith("\nbuilt\n");
    expect(place.cloud.started).toHaveLength(2);
    // It is run from the project's own folder, where its commit wasn't yet.
    expect(place.git("-C", join(place.root, "web"), "cat-file", "-t", commit)).toBe("commit");
    expect(place.said).toContain("towerline agent: the standby gave back 3 jobs of 1 push");
    // What it was taken in through is gone.
    expect(readdirSync(p.runs)).toEqual([]);
  });

  it("has the statuses that its standby couldn't post", async () => {
    const { commit, build } = await pushed();
    await until("the first to be said", () => place.last(commit).build === "pending");
    place.posts = false;
    place.cloud.end(build.id, passed({ word: "no" }), "built\n");
    await until("its end to be kept", () => keeper.logs[build.id] !== undefined);
    await keeper.stop();
    await container.crash();
    place.posts = true;
    await place.router({ main: commit }).agent.takeBack(given());
    await until("it to be said", () => place.last(commit).build === "success");
  });

  it("waits there for days, and goes on however old it is when it was cut short", async () => {
    const yml = ".towerline/towerline.yml";
    const watch = { "*": "all" };
    const standsFor = (heads: Record<string, string>) =>
      place.standsFor({}, { repositories: [{ project: "web", repo: REPO, watch, heads }] });
    const main = place.push({ ...CI, [yml]: CI[yml].replace("main: all", '"*": all') });
    const heads = { main, waits: place.push({}, "waits"), goes: place.push({}, "goes") };
    container = place.standby({ standsFor: standsFor(heads) });
    keeper.start();
    // Of one push the job for the computer alone is left: no program of it is there. The other's first job runs.
    const waits = place.push({}, "waits");
    place.cloud.end((await place.started("ci/build")).id, passed({ word: "no" }));
    const isAtRest = () => container.jobs().some((job) => job.name === "ci/mine" && job.cut);
    await until("it to wait with no program", () => isAtRest() && container.programs().length === 0);
    const goes = place.push({}, "goes");
    const runs = () => container.jobs().find((job) => job.commit === goes && job.remote !== undefined);
    const build = await until("the other to run", runs);
    await until("that to be kept", async () => (await keeper.once({})).copy === undefined);
    await keeper.stop();
    await container.crash();
    const copy = keeper.copy as NonNullable<Keeper["copy"]>;
    const file = join(place.root, "state.db");
    writeFileSync(file, Bun.gunzipSync(Buffer.from(copy.state, "base64")));
    const db = new Database(file);
    db.run("update runs set began_at = began_at - $ms", [3 * MOST_MS]);
    db.close();
    const state = Buffer.from(Bun.gzipSync(readFileSync(file))).toString("base64");
    container = place.standby({ standsFor: standsFor(copy.heads[REPO] ?? {}), copy: { ...copy, state } });
    keeper.has = undefined;
    keeper.start();
    place.cloud.end(build.id, passed({ word: "yes" }));
    const isNext = (job: Job) => job.commit === goes && job.name === "ci/test";
    await until("the other to go on", () => place.cloud.started.some(isNext));
    // They were looked at together, and what waits is still to be run.
    const its = await new AgentClient(container.p.socket).request("GET", `/v1/commits/${waits}`);
    expect(((await its.json()) as { runs: { going: boolean }[] }).runs.map(({ going }) => going)).toEqual([true]);
  });

  it("isn't gone on with when its commit is on its branch no more: it may be anyone's", async () => {
    const { commit, build } = await pushed();
    place.cloud.end(build.id, passed({ word: "no" }));
    await until("the other to wait", () => container.waits("ci/mine"));
    await until("that to be kept", async () => (await keeper.once({})).copy === undefined);
    await keeper.stop();
    await container.crash();
    place.git("-C", join(place.root, "remote.git"), "update-ref", "refs/heads/main", `${commit}^`);
    const { agent, states } = place.router({ main: commit });
    await agent.takeBack(given());
    await until("why to be said", () => place.said.some((line) => line.includes("isn't on its branch any more")));
    expect(states.call({ jobs: () => agent.queue.list() } as Computer)["ci/mine"]).toBe("canceled");
  });

  it("waits for the project's folder when that can't be read as it comes, and goes on once it can", async () => {
    const { commit, build } = await pushed();
    place.cloud.end(build.id, passed({ word: "yes" }));
    const test = await place.started("ci/test");
    place.cloud.end(test.id, passed());
    await until("the other to wait", () => container.waits("ci/mine"));
    await until("the statuses", () => place.last(commit).test === "success");
    await until("that to be kept", async () => (await keeper.once({})).copy === undefined);
    await keeper.stop();
    await container.crash();
    // Its settings don't watch a branch as they are now: no run of any repository but a watched one is gone on with.
    const settings = join(place.root, "web", ".towerline", "towerline.yml");
    writeFileSync(settings, "watch: main\n");
    const first = place.router({ main: commit });
    await first.agent.takeBack(given());
    await until("why to be said", () => place.said.some((line) => line.includes("isn't watched here, or its folder")));
    expect([first.jobs().length, first.states()["ci/mine"]]).toEqual([3, "canceled"]);
    await first.crash();
    writeFileSync(settings, CI[".towerline/towerline.yml"]);
    place.router();
    await until("the rest to run", () => place.last(commit).mine === "success");
  });

  it("goes on where it runs, when its container was gone before it could give it", async () => {
    const { commit, build } = await pushed();
    await until("where it runs to be kept", () => container.agent.queue.get(build.id)?.remote !== undefined);
    await Bun.sleep(300);
    await keeper.stop();
    await container.crash();
    const router = place.router({ main: commit });
    await router.agent.takeBack(given());
    expect(router.states()["ci/build"]).toBe("running");
    place.cloud.end(build.id, passed({ word: "yes" }), "built\n");
    const test = await place.started("ci/test");
    place.cloud.end(test.id, passed());
    await until("all to pass", () => {
      const { build, test, mine } = place.last(commit);
      return [build, test, mine].every((state) => state === "success");
    });
  });

  it("isn't gone on with when the router ran a newer push of the branch meanwhile", async () => {
    const { commit, build } = await pushed();
    place.cloud.end(build.id, passed({ word: "yes" }));
    const test = await place.started("ci/test");
    place.cloud.end(test.id, passed());
    await until("the other to wait", () => container.waits("ci/mine"));
    await until("the statuses", () => place.last(commit).test === "success");
    await keeper.stop();
    // Its router is back: what is pushed from now on is that one's.
    await until("it to take none", async () => !(await keeper.once({ take: false })).takes);
    const router = place.router();
    await until("the branch to be watched", () => existsSync(router.p.watched));
    place.push();
    await until("its first job on the cloud", () => place.cloud.started.length === 3);
    await until("it to be given", async () => (await keeper.once({ take: false, hand: true })).handed === true);
    await router.agent.takeBack(given());
    await until("it to be left", () => place.said.some((line) => line.includes("a newer run has its jobs")));
    await until("that to be said", () => place.last(commit).mine === "error");
  });
});

describe("taking in another queue's state", () => {
  const request: JobRequest = { project: "web", name: "x", command: ["x"], weight: 1, targets: ["local"], repo: REPO };
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "tl-take-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const folder = (name: string) => {
    const p = paths(join(root, name));
    ownFolder(p);
    return p;
  };
  const said: string[] = [];
  const options = { follows: () => false, say: (line: string) => void said.push(line) };
  const packed = (text: string) => Buffer.from(Bun.gzipSync(text)).toString("base64");
  beforeEach(() => void said.splice(0));

  /** A standby's state, changed by SQL as whoever keeps it may. */
  const changed = (from: Store, sql = "select 1") => {
    const file = join(root, `${crypto.randomUUID()}.db`);
    from.copyTo(file);
    const db = new Database(file);
    db.run(sql);
    db.close();
    return { state: Buffer.from(Bun.gzipSync(readFileSync(file))).toString("base64"), asked: [] };
  };
  const watched = {
    ...{ id: "1b4e28ba-2fa1", project: "web", commit: "a".repeat(40), branch: "main", repo: REPO, planned: ["x"] },
    ...{ left: ["x"], allowed: [], results: {} },
    how: { args: ["--detach", "--report", "--set", "all", "--log", "/x"], root: "/there" },
  };

  it("takes what is new, in its order, with the jobs that waited over, and nothing twice", () => {
    const [there, here] = [folder("there"), folder("here")];
    const [from, to] = [new Store(there.state), new Store(here.state)];
    const mine = to.add({ ...request, name: "mine" });
    const [first, waits] = [from.add(request), from.add({ ...request, name: "waits" })];
    from.start(first.id, "local", join(there.logs, `${first.id}.log`));
    from.end(first.id, "passed", 0);
    from.runBegan({
      ...{ ...watched, id: "r1", planned: ["x", "waits"], left: ["waits"] },
    });
    const asked = [{ key: `towerline-${crypto.randomUUID()}`, job: "j1", request: {}, box: "b1" }];
    const { heads: _, ...rest } = copyOf(from, there, []);
    const copy = { ...rest, asked };
    const log = packed("passed\n");
    const logs = { [first.id]: log, jnone: log };
    expect(takeBack(to, here, { copy, logs }, { ...options, now: 5 })).toEqual({
      jobs: [first.id, waits.id],
      runs: ["r1"],
    });
    expect(to.list().map(({ id, state }) => [id, state])).toEqual([
      [mine.id, "queued"],
      [first.id, "passed"],
      [waits.id, "canceled"],
    ]);
    expect(to.get(first.id)?.log).toBe(join(here.logs, `${first.id}.log`));
    expect([
      readFileSync(join(here.logs, `${first.id}.log`), "utf8"),
      existsSync(join(here.logs, "jnone.log")),
    ]).toEqual(["passed\n", false]);
    expect(to.openRuns()).toMatchObject([{ id: "r1", how: { root: "", back: 5 } }]);
    expect(new Made(here.celesto).all()).toEqual(asked);
    to.runEnded("r1");
    // One that went on here has more in its log than what was given.
    writeFileSync(join(here.logs, `${first.id}.log`), "passed\nand more\n");
    expect(takeBack(to, here, { copy, logs }, options)).toEqual({ jobs: [], runs: [] });
    expect(readFileSync(join(here.logs, `${first.id}.log`), "utf8")).toBe("passed\nand more\n");
    expect([to.list().length, to.openRuns()]).toEqual([3, []]);
    from.close();
    to.close();
  });

  it("takes nothing of one that is a newer Towerline's, or has a job whose log would be another file", () => {
    const [there, here] = [folder("there"), folder("here")];
    const [from, to] = [new Store(there.state), new Store(here.state)];
    from.add(request);
    from.runBegan(watched);
    for (const [sql, why] of [
      ["pragma user_version = 9999", "newer Towerline"],
      ["update jobs set id = '../../x'", "a job whose id isn't one of Towerline's"],
      ["update runs set id = '../../x'", "a run whose id isn't one of Towerline's"],
    ] as const)
      expect(() => takeBack(to, here, { copy: changed(from, sql), logs: {} }, options)).toThrow(why);
    expect([to.list(), readdirSync(here.runs)]).toEqual([[], []]);
    from.close();
    to.close();
  });

  it("goes on with a watched branch's set alone, made anew, and runs a job again as its project's alone", () => {
    const [there, here] = [folder("there"), folder("here")];
    const from = new Store(there.state);
    const again = { job: "x", entry: "1", on: "local", container: "their/image" };
    const [one, two] = [from.add({ ...request, again }), from.add({ ...request, again: { folder: "/there" } })];
    from.runBegan(watched);
    const its = (sql?: string) => {
      const to = new Store(":memory:");
      takeBack(to, here, { copy: changed(from, sql), logs: {} }, { ...options, now: 5 });
      return to;
    };
    const to = its();
    expect([to.get(one.id)?.again, to.get(two.id)?.again]).toEqual([{ job: "x", entry: "1" }, undefined]);
    const args = ["--report", "--on-remote", "--set", "all", "--commit", watched.commit, "--repo", REPO];
    // From which folder is this machine's to say, once it is gone on with.
    expect(to.openRuns().map(({ how }) => how)).toEqual([{ args, root: "", back: 5 }]);
    // Not one that says no set, or no commit, or no branch.
    for (const sql of [
      `update runs set how = '{"args":["--","sh"],"root":"/"}'`,
      `update runs set how = '{"args":["--set","--log"],"root":"/"}'`,
      "update runs set commit_sha = 'main'",
      "update runs set branch = null",
      "update runs set repo = null",
    ])
      expect([sql, its(sql).openRuns()]).toEqual([sql, []]);
    from.close();
  });

  it("takes in the rest when a log can't be kept, or what it asked of Celesto can't be written down", () => {
    const [there, here] = [folder("there"), folder("here")];
    const [from, to] = [new Store(there.state), new Store(here.state)];
    const { id } = from.add(request);
    // Neither is a folder here.
    for (const path of [here.logs, here.celesto]) writeFileSync(path, "");
    const asked = [{ key: `towerline-${crypto.randomUUID()}`, job: id, request: {} }];
    const given = { copy: { ...changed(from), asked }, logs: { [id]: packed("said\n") } };
    expect(takeBack(to, here, given, options)).toEqual({ jobs: [id], runs: [] });
    expect(said).toEqual([
      expect.stringContaining("couldn't keep the logs"),
      expect.stringContaining("couldn't write down the computers"),
    ]);
    from.close();
    to.close();
  });

  it("has the last job of a commit be the one that came to be last, not the one that came here last", () => {
    let now = 10;
    const clock = { now: () => now, id: () => `j${now}` };
    const [there, here] = [folder("there"), folder("here")];
    const [from, to] = [new Store(there.state, clock), new Store(here.state, clock)];
    const its = { ...request, commit: "a".repeat(40), report: true };
    const older = from.add(its);
    from.runBegan({ ...watched, id: "older" });
    now = 20;
    const newer = to.add(its);
    to.runBegan({ ...watched, id: "newer" });
    takeBack(to, here, { copy: changed(from), logs: {} }, options);
    expect([to.superseded(older.id), to.superseded(newer.id)]).toEqual([true, false]);
    expect(to.jobsOf(its.commit).map(({ id }) => id)).toEqual([older.id, newer.id]);
    expect(to.runsOf(its.commit).map(({ id }) => id)).toEqual(["older", "newer"]);
    from.close();
    to.close();
  });

  it("finishes a run as old as its user was away: a day counts from when it was given back", () => {
    const store = new Store(":memory:");
    const asked: string[] = [];
    let now = Date.now();
    const unfinished = (mostMs?: number) =>
      new Unfinished({
        ...{ store, coming: { has: () => false }, folder: root, say: () => {}, now: () => now },
        ...(mostMs === undefined ? {} : { mostMs }),
        start: async (id) => {
          asked.push(id);
          return { code: 0, out: "", err: "" };
        },
      });
    const run = { project: "web", commit: "a".repeat(40), planned: ["x"], left: ["x"], allowed: [], results: {} };
    const its = unfinished();
    now += 3 * MOST_MS;
    store.runBegan({ ...run, id: "r1", how: { args: [], root: "/here", back: now - 1000 } });
    store.runBegan({ ...run, id: "r2", commit: "b".repeat(40), how: { args: [], root: "/here", back: 5 } });
    its.look();
    expect(asked).toEqual([]);
    its.add(["r1", "r2", "none"]);
    its.look();
    expect([asked, store.isOpen("r2")]).toEqual([["r1"], false]);
    // On a standby itself, whatever its age.
    store.runBegan({ ...run, id: "r3", commit: "c".repeat(40), how: { args: [], root: "/here" } });
    unfinished(Number.POSITIVE_INFINITY).look();
    expect(asked).toContain("r3");
    writeFileSync(join(root, "done"), "");
    store.close();
  });
});
