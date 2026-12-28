import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { type Agent, startAgent } from "../src/agent.ts";
import type { Event } from "../src/api.ts";
import { checkoutsOf, repositories, withoutGitEnv } from "../src/checkout.ts";
import { cli } from "../src/cli.ts";
import { AgentClient, events } from "../src/client.ts";
import { PullRequests } from "../src/codehost.ts";
import type { Job } from "../src/model.ts";
import { paths } from "../src/paths.ts";
import {
  Background,
  describe as behind,
  DETACHED_ENV,
  duration,
  isPushed,
  MIN_FREE_BYTES,
  parseRun,
  printable,
  projectOf,
  RUN_EXIT,
  refusedText,
  runHere,
} from "../src/run.ts";
import { shellWord } from "../src/signals.ts";
import { realSystem, type StopSignal, type System } from "../src/system.ts";
import { WORKFLOWS_DIR } from "../src/workflows.ts";
import { until } from "./until.ts";

const main = join(import.meta.dir, "..", "src", "main.ts");

let dir: string;
let agent: Agent | undefined;
let pids: number[] = [];
/** What the runs of a test said on the desktop. */
let notified: string[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-"));
});
afterEach(async () => {
  await agent?.stop();
  agent = undefined;
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
  pids = [];
  notified = [];
  rmSync(dir, { recursive: true, force: true });
});

/** A machine on Towerline's folder `dir`, whose stop signals the test sends with `signal`. */
function machine(change: Partial<System> = {}) {
  const handlers = new Set<(signal: StopSignal) => void>();
  const sys: System = {
    ...realSystem(),
    // A background run in this process: it leaves the tests where they are.
    enter: () => {},
    // The background runs the tests start show nothing on the desktop either.
    env: { ...process.env, TOWERLINE_HOME: dir, TOWERLINE_JOB: "", TOWERLINE_NOTIFY: "0" },
    notify: async (title, text) => {
      notified.push(`${title}: ${text}`);
    },
    cwd: dir,
    self: [process.execPath, main],
    freeBytes: () => MIN_FREE_BYTES * 10,
    onSignal(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    ...change,
  };
  return { sys, signal: (s: StopSignal) => [...handlers].forEach((h) => h(s)) };
}

/** Runs `towerline run args`, with what it said. */
async function towerline(sys: System, ...args: string[]) {
  const said = { out: "", err: "" };
  const code = await cli(["run", ...args], { out: (t) => (said.out += t), err: (t) => (said.err += t) }, sys);
  return { code, ...said };
}

/** Takes the only slot, as another run would: hold it until `release`. */
async function holdSlot(locks?: string[]) {
  const abort = new AbortController();
  const res = await fetch("http://towerline/v1/jobs", {
    unix: paths(dir).socket,
    method: "POST",
    body: JSON.stringify({ project: "web", name: "e2e", command: ["x"], ...(locks === undefined ? {} : { locks }) }),
    signal: abort.signal,
  });
  const stream = events(res);
  const queued = (await stream.next()).value as Extract<Event, { event: "queued" }>;
  await stream.next();
  return {
    id: queued.job.id,
    release: () =>
      new AgentClient(paths(dir).socket).request("POST", `/v1/jobs/${queued.job.id}/end`, {
        exitCode: 0,
        token: queued.token,
      }),
    hangUp: () => abort.abort(),
  };
}

describe("another's words", () => {
  it("are shown without what a terminal acts on, or what turns the text around them", () => {
    expect(printable("a\u001b[31mb\nc")).toBe("a?[31mb?c");
    expect(printable("a\u202eb\u2066c\u200fd\u061ce")).toBe("a?b?c?d?e");
    expect(printable("é 日本 👩‍💻")).toBe("é 日本 👩‍💻");
  });
});

describe("towerline run's arguments", () => {
  it("take the command after `--`, word for word, and the options before", () => {
    expect(parseRun(["--", "pnpm", "test", "--", "-x"])).toEqual({ command: ["pnpm", "test", "--", "-x"] });
    expect(parseRun(["--name", "e2e", "--weight", "2", "--project", "web", "--", "pnpm", "e2e"])).toEqual({
      name: "e2e",
      weight: 2,
      project: "web",
      command: ["pnpm", "e2e"],
    });
    expect(parseRun(["--log", "--name", "e2e", "--log", "--", "x"])).toEqual({
      log: true,
      name: "e2e",
      command: ["x"],
    });
  });

  it("refuse what isn't right, saying why", () => {
    expect(parseRun(["pnpm", "test"])).toContain("put the command after `--`");
    expect(parseRun(["--"])).toContain("no command after `--`");
    expect(parseRun(["--fast", "--", "x"])).toBe("unknown option `--fast`");
    expect(parseRun(["--name", "--", "x"])).toBe("`--name` needs a value");
    expect(parseRun(["--weight", "-1", "--", "x"])).toBe("`--weight` is a whole number, 0 or more");
    expect(parseRun(["--weight", "", "--", "x"])).toBe("`--weight` is a whole number, 0 or more");
    expect(parseRun(["--weight", "0", "--", "x"])).toMatchObject({ weight: 0 });
    expect(parseRun(["--weight", "--", "x"])).toBe("`--weight` needs a value");
    expect(parseRun(["--name"])).toContain("put the command after `--`");
    expect(parseRun(["--project", "--", "x"])).toBe("`--project` needs a value");
    expect(parseRun(["--name", "a", "b", "--", "x"])).toBe("unknown option `b`");
    expect(parseRun(["--commit", "main", "--", "x"])).toBe("`--commit` is a commit's hash");
    expect(parseRun(["--branch", " ", "--", "x"])).toBe("`--branch` is a branch's name");
    expect(parseRun(["--repo", "", "--", "x"])).toBe("`--repo` is a repository's URL");
    expect(parseRun(["--pr", "0", "--", "x"])).toBe("`--pr` is a pull request's number, or its page's URL");
    expect(parseRun(["--toString", "x", "--", "x"])).toBe("unknown option `--toString`");
    expect(parseRun(["--report", "--detach", "--", "x"])).toEqual({ report: true, detach: true, command: ["x"] });
    // As the agent says it of a watched branch's commit.
    expect(parseRun(["--on-remote", "--set", "ci"])).toMatchObject({ onRemote: true, set: "ci" });
    expect(parseRun(["--replace", "--", "x"])).toEqual({ replace: "queued", command: ["x"] });
    expect(parseRun(["--replace=running", "--", "x"])).toEqual({ replace: "running", command: ["x"] });
    expect(parseRun(["--replace=queued", "--", "x"])).toEqual({ replace: "queued", command: ["x"] });
    expect(parseRun(["--replace=all", "--", "x"])).toBe("`--replace` is `--replace` or `--replace=running`");
    // Locks: more than once, sorted, each once.
    expect(parseRun(["--lock", "port:8787", "--lock", "web:db", "--lock", "port:8787", "--", "x"])).toEqual({
      locks: ["port:8787", "web:db"],
      command: ["x"],
    });
    expect(parseRun(["--lock", "a b", "--", "x"])).toMatch(/^`--lock`: a lock's name is 1 to 64 .* not `a b`$/);
    expect(parseRun(["--lock", "--", "x"])).toBe("`--lock` needs a value");
    const many = Array.from({ length: 17 }, (_, i) => ["--lock", `l${i}`]).flat();
    expect(parseRun([...many, "--", "x"])).toBe("a run names at most 16 locks");
  });

  it("take what the run is for: commit, branch, repository and pull request", () => {
    const sha = "4E3F386B6521138B8FF3E3FC20EBDF1810C007F7";
    expect(
      parseRun([
        "--commit",
        sha,
        "--branch",
        "refs/heads/fix/login",
        "--repo",
        "https://me:secret@github.com/acme/web.git",
        "--pr",
        "#12",
        "--",
        "x",
      ]),
    ).toEqual({
      commit: sha.toLowerCase(),
      branch: "fix/login",
      repo: "https://github.com/acme/web.git",
      pr: { number: 12, url: null },
      command: ["x"],
    });
    expect(parseRun(["--pr", "https://github.com/acme/web/pull/7/files", "--", "x"])).toMatchObject({
      pr: { number: 7, url: "https://github.com/acme/web/pull/7/files" },
    });
  });

  it("name the project after its git repository, or else its folder", () => {
    const repo = join(dir, "web");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, "packages", "api"), { recursive: true });
    expect(projectOf(join(repo, "packages", "api"))).toBe("web");
    expect(projectOf(dir)).toBe(dir.split("/").at(-1) as string);
    expect(projectOf("/")).toBe("/");
  });

  it("say who a job waits behind, and for how long, in a few words", () => {
    const a = { id: "1", project: "web", name: "e2e", state: "running" as const };
    const b = { ...a, project: "api", name: "unit", state: "queued" as const };
    expect(behind([a, b])).toBe("web › e2e (running), api › unit (waiting)");
    expect(behind([a, b, a, b, a])).toBe("web › e2e (running), api › unit (waiting), web › e2e (running) and 2 more");
    expect(behind([{ ...a, project: "x\u001b[2J", name: "a\nb\u009b" }])).toBe("x?[2J › a?b? (running)");
    expect(duration(45_000)).toBe("45 s");
    expect(duration(133_000)).toBe("2 min 13 s");
  });
});

describe("towerline run", () => {
  it("runs the command with its slot, silently, and exits with its code", async () => {
    agent = startAgent({ dir });
    const { sys } = machine();
    expect(await towerline(sys, "--", "sh", "-c", "exit 3")).toEqual({ code: 3, out: "", err: "" });
    expect(await towerline(sys, "--name", "ok", "--", "true")).toMatchObject({ code: 0, err: "" });
    expect(agent.queue.list()).toMatchObject([
      { project: dir.split("/").at(-1), name: "sh -c exit 3", state: "failed", exitCode: 3 },
      { name: "ok", state: "passed", exitCode: 0 },
    ]);
  });

  it("measures its command, and the agent keeps it: its average CPU from the system once it ended", async () => {
    agent = startAgent({ dir });
    // Its tree is read every 2 s: none of this short command, so no p95 and no peak.
    const { sys } = machine({ cores: 2, processes: async () => [] });
    const busy = "i=0; while [ $i -lt 20000 ]; do i=$((i+1)); done";
    expect((await towerline(sys, "--name", "busy", "--", "sh", "-c", busy)).code).toBe(0);
    const [job] = agent.queue.list();
    expect(job?.cpuAvg).toBeGreaterThan(0);
    expect(job?.cpuAvg).toBeLessThanOrEqual(1);
    expect([job?.cpuP95, job?.peakRss]).toEqual([undefined, undefined]);
  });

  it("gives the command the job it runs in and its target, and runs a nested run without waiting on itself", async () => {
    agent = startAgent({ dir });
    const { sys } = machine();
    const out = join(dir, "job");
    const nested = `printf %s "$TOWERLINE_JOB $TOWERLINE_TARGET" > ${shellWord(out)} && ${[process.execPath, main].map(shellWord).join(" ")} run -- true`;
    // Quoted: a checkout of Towerline's (a job's) is in a folder with a space (Application Support).
    // The target the agent gave it, never one the run inherited (a job of GitHub's running Towerline's own tests).
    const inherited = { ...sys, env: { ...sys.env, TOWERLINE_TARGET: "github" } };
    expect((await towerline(inherited, "--", "sh", "-c", nested)).code).toBe(0);
    expect(await Bun.file(out).text()).toBe(`${agent.queue.list()[0]?.id} local`);
    expect(agent.queue.list()).toHaveLength(1);
  });

  it("runs directly only in a job that runs still, not with a leftover TOWERLINE_JOB", async () => {
    agent = startAgent({ dir, slots: 2 });
    const held = await holdSlot();
    const { sys } = machine();
    const inJob = (id: string) => ({ ...sys, env: { ...sys.env, TOWERLINE_JOB: id } });
    expect((await towerline(inJob(held.id), "--", "sh", "-c", "exit 4")).code).toBe(4);
    expect(agent.queue.list()).toHaveLength(1);
    await held.release();
    // Its job has ended: this one waits its turn like any other.
    expect((await towerline(inJob(held.id), "--", "sh", "-c", "exit 4")).code).toBe(4);
    expect((await towerline(inJob("j-unknown"), "--", "true")).code).toBe(0);
    expect(agent.queue.list().map((j) => j.state)).toEqual(["passed", "failed", "passed"]);
  });

  it("runs in the job's slot, saying so, when the agent can't say whether the job runs", async () => {
    const { sys } = machine();
    const { code, err } = await towerline(
      { ...sys, env: { ...sys.env, TOWERLINE_JOB: "j1" } },
      "--",
      "sh",
      "-c",
      "exit 4",
    );
    expect(code).toBe(4);
    expect(err).toBe(
      "towerline run: couldn't ask the agent whether this job's slot is held: running it in that slot\n",
    );
  });

  it("finds a command with no PATH as the command would be found", async () => {
    agent = startAgent({ dir });
    const { sys } = machine();
    const { PATH: _, ...env } = sys.env;
    expect((await towerline({ ...sys, env }, "--", "sh", "-c", "exit 0")).code).toBe(0);
  });

  it("records what it runs for in a git repository: commit, branch, repository; the agent finds the pull request", async () => {
    const repo = join(dir, "web");
    mkdirSync(repo);
    const git = (...args: string[]) => {
      const done = Bun.spawnSync(["git", "-C", repo, ...args], { env: withoutGitEnv(process.env) });
      if (done.exitCode !== 0) throw new Error(done.stderr.toString());
      return done.stdout.toString().trim();
    };
    git("init", "-q", "-b", "fix/login");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "one");
    git("remote", "add", "origin", "https://me:secret@github.com/acme/web.git");
    const asked: string[] = [];
    const pullRequests = new PullRequests({
      hostOf: () => ({
        pullRequest: async (branch) => {
          asked.push(branch);
          return { number: 12, url: "https://github.com/acme/web/pull/12" };
        },
      }),
    });
    agent = startAgent({ dir, pullRequests });
    const { sys } = machine({ cwd: repo });
    expect((await towerline(sys, "--", "true")).code).toBe(0);
    const [job] = agent.queue.list();
    expect(job).toMatchObject({
      commit: git("rev-parse", "HEAD"),
      branch: "fix/login",
      repo: "https://github.com/acme/web.git",
      pr: { number: 12, url: "https://github.com/acme/web/pull/12" },
    });
    expect(asked).toEqual(["fix/login"]);
    // A commit the run names by its start is kept by its full id, which a code host takes.
    const full = git("rev-parse", "HEAD");
    expect((await towerline(sys, "--commit", full.slice(0, 7), "--", "true")).code).toBe(0);
    expect(agent.queue.list().at(-1)?.commit).toBe(full);
    // Whether it is pushed: on the remote its branch's run is for, as this repository last heard.
    expect(await isPushed(full, sys, "fix/login")).toBe(false);
    git("update-ref", "refs/remotes/upstream/main", full);
    expect(await isPushed(full, sys, "fix/login")).toBe(false);
    git("config", "branch.fix/login.remote", "upstream");
    expect(await isPushed(full, sys, "fix/login")).toBe(true);
    git("update-ref", "refs/remotes/origin/main", full);
    expect(await isPushed(full, sys)).toBe(true);
    git("config", "--unset", "branch.fix/login.remote");
    // A branch the run names pushes to its own remote, whatever is checked out.
    git("remote", "add", "fork", "git@github.com:me/web.git");
    git("config", "branch.feature.remote", "fork");
    expect((await towerline(sys, "--branch", "feature", "--pr", "5", "--", "true")).code).toBe(0);
    expect(agent.queue.list()[2]).toMatchObject({ branch: "feature", repo: "git@github.com:me/web.git" });
    // A detached head has no branch; what the run says wins, and its pull request isn't looked for.
    git("checkout", "-q", "--detach");
    expect((await towerline(sys, "--pr", "3", "--", "true")).code).toBe(0);
    const detached = agent.queue.list()[3];
    expect(detached).not.toHaveProperty("branch");
    expect(detached?.pr).toEqual({ number: 3, url: "https://github.com/acme/web/pull/3" });
    expect(asked).toEqual(["fix/login"]);
    // A clean tree isn't dirty, nor one with a file git doesn't track; a change to a tracked file (staged too) is.
    expect(agent.queue.list()[0]).not.toHaveProperty("dirty");
    writeFileSync(join(repo, "a.txt"), "one");
    expect((await towerline(sys, "--", "true")).code).toBe(0);
    expect(agent.queue.list()[4]).not.toHaveProperty("dirty");
    git("add", "a.txt");
    expect((await towerline(sys, "--", "true")).code).toBe(0);
    expect(agent.queue.list()[5]).toMatchObject({ dirty: true });
  });

  it("says nothing of what it runs for outside a git repository, but what the run says", async () => {
    agent = startAgent({ dir, pullRequests: new PullRequests({ hostOf: () => undefined }) });
    const { sys } = machine();
    expect((await towerline(sys, "--branch", "main", "--pr", "4", "--", "true")).code).toBe(0);
    const [job] = agent.queue.list();
    expect(job).not.toHaveProperty("commit");
    expect(job).not.toHaveProperty("repo");
    expect(job).toMatchObject({ branch: "main", pr: { number: 4, url: null } });
  });

  it("replaces the older runs of its job and branch: one that waits leaves, one that runs is stopped", async () => {
    agent = startAgent({ dir, pullRequests: new PullRequests({ hostOf: () => undefined }) });
    const { sys } = machine();
    const refused = {
      code: 2,
      out: "",
      err: "towerline run: `--replace` replaces the older runs of the job's branch in its repository: run it on a branch of a repository with a remote, or say `--branch` and `--repo`\n",
    };
    expect(await towerline(sys, "--replace", "--", "true")).toEqual(refused);
    // A branch without a repository is refused too.
    expect(await towerline(sys, "--replace", "--branch", "b", "--", "true")).toEqual(refused);
    expect(agent.queue.list()).toEqual([]);
    // Waiting: it leaves, saying which run replaced it.
    const held = await holdSlot();
    const said = { out: "", err: "" };
    const io = { out: (t: string) => (said.out += t), err: (t: string) => (said.err += t) };
    const older = cli(
      ["run", "--branch", "b", "--repo", "https://github.com/acme/web.git", "--name", "check", "--", "true"],
      io,
      sys,
    );
    await until(() => said.err.includes("waiting"));
    const newer = cli(
      [
        "run",
        "--branch",
        "b",
        "--repo",
        "https://github.com/acme/web.git",
        "--name",
        "check",
        "--replace",
        "--",
        "true",
      ],
      { out() {}, err() {} },
      sys,
    );
    expect(await older).toBe(143);
    const replacer = agent.queue.list().find((j) => j.state === "queued" && j.name === "check") as Job;
    expect(said.err).toContain(`towerline run: replaced while it waited by a newer run of this job (${replacer.id})\n`);
    await held.release();
    expect(await newer).toBe(0);
    // Running: it is stopped, and says why.
    const running = { out: "", err: "" };
    const slow = cli(
      [
        "run",
        "--branch",
        "b",
        "--repo",
        "https://github.com/acme/web.git",
        "--name",
        "check",
        "--",
        "sh",
        "-c",
        `touch ${join(dir, "slow")}; exec sleep 300`,
      ],
      { out: (t) => (running.out += t), err: (t) => (running.err += t) },
      sys,
    );
    await until(() => existsSync(join(dir, "slow")));
    const fresh = cli(
      [
        "run",
        "--branch",
        "b",
        "--repo",
        "https://github.com/acme/web.git",
        "--name",
        "check",
        "--replace=running",
        "--",
        "true",
      ],
      { out() {}, err() {} },
      sys,
    );
    expect(await slow).toBe(143);
    expect(running.err).toMatch(/towerline run: replaced by a newer run of this job \(\w+\): stopping the command\n/);
    expect(await fresh).toBe(0);
    const replaced = agent.queue.list().filter((j) => j.replacedBy !== undefined);
    expect(replaced.map((j) => j.state)).toEqual(["canceled", "canceled"]);
  });

  it("says it waits, behind whom, and how long it waited", async () => {
    agent = startAgent({ dir });
    const held = await holdSlot();
    const { sys } = machine();
    const said = { out: "", err: "" };
    const running = cli(["run", "--", "true"], { out: (t) => (said.out += t), err: (t) => (said.err += t) }, sys);
    await until(() => said.err.includes("waiting"));
    expect(said.err).toBe("towerline run: waiting for a slot, behind web › e2e (running)\n");
    await held.release();
    expect(await running).toBe(0);
    expect(said.err).toMatch(/got a slot after \d+ s\n$/);
  });

  it("waits for a lock a running job holds, saying which and behind whom, though a slot is free", async () => {
    agent = startAgent({ dir, slots: 2 });
    const held = await holdSlot(["web:db"]);
    const { sys } = machine();
    const said = { out: "", err: "" };
    const io = { out: (t: string) => (said.out += t), err: (t: string) => (said.err += t) };
    const running = cli(["run", "--lock", "web:db", "--", "true"], io, sys);
    await until(() => said.err.includes("waiting"));
    expect(said.err).toBe("towerline run: waiting for the lock `web:db`, behind web › e2e (running)\n");
    // Another lock, or none, runs meanwhile.
    expect((await towerline(sys, "--lock", "port:8787", "--", "true")).code).toBe(0);
    await held.release();
    expect(await running).toBe(0);
    expect(agent.queue.list().map((j) => [j.locks, j.state])).toEqual([
      [["web:db"], "passed"],
      [["web:db"], "passed"],
      [["port:8787"], "passed"],
    ]);
  });

  it("runs nested in its job's slot only with locks its job holds", async () => {
    agent = startAgent({ dir });
    const held = await holdSlot(["web:db"]);
    const { sys } = machine();
    const inJob = { ...sys, env: { ...sys.env, TOWERLINE_JOB: held.id } };
    expect((await towerline(inJob, "--lock", "web:db", "--", "true")).code).toBe(0);
    expect(await towerline(inJob, "--lock", "web:db", "--lock", "port:1", "--", "true")).toEqual({
      code: 2,
      out: "",
      err: "towerline run: it runs in its job's slot (web › e2e), which doesn't hold `port:1`: name it in that job's `--lock`\n",
    });
    await held.release();
    // An agent that can't say whether its job holds them: it doesn't run.
    await agent.stop();
    agent = undefined;
    expect(await towerline(inJob, "--lock", "web:db", "--", "true")).toEqual({
      code: 125,
      out: "",
      err: "towerline run: couldn't ask the agent whether this job holds the locks it names: not running it\n",
    });
  });

  it("leaves rather than run without the locks of one target only, when the agent drops those (one from before them)", async () => {
    agent = startAgent({ dir });
    const submit = agent.queue.submit.bind(agent.queue);
    agent.queue.submit = (request, listen) => {
      const { locksOn: _, ...old } = request;
      return submit(old, listen);
    };
    const { sys } = machine();
    const said = { out: "", err: "" };
    const io = { out: (t: string) => (said.out += t), err: (t: string) => (said.err += t) };
    const ran = join(dir, "ran");
    const options = { command: ["touch", ran], locks: ["a"], locksOn: { local: ["web:db"], github: ["quota"] } };
    expect(await runHere(options, io, sys, dir)).toBe(125);
    expect(said.err).toContain("doesn't know locks for one target only, and would run it without `web:db`: restart it");
    expect(existsSync(ran)).toBe(false);
    // Those of a target it doesn't go to are none of its own: it runs.
    expect(await runHere({ ...options, locksOn: { github: ["quota"] } }, io, sys, dir)).toBe(0);
    expect(existsSync(ran)).toBe(true);
  });

  it("leaves rather than run on any machine, when the agent drops the one it is for (one from before that)", async () => {
    agent = startAgent({ dir });
    const submit = agent.queue.submit.bind(agent.queue);
    agent.queue.submit = (request, listen) => {
      const { onMachine: _, ...old } = request;
      return submit({ ...old, targets: ["local"] }, listen);
    };
    const { sys } = machine();
    const said = { out: "", err: "" };
    const io = { out: (t: string) => (said.out += t), err: (t: string) => (said.err += t) };
    const ran = join(dir, "ran");
    const options = { command: ["touch", ran], on: "machine", onMachine: "phone" };
    expect(await runHere(options, io, sys, dir)).toBe(125);
    expect(said.err).toMatch(
      /doesn't know jobs for one machine, and would run it on any: restart it into this version /,
    );
    expect(existsSync(ran)).toBe(false);
  });

  it("leaves rather than run where its labels may be missing, when the agent drops them (one from before labels)", async () => {
    agent = startAgent({ dir });
    const submit = agent.queue.submit.bind(agent.queue);
    agent.queue.submit = (request, listen) => {
      const { labels: _, ...old } = request;
      return submit(old, listen);
    };
    const { sys } = machine();
    const said = { out: "", err: "" };
    const io = { out: (t: string) => (said.out += t), err: (t: string) => (said.err += t) };
    const ran = join(dir, "ran");
    expect(await runHere({ command: ["touch", ran], labels: ["chrome", "db"] }, io, sys, dir)).toBe(125);
    expect(said.err).toMatch(
      /doesn't know labels, and would run it on a machine without the labels `chrome`, `db`: restart it into this version /,
    );
    expect(existsSync(ran)).toBe(false);
    // Nor in a job's slot, when what this machine has can't be asked.
    await agent.stop();
    agent = undefined;
    said.err = "";
    const inJob = { ...sys, env: { ...sys.env, TOWERLINE_JOB: "j1" } };
    expect(await runHere({ command: ["touch", ran], labels: ["chrome"] }, io, inJob, dir)).toBe(125);
    expect(said.err).toBe(
      "towerline run: couldn't ask the agent whether this machine has the labels it needs: not running it\n",
    );
    expect(existsSync(ran)).toBe(false);
  });

  it("leaves rather than run without its locks, when the agent drops them (one from before locks)", async () => {
    agent = startAgent({ dir });
    const submit = agent.queue.submit.bind(agent.queue);
    agent.queue.submit = (request, listen) => {
      const { locks: _, ...old } = request;
      return submit(old, listen);
    };
    const { sys } = machine();
    const ran = join(dir, "ran");
    const { code, err } = await towerline(sys, "--lock", "web:db", "--", "touch", ran);
    expect(code).toBe(125);
    expect(err).toMatch(
      /^towerline run: the agent \(Towerline \S+\) doesn't know locks, and would run it without `web:db`: restart it into this version once nothing runs or waits \(`towerline agent restart`\)\n$/,
    );
    expect(existsSync(ran)).toBe(false);
    // Its job ends as its stream closes: canceled while it waits, or lost once it was given its slot.
    await until(() => agent?.queue.list("queued", "running").length === 0);
    expect(agent.queue.list()[0]?.state).toMatch(/^(canceled|lost)$/);
  });

  it("leaves the queue when it is asked to stop while it waits", async () => {
    agent = startAgent({ dir });
    await holdSlot();
    const { sys, signal } = machine();
    const said = { out: "", err: "" };
    const running = cli(["run", "--", "true"], { out: (t) => (said.out += t), err: (t) => (said.err += t) }, sys);
    await until(() => said.err.includes("waiting"));
    signal("SIGINT");
    expect(await running).toBe(130);
    expect(said.err).toContain("left the queue");
    await until(() => agent?.queue.list()[1]?.state === "canceled");
  });

  it("stops waiting when its job is canceled, as SIGTERM would stop it", async () => {
    agent = startAgent({ dir });
    await holdSlot();
    const { sys } = machine();
    const said = { out: "", err: "" };
    const running = cli(["run", "--", "true"], { out: (t) => (said.out += t), err: (t) => (said.err += t) }, sys);
    await until(() => said.err.includes("waiting"));
    await agent.queue.cancel(agent.queue.list("queued")[0]?.id as string);
    expect(await running).toBe(143);
    expect(said.err).toEndWith("towerline run: canceled while it waited (`towerline cancel`)\n");
  });

  it("stops its command, and what the command started, when its running job is canceled", async () => {
    agent = startAgent({ dir });
    const { sys } = machine();
    // The shell starts a sleep and waits on it: canceling must stop the sleep too, not leave it running.
    const pidFile = join(dir, "sleep.pid");
    const run = towerline(sys, "--", "sh", "-c", `sleep 300 & echo $! > ${pidFile}; wait`);
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n"));
    const sleep = Number(readFileSync(pidFile, "utf8"));
    pids.push(sleep);
    const job = agent.queue.list("running")[0] as Job;
    expect(await agent.queue.cancel(job.id)).toMatchObject({ state: "running" });
    const said = await run;
    expect(said.code).toBe(143);
    expect(said.err).toBe("towerline run: canceled (`towerline cancel`): stopping the command\n");
    expect(agent.queue.get(job.id)).toMatchObject({ state: "canceled", exitCode: null });
    await until(() => {
      try {
        process.kill(sleep, 0);
        return false;
      } catch {
        return true;
      }
    });
  });

  it("passes SIGTERM on to its command, but not SIGINT, which the terminal sends it already", async () => {
    agent = startAgent({ dir });
    const { sys, signal } = machine();
    // Each command says it runs by making a file: the signal is sent while it runs, not while the slot is handed out.
    const started = (name: string) => until(() => existsSync(join(dir, name)));
    const quick = towerline(sys, "--", "sh", "-c", `touch ${join(dir, "quick")}; sleep 0.3`);
    await started("quick");
    signal("SIGINT");
    expect((await quick).code).toBe(0);
    const slow = towerline(sys, "--", "sh", "-c", `touch ${join(dir, "slow")}; exec sleep 300`);
    await started("slow");
    signal("SIGTERM");
    expect((await slow).code).toBe(128 + 15);
    expect(agent.queue.list()[1]).toMatchObject({ state: "failed", exitCode: null });
  });

  it("hears stop signals from before its command starts: one may come as it does", async () => {
    agent = startAgent({ dir });
    let hears = 0;
    const heardBy: number[] = [];
    const real = realSystem();
    const { sys } = machine({
      onSignal: () => {
        hears++;
        return () => hears--;
      },
      spawn: (...args) => {
        heardBy.push(hears);
        if (args[0][0] === "false") throw new Error("permission denied");
        return real.spawn(...args);
      },
    });
    expect((await towerline(sys, "--", "true")).code).toBe(0);
    // Nor does it go on hearing them for a command that couldn't start.
    expect((await towerline(sys, "--", "false")).code).toBe(RUN_EXIT.cannotRun);
    expect(heardBy).toEqual([1, 1]);
    expect(hears).toBe(0);
  });

  it("refuses a command that isn't there, or arguments that aren't right, before queueing anything", async () => {
    agent = startAgent({ dir });
    const { sys } = machine();
    expect(await towerline(sys, "--", "no-such-command-xyz")).toMatchObject({
      code: RUN_EXIT.notFound,
      err: "towerline run: command not found: no-such-command-xyz\n",
    });
    expect((await towerline(sys, "--", "./missing.sh")).code).toBe(RUN_EXIT.notFound);
    writeFileSync(join(dir, "ci.sh"), "#!/bin/sh\nexit 0\n");
    expect(await towerline(sys, "--", "./ci.sh")).toMatchObject({
      code: RUN_EXIT.cannotRun,
      err: "towerline run: can't run `./ci.sh`: it isn't an executable file\n",
    });
    expect((await towerline(sys, "--", dir)).code).toBe(RUN_EXIT.cannotRun);
    chmodSync(join(dir, "ci.sh"), 0o755);
    expect((await towerline(sys, "--", "./ci.sh")).code).toBe(0);
    expect(await towerline(sys, "pnpm", "test")).toMatchObject({ code: 2, err: expect.stringContaining("after `--`") });
    // Only the one that could run was queued.
    expect(agent.queue.list().map((j) => j.name)).toEqual(["./ci.sh"]);
  });

  it("says why the agent refused the job", async () => {
    agent = startAgent({ dir });
    expect(await towerline(machine().sys, "--weight", "2", "--", "true")).toMatchObject({
      code: 2,
      err: "towerline run: no target it lists has room for a job of weight 2\n",
    });
  });

  it("won't start on a disk that is nearly full, nested or not", async () => {
    const { sys } = machine({ freeBytes: () => 300 * 1024 ** 2 });
    const refused = {
      code: RUN_EXIT.failed,
      err: `towerline run: only 300 MB free on the disk of ${dir}: free some space first (a full disk fails the run anyway)\n`,
    };
    expect(await towerline(sys, "--", "true")).toEqual({ ...refused, out: "" });
    expect(await towerline({ ...sys, env: { ...sys.env, TOWERLINE_JOB: "j1" } }, "--", "true")).toMatchObject(refused);
    const broken = machine({
      freeBytes: () => {
        throw new Error("ENOENT");
      },
    }).sys;
    expect(await towerline(broken, "--", "true")).toMatchObject({
      code: RUN_EXIT.failed,
      err: `towerline run: can't tell how much space is free on the disk of ${dir}: ENOENT\n`,
    });
  });

  it("checks the disk again once it has its slot, and gives the slot back without starting when it filled", async () => {
    agent = startAgent({ dir });
    let checks = 0;
    const { sys } = machine({ freeBytes: () => (++checks === 1 ? MIN_FREE_BYTES * 10 : 300 * 1024 ** 2) });
    const ran = join(dir, "ran");
    const { code, err } = await towerline(sys, "--", "sh", "-c", `touch ${ran}`);
    expect(code).toBe(RUN_EXIT.failed);
    expect(err).toContain("only 300 MB free");
    expect(existsSync(ran)).toBe(false);
    expect(agent.queue.list()[0]).toMatchObject({ state: "failed", exitCode: RUN_EXIT.failed });
  });

  it("says when the command can't be started", async () => {
    agent = startAgent({ dir });
    const { sys } = machine({
      spawn: () => {
        throw new Error("permission denied");
      },
    });
    expect(await towerline(sys, "--", "true")).toMatchObject({
      code: RUN_EXIT.cannotRun,
      err: "towerline run: couldn't start `true`: permission denied\n",
    });
    expect(agent.queue.list()[0]).toMatchObject({ state: "failed", exitCode: RUN_EXIT.cannotRun });
  });

  it("asks the next agent once when the one it waited on goes away", async () => {
    agent = startAgent({ dir });
    await holdSlot();
    const { sys } = machine();
    const said = { out: "", err: "" };
    const running = cli(["run", "--", "true"], { out: (t) => (said.out += t), err: (t) => (said.err += t) }, sys);
    await until(() => said.err.includes("waiting"));
    await agent.stop();
    agent = undefined;
    // Its stream ends: it starts an agent of its own (a real one) and gets the slot there.
    expect(await running).toBe(0);
    expect(said.err).toContain("the agent went away (its stream ended): asking again");
    const info = await new AgentClient(paths(dir).socket).info();
    pids.push(info?.pid as number);
  });

  it("waits for an agent that is there but doesn't answer once it had its place, and gives up on it before", async () => {
    const mute = (at: string) => Bun.serve({ unix: paths(at).socket, fetch: () => new Promise<Response>(() => {}) });
    const start = (at: string) => {
      const said = { out: "", err: "" };
      const { sys } = machine();
      const env = { ...sys.env, TOWERLINE_HOME: at };
      const io = { out: (t: string) => (said.out += t), err: (t: string) => (said.err += t) };
      return { said, running: cli(["run", "--", "true"], io, { ...sys, env }) };
    };
    // One that comes while it doesn't answer: a hook would be held.
    const other = join(dir, "other");
    mkdirSync(other, { mode: 0o700 });
    const never = mute(other);
    const fresh = start(other);

    agent = startAgent({ dir });
    await holdSlot();
    const had = start(dir);
    await until(() => had.said.err.includes("waiting"));
    await agent.stop();
    agent = undefined;
    const silent = mute(dir);
    await until(() => had.said.err.includes("is there but doesn't answer"));
    expect(had.said.err).toContain(`see \`${paths(dir).log}\`: waiting for it`);
    expect(await fresh.running).toBe(RUN_EXIT.failed);
    expect(fresh.said.err).toContain("no slot: the agent went away (the agent is there but doesn't answer");
    expect(fresh.said.err).not.toContain("waiting for it");
    never.stop(true);
    // Longer than the two tries it had before: still waiting. Then an agent answers, and it runs there.
    expect(had.said.err).not.toContain("no slot");
    silent.stop(true);
    rmSync(paths(dir).socket, { force: true });
    agent = startAgent({ dir });
    expect(await had.running).toBe(0);
    expect(agent.queue.list().map((job) => [job.name, job.state])).toContainEqual(["true", "passed"]);
  });

  it("says why macOS refuses a job its project's folder once an upgrade deleted the version it was started with", () => {
    const said = "fatal: Unable to read current working directory: Operation not permitted";
    expect(refusedText(said, "darwin", () => true)).toContain(
      `${said} (Towerline was upgraded while this job waited, and macOS no longer lets`,
    );
    // Its program is there, another error, another system: only what was said.
    expect(refusedText(said, "darwin")).toBe(said);
    expect(refusedText("fatal: bad object", "darwin", () => true)).toBe("fatal: bad object");
    expect(refusedText(said, "linux", () => true)).toBe(said);
  });

  it("waits for the next agent while the one there is leaving, then runs there", async () => {
    const leaving = startAgent({ dir, checkMs: 5 });
    agent = leaving;
    void leaving.left.then(async () => {
      await leaving.stop();
      agent = undefined;
    });
    const held = await holdSlot();
    await new AgentClient(paths(dir).socket).request("POST", "/v1/agent/stop", { restart: true });
    const { sys } = machine();
    const said = { out: "", err: "" };
    const running = cli(["run", "--", "true"], { out: (t) => (said.out += t), err: (t) => (said.err += t) }, sys);
    await until(() => said.err.includes("the agent is restarting: waiting for the next one"));
    await held.release();
    // The one there leaves once its job ended; the run starts the next (a real one), and runs there.
    expect(await running).toBe(0);
    expect(said.err.match(/restarting/g)).toHaveLength(1);
    const info = await new AgentClient(paths(dir).socket).info();
    expect(info?.pid).not.toBe(process.pid);
    pids.push(info?.pid as number);
  });

  it("leaves when it is asked to stop while it waits for the next agent", async () => {
    agent = startAgent({ dir });
    await holdSlot();
    await new AgentClient(paths(dir).socket).request("POST", "/v1/agent/stop");
    const { sys, signal } = machine();
    const said = { out: "", err: "" };
    const running = cli(["run", "--", "true"], { out: (t) => (said.out += t), err: (t) => (said.err += t) }, sys);
    await until(() => said.err.includes("restarting"));
    signal("SIGINT");
    expect(await running).toBe(130);
  });

  it("fails, saying so, when the agent can't be reached again and again", async () => {
    mkdirSync(dir, { recursive: true });
    // An agent that answers who it is, but cuts the connection of a job request without answering.
    let cuts = 0;
    const odd = Bun.listen({
      unix: paths(dir).socket,
      socket: {
        data(socket, data) {
          if (data.toString().startsWith("GET /v1/agent ")) {
            const body = JSON.stringify({
              api: 1,
              version: "0",
              pid: 1,
              startedAt: 0,
              slots: 1,
              running: 0,
              queued: 0,
            });
            socket.write(
              `HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`,
            );
          } else {
            cuts++;
            socket.end();
          }
        },
      },
    });
    try {
      const { sys } = machine();
      const { code, err } = await towerline(sys, "--", "true");
      expect(code).toBe(RUN_EXIT.failed);
      expect(err).toContain("towerline run: no slot");
      // Tried a few times (fetch may itself retry a connection cut this way), then given up.
      expect(cuts).toBeGreaterThanOrEqual(3);
    } finally {
      odd.stop(true);
    }
  });

  it("leaves when it is asked to stop while the agent starts, even when that fails", async () => {
    // A program that starts, but never serves: the run waits for it, then gives up.
    const { sys, signal } = machine({ self: ["/usr/bin/true"] });
    const said = { out: "", err: "" };
    const running = cli(["run", "--", "true"], { out: (t) => (said.out += t), err: (t) => (said.err += t) }, sys);
    // Its log is opened as it starts.
    await until(() => existsSync(paths(dir).log));
    signal("SIGINT");
    expect(await running).toBe(130);
    expect(said.err).toBe("towerline run: left the queue\n");
  });

  it("fails, saying so, when no agent can be had", async () => {
    const { sys } = machine({ self: [join(dir, "missing")] });
    const { code, err } = await towerline(sys, "--", "true");
    expect(code).toBe(RUN_EXIT.failed);
    expect(err).toContain("asking again");
    expect(err).toContain("towerline run: no slot: the agent went away (couldn't start the agent");
  });

  it("still exits with the command's code when it can't report the end", async () => {
    agent = startAgent({ dir });
    const { sys } = machine();
    const running = towerline(sys, "--", "sh", "-c", "sleep 0.3; exit 5");
    await until(() => agent?.queue.list()[0]?.state === "running");
    await agent.stop();
    agent = undefined;
    const { code, err } = await running;
    expect(code).toBe(5);
    expect(err).toContain("couldn't tell the agent how it ended");
  });
});

describe("towerline run --log", () => {
  /**
   * A machine whose outputs this test reads: `terminals` are the ones that are terminals, and `same` says whether
   * both go to one place.
   */
  function logged(terminals: string[] = [], same = false) {
    const said: Record<string, Uint8Array[]> = { stdout: [], stderr: [] };
    const { sys } = machine({
      terminal: (output) => terminals.includes(output),
      sameOutputs: () => same,
      write: async (output, bytes) => void said[output]?.push(bytes),
    });
    const text = (output: string) => new TextDecoder().decode(Buffer.concat(said[output] ?? []));
    return { sys, text };
  }

  it("passes the output on as it is, keeps it as the job's log, and `logs` shows it", async () => {
    agent = startAgent({ dir });
    const { sys, text } = logged();
    const command = "echo out; echo err >&2; printf '\\303'; printf '\\251\\n'; exit 3";
    expect(await towerline(sys, "--log", "--", "sh", "-c", command)).toEqual({ code: 3, out: "", err: "" });
    expect(text("stdout")).toBe("out\né\n");
    expect(text("stderr")).toBe("err\n");
    const job = agent.queue.list()[0] as Job;
    expect(job.log).toBe(join(paths(dir).logs, `${job.id}.log`));
    // Both outputs, each in its order; where one comes between the other's writes is up to the system (even between
    // the two bytes of `é`, written apart).
    const log = readFileSync(job.log as string);
    const err = log.indexOf("err\n");
    expect(err).toBeGreaterThanOrEqual(0);
    expect(Buffer.concat([log.subarray(0, err), log.subarray(err + 4)])).toEqual(Buffer.from("out\né\n"));
    const shown = { out: "", err: "" };
    const io = { out: (t: string) => (shown.out += t), err: (t: string) => (shown.err += t) };
    expect(await cli(["logs", job.id], io, sys)).toBe(0);
    expect(shown.out).toContain("out\n");
  });

  it("keeps the order of two outputs that go to one place, through one pipe", async () => {
    agent = startAgent({ dir });
    const { sys, text } = logged([], true);
    const command = "for i in 1 2 3; do echo out$i; echo err$i >&2; done; echo x > /dev/stderr";
    expect((await towerline(sys, "--log", "--", "sh", "-c", command)).code).toBe(0);
    const all = "out1\nerr1\nout2\nerr2\nout3\nerr3\nx\n";
    expect(text("stdout")).toBe(all);
    expect(readFileSync(agent.queue.list()[0]?.log as string, "utf8")).toBe(all);
  });

  it("passes on all the command wrote, however slowly it is read, after the command ended", async () => {
    agent = startAgent({ dir });
    let passed = 0;
    let first = true;
    const { sys } = machine({
      terminal: () => false,
      sameOutputs: () => false,
      write: async (_output, bytes) => {
        // A reader that doesn't read for a while (`| less`, not scrolled), past the wait for what was left running.
        if (first) await Bun.sleep(2500);
        first = false;
        passed += bytes.length;
      },
    });
    // Less than a pipe holds: the command has ended, with all of it written, before the reader reads.
    const size = 12_000;
    expect((await towerline(sys, "--log", "--", "sh", "-c", `head -c ${size} /dev/zero`)).code).toBe(0);
    expect(passed).toBe(size);
    expect(statSync(agent.queue.list()[0]?.log as string).size).toBe(size);
  });

  it("ends a canceled job soon, though no one reads what is left of its output", async () => {
    agent = startAgent({ dir });
    const { sys } = machine({
      terminal: () => false,
      sameOutputs: () => false,
      write: () => new Promise(() => {}),
    });
    const running = towerline(sys, "--log", "--", "yes");
    await until(() => agent?.queue.list()[0]?.state === "running");
    // Waited for, it would never end: what is left is never read.
    await agent.queue.cancel(agent.queue.list()[0]?.id as string);
    expect((await running).code).toBe(143);
    expect(agent.queue.list()[0]?.state).toBe("canceled");
  });

  it("serves without logs when its logs folder can't be used, and says so", async () => {
    writeFileSync(paths(dir).logs, "not a folder");
    agent = startAgent({ dir });
    const { sys } = logged();
    expect((await towerline(sys, "--", "sh", "-c", "exit 3")).code).toBe(3);
    const { code, err } = await towerline(sys, "--log", "--", "sh", "-c", "exit 4");
    expect(code).toBe(4);
    expect(err).toContain("the agent keeps no log");
  });

  it("stops passing on what no one reads any more, as a pipe would", async () => {
    agent = startAgent({ dir });
    const { sys } = machine({
      terminal: () => false,
      sameOutputs: () => false,
      write: async () => {
        throw Object.assign(new Error("EPIPE"), { code: "EPIPE" });
      },
    });
    const { code } = await towerline(sys, "--log", "--", "yes");
    expect(code).toBe(141);
  });

  it("leaves a terminal as it is, and says in the log that its output isn't there", async () => {
    agent = startAgent({ dir });
    const { sys, text } = logged(["stdout"]);
    expect((await towerline(sys, "--log", "--", "sh", "-c", "echo err >&2")).code).toBe(0);
    expect(text("stderr")).toBe("err\n");
    const log = readFileSync(agent.queue.list()[0]?.log as string, "utf8");
    expect(log).toBe(
      "[towerline] its stdout went to a terminal, which Towerline leaves as it is: not kept here\nerr\n",
    );
  });

  it("runs the command all the same when its log can't be made, saying why", async () => {
    agent = startAgent({ dir });
    rmSync(paths(dir).logs, { recursive: true, force: true });
    writeFileSync(paths(dir).logs, "not a folder");
    const { sys, text } = logged();
    const { code, err } = await towerline(sys, "--log", "--", "sh", "-c", "echo out; exit 2");
    expect(code).toBe(2);
    expect(err).toStartWith("towerline run: can't keep its log (");
    expect(text("stdout")).toBe("");
  });

  it("notes in the log a command that couldn't start, or a disk that filled", async () => {
    agent = startAgent({ dir });
    const { sys } = logged();
    const broken = {
      ...sys,
      spawn: () => {
        throw new Error("permission denied");
      },
    };
    expect((await towerline(broken, "--log", "--", "true")).code).toBe(RUN_EXIT.cannotRun);
    let checks = 0;
    const full = { ...sys, freeBytes: () => (++checks === 1 ? MIN_FREE_BYTES * 10 : 0) };
    expect((await towerline(full, "--log", "--", "true")).code).toBe(RUN_EXIT.failed);
    const [first, second] = agent.queue.list().map((j) => readFileSync(j.log as string, "utf8"));
    expect(first).toBe("[towerline] couldn't start `true`: permission denied\n");
    expect(second).toContain("only 0 MB free");
  });

  it("says when its log stopped early", async () => {
    agent = startAgent({ dir });
    const { sys } = logged();
    const big = `head -c ${51 * 1024 ** 2} /dev/zero`;
    const { code, err } = await towerline(sys, "--log", "--", "sh", "-c", big);
    expect(code).toBe(0);
    expect(err).toBe("towerline run: its log stopped early: it reached 50 MB\n");
  });

  it("keeps no log for a run in a job that runs still: its output is that job's", async () => {
    agent = startAgent({ dir, slots: 2 });
    const held = await holdSlot();
    const { sys, text } = logged();
    const inJob = { ...sys, env: { ...sys.env, TOWERLINE_JOB: held.id } };
    expect((await towerline(inJob, "--log", "--", "sh", "-c", "exit 4")).code).toBe(4);
    expect(text("stdout")).toBe("");
    expect(readdirSync(paths(dir).logs)).toEqual([]);
    await held.release();
  });

  it("runs without a log, saying so, with an agent from before `--log`", async () => {
    const socket = paths(dir).socket;
    const job = { id: "j1", project: "p", name: "n", command: ["true"], weight: 1, targets: ["local"] };
    const started = { ...job, state: "running", target: "local", createdAt: 1, startedAt: 1, endedAt: null };
    const old = Bun.serve({
      unix: socket,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/v1/agent") {
          return Response.json({
            api: 1,
            version: "0.1.0",
            pid: process.pid,
            startedAt: 1,
            slots: 1,
            running: 0,
            queued: 0,
          });
        }
        if (path === "/v1/jobs") {
          const lines = [
            { event: "queued", job: { ...started, state: "queued", log: null }, ahead: [], token: "t" },
            { event: "started", job: { ...started, exitCode: null, log: null } },
          ];
          return new Response(lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
        }
        return Response.json({ job: { ...started, state: "passed" } });
      },
    });
    try {
      const { sys, text } = logged();
      const { code, err } = await towerline(sys, "--log", "--", "sh", "-c", "echo hi; exit 4");
      expect(code).toBe(4);
      expect(err).toContain("towerline run: the agent keeps no log: it is from an older Towerline");
      expect(text("stdout")).toBe("");
    } finally {
      old.stop(true);
    }
  });
});

describe("towerline run --detach", () => {
  /** A git repository with one commit of `job.sh`, which says where it runs and with what. */
  function repository() {
    const repo = join(dir, "web");
    mkdirSync(repo);
    const git = (...args: string[]) => {
      const done = Bun.spawnSync(["git", "-C", repo, ...args], { env: withoutGitEnv(process.env) });
      if (done.exitCode !== 0) throw new Error(done.stderr.toString());
      return done.stdout.toString().trim();
    };
    git("init", "-q", "-b", "main");
    writeFileSync(
      join(repo, "job.sh"),
      '#!/bin/sh\necho "in $(pwd) foo=$FOO git=${GIT_DIR:-none} job=${TOWERLINE_JOB:+set} detached=${TOWERLINE_DETACHED:-none}"\nexit "${CODE:-0}"\n',
    );
    chmodSync(join(repo, "job.sh"), 0o755);
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "one");
    return { repo, git, sha: git("rev-parse", "HEAD") };
  }

  /** The same, with a linked worktree beside it (`fix`), and a set of jobs that take turns: `first`, then \`cat job.sh\`. */
  function linked(first: (repo: string, fix: string) => string) {
    const made = repository();
    const { repo, git } = made;
    const fix = join(dir, "fix");
    mkdirSync(join(repo, ".towerline"));
    const settings = `jobs:\n  a/first: { run: "${first(repo, fix)}" }\n  a/then: { run: cat job.sh }\nsets:\n  both: [a/first, a/then]\n`;
    writeFileSync(join(repo, ".towerline", "towerline.yml"), settings);
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "two");
    git("worktree", "add", "-q", "-b", "fix", fix);
    return { ...made, fix, sha: git("rev-parse", "HEAD") };
  }
  const both = async (commit: string) => {
    const jobs = () => agent?.queue.list().filter((job) => job.commit === commit) ?? [];
    await until("both jobs to end", () => jobs().filter((job) => job.endedAt !== null).length === 2);
    return jobs();
  };

  it("runs the rest of its jobs when the worktree it was started in is deleted meanwhile", async () => {
    agent = startAgent({ dir });
    const { repo, fix, sha } = linked((main, its) => `git -C ${main} worktree remove --force ${its}`);
    const { code } = await towerline(machine({ cwd: fix }).sys, "--detach", "--set", "both");
    expect(code).toBe(0);
    const [first, then] = await both(sha);
    expect(existsSync(fix)).toBe(false);
    expect(first).toMatchObject({ name: "a/first", state: "passed", project: "fix", branch: "fix" });
    expect(then).toMatchObject({ name: "a/then", state: "passed", project: "fix", branch: "fix" });
    expect(readFileSync(then?.log as string, "utf8")).toContain("in $(pwd)");
    // Its checkouts are the repository's, by its name: one set for all its worktrees, and what watches its branches
    // doesn't go with this one.
    const top = realpathSync(repo);
    expect((await towerline(machine({ cwd: repo }).sys, "--detach", "--name", "own", "--", "true")).code).toBe(0);
    await until("its own to end", () => agent?.queue.list().every((job) => job.endedAt !== null) === true);
    expect(repositories(paths(dir).checkouts)).toEqual([{ project: "web", root: top }]);
    expect(readdirSync(paths(dir).checkouts)).toEqual([basename(checkoutsOf("", "web", top))]);
  });

  it("fails the rest of them, saying why, when the repository itself is deleted", async () => {
    agent = startAgent({ dir });
    const { repo, fix, sha } = linked((main) => `rm -rf ${main}`);
    const top = realpathSync(repo);
    expect((await towerline(machine({ cwd: fix }).sys, "--detach", "--set", "both")).code).toBe(0);
    const [, then] = await both(sha);
    expect(then).toMatchObject({ name: "a/then", state: "failed" });
    const why = `its repository is gone (\`${top}\`): run it again from a folder that has its commit`;
    expect(readFileSync(then?.log as string, "utf8")).toContain(why);
  });

  it("says that the repository is gone of a job that is queued only once it is, too", async () => {
    agent = startAgent({ dir });
    const { repo, git } = repository();
    const step = (run: string) => `    runs-on: ubuntu-latest\n    steps: [{ run: '${run}' }]\n`;
    mkdirSync(join(repo, WORKFLOWS_DIR), { recursive: true });
    writeFileSync(
      join(repo, WORKFLOWS_DIR, "ci.yml"),
      `on: push\njobs:\n  a:\n${step(`rm -rf ${repo}`)}  b:\n    needs: a\n${step("true")}`,
    );
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "two");
    const sha = git("rev-parse", "HEAD");
    const { code } = await towerline(machine({ cwd: repo }).sys, "--detach", "--job", "ci/a", "--job", "ci/b");
    expect(code).toBe(0);
    const [first, then] = await both(sha);
    expect(first).toMatchObject({ name: "ci/a", state: "passed" });
    expect(then).toMatchObject({ name: "ci/b", state: "failed" });
    expect(readFileSync(then?.log as string, "utf8")).toContain("its repository is gone");
  });

  it("finds a program in a folder that `PATH` names from the one it was started in", async () => {
    agent = startAgent({ dir });
    const { repo, git } = repository();
    const app = join(repo, "packages", "app");
    mkdirSync(join(app, "bin"), { recursive: true });
    writeFileSync(join(app, "bin", "check-app"), "#!/bin/sh\npwd\n", { mode: 0o755 });
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "two");
    const env = { ...machine().sys.env, PATH: `bin:${process.env.PATH}` };
    const { code, out } = await towerline(machine({ cwd: app, env }).sys, "--detach", "--", "check-app");
    expect(code).toBe(0);
    const job = await ended(out.trim());
    expect(job).toMatchObject({ name: "check-app", state: "passed" });
    expect(readFileSync(job.log as string, "utf8")).toMatch(/\/checkouts\/web-[0-9a-f]+\/1\/packages\/app\n/);
  });

  async function ended(id: string): Promise<Job> {
    let job: Job | undefined;
    await until(() => {
      job = agent?.queue.get(id);
      return job !== undefined && job.state !== "queued" && job.state !== "running";
    });
    return job as Job;
  }

  it("queues the commit's job and returns its id; the command runs in a checkout of the commit, its log kept", async () => {
    agent = startAgent({ dir });
    const { repo, sha } = repository();
    writeFileSync(join(repo, "job.sh"), "#!/bin/sh\necho changed, not committed\n");
    const { sys } = machine({ cwd: repo, env: { ...machine().sys.env, FOO: "bar", GIT_DIR: join(repo, ".git") } });
    const { code, out, err } = await towerline(sys, "--detach", "--name", "check", "--", "./job.sh");
    expect(code).toBe(0);
    const id = out.trim();
    expect(err).toBe(
      `towerline run: queued web › check at ${sha.slice(0, 12)}: it runs in the background (\`towerline status ${id}\`, \`towerline logs ${id}\`)\n`,
    );
    const job = await ended(id);
    expect(job).toMatchObject({ state: "passed", commit: sha, branch: "main", name: "check" });
    // It ran the commit, not the change in the tree.
    expect(job).not.toHaveProperty("dirty");
    const log = readFileSync(job.log as string, "utf8");
    expect(log).toContain(`it runs in ${paths(dir).checkouts}/web-`);
    expect(log).toMatch(/in \S+\/checkouts\/web-[0-9a-f]+\/1 foo=bar git=none job=set detached=none\n/);
    expect(readFileSync(paths(dir).detachedLog, "utf8")).toContain(`towerline run: queued web › check as ${id}\n`);
  });

  it("ends the job failed with the command's code, in the background as in the foreground", async () => {
    agent = startAgent({ dir });
    const { repo } = repository();
    const { sys } = machine({ cwd: repo, env: { ...machine().sys.env, CODE: "3" } });
    const { code, out } = await towerline(sys, "--detach", "--", "./job.sh");
    expect(code).toBe(0);
    expect(await ended(out.trim())).toMatchObject({ state: "failed", exitCode: 3 });
  });

  it("refuses what it can't run in the background, before starting anything", async () => {
    agent = startAgent({ dir });
    const { repo } = repository();
    const outside = await towerline(machine().sys, "--detach", "--", "true");
    expect(outside).toMatchObject({ code: 2, err: expect.stringContaining("`--detach` runs a commit") });
    const { sys } = machine({ cwd: repo });
    const missing = "0123456789abcdef0123456789abcdef01234567";
    expect(await towerline(sys, "--detach", "--commit", missing, "--", "true")).toMatchObject({
      code: 2,
      err: `towerline run: no commit ${missing} in this repository\n`,
    });
    expect(await towerline(sys, "--detach", "--", "towerline-no-such-program")).toMatchObject({
      code: RUN_EXIT.notFound,
      err: "towerline run: command not found: towerline-no-such-program\n",
    });
    expect(agent.queue.list()).toEqual([]);
  });

  it("looks for a program given by its path in the commit's checkout, not the working tree", async () => {
    agent = startAgent({ dir });
    const { repo } = repository();
    const { sys } = machine({ cwd: repo });
    // Not in the working tree, nor in the commit: the job fails as the command would, saying so.
    const { code, out } = await towerline(sys, "--detach", "--", "./nope.sh");
    expect(code).toBe(0);
    const job = await ended(out.trim());
    expect(job).toMatchObject({ state: "failed", exitCode: RUN_EXIT.notFound });
    expect(readFileSync(job.log as string, "utf8")).toContain("command not found: ./nope.sh");
    // Deleted from the working tree, but the commit's: it runs.
    rmSync(join(repo, "job.sh"));
    const kept = await towerline(sys, "--detach", "--", "./job.sh");
    expect((await ended(kept.out.trim())).state).toBe("passed");
  });

  it("says why its background run didn't queue the job", async () => {
    agent = startAgent({ dir });
    const { repo } = repository();
    const { sys } = machine({ cwd: repo });
    expect(await towerline(sys, "--detach", "--weight", "5", "--", "./job.sh")).toMatchObject({
      code: 2,
      err: "towerline run: no target it lists has room for a job of weight 5\n",
    });
    const gone = await towerline({ ...sys, self: [join(dir, "no-such-towerline")] }, "--detach", "--", "./job.sh");
    expect(gone.code).toBe(RUN_EXIT.failed);
    expect(gone.err).toContain("towerline run: the background run didn't queue its job: it couldn't start");
  });

  it("as the background run: tells its starter the job is queued, or why it isn't, once, and logs what it says", async () => {
    agent = startAgent({ dir });
    const { repo } = repository();
    const ready = join(dir, "ready.json");
    const background = (env: Record<string, string>) =>
      machine({ cwd: repo, env: { ...machine().sys.env, [DETACHED_ENV]: ready, ...env } }).sys;
    const queued = await towerline(background({}), "--name", "check", "--", "./job.sh");
    expect(queued).toEqual({ code: 0, out: "", err: "" });
    expect(notified).toEqual([]);
    const told = JSON.parse(readFileSync(ready, "utf8"));
    expect(told).toEqual({ id: expect.any(String), title: "web › check" });
    const job = agent.queue.get(told.id) as Job;
    expect(job).toMatchObject({ state: "passed" });
    expect(readFileSync(job.log as string, "utf8")).toMatch(/in \S+\/checkouts\/web-\w+\/1 foo= git=none/);
    // One that doesn't pass is said on the desktop.
    rmSync(ready);
    expect((await towerline(background({ CODE: "4" }), "--name", "check", "--", "./job.sh")).code).toBe(4);
    const failed = JSON.parse(readFileSync(ready, "utf8")).id;
    expect(notified).toEqual([
      `Towerline: web › check failed (exit 4): towerline logs ${failed}; towerline rerun ${failed} runs it again`,
    ]);
    rmSync(ready);
    // Exit 143 of its own (a SIGTERM no one sent through Towerline): a failure, said.
    expect((await towerline(background({ CODE: "143" }), "--name", "check", "--", "./job.sh")).code).toBe(143);
    expect(notified[1]).toContain("web › check failed (exit 143)");
    // Canceled while it runs (by its user, or a newer run): no failure, nothing said.
    rmSync(ready);
    const stopped = towerline(
      background({}),
      "--name",
      "check",
      "--",
      "sh",
      "-c",
      `touch ${join(dir, "go")}; exec sleep 300`,
    );
    await until(() => existsSync(join(dir, "go")));
    const running = agent.queue.list().find((j) => j.state === "running") as Job;
    await agent.queue.cancel(running.id);
    expect((await stopped).code).toBe(143);
    expect(notified).toHaveLength(2);
    rmSync(ready);
    expect(await towerline(background({}), "--weight", "-1", "--", "./job.sh")).toMatchObject({ code: 2, err: "" });
    expect(notified).toHaveLength(2);
    expect(JSON.parse(readFileSync(ready, "utf8"))).toEqual({
      error: "`--weight` is a whole number, 0 or more",
      code: 2,
    });
    rmSync(ready);
    expect(await towerline(background({}), "--weight", "9", "--", "./job.sh")).toMatchObject({ code: 2 });
    expect(JSON.parse(readFileSync(ready, "utf8"))).toEqual({
      error: "no target it lists has room for a job of weight 9",
      code: 2,
    });
    const said = readFileSync(paths(dir).detachedLog, "utf8");
    expect(said).toMatch(/^\S+Z \[\d+\] towerline run: queued web › check as \w+\n/);
    expect(said).toContain("towerline run: `--weight` is a whole number, 0 or more\n");
    // A starter that gave up waiting, and a folder where its log can't be: nothing to tell, nowhere to say it.
    rmSync(ready);
    mkdirSync(ready);
    writeFileSync(join(dir, "elsewhere"), "");
    const lost = machine({
      cwd: repo,
      env: { ...machine().sys.env, TOWERLINE_HOME: join(dir, "elsewhere"), [DETACHED_ENV]: ready },
    }).sys;
    expect((await towerline(lost, "--weight", "-1", "--", "true")).code).toBe(2);
  });

  it("reports its status on its commit, when asked; refuses to when it can't", async () => {
    const posted: string[] = [];
    agent = startAgent({
      dir,
      pullRequests: new PullRequests({ hostOf: () => undefined }),
      hostOf: () => ({
        pullUrl: (n) => `u/${n}`,
        pullRequest: async () => undefined,
        hasStatus: async () => undefined,
        mayPush: async () => undefined,
        postStatus: async (commit, status) => {
          posted.push(`${commit.slice(0, 7)} ${status.context} ${status.state}`);
          return "posted";
        },
      }),
    });
    const { repo, git, sha } = repository();
    const { sys } = machine({ cwd: repo });
    expect(await towerline(sys, "--detach", "--report", "--", "./job.sh")).toMatchObject({
      code: 2,
      err: "towerline run: `--report` needs `--name`: the status is named after the job, for all to see\n",
    });
    expect(await towerline(sys, "--detach", "--report", "--name", "check", "--", "./job.sh")).toMatchObject({
      code: 2,
      err: expect.stringContaining("`--report` needs the commit and its repository"),
    });
    expect(await towerline(sys, "--report", "--name", "check", "--", "./job.sh")).toMatchObject({ code: 2 });
    git("remote", "add", "origin", "https://example.com/acme/web.git");
    expect(await towerline(sys, "--detach", "--report", "--name", "check", "--", "./job.sh")).toMatchObject({
      code: 2,
      err: "towerline run: `--report`: Towerline doesn't know the code host of https://example.com/acme/web.git\n",
    });
    git("remote", "set-url", "origin", "https://github.com/acme/web.git");
    const { code, out } = await towerline(sys, "--detach", "--report", "--name", "check", "--", "./job.sh");
    expect(code).toBe(0);
    expect(await ended(out.trim())).toMatchObject({ state: "passed", report: true });
    await until(() => posted.length === 3);
    expect(posted).toEqual([
      `${sha.slice(0, 7)} towerline/check pending`,
      `${sha.slice(0, 7)} towerline/check pending`,
      `${sha.slice(0, 7)} towerline/check success`,
    ]);
  });

  it("runs the command from the folder of the checkout it was run from, and marks the job as in the background", async () => {
    agent = startAgent({ dir });
    const { repo, git } = repository();
    mkdirSync(join(repo, "sub"));
    writeFileSync(join(repo, "sub", "here.sh"), '#!/bin/sh\necho "in $(pwd)"\n');
    chmodSync(join(repo, "sub", "here.sh"), 0o755);
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "two");
    const { sys } = machine({ cwd: join(repo, "sub") });
    const { code, out } = await towerline(sys, "--detach", "--", "./here.sh");
    expect(code).toBe(0);
    const job = await ended(out.trim());
    expect(job).toMatchObject({ state: "passed", background: true });
    expect(readFileSync(job.log as string, "utf8")).toMatch(/in \S+\/checkouts\/web-\w+\/1\/sub\n/);
    // A folder its commit doesn't have: the job fails, saying so.
    mkdirSync(join(repo, "new"));
    writeFileSync(join(repo, "new", "x.sh"), "#!/bin/sh\n");
    chmodSync(join(repo, "new", "x.sh"), 0o755);
    const missing = await towerline(machine({ cwd: join(repo, "new") }).sys, "--detach", "--", "./x.sh");
    const failed = await ended(missing.out.trim());
    expect(failed.state).toBe("failed");
    expect(readFileSync(failed.log as string, "utf8")).toContain(
      "its commit has no folder `new/`, where it was run from",
    );
  });

  it("fails the job, saying why, when its commit can't be checked out", async () => {
    agent = startAgent({ dir });
    const { repo } = repository();
    // Towerline's folder can't hold checkouts: a file where their folder goes.
    writeFileSync(paths(dir).checkouts, "");
    const { sys } = machine({ cwd: repo });
    const { code, out } = await towerline(sys, "--detach", "--", "./job.sh");
    expect(code).toBe(0);
    const job = await ended(out.trim());
    expect(job.state).toBe("failed");
    expect(readFileSync(job.log as string, "utf8")).toContain("couldn't make a checkout of its commit");
  });
});

describe("a run in the background", () => {
  it("tells the run that started it of its first job only, and keeps apart the jobs it queues together", () => {
    const ready = join(dir, "ready");
    const background = new Background(ready, dir);
    const job = (id: string, name: string) => ({ id, project: "web", name }) as Job;
    const [one, two] = [background.job(), background.job()];
    one.queued(job("a1", "ci/test (1)"));
    two.queued(job("b1", "ci/test (2)"));
    one.queued(job("a2", "ci/test (1)"));
    background.close();
    const said = readFileSync(paths(dir).detachedLog, "utf8");
    expect(said).toContain("towerline run: queued web › ci/test (1) as a1\n");
    expect(said).toContain("towerline run: queued again as a2, after the agent restarted (it was a1)\n");
    expect(said).toContain("towerline run: queued web › ci/test (2) as b1\n");
    expect(JSON.parse(readFileSync(ready, "utf8"))).toEqual({ id: "a1", title: "web › ci/test (1)" });
  });

  it("names, in the notice of a run of the project's jobs, the job it is told failed, and none when none did", async () => {
    const said: string[] = [];
    const sys = { ...realSystem(), notify: async (_: string, text: string) => void said.push(text) } as System;
    const job = (id: string, name: string) => ({ id, project: "web", name }) as Job;
    const background = new Background(join(dir, "ready"), dir);
    const [one, two] = [background.job(), background.job()];
    one.queued(job("a1", "ci/test (1)"));
    two.queued(job("b1", "ci/test (2)"));
    background.failed(one, 3);
    // With that job's own code: the run's may be another's (one canceled before it, in the run's order).
    await background.notify(143, sys, dir, "ci/test");
    expect(said).toEqual(["web › ci/test (1) failed (exit 3): towerline logs a1"]);
    const none = new Background(join(dir, "ready2"), dir);
    none.job().queued(job("c1", "ci/test (1)"));
    // Failed after an entry was queued, but by none of them (one the queue refused): said by the job's name.
    await none.notify(2, sys, dir, "ci/test");
    expect(said[1]).toBe(`ci/test failed (exit 2): ${paths(dir).detachedLog} says why`);
    // Canceled or replaced (SIGTERM), or left the queue (SIGINT): no failure, nothing said.
    await none.notify(143, sys, dir, "ci/test");
    await none.notify(130, sys, dir, "ci/test");
    expect(said).toHaveLength(2);
    background.close();
    none.close();
  });
});

describe("towerline run, as a process", () => {
  /** Starts `towerline run args` with its folder in `dir`, its input `stdin`. */
  function spawnRun(args: string[], stdin?: string) {
    return Bun.spawn([process.execPath, main, "run", ...args], {
      env: { ...process.env, TOWERLINE_HOME: dir, TOWERLINE_JOB: "" },
      stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
      stdout: "pipe",
      stderr: "pipe",
    });
  }

  afterEach(async () => {
    const info = await new AgentClient(paths(dir).socket).info();
    if (info !== undefined) pids.push(info.pid);
  });

  it("passes its input and output through, untouched, and exits with the command's code", async () => {
    const proc = spawnRun(["--", "sh", "-c", "cat; echo err >&2; exit 7"], "refs from git\n");
    expect(await new Response(proc.stdout).text()).toBe("refs from git\n");
    expect(await new Response(proc.stderr).text()).toBe("err\n");
    expect(await proc.exited).toBe(7);
  });

  it("with --log, keeps the output as it passes it on, and doesn't wait long for a process the command left running", async () => {
    const left = join(dir, "left");
    const proc = spawnRun([
      "--log",
      "--",
      "sh",
      "-c",
      `echo out > /dev/stdout; echo err > /dev/stderr; sleep 300 & echo $! > ${left}; exit 6`,
    ]);
    expect(await new Response(proc.stdout).text()).toBe("out\n");
    expect(await new Response(proc.stderr).text()).toBe("err\n");
    expect(await proc.exited).toBe(6);
    // It still runs, and holds the output open.
    process.kill(Number(readFileSync(left, "utf8")));
    const [log] = readdirSync(paths(dir).logs);
    expect(
      readFileSync(join(paths(dir).logs, log as string), "utf8")
        .split("\n")
        .sort(),
    ).toEqual(["", "err", "out"]);
  });

  it("waits for its command when it gets SIGINT alone, and passes SIGTERM on", async () => {
    // Each command says it runs by making a file: the signal is sent while it runs, not before.
    const started = (name: string) => until(() => existsSync(join(dir, name)));
    const done = join(dir, "done");
    const quiet = spawnRun(["--", "sh", "-c", `touch ${join(dir, "quiet")}; sleep 0.5; touch ${done}`]);
    await started("quiet");
    quiet.kill("SIGINT");
    expect(await quiet.exited).toBe(0);
    expect(existsSync(done)).toBe(true);
    const term = spawnRun(["--", "sh", "-c", `touch ${join(dir, "term")}; exec sleep 300`]);
    await started("term");
    term.kill("SIGTERM");
    expect(await term.exited).toBe(143);
  });
});
