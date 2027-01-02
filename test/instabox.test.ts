import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Event } from "../src/api.ts";
import {
  type Boxes,
  boxName,
  type Commits,
  cutScript,
  JOB_TAG,
  mirrorCommits,
  NoBox,
  NoSize,
  type Plan,
  statusScript,
} from "../src/boxes.ts";
import { gitWith } from "../src/checkout.ts";
import {
  BOX_DIR,
  CANCEL_SCRIPT,
  folderOff,
  InstaboxTarget,
  instaboxCli,
  instaboxPath,
  JOB_SCRIPT,
  STATUS_SCRIPT,
} from "../src/instabox.ts";
import { ARCHIVE_LINK, curlSettings, LARGE, LARGE_LIST, LARGE_SCRIPT, largeScript, WORTH } from "../src/large.ts";
import { type Job, type JobRequest, StartCanceled, StartRefused, type Status } from "../src/model.ts";
import { Queue } from "../src/queue.ts";
import { madeFor } from "../src/run.ts";
import { Store } from "../src/store.ts";
import { realSystem } from "../src/system.ts";
import { FakeTarget } from "./fixtures/target.ts";
import { until } from "./until.ts";

const COMMIT = "a".repeat(40);
const steps = { spec: { file: ".towerline/workflows/ci.yml", job: "check" }, runsOn: ["ubuntu-latest"], pushed: true };
const request: JobRequest = {
  project: "web",
  name: "ci/check",
  command: ["towerline", "steps", "spec.json"],
  weight: 1,
  targets: ["instabox"],
  commit: COMMIT,
  repo: "https://example.com/acme/web.git",
  steps,
};
const job = (more: Partial<Job> = {}): Job => ({
  ...request,
  id: "j1",
  state: "running",
  target: "instabox",
  createdAt: 0,
  startedAt: 0,
  endedAt: null,
  exitCode: null,
  log: null,
  ...more,
});

const line = (said: Record<string, unknown>) => `towerline-result: ${JSON.stringify({ v: 1, ...said })}\n`;

/** Asks how a job is doing and, once it ended, has its box taken away, as the queue does once it noted its end. */
async function statusOf(target: InstaboxTarget, job: Job): Promise<Status> {
  const how = await target.status(job);
  if (how.state !== "running") await target.clear(job);
  return how;
}

describe("the instabox CLI", () => {
  /** A CLI that answers by its command's first words, and keeps what it was asked. */
  function fake(answers: Record<string, { code: number; out?: unknown }>) {
    const asked: string[][] = [];
    const boxes = instaboxCli(async (command) => {
      asked.push([...command]);
      const key = Object.keys(answers).find((k) => command.slice(1).join(" ").startsWith(k));
      const answer = key === undefined ? { code: 1 } : (answers[key] as { code: number; out?: unknown });
      const out =
        answer.out === undefined ? "" : typeof answer.out === "string" ? answer.out : JSON.stringify(answer.out);
      return { code: answer.code, out };
    });
    return { boxes, asked };
  }
  const error = (code: string, message: string) => ({ error: { code, message } });

  it("says whether boxes can be made: installed, and signed in", async () => {
    expect(await fake({ whoami: { code: 0, out: {} } }).boxes.ready()).toBeUndefined();
    expect(await fake({ whoami: { code: 127 } }).boxes.ready()).toBe(
      "its CLI, `instabox`, isn't installed (https://instabox.sh)",
    );
    expect(await fake({ whoami: { code: 3 } }).boxes.ready()).toBe(
      "it isn't signed in: save its API key with `towerline keys set instabox`, set `CI_INSTABOX_KEY` to it where the agent starts, or run `instabox login`",
    );
    const key = { variable: "CI_INSTABOX_KEY", value: "k3y" };
    const keyed = instaboxCli(async () => ({ code: 3, out: JSON.stringify(error("unauthorized", "no k3y")) }), key);
    expect(await keyed.ready()).toBe(
      "Instabox refused the key in `CI_INSTABOX_KEY`: it is mistyped, revoked or expired",
    );
    const down = instaboxCli(async () => ({ code: 1, out: JSON.stringify(error("down", "k3y: down")) }), key);
    expect(await down.ready()).toBe("`instabox whoami` failed: …: down");
    expect(await fake({ whoami: { code: 1 } }).boxes.ready()).toBe("`instabox whoami` failed: exit 1");
  });

  it("says how many boxes its plan runs at once", async () => {
    const plan = async (out: unknown, code = 0, tier?: string) => {
      // As `whoami` said it on 2026-12-26: the Free plan isn't among them.
      const plans = [
        { tier: "pro", monthlyFeeUSD: 20, maxMachines: 500, maxRunning: 100 },
        { tier: "team", monthlyFeeUSD: 500, maxMachines: 0, maxRunning: 500 },
      ];
      const whoami = tier === undefined ? {} : { org: { tier }, plans };
      return (await fake({ usage: { code, out }, whoami: { code: 0, out: whoami } }).boxes.plan()).boxes;
    };
    expect(await plan({ limits: { maxMachines: 3 } })).toBe(3);
    expect(await plan({ limits: { maxMachines: 0 } })).toBeUndefined();
    // Those that run, not those there may be, stopped ones too.
    expect(await plan({ limits: { maxMachines: 500 } }, 0, "pro")).toBe(100);
    expect(await plan({ limits: { maxMachines: 0 } }, 0, "team")).toBe(500);
    expect(await plan({ limits: { maxMachines: 50 } }, 0, "pro")).toBe(50);
    expect(await plan({ limits: { maxMachines: 1 } }, 0, "free")).toBe(1);
    expect(await plan({ limits: {} })).toBeUndefined();
    expect(await plan("not json")).toBeUndefined();
    await expect(plan({}, 1)).rejects.toThrow("`instabox usage` failed");
    const half = fake({ usage: { code: 0, out: { limits: { maxMachines: 500 } } }, whoami: { code: 1 } });
    await expect(half.boxes.plan()).rejects.toThrow("`instabox whoami` failed");
  });

  it("says the sizes its plan has, its own first, and makes a box of one", async () => {
    const sizes = async (allowedSpecs: unknown) => {
      const { boxes } = fake({ usage: { code: 0, out: {} }, whoami: { code: 0, out: { allowedSpecs } } });
      return (await boxes.plan()).sizes;
    };
    const spec = (vcpus: number, memMiB: number) => ({ vcpus, memMiB, persistentDiskGiB: 20 });
    // As `whoami` says them on the Pro plan.
    expect(await sizes([spec(4, 8192), spec(2, 4096), spec(8, 16384)])).toEqual(["4x8", "2x4", "8x16"]);
    expect(await sizes([spec(4, 8192), spec(4, 8192), spec(1, 512), {}, null])).toEqual(["4x8"]);
    expect([await sizes([]), await sizes(undefined), await sizes("4x8")]).toEqual([undefined, undefined, undefined]);
    const { boxes, asked } = fake({ create: { code: 0, out: { id: "m_1" } } });
    await boxes.create("tl-j1", "j1", "3h", "8x16");
    expect(asked[0]?.join(" ")).toContain(" --delete-after 3h --vcpus 8 --mem-mib 16384 --meta ");
  });

  it("makes a box with none of its user's credentials, tagged with its job", async () => {
    const { boxes, asked } = fake({ create: { code: 0, out: { id: "m_1", name: "tl-j1" } } });
    expect(await boxes.create("tl-j1", "j1", "3h")).toBe("m_1");
    expect(asked[0]).toEqual([
      "instabox",
      "create",
      "--name",
      "tl-j1",
      "--no-vault",
      "--secrets",
      "none",
      "--delete-after",
      "3h",
      "--meta",
      `${JOB_TAG}=j1`,
      "--json",
    ]);
    await expect(fake({ create: { code: 0, out: {} } }).boxes.create("a", "j", "1h")).rejects.toThrow(
      "didn't say which box",
    );
    await expect(
      fake({ create: { code: 5, out: error("quota_exceeded", "one box at a time") } }).boxes.create("a", "j", "1h"),
    ).rejects.toThrow("`instabox create` failed: one box at a time");
    await expect(
      fake({ create: { code: 3, out: error("unauthorized", "expired") } }).boxes.create("a", "j", "1h"),
    ).rejects.toThrow("it isn't signed in: save its API key with `towerline keys set instabox`");
    await expect(fake({ create: { code: 127 } }).boxes.create("a", "j", "1h")).rejects.toThrow("isn't installed");
    await expect(fake({ create: { code: 1, out: "not json" } }).boxes.create("a", "j", "1h")).rejects.toThrow(
      "failed: exit 1",
    );
  });

  it("makes a box that never pauses on a paid plan", async () => {
    const made = async (tier?: unknown) => {
      const whoami = { code: 0, out: { org: { tier } } };
      const { boxes, asked } = fake({ usage: { code: 0, out: {} }, whoami, create: { code: 0, out: { id: "m_1" } } });
      const plan = await boxes.plan();
      asked.length = 0;
      await boxes.create("tl-j1", "j1", "3h", undefined, plan);
      return asked[0]?.join(" ").includes(" --auto-suspend 0 --delete-after 3h ");
    };
    expect([await made("pro"), await made("team")]).toEqual([true, true]);
    // The free plan refuses that.
    expect([await made("free"), await made()]).toEqual([false, false]);
  });

  it("tells a refusal, which made no box, from every other failure", async () => {
    const failing = async (code: number, out: unknown) =>
      (await fake({ create: { code, out: out as object } })
        .boxes.create("a", "j", "1h")
        .catch((error: unknown) => error)) as Error;
    const refusal = async (code: number, its: object) => {
      const error = await failing(code, { error: { message: "no", ...its } });
      return error instanceof StartRefused ? [error.message, error.ends, error.afterMs] : error.message;
    };
    const why = "`instabox create` failed: no";
    // No host has room, too many starts, and as many boxes as the plan has: at once, or in all.
    expect(await refusal(75, { code: "no_capacity", retryable: true, retryAfterSeconds: 60 })).toEqual([
      ...[why, true, 60_000],
    ]);
    expect(await refusal(5, { code: "rate_limited", retryable: true, retryAfterSeconds: 7 })).toEqual([
      why,
      true,
      7000,
    ]);
    expect(await refusal(5, { code: "concurrency_limit", retryable: false })).toEqual([why, true, undefined]);
    expect(await refusal(5, { code: "quota_exceeded", retryable: false })).toEqual([why, true, undefined]);
    // Someone has to do something about these.
    expect(await refusal(1, { code: "no_capacity", retryable: false })).toEqual([why, false, undefined]);
    expect(await refusal(5, { code: "credit_exhausted" })).toEqual([why, false, undefined]);
    expect(await refusal(5, { code: "spend_limit_reached" })).toEqual([why, false, undefined]);
    expect(await refusal(5, { code: "spec_not_allowed" })).toEqual([why, false, undefined]);
    expect(await failing(5, { error: { message: "no", code: "spec_not_allowed" } })).toBeInstanceOf(NoSize);
    // It may have made one: an answer that was lost, or that says nothing of it, whatever the exit code.
    expect(await refusal(75, { code: "internal", retryable: true })).toBe(why);
    expect(await refusal(75, { code: "host_unavailable", retryable: true })).toBe(why);
    expect(await refusal(6, { code: "create_timeout" })).toBe(why);
    expect(await refusal(5, { code: "toString" })).toBe(why);
    expect(await failing(75, "not json")).not.toBeInstanceOf(StartRefused);
    expect(await failing(5, {})).not.toBeInstanceOf(StartRefused);
  });

  it("finds a job's boxes by their tag, each checked again", async () => {
    const listed = [
      { id: "m_1", metadata: { [JOB_TAG]: "j1" } },
      { id: "m_2", metadata: { [JOB_TAG]: "j2" } },
      { id: "m_3" },
      null,
    ];
    const { boxes, asked } = fake({ ls: { code: 0, out: listed } });
    expect(await boxes.tagged("j1")).toEqual(["m_1"]);
    expect(asked[0]).toEqual(["instabox", "ls", "--meta", `${JOB_TAG}=j1`, "--json"]);
    await expect(fake({ ls: { code: 0, out: {} } }).boxes.tagged("j1")).rejects.toThrow("didn't list boxes");
    await expect(fake({ ls: { code: 1 } }).boxes.tagged("j1")).rejects.toThrow("`instabox ls` failed");
  });

  it("says a box's job and state, and when there is no such box", async () => {
    const get = (out: unknown) => fake({ get: { code: 0, out } }).boxes.info("m_1");
    expect(await get({ state: "running", metadata: { [JOB_TAG]: "j1" } })).toEqual({ job: "j1", state: "running" });
    expect(await get({ state: "stopped", metadata: {} })).toEqual({ state: "stopped" });
    expect(await get("not json")).toEqual({ state: "unknown" });
    expect(await fake({ get: { code: 4, out: error("not_found", "no") } }).boxes.info("m_1")).toBeNull();
    await expect(fake({ get: { code: 75 } }).boxes.info("m_1")).rejects.toThrow("`instabox get` failed");
  });

  it("pushes a folder's files into the box's folder", async () => {
    const { boxes, asked } = fake({ push: { code: 0, out: {} } });
    await boxes.push("m_1", "/tmp/x/", BOX_DIR);
    expect(asked[0]).toEqual(["instabox", "push", "-p", "m_1", "/tmp/x/", BOX_DIR, "--json"]);
    await expect(fake({ push: { code: 4 } }).boxes.push("m_1", "/tmp/x", BOX_DIR)).rejects.toBeInstanceOf(NoBox);
    await expect(fake({ push: { code: 1 } }).boxes.push("m_1", "/tmp/x", BOX_DIR)).rejects.toThrow("push` failed");
  });

  it("runs a script there, its own exit code told from the CLI's", async () => {
    const { boxes, asked } = fake({ exec: { code: 4, out: { exitCode: 4, stdout: "running\n" } } });
    expect(await boxes.run("m_1", "echo running")).toEqual({ code: 4, out: "running\n" });
    expect(asked[0]).toEqual(["instabox", "exec", "m_1", "--timeout", "60", "--json", "--", "echo running"]);
    expect(await fake({ exec: { code: 0, out: { exitCode: 0 } } }).boxes.run("m_1", "x")).toEqual({ code: 0, out: "" });
    await expect(
      fake({ exec: { code: 4, out: error("not_found", "no box") } }).boxes.run("m_1", "x"),
    ).rejects.toBeInstanceOf(NoBox);
    await expect(
      fake({ exec: { code: 75, out: error("host_unavailable", "later") } }).boxes.run("m_1", "x"),
    ).rejects.toThrow("`instabox exec` failed: later");
  });

  it("starts a command in the background", async () => {
    const { boxes, asked } = fake({ "exec --background": { code: 0, out: { jobId: "f1", pid: 3 } } });
    await boxes.start("m_1", "bash job.sh");
    expect(asked[0]).toEqual(["instabox", "exec", "--background", "m_1", "--json", "--", "bash job.sh"]);
    await expect(fake({ "exec --background": { code: 4 } }).boxes.start("m_1", "x")).rejects.toBeInstanceOf(NoBox);
    await expect(fake({ "exec --background": { code: 1 } }).boxes.start("m_1", "x")).rejects.toThrow("failed");
  });

  it("pulls a file, and deletes a box (one not there is gone already)", async () => {
    const { boxes, asked } = fake({ pull: { code: 0 }, rm: { code: 0 } });
    expect(await boxes.pull("m_1", `${BOX_DIR}/log`, "/tmp/log")).toBe(true);
    await boxes.remove("m_1");
    expect(asked).toEqual([
      ["instabox", "pull", "m_1", `${BOX_DIR}/log`, "/tmp/log", "--json"],
      ["instabox", "rm", "--yes", "m_1", "--json"],
    ]);
    expect(await fake({ pull: { code: 4 } }).boxes.pull("m_1", "a", "b")).toBe(false);
    await expect(fake({ pull: { code: 1 } }).boxes.pull("m_1", "a", "b")).rejects.toThrow("pull` failed");
    await fake({ rm: { code: 4 } }).boxes.remove("m_1");
    await expect(fake({ rm: { code: 1 } }).boxes.remove("m_1")).rejects.toThrow("rm` failed");
  });

  it("stops pulling when told to", async () => {
    let given: AbortSignal | undefined;
    const boxes = instaboxCli(async (_command, _input, signal) => {
      given = signal;
      return { code: 0, out: "{}" };
    });
    const { signal } = new AbortController();
    await boxes.pull("m_1", "a", "b", signal);
    expect(given).toBe(signal);
  });

  it("is looked for where its installer puts it too", () => {
    expect(instaboxPath({ PATH: "/usr/bin:/bin", HOME: "/home/u" })).toBe("/usr/bin:/bin:/home/u/.local/bin");
    expect(instaboxPath({ HOME: "" })).toBe("");
    expect(instaboxPath({})).toBe("");
  });
});

describe("the commits sent to a box", () => {
  const git = gitWith({ ...process.env, GIT_TERMINAL_PROMPT: "0" });
  let dir: string;
  let origin: string;
  let work: string;
  let mirrors: string;
  const run = async (at: string, ...args: string[]) => {
    const done = await git(["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], at);
    if (done.code !== 0) throw new Error(done.err);
    return done.out;
  };
  const commit = async (file: string) => {
    writeFileSync(join(work, file), file);
    await run(work, "add", "-A");
    await run(work, "commit", "-q", "-m", file);
    return run(work, "rev-parse", "HEAD");
  };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "tl-mirror-"));
    origin = join(dir, "origin.git");
    work = join(dir, "work");
    mirrors = join(dir, "mirrors");
    await run(dir, "init", "-q", "--bare", "-b", "main", origin);
    await run(dir, "clone", "-q", origin, work);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("are the commit with its history and the remote's branches, fetched by this machine", async () => {
    const first = await commit("a");
    await run(work, "push", "-q", "origin", "HEAD:main");
    const second = await commit("b");
    await run(work, "push", "-q", "origin", "HEAD:feature");
    const commits = mirrorCommits(mirrors, git);
    const into = mkdtempSync(join(dir, "into-"));
    expect(await commits.bundle(origin, second, "job/j1", into)).toBe(true);
    // What the box does with it: every ref, then the commit checked out.
    const box = join(dir, "box");
    await run(dir, "init", "-q", box);
    await run(box, "fetch", "-q", join(into, "job.bundle"), "refs/*:refs/*");
    const refs = (await run(box, "for-each-ref", "--format=%(refname) %(objectname)")).split("\n").sort();
    expect(refs).toEqual([
      `refs/remotes/origin/feature ${second}`,
      `refs/remotes/origin/main ${first}`,
      `refs/towerline/job/j1 ${second}`,
    ]);
    // The mirror keeps no ref of the job.
    const mirror = join(mirrors, readdirSync(mirrors)[0] as string);
    expect(await run(mirror, "for-each-ref", "refs/towerline")).toBe("");
  });

  it("are fetched from a remote that is a path from its repository's folder, whichever folder asks", async () => {
    const first = await commit("a");
    await run(work, "push", "-q", "origin", "HEAD:main");
    // Deeper than the mirrors: read from their folder, the path leads elsewhere.
    const deep = join(dir, "a", "b", "web");
    await run(dir, "clone", "-q", origin, deep);
    await run(dir, "clone", "-q", "--bare", origin, join(deep, "own.git"));
    mkdirSync(join(deep, "src"));
    const linked = join(dir, "linked");
    await run(deep, "worktree", "add", "-q", linked);
    const madeIn = async (cwd: string) => (await madeFor({}, { ...realSystem(), cwd })).repo;
    const real = realpathSync(dir);
    for (const [remote, whole] of [
      ["../../../origin.git", join(real, "origin.git")],
      ["./own.git", join(real, "a/b/web/own.git")],
      ["own.git", join(real, "a/b/web/own.git")],
    ] as const) {
      await run(deep, "remote", "set-url", "origin", remote);
      for (const cwd of [deep, join(deep, "src"), linked]) expect(await madeIn(cwd)).toBe(whole);
      const into = mkdtempSync(join(dir, "into-"));
      expect(await mirrorCommits(mirrors, git).bundle(whole, first, "job/j1", into)).toBe(true);
    }
    // Where a worktree's own folder leads to another repository, that is the one git asks from there.
    const other = join(dir, "x", "origin.git");
    await run(dir, "clone", "-q", "--bare", origin, other);
    await run(deep, "remote", "set-url", "origin", "../../../origin.git");
    const further = join(dir, "x", "a", "b", "further");
    await run(deep, "worktree", "add", "-q", further);
    await run(further, "ls-remote", "origin");
    expect(await madeIn(further)).toBe(join(real, "x", "origin.git"));
    // A folder that is no repository isn't: git asks nothing of it.
    for (const remote of ["../../..", "../plain"]) {
      await run(deep, "remote", "set-url", "origin", remote);
      mkdirSync(join(dir, "x", "a", "b", "plain"), { recursive: true });
      expect(await madeIn(further)).toBe(join(real, "a", "b", "web", remote));
    }
    // A submodule's git folder is elsewhere, and says where its main working tree is.
    const outer = join(dir, "outer");
    await run(dir, "clone", "-q", origin, outer);
    await run(outer, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", origin, "in/web");
    const module = join(outer, "in", "web");
    await run(module, "remote", "set-url", "origin", "../web.git");
    await run(module, "worktree", "add", "-q", join(dir, "of-module"));
    // One with worktrees alone: its paths are from its own folder.
    const bare = join(dir, "bare", "web.git");
    await run(dir, "clone", "-q", "--bare", origin, bare);
    await run(bare, "remote", "set-url", "origin", "../up.git");
    await run(bare, "worktree", "add", "-q", join(dir, "of-bare"), "main");
    // One that doesn't say where its working tree is: the path stays as it is, never another's.
    const apart = join(dir, "apart");
    await run(dir, "clone", "-q", "--separate-git-dir", join(dir, "apart-git"), origin, apart);
    await run(apart, "remote", "set-url", "origin", "../up.git");
    await run(apart, "worktree", "add", "-q", join(dir, "of-apart"));
    for (const [cwd, whole] of [
      [module, join(real, "outer/in/web.git")],
      [join(dir, "of-module"), join(real, "outer/in/web.git")],
      [join(dir, "of-bare"), join(real, "bare/up.git")],
      [bare, join(real, "bare/up.git")],
      [apart, join(real, "up.git")],
      [join(dir, "of-apart"), "../up.git"],
    ] as const) {
      expect([cwd, await madeIn(cwd)]).toEqual([cwd, whole]);
    }
    for (const remote of ["git@host:owner/repo.git", "~/repo.git", "file:///srv/repo.git", "/srv/repo.git"]) {
      await run(deep, "remote", "set-url", "origin", remote);
      expect(await madeIn(deep)).toBe(remote);
    }
  });

  it("come from the address itself alone when they must, not from one it sends git on to", async () => {
    const [web, secret] = ["web", "secret"].map((name) => join(dir, `${name}.git`)) as [string, string];
    const first = await commit("a");
    await run(work, "push", "-q", "origin", "HEAD:main");
    await run(dir, "clone", "-q", "--bare", origin, web);
    await commit("not for that machine");
    await run(work, "push", "-q", "origin", "HEAD:main");
    await run(dir, "clone", "-q", "--bare", origin, secret);
    for (const repo of [web, secret]) await run(repo, "update-server-info");
    let sendsOn = false;
    const server: Bun.Server<undefined> = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req): Promise<Response> => {
        const { pathname, search } = new URL(req.url);
        if (sendsOn && pathname === "/web.git/info/refs")
          return Response.redirect(`http://localhost:${server.port}/secret.git/info/refs${search}`, 302);
        const file = Bun.file(join(dir, pathname));
        return (await file.exists()) ? new Response(await file.bytes()) : new Response("no", { status: 404 });
      },
    });
    try {
      const address = `http://127.0.0.1:${server.port}/web.git`;
      let exact = false;
      const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: join(dir, "gitconfig") };
      const commits = mirrorCommits(mirrors, gitWith(env), () => exact);
      const branches = async () => {
        const [into, box] = [mkdtempSync(join(dir, "into-")), mkdtempSync(join(dir, "box-"))];
        await commits.bundle(address, first, "job/j", into);
        await run(box, "init", "-q");
        await run(box, "fetch", "-q", join(into, "job.bundle"), "refs/*:refs/*");
        return run(box, "log", "--format=%s", "refs/remotes/origin/main");
      };
      sendsOn = true;
      expect(await branches()).toContain("not for that machine");
      // Whatever this machine's git is set to do for that host.
      await run(
        dir,
        "config",
        "--file",
        join(dir, "gitconfig"),
        `http.http://127.0.0.1:${server.port}/.followRedirects`,
        "true",
      );
      // From now on it must: git says it was sent on, and what came so before is in no bundle.
      exact = true;
      await expect(branches()).rejects.toThrow("`git fetch` failed: ");
      sendsOn = false;
      expect(await branches()).not.toContain("not for that machine");
    } finally {
      await server.stop(true);
    }
  });

  it("aren't there before the remote has the commit, and fetch by id one on no branch", async () => {
    await commit("a");
    await run(work, "push", "-q", "origin", "HEAD:main");
    const local = await commit("b");
    const commits = mirrorCommits(mirrors, git);
    expect(await commits.bundle(origin, local, "job/j1", mkdtempSync(join(dir, "into-")))).toBe(false);
    // On the remote, under no branch (a pull request's ref), and asked for by its id.
    await run(work, "push", "-q", "origin", "HEAD:refs/pull/1/head");
    await run(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
    expect(await commits.bundle(origin, local, "job/j1", mkdtempSync(join(dir, "into-")))).toBe(true);
  });

  it("are made one at a time for a repository, and say why a fetch failed", async () => {
    const first = await commit("a");
    await run(work, "push", "-q", "origin", "HEAD:main");
    const commits = mirrorCommits(mirrors, git);
    const both = await Promise.all(
      ["j1", "j2"].map((id) => commits.bundle(origin, first, `job/${id}`, mkdtempSync(join(dir, "into-")))),
    );
    expect(both).toEqual([true, true]);
    await expect(commits.bundle(join(dir, "nowhere"), first, "job/j3", dir)).rejects.toThrow("`git fetch` failed");
    // One that failed doesn't hold up the next.
    expect(await commits.bundle(origin, first, "job/j4", mkdtempSync(join(dir, "into-")))).toBe(true);
    // Two targets (two providers' jobs at once) send from the same mirrors, the first time too: one at a time.
    const fresh = join(dir, "fresh");
    const two = await Promise.all(
      ["j5", "j6"].map((id) =>
        mirrorCommits(fresh, git).bundle(origin, first, `job/${id}`, mkdtempSync(join(dir, "into-"))),
      ),
    );
    expect(two).toEqual([true, true]);
    // A mirror that can't be made.
    writeFileSync(join(dir, "file"), "");
    await expect(mirrorCommits(join(dir, "file"), git).bundle(origin, first, "x", dir)).rejects.toThrow();
  });
});

/** Boxes in memory: what each was given and said, and what the target asked. */
function fakeBoxes() {
  // `state`: what its job's script says (`running`, `done`, `gone`); `box`: the box's own state (running when unsaid).
  const boxes = new Map<
    string,
    { job?: string; files: Record<string, string>; state: string; log?: string; box?: string }
  >();
  const asked: string[] = [];
  const fail: Partial<Record<keyof Boxes, Error>> = {};
  let made = 0;
  const failing = (what: keyof Boxes) => {
    const error = fail[what];
    if (error !== undefined) throw error;
  };
  const api: Boxes = {
    async ready() {
      failing("ready");
      return undefined;
    },
    async plan() {
      failing("plan");
      return { boxes: 1 };
    },
    async create(name, job, _, size, plan) {
      asked.push(`create ${name} ${job}${size === undefined ? "" : ` ${size}`}${plan?.isPaid ? " paid" : ""}`);
      failing("create");
      const id = `m_${++made}`;
      boxes.set(id, { job, files: {}, state: "new" });
      return id;
    },
    async tagged(job) {
      asked.push(`tagged ${job}`);
      failing("tagged");
      return [...boxes].filter(([, b]) => b.job === job).map(([id]) => id);
    },
    async info(box) {
      failing("info");
      const b = boxes.get(box);
      if (b === undefined) return null;
      const state = b.box ?? "running";
      return b.job === undefined ? { state } : { job: b.job, state };
    },
    async push(box, folder, into) {
      asked.push(`push ${box} ${into}`);
      failing("push");
      const b = boxes.get(box);
      if (b === undefined) throw new NoBox(box);
      for (const f of readdirSync(folder)) b.files[f] = readFileSync(join(folder, f), "utf8");
    },
    async run(box, script) {
      const what = script.includes("touch cancel") ? "cancel" : script.includes("> seen") ? "status" : "cut";
      asked.push(`run ${box} ${what}`);
      failing("run");
      const b = boxes.get(box);
      if (b === undefined) throw new NoBox(box);
      if (b.box !== undefined && b.box !== "running") throw new Error(`box ${box} is ${b.box}`);
      if (script.includes("touch cancel")) b.state = "canceling";
      return { code: 0, out: `${b.state}\n` };
    },
    async start(box, command) {
      asked.push(`start ${box} ${command}`);
      failing("start");
      (boxes.get(box) as { state: string }).state = "running";
    },
    async pull(box, file, to) {
      asked.push(`pull ${box} ${file}`);
      failing("pull");
      const log = boxes.get(box)?.log;
      if (log === undefined) return false;
      writeFileSync(to, log);
      return true;
    },
    async remove(box) {
      asked.push(`remove ${box}`);
      failing("remove");
      boxes.delete(box);
    },
  };
  return { api, boxes, asked, fail };
}

function target(more: Partial<ConstructorParameters<typeof InstaboxTarget>[0]> = {}) {
  const fake = fakeBoxes();
  let now = 0;
  let pushed = true;
  const bundled: string[] = [];
  const commits: Commits = {
    async bundle(repo, commit, name, into) {
      bundled.push(`${repo} ${commit} ${name}`);
      if (!pushed) return false;
      writeFileSync(join(into, "job.bundle"), "bundle");
      return true;
    },
  };
  const instabox = new InstaboxTarget({
    boxes: fake.api,
    commits,
    version: "1.2.3",
    now: () => now,
    // Its time goes on at once; what is on its way meanwhile comes.
    sleep: async (ms) => {
      now += ms;
      await Bun.sleep(1);
    },
    ...more,
  });
  return {
    instabox,
    ...fake,
    bundled,
    later: (ms: number) => {
      now += ms;
    },
    setPushed: (p: boolean) => {
      pushed = p;
    },
  };
}

describe("the Instabox target", () => {
  it("runs a pushed commit of a workflow job, on Linux, one at a time", () => {
    const { instabox } = target();
    expect(instabox.name).toBe("instabox");
    expect(instabox.runsJobs).toBe(true);
    expect(instabox.systems).toEqual(["linux"]);
    expect(instabox.refuses(request)).toBeUndefined();
    const { commit: _, ...noCommit } = request;
    expect(instabox.refuses(noCommit)).toContain("no commit");
    expect(instabox.refuses({ ...request, dirty: true })).toContain("working tree has changes");
    const { repo: __, ...noRepo } = request;
    expect(instabox.refuses(noRepo)).toContain("no repository");
    expect(instabox.refuses({ ...request, steps: { ...steps, pushed: false } })).toBe("its commit isn't pushed yet");
    expect(instabox.refuses({ ...request, background: true, steps: { ...steps, pushed: false } })).toBeUndefined();
    expect(instabox.fits()).toBe(true);
    expect(instabox.hasRoom(job(), [])).toBe(true);
    expect(instabox.hasRoom(job(), [job()])).toBe(false);
  });

  it("runs as many boxes at once as its plan does, or fewer when told", async () => {
    const at = async (plan: number | undefined, room?: number) => {
      const fake = fakeBoxes();
      fake.api.plan = async () => (plan === undefined ? {} : { boxes: plan });
      const instabox = new InstaboxTarget({
        boxes: fake.api,
        commits: { bundle: async () => true },
        version: "1",
        room: () => room,
      });
      // One until its plan is known.
      expect(instabox.room).toBe(1);
      await instabox.check();
      return instabox;
    };
    const paid = await at(5);
    expect(paid.room).toBe(5);
    expect(paid.hasRoom(job(), [job(), job(), job(), job()])).toBe(true);
    expect(paid.hasRoom(job(), [job(), job(), job(), job(), job()])).toBe(false);
    expect((await at(5, 2)).room).toBe(2);
    // A plan that doesn't say is one box, or as many as the user says: never said to be what the plan has.
    const unsaid = await at(undefined);
    expect([unsaid.room, unsaid.plan, (await at(undefined, 3)).room]).toEqual([1, undefined, 3]);
    expect((await at(1)).room).toBe(1);
  });

  it("makes boxes of the size its user chose, as it is at each start, while its plan has it", async () => {
    const fake = fakeBoxes();
    let [size, sizes]: [string | undefined, string[] | undefined] = [undefined, undefined];
    const instabox = new InstaboxTarget({
      boxes: { ...fake.api, plan: async () => ({ boxes: 1, ...(sizes === undefined ? {} : { sizes }) }) },
      commits: { bundle: async () => true },
      version: "1",
      size: () => size,
    });
    await instabox.check();
    await instabox.start(job({ id: "j1" }));
    size = "8x16";
    await instabox.start(job({ id: "j2" }));
    expect(fake.asked.filter((what) => what.startsWith("create")).map((what) => what.split(" ").slice(2))).toEqual([
      ["j1"],
      ["j2", "8x16"],
    ]);
    // Not known yet whether it has it, or it does: jobs may go there.
    expect(instabox.unavailable()).toBeUndefined();
    sizes = ["4x8", "8x16"];
    await instabox.check();
    expect([instabox.unavailable(), instabox.sizes, instabox.size]).toEqual([undefined, sizes, "8x16"]);
    sizes = ["4x8"];
    await instabox.check();
    expect(instabox.unavailable()).toBe(
      "its plan has no box of 8 processors, 16 GB: choose another size (`towerline config set size.instabox 4x8`), or unset it",
    );
    size = undefined;
    expect(instabox.unavailable()).toBeUndefined();
  });

  /** A job that asks for a size of box itself. */
  const asks = (size: string) => ({ ...request, steps: { ...steps, sizes: { boat: "1x2", instabox: size } } });

  it("makes a box of the size a job asks for itself, over the one its user chose", async () => {
    const { api, asked } = fakeBoxes();
    const commits = { bundle: async () => true };
    const instabox = new InstaboxTarget({ boxes: api, commits, version: "1", size: () => "2x4" });
    await instabox.check();
    await instabox.start(job({ ...asks("8x16"), id: "j1" }));
    await instabox.start(job({ id: "j2" }));
    expect(asked.filter((what) => what.startsWith("create")).map((what) => what.split(" ").slice(2))).toEqual([
      ["j1", "8x16"],
      ["j2", "2x4"],
    ]);
  });

  it("refused a size that a job asks for itself sends that job alone to its next target, or fails it", async () => {
    const { api, asked } = fakeBoxes();
    const { create } = api;
    // Its plan never said its sizes, or had this one when a run last looked.
    api.create = async (name, its, after, size, plan) => {
      const id = await create(name, its, after, size, plan);
      if (size !== "8x16") return id;
      await api.remove(id);
      throw new NoSize("no such size", { ends: false });
    };
    let size: string | undefined;
    const commits = { bundle: async () => true };
    const instabox = new InstaboxTarget({ boxes: api, commits, version: "1", size: () => size });
    await instabox.check();
    const boat = new FakeTarget("boat");
    const q = new Queue(new Store(":memory:"), { slots: 1, followMs: 5, targets: [instabox, boat] });
    const said: Event[] = [];
    const moved = q.submit({ ...asks("8x16"), targets: ["instabox", "boat"] }, (event) => void said.push(event));
    await until("it to run on the next", () => q.get(moved.id)?.state === "running" && boat.started.length === 1);
    expect([q.get(moved.id)?.target, said.map(({ event }) => event)]).toEqual(["boat", ["queued", "started"]]);
    // Not asked again for what it refused: one that could run nowhere else isn't taken.
    expect(() => q.submit(asks("8x16"), () => {})).toThrow("its plan has no box of 8 processors, 16 GB");
    // The others go on there: nothing was refused them.
    expect(q.targets().find((t) => t.name === "instabox")?.full).toBeUndefined();
    const other = q.submit(asks("4x8"), () => {});
    await until("another to run there", () => q.get(other.id)?.state === "running");
    await q.close();

    // Asked again once its plan was looked at, and then it says why it fails.
    await instabox.check();
    const error = (await instabox.start(job(asks("8x16"))).catch((error: unknown) => error)) as Error;
    expect([error.message, error instanceof StartRefused]).toEqual(["no such size", false]);
    // The size that its user chose is every job's: refused, no job starts there for a while.
    size = "8x16";
    expect(await instabox.start(job()).catch((error: unknown) => error)).toBeInstanceOf(StartRefused);
    expect(asked.filter((what) => what.startsWith("create"))).toHaveLength(4);
  });

  it("believes the check that began last, as its key may have changed since the others did", async () => {
    const answers: ((why: string | undefined) => void)[] = [];
    const { api } = fakeBoxes();
    api.ready = () => new Promise((resolve) => answers.push(resolve));
    const plans = [
      { boxes: 9, sizes: ["4x8", "8x16"] },
      { boxes: 2, sizes: ["4x8"] },
    ];
    api.plan = async () => plans.shift() ?? { boxes: 1 };
    const instabox = new InstaboxTarget({ boxes: api, commits: { bundle: async () => true }, version: "1" });
    const [before, after] = [instabox.check(), instabox.check()];
    await Bun.sleep(0);
    answers[1]?.(undefined);
    await after;
    expect([instabox.plan, instabox.sizes]).toEqual([9, ["4x8", "8x16"]]);
    // Nor what the plan of that key has.
    answers[0]?.(undefined);
    await before;
    expect([plans.length, instabox.unavailable(), instabox.plan, instabox.sizes]).toEqual([
      0,
      undefined,
      9,
      ["4x8", "8x16"],
    ]);
    // But one that takes longer than the time between two still counts: the next hasn't answered.
    const [slow, next] = [instabox.check(), instabox.check()];
    await Bun.sleep(0);
    answers[2]?.("it didn't answer in 10 minutes");
    await slow;
    expect(instabox.unavailable()).toBe("it didn't answer in 10 minutes");
    answers[3]?.(undefined);
    await next;
    expect(instabox.unavailable()).toBeUndefined();
  });

  it("says whether it can make boxes, from what it checked last", async () => {
    const { instabox, fail } = target();
    expect(instabox.unavailable()).toBe("not checked yet");
    await instabox.check();
    expect(instabox.unavailable()).toBeUndefined();
    fail.ready = new Error("no network");
    await instabox.check();
    expect(instabox.unavailable()).toBe("Instabox couldn't be asked: no network");
    delete fail.ready;
    fail.plan = new Error("no usage");
    await instabox.check();
    expect(instabox.unavailable()).toBe("Instabox couldn't be asked: no usage");
  });

  it("makes a box as its plan is, by what that said last", async () => {
    const { instabox, api, asked } = target();
    await instabox.start(job());
    const plans = [{ isPaid: true }, { isPaid: false }];
    api.plan = async () => plans.shift() as Plan;
    await instabox.check();
    await instabox.start(job({ id: "j2" }));
    await instabox.check();
    await instabox.start(job({ id: "j3" }));
    expect(asked.filter((what) => what.startsWith("create"))).toEqual([
      ...["create tl-j1 j1", "create tl-j2 j2 paid", "create tl-j3 j3"],
    ]);
  });

  it("starts a job on a new box: its commit, its recipe and the script, which runs in the background", async () => {
    const { instabox, boxes, asked, bundled } = target();
    const started = await instabox.start(job({ steps: { ...steps, tools: { node: { version: "24" } } } }));
    expect(started).toEqual({ log: null, remote: { id: "m_1" } });
    expect(bundled).toEqual([`${request.repo} ${COMMIT} job/j1`]);
    expect(asked).toEqual(["create tl-j1 j1", `push m_1 ${BOX_DIR}`, `start m_1 bash ${BOX_DIR}/job.sh`]);
    const files = (boxes.get("m_1") as { files: Record<string, string> }).files;
    expect(Object.keys(files).sort()).toEqual([
      ...["commit", "first.sh", "job.bundle", "job.sh", "repo", "spec.json", "version"],
    ]);
    expect([files["job.sh"], files["first.sh"]]).toEqual([JOB_SCRIPT, folderOff()]);
    expect(JSON.parse(files["spec.json"] as string)).toEqual({ ...steps.spec, result: `${BOX_DIR}/result.json` });
    expect([files.version, files.commit, files.repo]).toEqual(["1.2.3", COMMIT, request.repo as string]);
    const other = target();
    const { steps: ___, ...command } = job();
    await expect(other.instabox.start(command)).rejects.toThrow("isn't a workflow job");
  });

  it("tells the box where its commit's large files are, once the rest is there", async () => {
    const asked: string[] = [];
    const address = (nth: number) => `https://codeload.github.com/acme/web/legacy.tar.gz/${COMMIT}?token=T${nth}`;
    let answers: (string | undefined)[] = [address(1), address(2)];
    const split = (isLarge: boolean) =>
      target({
        archives: async (repo, commit) => {
          asked.push(`${repo} ${commit}`);
          return answers.shift();
        },
        commits: {
          async bundle(_repo, _commit, _name, into, _signal, hasArchive) {
            writeFileSync(join(into, "job.bundle"), "bundle");
            if (isLarge && (await hasArchive?.())) writeFileSync(join(into, LARGE_LIST), `${COMMIT}\tfilm.mp4\n`);
            return true;
          },
        },
      });
    const { instabox, boxes, asked: done } = split(true);
    await instabox.start(job());
    // Once to know that there is one, and again for an address that is as new as can be.
    expect(asked).toEqual(Array(2).fill(`${request.repo} ${COMMIT}`));
    expect(done).toEqual([
      ...["create tl-j1 j1", `push m_1 ${BOX_DIR}`, `push m_1 ${BOX_DIR}`, `start m_1 bash ${BOX_DIR}/job.sh`],
    ]);
    const files = (boxes.get("m_1") as { files: Record<string, string> }).files;
    expect(files[LARGE_SCRIPT]).toBe(largeScript(BOX_DIR));
    expect(files[ARCHIVE_LINK]).toBe(`url = "${address(2)}"\n`);
    // An answer that doesn't come is asked for again.
    const [first, none] = [address(1), undefined];
    answers = [first, none, none, address(2)];
    await split(true).instabox.start(job());
    expect(answers).toEqual([]);
    // An address that isn't there any more: the box can do nothing, and goes.
    answers = [first, none, none, none, none, none, first];
    const gone = split(true);
    await expect(gone.instabox.start(job())).rejects.toThrow("gave no address of its large files");
    expect([answers, gone.boxes.size]).toEqual([[first], 0]);
    // With none to begin with, or nothing large, all of it is sent.
    answers = [];
    const whole = split(true);
    await whole.instabox.start(job());
    answers = [address(1)];
    const small = split(false);
    await small.instabox.start(job());
    for (const its of [whole, small]) {
      expect(its.asked.filter((one) => one.startsWith("push"))).toHaveLength(1);
      const names = Object.keys((its.boxes.get("m_1") as { files: Record<string, string> }).files);
      expect(names.filter((name) => [LARGE_LIST, LARGE_SCRIPT, ARCHIVE_LINK].includes(name))).toEqual([]);
    }
  });

  it("waits for a background run's commit to be pushed, and fails a foreground one's at once", async () => {
    const waiting = target({ pushWaitMs: 20_000, pushPollMs: 5_000 });
    waiting.setPushed(false);
    await expect(waiting.instabox.start(job({ background: true }))).rejects.toBeInstanceOf(StartCanceled);
    expect(waiting.bundled).toHaveLength(5);
    // It says when it waits, and that it asks once the commit came: never for one that is there.
    const turns: string[] = [];
    const turn = { waits: () => void turns.push("waits"), asks: () => void turns.push("asks") };
    await waiting.instabox.start(job({ background: true }), turn).catch(() => {});
    expect(turns).toEqual(["waits"]);
    expect(waiting.asked).toEqual([]);
    const coming = target({ sleep: async () => coming.setPushed(true) });
    coming.setPushed(false);
    await coming.instabox.start(job({ background: true }), turn);
    await coming.instabox.start(job({ id: "j2", background: true }), turn);
    expect(turns).toEqual(["waits", "waits", "asks"]);
    const now = target();
    now.setPushed(false);
    await expect(now.instabox.start(job())).rejects.toThrow(`its commit isn't on ${request.repo}`);
  });

  it("leaves no box behind when a start fails", async () => {
    const creating = target();
    creating.fail.create = new Error("one box at a time");
    await expect(creating.instabox.start(job())).rejects.toThrow("one box at a time");
    expect(creating.asked).toEqual(["create tl-j1 j1", "tagged j1"]);
    const pushing = target();
    pushing.fail.push = new Error("no room on its disk");
    await expect(pushing.instabox.start(job())).rejects.toThrow("no room on its disk");
    expect(pushing.asked.at(-1)).toBe("remove m_1");
    expect(pushing.boxes.size).toBe(0);
    // A cleanup that fails says nothing over why the start failed (the box's delete time is the last word).
    const unswept = target();
    unswept.fail.create = new Error("one box at a time");
    unswept.fail.tagged = new Error("no network");
    await expect(unswept.instabox.start(job())).rejects.toThrow("one box at a time");
    // One the provider refused is said so once it is seen that no box is there; else one may be.
    const refused = target();
    refused.fail.create = new StartRefused("one box at a time");
    await expect(refused.instabox.start(job())).rejects.toBeInstanceOf(StartRefused);
    expect(refused.asked).toEqual(["create tl-j1 j1", "tagged j1"]);
    refused.fail.tagged = new Error("no network");
    const unsure = await refused.instabox.start(job()).catch((error: unknown) => error);
    expect(unsure).not.toBeInstanceOf(StartRefused);
    expect(unsure).toEqual(new Error("one box at a time"));
    const unremoved = target();
    unremoved.fail.push = new Error("no room on its disk");
    unremoved.fail.info = new Error("no network");
    await expect(unremoved.instabox.start(job())).rejects.toThrow("no room on its disk");
    expect(unremoved.boxes.size).toBe(1);
    const starting = target();
    starting.fail.start = new Error("refused");
    await expect(starting.instabox.start(job())).rejects.toThrow("refused");
    expect(starting.boxes.size).toBe(0);
  });

  it("follows a job, and when it ended keeps its log, deletes its box and says how its steps ended", async () => {
    const { instabox, boxes, asked } = target();
    const started = job({ remote: { id: "m_1" } });
    await instabox.start(started);
    expect(await statusOf(instabox, started)).toEqual({ state: "running" });
    const box = boxes.get("m_1") as { state: string; log?: string };
    box.state = "done";
    box.log = `setup\n${line({ exitCode: 0, result: "success", outputs: { a: "1" } })}`;
    expect(await statusOf(instabox, started)).toEqual({
      state: "passed",
      exitCode: 0,
      result: { result: "success", outputs: { a: "1" } },
    });
    expect(asked.slice(-3)).toEqual(["run m_1 status", `pull m_1 ${BOX_DIR}/log`, "remove m_1"]);
    expect(boxes.size).toBe(0);
    expect(await instabox.logs(started)).toBe(box.log);
  });

  it("says a job failed, was canceled, or ran nothing, from its result line", async () => {
    const ends = async (log: string | undefined) => {
      const { instabox, boxes } = target();
      const started = job({ remote: { id: "m_1" } });
      await instabox.start(started);
      const box = boxes.get("m_1") as { state: string; log?: string };
      box.state = "done";
      if (log !== undefined) box.log = log;
      return statusOf(instabox, started);
    };
    expect(await ends(line({ exitCode: 1, result: "failure", outputs: {} }))).toMatchObject({
      state: "failed",
      exitCode: 1,
    });
    expect(await ends(line({ exitCode: 143, result: "cancelled", outputs: {} }))).toMatchObject({ state: "canceled" });
    // Success said with another exit code isn't a pass.
    expect(await ends(line({ exitCode: 2, result: "success", outputs: {} }))).toMatchObject({ state: "failed" });
    expect(await ends(line({ exitCode: null }))).toEqual({ state: "failed", exitCode: null });
    expect(await ends("no line")).toEqual({ state: "failed", exitCode: null });
    expect(await ends(undefined)).toEqual({ state: "failed", exitCode: null });
  });

  it("says a job whose box or script is gone is lost, and what can't be asked is asked again", async () => {
    const { instabox, boxes, fail } = target();
    const started = job({ remote: { id: "m_1" } });
    await instabox.start(started);
    const box = boxes.get("m_1") as { state: string; log?: string };
    box.state = "gone";
    box.log = "half a log";
    expect(await statusOf(instabox, started)).toEqual({ state: "lost", exitCode: null });
    expect(await instabox.logs(started)).toBe("half a log");
    expect(await statusOf(instabox, started)).toEqual({ state: "lost", exitCode: null });
    // A box that can't be asked now.
    await instabox.start(started);
    fail.run = new Error("host unavailable");
    await expect(statusOf(instabox, job({ remote: { id: "m_2" } }))).rejects.toThrow("host unavailable");
    delete fail.run;
    (boxes.get("m_2") as { state: string }).state = "something else";
    await expect(statusOf(instabox, job({ remote: { id: "m_2" } }))).rejects.toThrow("its box didn't say how it is");
  });

  it("keeps an ended job's log while its box can't be deleted, and never deletes a box of another job", async () => {
    const { instabox, boxes, asked, fail } = target();
    const started = job({ remote: { id: "m_1" } });
    await instabox.start(started);
    const box = boxes.get("m_1") as { state: string; log?: string; job?: string };
    box.state = "done";
    box.log = line({ exitCode: 0, result: "success", outputs: {} });
    fail.remove = new Error("try later");
    await expect(statusOf(instabox, started)).rejects.toThrow("try later");
    delete fail.remove;
    expect(await statusOf(instabox, started)).toMatchObject({ state: "passed" });
    // The log was read once.
    expect(asked.filter((a) => a.startsWith("pull"))).toHaveLength(1);
    // A box tagged with another job (or none) is left as it is.
    await instabox.start(job({ id: "j2" }));
    const other = boxes.get("m_2") as { state: string; job?: string };
    other.state = "done";
    other.job = "someone-else";
    // The job has nothing there, and ends.
    expect(await statusOf(instabox, job({ id: "j2", remote: { id: "m_2" } }))).toMatchObject({ state: "failed" });
    expect(boxes.has("m_2")).toBe(true);
  });

  describe("the files a job kept", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "tl-box-files-"));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    /** A job that ended with files on its box; `pull` is how they come. */
    async function ended(
      pull: (to: string, signal?: AbortSignal) => Promise<boolean>,
      result = "failure",
      more: Partial<ConstructorParameters<typeof InstaboxTarget>[0]> = {},
      folder: { files?: string } = { files: join(dir, "files") },
    ) {
      const made = target({ ...folder, sleep: () => Bun.sleep(5), ...more });
      const log = made.api.pull;
      made.api.pull = async (box, file, to, signal) => {
        if (file === `${BOX_DIR}/log`) return log.call(made.api, box, file, to);
        made.asked.push(`pull ${box} ${file}`);
        return pull(to, signal);
      };
      const started = job({ remote: { id: "m_1" } });
      await made.instabox.start(started);
      const box = made.boxes.get("m_1") as { state: string; log?: string; files: Record<string, string> };
      box.state = "done files";
      box.log = line({ exitCode: result === "success" ? 0 : 1, result, outputs: {} });
      made.asked.length = 0;
      return { ...made, started, spec: JSON.parse(box.files["spec.json"] as string) as { files?: string } };
    }
    const packs = (asked: readonly string[]) => asked.filter((a) => a.endsWith("files.pack"));

    it("come before its box goes, and are let go of once kept elsewhere", async () => {
      const { instabox, asked, started, spec } = await ended(async (to) => {
        writeFileSync(to, "a pack");
        return true;
      });
      expect(spec.files).toBe(`${BOX_DIR}/files.pack`);
      expect(instabox.files(started)).toBeUndefined();
      expect(await statusOf(instabox, started)).toMatchObject({ state: "failed", exitCode: 1 });
      expect(asked).toEqual([
        "run m_1 status",
        `pull m_1 ${BOX_DIR}/log`,
        `pull m_1 ${BOX_DIR}/files.pack`,
        "remove m_1",
      ]);
      const pack = join(dir, "files", "j1.pack", "pack");
      expect(instabox.files(started)).toEqual({ pack });
      expect(readFileSync(pack, "utf8")).toBe("a pack");
      instabox.kept(started);
      expect(instabox.files(started)).toBeUndefined();
      expect(readdirSync(join(dir, "files"))).toEqual([]);
    });

    it("hold up its end while they come, its box kept meanwhile, and are asked for once", async () => {
      const come = Promise.withResolvers<boolean>();
      const kept: string[] = [];
      const { instabox, api, boxes, asked, started } = await ended(() => come.promise);
      api.keep = async (box) => void kept.push(box);
      expect(await statusOf(instabox, started)).toEqual({ state: "running" });
      expect(await statusOf(instabox, started)).toEqual({ state: "running" });
      expect(boxes.size).toBe(1);
      expect(kept).toEqual(["m_1"]);
      come.resolve(true);
      expect(await statusOf(instabox, started)).toMatchObject({ state: "failed" });
      expect(boxes.size).toBe(0);
      expect(packs(asked)).toHaveLength(1);
    });

    it("that can't come don't change how it ended: why is said", async () => {
      const { instabox, boxes, started } = await ended(async () => {
        throw new Error("`instabox pull` failed: cut");
      }, "success");
      expect(await statusOf(instabox, started)).toMatchObject({ state: "passed" });
      expect(instabox.files(started)).toEqual({ why: "`instabox pull` failed: cut" });
      expect(boxes.size).toBe(0);
      // Nor when they take too long.
      const slow = await ended(() => new Promise(() => {}), "success", { copyMs: 20, copyWaitMs: 1 });
      while ((await statusOf(slow.instabox, slow.started)).state === "running") await Bun.sleep(1);
      expect(slow.instabox.files(slow.started)).toEqual({ why: expect.stringContaining("to come from its box") });
      expect(slow.boxes.size).toBe(0);
    });

    it("aren't asked for when it was canceled, nor without a folder for them", async () => {
      const canceled = await ended(async () => true, "cancelled");
      expect(await statusOf(canceled.instabox, canceled.started)).toMatchObject({ state: "canceled" });
      const nowhere = await ended(async () => true, "failure", {}, {});
      expect(nowhere.spec.files).toBeUndefined();
      expect(await statusOf(nowhere.instabox, nowhere.started)).toMatchObject({ state: "failed" });
      for (const { instabox, asked, started } of [canceled, nowhere]) {
        expect(packs(asked)).toEqual([]);
        expect(instabox.files(started)).toBeUndefined();
      }
    });

    it("aren't asked for when it is canceled once its steps ended", async () => {
      const { instabox, asked, boxes, started } = await ended(() => new Promise(() => {}), "success");
      const box = boxes.get("m_1") as { state: string };
      await instabox.cancel(started);
      // Its script had ended: a cancel changes nothing of what it says.
      box.state = "done files";
      expect(await statusOf(instabox, started)).toMatchObject({ state: "passed" });
      expect([packs(asked), instabox.files(started), boxes.size]).toEqual([[], undefined, 0]);
    });

    it("aren't asked for by an ask that comes back once the job ended", async () => {
      const { instabox, api, asked, started } = await ended(async () => true, "success");
      const slow = Promise.withResolvers<void>();
      const run = api.run;
      let asks = 0;
      api.run = async (box, script) => {
        const said = await run(box, script);
        if (++asks === 1) await slow.promise;
        return said;
      };
      const first = statusOf(instabox, started);
      expect(await statusOf(instabox, started)).toMatchObject({ state: "passed" });
      instabox.kept(started);
      slow.resolve();
      await first;
      expect(packs(asked)).toHaveLength(1);
      expect(asked.filter((a) => a.endsWith("/log"))).toHaveLength(1);
      expect(instabox.files(started)).toBeUndefined();
      expect(readdirSync(join(dir, "files"))).toEqual([]);
    });

    it("stop coming when it is canceled meanwhile, or when no one follows it any more", async () => {
      const signals: AbortSignal[] = [];
      const pull = (_: string, signal?: AbortSignal) => {
        signals.push(signal as AbortSignal);
        return new Promise<boolean>(() => {});
      };
      const canceled = await ended(pull);
      expect(await statusOf(canceled.instabox, canceled.started)).toEqual({ state: "running" });
      await canceled.instabox.cancel(canceled.started);
      expect(await statusOf(canceled.instabox, canceled.started)).toMatchObject({ state: "failed" });
      expect(canceled.instabox.files(canceled.started)).toEqual({ why: "it was canceled" });
      const left = await ended(pull);
      expect(await statusOf(left.instabox, left.started)).toEqual({ state: "running" });
      await left.instabox.abandon(left.started);
      expect(left.boxes.size).toBe(0);
      expect(signals.map((s) => s.aborted)).toEqual([true, true]);
      expect(existsSync(join(dir, "files", "j1.pack"))).toBe(false);
    });
  });

  describe("limits what a box sends and how long it stays", () => {
    /** A job that runs on a box whose log is copied by `pull`; 1,000 bytes of it are kept. */
    async function running(
      pull?: (to: string, signal: AbortSignal) => Promise<boolean>,
      more: Partial<ConstructorParameters<typeof InstaboxTarget>[0]> = {},
    ) {
      const made = target({ logMost: 1_000, ...more });
      const paths: string[] = [];
      const log = made.api.pull;
      made.api.pull = async (box, file, to, signal) => {
        paths.push(to);
        if (pull === undefined) return log.call(made.api, box, file, to);
        made.asked.push(`pull ${box} ${file}`);
        return pull(to, signal as AbortSignal);
      };
      const started = job({ remote: { id: "m_1" } });
      await made.instabox.start(started);
      made.asked.length = 0;
      const box = made.boxes.get("m_1") as { state: string; log?: string };
      /** Nothing of the logs it brought is left here. */
      const left = () => paths.filter((path) => existsSync(dirname(path)));
      return { ...made, started, box, left };
    }
    const passed = line({ exitCode: 0, result: "success", outputs: {} });
    /** Asks after a job until it ended. */
    const end = async (instabox: InstaboxTarget, started: Job) => {
      for (;;) {
        const status = await statusOf(instabox, started);
        if (status.state !== "running") return status;
        await Bun.sleep(1);
      }
    };

    it("keeps the end of a log that is too long, saying so, and ends the job as its result says", async () => {
      const { instabox, box, started, left } = await running();
      box.state = "done";
      box.log = `the start\n${"x".repeat(1_500)}\nthe end\n${passed}`;
      expect(await statusOf(instabox, started)).toMatchObject({ state: "passed", exitCode: 0 });
      const log = (await instabox.logs(started)) as string;
      expect(log).toStartWith("towerline: the start of the log is cut: its last 0 MB are kept\nxxx");
      expect(log).toEndWith(`x\nthe end\n${passed}`);
      expect(Buffer.byteLength(log)).toBeLessThanOrEqual(1_000);
      expect(left()).toEqual([]);
    });

    it("stops a log that comes without end, and fails its job, leaving nothing", async () => {
      let signal: AbortSignal | undefined;
      const { instabox, boxes, box, started, left } = await running(
        (to, its) => {
          signal = its;
          writeFileSync(to, `${passed}${"x".repeat(3_000)}`);
          return new Promise(() => {});
        },
        { sleep: () => Bun.sleep(1) },
      );
      box.state = "done";
      expect(await end(instabox, started)).toEqual({ state: "failed", exitCode: null });
      expect(signal?.aborted).toBe(true);
      expect(await instabox.logs(started)).toBe(
        "towerline: its log couldn't be brought from its box: more came than a log may be\n",
      );
      expect([boxes.size, left()]).toEqual([0, []]);
      // Nor one that takes too long.
      const slow = await running(() => new Promise(() => {}), { sleep: () => Bun.sleep(1), copyMs: 20 });
      slow.box.state = "done";
      expect(await end(slow.instabox, slow.started)).toEqual({ state: "failed", exitCode: null });
      expect(await slow.instabox.logs(slow.started)).toContain("minutes to come from its box");
      expect([slow.boxes.size, slow.left()]).toEqual([0, []]);
      // Nor what isn't a file.
      const folder = await running(async (to) => {
        mkdirSync(to);
        return true;
      });
      folder.box.state = "done";
      expect(await statusOf(folder.instabox, folder.started)).toEqual({ state: "failed", exitCode: null });
      expect(await folder.instabox.logs(folder.started)).toContain("it isn't a file");
    });

    it("brings a log once however often its job is asked after, its box kept meanwhile", async () => {
      const come = Promise.withResolvers<void>();
      const { instabox, api, asked, box, started } = await running(async (to) => {
        await come.promise;
        writeFileSync(to, passed);
        return true;
      });
      const kept: string[] = [];
      api.keep = async (id) => void kept.push(id);
      box.state = "done";
      const both = [statusOf(instabox, started), statusOf(instabox, started)];
      expect(await Promise.all(both)).toEqual([{ state: "running" }, { state: "running" }]);
      expect(await statusOf(instabox, started)).toEqual({ state: "running" });
      expect(kept.length).toBeGreaterThan(0);
      come.resolve();
      expect(await Promise.all([statusOf(instabox, started), statusOf(instabox, started)])).toContainEqual({
        state: "passed",
        exitCode: 0,
        result: { result: "success", outputs: {} },
      });
      expect(asked.filter((a) => a.startsWith("pull"))).toHaveLength(1);
      // One no one follows any more is let go of.
      const left = await running(() => new Promise(() => {}));
      left.box.state = "done";
      expect(await statusOf(left.instabox, left.started)).toEqual({ state: "running" });
      await left.instabox.abandon(left.started);
      expect([left.boxes.size, left.left()]).toEqual([0, []]);
    });

    it("asks again for a log its CLI couldn't bring, while the job has time left", async () => {
      const { instabox, boxes, box, started, fail } = await running();
      box.state = "done";
      box.log = passed;
      fail.pull = new Error("`instabox pull` failed: cut");
      await expect(statusOf(instabox, started)).rejects.toThrow("failed: cut");
      expect(boxes.size).toBe(1);
      delete fail.pull;
      expect(await statusOf(instabox, started)).toMatchObject({ state: "passed" });
      const never = await running();
      never.box.state = "done";
      never.fail.pull = new Error("`instabox pull` failed: cut");
      // This machine slept until long after the job's limit: its log is asked for again all the same, for 5 minutes.
      never.later(155 * 60_000);
      for (const minutes of [0, 4]) {
        never.later(minutes * 60_000);
        await expect(statusOf(never.instabox, never.started)).rejects.toThrow("`instabox pull` failed: cut");
      }
      expect(never.boxes.size).toBe(1);
      never.later(60_000);
      expect(await statusOf(never.instabox, never.started)).toEqual({ state: "failed", exitCode: null });
      expect(await never.instabox.logs(never.started)).toContain("couldn't be brought from its box: `instabox pull`");
      expect(never.boxes.size).toBe(0);
    });

    it("deletes a box that says its job runs past its limit, and fails the job, whatever its log says", async () => {
      const { instabox, boxes, box, asked, started, later } = await running();
      box.log = `so far\n${passed}so on`;
      // Its 120 minutes, after all that may come before them.
      later(154 * 60_000);
      expect(await statusOf(instabox, started)).toEqual({ state: "running" });
      later(60_000);
      expect(await statusOf(instabox, started)).toEqual({ state: "failed", exitCode: null });
      expect(asked.slice(-4)).toEqual(["run m_1 status", "run m_1 cut", `pull m_1 ${BOX_DIR}/log`, "remove m_1"]);
      expect(await instabox.logs(started)).toBe(
        `${box.log}\ntowerline: it ran still 155 minutes after it began, past its limit: its box is deleted\n`,
      );
      expect(boxes.size).toBe(0);
      // One that ended by itself, however late it is asked after, ends as it says.
      const full = await running();
      full.box.state = "done";
      full.box.log = passed;
      full.later(200 * 60_000);
      expect(await statusOf(full.instabox, full.started)).toMatchObject({ state: "passed" });
    });

    it("deletes a box that goes on five minutes after a cancel, and its job is canceled", async () => {
      const { instabox, boxes, box, started, later } = await running();
      await instabox.cancel(started);
      box.state = "running";
      later(4 * 60_000);
      expect(await statusOf(instabox, started)).toEqual({ state: "running" });
      // Asked to again: its time began with the first.
      await instabox.cancel(started);
      box.state = "running";
      later(60_000);
      expect(await statusOf(instabox, started)).toEqual({ state: "canceled", exitCode: null });
      expect(await instabox.logs(started)).toBe(
        "towerline: it ran still 5 minutes after it was canceled: its box is deleted\n",
      );
      expect(boxes.size).toBe(0);
    });
  });

  it("gives up a job whose box runs and says nothing of it, but not while its provider can't be asked", async () => {
    const { instabox, boxes, fail, later } = target();
    const started = job({ remote: { id: "m_1" } });
    await instabox.start(started);
    await instabox.cancel(started);
    // No network: neither the box nor its state can be asked.
    later(6 * 60_000);
    fail.run = new Error("host unavailable");
    fail.info = new Error("no network");
    await expect(statusOf(instabox, started)).rejects.toThrow("host unavailable");
    delete fail.info;
    expect(await statusOf(instabox, started)).toEqual({ state: "canceled", exitCode: null });
    expect(boxes.size).toBe(0);
    expect(await instabox.logs(started)).toContain("5 minutes after it was canceled: its box is deleted");
    // Nor one that answers something else, past its limit; before it, it is asked again.
    const odd = target();
    await odd.instabox.start(started);
    (odd.boxes.get("m_1") as { state: string }).state = "something else";
    odd.later(154 * 60_000);
    await expect(statusOf(odd.instabox, started)).rejects.toThrow("its box didn't say how it is");
    odd.later(60_000);
    expect(await statusOf(odd.instabox, started)).toEqual({ state: "failed", exitCode: null });
    expect(odd.boxes.size).toBe(0);
  });

  it("keeps the end and the log it has when an earlier ask answers late", async () => {
    const { instabox, api, boxes, asked, fail } = target();
    const started = job({ remote: { id: "m_1" } });
    await instabox.start(started);
    const box = boxes.get("m_1") as { state: string; log?: string };
    box.state = "done";
    box.log = line({ exitCode: 0, result: "success", outputs: {} });
    const late = Promise.withResolvers<void>();
    const run = api.run;
    let asks = 0;
    api.run = async (id, script) => {
      const said = await run(id, script);
      if (++asks === 1) await late.promise;
      return said;
    };
    const first = statusOf(instabox, started);
    // The other ask has the end, and its box can't be deleted yet.
    fail.remove = new Error("try later");
    await expect(statusOf(instabox, started)).rejects.toThrow("try later");
    delete fail.remove;
    late.resolve();
    expect(await first).toMatchObject({ state: "passed" });
    expect(await instabox.logs(started)).toBe(box.log);
    expect(asked.filter((a) => a.startsWith("pull"))).toHaveLength(1);
  });

  it("cancels a job by stopping its script, which then says how it ended", async () => {
    const { instabox, boxes, asked, fail } = target();
    const started = job({ remote: { id: "m_1" } });
    await instabox.start(started);
    (boxes.get("m_1") as { log?: string }).log = "so far";
    await instabox.cancel(started);
    expect(asked.at(-1)).toBe("run m_1 cancel");
    // Its log so far, while its box is there; none once it isn't.
    expect(await instabox.logs(started)).toBe("so far");
    boxes.clear();
    await instabox.cancel(started);
    expect(await instabox.logs(started)).toBeNull();
    fail.run = new Error("host unavailable");
    await expect(instabox.cancel(started)).rejects.toThrow("host unavailable");
    fail.pull = new Error("no");
    expect(await instabox.logs(started)).toBeNull();
  });

  it("deletes the box of a job no one will follow, and makes boxes deleted 130 minutes on", async () => {
    const { instabox, boxes, asked } = target();
    let deleteAfter = "";
    const started = job({ remote: { id: "m_1" } });
    await instabox.start(started);
    (boxes.get("m_1") as { state: string; log?: string }).state = "done";
    await instabox.abandon(started);
    expect(boxes.size).toBe(0);
    expect(asked.at(-1)).toBe("remove m_1");
    // One gone already: nothing to do.
    await instabox.abandon(started);
    // Its delete time, as the CLI is asked.
    const checked = fakeBoxes();
    const create = checked.api.create;
    checked.api.create = async (name, id, after) => {
      deleteAfter = after;
      return create.call(checked.api, name, id, after);
    };
    await new InstaboxTarget({ boxes: checked.api, commits: { bundle: async () => true }, version: "1" }).start(job());
    expect(deleteAfter).toBe("130m");
  });

  it("keeps a running job's box when its boxes are kept, at most every minute, and goes on when it can't", async () => {
    let now = 0;
    const { instabox, api, boxes } = target({ now: () => now, deleteAfter: "10m" });
    const kept: string[] = [];
    let refuse = false;
    api.keep = async (box, lifetime) => {
      if (refuse) throw new Error("no answer");
      kept.push(`${box} ${lifetime}`);
    };
    const started = job({ remote: { id: "m_1" } });
    await instabox.start(started);
    expect(await statusOf(instabox, started)).toEqual({ state: "running" });
    now = 30_000;
    await statusOf(instabox, started);
    expect(kept).toEqual(["m_1 10m"]);
    // One that can't be kept is still running, and kept at the next ask.
    now = 60_000;
    refuse = true;
    expect(await statusOf(instabox, started)).toEqual({ state: "running" });
    refuse = false;
    now = 61_000;
    await statusOf(instabox, started);
    expect(kept).toEqual(["m_1 10m", "m_1 10m"]);
    // Once it ended, it isn't kept: its box goes.
    (boxes.get("m_1") as { state: string }).state = "done";
    now = 200_000;
    await statusOf(instabox, started);
    expect(kept).toHaveLength(2);
    expect(boxes.size).toBe(0);
  });

  it("says a job whose box stopped (its watchdog powered it off) is lost, and deletes the box", async () => {
    const { instabox, boxes, fail } = target();
    const started = job({ remote: { id: "m_1" } });
    await instabox.start(started);
    const box = boxes.get("m_1") as { box?: string };
    box.box = "stopped";
    expect(await statusOf(instabox, started)).toEqual({ state: "lost", exitCode: null });
    expect(boxes.size).toBe(0);
    expect(await instabox.logs(started)).toBeNull();
    // A box that can't be asked, running still: asked again.
    await instabox.start(job({ id: "j2" }));
    (boxes.get("m_2") as { box?: string }).box = "running";
    fail.run = new Error("host unavailable");
    await expect(statusOf(instabox, job({ id: "j2", remote: { id: "m_2" } }))).rejects.toThrow("host unavailable");
    // Nor when its state can't be asked either.
    fail.info = new Error("no network");
    await expect(statusOf(instabox, job({ id: "j2", remote: { id: "m_2" } }))).rejects.toThrow("host unavailable");
    // Gone between the two asks: lost.
    delete fail.info;
    boxes.delete("m_2");
    fail.run = new Error("host unavailable");
    expect(await statusOf(instabox, job({ id: "j2", remote: { id: "m_2" } }))).toEqual({
      state: "lost",
      exitCode: null,
    });
  });

  it("follows on a job that an agent before it started: its end and its log are there", async () => {
    const first = target();
    const started = job({ remote: { id: "m_1" } });
    await first.instabox.start(started);
    const commits = { bundle: async () => true };
    const next = new InstaboxTarget({ boxes: first.api, commits, version: "1", now: () => 0 });
    next.follow(started);
    expect(await statusOf(next, started)).toEqual({ state: "running" });
    const box = first.boxes.get("m_1") as { state: string; log?: string };
    box.state = "done";
    box.log = 'hi\ntowerline-result: {"v":1,"exitCode":0,"result":"success","outputs":{"n":"2"}}\n';
    expect(await statusOf(next, started)).toEqual({
      state: "passed",
      exitCode: 0,
      result: { result: "success", outputs: { n: "2" } },
    });
    expect(await next.logs(started)).toBe(box.log);
    expect(first.boxes.size).toBe(0);
  });

  it("runs nothing in a box that isn't its job's, though one that was started elsewhere says so", async () => {
    // What a standby's copy says of a job that runs may name any box.
    for (const what of ["another's", "nobody's", "gone"]) {
      const { instabox, boxes, asked, api } = target();
      if (what !== "gone")
        boxes.set("m_9", { ...(what === "nobody's" ? {} : { job: "j9" }), files: {}, state: "running" } as never);
      const theirs = job({ remote: { id: "m_9" } });
      instabox.follow(theirs);
      expect(await statusOf(instabox, theirs)).toEqual({ state: "lost", exitCode: null });
      expect(await instabox.logs(theirs)).toBe("towerline: there is no box of its own where it is said to run\n");
      // Nor before it was asked after.
      const next = new InstaboxTarget({ boxes: api, commits: { bundle: async () => true }, version: "1" });
      next.follow(theirs);
      expect(await next.logs(theirs)).toBeNull();
      await next.cancel(theirs);
      await next.clear(theirs);
      expect([asked, boxes.size]).toEqual([[], what === "gone" ? 0 : 1]);
    }
    // One that can't be asked says neither: it is asked again.
    const { instabox, boxes, asked, fail } = target();
    boxes.set("m_1", { job: "j1", files: {}, state: "running" } as never);
    const its = job({ remote: { id: "m_1" } });
    instabox.follow(its);
    fail.info = new Error("no network");
    await expect(statusOf(instabox, its)).rejects.toThrow("no network");
    delete fail.info;
    expect(await statusOf(instabox, its)).toEqual({ state: "running" });
    // It is known from then on.
    fail.info = new Error("no network");
    expect(await statusOf(instabox, its)).toEqual({ state: "running" });
    await instabox.cancel(its);
    expect(asked.filter((what) => what === "run m_1 cancel")).toHaveLength(1);
  });

  it("names a box after its job", () => {
    expect(boxName("jmxrwh4jb29745c9c")).toBe("tl-jmxrwh4jb29745c9c");
    expect(boxName("A_b")).toBe("tl-a-b");
    expect(boxName("x".repeat(80))).toHaveLength(63);
  });
});

describe("what takes the shared folder off a box", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "tl-folder-"));
    for (const folder of ["bin", "proc", "usr/local/bin", "insta_volume", "stored"])
      mkdirSync(join(root, folder), { recursive: true });
    writeFileSync(join(root, "stored", "model"), "kept");
    writeFileSync(join(root, "usr/local/bin/instabox"), "");
    symlinkSync(join(root, "insta_volume"), join(root, "insta_drive"));
    /** A command that does it to what is in this folder alone, never to this machine. */
    const command = (name: string, does: string) =>
      writeFileSync(join(root, "bin", name), `#!/bin/bash\ncd "${root}" || exit 1\n${does}\n`, { mode: 0o755 });
    command(
      "sudo",
      `echo "$*" >> asked; [ "$1" = -n ] && [ ! -f refuses ] || exit 1; shift
case "$1" in
  rm | rmdir) case "\${@: -1}" in "${root}"/*) exec "/bin/$1" "\${@:2}" ;; esac ;;
  umount) [ -f stuck ] || { grep -v " $3 " proc/mounts > left; mv left proc/mounts; } ;;
  pkill) rm -f runs ;;
esac`,
    );
    // What mounts it runs before the folder is there.
    command("pgrep", `[ -f runs ] || exit 1\n[ ! -f late ] || { cat late >> proc/mounts; rm late; }`);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const disk = "/dev/vda / ext4 rw 0 0\n";
  const folder = () => `volume:web ${join(root, "insta_volume")} fuse.volume rw,nosuid,nodev 0 0\n`;
  const off = (mounts: string) => {
    writeFileSync(join(root, "proc/mounts"), mounts);
    const env = { PATH: `${join(root, "bin")}:/usr/bin:/bin` };
    const done = Bun.spawnSync(["bash", "-c", folderOff(root)], { env });
    const asked = readFileSync(join(root, "asked"), "utf8").trimEnd().split("\n");
    const left = readFileSync(join(root, "proc/mounts"), "utf8");
    return { code: done.exitCode, out: `${done.stdout}${done.stderr}`, asked, left };
  };
  const there = (path: string) => existsSync(join(root, path));

  it("takes what mounts it first, then the folder, and never what is in it", () => {
    writeFileSync(join(root, "runs"), "");
    const { code, out, asked, left } = off(disk + folder());
    expect([code, out, left]).toEqual([0, "", disk]);
    expect(asked[0]).toBe(`-n rm -f ${join(root, "usr/local/bin/instabox")}`);
    expect(asked[1]).toBe(`-n umount -l ${join(root, "insta_volume")}`);
    expect(["usr/local/bin/instabox", "insta_drive", "insta_volume", "runs"].filter(there)).toEqual([]);
    expect(readFileSync(join(root, "stored", "model"), "utf8")).toBe("kept");
  });

  it("takes one that comes while it looks, wherever it is", () => {
    writeFileSync(join(root, "runs"), "");
    writeFileSync(join(root, "late"), "volume:web /mnt/other fuse.volume rw 0 0\n");
    const { code, asked, left } = off(disk);
    expect([code, left]).toEqual([0, disk]);
    expect(asked).toContain("-n umount -l /mnt/other");
  });

  it("leaves a box without one as it is", () => {
    const { code, out, asked, left } = off(disk);
    expect([code, out, left]).toEqual([0, "", disk]);
    expect(asked.filter((what) => /umount|pkill/.test(what))).toEqual([]);
  });

  it("says why the job doesn't run on a box where it stays, and leaves what is there", () => {
    const said =
      "towerline: your workspace's shared folder couldn't be taken off this box, so the job doesn't run on it\n";
    writeFileSync(join(root, "stuck"), "");
    // It looks for some 10 s: no time passes here.
    writeFileSync(join(root, "bin", "sleep"), "#!/bin/bash\n", { mode: 0o755 });
    const stuck = off(disk + folder());
    expect([stuck.code, stuck.out, stuck.left]).toEqual([1, said, disk + folder()]);
    expect(there("insta_volume")).toBe(true);
    // Nor on one where its user may not, also when the folder isn't there yet: what mounts it is.
    rmSync(join(root, "stuck"));
    writeFileSync(join(root, "refuses"), "");
    writeFileSync(join(root, "usr/local/bin/instabox"), "");
    expect([off(disk + folder()).code, off(disk).code, off(disk).out]).toEqual([1, 1, said]);
    expect(there("usr/local/bin/instabox")).toBe(true);
  });
});

describe("the script a box runs", () => {
  const git = gitWith(process.env);
  let dir: string;
  let base: string;
  let env: Record<string, string | undefined>;
  /** A box script with its folder here instead. */
  const here = (script: string) => script.replaceAll(BOX_DIR, base);
  const run = async (at: string, ...args: string[]) => {
    const done = await git(["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], at);
    if (done.code !== 0) throw new Error(done.err);
    return done.out;
  };
  /** What a provider runs a script with may be the least of shells (Celesto's is dash), which bash takes all of. */
  const least = ["/bin/dash", "/bin/sh"].find((shell) => existsSync(shell)) as string;
  const sh = (script: string) => {
    const done = Bun.spawnSync([least, "-c", script], { env });
    return done.stdout.toString().trim();
  };

  /**
   * A release of a fake Towerline whose `steps` says where it ran and writes how its steps ended (`STEPS_END`), or
   * waits (`STEPS_WAIT`); `curl` that copies it from here, and the job's files as the target pushes them.
   */
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "tl-script-"));
    base = join(dir, "box");
    const release = join(dir, "release");
    const bin = join(dir, "bin");
    for (const d of [base, release, bin, join(dir, "pkg")]) mkdirSync(d);
    writeFileSync(
      join(dir, "pkg", "towerline"),
      `#!/bin/bash
echo "steps of $(jq -r .job "$2") in $(git rev-parse HEAD) on $TOWERLINE_TARGET; its tools go to $TOWERLINE_TOOLS"
git rev-parse --verify -q refs/remotes/origin/main >/dev/null && echo "origin/main is there"
[ -n "\${STEPS_WAIT:-}" ] && { trap 'echo "{\\"result\\":\\"cancelled\\",\\"outputs\\":{}}" > "$(jq -r .result "$2")"; exit 143' TERM; echo "waiting to be stopped"; sleep 30 & wait; }
end=\${STEPS_END:-}
[ -n "$end" ] || end='{"result":"success","outputs":{"a":"1"}}'
echo "$end" > "$(jq -r .result "$2")"
exit "\${STEPS_CODE:-0}"
`,
      { mode: 0o755 },
    );
    const arch = process.arch === "arm64" ? "arm64" : "x64";
    const archive = `towerline-1.2.3-linux-${arch}.tar.gz`;
    Bun.spawnSync(["tar", "-czf", join(release, archive), "-C", join(dir, "pkg"), "towerline"]);
    const sum = new Bun.CryptoHasher("sha256").update(readFileSync(join(release, archive))).digest("hex");
    writeFileSync(join(release, "checksums.txt"), `${sum}  ${archive}\n`);
    writeFileSync(
      join(bin, "curl"),
      `#!/bin/bash
while [ $# -gt 0 ]; do case "$1" in
  -o) out=$2; shift 2 ;;
  --config) url=$(sed -n 's/^url = "\\(.*\\)"$/\\1/p' "$2"); shift 2 ;;
  -*) shift ;;
  *) url=$1; shift ;;
esac; done
cp "${release}/$(basename "$url")" "$out"
`,
      { mode: 0o755 },
    );
    // The script's clock, which a test moves on instead of waiting (`later`).
    writeFileSync(
      join(bin, "date"),
      `#!/bin/bash
[ "$*" = +%s ] || exec /bin/date "$@"
echo $(( $(/bin/date +%s) + $(cat "${join(dir, "later")}" 2>/dev/null || echo 0) ))
`,
      { mode: 0o755 },
    );
    env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
    // The job's repository, its commit pushed, and its bundle as the target sends it.
    const origin = join(dir, "origin.git");
    const work = join(dir, "work");
    await run(dir, "init", "-q", "--bare", "-b", "main", origin);
    await run(dir, "clone", "-q", origin, work);
    writeFileSync(join(work, "a"), "a");
    await run(work, "add", "-A");
    await run(work, "commit", "-q", "-m", "a");
    await run(work, "push", "-q", "origin", "HEAD:main");
    const commit = await run(work, "rev-parse", "HEAD");
    expect(await mirrorCommits(join(dir, "mirrors"), git).bundle(origin, commit, "job/j1", base)).toBe(true);
    const files = { version: "1.2.3", commit, repo: origin };
    for (const [name, text] of Object.entries(files)) writeFileSync(join(base, name), text);
    writeFileSync(join(base, "spec.json"), JSON.stringify({ job: "check", result: join(base, "result.json") }));
    writeFileSync(join(base, "job.sh"), here(JOB_SCRIPT));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** Runs the script as a box does: in the background, in its own process group. */
  const start = () =>
    Bun.spawn(["bash", "-c", `set -m; bash ${join(base, "job.sh")} & wait`], {
      env,
      stdout: "ignore",
      stderr: "ignore",
    });
  const log = () => readFileSync(join(base, "log"), "utf8");
  /** Whether its steps run (`STEPS_WAIT`). */
  const running = () => existsSync(join(base, "log")) && log().includes("waiting to be stopped");

  it("checks out its commit, installs the release it checked, runs its steps and says how they ended", async () => {
    expect(sh(here(STATUS_SCRIPT))).toBe("running");
    await start().exited;
    expect(sh(here(STATUS_SCRIPT))).toBe("done");
    const said = log();
    expect(said).toContain(`its tools go to ${join(base, "tools")}`);
    expect(said).toContain(`steps of check in ${readFileSync(join(base, "commit"), "utf8")} on instabox`);
    expect(said).toContain("origin/main is there");
    expect(said.trimEnd().split("\n").at(-1)).toBe(
      'towerline-result: {"v":1,"exitCode":0,"result":"success","outputs":{"a":"1"}}',
    );
    expect(existsSync(join(base, "job.bundle"))).toBe(false);
    // Whether its steps packed files is said with it.
    writeFileSync(join(base, "files.pack"), "");
    expect(sh(here(STATUS_SCRIPT))).toBe("done files");
  });

  describe("with a commit's large files from its repository's host", () => {
    // Nothing that gets smaller when it is packed: what a box is sent would be small with them too.
    const films = [0, 1, 2, 3].map(() => randomBytes(WORTH));
    const film = (n: number) => films[n] ?? Buffer.alloc(0);
    const link = () => join(base, ARCHIVE_LINK);
    let work: string;

    /** Its commit: an old version of a film, then another one, a small file, and one in a folder that is run. */
    beforeEach(async () => {
      work = join(dir, "work");
      mkdirSync(join(work, "films and more"));
      writeFileSync(join(work, "films and more", "one.mp4"), film(1));
      await run(work, "add", "-A");
      await run(work, "commit", "-q", "-m", "one");
      writeFileSync(join(work, "films and more", "one.mp4"), film(2));
      writeFileSync(join(work, "tool"), Buffer.alloc(LARGE, "tool"), { mode: 0o755 });
      await run(work, "add", "-A");
      await run(work, "commit", "-q", "-m", "two");
      await run(work, "push", "-q", "origin", "HEAD:main");
      const commit = await run(work, "rev-parse", "HEAD");
      const commits = mirrorCommits(join(dir, "mirrors"), git);
      const origin = join(dir, "origin.git");
      expect(await commits.bundle(origin, commit, "job/j1", base, undefined, async () => true)).toBe(true);
      await run(work, "archive", "--format=tar.gz", "--prefix=acme-web-1/", "-o", join(dir, "release", "its"), commit);
      writeFileSync(join(base, "commit"), commit);
      writeFileSync(join(base, LARGE_SCRIPT), largeScript(base));
      writeFileSync(link(), curlSettings("https://codeload.github.com/acme/web/its"));
    });

    it("checks out the same commit, though its film wasn't sent", async () => {
      // The film's old version was.
      expect(statSync(join(base, "job.bundle")).size).toBeWithin(WORTH, 1.1 * WORTH);
      await start().exited;
      expect(log()).toContain("got its 2 large files from its repository's host, in");
      expect(log()).toContain('{"v":1,"exitCode":0,"result":"success","outputs":{"a":"1"}}');
      const there = join(base, "job");
      expect(readFileSync(join(there, "films and more", "one.mp4")).equals(film(2))).toBe(true);
      expect(await run(there, "status", "--short")).toBe("");
      expect(await run(there, "rev-parse", "HEAD^{tree}")).toBe(await run(work, "rev-parse", "HEAD^{tree}"));
      expect(await run(there, "ls-files", "-s")).toBe(await run(work, "ls-files", "-s"));
      // All of its history is there, old versions of large files too: nothing is missing, and no remote is asked.
      expect(await run(there, "log", "--format=%s")).toBe("two\none\na");
      expect(await run(there, "rev-parse", "origin/main")).toBe(readFileSync(join(base, "commit"), "utf8"));
      await run(there, "remote", "remove", "origin");
      expect(await run(there, "fsck", "--full")).toBe("");
      expect(await run(there, "rev-parse", "HEAD~1:films and more/one.mp4")).toBe(
        await run(work, "rev-parse", "HEAD~1:films and more/one.mp4"),
      );
      expect(await run(there, "cat-file", "-s", "HEAD~1:films and more/one.mp4")).toBe(String(WORTH));
      expect(readdirSync(base).sort()).toEqual([
        ...[LARGE_LIST, LARGE_SCRIPT, "bin", "checksums.txt", "commit", "done", "exit", "job", "job.sh", "log"].sort(),
        ...["pgid", "pid", "repo", "result.json", "seen", "spec.json"],
        ...readdirSync(base).filter((name) => name.startsWith("towerline-")),
        "version",
      ]);
    });

    /** Puts other files in the archive, and runs the script again from the start. */
    const again = async (files: Record<string, Buffer>) => {
      for (const name of ["job", "done", "log"]) rmSync(join(base, name), { recursive: true, force: true });
      const folder = join(dir, "other", "acme-web-1");
      rmSync(folder, { recursive: true, force: true });
      mkdirSync(join(folder, "films and more"), { recursive: true });
      for (const [name, its] of Object.entries(files)) writeFileSync(join(folder, name), its);
      Bun.spawnSync(["tar", "-czf", join(dir, "release", "its"), "-C", join(dir, "other"), "acme-web-1"]);
      writeFileSync(link(), curlSettings("https://codeload.github.com/acme/web/its"));
      await start().exited;
    };

    it("runs no step when they can't be had, or aren't the commit's own", async () => {
      writeFileSync(link(), curlSettings("https://codeload.github.com/acme/web/gone"));
      await start().exited;
      expect(log()).toContain("couldn't get its large files from its repository's host");
      expect(log()).toContain('towerline-result: {"v":1,"exitCode":null}');
      const tool = Buffer.alloc(LARGE, "tool");
      for (const files of [
        { tool, "films and more/one.mp4": film(3) },
        { tool },
        { "films and more/one.mp4": film(2) },
      ]) {
        await again(files);
        expect(log()).toContain("its repository's host has other large files than its commit");
        expect(log()).not.toContain("steps of check");
        // Nor is the address left behind.
        expect(existsSync(link())).toBe(false);
      }
      await again({ tool, "films and more/one.mp4": film(2) });
      expect(log()).toContain("steps of check");
    });
  });

  it("leaves the end of a long log once it ended, or is given up, and one that is short or goes on as it is", () => {
    const text = `the start\n${"x".repeat(3_000)}\nthe end\n`;
    const status = statusScript(base, 1_000);
    writeFileSync(join(base, "log"), text);
    expect(sh(status)).toBe("running");
    expect(log()).toBe(text);
    sh(cutScript(base, 1_000));
    const cut = log();
    expect(cut).toBe(`towerline: the start of the log is cut: its last 0 MB are kept\n${text.slice(-744)}`);
    // Asked again, it is left as it is.
    writeFileSync(join(base, "done"), "");
    expect(sh(status)).toBe("done");
    expect(log()).toBe(cut);
    writeFileSync(join(base, "log"), text);
    writeFileSync(join(base, "files.pack"), "");
    expect(sh(status)).toBe("done files");
    expect(log()).toBe(cut);
    rmSync(join(base, "log"));
    expect(sh(status)).toBe("done files");
    expect(readdirSync(base).filter((name) => name.startsWith("log"))).toEqual([]);
    rmSync(base, { recursive: true });
    expect(sh(cutScript(base, 1_000))).toBe("");
  });

  it("runs what its provider's boxes need before its commit is there, and none of it where that fails", async () => {
    writeFileSync(join(base, "first.sh"), 'echo "first: $(ls | grep -c "^job$") checkouts"\n');
    await start().exited;
    expect(log()).toContain("first: 0 checkouts\n");
    expect(log()).toContain('"result":"success"');
    rmSync(join(base, "job"), { recursive: true });
    for (const name of ["done", "log", "result.json", "exit"]) rmSync(join(base, name));
    writeFileSync(join(base, "first.sh"), "echo 'towerline: not here'; exit 7\n");
    await start().exited;
    expect(log()).toEndWith('towerline: not here\ntowerline-result: {"v":1,"exitCode":null}\n');
    expect(existsSync(join(base, "job"))).toBe(false);
  });

  it("says the steps' exit code, and null when they never ran", async () => {
    env.STEPS_END = '{"result":"failure","outputs":{}}';
    env.STEPS_CODE = "3";
    await start().exited;
    expect(log()).toContain('towerline-result: {"v":1,"exitCode":3,"result":"failure","outputs":{}}');
    rmSync(join(base, "done"));
    rmSync(join(base, "log"));
    rmSync(join(base, "result.json"));
    rmSync(join(base, "exit"));
    rmSync(join(base, "job"), { recursive: true });
    writeFileSync(join(base, "checksums.txt"), "");
    writeFileSync(join(base, "version"), "1.2.3; rm -rf /");
    await start().exited;
    expect(log()).toContain("towerline: not a version");
    expect(log().trimEnd().split("\n").at(-1)).toBe('towerline-result: {"v":1,"exitCode":null}');
    expect(sh(here(STATUS_SCRIPT))).toBe("done");
  });

  it("says nothing of steps whose result isn't JSON", async () => {
    env.STEPS_END = "not json";
    await start().exited;
    expect(log().trimEnd().split("\n").at(-1)).toBe('towerline-result: {"v":1,"exitCode":0}');
  });

  /** Moves the script's clock on by `seconds`. */
  const later = (seconds: number) => {
    writeFileSync(join(dir, "later.new"), String(seconds));
    renameSync(join(dir, "later.new"), join(dir, "later"));
  };

  it("is stopped by a cancel, and still says how it ended", async () => {
    env.STEPS_WAIT = "1";
    const proc = start();
    // Running its steps.
    await until(running);
    expect(sh(here(STATUS_SCRIPT))).toBe("running");
    // Its own process group, never this one's.
    const mine = Bun.spawnSync(["ps", "-o", "pgid=", "-p", String(process.pid)])
      .stdout.toString()
      .trim();
    expect(readFileSync(join(base, "pgid"), "utf8").trim()).not.toBe(mine);
    sh(here(CANCEL_SCRIPT));
    await proc.exited;
    expect(sh(here(STATUS_SCRIPT))).toBe("done");
    expect(log()).toContain('"result":"cancelled"');
  });

  /** `sudo` that says what it was asked instead of doing it. */
  const fakeSudo = () => {
    writeFileSync(join(dir, "bin", "sudo"), `#!/bin/bash\nprintf '%s\\n' "$*" > "${join(dir, "sudo")}"\n`, {
      mode: 0o755,
    });
  };
  const results = () =>
    log()
      .split("\n")
      .filter((l) => l.startsWith("towerline-result: "));

  it("stops its steps and powers the box off when no agent asks after it", async () => {
    fakeSudo();
    env.STEPS_WAIT = "1";
    writeFileSync(join(base, "idle-limit"), "110");
    const proc = start();
    await until(running);
    // Its steps run, however long its setup took here: now no one asks for as long as its limit.
    later(110);
    await proc.exited;
    // All it was asked, not only its file, which is there before the words are.
    await until(() => existsSync(join(dir, "sudo")) && readFileSync(join(dir, "sudo"), "utf8") !== "");
    expect(log()).toContain("towerline: no agent asked for 110 seconds: its steps stopped, and the box powered off");
    expect(readFileSync(join(dir, "sudo"), "utf8")).toBe("-n poweroff\n");
    expect(results()).toEqual(['towerline-result: {"v":1,"exitCode":null,"result":"cancelled","outputs":{}}']);
  });

  it("fails steps that run past its limit, and says how they ended once", async () => {
    fakeSudo();
    env.STEPS_WAIT = "1";
    writeFileSync(join(base, "idle-limit"), "100");
    writeFileSync(join(base, "run-limit"), "5000");
    const proc = start();
    await until(running);
    // Asked after at that time too: it is its limit that ends it, not that no one asks.
    writeFileSync(join(base, "seen"), String(Math.floor(Date.now() / 1000) + 5000));
    later(5000);
    await proc.exited;
    // The watchdog leaves once the script has: nothing more is said.
    await Bun.sleep(1500);
    expect(log()).toContain("towerline: it ran 5000 seconds, its limit: stopped");
    expect(results()).toEqual(['towerline-result: {"v":1,"exitCode":null,"result":"failure","outputs":{}}']);
    expect(existsSync(join(dir, "sudo"))).toBe(false);
  });

  it("doesn't begin once canceled, and is gone when it stopped without saying so", async () => {
    sh(here(CANCEL_SCRIPT));
    await start().exited;
    expect(log()).toContain("towerline: canceled before it began");
    expect(log()).toContain('towerline-result: {"v":1,"exitCode":null}');
    rmSync(join(base, "done"));
    expect(sh(here(STATUS_SCRIPT))).toBe("gone");
    rmSync(base, { recursive: true });
    expect(sh(here(STATUS_SCRIPT))).toBe("gone");
    expect(sh(here(CANCEL_SCRIPT))).toBe("");
  });
});
