import { Database } from "bun:sqlite";
import type { PullRequest } from "./codehost.ts";
import type { Given, JobToCome, RunBegan, RunHow, RunKept } from "./coming.ts";
import { labelList } from "./labels.ts";
import {
  type Again,
  type EndState,
  type EndThere,
  ITS_STANDBY,
  type Job,
  type JobRequest,
  type JobState,
  lockList,
  locksByTarget,
  mayMove,
  type Remote,
  type Steps,
  type Usage,
} from "./model.ts";
import { asMachine, LOCAL } from "./routing.ts";

/** The columns there were when the table was made again (below). */
const KEPT =
  "seq, id, project, name, commit_sha, command, weight, targets, state, target, created_at, started_at, ended_at, " +
  "exit_code, log, branch, repo, pr_number, pr_url, report, reported, background, replaced_by, locks, cpu_p95, " +
  "cpu_avg, peak_rss, wait_load, dirty, steps, remote, max_jobs";

/** The schema, one step per version (SQLite's `user_version`). A step is never changed once released. */
const MIGRATIONS: readonly string[] = [
  `create table jobs (
     seq         integer primary key autoincrement, -- the order jobs came in: the queue's order
     id          text    not null unique,
     project     text    not null,
     name        text    not null,
     commit_sha  text,
     command     text    not null, -- JSON: the command's words
     weight      integer not null check (weight >= 1),
     targets     text    not null, -- JSON: target names, in order
     state       text    not null check (state in ('queued', 'running', 'passed', 'failed', 'canceled', 'lost')),
     target      text,
     created_at  integer not null,
     started_at  integer,
     ended_at    integer,
     exit_code   integer,
     log         text     -- where its log is, when its target keeps one
   );
   create index jobs_by_state on jobs (state, seq);`,
  // What a job was run for: its branch, its repository (a remote's URL, without credentials) and its pull request.
  `alter table jobs add column branch text;
   alter table jobs add column repo text;
   alter table jobs add column pr_number integer;
   alter table jobs add column pr_url text;`,
  // Whether a job's status is posted on its commit (`run --report`), and the last one posted.
  `alter table jobs add column report integer not null default 0;
   alter table jobs add column reported text;
   alter table jobs add column background integer not null default 0;`,
  // The newer job that replaced a canceled one (`run --replace`).
  `alter table jobs add column replaced_by text;`,
  // What a job needs alone (`run --lock`): a JSON list of names, or nothing.
  `alter table jobs add column locks text;`,
  // History: the jobs that ended since a time (`history`), and those too old to keep (`prune`).
  `create index jobs_by_end on jobs (ended_at);`,
  // How heavy a job was (docs/plan/running.md › CPU and memory): its command's CPU (shares of the machine, 0 to 1), its
  // peak memory in bytes, and how busy the machine was while it waited.
  `alter table jobs add column cpu_p95 real;
   alter table jobs add column cpu_avg real;
   alter table jobs add column peak_rss integer;
   alter table jobs add column wait_load real;`,
  // Whether its working tree had changes to tracked files: it ran them, not its commit alone.
  `alter table jobs add column dirty integer not null default 0;`,
  // A workflow job's recipe for a target that runs it itself (JSON), and its run at that target's provider (JSON).
  `alter table jobs add column steps text;
   alter table jobs add column remote text;`,
  // The most of its project's jobs that run at once on a target (JSON, by target), when its settings say.
  `alter table jobs add column max_jobs text;`,
  // A job may weigh 0. SQLite changes no check of a table: the table is made again, its rows and their order as they are.
  `create table jobs_next (
     seq         integer primary key autoincrement,
     id          text    not null unique,
     project     text    not null,
     name        text    not null,
     commit_sha  text,
     command     text    not null,
     weight      integer not null check (weight >= 0),
     targets     text    not null,
     state       text    not null check (state in ('queued', 'running', 'passed', 'failed', 'canceled', 'lost')),
     target      text,
     created_at  integer not null,
     started_at  integer,
     ended_at    integer,
     exit_code   integer,
     log         text,
     branch      text,
     repo        text,
     pr_number   integer,
     pr_url      text,
     report      integer not null default 0,
     reported    text,
     background  integer not null default 0,
     replaced_by text,
     locks       text,
     cpu_p95     real,
     cpu_avg     real,
     peak_rss    integer,
     wait_load   real,
     dirty       integer not null default 0,
     steps       text,
     remote      text,
     max_jobs    text
   );
   insert into jobs_next (${KEPT}) select ${KEPT} from jobs;
   drop table jobs;
   alter table jobs_next rename to jobs;
   create index jobs_by_state on jobs (state, seq);
   create index jobs_by_end on jobs (ended_at);`,
  // What a job needs alone on one target only (JSON: lists of names, by target), or nothing.
  `alter table jobs add column locks_on text;`,
  // The runs of a commit's jobs (docs/plan/commits.md › Waiting for a commit): the jobs each has, and those it hasn't
  // settled.
  `create table runs (
     seq        integer primary key autoincrement, -- the order they began in
     id         text    not null unique,
     project    text    not null,
     commit_sha text    not null,
     planned    text    not null, -- JSON: its jobs' names
     unsettled  text    not null, -- JSON: those it had left when it said so last
     allowed    text    not null, -- JSON: the ids of its jobs whose failure doesn't fail it
     began_at   integer not null,
     ended_at   integer
   );
   create index runs_by_commit on runs (commit_sha);
   create index jobs_by_commit on jobs (commit_sha);
   alter table jobs add column given text; -- the router that gave it to this machine, by name
   -- The commits a router took this machine's push of: their jobs are there.
   create table pushed (
     commit_sha text    not null,
     repo       text    not null,
     router     text    not null,
     at         integer not null,
     primary key (commit_sha, repo)
   );`,
  // What running a job again needs (JSON: `Again`), and what each run's jobs that passed gave (JSON: `RunKept.results`).
  `alter table jobs add column again text;
   alter table runs add column results text not null default '{}';`,
  // Why a job never ran, when its target couldn't start it.
  `alter table jobs add column why text;`,
  // The machine that pushed it here, by the id its router has for it.
  `alter table jobs add column pushed_by text;`,
  // Whose a run is, the same way, and the repository it is for.
  `alter table runs add column pushed_by text;
   alter table runs add column repo text;`,
  // The file its agent kept it in last (`KeptIn`).
  `create table kept_in (inode text not null, mark text not null);`,
  // What the user's machine that runs a job must have (JSON: a list of labels), or nothing.
  `alter table jobs add column labels text;`,
  // What only its run knows, as a hash: with it, that takes its job back from the next agent. And what the job gave
  // (JSON), when a target ran it itself.
  `alter table jobs add column token text;
   alter table jobs add column gave text;`,
  // What finishes a run whose process is gone (docs/plan/commits.md › A run whose process is gone): its jobs, and which
  // of them only waited; how it was started (JSON: `RunHow`, nothing for one that is never finished), whether it
  // replaces the older ones of its branch, that branch, and the jobs it was still to queue (JSON).
  `alter table jobs add column run text;
   alter table jobs add column cut integer not null default 0;
   create index jobs_by_run on jobs (run);
   alter table runs add column how text;
   alter table runs add column replaces integer not null default 0;
   alter table runs add column branch text;
   alter table runs add column to_come text;`,
  // How a job that a target ran itself ended (JSON: `EndThere`), while what it has there is taken away (`Target.clear`).
  `alter table jobs add column ends text;`,
  // Whether a run ended for now, as all it has left waits for machines of the user's that a standby never sees.
  `alter table runs add column rests integer not null default 0;`,
  // What its giver calls a job that this machine was given.
  `alter table jobs add column given_as text;`,
  // The one machine that runs a job, by its name: any that can, without one.
  `alter table jobs add column on_machine text;`,
];

/** Whether `its` is the job that this machine ran for its standby as `ran`: its id is another's word, so what it is of is looked at. */
const IS_ITS = `ran.given = '${ITS_STANDBY}' and its.id = ran.given_as and its.given is null and its.project = ran.project
  and its.name = ran.name and its.commit_sha is ran.commit_sha`;
/**
 * Leaves out a job that this machine ran for its standby once the standby's own word of it is here, and says that it ended the same
 * way: it is one job, and that one says all of it. The other is kept, with its files (`Store.ranFor`): what was given back deletes
 * nothing that ran here. One that the standby lost sight of may have passed here: both are said then, and so is one that runs here
 * still. By the times too, which are this machine's own (`#timedHere`): the standby may call as many jobs the same as it likes, and
 * each that is said takes the place of one.
 */
const ONCE = `not exists (select 1 from jobs as ran join jobs as its on ${IS_ITS}
  where ran.seq = jobs.seq and ran.ended_at = its.ended_at and ran.started_at is its.started_at and its.state = ran.state)`;

interface Row {
  id: string;
  project: string;
  name: string;
  commit_sha: string | null;
  dirty: number;
  branch: string | null;
  repo: string | null;
  pr_number: number | null;
  pr_url: string | null;
  report: number;
  background: number;
  replaced_by: string | null;
  locks: string | null;
  locks_on: string | null;
  steps: string | null;
  remote: string | null;
  max_jobs: string | null;
  labels: string | null;
  on_machine: string | null;
  given: string | null;
  pushed_by: string | null;
  again: string | null;
  run: string | null;
  cut: number;
  command: string;
  weight: number;
  targets: string;
  state: JobState;
  target: string | null;
  created_at: number;
  started_at: number | null;
  ended_at: number | null;
  exit_code: number | null;
  log: string | null;
  cpu_p95: number | null;
  cpu_avg: number | null;
  peak_rss: number | null;
  wait_load: number | null;
  why: string | null;
}

const COLUMNS =
  "id, project, name, commit_sha, dirty, branch, repo, pr_number, pr_url, report, background, replaced_by, locks, locks_on, steps, remote, max_jobs, labels, on_machine, given, pushed_by, again, run, cut, command, " +
  "weight, " +
  "targets, state, target, " +
  "created_at, " +
  "started_at, ended_at, exit_code, log, cpu_p95, cpu_avg, peak_rss, wait_load, why";

function toJob(row: Row): Job {
  return {
    id: row.id,
    project: row.project,
    name: row.name,
    ...(row.commit_sha === null ? {} : { commit: row.commit_sha }),
    ...(row.dirty === 1 ? { dirty: true } : {}),
    ...(row.branch === null ? {} : { branch: row.branch }),
    ...(row.repo === null ? {} : { repo: row.repo }),
    ...(row.pr_number === null ? {} : { pr: { number: row.pr_number, url: row.pr_url } }),
    ...(row.report === 1 ? { report: true } : {}),
    ...(row.background === 1 ? { background: true } : {}),
    ...(row.replaced_by === null ? {} : { replacedBy: row.replaced_by }),
    ...(row.locks === null ? {} : { locks: JSON.parse(row.locks) as string[] }),
    ...(row.locks_on === null ? {} : { locksOn: JSON.parse(row.locks_on) as Record<string, string[]> }),
    ...(row.steps === null ? {} : { steps: JSON.parse(row.steps) as Steps }),
    ...(row.remote === null ? {} : { remote: JSON.parse(row.remote) as Remote }),
    ...(row.max_jobs === null ? {} : { maxJobs: JSON.parse(row.max_jobs) as Record<string, number> }),
    ...(row.labels === null ? {} : { labels: JSON.parse(row.labels) as string[] }),
    ...(row.on_machine === null ? {} : { onMachine: row.on_machine }),
    ...(row.given === null ? {} : { given: row.given }),
    ...(row.pushed_by === null ? {} : { pushedBy: row.pushed_by }),
    ...(row.again === null ? {} : { again: JSON.parse(row.again) as Again }),
    ...(row.run === null ? {} : { run: row.run }),
    ...(row.cut === 1 ? { cut: true } : {}),
    command: JSON.parse(row.command) as string[],
    weight: row.weight,
    targets: JSON.parse(row.targets) as string[],
    state: row.state,
    target: row.target,
    createdAt: row.created_at,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    exitCode: row.exit_code,
    log: row.log,
    ...(row.cpu_p95 === null ? {} : { cpuP95: row.cpu_p95 }),
    ...(row.cpu_avg === null ? {} : { cpuAvg: row.cpu_avg }),
    ...(row.peak_rss === null ? {} : { peakRss: row.peak_rss }),
    ...(row.wait_load === null ? {} : { waitLoad: row.wait_load }),
    ...(row.why === null ? {} : { why: row.why }),
  };
}

type RunRow = Record<"id" | "project" | "commit_sha" | "planned" | "unsettled" | "allowed" | "results", string> &
  Record<"branch" | "repo" | "pushed_by" | "to_come" | "how", string | null> &
  Record<"rests" | "began_at", number> & { ended_at: number | null };

const RUN =
  "id, project, commit_sha, branch, repo, pushed_by, planned, unsettled, allowed, results, how, to_come, rests, began_at, ended_at";

function toRun(row: RunRow): Omit<OpenRun, "how"> & { how: RunHow | null; endedAt: number | null } {
  return {
    id: row.id,
    project: row.project,
    commit: row.commit_sha,
    planned: JSON.parse(row.planned) as string[],
    left: JSON.parse(row.unsettled) as string[],
    allowed: JSON.parse(row.allowed) as string[],
    results: JSON.parse(row.results) as Record<string, Given>,
    how: JSON.parse(row.how ?? "null") as RunHow | null,
    jobs: JSON.parse(row.to_come ?? "[]") as JobToCome[],
    rests: row.rests === 1,
    beganAt: row.began_at,
    endedAt: row.ended_at,
    ...(row.branch === null ? {} : { branch: row.branch }),
    ...(row.repo === null ? {} : { repo: row.repo }),
    ...(row.pushed_by === null ? {} : { pushedBy: row.pushed_by }),
  };
}

/** A job's locks by target as its row keeps them: nothing when it has none. */
function keptLocksOn(given: Readonly<Record<string, readonly string[]>>): string | null {
  const locks = locksByTarget(given);
  return Object.keys(locks).length === 0 ? null : JSON.stringify(locks);
}

/** The most kept of what a job gave, in characters: the outputs of its steps, as a run keeps them. */
const GAVE_MAX = 1_000_000;

const hashed = (token: string): string => new Bun.CryptoHasher("sha256").update(token).digest("hex");

/** A move a job can't make (its state changed, or the move isn't allowed). */
export class MoveRefused extends Error {}

/** A run of a commit's jobs, as it is kept: over (`endedAt`), or not when the agent last heard of it. */
export interface KeptRun {
  id: string;
  project: string;
  planned: string[];
  left: string[];
  allowed: string[];
  results: Record<string, Given>;
  beganAt: number;
  endedAt: number | null;
  /** The machine that pushed it (`JobRequest.pushedBy`), and its repository. */
  pushedBy?: string;
  repo?: string;
}

/** A run in the background that isn't over, as the agent last heard: with what finishes it (`Unfinished`). */
export interface OpenRun extends Omit<KeptRun, "endedAt"> {
  commit: string;
  branch?: string;
  how: RunHow;
  /** The jobs it was still to queue. */
  jobs: JobToCome[];
  rests: boolean;
}

/** What a state that came from another folder has instead of what it had there (`Store.moveTo`). */
export interface Moved {
  log: (id: string) => string;
  how: (run: OpenRun) => RunHow | undefined;
  again?: (its: Again | undefined, name: string) => Again | undefined;
  /** Whether where a job ran has a page of this address: one that isn't is shown nowhere. */
  isPage?: (url: string) => boolean;
}

/** How the store tells the time and makes ids: real ones by default, fixed ones in tests. */
export interface Clock {
  now: () => number;
  id: () => string;
}

const realClock: Clock = {
  now: () => Date.now(),
  // The time first, so ids read in roughly the order jobs came; the random part keeps two in one millisecond apart.
  id: () => `j${Date.now().toString(36)}${crypto.randomUUID().slice(0, 8)}`,
};

/** Which file a queue's state is in: one that is in another is a copy. */
export interface KeptIn {
  /** Its number on the disk: a copy has another. */
  inode: string;
  /** What its agent wrote beside it too (`Paths.mark`), new at each start and stop. */
  mark: string;
}

/** Every table and index of a state, with the words that made it, each as any SQLite writes them. */
function tablesIn(db: Database): string {
  const made = db.query("select type, name, tbl_name as of, sql from sqlite_schema order by type, name").all() as {
    sql: string | null;
  }[];
  return JSON.stringify(made.map((its) => ({ ...its, sql: its.sql?.replace(/["\s]+/g, " ") ?? null })));
}

/**
 * Whether a file has the tables that this Towerline, or one before it, makes, and nothing else ("own"). SQLite takes far
 * more for a table than rows: a column with an expression, a check, a trigger, each done as the rows are read or changed.
 * One that says it is a newer Towerline's may have any: nothing of it is read, and a `Store` says so.
 */
export function tablesOf(db: Database): "own" | "newer" | "others" {
  const { user_version: version } = db.query("pragma user_version").get() as { user_version: number };
  if (version > MIGRATIONS.length) return "newer";
  const own = new Database(":memory:");
  try {
    for (const step of MIGRATIONS.slice(0, Math.max(0, version))) own.run(step);
    return tablesIn(db) === tablesIn(own) ? "own" : "others";
  } finally {
    own.close();
  }
}

/** The queue's state: its jobs, in a SQLite file (or in memory, with `:memory:`). */
export class Store {
  readonly #db: Database;
  readonly #clock: Clock;

  constructor(path: string, clock: Clock = realClock) {
    this.#db = new Database(path, { create: true, strict: true });
    this.#clock = clock;
    try {
      this.#db.run("pragma busy_timeout = 5000");
      this.#migrate();
      this.#db.run("pragma journal_mode = wal");
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  #migrate(): void {
    const at = (this.#db.query("pragma user_version").get() as { user_version: number }).user_version;
    if (at > MIGRATIONS.length) {
      throw new Error(`the queue's state is from a newer Towerline (schema ${at}): update Towerline`);
    }
    for (let version = at; version < MIGRATIONS.length; version++) {
      this.#db.transaction(() => {
        this.#db.run(MIGRATIONS[version] as string);
        this.#db.run(`pragma user_version = ${version + 1}`);
      })();
    }
  }

  /** Queues a job and returns it. `token`: what its run alone knows of it. */
  add(request: JobRequest, token?: string): Job {
    const id = this.#clock.id();
    this.#db
      .query(
        `insert into jobs (id, project, name, commit_sha, dirty, branch, repo, pr_number, pr_url, report, background,
                           locks, locks_on, steps, max_jobs, labels, on_machine, given, given_as, pushed_by, again, run, token, command, weight, targets,
                           state, created_at)
         values ($id, $project, $name, $commit, $dirty, $branch, $repo, $pr_number, $pr_url, $report, $background,
                 $locks, $locks_on, $steps, $max_jobs, $labels, $on_machine, $given, $given_as, $pushed_by, $again, $run, $token, $command, $weight, $targets,
                 'queued', $now)`,
      )
      .run({
        id,
        project: request.project,
        name: request.name,
        commit: request.commit ?? null,
        dirty: request.dirty === true ? 1 : 0,
        branch: request.branch ?? null,
        repo: request.repo ?? null,
        pr_number: request.pr?.number ?? null,
        pr_url: request.pr?.url ?? null,
        report: request.report === true ? 1 : 0,
        background: request.background === true ? 1 : 0,
        locks:
          request.locks === undefined || request.locks.length === 0 ? null : JSON.stringify(lockList(request.locks)),
        locks_on: keptLocksOn(request.locksOn ?? {}),
        steps: request.steps === undefined ? null : JSON.stringify(request.steps),
        max_jobs:
          request.maxJobs === undefined || Object.keys(request.maxJobs).length === 0
            ? null
            : JSON.stringify(request.maxJobs),
        labels:
          request.labels === undefined || request.labels.length === 0
            ? null
            : JSON.stringify(labelList(request.labels)),
        on_machine: request.onMachine ?? null,
        given: request.given ?? null,
        given_as: request.givenAs ?? null,
        pushed_by: request.pushedBy ?? null,
        again: request.again === undefined ? null : JSON.stringify(request.again),
        run: request.run ?? null,
        token: token === undefined ? null : hashed(token),
        command: JSON.stringify(request.command),
        weight: request.weight,
        targets: JSON.stringify(request.targets),
        now: this.#clock.now(),
      });
    const job = this.get(id) as Job;
    this.#heard(job);
    return job;
  }

  /** A machine has another name: the jobs that are for it alone are so by that one, also when they are run again. */
  renamed(from: string, to: string): void {
    this.#db
      .query(
        "update jobs set on_machine = $to, again = json_set(again, '$.on', $on) where on_machine = $from collate nocase",
      )
      .run({ from, to, on: asMachine(to) });
  }

  /** Hears each job queued and each move a job makes, once kept. */
  onChange: ((job: Job) => void) | undefined;

  /** The last status posted on a job's commit (`Reporter`), or nothing. */
  reported(id: string): string | undefined {
    const row = this.#db.query("select reported from jobs where id = $id").get({ id }) as {
      reported: string | null;
    } | null;
    return row?.reported ?? undefined;
  }

  /**
   * Whether a job that reports came after this one, for the same repository, commit and name: its status is the one
   * the code host shows, and this one's mustn't replace it.
   */
  superseded(id: string): boolean {
    return this.newestReporting(id) !== id;
  }

  /**
   * The last job that reports for the same repository, commit and name as this one (itself, when none came after). By when
   * they came to be, as all that says which of a commit's is the last: one that a standby gave back is here after newer
   * ones.
   */
  newestReporting(id: string): string {
    const row = this.#db
      .query(
        `select newer.id from jobs newer, jobs this
         where this.id = $id and newer.report = 1 and (newer.created_at, newer.seq) > (this.created_at, this.seq)
           and newer.name = this.name and newer.repo is this.repo and newer.commit_sha is this.commit_sha
         order by newer.created_at desc, newer.seq desc limit 1`,
      )
      .get({ id }) as { id: string } | null;
    return row?.id ?? id;
  }

  /** Forgets the last status posted on a job's commit: it is posted again. */
  clearReported(id: string): void {
    this.#db.query("update jobs set reported = null where id = $id").run({ id });
  }

  /** The file it was kept in when its agent started last, or nothing for one from before that was kept. */
  keptIn(): KeptIn | undefined {
    return (this.#db.query("select inode, mark from kept_in").get() as KeptIn | null) ?? undefined;
  }

  /** Keeps which file it is in. */
  keepIn({ inode, mark }: KeptIn): void {
    this.#db.transaction(() => {
      this.#db.run("delete from kept_in");
      this.#db.query("insert into kept_in (inode, mark) values ($inode, $mark)").run({ inode, mark });
    })();
  }

  /** Keeps the last status posted on a job's commit. */
  setReported(id: string, reported: string): void {
    this.#db.query("update jobs set reported = $reported where id = $id").run({ id, reported });
  }

  /** The repositories jobs were of, each with the projects' names they had, the last ones first. */
  repositories(): { project: string; repo: string }[] {
    return this.#db
      .query("select project, repo from jobs where repo is not null group by project, repo order by max(seq) desc")
      .all() as { project: string; repo: string }[];
  }

  /**
   * Whether a job of this repository ran (or runs, or waits) for this commit: a canceled one doesn't count, but for one that
   * waits for its run to go on (`openRuns`).
   */
  hasCommit(commit: string, repo: string): boolean {
    const row = this.#db
      .query(
        `select 1 from jobs where commit_sha = $commit and repo = $repo and dirty = 0
           and (state != 'canceled' or (cut = 1 and run in (select id from runs where ended_at is null and how is not null)))
         limit 1`,
      )
      .get({ commit, repo });
    return row !== null;
  }

  /** Whether a run of this commit in this repository isn't over, and is finished were its process gone (`openRuns`). */
  isBegun(commit: string, repo: string): boolean {
    const row = this.#db
      .query(
        `select 1 from runs where commit_sha = $commit and repo = $repo and ended_at is null and how is not null limit 1`,
      )
      .get({ commit, repo });
    return row !== null;
  }

  /** One job, or nothing. */
  get(id: string): Job | undefined {
    const row = this.#db.query(`select ${COLUMNS} from jobs where id = $id`).get({ id }) as Row | null;
    return row === null ? undefined : toJob(row);
  }

  /** The jobs in these states (all of them with none), in the order they came. */
  list(...states: JobState[]): Job[] {
    const rows = (
      states.length === 0
        ? this.#db.query(`select ${COLUMNS} from jobs order by seq`).all()
        : this.#db
            .query(`select ${COLUMNS} from jobs where state in (select value from json_each($states)) order by seq`)
            .all({ states: JSON.stringify(states) })
    ) as Row[];
    return rows.map(toJob);
  }

  /** The jobs that ended at or after `since` (ms since the epoch), and those that run or wait now, in the order they came: each `ONCE`. */
  history(since: number): Job[] {
    const rows = this.#db
      .query(`select ${COLUMNS} from jobs where (ended_at >= $since or ended_at is null) and ${ONCE} order by seq`)
      .all({ since }) as Row[];
    return rows.map(toJob);
  }

  /**
   * The usual time of each of these projects' jobs (by name): the nearest-rank median of its runs that passed and ended
   * at or after `since`, once it has `least`. In one query, by `JSON.stringify([project, name])`.
   */
  usualTimes(
    names: readonly Pick<Job, "project" | "name">[],
    since: number,
    least: number,
    /** Of the runs for this repository only: a name says nothing of whose it is. */
    repo: string | null = null,
  ): Map<string, number> {
    if (names.length === 0) return new Map();
    const rows = this.#db
      .query(
        `with asked as (
           select distinct json_extract(value, '$[0]') as project, json_extract(value, '$[1]') as name from json_each($names)
         ), runs as (
           select j.project, j.name, j.ended_at - j.started_at as ran,
                  row_number() over (partition by j.project, j.name order by j.ended_at - j.started_at) as rank,
                  count(*) over (partition by j.project, j.name) as runs
             from (select * from jobs where state = 'passed' and ended_at >= $since and ${ONCE}) j
                  join asked a on a.project = j.project and a.name = j.name
            where j.started_at is not null and ($repo is null or j.repo = $repo)
         )
         select project, name, ran from runs where runs >= $least and rank = (runs + 1) / 2`,
      )
      .all({ names: JSON.stringify(names.map((n) => [n.project, n.name])), since, least, repo }) as {
      project: string;
      name: string;
      ran: number;
    }[];
    return new Map(rows.map((r) => [JSON.stringify([r.project, r.name]), r.ran]));
  }

  /** The last `n` jobs that ended, newest first: each `ONCE`. */
  recent(n: number): Job[] {
    const rows = this.#db
      .query(
        `select ${COLUMNS} from jobs where ended_at is not null and ${ONCE} order by ended_at desc, seq desc limit $n`,
      )
      .all({ n }) as Row[];
    return rows.map(toJob);
  }

  /** The last `n` jobs that ended of those a machine pushed (`JobRequest.pushedBy`), newest first. */
  recentOf(pushedBy: string, n: number): Job[] {
    const rows = this.#db
      .query(
        `select ${COLUMNS} from jobs where pushed_by = $by and ended_at is not null order by ended_at desc, seq desc limit $n`,
      )
      .all({ by: pushedBy, n }) as Row[];
    return rows.map(toJob);
  }

  /** The id that this machine ran a job of its standby under, last: what it kept of it is by that one. Nothing when it didn't. */
  ranFor(id: string): string | undefined {
    const row = this.#db
      .query(
        `select ran.id from jobs as its join jobs as ran on ${IS_ITS} where its.id = $id
         order by ran.ended_at is its.ended_at desc, ran.seq desc limit 1`,
      )
      .get({ id }) as { id: string } | null;
    return row?.id;
  }

  /** The ids of the jobs kept that a standby gave back. */
  givenBack(): string[] {
    const rows = this.#db.query("select id from jobs where json_extract(again, '$.back')").all() as { id: string }[];
    return rows.map((row) => row.id);
  }

  /** The ids of the jobs kept that failed or were lost. */
  failures(): string[] {
    const rows = this.#db
      .query("select id from jobs where ended_at is not null and state in ('failed', 'lost')")
      .all() as { id: string }[];
    return rows.map((row) => row.id);
  }

  /** Deletes the jobs that ended before `before` (ms since the epoch). Says how many. */
  prune(before: number): number {
    this.#db.query("delete from runs where coalesce(ended_at, began_at) < $before").run({ before });
    this.#db.query("delete from pushed where at < $before").run({ before });
    return this.#db.query("delete from jobs where ended_at < $before").run({ before }).changes;
  }

  /** The jobs of a commit, in the order they came to be: not those that ran changes of a working tree with it. */
  jobsOf(commit: string): Job[] {
    return (
      this.#db
        .query(`select ${COLUMNS} from jobs where commit_sha = $commit and dirty = 0 order by created_at, seq`)
        .all({ commit }) as Row[]
    ).map(toJob);
  }

  /** The runs of a commit's jobs, in the order they began. */
  runsOf(commit: string): KeptRun[] {
    const rows = this.#db
      .query(
        "select id, project, planned, unsettled, allowed, results, began_at, ended_at, pushed_by, repo from runs where commit_sha = $commit order by began_at, seq",
      )
      .all({ commit }) as {
      id: string;
      project: string;
      planned: string;
      unsettled: string;
      allowed: string;
      results: string;
      began_at: number;
      ended_at: number | null;
      pushed_by: string | null;
      repo: string | null;
    }[];
    return rows.map((row) => ({
      id: row.id,
      project: row.project,
      planned: JSON.parse(row.planned) as string[],
      left: JSON.parse(row.unsettled) as string[],
      allowed: JSON.parse(row.allowed) as string[],
      results: JSON.parse(row.results) as Record<string, Given>,
      beganAt: row.began_at,
      endedAt: row.ended_at,
      ...(row.pushed_by === null ? {} : { pushedBy: row.pushed_by }),
      ...(row.repo === null ? {} : { repo: row.repo }),
    }));
  }

  /** The runs that aren't over and can be finished, in the order they began; or that one (`id`). */
  openRuns(id?: string): OpenRun[] {
    const rows = this.#db
      .query(
        `select ${RUN} from runs where ended_at is null and how is not null and id = coalesce($id, id) order by seq`,
      )
      .all({ id: id ?? null }) as RunRow[];
    return rows.map((row) => {
      const { how, endedAt: _, ...run } = toRun(row);
      return { ...run, how: how as RunHow };
    });
  }

  /** Every run, over or not, in the order they came. */
  runs(): ReturnType<typeof toRun>[] {
    return (this.#db.query(`select ${RUN} from runs order by seq`).all() as RunRow[]).map(toRun);
  }

  /** The jobs of a run, in the order they came. */
  jobsOfRun(id: string): Job[] {
    const rows = this.#db.query(`select ${COLUMNS} from jobs where run = $id order by seq`).all({ id }) as Row[];
    return rows.map(toJob);
  }

  /**
   * The jobs planned by the runs that began after this one, for its commit, or for its branch when their jobs replace
   * those of older runs: what a newer push has, or its user ran again. By when they began: one that a standby gave back
   * came here after runs that are newer.
   */
  plannedSince(id: string): string[] {
    const rows = this.#db
      .query(
        `select newer.planned from runs newer, runs this
         where this.id = $id and (newer.began_at, newer.seq) > (this.began_at, this.seq)
           and newer.project = this.project and newer.repo is this.repo
           and (newer.commit_sha = this.commit_sha
                or (newer.branch = this.branch and newer.replaces = 1))`,
      )
      .all({ id }) as { planned: string }[];
    return rows.flatMap((row) => JSON.parse(row.planned) as string[]);
  }

  /** How each run was started that came here before this one, for the same commit of the same branch. */
  runsLike(id: string): RunHow[] {
    const rows = this.#db
      .query(
        `select other.how from runs other, runs this
         where this.id = $id and other.seq < this.seq and other.commit_sha = this.commit_sha
           and other.repo is this.repo and other.branch is this.branch and other.how is not null`,
      )
      .all({ id }) as { how: string }[];
    return rows.map(({ how }) => JSON.parse(how) as RunHow);
  }

  /** Whether a run may be finished still: how it was started is known, and it isn't over. */
  isOpen(id: string): boolean {
    return (
      this.#db.query("select 1 from runs where id = $id and ended_at is null and how is not null").get({ id }) !== null
    );
  }

  /** Keeps a run that began, or one that is there again after an agent before this one: it keeps its place. */
  runBegan(run: RunBegan & RunKept): void {
    this.#db
      .query(
        `insert into runs (id, project, commit_sha, planned, unsettled, allowed, results, began_at, pushed_by, repo,
                           branch, how, replaces, to_come, rests)
         values ($id, $project, $commit, $planned, $left, $allowed, $results, $now, $by, $repo, $branch, $how, $replaces,
                 $jobs, $rests)
         on conflict (id) do update set unsettled = excluded.unsettled, allowed = excluded.allowed,
                                        results = excluded.results, to_come = excluded.to_come, rests = excluded.rests,
                                        ended_at = null`,
      )
      .run({
        id: run.id,
        project: run.project,
        commit: run.commit,
        planned: JSON.stringify(run.planned),
        left: JSON.stringify(run.left),
        allowed: JSON.stringify(run.allowed),
        results: JSON.stringify(run.results),
        by: run.pushedBy ?? null,
        repo: run.repo ?? null,
        branch: run.branch ?? null,
        how: run.how === undefined ? null : JSON.stringify(run.how),
        replaces: run.replaces === true ? 1 : 0,
        jobs: JSON.stringify(run.jobs ?? []),
        rests: run.rests === true ? 1 : 0,
        now: this.#clock.now(),
      });
  }

  /** Keeps that a router took this machine's push of a commit: it is run there. */
  pushed({ commit, repo }: { commit: string; repo: string }, router: string): void {
    this.#db
      .query("insert or replace into pushed (commit_sha, repo, router, at) values ($commit, $repo, $router, $now)")
      .run({ commit, repo, router, now: this.#clock.now() });
  }

  /** The router that took this machine's push of a commit, of this repository or any, if one did. */
  routerOf(commit: string, repo?: string): string | undefined {
    const row = this.#db
      .query("select router from pushed where commit_sha = $commit and repo = coalesce($repo, repo) order by at desc")
      .get({ commit, repo: repo ?? null }) as { router: string } | null;
    return row?.router;
  }

  /** Keeps how a run is now. */
  runNow(id: string, { left, allowed, results, jobs = [], rests = false }: RunKept): void {
    this.#db
      .query(
        `update runs set unsettled = $left, allowed = $allowed, results = $results, to_come = $jobs, rests = $rests
         where id = $id`,
      )
      .run({
        id,
        left: JSON.stringify(left),
        allowed: JSON.stringify(allowed),
        results: JSON.stringify(results),
        jobs: JSON.stringify(jobs),
        rests: rests ? 1 : 0,
      });
  }

  /**
   * A run is over: what it has left never ran, for the reason `why` when it isn't finished. So those of its jobs that only
   * waited are canceled, which is news.
   */
  runEnded(id: string, why?: string): void {
    if (why !== undefined) this.#db.query("update jobs set why = $why where run = $id and cut = 1").run({ id, why });
    this.#db.query("update runs set ended_at = $now where id = $id").run({ id, now: this.#clock.now() });
    for (const job of this.jobsOfRun(id)) if (job.cut) this.#heard(job);
  }

  /** Says the pull request a job was run for, once found: only a job that has none yet. Whether it took it. */
  setPullRequest(id: string, pr: PullRequest): boolean {
    return (
      this.#db
        .query("update jobs set pr_number = $number, pr_url = $url where id = $id and pr_number is null")
        .run({ id, number: pr.number, url: pr.url }).changes > 0
    );
  }

  /**
   * Starts a queued job on one of the targets it lists, with where the target keeps its log and how busy the machine
   * was while it waited, when that is known.
   */
  start(id: string, target: string, log: string | null = null, waitLoad: number | null = null): Job {
    return this.#move(id, "running", { target, started_at: this.#clock.now(), log, wait_load: waitLoad }, (job) =>
      job.targets.includes(target) ? undefined : `job \`${id}\` doesn't list the target \`${target}\``,
    );
  }

  /**
   * Puts a running job back in the queue, at its place there: its target refused to start it, and nothing ran. Nothing
   * when it isn't one: it ended, runs on another target, or has a machine there already.
   */
  takeBack(id: string, target: string): Job | undefined {
    const back = this.#db
      .query(
        `update jobs set state = 'queued', target = null, started_at = null, log = null, wait_load = null, remote = null
         where id = $id and state = 'running' and target = $target
           and (remote is null or json_extract(remote, '$.waits') = 1)`,
      )
      .run({ id, target });
    if (back.changes === 0) return undefined;
    const job = this.get(id) as Job;
    this.#heard(job);
    return job;
  }

  /** Whether this is the token its run was given: false for a job that kept none. */
  isToken(id: string, token: string): boolean {
    const row = this.#db.query("select token from jobs where id = $id").get({ id }) as { token: string | null } | null;
    return row?.token === hashed(token);
  }

  /** Keeps what a job a target ran gave, for a run that asks once it ended. One that gave too much gave nothing here. */
  setGave(id: string, gave: unknown): void {
    const text = JSON.stringify(gave);
    if (text.length <= GAVE_MAX) this.#db.query("update jobs set gave = $text where id = $id").run({ id, text });
  }

  /** Writes all of it, as it is now, to a file that isn't there yet: another agent can start from that one. */
  copyTo(path: string): void {
    this.#db.query("vacuum into $path").run({ path });
  }

  /** How many rows it changed since it was opened: more, and there is something a copy from before doesn't have. */
  changes(): number {
    return (this.#db.query("select total_changes() as n").get() as { n: number }).n;
  }

  /**
   * Has it be this folder's, as its state came from another one: where each job's log is (`log`, by its id), and how each
   * run is gone on with here (`how`), which is over when it can't be. `again`: how a job of it is run again here.
   */
  moveTo({ log, how, again = (its) => its, isPage = () => true }: Moved): void {
    this.#db.transaction(() => {
      const jobs = this.#db.query("select id, name, again, remote from jobs").all() as (Record<"id" | "name", string> &
        Record<"again" | "remote", string | null>)[];
      // Asked of every job: one with no log yet has it by its id once it runs.
      for (const { id, name, again: its, remote } of jobs) {
        this.#db.query("update jobs set log = $log where id = $id and log is not null").run({ id, log: log(id) });
        const { url, ...at } = JSON.parse(remote ?? "{}") as Remote;
        if (url != null && !isPage(url))
          this.#db.query("update jobs set remote = $at where id = $id").run({ id, at: JSON.stringify(at) });
        const said = again(its === null ? undefined : (JSON.parse(its) as Again), name);
        this.#db
          .query("update jobs set again = $again where id = $id")
          .run({ id, again: said === undefined ? null : JSON.stringify(said) });
      }
      for (const run of this.openRuns()) {
        const its = how(run);
        if (its === undefined) this.runEnded(run.id);
        else this.#db.query("update runs set how = $how where id = $id").run({ id: run.id, how: JSON.stringify(its) });
      }
    })();
  }

  /**
   * Has it be of these repositories alone, by their address, each under its project's name, and forgets what only the machines
   * around the one it came from knew: who pushed a job or gave it, what a run takes its job back with, and that one of `local` was
   * given to this machine, which is `local` here. How many jobs it left out.
   */
  keepOnly(repositories: ReadonlyMap<string, string>): number {
    const its = JSON.stringify([...repositories].map(([repo, project]) => ({ repo, project })));
    const known = "(select value ->> 'repo' as repo, value ->> 'project' as project from json_each($its))";
    return this.#db.transaction(() => {
      let left = 0;
      for (const table of ["runs", "jobs"]) {
        const others = `delete from ${table} where repo is null or repo not in (select repo from ${known})`;
        left = this.#db.query(others).run({ its }).changes;
        this.#db
          .query(
            `update ${table} set pushed_by = null, project = (select project from ${known} as k where k.repo = ${table}.repo)`,
          )
          .run({ its });
      }
      this.#db.run("update jobs set given = null, given_as = null, token = null");
      this.#db.query("update jobs set remote = null where target = $local").run({ local: LOCAL });
      return left;
    })();
  }

  /** Has nothing in it be of a time to come, nor of one that no clock says: where it was made, one may say what it likes. */
  notAfter(now: number): void {
    const until = (table: string, ...times: string[]) =>
      this.#db
        .query(`update ${table} set ${times.map((at) => `${at} = max(0, min(${at}, $now))`).join(", ")}`)
        .run({ now });
    this.#db.transaction(() => {
      until("jobs", "created_at", "started_at", "ended_at");
      until("runs", "began_at", "ended_at");
    })();
  }

  /**
   * Cuts why its jobs ended as they did, which may be all that a provider's program said, to so many characters. Read here,
   * as all is that is looked at of a copy: for SQLite a text's length is up to its first NUL, and of two keys of one name it
   * takes the first, where `JSON.parse` takes the last.
   */
  cutWhys(most: number): void {
    this.#db.transaction(() => {
      const all = this.#db.query("select id, why from jobs where why is not null").all() as {
        id: string;
        why: string;
      }[];
      const write = this.#db.query("update jobs set why = $why where id = $id");
      for (const { id, why } of all) if (why.length > most) write.run({ id, why: why.slice(0, most) });
      const ended = this.#db.query("select id from jobs where ends is not null").all() as { id: string }[];
      for (const { id } of ended) {
        const { why = null, ...ends } = this.ends(id) as EndThere;
        if (why !== null && why.length > most) this.setEnds(id, { ...ends, why: why.slice(0, most) });
      }
    })();
  }

  /** The most jobs that a repository's commit has here, how many there are in all, and how many runs. */
  counts(): { jobs: number; ofCommit: number; runs: number } {
    return this.#db
      .query(
        `select (select count(*) from jobs) as jobs, (select count(*) from runs) as runs,
                coalesce((select max(n) from (select count(*) as n from jobs group by repo, commit_sha)), 0) as ofCommit`,
      )
      .get() as { jobs: number; ofCommit: number; runs: number };
  }

  /**
   * What there would be here with another state taken in (`takeIn`): the most jobs of a commit that it has jobs of, the jobs
   * that a standby gave back, those of them that run, and the bytes of both.
   */
  countsWith(file: string): { ofCommit: number; back: number; running: number; bytes: number } {
    this.#db.query("attach database $file as other").run({ file });
    try {
      const both = (what: string, of = "") =>
        `(select id, ${what} from main.jobs ${of} union select id, ${what} from other.jobs)`;
      const of = "where commit_sha in (select commit_sha from other.jobs)";
      const pages = (db: string) =>
        `(select page_count * page_size from pragma_page_count('${db}'), pragma_page_size('${db}'))`;
      return this.#db
        .query(
          `select coalesce((select max(n) from (select count(*) as n from ${both("repo, commit_sha", of)}
                                                group by repo, commit_sha)), 0) as ofCommit,
                  (select count(*) from ${both("1", "where json_extract(again, '$.back')")}) as back,
                  (select count(*) from ${both("state", "where json_extract(again, '$.back')")} where state = 'running') as running,
                  ${pages("main")} + ${pages("other")} as bytes`,
        )
        .get() as { ofCommit: number; back: number; running: number; bytes: number };
    } finally {
      this.#db.run("detach database other");
    }
  }

  /**
   * Takes in the jobs and the runs of another state, but for those it has already: all of them, or none. The file is one
   * that a `Store` opened, so it has this one's tables. Says the ids of both, in the order they came.
   */
  takeIn(file: string): { jobs: string[]; runs: string[] } {
    this.#db.query("attach database $file as other").run({ file });
    try {
      return this.#db.transaction(() => {
        const jobs = this.#takeAll("jobs");
        this.#timedHere(jobs);
        return { jobs, runs: this.#takeAll("runs") };
      })();
    } finally {
      this.#db.run("detach database other");
    }
  }

  /**
   * Those of these jobs that this machine ran for its standby (`ONCE`) ran as long as they did here: the standby counts from when it
   * gave one, so what that waited for here (a lock, a slot) would be a part of it. None starts before it came, whatever the two
   * clocks say.
   */
  #timedHere(ids: readonly string[]): void {
    const measured = "started_at, ended_at, cpu_p95, cpu_avg, peak_rss, wait_load";
    const from = `from jobs as ran where ${IS_ITS} and ran.ended_at is not null and ran.state = its.state`;
    this.#db
      .query(
        `update jobs as its set (${measured}, created_at) =
           (select ${measured}, min(its.created_at, coalesce(ran.started_at, ran.ended_at)) ${from} order by ran.seq desc limit 1)
         where its.id in (select value from json_each($ids)) and exists (select 1 ${from})`,
      )
      .run({ ids: JSON.stringify(ids) });
  }

  #takeAll(table: "jobs" | "runs"): string[] {
    // Its place here is after those there are: that is each table's own.
    const columns = (this.#db.query(`pragma table_info(${table})`).all() as { name: string }[])
      .map(({ name }) => name)
      .filter((name) => name !== "seq")
      .join(", ");
    const taken = this.#db
      .query(
        `insert into main.${table} (${columns}) select ${columns} from other.${table}
         where id not in (select id from main.${table}) order by seq returning id`,
      )
      .all() as { id: string }[];
    return taken.map(({ id }) => id);
  }

  /** Keeps how a job ended there, before what it has there is taken away: its end, once that is done. */
  setEnds(id: string, ends: EndThere): void {
    this.#db.query("update jobs set ends = $text where id = $id").run({ id, text: JSON.stringify(ends) });
  }

  /** How a job that still counts as running ended there, when it is known (`setEnds`). */
  ends(id: string): EndThere | undefined {
    const row = this.#db.query("select ends from jobs where id = $id").get({ id }) as { ends: string | null } | null;
    return row === null || row.ends === null ? undefined : (JSON.parse(row.ends) as EndThere);
  }

  /** What a job a target ran gave, or nothing. */
  gave(id: string): unknown {
    const row = this.#db.query("select gave from jobs where id = $id").get({ id }) as { gave: string | null } | null;
    return row === null || row.gave === null ? undefined : JSON.parse(row.gave);
  }

  /** Keeps where a running job runs at its target's provider, once it started there. */
  setRemote(id: string, remote: Remote): Job {
    const job = this.get(id);
    if (job === undefined) throw new MoveRefused(`no job \`${id}\``);
    if (job.state !== "running") throw new MoveRefused(`job \`${id}\` is ${job.state}: it runs nowhere now`);
    this.#db.query("update jobs set remote = $remote where id = $id").run({ id, remote: JSON.stringify(remote) });
    const moved = this.get(id) as Job;
    // Where it runs is news to those that show it (its status on its commit links to it).
    this.#heard(moved);
    return moved;
  }

  /**
   * Ends a running job (or cancels a queued one, or fails it when no machine could ever run it), with the command's exit code when there is one, the newer job that
   * replaced it when one did, what its run measured of its command, and why it never ran when it didn't.
   */
  end(
    id: string,
    state: EndState,
    exitCode: number | null = null,
    replacedBy: string | null = null,
    usage?: Usage,
    why?: string,
  ): Job {
    return this.#move(id, state, {
      ended_at: this.#clock.now(),
      exit_code: exitCode,
      ...(replacedBy === null ? {} : { replaced_by: replacedBy }),
      ...(usage === undefined ? {} : { cpu_p95: usage.cpuP95, cpu_avg: usage.cpuAvg, peak_rss: usage.peakRss }),
      ...(why === undefined ? {} : { why }),
    });
  }

  /** Ends a queued job whose run or agent went away, which did nothing but wait. */
  left(id: string): Job {
    return this.#move(id, "canceled", { ended_at: this.#clock.now(), cut: 1 });
  }

  /**
   * Ends the jobs no one is left to run or wait for, when the agent starts: running ones are `lost`, queued ones
   * `canceled` (their runs were connected to the agent before it). Says which, in the order they came. Not those that go
   * on elsewhere (`goesOn`).
   */
  abandon(goesOn: (job: Job) => boolean = () => false): Job[] {
    this.#quiet = true;
    let ended: Job[];
    try {
      ended = this.#db.transaction(() =>
        this.list("queued", "running")
          .filter((job) => !goesOn(job))
          .map((job) => (job.state === "running" ? this.end(job.id, "lost") : this.left(job.id))),
      )();
    } finally {
      this.#quiet = false;
    }
    for (const job of ended) this.#heard(job);
    return ended;
  }

  #move(
    id: string,
    to: JobState,
    set: Record<string, string | number | null>,
    refuse: (job: Job) => string | undefined = () => undefined,
  ): Job {
    const moved = this.#db.transaction(() => {
      const job = this.get(id);
      if (job === undefined) throw new MoveRefused(`no job \`${id}\``);
      if (!mayMove(job.state, to)) throw new MoveRefused(`job \`${id}\` is ${job.state}: it can't become ${to}`);
      const why = refuse(job);
      if (why !== undefined) throw new MoveRefused(why);
      const columns = Object.keys(set);
      this.#db
        .query(`update jobs set state = $to${columns.map((c) => `, ${c} = $${c}`).join("")} where id = $id`)
        .run({ id, to, ...set });
      return this.get(id) as Job;
    })();
    if (!this.#quiet) this.#heard(moved);
    return moved;
  }

  /** Whether moves are told only once the transaction they are in is kept (`abandon`). */
  #quiet = false;

  /** Tells `onChange` of a job: what it does with it never fails a move that is kept already. */
  #heard(job: Job): void {
    try {
      this.onChange?.(job);
    } catch (error) {
      console.error(`towerline agent: a job's change wasn't heard: ${(error as Error).message}`);
    }
  }

  close(): void {
    this.#db.close();
  }
}
