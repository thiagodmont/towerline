import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkoutsOf,
  type Git,
  gitWith,
  lease,
  readRepository,
  rememberSource,
  repositories,
} from "../src/checkout.ts";
import { folderAt, GONE_MS, oldCheckouts, removeCheckouts, sizeOf, Tidier, UNSURE_MS } from "../src/tidy.ts";

let dir: string;
let main: string;
let checkouts: string;
let sha: string;
const git = gitWith(process.env);

/** Runs git in a folder, failing the test when git does. */
async function run(at: string, ...args: string[]): Promise<string> {
  const done = await git(args, at);
  if (done.code !== 0) throw new Error(done.err);
  return done.out;
}

/** A worktree a user made for one task, in `parent`. */
async function task(name: string, parent = dir): Promise<string> {
  mkdirSync(parent, { recursive: true });
  const root = join(parent, name);
  await run(main, "worktree", "add", "-q", "--detach", root, sha);
  return root;
}

/** A job ran in a checkout of `repo`, and left files git ignores, untracked and changed. Its checkout's path. */
async function job(repo: string): Promise<string> {
  const held = await lease({ checkouts, project: "web", repo, commit: sha }, git);
  mkdirSync(join(held.path, "deps"));
  for (const file of ["deps/installed", "left", "a"]) writeFileSync(join(held.path, file), "by the job");
  held.release();
  return held.path;
}

const soon = () => Date.now() + 1000;
const after = (ms: number) => soon() + ms;
const bases = (now: number) => oldCheckouts(checkouts, now).map((old) => old.base);

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "tl-ti-")));
  main = join(dir, "main");
  checkouts = join(dir, "checkouts");
  mkdirSync(main);
  await run(main, "init", "-q", "-b", "main");
  writeFileSync(join(main, ".gitignore"), "deps/\n");
  writeFileSync(join(main, "a"), "1");
  await run(main, "add", "-A");
  await run(main, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "a");
  sha = await run(main, "rev-parse", "HEAD");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("a folder", () => {
  it("is here, gone, perhaps gone, or not to be read", () => {
    mkdirSync(join(dir, "closed", "in"), { recursive: true });
    expect(folderAt(main)).toBe("here");
    expect(folderAt(join(dir, "missing"))).toBe("gone");
    expect(folderAt(join(dir, "missing", "task"))).toBe("unsure");
    chmodSync(join(dir, "closed"), 0o000);
    try {
      // Root reads any folder.
      if (process.getuid?.() !== 0) expect(folderAt(join(dir, "closed", "in"))).toBe("unread");
    } finally {
      chmodSync(join(dir, "closed"), 0o700);
    }
  });
});

describe("old checkouts", () => {
  it("are those of a folder that is gone, a day after their last job", async () => {
    const root = await task("task");
    await job(root);
    await job(main);
    expect(bases(after(UNSURE_MS))).toEqual([]);
    await run(main, "worktree", "remove", root);
    expect(bases(after(GONE_MS - 60_000))).toEqual([]);
    expect(oldCheckouts(checkouts, after(GONE_MS))).toEqual([
      { base: checkoutsOf(checkouts, "web", root), project: "web", root, copies: [1], used: expect.any(Number) },
    ]);
  });

  it("wait seven days where the folder's parent is gone too, or nothing says which folder it was", async () => {
    const root = await task("task", join(dir, "disk"));
    await job(root);
    renameSync(join(dir, "disk"), join(dir, "not mounted"));
    const unnamed = join(checkouts, "web-0123456789");
    mkdirSync(join(unnamed, "1"), { recursive: true });
    expect(bases(after(GONE_MS))).toEqual([]);
    expect(bases(after(UNSURE_MS)).sort()).toEqual([checkoutsOf(checkouts, "web", root), unnamed].sort());
    // The disk is back.
    renameSync(join(dir, "not mounted"), join(dir, "disk"));
    expect(bases(after(UNSURE_MS))).toEqual([unnamed]);
  });

  it("are none of the user's: not a folder of another name, nor a file, nor where there are no checkouts", () => {
    expect(oldCheckouts(checkouts)).toEqual([]);
    mkdirSync(join(checkouts, "notes"), { recursive: true });
    writeFileSync(join(checkouts, "web-0123456789"), "a file");
    expect(bases(after(UNSURE_MS))).toEqual([]);
  });

  it("are never what a link leads to, as a project's folder or as a checkout", async () => {
    const mine = await task("mine");
    symlinkSync(dir, join(dir, "1"));
    mkdirSync(join(checkouts, "web-0123456789"), { recursive: true });
    symlinkSync(dir, join(checkouts, "web-abcdef0123"));
    symlinkSync(mine, join(checkouts, "web-0123456789", "1"));
    const old = oldCheckouts(checkouts, after(UNSURE_MS));
    expect(old.map(({ base, copies }) => ({ base, copies }))).toEqual([
      { base: join(checkouts, "web-0123456789"), copies: [] },
    ]);
    for (const one of old) await removeCheckouts(one, git);
    expect(existsSync(join(mine, "a"))).toBe(true);
    expect(await run(main, "worktree", "list")).toContain(mine);
  });

  it("are left where they can't be read, and the others are found", async () => {
    const [closed, open] = [join(checkouts, "a-0123456789"), join(checkouts, "b-0123456789")];
    for (const base of [closed, open]) mkdirSync(join(base, "1"), { recursive: true });
    chmodSync(closed, 0o000);
    try {
      if (process.getuid?.() !== 0) {
        expect(bases(after(UNSURE_MS))).toEqual([open]);
        expect(new Tidier(checkouts, git, () => {}).size()).toEqual({ count: 1 });
      }
    } finally {
      chmodSync(closed, 0o700);
    }
    // A file where their folder goes: nothing, and no error, which would keep the agent from answering.
    const file = join(dir, "a file");
    writeFileSync(file, "");
    expect(oldCheckouts(file)).toEqual([]);
    expect(new Tidier(file, git, () => {}).size()).toBeUndefined();
  });

  it("go with what says a repository whose jobs all ran elsewhere: it has none", async () => {
    const root = await task("web");
    const base = checkoutsOf(checkouts, "web", root);
    rememberSource(checkouts, { project: "web", repo: root });
    // By another name, it is the same repository: watched once.
    rememberSource(checkouts, { project: "other", repo: root });
    expect(repositories(checkouts)).toEqual([{ project: "web", root }]);
    // A job that runs here later makes its checkout beside it.
    const path = await job(root);
    expect(path).toBe(join(base, "1"));
    expect(repositories(checkouts)).toEqual([{ project: "web", root }]);
    rmSync(base, { recursive: true });
    rememberSource(checkouts, { project: "web", repo: root });
    expect(bases(after(GONE_MS))).toEqual([]);
    // Each run says that it is in use, as a lease does.
    const long = new Date(Date.now() - UNSURE_MS);
    utimesSync(base, long, long);
    rememberSource(checkouts, { project: "web", repo: root });
    expect(Date.now() - statSync(base).mtimeMs).toBeLessThan(GONE_MS);
    rmSync(root, { recursive: true });
    const [old] = oldCheckouts(checkouts, after(GONE_MS));
    expect(old).toMatchObject({ base, copies: [] });
    expect(await removeCheckouts(old as NonNullable<typeof old>, git)).toBe(true);
    expect(existsSync(base)).toBe(false);
    // Where nothing can be written, its jobs go on.
    writeFileSync(join(dir, "file"), "");
    rememberSource(join(dir, "file"), { project: "web", repo: root });
  });

  it("aren't old while jobs use them: a lease stamps them as it starts and ends", async () => {
    const root = await task("task");
    const path = await job(root);
    const base = checkoutsOf(checkouts, "web", root);
    const old = new Date(Date.now() - 2 * GONE_MS);
    const age = () => {
      for (const file of [`${path}.lock`, path, base]) utimesSync(file, old, old);
    };
    age();
    const held = await lease({ checkouts, project: "web", repo: root, commit: sha }, git);
    expect(statSync(`${path}.lock`).mtimeMs).toBeGreaterThan(Date.now() - 60_000);
    await run(main, "worktree", "remove", root);
    age();
    expect(bases(Date.now())).toEqual([base]);
    held.release();
    expect(bases(Date.now())).toEqual([]);
  });
});

describe("deleting them", () => {
  it("takes the files, whatever a job left, git's entry, and their folder; the user's own stay", async () => {
    const [root, other] = [await task("task"), await task("other")];
    const path = await job(root);
    const kept = await job(main);
    await run(main, "worktree", "remove", root);
    const [old] = oldCheckouts(checkouts, after(GONE_MS));
    if (old === undefined) throw new Error("none is old");
    expect(await removeCheckouts(old, git)).toBe(true);
    expect(readdirSync(checkouts)).toEqual([checkoutsOf(checkouts, "web", main).split("/").at(-1) as string]);
    const listed = await run(main, "worktree", "list");
    expect(listed).not.toContain(path);
    for (const there of [main, other, kept]) expect(listed).toContain(there);
    expect(existsSync(join(kept, "deps", "installed"))).toBe(true);
  });

  it("leaves them all where a job has one, or the folder came back", async () => {
    const root = await task("task");
    const path = await job(root);
    const held = await lease({ checkouts, project: "web", repo: root, commit: sha }, git);
    await run(main, "worktree", "remove", root);
    const [old] = oldCheckouts(checkouts, after(GONE_MS));
    if (old === undefined) throw new Error("none is old");
    expect(await removeCheckouts(old, git)).toBe(false);
    held.release();
    await task("task");
    expect(await removeCheckouts(old, git)).toBe(false);
    expect(existsSync(join(path, "deps", "installed"))).toBe(true);
    // Nothing is left locked.
    (await lease({ checkouts, project: "web", repo: root, commit: sha }, git)).release();
  });

  it("leaves them where a job ended since they were found", async () => {
    const root = await task("task");
    const path = await job(root);
    const base = checkoutsOf(checkouts, "web", root);
    const past = new Date(Date.now() - 2 * GONE_MS);
    const held = await lease({ checkouts, project: "web", repo: root, commit: sha }, git);
    await run(main, "worktree", "remove", root);
    for (const file of [`${path}.lock`, path, base]) utimesSync(file, past, past);
    const [old] = oldCheckouts(checkouts);
    if (old === undefined) throw new Error("none is old");
    held.release();
    expect(await removeCheckouts(old, git)).toBe(false);
    expect(existsSync(path)).toBe(true);
  });

  it("keeps what says whose they are for a job that came meanwhile, and gives git a limit", async () => {
    const root = await task("task");
    const path = await job(root);
    const base = checkoutsOf(checkouts, "web", root);
    await run(main, "worktree", "remove", root);
    const [old] = oldCheckouts(checkouts, after(GONE_MS));
    if (old === undefined) throw new Error("none is old");
    let came: Awaited<ReturnType<typeof lease>> | undefined;
    const signals: unknown[] = [];
    const slow: Git = async (args, cwd, signal) => {
      signals.push(signal);
      if (came === undefined) {
        await task("task");
        came = await lease({ checkouts, project: "web", repo: root, commit: sha }, git);
      }
      return git(args, cwd, signal);
    };
    expect(await removeCheckouts(old, slow)).toBe(true);
    expect(existsSync(path)).toBe(false);
    expect(came?.path).toBe(join(base, "2"));
    expect(existsSync(join(base, "2", "a"))).toBe(true);
    expect(readRepository(join(base, "repository.json"))).toEqual({ project: "web", root });
    expect(signals).toEqual([expect.any(AbortSignal), expect.any(AbortSignal)]);
    came?.release();
  });

  it("goes without git where the repository is gone too, and leaves a file that isn't Towerline's", async () => {
    const path = await job(main);
    const base = checkoutsOf(checkouts, "web", main);
    writeFileSync(join(base, "notes.txt"), "mine");
    rmSync(main, { recursive: true });
    const [old] = oldCheckouts(checkouts, after(GONE_MS));
    if (old === undefined) throw new Error("none is old");
    expect(await removeCheckouts(old, git)).toBe(true);
    expect(existsSync(path)).toBe(false);
    expect(readdirSync(base)).toEqual(["notes.txt"]);
  });
});

describe("the agent's looks", () => {
  it("delete the old ones and say so, an empty folder with no word, and measure the rest once a day", async () => {
    const said: string[] = [];
    let measured = 0;
    const tidier = new Tidier(
      checkouts,
      git,
      (line) => said.push(line),
      async () => ++measured * 1000,
    );
    await tidier.look();
    expect(tidier.size()).toBeUndefined();
    const root = await task("task");
    await job(root);
    await job(main);
    mkdirSync(join(checkouts, "web-0123456789"));
    expect(tidier.size()).toEqual({ count: 2 });
    await tidier.look(after(60_000));
    expect(said).toEqual([]);
    expect(tidier.size()).toEqual({ count: 2 });
    await run(main, "worktree", "remove", root);
    await tidier.look(after(GONE_MS));
    expect(said).toEqual([`deleted a checkout of web (\`${root}\`, which is gone): unused`]);
    expect(tidier.size()).toEqual({ count: 1, bytes: 1000 });
    await tidier.look(after(GONE_MS + 60_000));
    expect(measured).toBe(1);
    await tidier.look(after(UNSURE_MS));
    expect(measured).toBe(2);
    expect(said).toHaveLength(1);
    expect(existsSync(join(checkouts, "web-0123456789"))).toBe(false);
  });

  it("say once what they can't delete, go on with the others, and stop when told", async () => {
    const said: string[] = [];
    const [bad, good] = [join(checkouts, "a-0123456789"), join(checkouts, "b-0123456789")];
    for (const base of [bad, good]) for (const n of ["1", "2"]) mkdirSync(join(base, n), { recursive: true });
    writeFileSync(join(bad, "1.lock"), "not a lock ".repeat(100));
    const tidier = new Tidier(checkouts, git, (line) => said.push(line));
    tidier.stop();
    await tidier.look(after(UNSURE_MS));
    expect(existsSync(good)).toBe(true);
    const next = new Tidier(checkouts, git, (line) => said.push(line));
    await next.look(after(UNSURE_MS));
    await next.look(after(2 * UNSURE_MS));
    expect(existsSync(good)).toBe(false);
    expect(existsSync(join(bad, "1"))).toBe(true);
    expect(said).toHaveLength(2);
    expect(said.join()).toContain("couldn't delete the checkouts of `a-0123456789`: can't take the lock");
    expect(said.join()).toContain("deleted 2 checkouts of `b-0123456789`: unused");
    // Measured by `du`: something, in whole kilobytes.
    expect((next.size()?.bytes ?? 0) % 1024).toBe(0);
    expect(next.size()?.bytes).toBeGreaterThanOrEqual(0);
  });

  it("know no size where `du` can't run, or says nothing", async () => {
    expect(await sizeOf(dir)).toBeGreaterThan(0);
    expect(await sizeOf(dir, join(dir, "no-du"))).toBeUndefined();
    expect(await sizeOf(join(dir, "missing"))).toBeUndefined();
  });
});
