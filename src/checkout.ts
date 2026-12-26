import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isRelativePath, repoUrl } from "./codehost.ts";

/**
 * The variables that point git at one repository (`git rev-parse --local-env-vars`). A git hook is given some (a push
 * from a worktree, GIT_DIR), and every git its commands start would act on the hook's repository instead of theirs.
 */
const GIT_LOCAL_ENV = new Set([
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_OBJECT_DIRECTORY",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_COMMON_DIR",
]);

/** `env` without git's variables for one repository (`GIT_LOCAL_ENV`, and the `GIT_CONFIG_COUNT` pairs). */
export function withoutGitEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !GIT_LOCAL_ENV.has(name) && !/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(name)),
  );
}

/** Git's options to keep no log of what it does to a job's repository: it would say who this machine's user is. */
export const NO_LOG = ["-c", "core.logAllRefUpdates=false"];

/** How git went: its exit code, and what it wrote. Stopped (SIGTERM) once `signal` is aborted, when one is given. */
export type Git = (
  args: readonly string[],
  cwd: string,
  signal?: AbortSignal,
) => Promise<{ code: number; out: string; err: string }>;

/** Runs git in `cwd`, with `env` but none of git's variables for one repository: git finds it from the folder. */
export function gitWith(env: Readonly<Record<string, string | undefined>>): Git {
  const clean = withoutGitEnv(env);
  return async (args, cwd, signal) => {
    try {
      signal?.throwIfAborted();
      const proc = Bun.spawn(["git", ...args], {
        cwd,
        env: clean,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        ...(signal === undefined ? {} : { signal }),
      });
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { code, out: out.trim(), err: err.trim() };
    } catch (error) {
      return { code: 127, out: "", err: (error as Error).message };
    }
  };
}

/** A checkout held for one job: its folder, at the job's commit, until `release`. */
export interface Lease {
  path: string;
  release(): void;
}

/**
 * Takes the lock of a checkout: an exclusive SQLite lock on its own file, held while a job uses the checkout and freed
 * by the system when the process ends, however it ends. Nothing when another job holds it.
 */
export function lock(path: string): Database | undefined {
  let db: Database | undefined;
  try {
    db = new Database(path, { create: true });
    db.run("pragma busy_timeout = 0");
    db.run("pragma locking_mode = exclusive");
    db.run("begin exclusive");
    return db;
  } catch (error) {
    db?.close();
    if ((error as { code?: unknown }).code === "SQLITE_BUSY") return undefined;
    throw new Error(`can't take the lock of the checkout \`${path}\`: ${(error as Error).message}`);
  }
}

/** The folder of a project's checkouts: its name, made safe, and the repository's, hashed (two may share a name). */
export function checkoutsOf(checkouts: string, project: string, repo: string): string {
  const name =
    project
      .replace(/[^\w.-]+/g, "-")
      .replace(/^[.-]+/, "")
      .slice(0, 40) || "project";
  return join(checkouts, `${name}-${hashOf(repo)}`);
}

const hashOf = (repo: string) => new Bun.CryptoHasher("sha256").update(repo).digest("hex").slice(0, 10);

/**
 * The folder of a repository's checkouts: one that is there already, by this project's name first, else by whatever name
 * a run gave it. A run of the same repository by another name (`--project`) makes no other set of them.
 */
function baseOf(checkouts: string, project: string, repo: string): string {
  const its = checkoutsOf(checkouts, project, repo);
  if (existsSync(its) || !existsSync(checkouts)) return its;
  const other = readdirSync(checkouts)
    .filter((name) => name.endsWith(`-${hashOf(repo)}`))
    .sort()[0];
  return other === undefined ? its : join(checkouts, other);
}

/** What a project's checkouts are of (`repository.json` beside them, or alone when its jobs run elsewhere): the agent watches its branches from there. */
export interface Repository {
  /** The project's name, as its jobs have it. */
  project: string;
  /** The repository's top folder. */
  root: string;
}

/** The file beside a project's checkouts that says what they are of. */
export const REPOSITORY_FILE = "repository.json";

/** Says what the checkouts in `base` are of: once, unless what is there can't be read (written whole, never half). */
export function remember(base: string, repository: Repository): void {
  const file = join(base, REPOSITORY_FILE);
  if (readRepository(file) !== undefined) return;
  try {
    const next = `${file}.${process.pid}.tmp`;
    writeFileSync(next, `${JSON.stringify(repository)}\n`, { mode: 0o600 });
    renameSync(next, file);
  } catch {
    // Not needed for the job: only a watched branch is missed (docs/plan/pushes.md › Watched branches).
  }
}

/** What a `repository.json` says, or nothing when it isn't there or isn't one. */
export function readRepository(file: string): Repository | undefined {
  try {
    const said = JSON.parse(readFileSync(file, "utf8")) as Partial<Repository>;
    return typeof said.project === "string" && typeof said.root === "string"
      ? { project: said.project, root: said.root }
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Says where a background run is from, wherever its jobs run: the agent watches the repository's branches from there. A
 * job that runs here makes its checkout beside it.
 */
export function rememberSource(checkouts: string, { project, repo }: Pick<Source, "project" | "repo">): void {
  try {
    const base = baseOf(checkouts, project, repo);
    mkdirSync(base, { recursive: true, mode: 0o700 });
    remember(base, { project, root: repo });
    // When it was last used, for the agent, which deletes the old ones (`oldCheckouts`): no lock says it here.
    utimesSync(base, new Date(), new Date());
  } catch {
    // Not needed for its jobs, as in `remember`.
  }
}

/** The repositories the background runs are from, each once, as their `repository.json` says. */
export function repositories(checkouts: string): Repository[] {
  if (!existsSync(checkouts)) return [];
  const found = new Map<string, Repository>();
  for (const folder of readdirSync(checkouts)) {
    // A folder from before 0.11.0, or not one of ours: none.
    const said = readRepository(join(checkouts, folder, REPOSITORY_FILE));
    if (said !== undefined && !found.has(`${said.project}\0${said.root}`))
      found.set(`${said.project}\0${said.root}`, said);
  }
  return [...found.values()];
}

/**
 * A checkout of `commit` for one job, from the repository whose top folder is `repo`, never its working tree (which
 * changes as its user works). The project keeps a few, as a runner keeps its work folder, each a git worktree of the
 * repository in `checkouts`: a free one already at the commit is taken first, then any free one, which is moved to
 * the commit; none free, and one more is made. Moving one keeps the files git ignores (installed dependencies, build
 * caches) and removes the others that aren't the commit's.
 *
 * One at a time in this process (a run's jobs start together): looking for a free one holds them all for a moment, and
 * another job looking then would find none, and make one more than is needed.
 */
export function lease(of: LeaseOf, git: Git): Promise<Lease> {
  const mine = leasing.then(() => leaseNow(of, git));
  leasing = mine.catch(() => {});
  return mine;
}

/** What a checkout is asked for: the project and its repository's top folder, the commit, and where checkouts are. */
interface LeaseOf {
  checkouts: string;
  project: string;
  repo: string;
  commit: string;
  /** Where git runs, when not in `repo`: that one may be gone (`Source`). */
  at?: string;
}

/**
 * Where a background run is from, found as it begins: the folder it was started in may be deleted before its jobs run,
 * as a worktree made for one task is once that is merged.
 */
export interface Source {
  /**
   * The project its checkouts are of: the one the run named, else its repository's folder's name, whatever the worktree's.
   * A worktree for each task would leave checkouts for each otherwise, of a folder that stays.
   */
  project: string;
  /**
   * The top folder its checkouts are of: the repository's main working tree, whichever worktree it was started in, so
   * all of them share the checkouts. Its own worktree's when there is no main one (a bare repository's).
   */
  repo: string;
  /** A folder of the repository that stays: its main working tree, else git's own folder. */
  at: string;
  /** The folder of the repository it was started in: "" for the top one. */
  prefix: string;
}

/** Where a run started in `cwd`, of `project` when it named one, is from; nothing when that isn't in a working tree. */
export async function sourceOf(cwd: string, git: Git, project?: string): Promise<Source | undefined> {
  const { code, out } = await git(["rev-parse", "--show-toplevel", "--git-common-dir", "--show-prefix"], cwd);
  const [top, common, prefix = ""] = out.split("\n");
  if (code !== 0 || top === undefined || common === undefined) return undefined;
  const shared = resolve(cwd, common);
  const main = await mainTree(shared, git);
  const repo = main ?? top;
  return { project: project ?? basename(repo), repo, at: main ?? shared, prefix };
}

/** The top folder of a repository's main working tree, by its git folder; nothing when it has none, or it is gone. */
async function mainTree(shared: string, git: Git): Promise<string | undefined> {
  const main = await mainFolder(shared, git);
  if (main === undefined || main === shared) return undefined;
  const { code, out } = await git(["rev-parse", "--show-toplevel", "--git-common-dir"], main);
  const [top, common] = out.split("\n");
  if (code !== 0 || top === undefined || common === undefined) return undefined;
  return realpathSync(resolve(main, common)) === realpathSync(shared) ? top : undefined;
}

/** The last lease asked for in this process, whatever came of it. */
let leasing: Promise<unknown> = Promise.resolve();

async function leaseNow({ checkouts, project, repo, commit, at = repo }: LeaseOf, git: Git): Promise<Lease> {
  const base = baseOf(checkouts, project, repo);
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const numbers = readdirSync(base)
    .filter((f) => /^\d+$/.test(f))
    .map(Number)
    .sort((a, b) => a - b);
  const free: { n: number; held: Database }[] = [];
  for (const n of numbers) {
    const held = lock(join(base, `${n}.lock`));
    if (held !== undefined) free.push({ n, held });
  }
  let chosen: { n: number; held: Database } | undefined;
  for (const f of free) {
    if ((await git(["rev-parse", "HEAD"], join(base, String(f.n)))).out === commit) {
      chosen = f;
      break;
    }
  }
  chosen ??= free[0];
  for (const f of free) if (f !== chosen) f.held.close();
  // None free: the next number no one holds (another job may be making one at the same time).
  for (let n = (numbers.at(-1) ?? 0) + 1; chosen === undefined; n++) {
    const held = lock(join(base, `${n}.lock`));
    if (held !== undefined) chosen = { n, held };
  }
  const { n, held } = chosen;
  const path = join(base, String(n));
  // When it was last used, for the agent, which deletes the old ones (`oldCheckouts`): as the job starts, and ends.
  const used = () => {
    try {
      utimesSync(join(base, `${n}.lock`), new Date(), new Date());
    } catch {
      // Not needed for the job.
    }
  };
  used();
  // Once the lock is held, as the agent may be deleting what was there (`removeCheckouts`).
  remember(base, { project, root: repo });
  try {
    await checkOut(path, at, commit, git);
  } catch (error) {
    held.close();
    throw error;
  }
  return {
    path,
    release: () => {
      used();
      held.close();
    },
  };
}

/**
 * The address of a remote of the repository at `cwd` as a job keeps it (`repoUrl`). A path from the repository's folder
 * (`../web.git`) is made whole, as it is read from other folders: a mirror's, or another machine's. Git reads it from the
 * top of the worktree it runs in, so from there when a repository is there. From most linked worktrees (Towerline's own
 * checkouts, too) it leads nowhere: then it is the main working tree's, where the remote was named.
 */
export async function remoteAddress(remote: string, cwd: string, git: Git): Promise<string> {
  if (!isRelativePath(remote)) return repoUrl(remote);
  const [folders, tree] = await Promise.all([
    git(["rev-parse", "--git-dir", "--git-common-dir"], cwd),
    // None in a bare repository's own folder.
    git(["rev-parse", "--show-toplevel"], cwd),
  ]);
  const [own, common] = folders.out.split("\n");
  if (folders.code !== 0 || own === undefined || common === undefined) return remote;
  const shared = resolve(cwd, common);
  const from = (folder: string) => resolve(realpathSync(folder), remote);
  if (tree.code === 0 && (resolve(cwd, own) === shared || (await isRepository(from(tree.out), git)))) {
    return from(tree.out);
  }
  const main = await mainFolder(shared, git);
  return main === undefined || !existsSync(main) ? remote : from(main);
}

/** Whether git finds a repository at a path, as it looks for a remote's: with its `.git` or not, bare or not. */
async function isRepository(path: string, git: Git): Promise<boolean> {
  for (const at of [join(path, ".git"), path, join(`${path}.git`, ".git"), `${path}.git`]) {
    if (existsSync(at) && (await git(["rev-parse", "--resolve-git-dir", at], "/")).code === 0) return true;
  }
  return false;
}

/**
 * The folder that git reads a repository's paths from, by its git folder: its main working tree's, or its own when it
 * is a bare one's. Nothing when git doesn't say where that is (one made with `--separate-git-dir`).
 */
async function mainFolder(shared: string, git: Git): Promise<string | undefined> {
  // Asked of the git folder itself: a linked worktree doesn't see what is its alone (`extensions.worktreeConfig`).
  const setting = async (name: string) => (await git(["--git-dir", shared, "config", "--get", name], shared)).out;
  // A submodule's: its git folder is in the one of the repository it is in.
  const tree = await setting("core.worktree");
  if (tree !== "") return resolve(shared, tree);
  if (basename(shared) === ".git") return dirname(shared);
  return (await setting("core.bare")) === "true" ? shared : undefined;
}

/** Whether the folder at `path` is a worktree git knows of the repository that has the folder `repo`. */
async function sameRepository(path: string, repo: string, git: Git): Promise<boolean> {
  // Resolved here rather than with `--path-format=absolute` (git 2.31): an older git says it relative to the folder.
  const common = async (at: string) => {
    const { code, out } = await git(["rev-parse", "--git-common-dir"], at);
    if (code !== 0) return undefined;
    try {
      return realpathSync(resolve(at, out));
    } catch {
      return undefined;
    }
  };
  const [its, theirs] = await Promise.all([common(path), common(repo)]);
  return its !== undefined && its === theirs;
}

/**
 * Whether the worktree at `path` is a copy of another that is there still (Towerline's folder was copied): git has one
 * `HEAD` and one index for both, the other's. Read without git, which may take the copy for the worktree, moved.
 */
function isCopied(path: string): boolean {
  try {
    const its = /^gitdir: (.+)$/m.exec(readFileSync(join(path, ".git"), "utf8"))?.[1];
    if (its === undefined) return false;
    const folder = resolve(path, its);
    const other = dirname(resolve(folder, readFileSync(join(folder, "gitdir"), "utf8").trim()));
    return realpathSync(other) !== realpathSync(path);
  } catch {
    // No worktree, or the other isn't there.
    return false;
  }
}

/** Puts the checkout at `path` on `commit`: moved there, or made again when it isn't a worktree of `repo` any more. */
async function checkOut(path: string, repo: string, commit: string, git: Git): Promise<void> {
  // A worktree git still knows is moved, and kept whatever happens: what it ignores (installed dependencies, build
  // caches) is what makes the next job fast.
  if (existsSync(join(path, ".git")) && !isCopied(path) && (await sameRepository(path, repo, git))) {
    const moved = await git(["checkout", "--quiet", "--force", "--detach", commit], path);
    const cleaned = moved.code === 0 ? await git(["clean", "--quiet", "--force", "-d"], path) : moved;
    if (cleaned.code === 0) return;
    throw new Error(
      `couldn't check out ${commit.slice(0, 12)} in \`${path}\`: ${cleaned.err || `git ended with ${cleaned.code}`}`,
    );
  }
  // Not there, or not a worktree git still knows (pruned, its repository moved), or a copy of one: made again.
  rmSync(path, { recursive: true, force: true });
  await git(["worktree", "prune"], repo);
  const added = await git(["worktree", "add", "--quiet", "--force", "--detach", path, commit], repo);
  if (added.code !== 0) {
    throw new Error(
      `couldn't check out ${commit.slice(0, 12)} in \`${path}\`: ${added.err || `git ended with ${added.code}`}`,
    );
  }
}
