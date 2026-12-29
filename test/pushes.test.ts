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
import { type Agent, type AgentOptions, startAgent } from "../src/agent.ts";
import { checkoutsOf, gitWith, REPOSITORY_FILE } from "../src/checkout.ts";
import { cli } from "../src/cli.ts";
import { AgentClient } from "../src/client.ts";
import { askPushed, pushTo, readRouter } from "../src/link.ts";
import type { MachinesView } from "../src/machines.ts";
import type { Job } from "../src/model.ts";
import { paths } from "../src/paths.ts";
import type { PushedJob } from "../src/pushed.ts";
import { cloneOf, isRemote, makeClone, type Push, Pushes, type PushesOptions, parsePush } from "../src/pushes.ts";
import { realSystem } from "../src/system.ts";
import type { LsPushed, LsView } from "../src/views.ts";
import { wait as waitFor } from "../src/wait.ts";
import { until } from "./until.ts";

const MAIN = join(import.meta.dir, "..", "src", "main.ts");
/** The repository's URL, which the router's git reads as the folder it is in here. */
const URL_HERE = "https://git.example/acme/web.git";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tl-push-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
  const who = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
  const { stdout, stderr, exitCode } = Bun.spawnSync(["git", ...who, ...args], { cwd, env: process.env });
  if (exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${stderr}`);
  return stdout.toString().trim();
}
/** A project with a set of two jobs, one after the other, its commit not on its remote yet. `one`: the first's step. */
function project(one = "git log --format=%s -1"): { repo: string; remote: string; commit: string } {
  const [repo, remote] = [join(root, "web"), join(root, "remote.git")];
  mkdirSync(join(repo, ".towerline", "workflows"), { recursive: true });
  writeFileSync(
    join(repo, ".towerline", "workflows", "ci.yml"),
    `on: push\njobs:\n  one: { runs-on: self-hosted, steps: [{ run: ${JSON.stringify(one)} }] }\n  two: { needs: one, runs-on: self-hosted, steps: [{ run: 'true' }] }\n`,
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
    router.take("laptop", "m1", of(made));
    const { set: _, ...one } = of(made, { job: "ci/one", report: false, replace: "running" });
    router.take("laptop", "m1", one);
    await Bun.sleep(100);
    expect([started.length, router.busy]).toEqual([0, true]);
    // `towerline wait` counts it as a run to come.
    expect([router.has(made.commit), router.has("0".repeat(40))]).toEqual([true, false]);
    arrive(made);
    await until("both to be started", () => !router.busy);
    expect(router.has(made.commit)).toBe(false);
    const [clone] = readdirSync(join(root, "pushed"));
    const cwd = join(root, "pushed", clone as string);
    expect(readdirSync(cwd)).toEqual([".git"]);
    const rest = ["--commit", made.commit, "--branch", "main", "--repo", made.remote, "--pushed-by", "m1"];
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
    router.take("laptop", "m1", of(made));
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
    late.take("laptop", "m1", of(made));
    await until("it to give up", () => !late.busy);
    expect(said.pop()).toEndWith("not run: its commit never reached its remote: the push didn't happen");
    late.take("laptop", "m1", of(made, { repo: join(root, "nowhere") }));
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
    stopped.take("laptop", "m1", of(made));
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
    refused.take("laptop", "m1", of(made));
    await until("it to be refused", () => !refused.busy);
    expect(said.pop()).toEndWith("not run: towerline run: no set `all`");
    expect(started).toEqual([]);
  });

  it("has its clone made by one at a time, however many need it at once, and by the next when one fails", async () => {
    const clone = cloneOf(join(root, "pushed"), "https://github.com/acme/web.git");
    const real = gitWith(process.env);
    let now = 0;
    let most = 0;
    let made = 0;
    const git = async (args: readonly string[], cwd: string) => {
      most = Math.max(most, ++now);
      try {
        await Bun.sleep(5);
        if (args[0] !== "init") return await real(args, cwd);
        return made++ === 0 ? { code: 1, out: "", err: "no space left" } : await real(args, cwd);
      } finally {
        now--;
      }
    };
    const makes = () => makeClone(clone, "https://github.com/acme/web.git", git);
    const three = [makes(), makes(), makes()];
    // One that comes as the first ends waits for the others too.
    const late = (three[0] as Promise<void>).catch(makes);
    const ended = await Promise.allSettled([...three, late]);
    expect(ended.map(({ status }) => status)).toEqual(["rejected", "fulfilled", "fulfilled", "fulfilled"]);
    expect([made, most]).toEqual([2, 1]);
    const { out } = await real(["config", "--get", "remote.origin.url"], clone);
    expect(out).toBe("https://github.com/acme/web.git");
  });

  it("has its commit again for a run from there, whose clone is gone", async () => {
    const own = gitWith(process.env);
    const NO_NETWORK = { code: 128, out: "", err: "fatal: no network" };
    const made = project();
    arrive(made);
    const router = pushes();
    await router.bring(made.remote, made.commit);
    const clone = cloneOf(join(root, "pushed"), made.remote);
    expect(git(clone, "cat-file", "-t", made.commit)).toBe("commit");
    // There already: a remote that doesn't answer keeps no run from being gone on with.
    const away = pushes({ git: async (args, cwd) => (args[0] === "fetch" ? NO_NETWORK : own(args, cwd)) });
    await away.bring(made.remote, made.commit);
    await expect(away.bring(made.remote, "a".repeat(40))).rejects.toThrow("no network");
    await expect(router.bring(made.remote, "a".repeat(40))).rejects.toThrow("aaaaaaaaaaaa isn't on");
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
    router.take("laptop", "m1", of(made));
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
    router.take("laptop", "m1", of(made));
    router.take("laptop", "m1", of(made, "other"));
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
      `#!/bin/sh\nif [ "$1" = fetch ]; then echo $$ > '${pid}.new'; mv '${pid}.new' '${pid}'; exec sleep 300; fi\nexec '${Bun.which("git")}' "$@"\n`,
      { mode: 0o755 },
    );
    const router = pushes(gitWith({ ...process.env, PATH: `${bin}:${process.env.PATH}` }));
    router.take("laptop", "m1", of(made));
    await until("git to hang", () => existsSync(pid));
    await router.stop();
    await until("it to be left", () => !router.busy);
    expect(said).toHaveLength(1);
    expect(said[0]).toEndWith(NOT_RUN);
    expect(() => process.kill(Number(readFileSync(pid, "utf8")), 0)).toThrow();
  });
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
  const { PATH, HOME, GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM } = process.env;
  const env = { PATH, HOME, GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM, TOWERLINE_TARGETS: "" };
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
  const two = (...may: string[]) => twoWith({}, ...may);
  async function twoWith(more: Partial<AgentOptions>, ...may: string[]): Promise<{ mac: Agent; laptop: Agent }> {
    const config = join(root, "gitconfig");
    writeFileSync(config, `[url "${join(root, "remote.git")}"]\n  insteadOf = ${URL_HERE}\n`);
    const mac = machine("mac", { env: { ...env, GIT_CONFIG_GLOBAL: config }, ...more });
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
      err: `towerline run: pushed to the router mac, which runs all at ${made.commit.slice(0, 12)} once that commit is on its remote (\`towerline ls\` shows how it goes)\n`,
    });
    expect(jobs(mac)).toEqual([]);
    arrive(made);
    await until("the router to run them", () => jobs(mac).filter((job) => job.endsWith("passed")).length === 2);
    expect(jobs(mac)).toEqual(["web ci/one passed", "web ci/two passed"]);
    expect(mac.queue.history(0)[0]).toMatchObject({ commit: made.commit, branch: "main", repo: URL_HERE });
    expect(readFileSync(mac.queue.history(0)[0]?.log as string, "utf8")).toContain("first\n");
    expect(jobs(laptop)).toEqual([]);
    // Its own dashboard shows them, with a page and a log each, which the router gives.
    const socket = new AgentClient(paths(home("laptop")).socket);
    const { url } = (await (await socket.request("POST", "/v1/dashboard")).json()) as { url: string };
    const { origin, hash } = new URL(url);
    const page = async (path: string) => {
      const res = await fetch(`${origin}${path}`, { headers: { authorization: `Bearer ${hash.slice(5)}` } });
      return res.text();
    };
    const first = mac.queue.history(0).find(({ name }) => name === "ci/one") as Job;
    await until("its dashboard to have them", async () => (await page("/api/runs")).includes(`#/pushed/${first.id}`));
    expect(await page("/api/runs")).toContain("Pushed from here <span>on the router mac</span>");
    expect(await page(`/api/pushed/${first.id}`)).toContain("Pushed from here, on the router mac");
    expect(await page(`/api/pushed/${first.id}/log`)).toContain("first\n");
    // Both say it may; the list's words too.
    expect((await list("mac")).machines.map((m) => m.mayPush)).toEqual([null, true]);
    expect((await list("laptop")).machines.map((m) => m.mayPush)).toEqual([null, true]);
    expect((await towerline("mac", root, "machines")).out).toMatch(/\nlaptop +connected, may push /);
    // So does what the runner's own agent heard of on a watched branch.
    const watched = await towerline("laptop", made.repo, "run", "--detach", "--on-remote", "--set", "all");
    expect(watched.err).toStartWith("towerline run: pushed to the router mac, which runs all at ");
    await until("the router to run them too", () => jobs(mac).filter((job) => job.endsWith("passed")).length === 4);
    // What its settings are to say otherwise is said here too: the router would say it to no one.
    writeFileSync(
      join(made.repo, ".towerline", "towerline.yml"),
      "defaults: { targets: [here] }\nsets: { all: [ci/one] }\n",
    );
    git(made.repo, "commit", "-qam", "here");
    const warned = (await towerline("laptop", made.repo, "run", "--detach", "--set", "all")).err.split("\n");
    expect(warned).toEqual([
      expect.stringContaining(
        "warning: .towerline/towerline.yml: `here` in `targets` stops working in a later version",
      ),
      expect.stringContaining("pushed to the router mac, which runs all at "),
      "",
    ]);
    // A mistake is said here, before anything is sent.
    const no = await towerline("laptop", made.repo, "run", "--detach", "--set", "none");
    expect(no.code).not.toBe(0);
    expect(no.err).not.toContain("router");
  });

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
  });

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
  });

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
  });

  /** What a laptop asks its router with its own key, whatever its CLI would. */
  const ask = async (name: string, path: string, body: unknown = {}) => {
    const router = readRouter(paths(home(name)).router) as NonNullable<ReturnType<typeof readRouter>>;
    const res = await askPushed(router, path, body, 5000);
    return [res.status, await res.text()] as const;
  };
  const NONE = [404, '{"error":"no such job"}'] as const;
  const hold = () => `echo started; until [ -e "${root}/go" ]; do sleep 0.02; done; echo done`;
  /** A job of the router's own, of the same project and repository, that runs and takes no slot. */
  const own = (mac: Agent) =>
    mac.queue.submit(
      { project: "web", name: "own", command: ["true"], weight: 0, targets: ["local"], repo: URL_HERE },
      () => {},
    );

  it("shows its machine how it goes there, with its log, and nothing of the router's other jobs", async () => {
    const made = project(hold());
    const { mac } = await two("--may-push");
    const laptop = (...args: string[]) => towerline("laptop", root, ...args);
    const lists = async (text: RegExp) =>
      until(`ls to say ${text}`, async () => {
        const { out } = await laptop("ls");
        return text.test(out) && out;
      });
    expect((await laptop("ls")).out).toBe("local: 0 of 1 slot in use\n  nothing runs or waits\n");
    await towerline("laptop", made.repo, "run", "--detach", "--set", "all");
    const sha = made.commit.slice(0, 12);
    await lists(
      new RegExp(
        `\npushed from here, on the router mac\n  waiting  web › all at ${sha}, until its remote has that commit, for `,
      ),
    );
    arrive(made);
    const other = own(mac).id;
    const out = await lists(
      /\n {2}running {2}web › ci\/one {2}\S+ {2}for .* on mac {2}main\n {2}to come {2}web › ci\/two {2}after ci\/one\n$/,
    );
    expect(out).not.toContain("own");
    // Its first job is queued a moment before the push itself waits no more.
    const text = await until("the push to wait no more", async () => {
      const { out } = await laptop("ls", "--json");
      return (JSON.parse(out) as LsView).pushed?.waiting.length === 0 && out;
    });
    expect(text).not.toContain(home("mac"));
    const { running, pushed } = JSON.parse(text) as LsView;
    expect(running).toBe(0);
    expect(pushed).toMatchObject({
      router: "mac",
      why: null,
      waiting: [],
      toCome: [{ name: "ci/two", after: ["ci/one"] }],
    });
    const [job, ...more] = (pushed as LsPushed).jobs;
    expect(more).toEqual([]);
    // These fields alone: where its log is, its command and its locks are the router's.
    expect(Object.keys(job as PushedJob).sort()).toEqual(
      "branch commit createdAt endedAt exitCode id log machine name pr project replacedBy repo report startedAt state target targets usualMs weight why".split(
        " ",
      ),
    );
    expect(job).toMatchObject({ commit: made.commit, branch: "main", log: true, state: "running", target: "local" });
    const id = (job as PushedJob).id;
    // The start of an id is looked for among its own alone: the router has two jobs that start so.
    expect(other[0]).toBe("j");
    const status = await laptop("status", "j");
    expect(status.out).toMatch(
      new RegExp(`^${id}  web › ci/one\nstate +running, for .*\nrouter +mac, which runs what is pushed from here\n`),
    );
    expect(status.out).toContain(`on the router: \`towerline logs ${id}\` shows it\n`);
    const said = JSON.parse((await laptop("status", id, "--json")).out);
    expect(said).toMatchObject({ router: "mac", job: { id, state: "running", command: [], log: null } });
    for (const command of ["status", "logs", "cancel", "files"]) {
      expect(await laptop(command, other)).toEqual({ code: 1, out: "", err: `towerline: no job \`${other}\`\n` });
    }
    const followed = laptop("logs", id, "--follow");
    await until("its log to have begun", async () => (await laptop("logs", id)).out.includes("started\n"));
    writeFileSync(join(root, "go"), "");
    const log = await followed;
    expect(log.code).toBe(0);
    expect(log.out).toMatch(/started\n[^]*done\n/);
    await lists(/\n {2}passed {2}web › ci\/two /);
    expect((await laptop("logs", id)).out).toBe(log.out);
    expect((await laptop("status", "j")).err).toContain("the router mac has several pushed from here that start so");
    expect(await laptop("files", id)).toMatchObject({ code: 1, err: expect.stringContaining("its files stay there") });
    // The router's own list says nothing of whose it is.
    expect((await towerline("mac", root, "ls", "--json")).out).not.toContain("pushed");
  });

  it("is heard by a router that runs no job itself, from its watched branches, on any code host", async () => {
    const made = project();
    writeFileSync(join(made.repo, ".towerline", "towerline.yml"), 'sets: { all: [ci/one] }\nwatch: { "*": all }\n');
    git(made.repo, "commit", "-q", "-a", "-m", "watched");
    arrive(made);
    const watching = { ...env, GIT_CONFIG_GLOBAL: join(root, "gitconfig"), TOWERLINE_HOME: home("mac") };
    const branches = { self: [process.execPath, MAIN], env: watching, everyMs: 50 };
    const { mac, laptop } = await twoWith({ branches });
    // Its clone knows that its remote has the commit, so another machine may be given it.
    git(made.repo, "config", `url.${made.remote}.insteadOf`, URL_HERE);
    git(made.repo, "fetch", "-q", "origin");
    await towerline("mac", root, "config", "set", "slots", "0");
    expect(await towerline("mac", made.repo, "run", "--detach", "--set", "all")).toMatchObject({ code: 0 });
    await until("its job to run on the laptop", () => jobs(mac).includes("web ci/one passed"));
    // No job ran on it, so it has no checkout, and knows the repository all the same.
    const folder = checkoutsOf(paths(home("mac")).checkouts, "web", realpathSync(made.repo));
    expect(readdirSync(folder)).toEqual([REPOSITORY_FILE]);
    await until("main to be watched", () => existsSync(paths(home("mac")).watched));
    git(root, "clone", "-q", made.remote, join(root, "elsewhere"));
    git(join(root, "elsewhere"), "commit", "-q", "--allow-empty", "-m", "merged");
    git(join(root, "elsewhere"), "push", "-q", "origin", "HEAD:main");
    const commit = git(join(root, "elsewhere"), "rev-parse", "HEAD");
    const heard = () => mac.queue.history(0).find((job) => job.commit === commit && job.state === "passed");
    const job = await until("the new commit's job to run", heard);
    expect(job).toMatchObject({ project: "web", name: "ci/one", branch: "main", repo: URL_HERE, target: "machine" });
    expect(job).not.toHaveProperty("report");
    await until("the laptop to have run both", () => jobs(laptop).length === 2);
    // Run again, it may go to the laptop too, though no branch here says that the remote has its commit.
    expect(await towerline("mac", root, "rerun", (job as Job).id)).toMatchObject({ code: 0 });
    await until("the laptop to have run it again", () => jobs(laptop).length === 3);
  });

  it("is stopped by the machine that pushed it", async () => {
    const made = project(hold());
    arrive(made);
    const { mac } = await two("--may-push");
    await towerline("laptop", made.repo, "run", "--detach", "--job", "ci/one");
    await until("it to run", () => jobs(mac).includes("web ci/one running"));
    const { id } = mac.queue.list("running")[0] as Job;
    // The router gives the next one to the laptop itself, which is its runner too, and the last one waits for a slot.
    await towerline("laptop", made.repo, "run", "--detach", "--job", "ci/one");
    await until("the laptop to run one", () => mac.queue.list("running").length === 2);
    await towerline("laptop", made.repo, "run", "--detach", "--job", "ci/one");
    const waits = await until("the other to wait", () => mac.queue.list("queued")[0]);
    const laptop = (...args: string[]) => towerline("laptop", root, ...args);
    expect(await laptop("logs", waits.id)).toMatchObject({
      code: 1,
      err: expect.stringContaining("it has no log yet"),
    });
    expect(await laptop("cancel", waits.id)).toMatchObject({ code: 0, out: `canceled ${waits.id} (it was waiting)\n` });
    expect(await laptop("cancel", id)).toMatchObject({ code: 0, out: `canceled ${id}\n` });
    expect(mac.queue.get(id)?.state).toBe("canceled");
    expect(await laptop("cancel", id)).toMatchObject({ code: 1, err: expect.stringContaining("towerline cancel: ") });
    // The laptop has one job of its own, which it runs for its router: a start that names both names neither.
    expect(await laptop("cancel", "j")).toEqual({
      ...{ code: 2, out: "" },
      err: "towerline: `j` starts a job's id here, and one's pushed from here to the router: give more of it\n",
    });
  });

  it("is waited for on the machine that pushed it, with the result of its jobs on the router", async () => {
    const made = project(hold());
    const { mac } = await two("--may-push");
    const wait = (cwd: string, ...args: string[]) => {
      const said = { out: "", err: "" };
      const sys = { ...realSystem(), env: { ...env, TOWERLINE_HOME: home("laptop") }, cwd, terminal: () => false };
      const io = { out: (t: string) => (said.out += t), err: (t: string) => (said.err += t) };
      return { said, code: waitFor(args, io, { ...sys, self: [process.execPath, MAIN] }, { askMs: 10, agentMs: 500 }) };
    };
    await towerline("laptop", made.repo, "run", "--detach", "--set", "all");
    // Its commit isn't on its remote yet: its jobs come.
    const first = wait(made.repo);
    await until("it to wait", () => first.said.err.includes("waiting for its first job"));
    arrive(made);
    await until("it to wait for the job", () => first.said.err.includes("waiting for ci/one"));
    writeFileSync(join(root, "go"), "");
    expect(await first.code).toBe(0);
    const at = made.commit.slice(0, 12);
    expect(first.said.out).toMatch(
      new RegExp(
        `^passed {4}web › ci/one {2}\\S+ in .+\npassed {4}web › ci/two {2}\\S+ in .+\n${at} passed: 2 jobs\n$`,
      ),
    );
    // One that fails, and one that never ran for it: from anywhere, by the commit's full id, as JSON too.
    const workflow = join(made.repo, ".towerline", "workflows", "ci.yml");
    writeFileSync(workflow, readFileSync(workflow, "utf8").replace(/run: ".*"/, 'run: "exit 3"'));
    git(made.repo, "commit", "-q", "-a", "-m", "broken");
    const broken = git(made.repo, "rev-parse", "HEAD");
    arrive(made);
    await towerline("laptop", made.repo, "run", "--detach", "--set", "all");
    const second = wait(made.repo);
    expect(await second.code).toBe(1);
    const { id } = mac.queue.history(0).find((job) => job.commit === broken) as Job;
    expect(second.said.out).toContain(`(exit 3): towerline logs ${id}\nnever ran web › ci/two  `);
    expect(second.said.err).toEndWith(
      `\`towerline rerun --failed --commit ${broken}\` on mac, in the repository, runs those that didn't pass again\n`,
    );
    const json = wait(root, "--json", "--commit", broken);
    expect(await json.code).toBe(1);
    expect(JSON.parse(json.said.out)).toMatchObject({
      ...{ result: "failed", why: null, router: "mac", neverRan: [{ project: "web", name: "ci/two" }] },
      jobs: [{ id, name: "ci/one", state: "failed", exitCode: 3 }],
    });
    // One that failed here counts too, and is run again here: the router's passed.
    git(made.repo, "checkout", "-q", made.commit);
    expect((await towerline("laptop", made.repo, "run", "--name", "own", "--", "false")).code).toBe(1);
    const mixed = wait(made.repo);
    expect(await mixed.code).toBe(1);
    expect(mixed.said.out).toEndWith(`${at} didn't pass: 1 of its 3 jobs didn't pass\n`);
    expect(mixed.said.err).toMatch(/`towerline rerun \S+` runs web › own again, which ran here\n$/);
    // The router goes away: that isn't a result.
    await mac.stop();
    agents = agents.filter((agent) => agent !== mac);
    const away = wait(made.repo);
    expect(await away.code).toBe(3);
    expect(away.said.err).toMatch(/^towerline wait: the router mac can't be asked \(.+\): waiting for it\n/);
    expect(away.said.err).toEndWith("the router mac can't be asked: how the jobs ended isn't known\n");
    const said = wait(made.repo, "--json");
    expect(await said.code).toBe(3);
    expect(JSON.parse(said.said.out)).toMatchObject({ result: "unknown", router: "mac" });
  });

  it("is no other machine's to ask about, nor one's that may not push, was removed, or may not run its project", async () => {
    const made = project();
    arrive(made);
    const { mac } = await two("--may-push");
    await towerline("laptop", made.repo, "run", "--detach", "--job", "ci/one");
    await until("it to have run", () => jobs(mac).includes("web ci/one passed"));
    const { id } = mac.queue.history(0)[0] as Job;
    expect((await ask("laptop", `/${id}`))[0]).toBe(200);
    const asks = ["", "/log", "/cancel"].map((what) => `/${id}${what}`);
    /** Joins the router as another machine. */
    const join = async (name: string, ...may: string[]) => {
      const added = await towerline("mac", root, "machines", "add", name, ...may);
      machine(name);
      await towerline(name, root, "join", (/ (tl_\S+)/.exec(added.out) as RegExpExecArray)[1] as string);
    };
    await join("tablet", "--may-push");
    await join("phone");
    for (const path of asks) {
      // As of a job there isn't: nothing tells it that there is one.
      expect(await ask("tablet", path)).toEqual(NONE);
      expect(await ask("tablet", path.replace(id, "j0"))).toEqual(NONE);
      expect(await ask("phone", path)).toEqual([404, '{"error":"no such path"}']);
    }
    expect(JSON.parse((await ask("tablet", ""))[1])).toEqual({ waiting: [], jobs: [], toCome: [] });
    // By the commit, too: its jobs and its run are the laptop's to hear of.
    const { commit } = made;
    const nothing = { now: expect.any(Number), jobs: [], runs: [], fetching: false };
    const ofCommit = async (name: string) => JSON.parse((await ask(name, "", { commit }))[1]);
    expect(await ofCommit("laptop")).toMatchObject({ jobs: [{ id }], runs: [{ planned: ["ci/one"], left: [] }] });
    expect(await ofCommit("tablet")).toEqual(nothing);
    expect((await ask("phone", "", { commit }))[0]).toBe(404);
    expect((await ask("laptop", "", { commit: 1 }))[0]).toBe(400);
    expect((await ask("phone", ""))[0]).toBe(404);
    expect(await ask("tablet", `/${id.slice(0, 3)}`)).toEqual(NONE);
    expect((await ask("laptop", `/${id}/log`, { from: -1 }))[0]).toBe(400);
    expect((await ask("laptop", `/${id}/end`))[0]).toBe(404);
    // One that may not push says nothing of it in its list.
    expect((await towerline("phone", root, "ls", "--json")).out).not.toContain("pushed");
    // Its name may change: it is the same machine.
    await towerline("mac", root, "machines", "rename", "laptop", "notebook");
    expect((await ask("laptop", `/${id}`))[0]).toBe(200);
    // Limited to another project, it hears nothing of this one any more.
    await towerline("mac", root, "machines", "limit", "notebook", "https://git.example/acme/other.git");
    for (const path of asks) expect(await ask("laptop", path)).toEqual(NONE);
    expect(await ofCommit("laptop")).toEqual(nothing);
    await towerline("mac", root, "machines", "limit", "notebook", "--off");
    expect((await ask("laptop", `/${id}`))[0]).toBe(200);
    // Removed, its key opens nothing; and another machine of its name isn't it.
    await towerline("mac", root, "machines", "remove", "notebook");
    await expect(ask("laptop", `/${id}`)).rejects.toThrow("it doesn't know this machine any more");
    await join("notebook", "--may-push");
    for (const path of asks) expect(await ask("notebook", path)).toEqual(NONE);
  });

  it("isn't known while its router is away, which is said, and the machine's own jobs are shown at once", async () => {
    const { mac, laptop } = await two("--may-push");
    await mac.stop();
    agents = [laptop];
    await until("the runner to notice", async () => (await list("laptop")).machines[0]?.connected === false);
    const why = /^pushed from here: the router mac can't be asked how it goes: not connected: .+$/m;
    expect((await towerline("laptop", root, "ls")).out).toMatch(why);
    const gone = await towerline("laptop", root, "status", "j1");
    expect(gone).toMatchObject({
      code: 1,
      err: expect.stringContaining("no job `j1` here, and the router mac can't be asked: not connected"),
    });
    // An agent that never reached it knows that it may, from before.
    await laptop.stop();
    agents = [machine("laptop")];
    const { out } = await towerline("laptop", root, "ls");
    expect(out).toStartWith("local: 0 of 1 slot in use\n  nothing runs or waits\npushed from here: the router ");
  });

  it("is said not to be known when its router is from before this, or answers something else", async () => {
    const { mac } = await two("--may-push");
    const real = globalThis.fetch;
    let there: (path: string) => Promise<Response> | Response = () => new Response();
    globalThis.fetch = ((url: string, init?: RequestInit) =>
      String(url).includes("/runner/v1/pushed")
        ? Promise.resolve(String(url).split("/pushed")[1] ?? "").then(there)
        : real(url, init)) as typeof fetch;
    try {
      const ls = async (answer: typeof there) => {
        there = answer;
        // An answer is used again for a moment.
        await Bun.sleep(1_600);
        return (await towerline("laptop", root, "ls")).out.split("\n").at(-2);
      };
      const id = "jmxm80a0000000000";
      const cant = "pushed from here: the router mac can't be asked how it goes: ";
      expect(await ls(() => Response.json({ error: "no such path" }, { status: 404 }))).toBe(
        `${cant}its Towerline is from before this: upgrade it`,
      );
      expect(await ls(() => Response.json({ jobs: [{ id }] }))).toBe(`${cant}it answered 200`);
      expect(await ls(() => new Response("busy", { status: 503 }))).toBe(`${cant}it answered 503`);
      expect(await ls(() => Promise.reject(new Error("the line broke")))).toStartWith(cant);
      const status = (answer: typeof there) => {
        there = answer;
        return towerline("laptop", root, "status", id);
      };
      expect((await status(() => Response.json({ job: { id } }))).err).toBe(
        `towerline: no job \`${id}\` here, and the router mac can't be asked: it answered 200\n`,
      );
      expect((await status(() => Response.json({ error: "no\u001b[2J" }, { status: 500 }))).err).toMatch(
        new RegExp(`^towerline: no job \`${id}\` here, and the router mac can't be asked: no\\S*\\n$`),
      );
      expect((await status(() => Response.json({ error: "no such path" }, { status: 404 }))).err).toBe(
        `towerline: no job \`${id}\`\n`,
      );
      // It runs on a cloud: the router has its log once it ends.
      const running = {
        ...{ id, project: "web", name: "ci/one", commit: null, branch: null, repo: null, pr: null, weight: 1 },
        ...{ report: true, targets: ["boat"], state: "running", target: "boat", machine: null, createdAt: 1 },
        ...{ startedAt: 2, endedAt: null, exitCode: null, why: null, replacedBy: null, log: true, usualMs: null },
      };
      there = (path) =>
        path.endsWith("/log")
          ? new Response("", { headers: { "x-log-from": "0", "x-log-next": "0" } })
          : path.endsWith("/cancel")
            ? Response.json({ error: "no\u001b[2J" }, { status: 409 })
            : Response.json({ job: running });
      expect(await towerline("laptop", root, "logs", id)).toEqual({
        ...{ code: 1, out: "" },
        err: "towerline logs: the router mac has nothing of its log yet (`--follow` waits for it)\n",
      });
      // One that always has more: what there was as it was asked is all that is printed.
      const job = there;
      const more = (path: string, init: ResponseInit = {}) => new Response(path, init);
      let asks = 0;
      there = (path) => (path.endsWith("/log") ? more("x", { headers: { "x-log-next": String(++asks) } }) : job(path));
      expect(await towerline("laptop", root, "logs", id)).toEqual({ code: 0, out: "x", err: "" });
      expect(asks).toBe(1);
      // Nor is one that says a whole part, and that the next is the same again.
      asks = 0;
      there = (path) => {
        if (!path.endsWith("/log")) return job(path);
        asks++;
        return more("x".repeat(256 * 1024), { headers: { "x-log-next": "0" } });
      };
      expect((await towerline("laptop", root, "logs", id)).out).toHaveLength(256 * 1024);
      expect(asks).toBe(1);
      // One that says far too much is read no further.
      there = (path) => (path.endsWith("/log") ? more("x".repeat(2 ** 20 + 1)) : job(path));
      expect(await towerline("laptop", root, "logs", id)).toEqual({
        ...{ code: 1, out: "" },
        err: "towerline logs: the router mac can't be asked: its answer is too long, or didn't come whole in time\n",
      });
      there = job;
      const { code, err } = await towerline("laptop", root, "cancel", id);
      expect(code).toBe(1);
      expect(err).toMatch(/^towerline cancel: no[^\u001b]*\n$/);
      expect((await towerline("laptop", root, "status", id)).out).toContain("reports ");
    } finally {
      globalThis.fetch = real;
    }
    expect(mac.queue.history(0)).toEqual([]);
  });
});
