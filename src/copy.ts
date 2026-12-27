import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeSecret } from "./certificate.ts";
import type { RunHow } from "./coming.ts";
import { endOfLog, logOf, ownKept } from "./logs.ts";
import { type Asked, Made } from "./made.ts";
import type { Again, Job } from "./model.ts";
import { inodeOf, type Paths } from "./paths.ts";
import { cloneOf } from "./pushes.ts";
import { SET_NAME } from "./routing.ts";
import { type KeptIn, type OpenRun, Store } from "./store.ts";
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
function aFile(p: Paths): string {
  mkdirSync(p.runs, { recursive: true, mode: 0o700 });
  return join(p.runs, `state-${crypto.randomUUID()}.db`);
}

const removeState = (file: string): void => {
  for (const end of ["", "-wal", "-shm"]) rmSync(`${file}${end}`, { force: true });
};

const unpacked = (text: string): Uint8Array => Bun.gunzipSync(Buffer.from(text, "base64"));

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
const LOG_MOST = 1024 ** 2;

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

/** A commit's full id. */
const FULL_SHA = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

/** A job's id, as Towerline makes them: its log is a file of that name. */
const JOB_ID = /^[a-z0-9]{1,64}$/;

/** A run's id: the lock of its process is a file of that name. */
const RUN_ID = /^[a-z0-9-]{1,64}$/;

/**
 * Puts a copy in a folder with no queue: what goes on from there is the one agent of those jobs, so it is no copy any
 * more. The logs of the jobs that ended stay with whoever keeps them, and its heads go with those its router says
 * (`putHeads`). Throws when it can't be read, or is of a newer Towerline.
 */
export function putBack(p: Paths, { state, asked }: Copy): void {
  writeFileSync(p.state, unpacked(state), { mode: 0o600, flag: "wx" });
  try {
    moveIn(p);
    new Made(p.celesto).put(asked);
  } catch (error) {
    // The folder has no queue still: it can be filled again.
    removeState(p.state);
    throw error;
  }
}

const logIn = (p: Paths) => (id: string) => {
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

/** What a standby gave back: its last copy, but its heads, and the ends of its jobs' logs, by their ids. */
export interface GivenBack {
  copy: Omit<Copy, "heads">;
  logs: Readonly<Record<string, string>>;
}

export interface TakeBackOptions {
  /** The folder here of a repository that this machine watches: the runs of any other aren't gone on with. */
  root: (repo: string) => string | undefined;
  /** Whether a job that ran on a cloud still is followed from here. */
  follows: (job: Job) => boolean;
  /** Hears what couldn't be kept, though the rest was taken in. */
  say: (line: string) => void;
  now?: number;
}

/**
 * How a run that a standby began is gone on with here: as the set of a watched branch, made anew from its name. The copy
 * was kept on another's machine, and its words would be a command on this one.
 */
function howHere({ how, repo, commit, branch }: OpenRun, root: string | undefined, back: number): RunHow | undefined {
  const set = how.args[how.args.indexOf("--set") + 1] ?? "";
  if (root === undefined || repo === undefined || branch === undefined) return undefined;
  if (!how.args.includes("--set") || !SET_NAME.test(set) || !FULL_SHA.test(commit)) return undefined;
  const report = how.args.includes("--report") ? ["--report"] : [];
  return { args: [...report, "--on-remote", "--set", set, "--commit", commit, "--repo", repo], root, back };
}

/** A job of a standby is run again as the job of its project that it is, and nothing else that the copy says. */
const againHere = (its: Again): Again | undefined =>
  "job" in its ? { job: its.job, ...(its.entry === undefined ? {} : { entry: its.entry }) } : undefined;

/**
 * Takes in what a standby did, beside what there is here: its jobs and their logs, its runs, and the computers it asked
 * for. What only waited there, or can't be followed, is over as if this agent had started again with it: its run goes on
 * with the rest (`Unfinished`). Twice is as good as once. Says which jobs and runs are new here. Throws, with none of
 * them taken in, when it can't be read or is of a newer Towerline.
 */
export function takeBack(
  store: Store,
  p: Paths,
  { copy, logs }: GivenBack,
  { root, follows, say, now = Date.now() }: TakeBackOptions,
): { jobs: string[]; runs: string[] } {
  const file = aFile(p);
  const log = logIn(p);
  try {
    writeFileSync(file, unpacked(copy.state), { mode: 0o600, flag: "wx" });
    const given = new Store(file);
    try {
      for (const { id } of given.openRuns())
        if (!RUN_ID.test(id)) throw new Error("the copy has a run whose id isn't one of Towerline's");
      given.moveTo({
        ...{ log, again: againHere },
        how: (run) => howHere(run, run.repo === undefined ? undefined : root(run.repo), now),
      });
      given.abandon(follows);
      try {
        ownKept(p.logs);
        for (const [id, text] of Object.entries(logs)) {
          const path = log(id);
          // By the jobs there are, and never over one that is here.
          if (given.get(id) !== undefined && !existsSync(path)) writeSecret(path, unpacked(text));
        }
      } catch (error) {
        say(`couldn't keep the logs of what the standby did: ${(error as Error).message}`);
      }
    } finally {
      given.close();
    }
    const taken = store.takeIn(file);
    try {
      // Once the jobs they are for are here: one that is for none is deleted.
      new Made(p.celesto).put(copy.asked);
    } catch (error) {
      say(`couldn't write down the computers that the standby asked of Celesto: ${(error as Error).message}`);
    }
    return taken;
  } finally {
    removeState(file);
  }
}
