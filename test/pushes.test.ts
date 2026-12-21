import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, type AgentOptions, startAgent } from "../src/agent.ts";
import { gitWith } from "../src/checkout.ts";
import { cli } from "../src/cli.ts";
import { pushTo, readRouter } from "../src/link.ts";
import type { MachinesView } from "../src/machines.ts";
import { paths } from "../src/paths.ts";
import { isRemote, type Push, Pushes, type PushesOptions, parsePush } from "../src/pushes.ts";
import { realSystem } from "../src/system.ts";

const MAIN = join(import.meta.dir, "..", "src", "main.ts");
/** The repository's URL, which the router's git reads as the folder it is in here. */
const URL_HERE = "https://git.example/acme/web.git";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tl-push-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function until<T>(what: string, ask: () => Promise<T | undefined | false> | T | undefined | false): Promise<T> {
  for (let i = 0; i < 1000; i++) {
    const said = await ask();
    if (said) return said;
    await Bun.sleep(10);
  }
  throw new Error(`never: ${what}`);
}
function git(cwd: string, ...args: string[]): string {
  const who = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
  const { stdout, stderr, exitCode } = Bun.spawnSync(["git", ...who, ...args], { cwd });
  if (exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${stderr}`);
  return stdout.toString().trim();
}
/** A project with a set of two jobs, one after the other, its commit not on its remote yet. */
function project(): { repo: string; remote: string; commit: string } {
  const [repo, remote] = [join(root, "web"), join(root, "remote.git")];
  mkdirSync(join(repo, ".towerline", "workflows"), { recursive: true });
  writeFileSync(
    join(repo, ".towerline", "workflows", "ci.yml"),
    "on: push\njobs:\n  one: { runs-on: self-hosted, steps: [{ run: git log --format=%s -1 }] }\n  two: { needs: one, runs-on: self-hosted, steps: [{ run: 'true' }] }\n",
  );
  writeFileSync(join(repo, ".towerline", "towerline.yml"), "sets: { all: [ci/one, ci/two] }\n");
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "first");
  git(repo, "remote", "add", "origin", URL_HERE);
  return { repo, remote, commit: git(repo, "rev-parse", "HEAD") };
}
const arrive = ({ repo, remote }: { repo: string; remote: string }) => git(repo, "push", "-q", remote, "main");

describe("what a push says", () => {
  const push = { project: "web", set: "all", commit: "a".repeat(40), repo: URL_HERE, report: true };

  it("is which of the project's jobs to run, for what, and nothing else", () => {
    expect(parsePush({ ...push, branch: "main", replace: "queued", command: ["rm"], env: { A: "b" } })).toEqual({
      ...push,
      branch: "main",
      replace: "queued",
    });
    const { set: _, ...job } = { ...push, job: "ci/check" };
    expect(parsePush(job)).toEqual(job);
    // A URL's credentials go no further.
    expect(parsePush({ ...push, repo: "https://me:t0ken@git.example/acme/web.git" })).toMatchObject({ repo: URL_HERE });
    const wrong: Record<string, unknown>[] = [
      { project: "--on" },
      { project: "a\nb" },
      { set: undefined },
      { job: "ci/check" },
      { set: "-x y" },
      { set: undefined, job: "check" },
      { commit: "abc1234" },
      { commit: "HEAD" },
      { branch: "--upload-pack=x" },
      { repo: "/home/me/web" },
      { report: "yes" },
      { replace: "all" },
    ];
    for (const change of wrong) expect([change, typeof parsePush({ ...push, ...change })]).toEqual([change, "string"]);
  });

  it("names a repository over https or ssh, never a folder or another of git's transports", () => {
    for (const repo of [URL_HERE, "ssh://git@git.example:22/a/b.git", "git@github.com:acme/web.git"])
      expect([repo, isRemote(repo)]).toEqual([repo, true]);
    for (const repo of [
      "http://git.example/a",
      "file:///etc",
      "../web",
      "ext::sh -c id",
      "ext::sh%20-c%20id",
      "git@host::x",
      "--upload-pack=x",
      "-o@host:x",
      "a@-oProxyCommand=x:y",
      "a@host:-x",
      "ssh://-oProxyCommand=x/y",
      "https://",
    ])
      expect([repo, isRemote(repo)]).toEqual([repo, false]);
  });
});

describe("a push the router took", () => {
  const started: { command: readonly string[]; cwd: string }[] = [];
  let said: string[];
  const pushes = (more: Partial<PushesOptions> = {}) =>
    new Pushes({
      folder: join(root, "pushed"),
      self: ["towerline"],
      env: process.env,
      git: gitWith(process.env),
      say: (line) => said.push(line),
      start: async (command, cwd) => {
        started.push({ command, cwd });
        return { code: 0, out: "j1\n", err: "" };
      },
      lookMs: 10,
      ...more,
    });
  beforeEach(() => {
    started.length = 0;
    said = [];
  });
  const of = ({ remote, commit }: { remote: string; commit: string }, more: Partial<Push> = {}): Push => ({
    project: "web",
    set: "all",
    commit,
    branch: "main",
    repo: remote,
    report: true,
    replace: "queued",
    ...more,
  });

  it("is run once its commit is on its remote, in a clone with no file, as a run of the router's own", async () => {
    const made = project();
    const router = pushes();
    router.take("laptop", of(made));
    const { set: _, ...one } = of(made, { job: "ci/one", report: false, replace: "running" });
    router.take("laptop", one);
    await Bun.sleep(100);
    expect([started.length, router.busy]).toEqual([0, true]);
    arrive(made);
    await until("both to be started", () => !router.busy);
    const [clone] = readdirSync(join(root, "pushed"));
    const cwd = join(root, "pushed", clone as string);
    expect(readdirSync(cwd)).toEqual([".git"]);
    const rest = ["--commit", made.commit, "--branch", "main", "--repo", made.remote];
    expect(started.map((s) => s.command.join(" ")).sort()).toEqual(
      [
        ["towerline run --detach --replace=running --project web --job ci/one", ...rest].join(" "),
        ["towerline run --detach --report --replace --project web --set all", ...rest].join(" "),
      ].sort(),
    );
    expect(started.every((s) => s.cwd === cwd)).toBe(true);
    expect(said).toContain(`web all at ${made.commit.slice(0, 12)}, pushed from laptop: queued (j1)`);
  });

  it("is run all the same when its remote couldn't be read for a moment, which is said once", async () => {
    const made = project();
    arrive(made);
    const own = gitWith(process.env);
    let fetches = 0;
    const router = pushes({
      git: async (args, cwd) =>
        args[0] === "fetch" && ++fetches <= 2 ? { code: 128, out: "", err: "fatal: no network" } : own(args, cwd),
    });
    router.take("laptop", of(made));
    await until("it to be over", () => !router.busy);
    const what = `web all at ${made.commit.slice(0, 12)}, pushed from laptop`;
    expect(said).toEqual([
      `${what}: \`git fetch\` failed: fatal: no network; trying again for 10 minutes`,
      `${what}: queued (j1)`,
    ]);
  });

  it("isn't run when its commit never comes, its remote can't be read, or the agent stops", async () => {
    const made = project();
    const late = pushes({ arrivesMs: 50 });
    late.take("laptop", of(made));
    await until("it to give up", () => !late.busy);
    expect(said.pop()).toEndWith("not run: its commit never reached its remote: the push didn't happen");
    late.take("laptop", of(made, { repo: join(root, "nowhere") }));
    await until("it to give up", () => !late.busy);
    expect(said.pop()).toContain("not run: `git fetch` failed: ");
    let looks = 0;
    const own = gitWith(process.env);
    const stopped = pushes({
      lookMs: 60_000,
      git: async (args, cwd) => {
        const ran = await own(args, cwd);
        if (args[0] === "cat-file") looks++;
        return ran;
      },
    });
    stopped.take("laptop", of(made));
    // It looked, by its branches and by its id, and waits a minute for the next look.
    await until("it to wait", () => looks === 2);
    await Bun.sleep(20);
    await stopped.stop();
    expect(stopped.busy).toBe(false);
    // Stopped, it looks no more: a commit that came just then would be run by an agent that leaves.
    expect(looks).toBe(2);
    expect(said.pop()).toEndWith("not run: the agent stopped before its jobs were queued");
    arrive(made);
    const refused = pushes({ start: async () => ({ code: 2, out: "", err: "towerline run: no set `all`\n" }) });
    refused.take("laptop", of(made));
    await until("it to be refused", () => !refused.busy);
    expect(said.pop()).toEndWith("not run: towerline run: no set `all`");
    expect(started).toEqual([]);
  });
});

describe("a push the router took, when a stopped agent was looking for its commit", () => {
  const said: string[] = [];
  const started: string[] = [];
  beforeEach(() => {
    said.length = 0;
    started.length = 0;
  });
  const pushes = (git: PushesOptions["git"]) =>
    new Pushes({
      folder: join(root, "pushed"),
      self: ["towerline"],
      env: process.env,
      git,
      say: (line) => said.push(line),
      start: async (command) => {
        started.push(command.join(" "));
        return { code: 0, out: "j1\n", err: "" };
      },
      lookMs: 10,
    });
  const of = ({ remote, commit }: { remote: string; commit: string }, set = "all"): Push => ({
    project: "web",
    set,
    commit,
    repo: remote,
    report: false,
  });
  const NOT_RUN = "not run: the agent stopped before its jobs were queued";

  it("isn't run, though that look found it", async () => {
    const made = project();
    arrive(made);
    const own = gitWith(process.env);
    let stopping: Promise<void> | undefined;
    const router: Pushes = pushes(async (args, cwd) => {
      const ran = await own(args, cwd);
      if (args[0] === "cat-file") stopping ??= router.stop();
      return ran;
    });
    router.take("laptop", of(made));
    await until("it to be over", () => !router.busy);
    await stopping;
    expect(started).toEqual([]);
    expect(said).toHaveLength(1);
    expect(said[0]).toEndWith(NOT_RUN);
  });

  it("isn't looked for by one that waited its turn in the same clone", async () => {
    const made = project();
    arrive(made);
    const own = gitWith(process.env);
    const gate = Promise.withResolvers<void>();
    let fetches = 0;
    const router = pushes(async (args, cwd) => {
      if (args[0] === "fetch" && ++fetches === 1) await gate.promise;
      return own(args, cwd);
    });
    router.take("laptop", of(made));
    router.take("laptop", of(made, "other"));
    await until("the first to look", () => fetches === 1);
    const stopping = router.stop();
    gate.resolve();
    await stopping;
    await until("both to be over", () => !router.busy);
    expect(fetches).toBe(1);
    expect(started).toEqual([]);
    expect(said.filter((line) => line.endsWith(NOT_RUN))).toHaveLength(2);
  });

  it("is left at once, with the git that hangs", async () => {
    const made = project();
    const [bin, pid] = [join(root, "bin"), join(root, "pid")];
    mkdirSync(bin);
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\nif [ "$1" = fetch ]; then echo $$ > '${pid}.new'; mv '${pid}.new' '${pid}'; exec sleep 30; fi\nexec '${Bun.which("git")}' "$@"\n`,
      { mode: 0o755 },
    );
    const router = pushes(gitWith({ ...process.env, PATH: `${bin}:${process.env.PATH}` }));
    router.take("laptop", of(made));
    await until("git to hang", () => existsSync(pid));
    await router.stop();
    await until("it to be left", () => !router.busy);
    expect(said).toHaveLength(1);
    expect(said[0]).toEndWith(NOT_RUN);
    expect(() => process.kill(Number(readFileSync(pid, "utf8")), 0)).toThrow();
  }, 30_000);
});

describe("a push from a runner", () => {
  let agents: Agent[];
  let errors: typeof console.error;
  beforeEach(() => {
    agents = [];
    errors = console.error;
    console.error = () => {};
  });
  afterEach(async () => {
    await Promise.all(agents.map((agent) => agent.stop()));
    console.error = errors;
  });
  const home = (name: string) => join(root, name);
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, TOWERLINE_TARGETS: "" };
  function machine(name: string, more: Partial<AgentOptions> = {}): Agent {
    const agent = startAgent({
      dir: home(name),
      network: { name, holdMs: 1000, retryMs: 10, listenAgainMs: 20 },
      checkMs: 10,
      self: [process.execPath, MAIN],
      env,
      pushTimes: { lookMs: 20 },
      ...more,
    });
    agents.push(agent);
    return agent;
  }
  async function towerline(name: string, cwd: string, ...args: string[]) {
    const said = { out: "", err: "" };
    const sys = {
      ...realSystem(),
      env: { ...env, TOWERLINE_HOME: home(name) },
      self: [process.execPath, MAIN],
      cwd,
      // Whoever runs the tests is asked nothing, and gets no service.
      terminal: () => false,
    };
    const code = await cli(args, { out: (t) => (said.out += t), err: (t) => (said.err += t) }, sys);
    return { code, ...said };
  }
  const list = async (name: string) =>
    JSON.parse((await towerline(name, root, "machines", "--json")).out) as MachinesView;
  /** A router called `mac` and a runner called `laptop`, connected. */
  async function two(...may: string[]): Promise<{ mac: Agent; laptop: Agent }> {
    const config = join(root, "gitconfig");
    writeFileSync(config, `[url "${join(root, "remote.git")}"]\n  insteadOf = ${URL_HERE}\n`);
    const mac = machine("mac", { env: { ...env, GIT_CONFIG_GLOBAL: config } });
    const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const address = `127.0.0.1:${free.port}`;
    await free.stop(true);
    await towerline("mac", root, "config", "set", "listen", address);
    const added = await towerline("mac", root, "machines", "add", "laptop", ...may);
    const code = (/ (tl_\S+)/.exec(added.out) as RegExpExecArray)[1] as string;
    const laptop = machine("laptop");
    expect((await towerline("laptop", root, "join", code)).code).toBe(0);
    await until("them to connect", async () => (await list("laptop")).machines[0]?.connected);
    return { mac, laptop };
  }
  const jobs = (agent: Agent) =>
    agent.queue.history(0).map(({ project, name, state }) => `${project} ${name} ${state}`);

  it("runs on its router, once its commit is there, when the router lets it", async () => {
    const made = project();
    const { mac, laptop } = await two("--may-push");
    const pushed = await towerline("laptop", made.repo, "run", "--detach", "--replace", "--set", "all");
    expect(pushed).toEqual({
      code: 0,
      out: "",
      err: `towerline run: pushed to the router mac, which runs all at ${made.commit.slice(0, 12)} once that commit is on its remote (\`towerline ls\` there shows it)\n`,
    });
    expect(jobs(mac)).toEqual([]);
    arrive(made);
    await until("the router to run them", () => jobs(mac).filter((job) => job.endsWith("passed")).length === 2);
    expect(jobs(mac)).toEqual(["web ci/one passed", "web ci/two passed"]);
    expect(mac.queue.history(0)[0]).toMatchObject({ commit: made.commit, branch: "main", repo: URL_HERE });
    expect(readFileSync(mac.queue.history(0)[0]?.log as string, "utf8")).toContain("first\n");
    expect(jobs(laptop)).toEqual([]);
    // Both say it may; the list's words too.
    expect((await list("mac")).machines.map((m) => m.mayPush)).toEqual([null, true]);
    expect((await list("laptop")).machines.map((m) => m.mayPush)).toEqual([null, true]);
    expect((await towerline("mac", root, "machines")).out).toMatch(/\nlaptop +connected, may push /);
    // A mistake is said here, before anything is sent.
    const no = await towerline("laptop", made.repo, "run", "--detach", "--set", "none");
    expect(no.code).not.toBe(0);
    expect(no.err).not.toContain("router");
  }, 30_000);

  it("runs on the runner itself without that permission, which no request of its own gets round", async () => {
    const made = project();
    arrive(made);
    const { mac, laptop } = await two();
    const own = await towerline("laptop", made.repo, "run", "--detach", "--set", "all");
    expect([own.code, own.err.includes("router")]).toEqual([0, false]);
    // Nor is it told of its router for a repository that could never go there.
    const folder = await towerline("laptop", made.repo, "run", "--detach", "--job", "ci/one", "--repo", made.repo);
    expect([folder.code, folder.err.includes("router")]).toEqual([0, false]);
    await until("it to run here", () => jobs(laptop).filter((job) => job.endsWith("passed")).length === 3);
    const router = readRouter(paths(home("laptop")).router) as NonNullable<ReturnType<typeof readRouter>>;
    const push: Push = { project: "web", set: "all", commit: made.commit, repo: URL_HERE, report: false };
    await expect(pushTo(router, push, AbortSignal.timeout(5000))).rejects.toThrow("no such path");
    await expect(pushTo({ ...router, key: "0".repeat(64) }, push, AbortSignal.timeout(5000))).rejects.toThrow(
      "no machine has this key",
    );
    expect(jobs(mac)).toEqual([]);
    expect((await list("laptop")).machines.map((m) => m.mayPush)).toEqual([null, false]);
    // One that can't be reached, or is too slow, is said as that.
    const nowhere = { ...router, address: "https://127.0.0.1:1" };
    await expect(pushTo(nowhere, push, AbortSignal.timeout(5000))).rejects.toThrow(/./);
    await expect(pushTo(router, push, AbortSignal.abort())).rejects.toThrow("it doesn't answer");
  }, 30_000);

  it("of a project that machine may not run is refused by its router, and runs on the runner", async () => {
    const made = project();
    arrive(made);
    const { mac, laptop } = await two("--may-push", "--only", "https://example.com/acme/other.git");
    const run = () => towerline("laptop", made.repo, "run", "--detach", "--replace", "--set", "all");
    const refused = await run();
    expect(refused.code).toBe(0);
    expect(refused.err).toContain(
      "queued here, not on the router: the router mac didn't take it: it runs only some projects for this machine",
    );
    await until("it to run here", () => jobs(laptop).filter((job) => job.endsWith("passed")).length === 2);
    // Nor does a request of its own get round it, whatever it calls the project.
    const router = readRouter(paths(home("laptop")).router) as NonNullable<ReturnType<typeof readRouter>>;
    const push: Push = { project: "other", set: "all", commit: made.commit, repo: URL_HERE, report: false };
    await expect(pushTo(router, push, AbortSignal.timeout(5000))).rejects.toThrow("runs only some projects");
    expect(jobs(mac)).toEqual([]);
    // Its own projects' pushes are taken.
    const limited = await towerline("mac", root, "machines", "limit", "laptop", URL_HERE);
    expect([limited.code, limited.err]).toEqual([
      0,
      expect.stringContaining("\n  It may push, so what it pushes of these runs here"),
    ]);
    expect((await run()).err).toContain("pushed to the router mac");
    await until("the router to run them", () => jobs(mac).filter((job) => job.endsWith("passed")).length === 2);
  }, 30_000);

  it("runs on the runner, saying why, when the router isn't there or won't take it; and what asks for more stays", async () => {
    const made = project();
    const { mac, laptop } = await two("--may-push");
    const run = (...args: string[]) => towerline("laptop", made.repo, "run", "--detach", "--set", "all", ...args);
    expect((await run("--repo", join(root, "web"))).err).toContain(
      "towerline run: queued here, not on the router: its repository's URL isn't an https or ssh one\n",
    );
    expect((await run("--lock", "db")).err).not.toContain("router");
    await mac.stop();
    agents = [laptop];
    await until("the runner to notice", async () => (await list("laptop")).machines[0]?.connected === false);
    const away = await run();
    expect([away.code, away.out.trim().length > 0]).toEqual([0, true]);
    expect(away.err).toContain("towerline run: queued here, not on the router: not connected to the router mac: ");
    await until("all three to run here", () => jobs(laptop).filter((job) => job.endsWith("passed")).length === 6);
  }, 60_000);
});
