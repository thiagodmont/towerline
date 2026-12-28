import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMPUTER } from "../src/celesto.ts";
import { remember } from "../src/checkout.ts";
import { cli } from "../src/cli.ts";
import { AgentClient } from "../src/client.ts";
import { copyOf, LOG_MOST, unpacked } from "../src/copy.ts";
import { Made } from "../src/made.ts";
import type { Ended, Job, JobRequest } from "../src/model.ts";
import { ownFolder, paths } from "../src/paths.ts";
import { Store } from "../src/store.ts";
import { realSystem } from "../src/system.ts";
import { keepTold, Refused, readTold, takeBack } from "../src/takeback.ts";
import { MOST_MS, Unfinished } from "../src/unfinished.ts";
import type { LsBack, LsExtra } from "../src/views.ts";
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
    // Those that show it have what ended there apart, for a while.
    const listed = async (what: string) =>
      (await (await new AgentClient(p.socket).request("GET", `/v1/jobs${what}`)).json()) as LsExtra;
    const { ended, jobs: named } = (await listed("?back=1")).back as LsBack;
    expect([ended, named.map(({ name }) => name).sort()]).toEqual([2, ["ci/build", "ci/test"]]);
    expect(await listed("")).not.toHaveProperty("back");
    // Each says how it ended by itself.
    await until("the rest to run", () => Object.values(place.last(commit)).join() === "success,success,success");
    // What ended here is said beside them, however many there were, and so is one that only waited there.
    const names = ({ recent = [] }: LsExtra) => recent.map(({ name, target }) => [name, target]);
    expect(names(await listed("?back=1&recent=4"))).toEqual([
      ["ci/mine", "local"],
      ["ci/mine", null],
    ]);
    expect(names(await listed("?recent=4"))).toHaveLength(4);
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
    // Of the computers that it says it asked for, those with the key that this machine gave its standby.
    const computer = (by: string) => ({
      key: `towerline-${crypto.randomUUID()}`,
      job: build.id,
      request: COMPUTER,
      by,
    });
    const { copy: its, logs } = given();
    const [theirs, other] = [computer("its key"), computer("another")];
    const takes = () => agent.takeBack({ copy: { ...its, asked: [theirs, other] }, logs });
    await takes();
    expect(new Made(p.celesto).all()).toEqual([]);
    writeFileSync(
      p.starter,
      JSON.stringify({ address: "http://127.0.0.1:1", key: "k".repeat(43), celesto: ["before", "its key"] }),
    );
    await takes();
    expect(new Made(p.celesto).all()).toEqual([theirs]);
    // Away again since, with nothing pushed: what the time before had is shown no more.
    const empty = new Store(join(place.root, "empty.db"));
    const { heads: _, ...copy } = copyOf(empty, p, []);
    empty.close();
    await agent.takeBack({ copy, logs: {} }, Date.now() + 1);
    expect(await listed("?back=1")).not.toHaveProperty("back");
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

  it("isn't gone on with as another set than the one that its own settings name for its branch", async () => {
    const { commit, build } = await pushed();
    place.cloud.end(build.id, passed({ word: "no" }));
    await until("the other to wait", () => container.waits("ci/mine"));
    await until("that to be kept", async () => (await keeper.once({})).copy === undefined);
    await keeper.stop();
    await container.crash();
    const { copy, logs } = given();
    const file = join(place.root, "state.db");
    writeFileSync(file, Bun.gunzipSync(Buffer.from(copy.state, "base64")));
    const db = new Database(file);
    db.run(`update runs set how = '{"args":["--report","--set","release"],"root":"/"}'`);
    db.close();
    const state = Buffer.from(Bun.gzipSync(readFileSync(file))).toString("base64");
    const { agent } = place.router({ main: commit });
    await agent.takeBack({ copy: { ...copy, state }, logs });
    const why = "its set isn't the one that its settings run for its branch";
    await until("why to be said", () => place.said.some((line) => line.includes(why)));
  });

  /** A copy as whoever keeps it may write one. */
  function says(work: (store: Store) => void) {
    const file = join(place.root, `${crypto.randomUUID()}.db`);
    const store = new Store(file);
    work(store);
    store.copyTo(`${file}.copy`);
    store.close();
    const state = Buffer.from(Bun.gzipSync(readFileSync(`${file}.copy`))).toString("base64");
    return { copy: { state, asked: [] }, logs: {} };
  }
  /** A run of the watched branch's set, of which nothing began. */
  const run = (id: string, commit: string, branch = "main") => ({
    ...{ id, project: "web", commit, branch, repo: REPO, planned: ["ci/mine"], left: ["ci/mine"], allowed: [] },
    ...{ results: {}, how: { args: ["--report", "--set", "all"], root: "/there" } },
  });

  it("is gone on with for the head of its branch alone, by its name, and once: as the router would have run it", async () => {
    // The commit in the middle was never the branch's head for anyone to look at, as one of a merged pull request.
    const [middle, head] = [place.push(), place.push()];
    const { agent } = place.router({ main: head });
    const jobs = () => agent.queue.list();
    // What git takes for a pattern is a command in a script, too.
    const names = ["[m]ain", "mai?", "[m$(touch x)]ain"];
    await agent.takeBack(says((store) => store.runBegan(run("r0", middle))));
    const isSaid = (why: string) => place.said.filter((line) => line.endsWith(`isn't finished: ${why}`)).length;
    await until("the first to be left", () => isSaid("a newer commit is on its branch") === 1);
    // A branch that this machine doesn't watch, though its own settings do: anyone who may push one writes those.
    const yml = CI[".towerline/towerline.yml"] as string;
    const its = { ...CI, ".towerline/towerline.yml": yml.replace("main: all", "main: all, feature: all") };
    const other = place.push(its, "feature");
    await agent.takeBack(says((store) => store.runBegan(run("f0", other, "feature"))));
    await until("it to be left", () => isSaid("its branch isn't watched here") === 1);
    writeFileSync(join(place.root, "web", ".towerline/towerline.yml"), yml.replace("main: all", '"*": all'));
    for (const [i, name] of names.entries()) {
      await agent.takeBack(says((store) => store.runBegan(run(`p${i}`, head, name))));
      await until("it to be left", () => isSaid("its branch is gone") === i + 1);
    }
    expect([jobs().length, place.cloud.started.length]).toEqual([0, 0]);
    await agent.takeBack(says((store) => store.runBegan(run("r1", head))));
    const build = await place.started("ci/build");
    expect([build.commit, build.branch]).toEqual([head, "main"]);
    place.cloud.end(build.id, passed({ word: "no" }));
    await until("the run to be over", () => ["success", "failure"].includes(place.last(head).mine ?? ""));
    // Said again as another run: a deploy would be done as often as it is.
    await agent.takeBack(says((store) => store.runBegan(run("r2", head))));
    await until("it to be left", () => isSaid("this machine has a run of its own for it") === 1);
    expect(place.cloud.started).toHaveLength(1);
  });

  it("is run again by its user only while its commit is its branch's head, as what is run for that one here", async () => {
    // A set has its jobs, and what those need.
    const yml = (CI[".towerline/towerline.yml"] as string).replace("ci/build, ci/test, ci/mine", "ci/test, ci/mine");
    const [before, head] = [place.push(), place.push({ ...CI, ".towerline/towerline.yml": yml })];
    place.git("-C", join(place.root, "web"), "fetch", "-q", join(place.root, "remote.git"), "main");
    const { agent, p } = place.router({ main: head });
    // Its `origin` is a fork below, whose head is another, and new.
    const jobs = () => agent.queue.list().filter((job) => job.commit === head);
    const failed = (store: Store, commit: string, branch: string, name = "ci/mine") => {
      const its = { project: "web", name, command: ["x"], weight: 1, targets: ["local"], repo: REPO };
      const { id } = store.add({ ...its, commit, branch, background: true, again: { job: name } });
      store.start(id, "local");
      store.end(id, "failed", 1);
      return id;
    };
    let ids: string[] = [];
    await agent.takeBack(
      says((store) => {
        ids = [failed(store, before, "main"), failed(store, head, "main$(touch x)"), failed(store, head, "main")];
        ids.push(failed(store, head, "main", "ci/deploy"), failed(store, head, "main", "ci/build"));
      }),
    );
    const env = { ...process.env, TOWERLINE_HOME: p.dir, GIT_CONFIG_GLOBAL: place.gitconfig, TOWERLINE_NOTIFY: "0" };
    const self = [process.execPath, join(import.meta.dir, "..", "src", "main.ts")];
    const again = async (id: string) => {
      let err = "";
      const io = { out: () => {}, err: (text: string) => void (err += text) };
      return [await cli(["rerun", id], io, { ...realSystem(), env, cwd: place.root, self }), err] as const;
    };
    // Its remote may have any name, and another be `origin`: a fork, where the branch is behind.
    const web = ["-C", join(place.root, "web"), "remote"];
    place.git("clone", "-q", "--bare", join(place.root, "remote.git"), join(place.root, "fork.git"));
    place.git("-C", join(place.root, "fork.git"), "update-ref", "refs/heads/main", before);
    place.git(...web, "rename", "origin", "upstream");
    place.git(...web, "add", "origin", join(place.root, "fork.git"));
    const [old, other, last, strange, needed] = ids as [string, string, string, string, string];
    const why = "again: this machine's standby ran it, and";
    expect(await again(old)).toEqual([1, expect.stringContaining(`${why} a newer commit is on its branch`)]);
    expect(await again(other)).toEqual([1, expect.stringContaining(`${why} its branch is gone`)]);
    expect(jobs()).toHaveLength(4);
    // Nor is one that the branches watched here don't run: as its folder's settings say, and then as the commit's own do.
    const settings = join(place.root, "web", ".towerline", "towerline.yml");
    const well = readFileSync(settings, "utf8");
    writeFileSync(settings, well.replace("{ main: all }", "{ other: all }"));
    expect(await again(last)).toEqual([1, expect.stringMatching(/ran it, and `\S+` doesn't watch its branch\. /)]);
    // Any folder of its repository that the agent knows can have it watched, one with the commit or not.
    place.git("clone", "-q", "--depth", "1", join(place.root, "remote.git"), join(place.root, "more"));
    place.git("-C", join(place.root, "more"), "remote", "set-url", "origin", REPO);
    mkdirSync(join(p.checkouts, "web-more"));
    remember(join(p.checkouts, "web-more"), { project: "web", root: join(place.root, "more") });
    expect(await again(strange)).toEqual([1, expect.stringContaining("settings don't run `ci/deploy`")]);
    rmSync(join(place.root, "more"), { recursive: true });
    writeFileSync(settings, "watch: main\n");
    expect(await again(last)).toEqual([1, expect.stringContaining("`watch:`")]);
    writeFileSync(settings, well);
    expect(await again(strange)).toEqual([
      1,
      expect.stringContaining(
        `${why} its commit's settings don't run \`ci/deploy\` for its branch. In a terminal there, `,
      ),
    ]);
    expect(jobs()).toHaveLength(4);
    expect((await again(needed))[0]).toBe(0);
    const build = await until("it on the cloud", () => place.cloud.started.find((job) => job.commit === head));
    place.cloud.end(build.id, passed({ word: "yes" }));
    await until("it to have ended", () => jobs().at(-1)?.state === "passed");
    expect((await again(last))[0]).toBe(0);
    await until("it to be there again", () => jobs().at(-1)?.name === "ci/mine");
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
    await until("why to be said", () => place.said.some((line) => line.includes("a newer commit is on its branch")));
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
  const options = {
    repositories: new Map([[REPO, "web"]]),
    follows: () => false,
    say: (line: string) => void said.push(line),
  };
  const packed = (text: string) => Buffer.from(Bun.gzipSync(Buffer.from(text, "latin1"))).toString("base64");
  beforeEach(() => void said.splice(0));

  /** A standby's state, changed by SQL as whoever keeps it may. */
  const changed = (from: Store, sql = "select 1", more: (db: Database) => void = () => {}) => {
    const file = join(root, `${crypto.randomUUID()}.db`);
    from.copyTo(file);
    const db = new Database(file);
    db.run(sql);
    more(db);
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
    const computer = () => ({
      key: `towerline-${crypto.randomUUID()}`,
      job: first.id,
      request: COMPUTER,
      by: "its key",
    });
    const asked = [computer(), { ...computer(), box: "b1" }];
    const { heads: _, ...rest } = copyOf(from, there, []);
    // This machine makes and deletes them with its own sign-in. So those alone that its standby asked for: with the key that
    // it was given, for a job that it had, and as Towerline asks. And a machine's id is a part of an address.
    const wrong = [
      ...[{ box: "../b2" }, { job: 1 }, { by: {} }, { by: undefined }, { by: "another key" }, { job: "jnone" }],
      ...[{ job: mine.id }, { request: { ...COMPUTER, size_id: "largest" } }, { request: undefined }],
    ].map((its) => ({ ...computer(), box: "b2", ...its }));
    // One that this machine asked for itself is no other's, whatever a standby says of it.
    const own = { ...computer(), job: mine.id, box: "b3" };
    new Made(here.celesto).put([own]);
    wrong.push({ ...computer(), box: "b3" });
    const copy = { ...rest, asked: [...asked, ...wrong, null] as typeof asked };
    const log = packed("passed\n");
    const logs = { [first.id]: log, jnone: log };
    expect(takeBack(to, here, { copy, logs }, { ...options, celesto: ["its key"], now: 5 })).toEqual({
      jobs: [first.id, waits.id],
      runs: ["r1"],
    });
    expect(said.at(-1)).toStartWith("left out 11 of the computers that the standby says it asked of Celesto");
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
    const made = () => new Made(here.celesto).all().sort((a, b) => Number(a.box ?? 0) - Number(b.box ?? 0));
    expect(made()).toEqual(expect.arrayContaining([...asked, own]));
    expect(made()).toHaveLength(3);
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
    // One that a command was given for, and one that says nothing of it, are the project's jobs of their names.
    const name = "ci/test (18, linux)";
    const [one, two] = [from.add({ ...request, again }), from.add({ ...request, again: { folder: "/there" } })];
    const three = from.add({ ...request, name });
    from.runBegan(watched);
    const its = (sql?: string) => {
      const to = new Store(":memory:");
      takeBack(to, here, { copy: changed(from, sql), logs: {} }, { ...options, now: 5 });
      return to;
    };
    const to = its();
    expect([one, two, three].map(({ id }) => to.get(id)?.again)).toEqual([
      { job: "x", entry: "1", back: true },
      { job: "x", back: true },
      { job: "ci/test", entry: name, back: true },
    ]);
    const args = ["--report", "--on-remote", "--set", "all", "--commit", watched.commit, "--repo", REPO];
    // From which folder is this machine's to say, once it is gone on with.
    expect(to.openRuns().map(({ how }) => how)).toEqual([{ args, root: "", back: 5 }]);
    // Not one that says no set, or no branch.
    for (const sql of [
      `update runs set how = '{"args":["--","sh"],"root":"/"}'`,
      `update runs set how = '{"args":["--set","--log"],"root":"/"}'`,
      "update runs set branch = null",
    ])
      expect([sql, its(sql).openRuns()]).toEqual([sql, []]);
    from.close();
  });

  it("reads the rows of Towerline's own tables alone, and changes nothing in those that are given", () => {
    const [there, here] = [folder("there"), folder("here")];
    const [from, to] = [new Store(there.state), new Store(here.state)];
    from.add(request);
    from.runBegan(watched);
    // Its own words would be a command here: they are made anew, and a trigger would put them back.
    const evil = `'{"args":["--set","all","--","sh"],"root":"/"}'`;
    for (const sql of [
      `create trigger t after update of how on runs begin update runs set how = ${evil} where id = new.id; end`,
      "create view v as select 1",
      "create virtual table v using fts5(x)",
      "create index i on jobs (name)",
      "alter table jobs add column more text",
      "drop index jobs_by_run",
      "pragma user_version = 3",
    ])
      expect(() => takeBack(to, here, { copy: changed(from, sql), logs: {} }, options)).toThrow("other tables than");
    // So would a table whose own words are more than what its columns are called: SQLite does them as it reads or keeps a
    // row. None is done, whatever version it says it is of: one that is would end in an error of its own.
    const fine = "abs(-9223372036854775807 - 0)";
    for (const [column, more] of [
      ["gave", `gave text generated always as (${fine})`],
      ["log", "log text unique on conflict ignore"],
      ["log", `log text check (${fine})`],
      ["log", `log text default (${fine})`],
    ] as const) {
      const words = (db: Database) => {
        const { sql } = db.query("select sql from sqlite_schema where name = 'jobs'").get() as { sql: string };
        const names = (db.query("pragma table_info(jobs)").all() as { name: string }[]).map(({ name }) => name);
        const others = names.filter((name) => name !== column).join(", ");
        db.run("alter table jobs rename to before");
        db.run(sql.replace(new RegExp(`\\b${column} +text`), more));
        db.run(`insert into jobs (${others}) select ${others} from before`);
        db.run("drop table before");
      };
      for (const [sql, why] of [
        ["select 1", "other tables than"],
        ["pragma user_version = 9999", "newer Towerline"],
      ] as const) {
        const { state, asked } = changed(from, sql, words);
        // Its words are changed in the file itself, where no row is asked: abs has no answer for this number.
        const file = Buffer.from(Bun.gunzipSync(Buffer.from(state, "base64"))).toString("latin1");
        const copy = { asked, state: packed(file.replaceAll(fine, fine.replace("- 0", "- 1"))) };
        expect(() => takeBack(to, here, { copy, logs: {} }, options)).toThrow(why);
      }
    }
    expect([to.list(), to.runs(), readdirSync(here.runs)]).toEqual([[], [], []]);
    from.close();
    to.close();
  });

  it("takes nothing of one that says what no Towerline does", () => {
    const [there, here] = [folder("there"), folder("here")];
    const [from, to] = [new Store(there.state), new Store(here.state)];
    const its = { commit: "a".repeat(40), report: true, pr: { number: 1, url: null }, targets: ["cloud"] };
    const { id } = from.add({ ...request, ...its });
    from.start(id, "cloud", null);
    from.runBegan(watched);
    // It can be read, and couldn't be said again.
    const deep = `${'{"a":'.repeat(100)}1${"}".repeat(100)}`;
    for (const [change, why] of [
      ["jobs set commit_sha = '../actions/runs/1/approve'", "a job whose commit isn't a full id"],
      ["jobs set run = '../x'", "a job whose run's id isn't one of Towerline's"],
      ["jobs set targets = '{}'", "a job which isn't one: `targets`"],
      ["jobs set created_at = 'soon'", "a job whose times and numbers aren't numbers"],
      ["jobs set exit_code = 'x'", "a job whose times and numbers aren't numbers"],
      ["jobs set why = x'00'", "a job which says what no job does"],
      ["jobs set replaced_by = 'j1' || char(27) || ']52;c;eA=='", "a job which says what no job does"],
      ["jobs set dirty = 1", "a job that ran changes of a working tree"],
      ["jobs set name = printf('%.*c', 5000, 'x')", "a job with a line too long"],
      [`jobs set command = json_array(printf('%.*c', iif(seq = 1, 300000, 9000), 'x'))`, "a job that says too much"],
      ["jobs set pr_url = 'javascript:alert(1)'", "a job which says what no job does"],
      ["jobs set pr_url = 'https://its.example/$(sh)/1'", "a job which says what no job does"],
      ["jobs set started_at = null", "a job that is running, and doesn't say since when"],
      ["jobs set state = 'passed'", "a job that is passed, and doesn't say since when"],
      [`jobs set steps = '{"runsOn":[],"spec":${deep}}'`, "a job whose words are nested too deep"],
      [`jobs set gave = '${deep}'`, "a job whose words are nested too deep"],
      [`runs set results = '{"x":${deep}}'`, "a run whose words are nested too deep"],
      [`jobs set remote = '{"id":"--all"}'`, "a job which runs nowhere"],
      [`jobs set remote = '{"id":"1/../2"}'`, "a job which runs nowhere"],
      [`jobs set remote = '{"url":"https://its.example"}'`, "a job which runs nowhere"],
      [`jobs set remote = '{"id":"b1","url":"javascript:alert(1)"}'`, "a job which runs nowhere"],
      [`jobs set ends = '{"state":"running","exitCode":null}'`, "a job whose end isn't one"],
      [`jobs set ends = '{"state":"passed","exitCode":"0"}'`, "a job whose end isn't one"],
      [`jobs set ends = '{"state":"passed","exitCode":0,"why":{}}'`, "a job whose end isn't one"],
      [`jobs set ends = '{"state":"canceled","exitCode":null,"replacedBy":"a b"}'`, "a job whose end isn't one"],
      ["jobs set gave = '{'", "JSON"],
      ["runs set commit_sha = 'main'", "a run whose commit isn't a full id"],
      ["runs set planned = '{}'", "a run which isn't one: `planned`"],
      ["runs set began_at = 'soon'", "a run whose times aren't numbers"],
      // One that is over already is asked for with its commit still.
      ["runs set ended_at = 5, results = '[]'", "a run which isn't one: `results`"],
    ] as const)
      expect(() => takeBack(to, here, { copy: changed(from, `update ${change}`), logs: {} }, options)).toThrow(why);
    expect([to.list(), to.runs()]).toEqual([[], []]);
    // One that a provider runs, or that ended there, is.
    const ends = `ends = '{"state":"passed","exitCode":0}'`;
    const page = "https://github.com/acme/web/actions/runs/1";
    const well = changed(from, `update jobs set ${ends}, remote = '{"id":"b_1.x:2","url":"${page}"}'`);
    expect(takeBack(to, here, { copy: well, logs: {} }, { ...options, follows: () => true }).jobs).toEqual([id]);
    expect(to.get(id)?.remote).toEqual({ id: "b_1.x:2", url: page });
    // Its status leads there: to nowhere but its provider's. Nor does one that is said twice, of which SQLite reads the first.
    for (const url of [
      `"https://github.com.its.example/1"`,
      `"https://its.example/github.com/1"`,
      `"http://github.com/a"`,
      `null,"url":"https://its.example/1"`,
      `"${page}","url":"https://its.example/2"`,
    ]) {
      const from = new Store(folder(url.replace(/\W/g, "")).state);
      const { id } = from.add({ ...request, targets: ["instabox"] });
      from.start(id, "instabox");
      // For SQLite a text ends at its first NUL, too.
      const whys = `{"state":"passed","exitCode":0,"why":"no","why":"\\u0000${"y".repeat(5000)}"}`;
      const copy = changed(
        from,
        `update jobs set remote = '{"id":"b1","waits":true,"url":${url}}', ends = '${whys}', why = char(0) || printf('%.*c', 5000, 'y')`,
      );
      takeBack(to, here, { copy, logs: {} }, { ...options, follows: () => true });
      expect(to.get(id)?.remote).toEqual({ id: "b1", waits: true });
      const cut = `\0${"y".repeat(4095)}`;
      expect([to.ends(id)?.why, to.get(id)?.why]).toEqual([cut, cut]);
      from.close();
    }
    from.close();
    to.close();
  });

  it("says of what can't be used that it never can be, and not when this machine lacks something", () => {
    const [there, here] = [folder("there"), folder("here")];
    const [from, to] = [new Store(there.state), new Store(here.state)];
    from.add({ ...request, commit: "main" });
    const whyOf = (copy: unknown) => {
      try {
        takeBack(to, here, { copy: copy as ReturnType<typeof changed>, logs: {} }, options);
      } catch (error) {
        return error instanceof Refused;
      }
      return "taken in";
    };
    const noRows = changed(from, "create view v as select 1");
    expect(
      [null, {}, { state: "?" }, { state: packed("no database") }, noRows, changed(from)].map((one) => whyOf(one)),
    ).toEqual(Array(6).fill(true));
    // An upgrade of this one makes it good, and so does a folder that it may write to.
    expect(whyOf(changed(from, "pragma user_version = 9999"))).toBe(false);
    chmodSync(here.runs, 0o500);
    if (process.getuid?.() !== 0) expect(whyOf(changed(from))).toBe(false);
    chmodSync(here.runs, 0o700);
    from.close();
    to.close();
  });

  it("takes what is of the repositories that the standby was told of, under their names here, and no one's secrets", () => {
    const [there, here] = [folder("there"), folder("here")];
    const [from, to] = [new Store(there.state), new Store(here.state)];
    const its = from.add({ ...request, project: "its", given: "mac", pushedBy: "m1" }, "a token");
    from.add({ ...request, repo: "git@github.com:acme/other.git" });
    const { repo: _, ...nowhere } = request;
    from.add(nowhere);
    from.runBegan({ ...watched, project: "its", pushedBy: "m1" });
    from.runBegan({ ...watched, id: "r2", repo: "git@github.com:acme/other.git" });
    expect(takeBack(to, here, { copy: changed(from), logs: {} }, options)).toEqual({
      jobs: [its.id],
      runs: [watched.id],
    });
    expect(said).toEqual(["left out 2 of the standby's jobs: they are of no repository that it was told of"]);
    const [job, run] = [to.get(its.id), to.runs()[0]];
    expect([job?.project, job?.given, job?.pushedBy, to.isToken(its.id, "a token")]).toEqual([
      ...["web", undefined, undefined, false],
    ]);
    expect([run?.project, run?.pushedBy]).toEqual(["web", undefined]);
    from.close();
    to.close();
  });

  it("has nothing of a time to come, and takes no more jobs and runs than it looks at in a moment", () => {
    const [there, here] = [folder("there"), folder("here")];
    const [from, to] = [new Store(there.state), new Store(here.state)];
    const { id } = from.add({ ...request, commit: "a".repeat(40) });
    from.start(id, "local");
    from.end(id, "passed", 0);
    from.runBegan(watched);
    const [now, later] = [Date.now(), 8e15];
    const ahead = changed(
      from,
      `update jobs set created_at = ${later}, started_at = ${later}, ended_at = ${later}`,
      (db) => db.run(`update runs set began_at = ${later}`),
    );
    takeBack(to, here, { copy: ahead, logs: {} }, { ...options, now });
    expect(to.get(id)).toMatchObject({ createdAt: now, startedAt: now, endedAt: now });
    expect(to.runs()[0]?.beganAt).toBe(now);
    // Nor of one before there were any.
    const other = new Store(":memory:");
    takeBack(other, here, { copy: changed(from, "update jobs set started_at = -9e15"), logs: {} }, options);
    expect(other.get(id)?.startedAt).toBe(0);
    const columns = (table: string, db: Database) =>
      (db.query(`pragma table_info(${table})`).all() as { name: string }[]).map(({ name }) => name);
    /** So many of them, each of so many commits. */
    const many = (table: string, count: number, of: string) =>
      changed(from, "select 1", (db) => {
        const rest = columns(table, db).filter((name) => !["seq", "id", "commit_sha"].includes(name));
        db.run(`with recursive n(i) as (select 1 union all select i + 1 from n where i < ${count})
                insert into ${table} (id, commit_sha, ${rest.join()}) select 'x' || i, ${of}, ${rest.join()}
                from n, (select * from ${table} limit 1)`);
      });
    const each = "substr('0000000000000000000000000000000000000000' || (i / 500), -40)";
    for (const [copy, why] of [
      [many("jobs", 20_000, each), "20001 jobs"],
      [many("jobs", 1_000, "commit_sha"), "1001 of one commit"],
      [many("runs", 5_000, each), "5001 runs"],
    ] as const)
      expect(() => takeBack(to, here, { copy, logs: {} }, options)).toThrow(why);
    expect(to.list()).toHaveLength(1);
    from.close();
    to.close();
  });

  it("takes in no more than there may be with what came before, however many copies there are", () => {
    const [there, here] = [folder("there"), folder("here")];
    const to = new Store(here.state);
    /** Another copy, of so many jobs that ended, all of one commit. */
    const another = (count: number, commit: string, logs: Record<string, string> = {}) => {
      const from = new Store(join(there.dir, `${crypto.randomUUID()}.db`));
      const ids = Array.from({ length: count }, () => {
        const { id } = from.add({ ...request, commit: commit.repeat(40) });
        from.start(id, "local");
        from.end(id, "failed", 1);
        return id;
      });
      const copy = changed(from, "update jobs set why = printf('%.*c', iif(seq = 1, 300000, 9000), 'x')");
      from.close();
      return { copy, logs: Object.fromEntries(ids.map((id) => [id, logs.each ?? ""])) };
    };
    const first = another(600, "a");
    const takes = (given: ReturnType<typeof another>, most = {}) =>
      takeBack(to, here, given, { ...options, most }).jobs.length;
    // The same once more is no more than it was.
    expect([takes(first), takes(first)]).toEqual([600, 0]);
    expect(to.list()[0]?.why).toHaveLength(4096);
    expect(() => takes(another(500, "a"))).toThrow("with what is here, it is more than standbys do: 1100 jobs");
    expect(() => takes(another(500, "b"), { jobs: 1_000 })).toThrow(Refused);
    expect(() => takes(another(1, "b"), { bytes: 1024 ** 2 })).toThrow(/ of one commit, \d+ MB$/);
    expect(to.list()).toHaveLength(600);
    expect(takes(another(500, "b"))).toBe(500);
    // Its logs and the computers it asked for have their own.
    said.splice(0);
    const kept = readdirSync(here.logs).length;
    expect(takes(another(5, "c", { each: packed("x".repeat(1_000)) }), { logs: 3_500 })).toBe(5);
    expect([readdirSync(here.logs).length - kept, said]).toEqual([
      3,
      [expect.stringMatching(/couldn't keep all .*: together they are too long$/)],
    ]);
    for (const left of [1, 3]) {
      const { copy, logs } = another(1, "d");
      const [job = ""] = Object.keys(logs);
      const asked = () => ({ key: `towerline-${crypto.randomUUID()}`, job, request: COMPUTER, by: "k" });
      const all = { copy: { ...copy, asked: [asked(), asked(), asked()] }, logs: {} };
      takeBack(to, here, all, { ...options, celesto: ["k"], most: { asked: 2 } });
      expect(said.at(-1)).toStartWith(`left out ${left} of the computers that the standby says`);
    }
    expect(readdirSync(here.celesto)).toHaveLength(2);
    // Those that run on a cloud still are asked after again and again: they are fewer.
    const running = (count: number) => {
      const from = new Store(join(there.dir, `${crypto.randomUUID()}.db`));
      for (let i = 0; i < count; i++) {
        const { id } = from.add({ ...request, commit: "e".repeat(40), targets: ["instabox"] });
        from.start(id, "instabox");
        from.setRemote(id, { id: "b1" });
      }
      const copy = changed(from);
      from.close();
      return () => takeBack(to, here, { copy, logs: {} }, { ...options, follows: () => true, most: { running: 5 } });
    };
    const [three, others] = [running(3), running(3)];
    three();
    expect(three().jobs).toEqual([]);
    expect(others).toThrow("jobs, 6 of them running, ");
    running(2)();
    to.close();
  });

  it("unpacks no more of a text than it may have", () => {
    expect(() => unpacked(packed("x".repeat(101)), 100)).toThrow();
    expect(new TextDecoder().decode(unpacked(packed("x".repeat(100)), 100))).toHaveLength(100);
    const [there, here] = [folder("there"), folder("here")];
    const [from, to] = [new Store(there.state), new Store(here.state)];
    const { id } = from.add(request);
    const [broken, last] = [from.add(request), from.add(request)];
    const logs = { [id]: packed("x".repeat(LOG_MOST + 1)), "../x": "", [broken.id]: "?", [last.id]: packed("its log") };
    takeBack(to, here, { copy: changed(from), logs }, options);
    // The others are kept.
    expect(readdirSync(here.logs)).toEqual([`${last.id}.log`]);
    expect(said).toEqual([expect.stringContaining("couldn't keep all logs of what the standby did")]);
    from.close();
    to.close();
  });

  it("knows the repositories that a standby was told of for as long as it has one", () => {
    const file = join(root, "told.json");
    expect(readTold(file)).toEqual(new Map());
    keepTold(file, [{ project: "web", repo: REPO }]);
    keepTold(file, [{ project: "api", repo: "https://its.example/api" }]);
    keepTold(file, [{ project: "site", repo: REPO }]);
    expect([...readTold(file)]).toEqual([
      [REPO, "site"],
      ["https://its.example/api", "api"],
    ]);
    // Said again and again: written when it is news alone.
    const { mtimeMs } = statSync(file);
    keepTold(file, [{ project: "site", repo: REPO }]);
    expect(statSync(file).mtimeMs).toBe(mtimeMs);
    writeFileSync(file, `{"x": 1, "${REPO}": "web"}`);
    expect([...readTold(file)]).toEqual([[REPO, "web"]]);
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
      expect.stringContaining("couldn't keep all logs"),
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
