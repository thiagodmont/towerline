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
import { checkoutsOf, gitWith, lease, REPOSITORY_FILE, repositories } from "../src/checkout.ts";
import { cli } from "../src/cli.ts";
import { AgentClient } from "../src/client.ts";
import { PullRequests } from "../src/codehost.ts";
import { changeConfig } from "../src/config.ts";
import { paths } from "../src/paths.ts";
import { readSettings, SETTINGS_FILE, watchedBy } from "../src/settings.ts";
import { realSystem } from "../src/system.ts";
import { headsKept, type Ran, readSeen, Watcher } from "../src/watch.ts";
import { gated } from "./gate.ts";
import { until } from "./until.ts";

const main = join(import.meta.dir, "..", "src", "main.ts");
const git = gitWith(process.env);

let dir: string;
let home: string;
let origin: string;
let root: string;
let elsewhere: string;
let agent: Agent | undefined;

const SETTINGS = `jobs:
  checks/x: { run: "echo checked$MY_BOAT_KEY > checked" }
sets:
  pre-push: [checks/x]
watch:
  main: pre-push
`;

/** Runs git in `at`, failing the test when git does. */
async function run(at: string, ...args: string[]): Promise<string> {
  const done = await git(["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], at);
  if (done.code !== 0) throw new Error(done.err);
  return done.out;
}

/** A commit in `at` with these files, pushed to origin's main: its id. */
async function push(at: string, files: Record<string, string>): Promise<string> {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(at, file, ".."), { recursive: true });
    writeFileSync(join(at, file), text);
  }
  await run(at, "add", "-A");
  await run(at, "commit", "-q", "--allow-empty", "-m", "c");
  await run(at, "push", "-q", "origin", "HEAD:main");
  return run(at, "rev-parse", "HEAD");
}

/** The repository's checkouts say what they are of, as a background run's leave them. */
function known(project = "web", at = root): void {
  const base = checkoutsOf(paths(home).checkouts, project, at);
  mkdirSync(base, { recursive: true });
  writeFileSync(join(base, REPOSITORY_FILE), JSON.stringify({ project, root: at }));
}

function watcher(
  start: (command: readonly string[], cwd: string) => Promise<Ran>,
  ran = new Set<string>(),
  gitFor: typeof git = git,
  env: Record<string, string | undefined> = process.env,
) {
  const said: string[] = [];
  const w = new Watcher({
    dir: home,
    self: ["towerline"],
    ranCommit: (commit, repo) => ran.has(`${commit} ${repo}`),
    env,
    say: (line) => said.push(line),
    git: gitFor,
    start,
  });
  return { w, said };
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tl-watch-"));
  home = join(dir, "home");
  origin = join(dir, "origin.git");
  root = join(dir, "web");
  elsewhere = join(dir, "elsewhere");
  // Towerline's folder is its user's alone, whatever the umask (one that lets the group write is common on Linux).
  mkdirSync(home, { mode: 0o700 });
  await run(dir, "init", "-q", "--bare", "-b", "main", origin);
  await run(dir, "clone", "-q", origin, root);
  await push(root, { [SETTINGS_FILE]: SETTINGS });
  await run(dir, "clone", "-q", origin, elsewhere);
});
afterEach(async () => {
  await agent?.stop();
  agent = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe("watch: in the settings", () => {
  const write = (text: string) => writeFileSync(join(root, SETTINGS_FILE), text);

  it("maps a branch to a set of sets:", () => {
    expect(readSettings(root)).toMatchObject({ watch: { main: "pre-push" } });
    write("jobs:\n  a/b: { run: x }\nsets:\n  pre-push: [a/b]\nwatch:\n");
    const none = readSettings(root);
    expect(typeof none).toBe("object");
    expect(none).not.toHaveProperty("watch");
  });

  it("takes git's branch names, as data, and only a set the settings have", () => {
    const sets = "jobs:\n  a/b: { run: x }\nsets:\n  p: [a/b]\n";
    for (const bad of ["main/", ".hidden", "a/.b", "foo.", "a.lock", "a.lock/b", "a//b", "-a"]) {
      write(`${sets}watch:\n  ${JSON.stringify(bad)}: p\n`);
      expect(readSettings(root)).toContain("not a branch's name");
    }
    write(`${sets}watch:\n  release/1.2: p\n  __proto__: p\n`);
    expect(readSettings(root)).toMatchObject({ watch: { "release/1.2": "p" } });
    expect(Object.hasOwn((readSettings(root) as { watch: object }).watch, "__proto__")).toBe(true);
    write(`${sets}watch:\n  main: constructor\n`);
    expect(readSettings(root)).toContain("`watch: main`: names a set of `sets:` (`p`)");
  });

  it("takes patterns with one *, and false for what isn't watched", () => {
    const sets = "jobs:\n  a/b: { run: x }\nsets:\n  p: [a/b]\n";
    write(`${sets}watch:\n  main: p\n  "*": p\n  "dependabot/*": false\n  gh-pages: false\n`);
    expect(readSettings(root)).toMatchObject({
      watch: { main: "p", "*": "p", "dependabot/*": false, "gh-pages": false },
    });
    write(`${sets}watch:\n  "**": p\n`);
    expect(readSettings(root)).toContain("`watch: **`: a pattern has one `*`");
    for (const bad of ["-*", "a//*", "*.lock", "*/"]) {
      write(`${sets}watch:\n  ${JSON.stringify(bad)}: p\n`);
      expect(readSettings(root)).toContain("not a branch's name");
    }
    write(`${sets}watch:\n  "*": true\n`);
    expect(readSettings(root)).toContain("names a set of `sets:` (`p`), or is `false` (not watched)");
  });

  it("finds a branch by its name, then by the pattern that says the most of it", () => {
    const watch = { "*": "all", "release/*": "release", "*/x": "ends", "release/1": false as const, "a*a": "both" };
    const name = (branch: string) => watchedBy(watch, branch)?.name;
    expect(name("fix")).toBe("*");
    expect(name("feat/deep/one")).toBe("*");
    expect(name("release/2")).toBe("release/*");
    expect(name("release/x")).toBe("release/*");
    expect(name("feat/x")).toBe("*/x");
    expect(watchedBy(watch, "release/1")).toEqual({ name: "release/1", set: false });
    // The `*` stands for any characters, none too, but the two ends don't share one.
    expect(name("aa")).toBe("a*a");
    expect(name("a")).toBe("*");
    expect(watchedBy({ main: "p" }, "fix")).toBeUndefined();
    expect(watchedBy({ "x*": "p" }, "constructor")).toBeUndefined();
  });

  it("says what is wrong", () => {
    write("watch: main\n");
    expect(readSettings(root)).toContain("`watch:` maps a branch (`main`) to the set its new commits run");
    write("watch:\n  main: pre-push\n");
    expect(readSettings(root)).toContain("`watch: main`: names a set of `sets:` (none)");
    write("jobs:\n  a/b: { run: x }\nsets:\n  p: [a/b]\nwatch:\n  main: q\n");
    expect(readSettings(root)).toContain("names a set of `sets:` (`p`)");
    write("jobs:\n  a/b: { run: x }\nsets:\n  p: [a/b]\nwatch:\n  a..b: p\n");
    expect(readSettings(root)).toContain("`watch: a..b`: not a branch's name");
    write("wach: {}\n");
    expect(readSettings(root)).toContain("`dispatcher`, `watch`)");
  });
});

describe("the repositories of the checkouts", () => {
  it("are said beside them by the run that makes one, once each", async () => {
    const head = await run(root, "rev-parse", "HEAD");
    const held = await lease({ checkouts: paths(home).checkouts, project: "web", repo: root, commit: head }, git);
    held.release();
    expect(repositories(paths(home).checkouts)).toEqual([{ project: "web", root }]);
    // Another folder for the same (an older one), a file that isn't ours, a folder without one: one repository.
    const other = join(paths(home).checkouts, "web-copy");
    mkdirSync(other);
    writeFileSync(join(other, REPOSITORY_FILE), JSON.stringify({ project: "web", root }));
    mkdirSync(join(paths(home).checkouts, "junk"));
    writeFileSync(join(paths(home).checkouts, "junk", REPOSITORY_FILE), "{");
    mkdirSync(join(paths(home).checkouts, "old"));
    expect(repositories(paths(home).checkouts)).toEqual([{ project: "web", root }]);
    expect(repositories(join(dir, "none"))).toEqual([]);
    // One that can't be read is written again by the next run's checkout.
    const base = checkoutsOf(paths(home).checkouts, "web", root);
    writeFileSync(join(base, REPOSITORY_FILE), "{");
    (await lease({ checkouts: paths(home).checkouts, project: "web", repo: root, commit: head }, git)).release();
    expect(JSON.parse(readFileSync(join(base, REPOSITORY_FILE), "utf8"))).toEqual({ project: "web", root });
  });
});

describe("the heads that another Towerline dealt with", () => {
  it("are taken on once the look that goes on is over, and run nothing here", async () => {
    known();
    let go = () => {};
    const starts: string[] = [];
    const { w } = watcher(async (command) => {
      starts.push(command[command.indexOf("--commit") + 1] as string);
      await new Promise<void>((resolve) => {
        go = resolve;
      });
      return { code: 0, out: "j1\n", err: "" };
    });
    await w.pass();
    const here = await push(elsewhere, { "a.txt": "a" });
    const pass = w.pass();
    await until("the look to start it", () => starts.length === 1);
    // Pushed meanwhile, and dealt with elsewhere.
    const there = await push(elsewhere, { "a.txt": "b" });
    const adopted = w.adopt({
      [origin]: { main: there, other: here },
      "https://github.com/acme/none.git": { main: here },
    });
    await Bun.sleep(50);
    expect(readSeen(paths(home).watched)[`${root}\nmain`]).not.toBe(there);
    go();
    await Promise.all([pass, adopted]);
    const heads = () => headsKept(readSeen(paths(home).watched), { root, repo: origin });
    expect(heads()).toEqual({ main: there, other: here });
    await w.pass();
    expect([starts, heads()]).toEqual([[here], { main: there }]);
    // Said again, they are those there are: they never add up. What is of no repository here stays apart.
    await w.adopt({ "https://github.com/acme/none.git": { next: here } });
    // Its own from there on, for the branch that it watches.
    expect(readSeen(paths(home).watched)).toEqual({
      [`${root}\nmain`]: there,
      ["> https://github.com/acme/none.git\nnext"]: here,
    });
  });

  it("are taken on for a folder that can't be read now, which is known as it was", async () => {
    known();
    const odd = join(dir, "odd");
    mkdirSync(join(odd, SETTINGS_FILE, ".."), { recursive: true });
    writeFileSync(join(odd, SETTINGS_FILE), "watch: main\n");
    known("odd", odd);
    const starts: string[] = [];
    const watching = () =>
      watcher(async (command) => {
        starts.push(command[command.indexOf("--commit") + 1] as string);
        return { code: 0, out: "j1\n", err: "" };
      }).w;
    const w = watching();
    await w.pass();
    const web = { project: "web", root, repo: origin, watch: { main: "pre-push" } };
    expect(await w.list()).toEqual({ now: [web], before: [], never: ["odd"], none: [] });
    // Which folder watches a branch isn't known while one can't be read: that one may.
    const folders = () =>
      Promise.all([w.watching(origin, "main"), w.watching(origin, "x"), w.watching("none", "main")]);
    expect(await folders()).toEqual([web, undefined, undefined]);
    // Its settings are being written as the heads come.
    writeFileSync(join(root, SETTINGS_FILE), "watch: main\n");
    const head = await push(elsewhere, { "a.txt": "a" });
    await w.adopt({ [origin]: { main: head } });
    await w.pass();
    expect(await w.list()).toEqual({ now: [], before: [web], never: ["odd"], none: [] });
    expect(await folders()).toEqual([undefined, undefined, undefined]);
    expect(headsKept(readSeen(paths(home).watched), web)).toEqual({ main: head });
    // An agent that starts now knows it not at all.
    const { never, ...others } = await watching().list();
    expect([others, never.sort()]).toEqual([{ now: [], before: [], none: [] }, ["odd", "web"]]);
    writeFileSync(join(root, SETTINGS_FILE), SETTINGS);
    await w.pass();
    expect([starts, readSeen(paths(home).watched)]).toEqual([[], { [`${root}\nmain`]: head }]);
    // One that watches none any more isn't one that can't be read, and isn't what it was before that when it is.
    writeFileSync(join(root, SETTINGS_FILE), SETTINGS.slice(0, SETTINGS.indexOf("watch:")));
    expect(await w.list()).toEqual({ now: [], before: [], never: ["odd"], none: ["web"] });
    writeFileSync(join(root, SETTINGS_FILE), "watch: main\n");
    expect((await w.list()).before).toEqual([]);
    // One whose folder is gone watches none either, and isn't one to speak of.
    const last = await w.lately();
    rmSync(root, { recursive: true });
    // Who asks often hears what was read last.
    expect([last.never.toSorted(), await w.lately()]).toEqual([["odd", "web"], last]);
    expect(await w.list()).toEqual({ now: [], before: [], never: ["odd"], none: [] });
    expect(await w.lately()).toEqual({ now: [], before: [], never: ["odd"], none: [] });
    expect((await watching().lately()).never).toEqual(["odd"]);
  });

  it("are taken on for each folder of a repository, also the one that can't be read now", async () => {
    const other = join(dir, "again");
    await run(dir, "clone", "-q", origin, other);
    known();
    known("again", other);
    const starts: string[] = [];
    const { w } = watcher(async (command) => {
      starts.push(command.join(" "));
      return { code: 0, out: "j1\n", err: "" };
    });
    await w.pass();
    expect([(await w.watching(origin, "main")) === "none", await w.watching(origin, "x")]).toEqual([false, "none"]);
    // The other watches one that this one doesn't.
    writeFileSync(join(other, SETTINGS_FILE), SETTINGS.replace("main:", "x:"));
    expect(await w.watching(origin, "x")).toMatchObject({ root: other });
    writeFileSync(join(other, SETTINGS_FILE), "watch: main\n");
    expect(await w.watching(origin, "x")).toBeUndefined();
    const head = await push(elsewhere, { "a.txt": "a" });
    await w.adopt({ [origin]: { main: head } });
    await w.pass();
    writeFileSync(join(other, SETTINGS_FILE), SETTINGS);
    await w.pass();
    expect([starts, readSeen(paths(home).watched)]).toEqual([
      [],
      { [`${root}\nmain`]: head, [`${other}\nmain`]: head },
    ]);
  });
});

describe("the watched branches", () => {
  it("leave a new head as it is while whose it is can't be told, and ask again at the next look", async () => {
    known();
    const starts: string[] = [];
    const answers: (boolean | "later")[] = ["later", "later", false];
    const w = new Watcher({
      ...{ dir: home, self: ["towerline"], ranCommit: () => false, env: process.env, git, say: () => {} },
      elsewhere: async () => answers.shift() as boolean,
      start: async (command) => {
        starts.push(command[command.indexOf("--commit") + 1] as string);
        return { code: 0, out: "j1\n", err: "" };
      },
    });
    await w.pass();
    const first = readSeen(paths(home).watched);
    const head = await push(elsewhere, { "a.txt": "a" });
    await w.pass();
    await w.pass();
    expect([starts, answers.length, readSeen(paths(home).watched)]).toEqual([[], 1, first]);
    await w.pass();
    await w.pass();
    expect([starts, readSeen(paths(home).watched)[`${root}\nmain`]]).toEqual([[head], head]);
  });

  it("keep the first head seen, and run the set for a new one no job here ran, once", async () => {
    known();
    const started: { command: readonly string[]; cwd: string }[] = [];
    const { w, said } = watcher(async (command, cwd) => {
      started.push({ command, cwd });
      return { code: 0, out: "j1\n", err: "" };
    });
    const first = await run(root, "rev-parse", "HEAD");
    await w.pass();
    expect(started).toEqual([]);
    expect(said).toEqual([`watching web main from ${first.slice(0, 12)}`]);
    expect(readSeen(paths(home).watched)).toEqual({ [`${root}\nmain`]: first });

    // A merge on the code host: a commit this repository doesn't have yet.
    const merged = await push(elsewhere, { "a.txt": "a" });
    await w.pass();
    expect(started).toEqual([
      {
        command: [
          "towerline",
          "run",
          "--detach",
          "--on-remote",
          "--replace",
          "--project",
          "web",
          "--set",
          "pre-push",
          "--commit",
          merged,
          "--branch",
          "main",
          "--repo",
          origin,
        ],
        cwd: root,
      },
    ]);
    // Fetched, without moving the user's origin/main.
    expect((await git(["cat-file", "-t", merged], root)).out).toBe("commit");
    expect(await run(root, "rev-parse", "origin/main")).toBe(first);
    expect(said.at(-1)).toBe(`web main at ${merged.slice(0, 12)}: queued the set pre-push (j1)`);
    await w.pass();
    expect(started).toHaveLength(1);
    // A branch whose name ends like it, listed first by git, is not it.
    await run(elsewhere, "commit", "-q", "--allow-empty", "-m", "decoy");
    await run(elsewhere, "push", "-q", "origin", "HEAD:refs/heads/a/refs/heads/main");
    await w.pass();
    expect(started).toHaveLength(1);
    expect(readSeen(paths(home).watched)[`${root}\nmain`]).toBe(merged);
  });

  it("runs nothing for a head a job here ran (a push from this machine)", async () => {
    known();
    const ran = new Set<string>();
    let starts = 0;
    const { w } = watcher(async () => {
      starts++;
      return { code: 0, out: "", err: "" };
    }, ran);
    await w.pass();
    const pushed = await push(root, { "b.txt": "b" });
    ran.add(`${pushed} ${origin}`);
    await w.pass();
    expect(starts).toBe(0);
    expect(readSeen(paths(home).watched)[`${root}\nmain`]).toBe(pushed);
    // By the whole path its jobs have, when the remote's is from the repository's folder.
    await run(root, "remote", "set-url", "origin", "../origin.git");
    const again = await push(root, { "c.txt": "c" });
    ran.add(`${again} ${realpathSync(origin)}`);
    await w.pass();
    expect(starts).toBe(0);
    expect(readSeen(paths(home).watched)[`${root}\nmain`]).toBe(again);
  });

  it("leaves a head whose run has no job yet for the next look: it has one then, or runs", async () => {
    known();
    const starts: string[] = [];
    const answers: (boolean | "later")[] = [];
    const w = new Watcher({
      ...{ dir: home, self: ["towerline"], ranCommit: () => answers.shift() ?? false, env: process.env, git },
      say: () => {},
      start: async (command) => {
        starts.push(command[command.indexOf("--commit") + 1] as string);
        return { code: 0, out: "j1\n", err: "" };
      },
    });
    const seen = () => readSeen(paths(home).watched)[`${root}\nmain`];
    await w.pass();
    const first = seen();
    const its = await push(elsewhere, { "a.txt": "a" });
    answers.push("later", true);
    await w.pass();
    expect(seen()).toBe(first);
    await w.pass();
    expect([seen(), starts]).toEqual([its, []]);
    const next = await push(elsewhere, { "a.txt": "b" });
    answers.push("later", false);
    await w.pass();
    expect([seen(), starts]).toEqual([its, []]);
    await w.pass();
    expect([seen(), starts]).toEqual([next, [next]]);
  });

  it("runs what the new head's own settings say: nothing when they don't watch the branch", async () => {
    known();
    let starts = 0;
    const { w, said } = watcher(async () => {
      starts++;
      return { code: 0, out: "", err: "" };
    });
    await w.pass();
    const head = await push(elsewhere, { [SETTINGS_FILE]: "jobs:\n  a/b: { run: x }\nsets:\n  pre-push: [a/b]\n" });
    await w.pass();
    expect(starts).toBe(0);
    expect(said.at(-1)).toBe(`web main at ${head.slice(0, 12)}: not run: its settings don't watch it`);
    const broken = await push(elsewhere, { [SETTINGS_FILE]: "watch: [" });
    await w.pass();
    expect(said.at(-1)).toContain(`web main at ${broken.slice(0, 12)}: not run: ${SETTINGS_FILE}:`);
  });

  it("tries a head again next look when its set couldn't be queued", async () => {
    known();
    let answer: Ran = { code: 3, out: "", err: "towerline run: no agent\n" };
    let starts = 0;
    const { w, said } = watcher(async () => {
      starts++;
      return answer;
    });
    await w.pass();
    const head = await push(elsewhere, { "c.txt": "c" });
    await w.pass();
    expect(said.at(-1)).toBe(
      `web main at ${head.slice(0, 12)}: couldn't queue the set pre-push (tried again next look): towerline run: no agent`,
    );
    answer = { code: 2, out: "", err: "" };
    await w.pass();
    expect(said.at(-1)).toContain("(tried again next look): exit 2");
    answer = { code: 0, out: "j\n", err: "" };
    await w.pass();
    await w.pass();
    expect(starts).toBe(3);
  });

  it("leaves what it can't ask or fetch for the next look, and repositories without watch: or gone", async () => {
    known("web");
    known("gone", join(dir, "gone"));
    const plain = join(dir, "plain");
    await run(dir, "clone", "-q", origin, plain);
    writeFileSync(join(plain, SETTINGS_FILE), "sets: {}\n");
    known("plain", plain);
    let starts = 0;
    let offline = false;
    const { w, said } = watcher(
      async () => {
        starts++;
        return { code: 0, out: "", err: "" };
      },
      new Set(),
      async (args, cwd) => (offline && args[0] === "fetch" ? { code: 128, out: "", err: "" } : git(args, cwd)),
    );
    await w.pass();
    // Its commit can't be fetched: said, and tried again next look.
    const moved = await push(elsewhere, { "d.txt": "d" });
    offline = true;
    await w.pass();
    expect(said.at(-1)).toBe(`web main at ${moved.slice(0, 12)}: couldn't fetch it: git ended with 128`);
    expect(starts).toBe(0);
    offline = false;
    await w.pass();
    expect(starts).toBe(1);
    // No origin: nothing known, nothing said.
    await push(elsewhere, { "g.txt": "g" });
    await run(root, "remote", "remove", "origin");
    const before = said.length;
    await w.pass();
    expect(said).toHaveLength(before);
    expect(starts).toBe(1);
  });

  it("looks once at a time", async () => {
    known();
    const { w, said } = watcher(async () => ({ code: 0, out: "", err: "" }));
    await Promise.all([w.pass(), w.pass()]);
    expect(said).toHaveLength(1);
  });

  it("runs a new head only while it takes them, asked right before each", async () => {
    known();
    let takes = true;
    let asked = 0;
    const started: string[] = [];
    const w = new Watcher({
      dir: home,
      self: ["towerline"],
      ranCommit: () => false,
      // Told to take no more, as a pass goes on.
      elsewhere: async () => {
        if (++asked === 1) takes = false;
        return false;
      },
      takes: () => takes,
      say: () => {},
      start: async (command) => {
        started.push(command.join(" "));
        return { code: 0, out: "", err: "" };
      },
    });
    await w.pass();
    const head = await push(elsewhere, { "e.txt": "e" });
    const pass = w.pass();
    expect(w.passing).toBe(true);
    await pass;
    await w.pass();
    expect([started, w.passing, Object.values(readSeen(paths(home).watched)).includes(head)]).toEqual([
      [],
      false,
      false,
    ]);
    takes = true;
    await w.pass();
    expect(started).toEqual([expect.stringContaining(head)]);
  });

  it("starts the run in the repository, and reads the heads seen as JSON, none when it can't", async () => {
    known();
    const w = new Watcher({
      dir: home,
      self: ["sh", "-c", 'echo "$0 $1 $2" && pwd && echo said >&2'],
      ranCommit: () => false,
      say: () => {},
    });
    await w.pass();
    await push(elsewhere, { "e.txt": "e" });
    await w.pass();
    expect(Object.values(readSeen(paths(home).watched))).toHaveLength(1);
    writeFileSync(paths(home).watched, "[1]");
    expect(readSeen(paths(home).watched)).toEqual({});
    writeFileSync(paths(home).watched, '{"a": 1, "b": "x"}');
    expect(readSeen(paths(home).watched)).toEqual({ b: "x" });
    rmSync(paths(home).watched);
    expect(readSeen(paths(home).watched)).toEqual({});
  });

  it("says what failed instead of throwing, and goes on with the other repositories", async () => {
    known("web");
    const other = join(dir, "other");
    await run(dir, "clone", "-q", origin, other);
    known("other", other);
    // The heads can't be kept: a folder where their file goes.
    mkdirSync(paths(home).watched);
    const { w, said } = watcher(async () => ({ code: 0, out: "", err: "" }));
    await w.pass();
    expect(
      said
        .filter((l) => l.includes(": couldn't look at its watched branches:"))
        .map((l) => l.split(":")[0])
        .sort(),
    ).toEqual(["other", "web"]);
    // No checkouts folder it can read: said.
    rmSync(paths(home).checkouts, { recursive: true });
    writeFileSync(paths(home).checkouts, "");
    await w.pass();
    expect(said.at(-1)).toContain("couldn't look at the watched branches:");
  });

  it("says settings it can't read once, and tries a head whose settings it couldn't read again", async () => {
    known();
    let starts = 0;
    let gitless = false;
    const { w, said } = watcher(
      async () => {
        starts++;
        return { code: 0, out: "", err: "" };
      },
      new Set(),
      git,
      new Proxy(process.env, { get: (env, name: string) => (gitless && name === "PATH" ? "/nowhere" : env[name]) }),
    );
    await w.pass();
    writeFileSync(join(root, SETTINGS_FILE), "watch: [");
    await w.pass();
    await w.pass();
    expect(said.filter((l) => l.startsWith("web: its watched branches aren't looked at:"))).toHaveLength(1);
    writeFileSync(join(root, SETTINGS_FILE), SETTINGS);
    const head = await push(elsewhere, { "h.txt": "h" });
    gitless = true;
    await w.pass();
    expect(said.at(-1)).toContain(
      `web main at ${head.slice(0, 12)}: couldn't read its settings (tried again next look):`,
    );
    gitless = false;
    await w.pass();
    expect(starts).toBe(1);
    // One that has more than is read has it at each look: it is dealt with.
    const large = await push(elsewhere, { [SETTINGS_FILE]: `${SETTINGS}# ${"x".repeat(1024 ** 2)}` });
    await w.pass();
    expect(said.at(-1)).toBe(
      `web main at ${large.slice(0, 12)}: not run: .towerline/towerline.yml is over 1 MB at ${large.slice(0, 12)}`,
    );
    const { length } = said;
    await w.pass();
    expect([starts, said.length]).toEqual([1, length]);
  });
});

describe("the branches a pattern matches", () => {
  const PATTERNS = SETTINGS.replace("main: pre-push", 'main: pre-push\n  "*": pre-push\n  "bot/*": false');

  /** A commit of its own on `branch`, pushed from elsewhere: its id. */
  async function branch(name: string, files: Record<string, string> = {}): Promise<string> {
    await run(elsewhere, "checkout", "-q", "-B", name, "main");
    for (const [file, text] of Object.entries(files)) writeFileSync(join(elsewhere, file), text);
    await run(elsewhere, "add", "-A");
    await run(elsewhere, "commit", "-q", "--allow-empty", "-m", name);
    await run(elsewhere, "push", "-q", "-f", "origin", `HEAD:refs/heads/${name}`);
    return run(elsewhere, "rev-parse", "HEAD");
  }

  /** Watches with these patterns, and says which branch at which commit was run. */
  async function watching() {
    known();
    await push(root, { [SETTINGS_FILE]: PATTERNS });
    await run(elsewhere, "fetch", "-q", "origin");
    await run(elsewhere, "checkout", "-q", "-B", "main", "origin/main");
    const started: string[] = [];
    const asked: string[][] = [];
    const after = (command: readonly string[], flag: string) => command[command.indexOf(flag) + 1];
    let code = 0;
    const { w, said } = watcher(
      async (command) => {
        if (code === 0) started.push(`${after(command, "--branch")} ${after(command, "--commit")}`);
        return { code, out: "j\n", err: "" };
      },
      new Set(),
      async (args, cwd) => {
        if (args[0] === "ls-remote") asked.push([...args]);
        return git(args, cwd);
      },
    );
    return { w, said, started, asked, fail: (with_: number) => (code = with_) };
  }

  it("run for each new commit, a new branch's first too, but not for those there already", async () => {
    await branch("old");
    const { w, said, started, asked } = await watching();
    await w.pass();
    expect(started).toEqual([]);
    expect(said).toContain("watching web *: new commits from now on (1 there already)");
    // One question for all of them.
    expect(asked).toEqual([["ls-remote", "origin", "refs/heads/*"]]);

    const fresh = await branch("feat/deep/new");
    const moved = await branch("old", { "o.txt": "o" });
    await w.pass();
    expect(started.sort()).toEqual([`feat/deep/new ${fresh}`, `old ${moved}`]);
    await w.pass();
    expect(started).toHaveLength(2);
  });

  it("leave out those set to false, and what isn't a branch of the repository (a fork's pull request)", async () => {
    const { w, started } = await watching();
    await w.pass();
    const commit = await branch("bot/bump");
    await run(elsewhere, "push", "-q", "origin", `${commit}:refs/pull/1/head`);
    await w.pass();
    expect(started).toEqual([]);
    // Nor when only the branch's own settings leave it out.
    await branch("quiet", { [SETTINGS_FILE]: SETTINGS });
    await w.pass();
    expect(started).toEqual([]);
  });

  it("run nothing for a new branch until it has a commit of its own, and main's commit as main's", async () => {
    const { w, started } = await watching();
    await w.pass();
    await run(elsewhere, "push", "-q", "origin", "main:refs/heads/empty");
    await w.pass();
    expect(started).toEqual([]);
    // A merge, and a branch made at it before the next look: `a` is listed before `main`.
    await run(elsewhere, "checkout", "-q", "main");
    const merged = await push(elsewhere, { "m.txt": "m" });
    await run(elsewhere, "push", "-q", "origin", "main:refs/heads/a");
    await w.pass();
    expect(started).toEqual([`main ${merged}`]);
    const own = await branch("empty");
    await w.pass();
    expect(started.at(-1)).toBe(`empty ${own}`);
  });

  it("wait for their next commit when they were left out until now", async () => {
    const { w, started } = await watching();
    await w.pass();
    const there = await branch("bot/bump");
    await w.pass();
    expect(readSeen(paths(home).watched)[`${root}\nbot/bump`]).toBe(there);
    // The settings of the branches too: what a commit runs is its own to say.
    const all = PATTERNS.replace('  "bot/*": false', "");
    await run(elsewhere, "checkout", "-q", "main");
    const merged = await push(elsewhere, { [SETTINGS_FILE]: all });
    writeFileSync(join(root, SETTINGS_FILE), all);
    await w.pass();
    expect(started).toEqual([`main ${merged}`]);
    const next = await branch("bot/bump", { "b.txt": "b" });
    await w.pass();
    expect(started.at(-1)).toBe(`bot/bump ${next}`);
  });

  it("try a new branch again when its set couldn't be queued", async () => {
    const { w, started, fail } = await watching();
    await w.pass();
    const fresh = await branch("new");
    fail(3);
    await w.pass();
    fail(0);
    await w.pass();
    expect(started).toEqual([`new ${fresh}`]);
  });

  it("are forgotten once deleted, and new when made again; none is when nothing could be listed", async () => {
    const { w, started } = await watching();
    await branch("gone");
    await w.pass();
    const key = `${root}\ngone`;
    expect(readSeen(paths(home).watched)).toHaveProperty([key]);
    await run(root, "remote", "set-url", "origin", join(dir, "nowhere"));
    await w.pass();
    await run(dir, "init", "-q", "--bare", join(dir, "empty.git"));
    await run(root, "remote", "set-url", "origin", join(dir, "empty.git"));
    await w.pass();
    expect(readSeen(paths(home).watched)).toHaveProperty([key]);
    await run(root, "remote", "set-url", "origin", origin);
    await run(elsewhere, "push", "-q", "origin", ":gone");
    await w.pass();
    expect(readSeen(paths(home).watched)).not.toHaveProperty([key]);
    expect(readSeen(paths(home).watched)).toHaveProperty([`${root}\nmain`]);
    const again = await branch("gone", { "again.txt": "x" });
    await w.pass();
    expect(started).toEqual([`gone ${again}`]);
  });
});

describe("the agent", () => {
  it("answers while a watched project's folder doesn't open, says which, and watches the others", async () => {
    const gate = await gated(dir, "/web/");
    const other = join(dir, "api");
    await run(dir, "clone", "-q", origin, other);
    known("web", root);
    known("api", other);
    agent = startAgent({
      dir: home,
      branches: { self: ["towerline"], env: process.env, everyMs: 100, folders: { cat: gate.cat, openMs: 50 } },
    });
    const client = new AgentClient(paths(home).socket);
    const seen = (at: string) => readSeen(paths(home).watched)[`${at}\nmain`];
    await until(() => seen(other) !== undefined);
    await until(async () => (await client.info())?.folders !== undefined);
    expect((await client.info())?.folders).toMatchObject([{ folder: root, projects: ["web"] }]);
    expect(seen(root)).toBeUndefined();
    // In words, and in JSON for scripts.
    const env = { ...process.env, TOWERLINE_HOME: home, TOWERLINE_JOB: "" };
    const say = async (...args: string[]) => {
      let out = "";
      const sys = { ...realSystem(), env, home: dir, platform: "darwin" };
      expect(await cli(args, { out: (t) => (out += t), err: () => {} }, sys)).toBe(0);
      return out;
    };
    expect(await say("agent", "status")).toMatch(
      /^folder: `.*web` doesn't open.* The watched branches of web wait for it$/m,
    );
    expect(await say("ls")).toMatch(/^`.*web` doesn't open.* \(the watched branches of web wait\)$/m);
    expect(JSON.parse(await say("ls", "--json")).folders).toMatchObject([{ folder: root, projects: ["web"] }]);
    await gate.open();
    await until(() => seen(root) !== undefined);
    expect(await client.info()).not.toHaveProperty("folders");
    expect(await say("ls")).not.toContain("doesn't open");
  });

  it("looks at the watched branches as it starts and on its timer, and a new head runs its set here", async () => {
    // A repository on a code host Towerline knows, which git finds here.
    const url = "https://github.com/acme/web.git";
    await run(root, "remote", "set-url", "origin", url);
    await run(root, "config", `url.${origin}.insteadOf`, url);
    const posted: string[] = [];
    writeFileSync(paths(home).config, '{"keys": {"boat": "MY_BOAT_KEY"}}');
    agent = startAgent({
      dir: home,
      pullRequests: new PullRequests({ hostOf: () => undefined }),
      hostOf: () => ({
        pullUrl: (n) => `u/${n}`,
        pullRequest: async () => undefined,
        hasStatus: async () => undefined,
        mayPush: async () => undefined,
        postStatus: async (commit, status) => {
          posted.push(`${commit} ${status.context} ${status.state}`);
          return "posted";
        },
      }),
      branches: {
        self: [process.execPath, main],
        env: { ...process.env, TOWERLINE_HOME: home, TOWERLINE_JOB: "", TOWERLINE_NOTIFY: "0", MY_BOAT_KEY: "secret" },
        everyMs: 100,
      },
    });
    // The key's variable is another now, while the agent still has the key under its old name.
    changeConfig(paths(home), { keys: { boat: null } }).write();
    known();
    const first = await run(root, "rev-parse", "HEAD");
    await until(() => readSeen(paths(home).watched)[`${root}\nmain`] !== undefined);
    expect(readSeen(paths(home).watched)[`${root}\nmain`]).toBe(first);
    const merged = await push(elsewhere, { "f.txt": "f" });
    const ended = () => agent?.queue.list().find((j) => j.commit === merged && j.state === "passed");
    await until(() => ended() !== undefined);
    expect(ended()).toMatchObject({
      project: "web",
      name: "checks/x",
      branch: "main",
      repo: url,
      report: true,
      background: true,
    });
    await until(() => posted.includes(`${merged} towerline/checks/x success`));
    expect(posted).toContain(`${merged} towerline/checks/x success`);
    // It ran in a checkout of the commit, which says the repository it is of.
    const ranIn = readdirSync(paths(home).checkouts).filter((f) =>
      existsSync(join(paths(home).checkouts, f, "1", "checked")),
    );
    expect(ranIn).toHaveLength(1);
    // Without the provider's key the agent started with.
    expect(readFileSync(join(paths(home).checkouts, ranIn[0] as string, "1", "checked"), "utf8")).toBe("checked\n");
    expect(repositories(paths(home).checkouts)).toContainEqual({ project: "web", root: realpathSync(root) });
    // Kept once the run that queued its jobs is over, which may be after they are.
    await until(() => readSeen(paths(home).watched)[`${root}\nmain`] === merged);
  });
});
