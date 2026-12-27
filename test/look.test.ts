import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, startAgent } from "../src/agent.ts";
import { withoutGitEnv } from "../src/checkout.ts";
import { AgentClient } from "../src/client.ts";
import type { CodeHost, CommitStatus } from "../src/codehost.ts";
import { load } from "../src/load.ts";
import { type Looked, parseLook } from "../src/look.ts";
import { type Ended, type Job, systemsOf } from "../src/model.ts";
import { paths } from "../src/paths.ts";
import { cloneOf } from "../src/pushes.ts";
import type { StandsFor } from "../src/standby.ts";
import { type Ran, startCommand } from "../src/watch.ts";
import { Keeper } from "./fixtures/keeper.ts";
import { LastingTarget } from "./fixtures/target.ts";
import { until } from "./until.ts";

const main = join(import.meta.dir, "..", "src", "main.ts");
/** As a project on a laptop has it: the standby has no key for ssh. */
const REPO = "git@github.com:acme/web.git";

const CI = {
  ".towerline/workflows/ci.yml": `
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    outputs: { word: "\${{ steps.x.outputs.word }}" }
    steps: [{ id: x, run: "true" }]
  test:
    needs: build
    if: needs.build.outputs.word == 'yes'
    runs-on: ubuntu-latest
    steps: [{ run: "true" }]
  mine:
    needs: build
    runs-on: ubuntu-latest
    steps: [{ run: "true" }]
`,
  ".towerline/towerline.yml": `
defaults: { targets: [instabox] }
jobs:
  ci/mine: { targets: [local] }
sets:
  all: [ci/build, ci/test, ci/mine]
watch: { main: all }
`,
};

const passed = (outputs: Record<string, string> = {}): Ended => ({
  state: "passed",
  exitCode: 0,
  result: { result: "success", outputs },
});

/** Everything a standby has around it: the project's remote, a cloud, a code host, and whoever keeps its copies. */
describe("a standby", () => {
  let root: string;
  let agent: Agent | undefined;
  let home: string | undefined;
  let keeper: Keeper;
  let cloud: LastingTarget;
  let statuses: Map<string, Map<string, CommitStatus>>;
  let mayPush: boolean | undefined;
  let said: string[];
  const error = console.error;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "tl-standby-")));
    keeper = new Keeper(look);
    home = undefined;
    cloud = new LastingTarget("instabox", 5);
    statuses = new Map();
    mayPush = true;
    said = [];
    console.error = (...args: unknown[]) => void said.push(args.join(" "));
    git("init", "-q", "--bare", "-b", "main", join(root, "remote.git"));
    git("init", "-q", "-b", "main", join(root, "work"));
    work("remote", "add", "origin", join(root, "remote.git"));
  });
  afterEach(async () => {
    await crash();
    console.error = error;
    rmSync(root, { recursive: true, force: true });
  });

  const git = (...args: string[]) => {
    const done = Bun.spawnSync(["git", ...args], { env: withoutGitEnv(process.env) });
    if (done.exitCode !== 0) throw new Error(done.stderr.toString());
    return done.stdout.toString().trim();
  };
  const work = (...args: string[]) => git("-C", join(root, "work"), ...args);

  /** A push from another computer: a new commit on the branch. */
  function push(files: Record<string, string> = CI, branch = "main"): string {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(root, "work", name, ".."), { recursive: true });
      writeFileSync(join(root, "work", name), text);
    }
    work("add", "-A");
    work("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "one");
    work("push", "-q", "origin", `HEAD:refs/heads/${branch}`);
    return work("rev-parse", "HEAD");
  }

  const standsFor = (heads: Record<string, string>, more: Partial<StandsFor> = {}): StandsFor => ({
    router: {
      ...{ name: "mac", system: systemsOf(process.platform)[0] as string, arch: process.arch },
      ...{ slots: 2, containers: false, labels: [] },
    },
    machines: [],
    targets: ["instabox"],
    repositories: [{ project: "web", repo: REPO, watch: { main: "all" }, heads }],
    ...more,
  });

  /** A new container: an empty folder, filled with what the router said and what was kept, and its agent. */
  async function boot(its: StandsFor): Promise<Agent> {
    const dir = mkdtempSync(join(root, "home-"));
    home = dir;
    const { copy, logs } = keeper;
    load(paths(dir), { standsFor: its, ...(copy === undefined ? {} : { copy }) });
    // The project's address, over whichever way, is the folder that stands for its remote here.
    const remote = `[url "${join(root, "remote.git")}"]\n\tinsteadOf = ${REPO}\n`;
    writeFileSync(paths(dir).gitconfig, remote);
    const env = {
      ...process.env,
      ...{ TOWERLINE_NOTIFY: "0", TOWERLINE_HOME: dir, TOWERLINE_JOB: "", GIT_CONFIG_GLOBAL: paths(dir).gitconfig },
    };
    const self = [process.execPath, main];
    agent = startAgent({
      ...{ dir, targets: [cloud], followMs: 5, runsMs: 60, lookMs: 100, self, env },
      branches: { self, env, everyMs: 40, start: (command, cwd) => started(startCommand(command, cwd, env)) },
      hostOf: () =>
        ({
          pullRequest: async () => undefined,
          pullUrl: () => "",
          mayPush: async () => mayPush,
          hasStatus: async (commit: string) => statuses.has(commit),
          postStatus: async (commit: string, status: CommitStatus) => {
            const its = statuses.get(commit) ?? new Map<string, CommitStatus>();
            statuses.set(commit, its.set(status.context.replace("towerline/ci/", ""), status));
            return "posted";
          },
        }) as unknown as CodeHost,
    });
    keeper = Object.assign(new Keeper(look), { copy, logs });
    return agent;
  }

  async function look(ask: unknown): Promise<Looked> {
    const res = await new AgentClient(at().socket).request("POST", "/v1/standby/look", ask);
    if (!res.ok) throw new Error(await res.text());
    return (await res.json()) as Looked;
  }

  const starting = new Set<Promise<Ran>>();
  /** What the watcher is starting: its process isn't in the log yet, and would outlive a test. */
  function started(ran: Promise<Ran>): Promise<Ran> {
    starting.add(ran);
    return ran.finally(() => starting.delete(ran));
  }

  /** Ends the processes of the runs there, as their log has them. */
  function kill(): void {
    if (home === undefined || !existsSync(at().detachedLog)) return;
    for (const [, pid] of readFileSync(at().detachedLog, "utf8").matchAll(/^\S+ \[(\d+)\]/gm)) {
      try {
        process.kill(Number(pid), "SIGKILL");
      } catch {
        // Over already.
      }
    }
  }

  /** The container is gone, its processes with it: nothing of it is heard any more, and its folder is lost. */
  async function crash(): Promise<void> {
    await keeper.stop();
    await look({ hand: false }).catch(() => {});
    await Promise.all(starting);
    kill();
    await agent?.stop();
    agent = undefined;
    // One that began meanwhile would start another agent.
    kill();
    if (home !== undefined) rmSync(home, { recursive: true, force: true });
  }

  const at = () => paths(home as string);
  const jobs = () => (agent as Agent).queue.list();
  const states = () => Object.fromEntries(jobs().map((job) => [job.name, job.state]));
  const last = (commit: string) =>
    Object.fromEntries([...(statuses.get(commit) ?? [])].map(([name, { state }]) => [name, state]));
  const startedThere = (name: string) => cloud.started.filter((job) => job.name === name);
  const start = async (name: string) => {
    await until(`${name} on the cloud`, () => startedThere(name).length === 1);
    return startedThere(name)[0] as Job;
  };

  it("runs what is pushed while its router is away, and has what only that one may run wait", async () => {
    const before = push();
    await boot(standsFor({ main: before }));
    keeper.start();
    const commit = push();
    const build = await start("ci/build");
    expect(build).toMatchObject({ project: "web", repo: REPO, commit, branch: "main", report: true });
    cloud.end(build.id, passed({ word: "yes" }), "built\n");
    const test = await start("ci/test");
    await until("the other to wait", () => states()["ci/mine"] === "queued");
    expect(keeper.last?.quiet).toBe(false);
    cloud.end(test.id, passed(), "tested\n");
    await until("its statuses", () => last(commit).test === "success" && last(commit).mine === "pending");
    expect(statuses.get(commit)?.get("mine")?.description).toBe("waiting for mac, which is away");
    expect(last(before)).toEqual({});
    await until("all to be kept", () => Object.keys(keeper.logs).length === 2 && keeper.last?.quiet);
    expect(keeper.copy?.heads).toEqual({ [REPO]: { main: commit } });
    expect(new TextDecoder().decode(Bun.gunzipSync(Buffer.from(keeper.logs[build.id] as string, "base64")))).toEndWith(
      "built\n",
    );
  });

  it("does nothing outside before the copy that says so is kept", async () => {
    await boot(standsFor({ main: push() }));
    await keeper.once();
    const commit = push();
    await until("its job", () => jobs().some((job) => job.state === "running"));
    // What is given and never said to be kept lets nothing go.
    const { has } = keeper;
    for (let i = 0; i < 3; i++) await look({ has, take: 1, hand: false });
    expect([cloud.started, last(commit)]).toEqual([[], {}]);
    keeper.start();
    await start("ci/build");
    await until("its status", () => last(commit).build === "pending");
  });

  it("does nothing outside as its agent stops, and the next one does it, unless it may be done already", async () => {
    for (const isKept of [false, true]) {
      keeper = new Keeper(look);
      cloud.started.length = 0;
      await boot(standsFor({ main: push() }));
      await keeper.once();
      const commit = push();
      await until("its job", () => jobs().some((job) => job.state === "running"));
      // A copy that says it starts: lost on its way, or kept, and the answer lost.
      await (isKept ? keeper.once() : look({ has: keeper.has, take: 1, hand: false }));
      await crash();
      expect([cloud.started, last(commit)]).toEqual([[], {}]);
      await boot(standsFor({ main: work("rev-parse", "HEAD~1") }));
      keeper.start();
      const how = isKept ? "error" : "pending";
      await until("its status", () => last(commit).build === how);
      expect(cloud.started).toHaveLength(isKept ? 0 : 1);
      await crash();
    }
  });

  it("goes on in another folder from what was kept, wherever it stopped", async () => {
    await boot(standsFor({ main: push() }));
    keeper.start();
    const commit = push();
    const build = await start("ci/build");
    await until("where it runs to be kept", () => agent?.queue.get(build.id)?.remote !== undefined);
    await Bun.sleep(300);
    await crash();
    // It ends while nothing is there, and another push comes.
    cloud.end(build.id, passed({ word: "yes" }), "built\n");
    await boot(standsFor({ main: "0".repeat(40) }));
    keeper.start();
    const test = await start("ci/test");
    expect(agent?.queue.get(build.id)?.log).toBe(join(at().logs, `${build.id}.log`));
    await crash();
    cloud.end(test.id, passed(), "tested\n");
    await boot(standsFor({ main: "0".repeat(40) }));
    keeper.start();
    await until("its statuses", () => last(commit).test === "success" && last(commit).mine === "pending");
    expect(last(commit).build).toBe("success");
    // Each once, and the push once.
    expect(cloud.started.map((job) => job.name).sort()).toEqual(["ci/build", "ci/test"]);
    expect(new TextDecoder().decode(Bun.gunzipSync(Buffer.from(keeper.logs[build.id] as string, "base64")))).toEndWith(
      "built\n",
    );
    expect(readFileSync(at().watched, "utf8")).toContain(cloneOf(at().pushed, REPO));
  });

  it("gives its work back once nothing of it runs, and does nothing more", async () => {
    await boot(standsFor({ main: push() }));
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
    cloud.end(build.id, { state: "failed", exitCode: 1, result: { result: "failure", outputs: {} } }, "no\n");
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
    expect([last(commit), last(later), cloud.started.length]).toEqual([before, {}, 1]);
  });

  it("has a job's log kept before what the job has on a cloud goes", async () => {
    const cleared: [string, boolean][] = [];
    const clear = async (job: Pick<Job, "id" | "name">) =>
      void cleared.push([job.name, keeper.logs[job.id] !== undefined]);
    Object.assign(cloud, { clear });
    await boot(standsFor({ main: push() }));
    keeper.start();
    push();
    const build = await start("ci/build");
    cloud.end(build.id, passed({ word: "yes" }), "built\n");
    await until("its end", () => states()["ci/build"] === "passed");
    expect(cleared).toEqual([["ci/build", true]]);
    // Not given once more with its end.
    await keeper.stop();
    const { logs } = await look({ hand: false });
    expect(logs).toEqual({});
  });

  it("starts no job while it is to give its work back, and goes on when its router leaves again", async () => {
    await boot(standsFor({ main: push() }));
    keeper.start();
    push();
    const build = await start("ci/build");
    // What runs beside it, so that nothing is given back yet.
    const { queue } = agent as Agent;
    const other = { project: "web", name: "x", command: ["x"], weight: 1, targets: ["instabox"] };
    queue.submit({ ...other, steps: { spec: {}, runsOn: [] } }, () => {});
    await start("x");
    await keeper.stop();
    keeper.start({ take: false, hand: true });
    cloud.end(build.id, passed({ word: "yes" }), "built\n");
    await until("the next to wait", () => queue.list("queued").some((job) => job.name === "ci/test"));
    await Bun.sleep(100);
    expect(cloud.started.map((job) => job.name)).toEqual(["ci/build", "x"]);
    await keeper.stop();
    keeper.start();
    await start("ci/test");
  });

  it("starts nothing that it queued once it gave its work back", async () => {
    await boot(standsFor({ main: push() }));
    await keeper.once();
    // Not while it looks at the branches, as it does at first: asked again.
    await until("it to be given", async () => (await keeper.once({ take: false, hand: true })).handed === true);
    const { id } = (agent as Agent).queue.submit(
      { project: "web", name: "x", command: ["x"], weight: 1, targets: ["instabox"], steps: { spec: {}, runsOn: [] } },
      () => {},
    );
    await Bun.sleep(20);
    expect((agent as Agent).queue.get(id)?.state).toBe("queued");
  });

  it("runs no push that another Towerline has already", async () => {
    await boot(standsFor({ main: push() }));
    keeper.start({ take: false });
    const commit = push();
    statuses.set(commit, new Map([["checks", { state: "pending", context: "towerline/checks", description: "" }]]));
    await keeper.stop();
    keeper.start();
    await until("it to be left", () => keeper.copy?.heads[REPO]?.main === commit);
    expect([jobs(), said.some((line) => line.includes("another Towerline has its jobs already"))]).toEqual([[], true]);
  });

  it("watches no repository that its login may not push to, or that no code host it knows has", async () => {
    mayPush = false;
    const before = push();
    const elsewhere = { project: "other", repo: "https://example.com/other.git", watch: { main: "all" }, heads: {} };
    const its = standsFor({ main: before });
    await boot({ ...its, repositories: [...its.repositories, elsewhere] });
    keeper.start();
    push();
    await until("it to be said", () => said.some((line) => line.includes("may not push to it")));
    await Bun.sleep(100);
    expect(jobs()).toEqual([]);
  });

  it("answers no look when it is no standby, nor one that says nothing", async () => {
    await boot(standsFor({}));
    await expect(look([])).rejects.toThrow("a look is a JSON object");
    await agent?.stop();
    rmSync(at().standby);
    agent = startAgent({ dir: home as string });
    await expect(look({ hand: false })).rejects.toThrow();
  });
});

describe("what a look asks", () => {
  it("is read whole, or refused", () => {
    expect(parseLook({ hand: false })).toEqual({ hand: false });
    expect(parseLook({ take: 2, hand: true, has: { boot: "a", at: 3, more: 1 } })).toEqual({
      ...{ take: 2, hand: true },
      has: { boot: "a", at: 3 },
    });
    for (const wrong of [null, [], {}, { take: true, hand: false }, { hand: 1 }, { hand: true, has: {} }]) {
      expect(parseLook(wrong)).toBeString();
    }
  });
});
