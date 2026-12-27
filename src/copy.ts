import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { writeSecret } from "./certificate.ts";
import { endOfLog, logOf } from "./logs.ts";
import { type Asked, Made } from "./made.ts";
import { inodeOf, type Paths } from "./paths.ts";
import { cloneOf } from "./pushes.ts";
import { type KeptIn, Store } from "./store.ts";
import { readSeen, writeSeen } from "./watch.ts";

/*
 * The queue's state, and which folder it is in. A queue that was copied is another agent's, and its jobs are left to that
 * one (`isCopy`); but a standby's is given to be kept elsewhere, and put back in a folder that goes on from it
 * (docs/plan/standby.md › What is kept, and where).
 */

/**
 * Whether the state is a copy of the one its agent kept last. A whole folder copied (another machine's, a backup put
 * back as new files) has files with other numbers. The state alone put back from a backup may have its old number, but
 * an older mark than the one beside it. The same files keep both through a crash, a restart and a move.
 */
export function isCopy(kept: KeptIn | undefined, inode: string, path: string): boolean {
  if (kept === undefined) return false;
  if (kept.inode !== inode) return true;
  try {
    return !readFileSync(path, "utf8").split("\n").includes(kept.mark);
  } catch {
    return true;
  }
}

/**
 * Keeps which file the state is in, with a new mark, as the agent starts and as it stops: a backup made before has an
 * older one. The file beside it has both marks until the state has the new one, so that wherever this ends (a crash, a
 * full disk) the two agree. It never keeps the agent from starting, nor from stopping.
 */
export function keepWhere(store: Store, inode: string, path: string, say: (line: string) => void): void {
  const mark = crypto.randomUUID();
  try {
    const before = store.keptIn()?.mark;
    writeSecret(path, before === undefined ? mark : `${mark}\n${before}`);
    store.keepIn({ inode, mark });
    if (before !== undefined) writeSecret(path, mark);
  } catch (error) {
    say(`couldn't keep which file the queue's state is in: ${(error as Error).message}`);
  }
}

/** What of a standby's folder is kept elsewhere: all that says what it did outside. */
export interface Copy {
  /** The queue's state, gzipped, in base64. */
  state: string;
  /** The heads dealt with of each repository, by its address, then by branch. */
  heads: Record<string, Record<string, string>>;
  /** The computers asked of a provider that can't say whose each is. */
  asked: Asked[];
}

/** The heads kept in `watched.json` of these repositories, whose clones this folder has. */
function headsIn(p: Paths, repositories: readonly { repo: string }[]): Copy["heads"] {
  const seen = Object.entries(readSeen(p.watched));
  return Object.fromEntries(
    repositories.map(({ repo }) => {
      const its = `${cloneOf(p.pushed, repo)}\n`;
      return [
        repo,
        Object.fromEntries(seen.flatMap(([key, at]) => (key.startsWith(its) ? [[key.slice(its.length), at]] : []))),
      ];
    }),
  );
}

/** A file of its own for a moment, where an agent that starts removes what the one before left. */
export function aFile(p: Paths): string {
  mkdirSync(p.runs, { recursive: true, mode: 0o700 });
  return join(p.runs, `state-${crypto.randomUUID()}.db`);
}

export const removeState = (file: string): void => {
  for (const end of ["", "-wal", "-shm"]) rmSync(`${file}${end}`, { force: true });
};

/** The most a queue's state is unpacked to. */
export const STATE_MOST = 256 * 1024 ** 2;

/** What a text of a copy says. Throws when that is more than `most`, which a small one can say too. */
export const unpacked = (text: string, most: number): Uint8Array =>
  gunzipSync(Buffer.from(text, "base64"), { maxOutputLength: most });

/** The copy of this folder as it is now, in one step: nothing changes as it is taken. */
export function copyOf(store: Store, p: Paths, repositories: readonly { repo: string }[]): Copy {
  const file = aFile(p);
  try {
    store.copyTo(file);
    const state = Buffer.from(Bun.gzipSync(readFileSync(file))).toString("base64");
    return { state, heads: headsIn(p, repositories), asked: new Made(p.celesto).all() };
  } finally {
    rmSync(file, { force: true });
  }
}

/** How much of each log is kept elsewhere: its end, which says how the job did. */
export const LOG_MOST = 1024 ** 2;

/** The end of a job's log, gzipped, in base64; nothing when it has none. */
export const logEnd = (path: string): string | undefined =>
  existsSync(path) ? Buffer.from(Bun.gzipSync(endOfLog(path, LOG_MOST))).toString("base64") : undefined;

/** The heads of each repository's clone in this folder, as the watcher keeps them. */
export function putHeads(p: Paths, heads: Copy["heads"]): void {
  const seen = Object.entries(heads).flatMap(([repo, its]) =>
    Object.entries(its).map(([branch, at]) => [`${cloneOf(p.pushed, repo)}\n${branch}`, at] as const),
  );
  writeSeen(p.watched, Object.fromEntries(seen));
}

/** A job's id, as Towerline makes them: its log is a file of that name. */
export const JOB_ID = /^[a-z0-9]{1,64}$/;

/**
 * Puts a copy in a folder with no queue: what goes on from there is the one agent of those jobs, so it is no copy any
 * more. The logs of the jobs that ended stay with whoever keeps them, and its heads go with those its router says
 * (`putHeads`). Throws when it can't be read, or is of a newer Towerline.
 */
export function putBack(p: Paths, { state, asked }: Copy): void {
  writeFileSync(p.state, unpacked(state, STATE_MOST), { mode: 0o600, flag: "wx" });
  try {
    moveIn(p);
    new Made(p.celesto).put(asked);
  } catch (error) {
    // The folder has no queue still: it can be filled again.
    removeState(p.state);
    throw error;
  }
}

/** Where the log of each job of a copy is in this folder. */
export const logIn = (p: Paths) => (id: string) => {
  if (!JOB_ID.test(id)) throw new Error("the copy has a job whose id isn't one of Towerline's");
  return logOf(p.logs, id);
};

/** Has the state that was put in this folder be its own: its paths, and that it goes on from here. */
function moveIn(p: Paths): void {
  const store = new Store(p.state);
  try {
    store.moveTo({
      log: logIn(p),
      how: ({ how, repo }) => (repo === undefined ? how : { ...how, root: cloneOf(p.pushed, repo) }),
    });
    const inode = inodeOf(p.state);
    keepWhere(store, inode, p.mark, () => {});
    if (isCopy(store.keptIn(), inode, p.mark)) throw new Error(`couldn't keep that \`${p.state}\` goes on from here`);
  } finally {
    store.close();
  }
}
