import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, startAgent } from "../src/agent.ts";
import { cli, cloudTargets } from "../src/cli.ts";
import { readConfig } from "../src/config.ts";
import { type Copy, copyOf, isCopy, keepWhere, logEnd, putBack } from "../src/copy.ts";
import { load, parseLoad } from "../src/load.ts";
import { Made } from "../src/made.ts";
import type { JobRequest } from "../src/model.ts";
import { paths } from "../src/paths.ts";
import { cloneOf } from "../src/pushes.ts";
import { Saving } from "../src/saving.ts";
import type { Heard, StandsFor } from "../src/standby.ts";
import { Store } from "../src/store.ts";
import { realSystem } from "../src/system.ts";
import type { CloudTargetKind, ForAgent } from "../src/targets.ts";
import { readSeen } from "../src/watch.ts";
import { FakeTarget } from "./fixtures/target.ts";

const REPO = "https://github.com/acme/web.git";
const COMMIT = "a".repeat(40);
const standsFor: StandsFor = {
  router: { name: "mac", system: "macos", arch: "arm64", slots: 2, containers: false, labels: [] },
  machines: [],
  targets: ["instabox"],
  repositories: [{ project: "web", repo: REPO, watch: { main: "all" }, heads: { main: COMMIT } }],
};
const request: JobRequest = { project: "web", name: "x", command: ["x"], weight: 1, targets: ["local"], repo: REPO };

let root: string;
let agent: Agent | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tl-load-"));
});
afterEach(async () => {
  await agent?.stop();
  agent = undefined;
  rmSync(root, { recursive: true, force: true });
});

/** A standby's folder with a job that ended, a run that isn't over, a head and a computer asked for; and its copy. */
function kept(): { copy: Copy; id: string; box: string } {
  const p = paths(join(root, "before"));
  load(p, { standsFor });
  const store = new Store(p.state);
  store.keepIn({ inode: "1", mark: "of the folder before" });
  const { id } = store.add(request);
  store.start(id, "local", join(p.logs, `${id}.log`));
  store.end(id, "passed", 0);
  store.runBegan({
    ...{ id: "r1", project: "web", commit: COMMIT, repo: REPO, jobs: [{ name: "y", targets: ["local"], after: [] }] },
    ...{ planned: ["x", "y"], left: ["y"], allowed: [], results: {} },
    how: { args: ["--set", "all"], root: cloneOf(p.pushed, REPO) },
  });
  const made = new Made(p.celesto);
  const { key } = made.is(made.ask(id, { cpus: 2 }, "me"), "cmp_1");
  const copy = copyOf(store, p, standsFor.repositories);
  store.close();
  return { copy, id, box: key };
}

describe("a standby's folder", () => {
  it("has the router's targets, no slot of its own, the heads it dealt with, and git over https", () => {
    const p = paths(join(root, "home"));
    load(p, { standsFor });
    expect(readConfig(p)).toMatchObject({ slots: 0, targets: ["instabox"] });
    const limited = paths(join(root, "limited"));
    load(limited, { standsFor: { ...standsFor, most: { instabox: 2 }, size: { instabox: "8x16" } } });
    expect(readConfig(limited)).toMatchObject({ most: { instabox: 2 }, size: { instabox: "8x16" } });
    expect(readSeen(p.watched)).toEqual({ [`${cloneOf(p.pushed, REPO)}\nmain`]: COMMIT });
    const url = Bun.spawnSync(
      ["git", "ls-remote", "--get-url", "git@github.com:acme/web.git"],
      // From no repository, whose own settings would count.
      { cwd: root, env: { ...process.env, GIT_CONFIG_GLOBAL: p.gitconfig, GIT_CONFIG_NOSYSTEM: "1" } },
    );
    expect(url.stdout.toString().trim()).toBe("https://github.com/acme/web.git");
    expect(statSync(p.standby).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(p.standby, "utf8"))).toEqual(standsFor);
  });

  it("has git sign in at GitHub with the agent's token, and nowhere else", () => {
    const p = paths(join(root, "home"));
    load(p, { standsFor });
    const git = (action: string, host: string, more = "") => {
      const { stdout, exitCode } = Bun.spawnSync(["git", "credential", action], {
        cwd: root,
        stdin: Buffer.from(`protocol=https\nhost=${host}\n${more}\n`),
        env: {
          ...{ PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: p.gitconfig, GIT_CONFIG_NOSYSTEM: "1" },
          ...{ GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", GH_TOKEN: "t0ken" },
        },
      });
      return exitCode === 0 ? stdout.toString().split("\n").filter(Boolean) : [];
    };
    expect(git("fill", "github.com")).toEqual(
      expect.arrayContaining(["host=github.com", "username=x-access-token", "password=t0ken"]),
    );
    expect([git("fill", "example.com"), git("approve", "github.com", "username=x\npassword=y\n")]).toEqual([[], []]);
    expect(readFileSync(p.gitconfig, "utf8")).not.toContain("t0ken");
  });

  it("goes on from a copy: the same jobs, runs, heads and computers, with its own paths", () => {
    const { copy, id, box } = kept();
    const p = paths(join(root, "after"));
    const head = "b".repeat(40);
    const its = { ...copy, heads: { [REPO]: { main: head } } };
    const [web] = standsFor.repositories as [Heard];
    // A branch that only the router said is as that one left it.
    const more = { ...standsFor, repositories: [{ ...web, heads: { main: COMMIT, release: COMMIT } }] };
    load(p, { standsFor: more, copy: its });
    const store = new Store(p.state);
    expect(store.get(id)).toMatchObject({ state: "passed", log: join(p.logs, `${id}.log`) });
    expect(store.openRuns()).toMatchObject([
      { id: "r1", how: { args: ["--set", "all"], root: cloneOf(p.pushed, REPO) } },
    ]);
    // Its own agent's now, not a copy whose jobs are another's.
    expect(isCopy(store.keptIn(), String(statSync(p.state, { bigint: true }).ino), p.mark)).toBe(false);
    store.close();
    const clone = cloneOf(p.pushed, REPO);
    expect(readSeen(p.watched)).toEqual({ [`${clone}\nmain`]: head, [`${clone}\nrelease`]: COMMIT });
    expect(new Made(p.celesto).all()).toMatchObject([{ key: box, box: "cmp_1", by: "me" }]);
  });

  it("is never one that has a queue, nor filled from what isn't a copy, or is a newer Towerline's", () => {
    const { copy } = kept();
    expect(() => load(paths(join(root, "before")), { standsFor })).toThrow("has a queue already");
    const bad = paths(join(root, "bad"));
    expect(() => load(bad, { standsFor, copy: { ...copy, state: "nonsense" } })).toThrow();
    expect(existsSync(bad.standby)).toBe(false);
    const newer = join(root, "newer.db");
    writeFileSync(newer, Bun.gunzipSync(Buffer.from(copy.state, "base64")));
    const db = new Database(newer);
    db.run("pragma user_version = 9999");
    db.close();
    const state = Buffer.from(Bun.gzipSync(readFileSync(newer))).toString("base64");
    const p = paths(join(root, "home"));
    expect(() => load(p, { standsFor, copy: { ...copy, state } })).toThrow("newer Towerline");
  });

  it("has no job whose log would be a file elsewhere", () => {
    const { copy, id } = kept();
    const file = join(root, "other.db");
    writeFileSync(file, Bun.gunzipSync(Buffer.from(copy.state, "base64")));
    const db = new Database(file);
    db.query("update jobs set id = '../../x' where id = $id").run({ $id: id });
    db.close();
    const state = Buffer.from(Bun.gzipSync(readFileSync(file))).toString("base64");
    const p = paths(join(root, "home"));
    expect(() => load(p, { standsFor, copy: { ...copy, state } })).toThrow("isn't one of Towerline's");
    expect(existsSync(p.standby)).toBe(false);
    // Nothing of it is left there: the folder can be filled with one that is right.
    load(p, { standsFor, copy });
    expect(existsSync(p.standby)).toBe(true);
  });

  it("isn't filled when it can't be kept that the queue goes on from there", () => {
    const { copy } = kept();
    const p = paths(mkdtempSync(join(root, "home-")));
    mkdirSync(p.mark);
    expect(() => putBack(p, copy)).toThrow("goes on from here");
    const store = new Store(":memory:");
    const said: string[] = [];
    keepWhere(store, "1", join(root, "gone", "mark"), (line) => void said.push(line));
    expect(said).toEqual([expect.stringContaining("couldn't keep which file the queue's state is in")]);
    store.close();
  });
});

describe("the end of a job's log", () => {
  it("is its last 1 MB, and none when it has none", () => {
    const file = join(root, "log");
    expect(logEnd(file)).toBeUndefined();
    writeFileSync(file, `${"a".repeat(1024 ** 2)}the end\n`);
    const text = new TextDecoder().decode(Bun.gunzipSync(Buffer.from(logEnd(file) as string, "base64")));
    expect(text).toStartWith("towerline: the start of the log is cut: its last 1 MB are kept\na");
    expect([text.length <= 1024 ** 2, text.slice(-8)]).toEqual([true, "the end\n"]);
  });
});

describe("what a folder is filled with", () => {
  it("is checked, saying what is wrong", () => {
    // Any branch that git lets a remote have: the watcher keeps them all.
    const its = { main: COMMIT, "release/*": "watched", "-x": COMMIT };
    const copy = { state: "", heads: { [REPO]: its }, asked: [{ key: "k" }] };
    expect(parseLoad({ standsFor, copy })).toEqual({ standsFor, copy } as never);
    expect(parseLoad({ standsFor })).toEqual({ standsFor });
    for (const [its, why] of [
      [[], "isn't a JSON object"],
      [{}, "`standsFor`"],
      [{ standsFor, copy: {} }, "`state`"],
      [{ standsFor, copy: { ...copy, heads: { [REPO]: { main: "x" } } } }, "`heads`"],
      [{ standsFor, copy: { ...copy, heads: [] } }, "`heads`"],
      [{ standsFor, copy: { ...copy, asked: [1] } }, "`asked`"],
    ] as const) {
      expect(parseLoad(its)).toContain(why);
    }
  });
});

describe("towerline standby", () => {
  async function towerline(input: string, ...args: string[]) {
    const env = { ...process.env, TOWERLINE_HOME: join(root, "home"), TOWERLINE_NOTIFY: "0" };
    const out = { out: "", err: "" };
    const io = { out: (t: string) => void (out.out += t), err: (t: string) => void (out.err += t) };
    const code = await cli(["standby", ...args], io, { ...realSystem(), env, input: async () => input });
    return { code, ...out };
  }

  it("fills a folder, and asks its agent for its copies", async () => {
    expect(await towerline(JSON.stringify({ standsFor }), "load")).toEqual({ code: 0, out: "", err: "" });
    // Asked right as its agent is started, as whoever keeps it does.
    const looks = towerline(JSON.stringify({ hand: false }), "look");
    await Bun.sleep(100);
    agent = startAgent({ dir: join(root, "home"), lookMs: 10 });
    const { code, out } = await looks;
    expect([code, JSON.parse(out)]).toMatchObject([0, { schema: 1, quiet: true, copy: { asked: [] } }]);
    expect(await towerline("[]", "look")).toMatchObject({ code: 1, err: expect.stringContaining("a look is") });
    // What a machine of its router's asks comes the same way.
    expect(await towerline(JSON.stringify({ machine: "x", asked: "{}" }), "machine")).toEqual({
      ...{ code: 1, out: "" },
      err: 'towerline standby machine: {"error":"no machine of its router\'s asks so"}\n',
    });
  });

  it("reads what it is given on its input", () => {
    const env = { ...process.env, TOWERLINE_HOME: join(root, "home") };
    const stdin = Buffer.from(JSON.stringify({ standsFor }));
    const main = join(import.meta.dir, "..", "src", "main.ts");
    expect(Bun.spawnSync([process.execPath, main, "standby", "load"], { env, stdin }).exitCode).toBe(0);
    expect(readConfig(paths(join(root, "home")))).toMatchObject({ slots: 0 });
  });

  it("says what is wrong", async () => {
    expect((await towerline("", "load")).code).toBe(1);
    expect(await towerline("{}", "load")).toMatchObject({ code: 1, err: expect.stringContaining("`standsFor`") });
    for (const args of [[], ["stop"], ["load", "x"]]) {
      expect(await towerline("", ...args)).toMatchObject({ code: 2, err: expect.stringContaining("usage") });
    }
    agent = startAgent({ dir: join(root, "home") });
    expect(await towerline(JSON.stringify({ hand: false }), "look")).toMatchObject({
      code: 1,
      err: "towerline standby look: the agent here is no standby\n",
    });
  });
});

describe("a standby's cloud targets", () => {
  it("wait until what they write down is saved", async () => {
    const saving = new Saving();
    let its: ForAgent | undefined;
    const kind: CloudTargetKind = {
      systems: ["linux"],
      make: (agent) => {
        its = agent;
        return new FakeTarget("cloud");
      },
    };
    const io = { out: () => {}, err: () => {} };
    await cloudTargets({ TOWERLINE_TARGETS: "cloud" }, io, root, { kinds: { cloud: kind }, saving });
    saving.close();
    await expect(its?.saved?.()).rejects.toThrow("this standby stops");
    await cloudTargets({ TOWERLINE_TARGETS: "cloud" }, io, root, { kinds: { cloud: kind } });
    expect(its?.saved).toBeUndefined();
  });
});
