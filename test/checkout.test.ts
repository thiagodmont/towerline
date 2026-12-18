import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkoutsOf, gitWith, lease, withoutGitEnv } from "../src/checkout.ts";

let dir: string;
let repo: string;
let checkouts: string;
const git = gitWith(process.env);

/** Runs git in the test's repository, failing the test when git does. */
async function inRepo(...args: string[]): Promise<string> {
  const done = await git(args, repo);
  if (done.code !== 0) throw new Error(done.err);
  return done.out;
}

async function commit(file: string, text: string): Promise<string> {
  writeFileSync(join(repo, file), text);
  await inRepo("add", "-A");
  await inRepo("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", file);
  return inRepo("rev-parse", "HEAD");
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tl-co-"));
  repo = join(dir, "repo");
  checkouts = join(dir, "checkouts");
  mkdirSync(repo);
  await inRepo("init", "-q", "-b", "main");
  writeFileSync(join(repo, ".gitignore"), "deps/\n");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("git's variables", () => {
  it("are left out of the environment a command gets, and git finds its repository from its folder", async () => {
    const env = {
      PATH: "/bin",
      GIT_DIR: "/nowhere",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "a.b",
      GIT_AUTHOR_NAME: "x",
    };
    expect(withoutGitEnv(env)).toEqual({ PATH: "/bin", GIT_AUTHOR_NAME: "x" });
    const sha = await commit("a", "1");
    expect((await gitWith({ ...process.env, GIT_DIR: "/nowhere" })(["rev-parse", "HEAD"], repo)).out).toBe(sha);
  });

  it("say how git went where it couldn't start", async () => {
    expect((await git(["status"], join(dir, "missing"))).code).toBe(127);
  });
});

describe("a project's checkouts", () => {
  it("are in a folder named after the project and its repository", () => {
    expect(checkoutsOf("/c", "web", "/src/web")).toMatch(/^\/c\/web-[0-9a-f]{10}$/);
    expect(checkoutsOf("/c", "web", "/src/web")).not.toBe(checkoutsOf("/c", "web", "/other/web"));
    expect(checkoutsOf("/c", "../a b", "/r")).toMatch(/^\/c\/a-b-/);
    expect(checkoutsOf("/c", "..", "/r")).toMatch(/^\/c\/project-/);
  });

  it("give a job its commit, in a worktree of the repository, never its working tree", async () => {
    const first = await commit("a", "1");
    writeFileSync(join(repo, "a"), "changed, not committed");
    const held = await lease({ checkouts, project: "web", repo, commit: first }, git);
    expect(readFileSync(join(held.path, "a"), "utf8")).toBe("1");
    expect(await git(["rev-parse", "HEAD"], held.path)).toMatchObject({ out: first });
    expect(await inRepo("worktree", "list")).toContain(held.path);
    held.release();
  });

  it("keep a checkout for the next job: moved to its commit, the files git ignores kept, the others gone", async () => {
    const first = await commit("a", "1");
    const second = await commit("a", "2");
    const one = await lease({ checkouts, project: "web", repo, commit: first }, git);
    mkdirSync(join(one.path, "deps"));
    writeFileSync(join(one.path, "deps", "installed"), "yes");
    writeFileSync(join(one.path, "left"), "by the last job");
    writeFileSync(join(one.path, "a"), "edited by the last job");
    one.release();
    const two = await lease({ checkouts, project: "web", repo, commit: second }, git);
    expect(two.path).toBe(one.path);
    expect(readFileSync(join(two.path, "a"), "utf8")).toBe("2");
    expect(existsSync(join(two.path, "deps", "installed"))).toBe(true);
    expect(existsSync(join(two.path, "left"))).toBe(false);
    two.release();
  });

  it("give jobs that start together one each, and make no more than they need", async () => {
    const sha = await commit("a", "1");
    const of = { checkouts, project: "web", repo, commit: sha };
    const together = async () => {
      const held = await Promise.all([lease(of, git), lease(of, git)]);
      for (const one of held) one.release();
      return held.map((one) => one.path.split("/").at(-1)).sort();
    };
    expect(await together()).toEqual(["1", "2"]);
    // Both free now: each takes one of them.
    expect(await together()).toEqual(["1", "2"]);
    // One that can't be had keeps none from the next.
    await expect(lease({ ...of, commit: "0".repeat(40) }, git)).rejects.toThrow("couldn't check out");
    (await lease(of, git)).release();
  });

  it("give each job its own while others hold theirs, and prefer a free one already at the commit", async () => {
    const first = await commit("a", "1");
    const second = await commit("a", "2");
    const one = await lease({ checkouts, project: "web", repo, commit: first }, git);
    const two = await lease({ checkouts, project: "web", repo, commit: second }, git);
    expect(two.path).not.toBe(one.path);
    one.release();
    two.release();
    const again = await lease({ checkouts, project: "web", repo, commit: second }, git);
    expect(again.path).toBe(two.path);
    again.release();
  });

  it("make one again when git no longer knows it, and say why when the commit can't be checked out", async () => {
    const first = await commit("a", "1");
    const one = await lease({ checkouts, project: "web", repo, commit: first }, git);
    one.release();
    rmSync(join(one.path, ".git"));
    const again = await lease({ checkouts, project: "web", repo, commit: first }, git);
    expect(again.path).toBe(one.path);
    expect(readFileSync(join(again.path, "a"), "utf8")).toBe("1");
    again.release();
    mkdirSync(join(again.path, "deps"));
    writeFileSync(join(again.path, "deps", "installed"), "yes");
    const missing = "0123456789abcdef0123456789abcdef01234567";
    await expect(lease({ checkouts, project: "web", repo, commit: missing }, git)).rejects.toThrow(
      /couldn't check out 0123456789ab in `.*`: /,
    );
    // A move that fails keeps the checkout, and what it ignores.
    expect(existsSync(join(again.path, "deps", "installed"))).toBe(true);
    // Its lock was let go: the next job gets it.
    const after = await lease({ checkouts, project: "web", repo, commit: first }, git);
    expect(after.path).toBe(one.path);
    after.release();
  });

  it("make one again where the folder holds another repository", async () => {
    const first = await commit("a", "1");
    const one = await lease({ checkouts, project: "web", repo, commit: first }, git);
    one.release();
    rmSync(one.path, { recursive: true, force: true });
    mkdirSync(one.path);
    expect((await git(["init", "-q"], one.path)).code).toBe(0);
    const again = await lease({ checkouts, project: "web", repo, commit: first }, git);
    expect(again.path).toBe(one.path);
    expect(readFileSync(join(again.path, "a"), "utf8")).toBe("1");
    expect(await inRepo("worktree", "list")).toContain(again.path);
    again.release();
  });

  it("refuse a lock file that isn't one", async () => {
    const first = await commit("a", "1");
    const base = checkoutsOf(checkouts, "web", repo);
    mkdirSync(join(base, "1"), { recursive: true });
    mkdirSync(join(base, "1.lock"));
    await expect(lease({ checkouts, project: "web", repo, commit: first }, git)).rejects.toThrow(
      /can't take the lock of the checkout/,
    );
  });
});
