import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, startAgent } from "../src/agent.ts";
import type { CommitHere, RunHere } from "../src/api.ts";
import { withoutGitEnv } from "../src/checkout.ts";
import { cli } from "../src/cli.ts";
import { Telling } from "../src/coming.ts";
import type { Job } from "../src/model.ts";
import { paths } from "../src/paths.ts";
import type { PushedJob } from "../src/pushed.ts";
import { DETACHED_ENV, MIN_FREE_BYTES } from "../src/run.ts";
import { Store } from "../src/store.ts";
import { realSystem, type StopSignal, type System } from "../src/system.ts";
import { commitNow, endedLine, together, type WaitTimes, type WaitView, wait, waitView } from "../src/wait.ts";
import { FakeTarget } from "./fixtures/target.ts";
import { until } from "./until.ts";

const main = join(import.meta.dir, "..", "src", "main.ts");
const passed = { state: "passed" as const, exitCode: 0, result: { result: "success" as const, outputs: {} } };
const failed = { state: "failed" as const, exitCode: 4, result: { result: "failure" as const, outputs: {} } };
const COMMIT = "4e3f386b6521138b8ff3e3fc20ebdf1810c007f7";

let at = 0;
const job = (name: string, change: Partial<Job> = {}): Job => ({
  id: `j-${name}`,
  project: "web",
  name,
  commit: COMMIT,
  command: ["pnpm", name],
  weight: 1,
  targets: ["local"],
  state: "passed",
  target: "local",
  createdAt: ++at,
  startedAt: 1000,
  endedAt: 63_000,
  exitCode: 0,
  log: null,
  ...change,
});
const run = (change: Partial<RunHere> = {}): RunHere => ({
  ...{ id: "r1", project: "web", planned: ["a", "b"], left: [], allowed: [], beganAt: ++at, going: false },
  ...change,
});
const here = (change: Partial<CommitHere> = {}): CommitHere => ({
  ...{ startedAt: 1, jobs: [], runs: [], fetching: false, router: null },
  ...change,
});

describe("a commit's jobs", () => {
  it("are over once each ended and no run of it goes on, nor a push of it is on its way", () => {
    const jobs = [job("a")];
    expect(commitNow(here({ jobs })).over).toBe(true);
    // Between two jobs of a run, the queue has none that waits or runs.
    expect(commitNow(here({ jobs, runs: [run({ going: true, left: ["b"] })] }))).toMatchObject({
      over: false,
      came: true,
      neverRan: [],
    });
    expect(commitNow(here())).toMatchObject({ over: true, came: false });
    expect(commitNow(here({ jobs, fetching: true })).over).toBe(false);
    expect(commitNow(here({ jobs: [...jobs, job("b", { state: "running" })] })).over).toBe(false);
  });

  it("are the last of each name, by project, as they came", () => {
    const [first, other, again] = [job("a", { state: "failed" }), job("a", { project: "api" }), job("a")];
    expect(commitNow(here({ jobs: [first, other, again] })).jobs).toEqual([other, again]);
  });

  it("are the last of each name among those of the router they were pushed to, whatever its clock says", () => {
    const minute = 60_000;
    const [local, there] = [job("a", { state: "failed", createdAt: 100 * minute }), job("a", { id: "r" })];
    const pushed = (now: number, createdAt: number) => ({
      ...{ now, runs: [run({ beganAt: createdAt })], fetching: false },
      jobs: [{ ...there, createdAt, startedAt: createdAt, endedAt: null } as unknown as PushedJob],
    });
    const last = (...args: [now: number, createdAt: number]) =>
      commitNow(together(here({ jobs: [local] }), pushed(...args), 102 * minute)).jobs.map((one) => one.id);
    // It came a minute after the one here: by a clock that is right, one ten minutes behind, and one ten ahead.
    expect(last(102 * minute, 101 * minute)).toEqual(["r"]);
    expect(last(92 * minute, 91 * minute)).toEqual(["r"]);
    expect(last(112 * minute, 111 * minute)).toEqual(["r"]);
    // And a minute before it.
    expect(last(112 * minute, 109 * minute)).toEqual([local.id]);
    const both = together(here(), pushed(92 * minute, 91 * minute), 102 * minute);
    expect(both.jobs[0]).toMatchObject({ createdAt: 101 * minute, startedAt: 101 * minute, endedAt: null });
    expect(both.runs[0]?.beganAt).toBe(101 * minute);
  });

  it("never ran when their run ended first, unless a later one has them, or they came all the same", () => {
    const left = (runs: RunHere[], jobs: Job[] = []) => commitNow(here({ runs, jobs })).neverRan.map((j) => j.name);
    const over = run({ left: ["a", "b"] });
    expect(left([over])).toEqual(["a", "b"]);
    expect(left([over, over])).toEqual(["a", "b"]);
    // The later run says how it ended: it left `b` too.
    expect(left([over, run({ id: "r2", planned: ["b"], left: ["b"] })])).toEqual(["a", "b"]);
    expect(left([over, run({ id: "r2", planned: ["b"] })])).toEqual(["a"]);
    expect(left([over, run({ id: "r2", project: "api" })])).toEqual(["a", "b"]);
    // Before its run could say that it ended.
    expect(left([over], [job("a", { createdAt: over.beganAt })])).toEqual(["b"]);
    expect(left([over], [job("a", { createdAt: over.beganAt - 1 })])).toEqual(["a", "b"]);
    // An entry of a matrix by its own name, which a later run has as the job's.
    const matrix = run({ planned: ["m"], left: ["m (1)", "m (2)"] });
    expect(left([matrix], [job("m (1)")])).toEqual(["m (2)"]);
    expect(left([matrix, run({ id: "r2", planned: ["m"] })])).toEqual([]);
    expect(left([matrix, run({ id: "r2", planned: ["m2"] })])).toEqual(["m (1)", "m (2)"]);
  });

  it("are said as they end: how, where the log is, and what replaced them", () => {
    const line = (its: Job, ...allowed: string[]) => endedLine(its, new Set(allowed));
    expect(line(job("a"))).toBe("passed    web › a  j-a in 1 min 2 s");
    const bad = job("a", { state: "failed", exitCode: 4, log: "/logs/a.log" });
    expect(line(bad)).toBe("failed    web › a  j-a in 1 min 2 s (exit 4): towerline logs j-a");
    expect(line(bad, "j-a")).toBe(
      "failed    web › a  j-a in 1 min 2 s (exit 4), which its run allows: towerline logs j-a",
    );
    const gone = job("a", { state: "canceled", startedAt: null, exitCode: null });
    expect(line(gone)).toBe("canceled  web › a  j-a: it kept no log");
    expect(line({ ...gone, replacedBy: "j9" })).toBe("canceled  web › a  j-a: replaced by a newer run, j9");
    expect(line({ ...gone, replacedBy: "j9\u001b]52;c;eA==\u0007" })).not.toMatch(/[\u001b\u0007]/);
  });

  it("are in --json as docs/samples shows: scripts and agents read it", () => {
    const sample = JSON.parse(readFileSync(join(import.meta.dir, "..", "docs", "samples", "wait.json"), "utf8"));
    const its = {
      branch: "fix/login",
      repo: "https://github.com/acme/web.git",
      report: true,
      targets: ["local"],
      createdAt: 1800000060000,
      startedAt: 1800000061000,
    };
    const jobs = [
      job("ci/lint", { ...its, id: "jmxm8fcg7613925b0", command: ["pnpm", "lint"], endedAt: 1800000072000 }),
      job("ci/test", {
        ...its,
        id: "jmxm8fcg9a2b18e44",
        command: ["pnpm", "test"],
        state: "failed",
        exitCode: 1,
        endedAt: 1800000240000,
        log: "/Users/me/Library/Application Support/towerline/logs/jmxm8fcg9a2b18e44.log",
      }),
    ];
    const runs = [run({ planned: ["ci/lint", "ci/test", "ci/e2e"], left: ["ci/e2e"] })];
    expect(waitView(COMMIT, commitNow(here({ jobs, runs })))).toEqual(sample);
  });
});

describe("towerline wait", () => {
  let home: string;
  let repo: string;
  let agent: Agent | undefined;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "tl-home-"));
    repo = realpathSync(mkdtempSync(join(tmpdir(), "tl-repo-")));
  });
  afterEach(async () => {
    await agent?.stop();
    agent = undefined;
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });

  function machine() {
    const handlers = new Set<(signal: StopSignal) => void>();
    const sys: System = {
      ...realSystem(),
      // A background run in this process: it leaves the tests where they are.
      enter: () => {},
      env: { ...process.env, TOWERLINE_HOME: home, TOWERLINE_JOB: "", TOWERLINE_NOTIFY: "0" },
      cwd: repo,
      self: [process.execPath, main],
      freeBytes: () => MIN_FREE_BYTES * 10,
      onSignal(handler) {
        handlers.add(handler);
        return () => handlers.delete(handler);
      },
    };
    return { sys, signal: (s: StopSignal) => [...handlers].forEach((h) => h(s)) };
  }

  /** The repository, with these jobs of one workflow, each on a target the test ends them on: `cloud`. */
  function committed(jobs: string, settings = "defaults: { targets: [cloud] }\n") {
    const git = (...args: string[]) => {
      const done = Bun.spawnSync(["git", "-C", repo, ...args], { env: withoutGitEnv(process.env) });
      if (done.exitCode !== 0) throw new Error(done.stderr.toString());
      return done.stdout.toString().trim();
    };
    mkdirSync(join(repo, ".towerline", "workflows"), { recursive: true });
    writeFileSync(join(repo, ".towerline", "towerline.yml"), settings);
    writeFileSync(join(repo, ".towerline", "workflows", "ci.yml"), `on: push\njobs:\n${jobs}`);
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "one");
    return git("rev-parse", "HEAD");
  }
  const steps = 'runs-on: ubuntu-latest, steps: [{ run: "true" }]';

  /** A background run, in this process, as a hook's: it queues the jobs of the commit. */
  function queued(sha: string, ...args: string[]) {
    const { sys, signal } = machine();
    const there = { ...sys, env: { ...sys.env, [DETACHED_ENV]: join(home, `ready-${crypto.randomUUID()}`) } };
    const quiet = { out: () => {}, err: () => {} };
    return { done: cli(["run", ...args, "--commit", sha, "--branch", "b"], quiet, there), signal };
  }

  /** `towerline wait`, and what it has said so far. */
  function waiting(times: WaitTimes = {}, ...args: string[]) {
    const said = { out: "", err: "", code: undefined as number | undefined };
    const io = { out: (t: string) => (said.out += t), err: (t: string) => (said.err += t) };
    const done = wait(args, io, machine().sys, { askMs: 5, ...times }).then((code) => {
      said.code = code;
      return { code, out: said.out, err: said.err };
    });
    return { said, done };
  }

  const cloud = () => new FakeTarget("cloud", 4);
  /** Ends the job of this name once the target runs it. */
  async function ends(target: FakeTarget, name: string, how: Parameters<FakeTarget["end"]>[1]) {
    const its = await until(`${name} to run`, () => target.started.find((j) => j.name === name));
    target.end(its.id, how);
    return its.id;
  }

  it("prints each job as it ends, goes on between two of them, and exits 0 once all passed", async () => {
    const target = cloud();
    agent = startAgent({ dir: home, targets: [target], followMs: 5 });
    const sha = committed(
      `  a: { ${steps} }\n  b: { needs: a, ${steps} }\n  no: { needs: a, if: "false", ${steps} }\n  c: { needs: [b, no], if: always(), ${steps} }\n`,
    );
    const background = queued(sha, "--job", "ci/c");
    const { said, done } = waiting();
    const first = await ends(target, "ci/a", passed);
    await until(() => said.out.includes("› ci/a"));
    expect(said.out).toMatch(new RegExp(`^passed {4}\\S+ › ci/a {2}${first} in 0 s\\n$`));
    await ends(target, "ci/b", passed);
    await until(() => said.err.includes("waiting for ci/c"));
    expect(said.code).toBeUndefined();
    await ends(target, "ci/c", passed);
    const { code, out } = await done;
    expect(code).toBe(0);
    // `no` was skipped by its own `if:`: nothing was to run.
    expect(out).toEndWith(`${sha.slice(0, 12)} passed: 3 jobs\n`);
    expect(await background.done).toBe(0);
    // Said again of one that is over, at once, by the start of its id or by HEAD.
    const json = await waiting({}, "--json", "--commit", sha.slice(0, 9)).done;
    const view = JSON.parse(json.out) as WaitView;
    expect(view).toMatchObject({ schema: 1, commit: sha, result: "passed", why: null, neverRan: [] });
    expect(view.jobs.map((j) => [j.name, j.state, j.allowed])).toEqual([
      ["ci/a", "passed", false],
      ["ci/b", "passed", false],
      ["ci/c", "passed", false],
    ]);
  });

  it("exits 1 when one failed, naming what then never ran, and 0 once a later run passed them", async () => {
    const target = cloud();
    agent = startAgent({ dir: home, targets: [target], followMs: 5 });
    const sha = committed(`  a: { ${steps} }\n  b: { needs: a, ${steps} }\n`);
    const background = queued(sha, "--job", "ci/b");
    const { done } = waiting();
    await ends(target, "ci/a", failed);
    const { code, out } = await done;
    expect(code).toBe(1);
    expect(out).toMatch(/^failed {4}\S+ › ci\/a {2}\S+ in 0 s \(exit 4\): /);
    expect(out).toMatch(/\nnever ran \S+ › ci\/b {2}its run ended before it ran this commit\n/);
    expect(out).toEndWith(`${sha.slice(0, 12)} didn't pass: 1 of its 1 job didn't pass, 1 never ran\n`);
    await background.done;
    const again = queued(sha, "--job", "ci/b");
    await until(() => target.started.length === 2);
    target.end(target.started[1]?.id as string, passed);
    await ends(target, "ci/b", passed);
    expect(await again.done).toBe(0);
    expect(await waiting().done).toMatchObject({ code: 0, out: expect.stringContaining("passed: 2 jobs\n") });
  });

  it("waits for the entries a matrix holds back, and allows the failures its run does", async () => {
    const target = cloud();
    agent = startAgent({ dir: home, targets: [target], followMs: 5 });
    const sha = committed(
      `  m:\n    runs-on: ubuntu-latest\n    continue-on-error: true\n    strategy: { max-parallel: 1, matrix: { n: [1, 2] } }\n    steps: [{ run: "true" }]\n`,
    );
    const background = queued(sha, "--job", "ci/m");
    // A look a second after the job ended finds that its run allows it: it is said so.
    const { said, done } = waiting({ askMs: 200 });
    await ends(target, "ci/m (1)", failed);
    await until(() => said.out.includes("ci/m (1)"));
    expect(said.code).toBeUndefined();
    await ends(target, "ci/m (2)", passed);
    const { code, out } = await done;
    expect(code).toBe(0);
    expect(out).toContain("(exit 4), which its run allows: towerline logs ");
    expect(out).toEndWith("passed: 2 jobs (1 failed, which its run allows)\n");
    expect(await background.done).toBe(0);
  });

  it("says what never ran of a run that was stopped", async () => {
    const target = cloud();
    agent = startAgent({ dir: home, targets: [target], followMs: 5 });
    const sha = committed(`  a: { ${steps} }\n  b: { needs: a, ${steps} }\n`);
    const background = queued(sha, "--job", "ci/b");
    await until(() => target.started.length === 1);
    background.signal("SIGTERM");
    await background.done;
    const { code, out } = await waiting().done;
    expect(code).toBe(1);
    expect(out).toMatch(/^canceled {2}\S+ › ci\/a /);
    expect(out).toContain("› ci/b  its run ended before it ran this commit\n");
  });

  it("goes on through an agent that starts again, until its runs are there again or had the time to", async () => {
    const target = cloud();
    agent = startAgent({ dir: home, targets: [target], followMs: 5 });
    const sha = committed(`  a: { ${steps} }\n`);
    const run = { project: "web", commit: sha, planned: ["ci/a", "ci/b"] };
    const [stays, dies] = [1, 2].map(() => new Telling(paths(home).socket, async () => run, { againMs: 5 }));
    await stays?.say({ jobs: [], left: ["ci/a"] });
    await dies?.say({ jobs: [], left: ["ci/b"] });
    const { said, done } = waiting({}, "--json");
    await until(() => said.err.includes("waiting for its first job"));
    await agent.stop();
    await until(() => said.err.includes("the agent went away"));
    // An agent that stops isn't the end of the runs it had.
    const store = new Store(paths(home).state);
    expect(store.runsOf(sha).map((r) => [r.left, r.endedAt])).toEqual([
      [["ci/a"], null],
      [["ci/b"], null],
    ]);
    store.close();
    // It died with no agent there to hear of it.
    dies?.close();
    agent = startAgent({ dir: home, targets: [target], followMs: 5, runsMs: 300 });
    await until(() => said.err.includes("the agent started again: going on"));
    await stays?.end({ left: [] });
    const { code, out } = await done;
    expect(code).toBe(1);
    expect(JSON.parse(out)).toMatchObject({ result: "failed", jobs: [], neverRan: [{ project: "web", name: "ci/b" }] });
  });

  it("counts no job that ran a working tree's changes", async () => {
    agent = startAgent({ dir: home });
    const sha = committed(`  a: { ${steps} }\n`, "");
    writeFileSync(join(repo, ".towerline", "towerline.yml"), "# changed\n");
    const { sys } = machine();
    const quiet = { out: () => {}, err: () => {} };
    expect(await cli(["run", "--job", "ci/a", "--platform", "ubuntu-latest=macos"], quiet, sys)).toBeNumber();
    expect(await cli(["run", "--name", "x", "--", "true"], quiet, sys)).toBe(0);
    expect(agent.queue.list().every((j) => j.commit === sha && j.dirty === true)).toBe(true);
    expect(await waiting({ firstMs: 20 }).done).toMatchObject({ code: 3, out: "" });
  });

  it("exits 0 when a run came and had nothing to run: each of its jobs skipped by its own `if:`", async () => {
    agent = startAgent({ dir: home });
    const sha = committed(`  a: { if: "false", ${steps} }\n`, "");
    expect(await queued(sha, "--job", "ci/a").done).toBe(0);
    const { code, out } = await waiting().done;
    expect({ code, out }).toEqual({ code: 0, out: `${sha.slice(0, 12)} passed: no job had to run\n` });
  });

  it("says that a job never ran for the commit when another commit was made since its run began", async () => {
    agent = startAgent({ dir: home });
    const step = "git -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m two";
    const sha = committed(
      `  a: { runs-on: ubuntu-latest, steps: [{ run: ${step} }] }\n  b: { runs-on: ubuntu-latest, steps: [{ run: "exit 3" }] }\n`,
      "sets: { all: [ci/a, ci/b] }\n",
    );
    const quiet = { out: () => {}, err: () => {} };
    expect(await cli(["run", "--set", "all"], quiet, machine().sys)).toBe(3);
    const { code, out } = await waiting({}, "--commit", sha).done;
    expect(code).toBe(1);
    expect(out).toMatch(/^passed .* › ci\/a .*\nnever ran .* › ci\/b /);
  });

  it("says that a job never ran for the commit when the tree changed since its run began", async () => {
    agent = startAgent({ dir: home });
    const settings = "sets: { all: [ci/a, ci/b] }\n";
    committed(
      `  a: { runs-on: ubuntu-latest, steps: [{ run: "echo '#' >> .towerline/towerline.yml" }] }\n  b: { runs-on: ubuntu-latest, steps: [{ run: "exit 3" }] }\n`,
      settings,
    );
    const quiet = { out: () => {}, err: () => {} };
    expect(await cli(["run", "--set", "all"], quiet, machine().sys)).toBe(3);
    const { code, out } = await waiting().done;
    expect(code).toBe(1);
    expect(out).toMatch(/^passed .* › ci\/a .*\nnever ran .* › ci\/b {2}its run ended before it ran this commit\n/);
  });

  it("exits 3 when it can't be known: no job came, or the time ran out", async () => {
    const target = cloud();
    agent = startAgent({ dir: home, targets: [target], followMs: 5 });
    const sha = committed(`  a: { ${steps} }\n`);
    const none = await waiting({ firstMs: 20 }, "--json").done;
    expect(none.code).toBe(3);
    const why = `no job of ${sha.slice(0, 12)} came within 0 s: is it pushed, and does a hook or \`watch:\` run its jobs?`;
    expect(JSON.parse(none.out)).toEqual({
      schema: 1,
      commit: sha,
      result: "unknown",
      why,
      jobs: [],
      neverRan: [],
      router: null,
    });
    expect(none.err).toContain(`towerline wait: ${why}\n`);
    const background = queued(sha, "--job", "ci/a");
    await until(() => target.started.length === 1);
    const late = await waiting({}, "--timeout=1s").done;
    expect(late).toMatchObject({ code: 3, out: "" });
    expect(late.err).toEndWith(`${sha.slice(0, 12)}: not over after 1 s (\`--timeout\`)\n`);
    await ends(target, "ci/a", passed);
    await background.done;
  });

  it("exits 3 with an agent from before it, one that never comes back, or a push a router took", async () => {
    const sha = committed(`  a: { ${steps} }\n`);
    let answer: (path: string) => Response = () => Response.json({ error: "no such endpoint" }, { status: 404 });
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const fake = Bun.serve({
      unix: paths(home).socket,
      fetch: (req) => {
        const { pathname } = new URL(req.url);
        const info = { api: 1, version: "0.29.0", pid: 1, startedAt: 0, slots: 1, running: 0, queued: 0 };
        return pathname === "/v1/agent" ? Response.json(info) : answer(pathname);
      },
    });
    try {
      const old = await waiting().done;
      expect(old.code).toBe(3);
      expect(old.err).toContain("the agent (Towerline 0.29.0) is from before `wait`: `towerline agent restart`");
      answer = () => Response.json(here({ router: "mac" }));
      const routed = await waiting().done;
      expect(routed.code).toBe(3);
      expect(routed.err).toContain(
        `its jobs are on this machine's router: run \`towerline wait --commit ${sha}\` on mac`,
      );
      // A router that took the push and ran nothing: what this machine ran of the commit doesn't say that it passed.
      const none = { router: "mac", now: Date.now(), jobs: [], runs: [], fetching: false };
      const own = here({ router: "mac", pushed: true, jobs: [job("ci/a")] });
      let there: object | null = none;
      answer = (path) => Response.json(path === "/v1/pushed" ? { pushed: there } : own);
      const nothing = await waiting({ firstMs: 20 }).done;
      expect(nothing.code).toBe(3);
      expect(nothing.err).toEndWith(
        `the router mac took the push of ${sha.slice(0, 12)} and ran no job: its agent's log says why\n`,
      );
      // The standby has the pushes, and may take one later than a router would.
      answer = (path) => Response.json(path === "/v1/pushed" ? { pushed: there } : { ...own, standby: true });
      const began = performance.now();
      const later = await waiting({ firstMs: 500 }).done;
      expect(later.code).toBe(3);
      expect(later.err).toEndWith(
        `no job of ${sha.slice(0, 12)} came within 1 s: is it pushed, and does a hook or \`watch:\` run its jobs?\n`,
      );
      expect(performance.now() - began).toBeGreaterThan(990);
      // Once that one is gone, the push may be this machine's to run: it is waited for anew.
      const left = performance.now() + 450;
      const isThere = () => performance.now() < left;
      answer = (path) =>
        Response.json(
          path === "/v1/pushed"
            ? { pushed: there }
            : isThere()
              ? { ...own, jobs: [], standby: true }
              : here({ router: null }),
        );
      expect((await waiting({ firstMs: 500 }).done).err).toEndWith(
        `no job of ${sha.slice(0, 12)} came within 1 s: is it pushed, and does a hook or \`watch:\` run its jobs?\n`,
      );
      expect(performance.now() - left).toBeGreaterThan(490);
      answer = (path) => Response.json(path === "/v1/pushed" ? { pushed: there } : own);
      // Another router than the one it was pushed to; and one that may not be asked any more.
      there = { ...none, router: "nas" };
      expect((await waiting().done).err).toEndWith(`run \`towerline wait --commit ${sha}\` on mac\n`);
      there = null;
      expect((await waiting().done).err).toEndWith(`run \`towerline wait --commit ${sha}\` on mac\n`);
      answer = () => Response.json({ error: "no" }, { status: 500 });
      const away = await waiting({ agentMs: 20 }).done;
      expect(away.code).toBe(3);
      expect(away.err).toContain("the agent went away (the agent answered 500): waiting for it to be back\n");
      expect(away.err).toEndWith("the agent didn't come back: how the jobs ended isn't known\n");
    } finally {
      await fake.stop(true);
    }
  });

  it("refuses what isn't right (2), and takes a commit from elsewhere by its full id only", async () => {
    const usage = async (...args: string[]) => {
      const { code, out, err } = await waiting({ firstMs: 0 }, ...args).done;
      expect([code, out]).toEqual([2, ""]);
      return err;
    };
    expect(await usage("--nope")).toContain("unknown argument `--nope`; usage: towerline wait");
    expect(await usage("--json=1")).toContain("unknown argument `--json=1`");
    expect(await usage("--commit")).toContain("`--commit` needs a value");
    expect(await usage("--timeout", "--json")).toContain("`--timeout` needs a value");
    expect(await usage("--timeout", "30")).toContain("`90s`, `30m`, `2h`");
    expect(await usage()).toContain("no repository with a commit is here");
    const sha = committed(`  a: { ${steps} }\n`);
    expect(await usage("--commit", "abc123")).toContain("`abc123` is no commit here: give its full id");
    agent = startAgent({ dir: home });
    const { code, err } = await waiting({ firstMs: 0 }, "--commit", COMMIT).done;
    expect([code, err]).toEqual([3, expect.stringContaining(`no job of ${COMMIT.slice(0, 12)} came`)]);
    expect((await waiting({ firstMs: 0 }, "--timeout", "2h").done).err).toContain(sha.slice(0, 12));
  });

  it("is in the command line, and says why when no agent can start", async () => {
    committed(`  a: { ${steps} }\n`);
    const said = { out: "", err: "" };
    const io = { out: (t: string) => (said.out += t), err: (t: string) => (said.err += t) };
    const { sys } = machine();
    expect(await cli(["wait", "--json"], io, { ...sys, self: ["/none/towerline"] })).toBe(3);
    expect(JSON.parse(said.out)).toMatchObject({ result: "unknown", why: expect.any(String) });
  });
});
