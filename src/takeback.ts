import { Database } from "bun:sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseRequest } from "./api.ts";
import { isAskedWith } from "./celesto.ts";
import { writeSecret } from "./certificate.ts";
import { parseRunToCome, type RunHow } from "./coming.ts";
import { aFile, type Copy, LOG_MOST, logIn, removeState, STATE_MOST, unpacked } from "./copy.ts";
import { jobNamed } from "./jobs.ts";
import { ownKept } from "./logs.ts";
import { type Asked, Made } from "./made.ts";
import { type Again, FINAL, type Job } from "./model.ts";
import type { Paths } from "./paths.ts";
import { printable } from "./printable.ts";
import { SET_NAME } from "./routing.ts";
import { type KeptRun, type OpenRun, Store, tablesOf } from "./store.ts";
import { isJobId } from "./worker.ts";

/*
 * What a standby gave back, as its router takes it in (docs/plan/protection.md › What comes back). It was made and kept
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
  /** Which keys of Celesto's this machine gave the standby (`StarterAt.celesto`): none of its computers is taken without. */
  celesto?: readonly string[] | undefined;
  /** Hears what couldn't be kept, though the rest was taken in. */
  say: (line: string) => void;
  now?: number;
  /** The most that is here of what standbys did, for tests. */
  most?: Partial<typeof MOST_HERE>;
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
/** A job's page on GitHub, the only provider that has some: its status on the commit leads there, from here on. */
const isPage = (url: string) => /^https:\/\/github\.com\/[\w.-]+(\/[\w.-]+)*$/.test(url);
/** A pull request's address: a job run again has it in its scripts, so it has nothing that a shell takes for a command. */
const isPull = (url: unknown) =>
  url == null || (typeof url === "string" && /^https?:\/\/[\w.:-]+\/[\w./~-]+$/.test(url));

/** How deep what a job or a run says goes, at most: one that is nested on and on can be read, and not be written again. */
const DEEPEST = 64;
const isShallow = (value: unknown, left = DEEPEST): boolean =>
  typeof value !== "object" ||
  value === null ||
  (left > 0 && Object.values(value).every((one) => isShallow(one, left - 1)));

/** The most jobs and runs that a copy has, and the most jobs of one commit: all of them are looked at in one go. */
const MOST = { jobs: 20_000, runs: 5_000, ofCommit: 1_000 };
/**
 * The most that is here of what standbys did, with what came before: jobs, those of them that run on a cloud still, and bytes
 * of this machine's whole state. Of one copy, the most bytes of logs that are kept; and the most computers asked for that are
 * written down.
 */
const MOST_HERE = { jobs: 50_000, running: 500, bytes: 512 * 1024 ** 2, logs: 256 * 1024 ** 2, asked: 1_000 };
/** The most that a job says: in a line of its own, and in all that is listed of it (not its steps, nor what it gave). */
const LINE_MOST = 4 * 1024;
const WORDS_MOST = 256 * 1024;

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

/** Throws unless the file of a state has the rows of Towerline's own tables, and nothing else (`tablesOf`). */
function onlyRows(file: string): void {
  const db = new Database(file, { readonly: true, strict: true });
  try {
    db.run("pragma trusted_schema = off");
    // Before anything is read of a table: what a check of the file does with one is up to that one's words.
    const whose = tablesOf(db);
    if (whose === "others") throw new Error("the copy has other tables than Towerline's");
    if (whose === "newer") return;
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
  const isReplaced = replacedBy == null || (typeof replacedBy === "string" && isJobId(replacedBy));
  if (!areTexts(target, why) || !isReplaced || !isPull(job.pr?.url)) return "which says what no job does";
  if (job.dirty) return "that ran changes of a working tree";
  const lines = [job.name, job.branch, target];
  if (lines.some((line) => (line?.length ?? 0) > LINE_MOST)) return "with a line too long";
  // Why it ended so is cut, and not refused.
  if (JSON.stringify({ ...job, steps: undefined, why: undefined }).length > WORDS_MOST) return "that says too much";
  if ((FINAL.has(job.state) && endedAt === null) || (job.state === "running" && startedAt === null))
    return `that is ${job.state}, and doesn't say since when`;
  if (job.remote !== undefined) {
    const { id, url } = Object(job.remote) as Record<string, unknown>;
    if (typeof id !== "string" || !REMOTE_ID.test(id) || !isWeb(url)) return "which runs nowhere that a provider names";
  }
  if (ends === undefined) return undefined;
  const its = Object(ends) as Record<string, unknown>;
  const isEnd = ["passed", "failed", "canceled", "lost"].includes(String(its.state));
  const by = its.replacedBy;
  const isBy = by == null || (typeof by === "string" && isJobId(by));
  if (!isEnd || !areNumbers(its.exitCode) || !areTexts(its.why) || !isBy) return "whose end isn't one";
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
  const { jobs, runs, ofCommit } = given.counts();
  if (jobs > MOST.jobs || runs > MOST.runs || ofCommit > MOST.ofCommit)
    throw new Error(
      `the copy has more in it than a standby does: ${jobs} jobs, ${ofCommit} of one commit, ${runs} runs`,
    );
  const deep = "whose words are nested too deep";
  for (const job of given.list()) {
    // Read, though only a run that asks for it looks at what it says: it isn't text of another kind.
    const [gave, ends] = [given.gave(job.id), given.ends(job.id)];
    const wrong = isShallow([job, gave, ends]) ? wrongJob(job, ends) : deep;
    if (wrong !== undefined) throw new Error(`the copy has a job ${wrong}`);
  }
  for (const run of given.runs()) {
    const wrong = isShallow(run) ? wrongRun(run) : deep;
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

/**
 * A job of a standby is run again as the job of its project that it is, for its branch's head alone (`back`), and nothing else
 * that the copy says. Each has it, by its name when the copy says no job: its branch is never one of this machine's own.
 */
function againHere(its: Again | undefined, name: string): Again {
  const { job, entry } = its !== undefined && "job" in its ? its : jobNamed(name);
  return { job, ...(entry === undefined ? {} : { entry }), back: true };
}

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
  { repositories, follows, celesto, say, now = Date.now(), most = {} }: TakeBackOptions,
): { jobs: string[]; runs: string[] } {
  const here = { ...MOST_HERE, ...most };
  const [theirs, ours] = [aFile(p), aFile(p)];
  const log = logIn(p);
  let its: ReadonlySet<string>;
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
        given.cutWhys(LINE_MOST);
        const left = given.keepOnly(repositories);
        given.notAfter(now);
        given.moveTo({
          ...{ log, again: againHere, isPage },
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
      const { back, running, ofCommit, bytes } = store.countsWith(ours);
      if (ofCommit > MOST.ofCommit || back > here.jobs || running > here.running || bytes > here.bytes)
        throw new Refused(
          `with what is here, it is more than standbys do: ${back} jobs, ${running} of them running, ${ofCommit} of one commit, ${Math.ceil(bytes / 1024 ** 2)} MB`,
        );
      its = new Set(given.list().map((job) => job.id));
      if (keeps(() => ownKept(p.logs))) {
        let left = here.logs;
        for (const [id, text] of Object.entries(logs))
          keeps(() => {
            const path = log(id);
            // By the jobs there are, and never over one that is here.
            if (given.get(id) === undefined || existsSync(path)) return;
            const its = left > 0 ? unpacked(text, LOG_MOST) : undefined;
            left -= its?.length ?? 0;
            if (its === undefined || left < 0) throw new Error("together they are too long");
            writeSecret(path, its);
          });
      }
      if (lost.length > 0) say(`couldn't keep all logs of what the standby did: ${printable(lost[0] as string)}`);
    } finally {
      given.close();
    }
    const taken = store.takeIn(ours);
    try {
      // Once the jobs they are for are here: one that is for none is deleted.
      const made = new Made(p.celesto);
      const own = made.all();
      // This machine deletes them, with its own sign-in: only those that its standby asked for, for the jobs that it had, and none
      // that this one asked for itself, whoever says otherwise.
      const isOwn = ({ box, key }: Asked) => box !== undefined && own.some((one) => one.box === box && one.key !== key);
      const asked = copy.asked.filter(
        (one) => isAsked(one) && isAskedWith(celesto, one) && its.has(one.job) && !isOwn(one),
      );
      const kept = asked.slice(0, Math.max(0, here.asked - own.length));
      made.put(kept);
      const left = copy.asked.length - kept.length;
      if (left > 0)
        say(
          `left out ${left} of the computers that the standby says it asked of Celesto, as this machine's standby would not: were they its own, they may run still, and its key's account lists them`,
        );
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
