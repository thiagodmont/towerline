import { Database } from "bun:sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseRequest } from "./api.ts";
import { writeSecret } from "./certificate.ts";
import { parseRunToCome, type RunHow } from "./coming.ts";
import { aFile, type Copy, LOG_MOST, logIn, removeState, STATE_MOST, unpacked } from "./copy.ts";
import { ownKept } from "./logs.ts";
import { type Asked, Made } from "./made.ts";
import type { Again, Job } from "./model.ts";
import type { Paths } from "./paths.ts";
import { printable } from "./printable.ts";
import { SET_NAME } from "./routing.ts";
import { type KeptRun, type OpenRun, Store } from "./store.ts";

/*
 * What a standby gave back, as its router takes it in (docs/plan/standby.md › What protects the standby). It was made and kept
 * elsewhere, and whoever changed it there mustn't have anything run here, nor a file, a job or a status be another's. So only
 * rows are read of it, into a state made here, and each is checked there as what any other machine says is.
 */

/** What a standby gave back: its last copy, but its heads, and the ends of its jobs' logs, by their ids. */
export interface GivenBack {
  copy: Omit<Copy, "heads">;
  logs: Readonly<Record<string, string>>;
}

/** What was given back can't be used, however often it is looked at: it isn't asked for again, then. */
export class Refused extends Error {}

/** What this machine lacks as it reads a copy, which says nothing of that one: its disk is full, or a file can't be made. */
const NOT_THEIRS = /^(E[A-Z]+|SQLITE_(FULL|IOERR|CANTOPEN|READONLY|BUSY|NOMEM)\w*)$/;

/** What comes of `work` on a copy. Throws `Refused` when it fails for what that one is. */
function reads<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (NOT_THEIRS.test(String((error as { code?: unknown }).code))) throw error;
    throw new Refused((error as Error).message);
  }
}

export interface TakeBackOptions {
  /** The repositories that the standby was told of, by their address, each with its project's name (`readTold`). */
  repositories: ReadonlyMap<string, string>;
  /** Whether a job that ran on a cloud still is followed from here. */
  follows: (job: Job) => boolean;
  /** Hears what couldn't be kept, though the rest was taken in. */
  say: (line: string) => void;
  now?: number;
}

/** A commit's full id. */
const FULL_SHA = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

/** A run's id: the lock of its process is a file of that name. */
const RUN_ID = /^[a-z0-9-]{1,64}$/;

/** What a provider calls what runs a job: it is a word of a command, or a part of an address. */
const REMOTE_ID = /^[A-Za-z0-9][\w.:-]{0,199}$/;

const areNumbers = (...values: unknown[]) => values.every((value) => value == null || Number.isFinite(value));
const areTexts = (...values: unknown[]) => values.every((value) => value == null || typeof value === "string");
const isWeb = (url: unknown) =>
  url == null || (typeof url === "string" && URL.canParse(url) && /^https?:$/.test(new URL(url).protocol));

/** The repositories that this machine's standby was told of so far, by their address, each with its project's name. */
export function readTold(file: string): Map<string, string> {
  try {
    const told = Object.entries(JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>);
    return new Map(told.filter((its): its is [string, string] => typeof its[1] === "string"));
  } catch {
    return new Map();
  }
}

/**
 * Keeps that a standby is told of these, before it is: it may give back jobs of them when one isn't watched any more, or its
 * folder doesn't open.
 */
export function keepTold(file: string, repositories: readonly { project: string; repo: string }[]): void {
  const told = readTold(file);
  if (repositories.every(({ project, repo }) => told.get(repo) === project)) return;
  for (const { project, repo } of repositories) told.set(repo, project);
  writeSecret(file, JSON.stringify(Object.fromEntries(told)));
}

/** Throws unless the file of a state has rows alone: a trigger's words would be done as the rows are changed. */
function onlyRows(file: string): void {
  const db = new Database(file, { readonly: true, strict: true });
  try {
    db.run("pragma trusted_schema = off");
    // Those that are no table of rows have no page of their own.
    const other = db.query("select 1 from sqlite_schema where type not in ('table', 'index') or rootpage < 1").get();
    if (other !== null) throw new Error("the copy has more in it than rows");
    const { quick_check: found } = db.query("pragma quick_check(1)").get() as { quick_check: string };
    if (found !== "ok") throw new Error(`the copy is broken: ${found}`);
  } finally {
    db.close();
  }
}

/** What is wrong with a job of a copy, or nothing: but for its id, which `logIn` looks at. */
function wrongJob(job: Job, ends: unknown): string | undefined {
  const wrong = parseRequest(job);
  if (typeof wrong === "string") return `which isn't one: ${wrong}`;
  if (job.commit !== undefined && !FULL_SHA.test(job.commit)) return "whose commit isn't a full id";
  if (job.run !== undefined && !RUN_ID.test(job.run)) return "whose run's id isn't one of Towerline's";
  const { createdAt, startedAt, endedAt, exitCode, cpuP95, cpuAvg, peakRss, waitLoad, target, replacedBy, why } = job;
  if (!areNumbers(createdAt, startedAt, endedAt, exitCode, cpuP95, cpuAvg, peakRss, waitLoad))
    return "whose times and numbers aren't numbers";
  if (!areTexts(target, replacedBy, why) || !isWeb(job.pr?.url)) return "which says what no job does";
  if (job.remote !== undefined) {
    const { id, url } = Object(job.remote) as Record<string, unknown>;
    if (typeof id !== "string" || !REMOTE_ID.test(id) || !isWeb(url)) return "which runs nowhere that a provider names";
  }
  if (ends === undefined) return undefined;
  const its = Object(ends) as Record<string, unknown>;
  const isEnd = ["passed", "failed", "canceled", "lost"].includes(String(its.state));
  if (!isEnd || !areNumbers(its.exitCode) || !areTexts(its.why, its.replacedBy)) return "whose end isn't one";
  return undefined;
}

/** What is wrong with a run of a copy, or nothing. */
function wrongRun({ how, ...run }: KeptRun & Pick<OpenRun, "commit" | "jobs"> & { how: RunHow | null }) {
  if (!RUN_ID.test(run.id)) return "whose id isn't one of Towerline's";
  const wrong = parseRunToCome({ ...run, ...(how === null ? {} : { how }) });
  if (typeof wrong === "string") return `which isn't one: ${wrong}`;
  if (!FULL_SHA.test(run.commit)) return "whose commit isn't a full id";
  return areNumbers(run.beganAt, run.endedAt) ? undefined : "whose times aren't numbers";
}

/** Throws unless each job and run of a state that came from elsewhere is one that Towerline makes. */
function check(given: Store): void {
  for (const job of given.list()) {
    // Read, though only a run that asks for it looks at what it says: it isn't text of another kind.
    given.gave(job.id);
    const wrong = wrongJob(job, given.ends(job.id));
    if (wrong !== undefined) throw new Error(`the copy has a job ${wrong}`);
  }
  for (const run of given.runs()) {
    const wrong = wrongRun(run);
    if (wrong !== undefined) throw new Error(`the copy has a run ${wrong}`);
  }
}

/** The set that a run in the background is of. */
export const setOf = ({ args }: Pick<RunHow, "args">): string | undefined =>
  args.includes("--set") ? args[args.indexOf("--set") + 1] : undefined;

/**
 * How a run that a standby began is gone on with here: as the set of a watched branch, made anew from its name, as the copy's
 * words would be a command on this machine. No folder is said: it is found by the repository's address as the run is gone on
 * with, and may not open now. Whether that set is the commit's is looked at then, too.
 */
function howHere({ how, repo, commit, branch }: OpenRun, back: number): RunHow | undefined {
  const set = setOf(how);
  if (repo === undefined || branch === undefined || set === undefined || !SET_NAME.test(set)) return undefined;
  const report = how.args.includes("--report") ? ["--report"] : [];
  return { args: [...report, "--on-remote", "--set", set, "--commit", commit, "--repo", repo], root: "", back };
}

/** A job of a standby is run again as the job of its project that it is, and nothing else that the copy says. */
const againHere = (its: Again): Again | undefined =>
  "job" in its ? { job: its.job, ...(its.entry === undefined ? {} : { entry: its.entry }) } : undefined;

const isAsked = (asked: unknown): asked is Asked => {
  const { key, job, box, by } = Object(asked) as Record<string, unknown>;
  return typeof key === "string" && typeof job === "string" && areTexts(box, by) && REMOTE_ID.test(String(box ?? "x"));
};

/**
 * Takes in what a standby did, beside what there is here: its jobs and their logs, its runs, and the computers it asked
 * for. What only waited there, or can't be followed, is over as if this agent had started again with it: its run goes on
 * with the rest (`Unfinished`). Twice is as good as once. Says which jobs and runs are new here. Throws, with none of
 * them taken in, when it is of a newer Towerline or nothing can be kept here now, and `Refused` when it can't be read or says
 * what no Towerline does.
 */
export function takeBack(
  store: Store,
  p: Paths,
  { copy, logs }: GivenBack,
  { repositories, follows, say, now = Date.now() }: TakeBackOptions,
): { jobs: string[]; runs: string[] } {
  const [theirs, ours] = [aFile(p), aFile(p)];
  const log = logIn(p);
  try {
    reads(() => {
      writeFileSync(theirs, unpacked(copy.state, STATE_MOST), { mode: 0o600, flag: "wx" });
      onlyRows(theirs);
    });
    // Of an older Towerline, it has this one's tables from here on.
    new Store(theirs).close();
    // Changed in a file of our own: whatever theirs makes of a change, it is made to nothing that is taken in.
    const given = new Store(ours);
    try {
      const others = reads(() => {
        given.takeIn(theirs);
        check(given);
        const left = given.keepOnly(repositories);
        given.moveTo({
          ...{ log, again: againHere },
          how: (run) => howHere(run, now),
        });
        return left;
      });
      if (others > 0) say(`left out ${others} of the standby's jobs: they are of no repository that it was told of`);
      given.abandon(follows);
      const lost: string[] = [];
      const keeps = (work: () => void) => {
        try {
          work();
          return true;
        } catch (error) {
          lost.push((error as Error).message);
          return false;
        }
      };
      if (keeps(() => ownKept(p.logs))) {
        for (const [id, text] of Object.entries(logs))
          keeps(() => {
            const path = log(id);
            // By the jobs there are, and never over one that is here.
            if (given.get(id) !== undefined && !existsSync(path)) writeSecret(path, unpacked(text, LOG_MOST));
          });
      }
      if (lost.length > 0) say(`couldn't keep all logs of what the standby did: ${printable(lost[0] as string)}`);
    } finally {
      given.close();
    }
    const taken = store.takeIn(ours);
    try {
      // Once the jobs they are for are here: one that is for none is deleted.
      new Made(p.celesto).put(copy.asked.filter(isAsked));
    } catch (error) {
      say(
        `couldn't write down the computers that the standby asked of Celesto: ${printable((error as Error).message)}`,
      );
    }
    return taken;
  } finally {
    for (const file of [theirs, ours]) removeState(file);
  }
}
