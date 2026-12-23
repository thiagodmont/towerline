import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, rmdirSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { type Git, lock, REPOSITORY_FILE, readRepository } from "./checkout.ts";

const DAY_MS = 24 * 60 * 60_000;

/** How often the agent looks for the checkouts of folders that are gone. */
export const TIDY_MS = 60 * 60_000;

/** How long after their last job the checkouts of a folder that is gone are deleted. */
export const GONE_MS = DAY_MS;

/** The same, when it can't be told that the folder is gone for good, or which folder it was. */
export const UNSURE_MS = 7 * DAY_MS;

/** How often what the checkouts take on disk is measured. */
const MEASURE_MS = DAY_MS;

/**
 * Whether a folder is there. `gone`: deleted, since the folder it was in is there without it. `unsure`: that one isn't
 * there either (deleted with it, or a disk that isn't mounted). `unread`: the system doesn't say (no permission).
 */
export function folderAt(path: string): "here" | "gone" | "unsure" | "unread" {
  const there = (at: string) => {
    try {
      statSync(at);
      return true;
    } catch (error) {
      return (error as { code?: unknown }).code === "ENOENT" ? false : undefined;
    }
  };
  const its = there(path);
  if (its !== false) return its ? "here" : "unread";
  const parent = there(dirname(path));
  return parent === undefined ? "unread" : parent ? "gone" : "unsure";
}

/** One folder of `checkouts/`: a repository folder's checkouts, which no run can use any more. */
export interface OldCheckouts {
  /** Where they are. */
  base: string;
  /** The project, and the folder they are of; not said by those from before 0.11.0. */
  project?: string;
  root?: string;
  /** The checkouts, by their number: none when only their folder is left. */
  copies: number[];
}

/** What `read` says, or `otherwise` where the files don't let it: no permission, not a folder, or gone just now. */
function orElse<T>(read: () => T, otherwise: T): T {
  try {
    return read();
  } catch {
    return otherwise;
  }
}

const isFolder = (path: string) => orElse(() => statSync(path).isDirectory(), false);

/** The numbers of the checkouts in `base`; with `locks`, of the lock files whose checkout is gone too. */
function numbers(base: string, locks = false): number[] {
  const found = readdirSync(base).flatMap((name) => {
    const n = (locks ? /^(\d+)(\.lock)?$/ : /^(\d+)$/).exec(name)?.[1];
    return n === undefined ? [] : [Number(n)];
  });
  return [...new Set(found)].sort((a, b) => a - b);
}

/** When a job last used the checkouts in `base`, as far as their files say: a lease stamps its lock file. */
function usedAt(base: string): number {
  const files = numbers(base, true).flatMap((n) => [join(base, `${n}.lock`), join(base, String(n))]);
  return Math.max(...[base, ...files].map((file) => statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0));
}

/** How long unused makes these old, or nothing when a run may still use them. */
function oldAfter(root: string | undefined): number | undefined {
  if (root === undefined) return UNSURE_MS;
  const folder = folderAt(root);
  return folder === "gone" ? GONE_MS : folder === "unsure" ? UNSURE_MS : undefined;
}

/**
 * The checkouts no run can use any more: those of a repository folder (a worktree made for one task, often) that is
 * gone, once unused for a while (docs/PLAN.md › Push first, check after). A checkout is found by its folder's path, so
 * nothing else would take them. What is in them isn't looked at: jobs made it, from a commit the repository has.
 */
export function oldCheckouts(checkouts: string, now = Date.now()): OldCheckouts[] {
  const old = (base: string): OldCheckouts[] => {
    const of = readRepository(join(base, REPOSITORY_FILE));
    const after = oldAfter(of?.root);
    if (after === undefined || now - usedAt(base) < after) return [];
    return [{ base, ...of, copies: numbers(base).filter((n) => isFolder(join(base, String(n)))) }];
  };
  // Only what `checkoutsOf` names. One that can't be read is left, and the others looked at.
  const names = orElse(() => readdirSync(checkouts), []).filter((name) => /-[0-9a-f]{10}$/.test(name));
  return names
    .map((name) => join(checkouts, name))
    .flatMap((base) => (isFolder(base) ? orElse(() => old(base), []) : []));
}

/**
 * Deletes these checkouts and their folder, holding the lock of each, as a job that uses one does. False when a job has
 * one, or the folder they are of came back.
 */
export async function removeCheckouts({ base, root, copies }: OldCheckouts, git: Git): Promise<boolean> {
  const held: Database[] = [];
  const locked = numbers(base, true);
  try {
    for (const n of locked) {
      const its = lock(join(base, `${n}.lock`));
      if (its === undefined) return false;
      held.push(its);
    }
    if (readRepository(join(base, REPOSITORY_FILE))?.root !== root || oldAfter(root) === undefined) return false;
    for (const n of copies) {
      const path = join(base, String(n));
      // By git, from the repository it is a worktree of, so that one doesn't list it any more. Its repository may be
      // gone too, or not know it: only its files then.
      const common = await git(["rev-parse", "--git-common-dir"], path);
      if (common.code === 0) {
        const repository = resolve(path, common.out);
        await git([`--git-dir=${repository}`, "worktree", "remove", "--force", "--force", path], base);
      }
      await rm(path, { recursive: true, force: true });
    }
    for (const n of locked) await rm(join(base, `${n}.lock`), { force: true });
    await rm(join(base, REPOSITORY_FILE), { force: true });
    // A lock has a file of its own beside it (SQLite's journal) for as long as it is held.
    for (const its of held.splice(0)) its.close();
    try {
      rmdirSync(base);
    } catch {
      // Something else is in it, a run that came just now or a file of the user's: left there.
    }
    return true;
  } finally {
    for (const its of held) its.close();
  }
}

/** What the checkouts take: how many there are and, once measured, their size on disk in bytes (`AgentInfo`). */
export interface CheckoutsSize {
  count: number;
  bytes?: number;
}

/** A folder's size on disk in bytes, by `du`, or nothing when it can't say. */
export async function sizeOf(path: string, du = "du"): Promise<number | undefined> {
  try {
    const proc = Bun.spawn([du, "-sk", path], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    // It ends with 1 when a file went away meanwhile, and still says the rest.
    const [out] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    const kilobytes = Number.parseInt(out, 10);
    return Number.isNaN(kilobytes) ? undefined : kilobytes * 1024;
  } catch {
    return undefined;
  }
}

/** The agent's care of `checkouts/`: deletes those of folders that are gone, and knows what the others take. */
export class Tidier {
  readonly #checkouts: string;
  readonly #git: Git;
  readonly #say: (line: string) => void;
  readonly #measure: (path: string) => Promise<number | undefined>;
  /** Those it couldn't delete: each is said once. */
  readonly #said = new Set<string>();
  #bytes: number | undefined;
  #measuredAt = Number.NEGATIVE_INFINITY;
  #stopped = false;

  constructor(checkouts: string, git: Git, say: (line: string) => void, measure = (path: string) => sizeOf(path)) {
    this.#checkouts = checkouts;
    this.#git = git;
    this.#say = say;
    this.#measure = measure;
  }

  /** One look: what fails is said, not thrown. */
  async look(now = Date.now()): Promise<void> {
    let removed = false;
    for (const old of oldCheckouts(this.#checkouts, now)) {
      if (this.#stopped) return;
      const { base, project, root, copies } = old;
      const of = project === undefined ? `\`${basename(base)}\`` : `${project} (\`${root}\`, which is gone)`;
      try {
        if (!(await removeCheckouts(old, this.#git))) continue;
        this.#said.delete(base);
        if (copies.length === 0) continue;
        removed = true;
        this.#say(`deleted ${copies.length === 1 ? "a checkout" : `${copies.length} checkouts`} of ${of}: unused`);
      } catch (error) {
        if (!this.#said.has(base)) this.#say(`couldn't delete the checkouts of ${of}: ${(error as Error).message}`);
        this.#said.add(base);
      }
    }
    if (this.#stopped || (!removed && now - this.#measuredAt < MEASURE_MS)) return;
    this.#measuredAt = now;
    this.#bytes = existsSync(this.#checkouts) ? await this.#measure(this.#checkouts) : undefined;
  }

  /** What they take: their count now, their size as last measured. Nothing with none, or where they can't be read. */
  size(): CheckoutsSize | undefined {
    const folders = orElse(() => readdirSync(this.#checkouts), []).map((name) => join(this.#checkouts, name));
    const count = folders.reduce((sum, base) => sum + orElse(() => numbers(base).length, 0), 0);
    if (count === 0) return undefined;
    return { count, ...(this.#bytes === undefined ? {} : { bytes: this.#bytes }) };
  }

  /** No more is deleted, but what is being. */
  stop(): void {
    this.#stopped = true;
  }
}
