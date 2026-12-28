import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, startAgent } from "../src/agent.ts";
import type { CommitHere, RunBefore } from "../src/api.ts";
import { lock, withoutGitEnv } from "../src/checkout.ts";
import { cli } from "../src/cli.ts";
import { AgentClient } from "../src/client.ts";
import type { CodeHost, CommitStatus } from "../src/codehost.ts";
import type { RunToCome } from "../src/coming.ts";
import type { Ended, Job, JobRequest } from "../src/model.ts";
import { paths } from "../src/paths.ts";
import { againArgs, MIN_FREE_BYTES } from "../src/run.ts";
import { Store } from "../src/store.ts";
import { realSystem, type System } from "../src/system.ts";
import { Before, holdOf, MOST_MS, runBefore, Unfinished, type UnfinishedOptions } from "../src/unfinished.ts";
import type { Ran } from "../src/watch.ts";
import { LastingTarget } from "./fixtures/target.ts";
import { until } from "./until.ts";

const main = join(import.meta.dir, "..", "src", "main.ts");
const REMOTE = "https://github.com/acme/web.git";
const passed = (outputs: Record<string, string> = {}): Ended => ({
  state: "passed",
  exitCode: 0,
  result: { result: "success", outputs },
});
const failed: Ended = { state: "failed", exitCode: 4, result: { result: "failure", outputs: {} } };

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "tl-home-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("a run whose process is gone", () => {
  let repo: string;
  let agent: Agent | undefined;
  let cloud: LastingTarget;
  let posted: string[];
  let said: string[];
  const error = console.error;

  beforeEach(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), "tl-repo-")));
    // One at a time: the others wait.
    cloud = new LastingTarget("cloud", 1);
    posted = [];
    said = [];
    console.error = (...args: unknown[]) => void said.push(args.join(" "));
  });
  afterEach(async () => {
    console.error = error;
    await agent?.stop();
    agent = undefined;
    for (const pid of runs()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Over already.
      }
    }
    rmSync(repo, { recursive: true, force: true });
  });

  const start = (options: Partial<Parameters<typeof startAgent>[0]> = {}) => {
    agent = startAgent({
      dir: home,
      targets: [cloud],
      followMs: 5,
      runsMs: 60,
      slots: 1,
      self: [process.execPath, main],
      env: { ...process.env, TOWERLINE_NOTIFY: "0" },
      hostOf: () =>
        ({
          pullRequest: async () => undefined,
          pullUrl: () => "",
          postStatus: async (_: string, { context, state }: CommitStatus) => {
            posted.push(`${context.replace("towerline/ci/", "")} ${state}`);
            return "posted";
          },
        }) as unknown as CodeHost,
      ...options,
    });
    return agent;
  };

  const system = (): System => ({
    ...realSystem(),
    env: { ...process.env, TOWERLINE_HOME: home, TOWERLINE_JOB: "", TOWERLINE_NOTIFY: "0" },
    cwd: repo,
    self: [process.execPath, main],
    freeBytes: () => MIN_FREE_BYTES * 10,
    onSignal: () => () => {},
  });
  async function towerline(...args: string[]) {
    const out = { out: "", err: "" };
    const code = await cli(args, { out: (t) => (out.out += t), err: (t) => (out.err += t) }, system());
    return { code, ...out };
  }

  const git = (...args: string[]) => {
    const done = Bun.spawnSync(["git", "-C", repo, ...args], { env: withoutGitEnv(process.env) });
    if (done.exitCode !== 0) throw new Error(done.stderr.toString());
    return done.stdout.toString().trim();
  };
  function committed(files: Record<string, string>): string {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(repo, name, ".."), { recursive: true });
      writeFileSync(join(repo, name), text);
    }
    if (!existsSync(join(repo, ".git"))) {
      git("init", "-q", "-b", "main");
      git("remote", "add", "origin", REMOTE);
    }
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "one");
    return git("rev-parse", "HEAD");
  }

  /** `a` gives `b` a word; `c` needs nobody. */
  const CI = {
    ".towerline/workflows/ci.yml": `
on: push
jobs:
  a:
    runs-on: ubuntu-latest
    outputs: { word: "\${{ steps.x.outputs.word }}" }
    steps: [{ id: x, run: "true" }]
  b:
    needs: a
    if: needs.a.outputs.word == 'yes'
    runs-on: ubuntu-latest
    steps: [{ run: "true" }]
  c:
    runs-on: ubuntu-latest
    steps: [{ run: "true" }]
`,
    ".towerline/towerline.yml":
      "defaults: { targets: [cloud] }\nsets:\n  all: [ci/a, ci/b, ci/c]\n  some: [ci/b, ci/c]\n",
  };

  /** The processes of the background runs, as their log has them. */
  const runs = (): number[] => {
    const log = paths(home).detachedLog;
    if (!existsSync(log)) return [];
    return [...new Set([...readFileSync(log, "utf8").matchAll(/^\S+ \[(\d+)\]/gm)].map((m) => Number(m[1])))];
  };
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  /** Ends a background run's process, and waits until it is gone. */
  const kill = async (pid: number, signal: NodeJS.Signals) => {
    process.kill(pid, signal);
    await until("the run's process to end", () => !alive(pid));
  };
  const jobs = () => (agent as Agent).queue.list().map((job) => `${job.name} ${job.state}`);
  const started = () => cloud.started.map((job) => job.name);
  /** The set in the background, its first job on the cloud and another waiting for room there. */
  async function begun(...flags: string[]) {
    const set = flags.includes("--set") ? [] : ["--set", "all"];
    const { code, err } = await towerline("run", "--detach", "--report", ...set, ...flags);
    expect([code, err]).toEqual([0, expect.stringContaining("queued ")]);
    const [first] = await until("a job there, and one that waits", () => {
      const all = (agent as Agent).queue.list();
      return all.length === 2 && all[0]?.remote !== undefined && all;
    });
    await until("both to be said", () => posted.length >= 3);
    return { first: first as Job, pid: runs().at(-1) as number };
  }
  /** Waits until the target has started `n` jobs, and gives the last. */
  const nth = async (n: number) => {
    await until(`job ${n} on the cloud`, () => cloud.started.length >= n);
    const job = cloud.started[n - 1] as Job;
    await until(() => agent?.queue.get(job.id)?.remote);
    return job;
  };
  const goes = async (commit: string) => {
    const res = await new AgentClient(paths(home).socket).request("GET", `/v1/commits/${commit}`);
    return ((await res.json()) as CommitHere).runs.map((run) => run.going);
  };

  // A computer that shuts down stops both, in whichever order; one that crashed stopped them at once.
  for (const [order, end] of [
    [
      "its agent first",
      async (pid: number) => {
        // Its run would start another agent meanwhile.
        process.kill(pid, "SIGSTOP");
        await agent?.stop();
        await kill(pid, "SIGKILL");
      },
    ],
    [
      "its run first, by SIGTERM",
      async (pid: number) => {
        await kill(pid, "SIGTERM");
        await until(() => jobs().includes("ci/c canceled"));
        await agent?.stop();
      },
    ],
    [
      "its run first, by SIGKILL",
      async (pid: number) => {
        await kill(pid, "SIGKILL");
        await until(() => jobs().includes("ci/c canceled"));
        await agent?.stop();
      },
    ],
  ] as const) {
    it(`is finished by the next agent once what goes on has ended: ${order}`, async () => {
      const commit = committed(CI);
      start();
      const { first, pid } = await begun("--replace");
      await end(pid);
      agent = undefined;
      expect(cloud.canceled).toEqual([]);

      start();
      // The job on the cloud goes on, and what is left is said to come.
      const ls = await towerline("ls");
      expect(ls.out).toMatch(/running {2}\S+ › ci\/a /);
      expect(ls.out).toMatch(/to come {2}\S+ › ci\/c {2}as its run was cut short: it goes on in a moment/);
      expect(ls.out).toMatch(/to come {2}\S+ › ci\/b {2}after ci\/a \(running\)/);
      await Bun.sleep(150);
      expect(started()).toEqual(["ci/a"]);
      expect(await goes(commit)).toEqual([true]);
      // The one that only waited isn't one that ended: neither for who waits for the commit, nor to be run again.
      const waited = towerline("wait", "--commit", commit);
      const cut = (agent as Agent | undefined)?.queue.list("canceled")[0] as Job;
      expect((await towerline("rerun", cut.id)).err).toContain(
        "is there again already: a run that goes on is to queue it",
      );

      cloud.end(first.id, passed({ word: "yes" }));
      for (const n of [2, 3]) {
        const job = await nth(n);
        // What it needs gave it what it gave the run before.
        if (job.name === "ci/b") {
          expect((job.steps?.spec as { needs: object }).needs).toEqual({
            a: { result: "success", outputs: { word: "yes" } },
          });
        }
        cloud.end(job.id, passed());
      }
      await until("its run to end", async () => (await goes(commit)).every((going) => !going));
      expect(started().toSorted()).toEqual(["ci/a", "ci/b", "ci/c"]);
      expect(said.filter((line) => line.includes("cut short"))).toEqual([
        expect.stringMatching(
          /^towerline agent: \S+ at [0-9a-f]{12}: its run was cut short: goes on with what is left of it \(ci\/c, ci\/b\)$/,
        ),
      ]);
      // Never an error meanwhile: its commit's page said that it was to come.
      await until(() => ["a", "b", "c"].every((name) => posted.includes(`${name} success`)));
      expect(posted.filter((status) => !/ (pending|success)$/.test(status))).toEqual([]);
      const { code, out } = await waited;
      expect([code, out.match(/^\w+(?= )/gm)]).toEqual([0, ["passed", "passed", "passed", commit.slice(0, 12)]]);
      expect(readdirSync(paths(home).going)).toEqual([]);
    });
  }

  // Its main working tree may be on another branch, and has another name; a bare repository has none.
  for (const kind of ["a worktree on no branch", "a worktree of a bare repository"]) {
    it(`is finished as it was begun: from ${kind}`, async () => {
      const commit = committed(CI);
      const made = realpathSync(mkdtempSync(join(tmpdir(), "tl-trees-")));
      const main = repo;
      try {
        const of = kind.includes("bare") ? join(made, "web.git") : main;
        if (of !== main) {
          git("clone", "-q", "--bare", main, of);
          repo = of;
          git("remote", "set-url", "origin", REMOTE);
        }
        git("worktree", "add", "-q", "--detach", join(made, "fix"), commit);
        repo = join(made, "fix");
        start();
        const { first, pid } = await begun();
        process.kill(pid, "SIGSTOP");
        await agent?.stop();
        await kill(pid, "SIGKILL");
        start();
        cloud.end(first.id, passed({ word: "yes" }));
        for (const n of [2, 3]) cloud.end((await nth(n)).id, passed());
        await until("its run to end", async () => (await goes(commit)).every((going) => !going));
        const its = (agent as Agent).queue.list().map((job) => [job.project, job.branch ?? null, job.state]);
        const cut = its.filter(([, , state]) => state === "canceled");
        expect([cut.length, its.length]).toEqual([1, 4]);
        expect(new Set(its.map(([project, branch]) => `${project} ${branch}`))).toEqual(
          new Set([`${first.project} null`]),
        );
        expect((await towerline("wait", "--commit", commit)).code).toBe(0);
      } finally {
        repo = main;
        rmSync(made, { recursive: true, force: true });
      }
    });
  }

  it("runs no job again that failed, was canceled or is lost, nor what needs it", async () => {
    const commit = committed(CI);
    start();
    for (const how of ["failed", "canceled", "lost"] as const) {
      const before = cloud.started.length;
      const { first, pid } = await begun();
      process.kill(pid, "SIGSTOP");
      if (how === "canceled") {
        cloud.cancelError = undefined;
        await agent?.queue.cancel(first.id);
        await until(() => agent?.queue.get(first.id)?.state === "canceled");
      }
      await agent?.stop();
      await kill(pid, "SIGKILL");
      start();
      if (how === "failed") cloud.end(first.id, failed);
      if (how === "lost") cloud.forget(first.id);
      const other = await nth(before + 2);
      expect(other.name).toBe("ci/c");
      cloud.end(other.id, passed());
      await until("its run to end", async () => (await goes(commit)).every((going) => !going));
      expect(agent?.queue.get(first.id)?.state).toBe(how);
      expect(started().slice(before)).toEqual(["ci/a", "ci/c"]);
      expect(readFileSync(paths(home).detachedLog, "utf8")).toContain("ci/b: skipped (");
      // Its own jobs only, for the next.
      const { code, err } = await towerline("wait", "--commit", commit);
      expect([code, err]).toEqual([1, expect.stringContaining("didn't pass")]);
      await agent?.stop();
      rmSync(home, { recursive: true, force: true });
      mkdirSync(home, { mode: 0o700 });
      posted = [];
      start();
    }
  });

  it("goes by how its own jobs ended, though a newer run made one of them pass and it reuses what passed", async () => {
    const commit = committed(CI);
    start();
    const { first, pid } = await begun("--reuse", "--set", "some");
    process.kill(pid, "SIGSTOP");
    await agent?.stop();
    await kill(pid, "SIGKILL");
    const store = new Store(paths(home).state);
    const { id: _, ...its } = first;
    const again = store.add({ ...(its as JobRequest), run: "newer" });
    store.start(again.id, "cloud");
    store.end(again.id, "passed", 0);
    store.runBegan({
      ...{ id: "newer", project: first.project, commit, planned: ["ci/a"], left: [], allowed: [] },
      ...(first.repo === undefined ? {} : { repo: first.repo }),
      results: { "ci/a": { result: "success", outputs: { word: "yes" } } },
    });
    store.runEnded("newer");
    store.close();
    start();
    cloud.end(first.id, failed);
    const other = await nth(2);
    expect(other.name).toBe("ci/c");
    cloud.end(other.id, passed());
    await until("its run to end", async () => (await goes(commit)).every((going) => !going));
    expect(started()).toEqual(["ci/a", "ci/c"]);
  });

  it("isn't finished once a newer push of its branch has its jobs: those that waited are canceled then", async () => {
    committed(CI);
    start();
    const { first, pid } = await begun("--replace");
    process.kill(pid, "SIGSTOP");
    await agent?.stop();
    await kill(pid, "SIGKILL");
    // The next agent looks at it only once the newer push is there.
    start({ runsMs: 60_000 });
    const newer = committed({ "x.txt": "2" });
    expect((await towerline("run", "--detach", "--set", "all", "--replace", "--commit", newer)).code).toBe(0);
    const pid2 = runs().at(-1) as number;
    expect(pid2).not.toBe(pid);
    // Looked at sooner, as another agent: the newer run is that one's to hear of again.
    process.kill(pid2, "SIGSTOP");
    await agent?.stop();
    start();
    process.kill(pid2, "SIGCONT");
    cloud.end(first.id, passed({ word: "yes" }));
    await until(() => said.some((line) => line.endsWith("isn't finished: a newer run has its jobs")));
    await until(() => posted.includes("c error"));
    const mine = (agent as Agent).queue.list().filter((job) => job.commit !== newer);
    expect(mine.map((job) => job.name)).toEqual(["ci/a", "ci/c"]);
    await kill(pid2, "SIGKILL");
  });

  it("goes on by itself while its process is there, however long that takes to say so", async () => {
    const commit = committed(CI);
    start();
    const { first, pid } = await begun();
    process.kill(pid, "SIGSTOP");
    await agent?.stop();
    start();
    cloud.end(first.id, passed({ word: "no" }));
    await until(() => agent?.queue.get(first.id)?.state === "passed");
    await Bun.sleep(300);
    expect(cloud.started).toHaveLength(1);
    expect(await goes(commit)).toEqual([true]);
    process.kill(pid, "SIGCONT");
    cloud.end((await nth(2)).id, passed());
    await until("its run to end", async () => (await goes(commit)).every((going) => !going));
    expect(started()).toEqual(["ci/a", "ci/c"]);
    expect(said.join("\n")).not.toContain("cut short");
    expect(runs()).toEqual([pid]);
  });

  it("is over a moment after it was cut short while its agent goes on: its job there is stopped then", async () => {
    const commit = committed(CI);
    start({ leaveMs: 100 });
    const { first, pid } = await begun();
    await kill(pid, "SIGKILL");
    await until(() => jobs().includes("ci/c canceled"));
    await until(() => cloud.canceled.includes(first.id));
    await until(() => posted.includes("c error"));
    expect(await goes(commit)).toEqual([false]);
    await agent?.stop();
    start();
    await Bun.sleep(200);
    expect(started()).toEqual(["ci/a"]);
  });

  it("isn't finished from a copy of the queue, nor when it was a terminal's, or an older Towerline's", async () => {
    committed(CI);
    start();
    const { pid } = await begun();
    process.kill(pid, "SIGSTOP");
    await agent?.stop();
    await kill(pid, "SIGKILL");
    const there = mkdtempSync(join(tmpdir(), "tl-copy-"));
    try {
      const store = new Store(paths(home).state);
      const old = {
        project: "web",
        commit: "c".repeat(40),
        planned: ["ci/a"],
        left: ["ci/a"],
        allowed: [],
        results: {},
      };
      store.runBegan({ id: "old", ...old });
      expect(store.openRuns().map((run) => run.id)).not.toContain("old");
      expect(store.isOpen("old")).toBe(false);
      store.close();
      writeFileSync(paths(there).state, readFileSync(paths(home).state));
      const copied = new LastingTarget();
      const other = startAgent({ dir: there, targets: [copied], runsMs: 20, self: ["false"] });
      await Bun.sleep(100);
      await other.stop();
      // Its own from now on: nothing is left to finish.
      const again = startAgent({ dir: there, targets: [copied], runsMs: 20, self: ["false"] });
      await Bun.sleep(100);
      await again.stop();
      expect(copied.started).toEqual([]);
      expect(said.join("\n")).not.toContain("cut short");
    } finally {
      rmSync(there, { recursive: true, force: true });
    }
    agent = undefined;
  });
});

describe("the runs to finish", () => {
  const COMMIT = "a".repeat(40);
  const how = { args: ["--set", "all"], root: "/web" };
  const run = {
    id: "r",
    project: "web",
    commit: COMMIT,
    branch: "main",
    planned: ["ci/a", "ci/b"],
    allowed: [],
    results: {},
    how,
  };
  const request: JobRequest = {
    project: "web",
    name: "ci/a",
    command: ["true"],
    weight: 1,
    targets: ["cloud"],
    run: "r",
  };
  let store: Store;
  let clock: number;
  let connected: Set<string>;
  let lines: string[];
  let asked: string[];
  let answer: Ran;
  beforeEach(() => {
    clock = 1_000_000;
    let n = 0;
    store = new Store(":memory:", { now: () => clock, id: () => `j${++n}` });
    connected = new Set();
    lines = [];
    asked = [];
    answer = { code: 0, out: "", err: "" };
  });
  afterEach(() => store.close());
  const unfinished = (more: Partial<UnfinishedOptions> = {}) =>
    new Unfinished({
      ...more,
      store,
      coming: { has: (id) => connected.has(id) },
      folder: home,
      start: async (id) => {
        asked.push(id);
        return answer;
      },
      say: (line) => void lines.push(line),
      now: () => clock,
    });
  const began = (change: object = {}) => store.runBegan({ ...run, left: ["ci/a", "ci/b"], ...change });

  it("are over with nothing left, or past a day", () => {
    began();
    for (const name of ["ci/a", "ci/b"]) store.end(store.add({ ...request, name }).id, "canceled");
    began({ id: "late", left: ["ci/b"], branch: "other" });
    const its = unfinished();
    clock += MOST_MS + 1;
    its.look();
    expect([its.none, asked, store.openRuns()]).toEqual([true, [], []]);
    expect(lines).toEqual([
      `web at ${COMMIT.slice(0, 12)}: its run was cut short, and isn't finished: it began more than a day ago`,
    ]);
  });

  it("wait for the process that holds their lock, and for their jobs that go on", () => {
    began();
    const job = store.add(request);
    store.start(job.id, "cloud");
    const held = lock(holdOf(home, "r"));
    const its = unfinished();
    its.look();
    held?.close();
    its.look();
    expect([asked, its.has("r")]).toEqual([[], true]);
    store.end(job.id, "passed", 0);
    its.look();
    its.look();
    expect(asked).toEqual(["r"]);
    // Whoever says it is that run still is told: only the one that goes on with it is not.
    expect([its.taken({ id: "r" }), its.taken({ id: "r", goesOn: true }), its.taken({})]).toEqual([true, false, false]);
  });

  it("aren't said to come once they said themselves again and ended, before the first look", () => {
    began({ jobs: [{ name: "ci/b", targets: ["cloud"], after: [] }] });
    const its = unfinished();
    expect(its.list(["cloud"])).toHaveLength(1);
    store.runEnded("r");
    expect(its.list(["cloud"])).toEqual([]);
  });

  it("are their own process's once that says itself again", () => {
    began();
    const its = unfinished();
    connected.add("r");
    expect([its.has("r"), its.list(["cloud"])]).toEqual([false, []]);
    its.look();
    expect([its.none, asked]).toEqual([true, []]);
  });

  it("are tried again for ten minutes when they can't be gone on with, and then given up", async () => {
    began();
    const waited = store.left(store.add(request).id);
    answer = { code: 2, out: "", err: "towerline run: no container engine runs\n" };
    const its = unfinished();
    for (let i = 0; i < 100 && !its.none; i++) {
      its.look();
      await Bun.sleep(0);
      clock += 10_000;
    }
    expect(asked.length).toBe(21);
    const at = `web at ${COMMIT.slice(0, 12)}`;
    expect(lines).toEqual([
      `${at}: its run was cut short: goes on with what is left of it (ci/a, ci/b)`,
      `${at}: couldn't go on with its run yet: towerline run: no container engine runs`,
      `${at}: couldn't go on with its run: towerline run: no container engine runs`,
    ]);
    expect(store.openRuns()).toEqual([]);
    // On its commit for everyone to read: nothing of what a program said.
    expect(store.get(waited.id)?.why).toBe("its run couldn't be gone on with");
  });

  it("are looked at again when that failed, as when the disk did", () => {
    began();
    const its = unfinished();
    const { isOpen } = store;
    store.isOpen = () => {
      throw new Error("disk I/O error");
    };
    its.look();
    expect([asked, its.has("r")]).toEqual([[], true]);
    expect(lines.pop()).toBe(
      `web at ${COMMIT.slice(0, 12)}: couldn't look at its run, which was cut short: disk I/O error`,
    );
    store.isOpen = isOpen;
    its.look();
    expect(asked).toEqual(["r"]);
  });

  it("aren't when their user ran them again, or a newer push of the branch replaces them", () => {
    const newer = { ...run, left: [], how: undefined };
    for (const [other, finished] of [
      [{ ...newer, commit: COMMIT }, false],
      // In the background or in a terminal: what it replaces is gone all the same.
      [{ ...newer, commit: "b".repeat(40), replaces: true, how }, false],
      [{ ...newer, commit: "b".repeat(40), replaces: true }, false],
      // Another branch, one that replaces nothing, or none of its jobs.
      [{ ...newer, commit: "b".repeat(40), replaces: true, how, branch: "other" }, true],
      [{ ...newer, commit: "b".repeat(40), how }, true],
      [{ ...newer, commit: COMMIT, planned: ["site/check"] }, true],
      [{ ...newer, commit: COMMIT, planned: ["ci/a (1)"] }, false],
    ] as const) {
      asked = [];
      const id = crypto.randomUUID();
      began({ id });
      const { how: its, ...rest } = other;
      store.runBegan({
        ...rest,
        planned: [...other.planned],
        id: `${id}-newer`,
        ...(its === undefined ? {} : { how: its }),
      });
      store.runEnded(`${id}-newer`);
      unfinished().look();
      expect(asked).toEqual(finished ? [id] : []);
      store.prune(clock + 1);
    }
  });

  it("are left alone on a standby once they ended for now, until a newer push has their jobs", async () => {
    const away = () => ["mac"];
    began({ jobs: [{ name: "ci/b", targets: ["cloud"], after: [{ name: "ci/a", jobs: ["j1"] }] }], rests: true });
    store.left(store.add(request).id);
    const its = unfinished({ away });
    its.look();
    expect([asked, its.has("r"), lines]).toEqual([[], true, []]);
    // Its router isn't one.
    expect((unfinished().list(["cloud"])[0] as RunToCome).jobs[0]).toEqual({
      ...{ name: "ci/a", targets: ["cloud"], after: [] },
    });
    expect((its.list(["cloud"])[0] as RunToCome).jobs).toEqual([
      { name: "ci/a", targets: ["cloud"], after: [], away: ["mac"] },
      { name: "ci/b", targets: ["cloud"], after: [], away: ["mac"] },
    ]);
    store.runBegan({ ...run, id: "newer", commit: "b".repeat(40), left: [], replaces: true });
    its.look();
    expect([asked, its.none, store.get("j1")?.why]).toEqual([[], true, "a newer run has its jobs"]);
    // Its router goes on with it.
    began({ id: "other", branch: "other", rests: true });
    unfinished().look();
    expect(asked).toEqual(["other"]);
  });

  it("may end for now as they are gone on with, on a standby: that is no failure", async () => {
    began();
    answer = { code: 143, out: "", err: "" };
    const its = unfinished({ away: () => ["mac"] });
    its.look();
    store.runNow("r", { left: ["ci/a"], allowed: [], results: {}, rests: true });
    its.add(["r"]);
    await Bun.sleep(0);
    its.look();
    clock += 11 * 60_000;
    its.look();
    await Bun.sleep(0);
    expect([asked, its.has("r"), lines.length]).toEqual([["r"], true, 1]);
    store.runBegan({ ...run, id: "newer", commit: "b".repeat(40), left: [], replaces: true });
    its.look();
    expect(its.none).toBe(true);
  });

  it("are tried again when one that rested couldn't be gone on with, once a machine of theirs is there", async () => {
    began({ rests: true });
    store.left(store.add(request).id);
    let there = false;
    const its = unfinished({ away: () => (there ? undefined : ["mac"]) });
    answer = { code: 2, out: "", err: "towerline run: the disk is full\n" };
    its.look();
    expect(asked).toEqual([]);
    there = true;
    its.look();
    await Bun.sleep(0);
    clock += 30_000;
    its.look();
    await Bun.sleep(0);
    expect([asked.length, its.has("r")]).toEqual([2, true]);
    // The machine went away: the next time that it is there, there are ten minutes to try again.
    there = false;
    clock += 30_000;
    its.look();
    clock += 3600_000;
    there = true;
    its.look();
    await Bun.sleep(0);
    expect([asked.length, its.has("r"), store.isOpen("r")]).toEqual([3, true, true]);
    clock += 30_000;
    answer = { code: 0, out: "", err: "" };
    its.look();
    connected.add("r");
    await Bun.sleep(0);
    expect([asked.length, its.none]).toEqual([4, true]);
    // It went on for long and rests again, and a machine is there at once: what failed before that is over too.
    connected.delete("r");
    clock += 20 * 60_000;
    its.add(["r"]);
    answer = { code: 2, out: "", err: "towerline run: the disk is full\n" };
    its.look();
    await Bun.sleep(0);
    expect([asked.length, its.has("r"), store.isOpen("r")]).toEqual([5, true, true]);
  });

  it("are looked at again once the process that went on with one ended for now", async () => {
    began();
    const its = unfinished({ away: () => ["mac"] });
    its.look();
    // It says itself, from its first job to where it only waits.
    connected.add("r");
    await Bun.sleep(0);
    expect([asked, its.none, its.taken({ id: "r" })]).toEqual([["r"], true, true]);
    connected.delete("r");
    store.runNow("r", { left: ["ci/a"], allowed: [], results: {}, rests: true });
    its.add(["r"]);
    its.look();
    expect([asked, its.has("r")]).toEqual([["r"], true]);
    store.runBegan({ ...run, id: "newer", commit: "b".repeat(40), left: [], replaces: true });
    its.look();
    expect([its.none, store.isOpen("r")]).toEqual([true, false]);
  });

  it("are gone on with in a while when their process went away, on a standby, however often it does", async () => {
    began();
    const its = unfinished({ away: () => undefined });
    its.look();
    const at = `web at ${COMMIT.slice(0, 12)}`;
    const goes = `${at}: its run was cut short: goes on with what is left of it (ci/a, ci/b)`;
    expect(lines.splice(0)).toEqual([goes]);
    for (const round of [1, 2, 3]) {
      connected.add("r");
      await Bun.sleep(0);
      connected.delete("r");
      its.add(["r"], true);
      its.look();
      clock += 29_000;
      its.look();
      expect([asked.length, its.has("r")]).toEqual([round, true]);
      clock += 1000;
      its.look();
      expect(asked.length).toBe(round + 1);
      expect(lines.splice(0)).toEqual([`${at}: its run ended before it was over: it is gone on with in 30 s`, goes]);
      // Far more than it is tried again for when it can't be started.
      clock += 11 * 60_000;
    }
    // A job of it went on for long, and then it can't be started at first: that is tried again as ever.
    connected.add("r");
    await Bun.sleep(0);
    connected.delete("r");
    its.add(["r"], true);
    clock += 15 * 60_000;
    answer = { code: 2, out: "", err: "towerline run: no container engine runs\n" };
    its.look();
    await Bun.sleep(0);
    clock += 30_000;
    its.look();
    expect([asked.length, its.has("r")]).toEqual([6, true]);
    // Once it went on after all, the next failure has its own ten minutes.
    await Bun.sleep(0);
    connected.add("r");
    its.look();
    connected.delete("r");
    its.add(["r"], true);
    clock += 15 * 60_000;
    its.look();
    await Bun.sleep(0);
    clock += 30_000;
    its.look();
    expect([asked.length, its.has("r")]).toEqual([8, true]);
  });

  it("say what is to come of them, on the targets there are", () => {
    began({ jobs: [{ name: "ci/b", targets: ["github", "cloud"], after: [{ name: "ci/a", jobs: ["j1"] }] }] });
    const a = store.add(request);
    store.start(a.id, "cloud");
    store.left(store.add({ ...request, name: "ci/c" }).id);
    // One that doesn't rest goes on in a moment, on a standby too: none of its jobs is said to wait for a machine.
    const its = unfinished({ away: () => ["mac"] });
    const to = (its.list(["cloud"])[0] as RunToCome).jobs;
    expect(to).toEqual([
      { name: "ci/c", targets: ["cloud"], after: [] },
      { name: "ci/b", targets: ["cloud"], after: [{ name: "ci/a", jobs: ["j1"] }] },
    ]);
  });
});

describe("what the run that goes on knows of the one before", () => {
  const job = (name: string, id: string, more: Partial<Job> = {}) => ({ id, name, state: "passed", ...more }) as Job;
  const run = {
    id: "r",
    project: "web",
    commit: "a".repeat(40),
    planned: ["ci/a", "ci/b", "ci/c", "ci/d", "ci/m"],
    left: ["ci/c", "ci/d"],
    allowed: ["ci/b"],
    results: {
      "ci/b": { result: "failure" as const, outputs: {} },
      "ci/m": { result: "success" as const, outputs: {} },
    },
    jobs: [],
    beganAt: 1,
    how: { args: ["--set", "all"], root: "/web" },
  };
  const before = {
    run,
    jobs: [
      job("ci/a", "j0", { state: "failed" }),
      job("ci/a", "j1"),
      job("ci/b", "j2"),
      job("ci/c", "j3", { cut: true }),
    ],
    // What a job of an agent before this one kept may be anything: what it isn't is as if it weren't there.
    gave: { j1: { result: "success", outputs: { v: "1" } }, j2: "no result" },
  } as unknown as RunBefore;

  it("is how the last job of each name ended, and what it gave: not one that only waited", () => {
    const its = new Before(before);
    expect(its.ended("ci/a")).toEqual({
      job: job("ci/a", "j1"),
      gave: { result: "success", outputs: { v: "1" } },
    });
    expect(its.ended("ci/b")?.gave).toEqual({ result: "failure", outputs: {} });
    expect([its.ended("ci/c"), its.ended("ci/d")]).toEqual([undefined, undefined]);
    expect(["ci/a", "ci/b", "ci/c", "ci/d", "ci/m"].filter((key) => its.isOver(key))).toEqual(["ci/a", "ci/b", "ci/m"]);
    expect(its.allowed).toEqual(["ci/b"]);
  });

  it("is asked of the agent, which has it until that run is over", async () => {
    const asked: string[] = [];
    const client = (status: number) => ({
      request: async (method: string, path: string) => {
        asked.push(`${method} ${path}`);
        return Response.json(before, { status });
      },
    });
    expect(await runBefore(client(200), "r/1")).toEqual(before);
    expect(runBefore(client(404), "r")).rejects.toThrow("the agent has no run `r` that isn't over");
    expect(asked).toEqual(["GET /v1/runs/r%2F1", "GET /v1/runs/r"]);
    expect(Before.of(home, "r")).rejects.toThrow();
  });
});

describe("what a run is started with again", () => {
  it("is what it was given, but for what it replaced or went on with, and its repository's credentials", () => {
    expect(
      againArgs([
        ...["--report", "--replace=running", "--set", "all", "--finish", "r", "--commit", "a1"],
        ...["--repo", "https://me:secret@github.com/acme/web.git"],
      ]),
    ).toEqual(["--report", "--set", "all", "--commit", "a1", "--repo", "https://github.com/acme/web.git"]);
  });
});
