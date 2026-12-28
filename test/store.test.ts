import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ITS_STANDBY, type Job, type JobRequest } from "../src/model.ts";
import { type Clock, MoveRefused, Store, tablesOf } from "../src/store.ts";

const request: JobRequest = {
  project: "web",
  name: "browser tests",
  command: ["pnpm", "test"],
  weight: 1,
  targets: ["local"],
};

/** A clock that stands still unless moved, with ids that say nothing about the order. */
function fixedClock(): Clock & { at: number } {
  const ids = ["z", "c", "m", "a", "q", "b", "y"];
  const clock = { at: 1000, now: () => clock.at, id: () => ids.shift() ?? crypto.randomUUID() };
  return clock;
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "towerline-store-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("the store", () => {
  it("queues a job with everything its request said", () => {
    const store = new Store(":memory:", fixedClock());
    expect(store.add({ ...request, commit: "abc123" })).toEqual({
      ...request,
      commit: "abc123",
      id: "z",
      state: "queued",
      target: null,
      createdAt: 1000,
      startedAt: null,
      endedAt: null,
      exitCode: null,
      log: null,
    });
    expect(store.add(request)).not.toHaveProperty("commit");
    // Its locks by target: sorted, each once, and none said for a target without one.
    const locksOn = { local: ["db", "a", "db"], machine: [] };
    expect(store.add({ ...request, locksOn }).locksOn).toEqual({ local: ["a", "db"] });
    expect(store.add({ ...request, locksOn: { local: [] } })).not.toHaveProperty("locksOn");
    expect(store.get("nope")).toBeUndefined();
  });

  it("lists jobs in the order they came, even within one millisecond and when the clock goes back", () => {
    const clock = fixedClock();
    const store = new Store(":memory:", clock);
    const first = store.add(request);
    const second = store.add(request);
    clock.at = 500;
    const third = store.add(request);
    expect(store.list().map((j) => j.id)).toEqual([first.id, second.id, third.id]);
  });

  it("lists the jobs in some states", () => {
    const store = new Store(":memory:", fixedClock());
    const [a, b, c] = [store.add(request), store.add(request), store.add(request)];
    store.start(b.id, "local");
    store.end(c.id, "canceled");
    expect(store.list("queued").map((j) => j.id)).toEqual([a.id]);
    expect(store.list("running", "canceled").map((j) => j.id)).toEqual([b.id, c.id]);
    expect(store.list("lost")).toEqual([]);
  });

  it("starts a job on a target it lists, with its time and log, and ends it with its code", () => {
    const clock = fixedClock();
    const store = new Store(":memory:", clock);
    const job = store.add({ ...request, targets: ["local", "cloud"] });
    clock.at = 2000;
    expect(store.start(job.id, "cloud", "https://logs.example/1")).toMatchObject({
      state: "running",
      target: "cloud",
      startedAt: 2000,
      log: "https://logs.example/1",
    });
    clock.at = 3000;
    expect(store.end(job.id, "failed", 1)).toMatchObject({ state: "failed", endedAt: 3000, exitCode: 1 });
  });

  it("keeps how busy the machine was while a job waited, and what its run measured of it, when known", () => {
    const store = new Store(":memory:", fixedClock());
    const [heavy, unknown] = [store.add(request), store.add(request)];
    store.start(heavy.id, "local", null, 0.75);
    store.start(unknown.id, "local");
    const usage = { cpuP95: 0.9, cpuAvg: 0.4, peakRss: 3_000_000_000 };
    expect(store.end(heavy.id, "passed", 0, null, usage)).toMatchObject({ waitLoad: 0.75, ...usage });
    const ended = store.end(unknown.id, "passed", 0, null, { cpuP95: null, cpuAvg: 0.1, peakRss: null });
    expect([ended.waitLoad, ended.cpuP95, ended.cpuAvg, ended.peakRss]).toEqual([undefined, undefined, 0.1, undefined]);
    expect(store.get(heavy.id)).toMatchObject({ waitLoad: 0.75, ...usage });
  });

  it("keeps whether a job's tree had changes, and says nothing when it hadn't", () => {
    const store = new Store(":memory:", fixedClock());
    const dirty = store.add({ ...request, commit: "abc", dirty: true });
    const clean = store.add({ ...request, commit: "abc", dirty: false });
    expect(store.get(dirty.id)).toMatchObject({ commit: "abc", dirty: true });
    expect(store.get(clean.id)).not.toHaveProperty("dirty");
  });

  it("says which jobs failed or were lost", () => {
    const store = new Store(":memory:", fixedClock());
    const ended = (state: "passed" | "failed" | "canceled" | "lost") => {
      const job = store.add(request);
      store.start(job.id, "local", null);
      store.end(job.id, state);
      return job.id;
    };
    const [, failed, , lost] = [ended("passed"), ended("failed"), ended("canceled"), ended("lost")];
    store.start(store.add(request).id, "local", null);
    expect(store.failures()).toEqual([failed, lost]);
  });

  it("refuses a move the job can't make, and changes nothing", () => {
    const store = new Store(":memory:", fixedClock());
    const job = store.add(request);
    expect(() => store.start("nope", "local")).toThrow(new MoveRefused("no job `nope`"));
    expect(() => store.end(job.id, "passed")).toThrow("is queued: it can't become passed");
    expect(() => store.start(job.id, "cloud")).toThrow("doesn't list the target `cloud`");
    expect(store.get(job.id)).toMatchObject({ state: "queued", target: null, startedAt: null });
    store.start(job.id, "local");
    store.end(job.id, "passed", 0);
    expect(() => store.start(job.id, "local")).toThrow(MoveRefused);
    expect(() => store.end(job.id, "failed")).toThrow("is passed: it can't become failed");
  });

  it("abandons what no one is left for: running jobs are lost, queued ones canceled", () => {
    const store = new Store(":memory:", fixedClock());
    const [a, b, c, d] = [store.add(request), store.add(request), store.add(request), store.add(request)];
    store.start(a.id, "local");
    store.start(c.id, "local");
    store.end(d.id, "canceled");
    expect(store.abandon().map((j) => [j.id, j.state])).toEqual([
      [a.id, "lost"],
      [b.id, "canceled"],
      [c.id, "lost"],
    ]);
    expect(store.abandon()).toEqual([]);
  });

  it("keeps its jobs in its file across opens, without migrating twice", () => {
    const path = join(dir, "state.db");
    const before = new Store(path);
    const job = before.add(request);
    const started = before.start(job.id, "local");
    before.close();
    const after = new Store(path);
    expect(after.list()).toEqual([started]);
    after.close();
    const db = new Database(path);
    expect(db.query("pragma user_version").get()).toEqual({ user_version: 25 });
    db.close();
  });

  it("moves a file of the first schema to the next, keeping its jobs; what they were run for starts unknown", () => {
    const path = join(dir, "state.db");
    const old = new Database(path);
    old.run(`create table jobs (
       seq integer primary key autoincrement, id text not null unique, project text not null, name text not null,
       commit_sha text, command text not null, weight integer not null check (weight >= 1), targets text not null,
       state text not null, target text, created_at integer not null, started_at integer, ended_at integer,
       exit_code integer, log text);
     create index jobs_by_state on jobs (state, seq);
     insert into jobs (id, project, name, commit_sha, command, weight, targets, state, created_at)
       values ('j1', 'web', 'e2e', 'abc', '["x"]', 1, '["local"]', 'passed', 5);
     pragma user_version = 1;`);
    old.close();
    const store = new Store(path);
    const job = store.get("j1");
    expect(job).toMatchObject({ id: "j1", commit: "abc", state: "passed" });
    expect(job).not.toHaveProperty("branch");
    expect(job).not.toHaveProperty("pr");
    expect(job).not.toHaveProperty("locks");
    store.close();
  });

  it("knows the tables that it makes, those of an empty file and of one it wrote whole too, and none with more", () => {
    const path = join(dir, "state.db");
    const whose = (file: string) => {
      const db = new Database(file, { create: true });
      const own = tablesOf(db);
      db.close();
      return own;
    };
    expect(whose(path)).toBe("own");
    const store = new Store(path);
    store.add(request);
    store.copyTo(join(dir, "copy.db"));
    store.close();
    expect([whose(path), whose(join(dir, "copy.db"))]).toEqual(["own", "own"]);
    const db = new Database(path);
    db.run("alter table runs rename column rests to rested");
    expect(tablesOf(db)).toBe("others");
    // A newer one's aren't known: a `Store` says that it is.
    db.run("pragma user_version = 99");
    expect(tablesOf(db)).toBe("newer");
    db.close();
  });

  it("keeps every job as it was, and the queue's order, when it makes its table again for jobs that weigh 0", () => {
    const path = join(dir, "state.db");
    const store = new Store(path);
    const full: JobRequest = {
      ...request,
      commit: "abc",
      dirty: true,
      branch: "main",
      repo: "https://example.com/web.git",
      pr: { number: 3, url: "https://example.com/3" },
      report: true,
      background: true,
      locks: ["db"],
      maxJobs: { github: 2 },
      steps: { spec: { job: "check" }, runsOn: ["ubuntu-latest"] },
    };
    const [first, second] = [store.add(full), store.add(request)];
    store.setReported(first.id, "pending");
    store.start(first.id, "local", "/log", 0.5);
    store.setRemote(first.id, { id: "phone" });
    store.end(first.id, "failed", 1, second.id, { cpuP95: 0.1, cpuAvg: 0.2, peakRss: 3 });
    const before = store.list();
    store.close();
    // As the version before had it: its table took no weight under 1.
    const old = new Database(path);
    const { sql } = old.query("select sql from sqlite_master where name = 'jobs'").get() as { sql: string };
    old.run(`alter table jobs rename to now;
      drop index jobs_by_state; drop index jobs_by_end;
      ${sql.replace(/"jobs"/, "jobs").replace("weight >= 0", "weight >= 1")};
      insert into jobs select * from now; drop table now;
      create index jobs_by_state on jobs (state, seq); create index jobs_by_end on jobs (ended_at);
      alter table jobs drop column locks_on; drop table runs; drop table pushed;
      drop table kept_in;
      pragma user_version = 10;`);
    old.close();
    const after = new Store(path);
    expect(after.list()).toEqual(before);
    expect(after.reported(first.id)).toBe("pending");
    const tiny = after.add({ ...request, weight: 0 });
    expect(after.list().map((j) => [j.id, j.weight])).toEqual([
      [first.id, 1],
      [second.id, 1],
      [tiny.id, 0],
    ]);
    after.close();
    const db = new Database(path);
    const indexes = db.query("select name from sqlite_master where type = 'index' and name like 'jobs_by%'").all();
    expect(indexes).toEqual([
      { name: "jobs_by_state" },
      { name: "jobs_by_end" },
      { name: "jobs_by_commit" },
      { name: "jobs_by_run" },
    ]);
    db.close();
  });

  it("gives the jobs that ended since a time and those that run or wait, and deletes those that ended before one", () => {
    const clock = fixedClock();
    const store = new Store(":memory:", clock);
    const ended = (at: number) => {
      clock.at = at;
      const job = store.add(request);
      store.start(job.id, "local");
      return store.end(job.id, "passed", 0);
    };
    const [old, recent] = [ended(1000), ended(5000)];
    const waiting = store.add(request);
    expect(store.history(2000).map((j) => j.id)).toEqual([recent.id, waiting.id]);
    expect(store.prune(2000)).toBe(1);
    expect(store.get(old.id)).toBeUndefined();
    expect(store.history(0).map((j) => j.id)).toEqual([recent.id, waiting.id]);
  });

  it("gives a job that it ran for its standby once: by that one's own word of it, once it is here", () => {
    const of = { ...request, commit: "a".repeat(40) };
    type Ends = "passed" | "failed" | "canceled" | "lost" | "running";
    const here = (
      ran: Partial<JobRequest>,
      back: Partial<JobRequest> = {},
      ends: [Ends, Ends] = ["passed", "passed"],
      // The times of one that ran here are said of it too, as it comes in (`takeIn`).
      later = 0,
    ) => {
      const clock = fixedClock();
      const store = new Store(":memory:", clock);
      const runs = (more: Partial<JobRequest>, end: Ends) => {
        const { id } = store.add({ ...of, ...more });
        store.start(id, "local");
        if (end !== "running") store.end(id, end, end === "passed" ? 0 : null);
        return id;
      };
      // Their ids are the clock's: "z", then "c".
      const said = () => {
        const usual = [1, 2].findLast((least) => store.usualTimes([of], 0, least).size === 1);
        const [all, last] = [store.history(0), store.recent(9)].map((jobs) => jobs.map(({ id }) => id).join(""));
        return [all, last, usual, store.ranFor("c")];
      };
      const [first, before] = [runs(ran, ends[0]), said()];
      clock.at += later;
      const [second, after] = [runs(back, ends[1]), said()];
      expect([first, second, before[0]]).toEqual(["z", "c", "z"]);
      // It is kept all the same: its log and its files are by its id.
      expect(store.get("z")?.state).toBe(ends[0]);
      store.close();
      return after;
    };
    const given = { given: ITS_STANDBY, givenAs: "c" };
    expect(here(given)).toEqual(["c", "c", 1, "z"]);
    expect(here(given, {}, ["canceled", "canceled"])).toEqual(["c", "c", undefined, "z"]);
    // The standby was gone in the middle of it: how it ended here is no less so, and it may run still.
    expect(here(given, {}, ["passed", "lost"])).toEqual(["zc", "cz", 1, "z"]);
    expect(here(given, {}, ["running", "lost"])).toEqual(["zc", "c", undefined, "z"]);
    expect(here(given, {}, ["running", "running"])).toEqual(["zc", "", undefined, "z"]);
    // Another time is another run: the standby may have had the same one run again, by the same name.
    expect(here(given, {}, ["passed", "passed"], 1)).toEqual(["zc", "cz", 2, "z"]);
    // What isn't the same job is another, whatever id the standby's account gave it; and so is one that was given, too.
    const both = ["zc", "cz", 2, undefined];
    expect(here(given, given)).toEqual(both);
    expect(here(given, { commit: "b".repeat(40) })).toEqual(both);
    for (const other of [{ name: "another" }, { project: "another" }]) {
      expect(here(given, other)).toEqual(["zc", "cz", 1, undefined]);
    }
    // One of another router, which has an id of its own; and one that this machine was given by an older Towerline.
    expect(here({ given: "mac", givenAs: "c" })).toEqual(both);
    expect(here({ given: ITS_STANDBY })).toEqual(both);
  });

  it("lists each run of a job that its standby has it run again and again by one name", () => {
    const clock = fixedClock();
    const store = new Store(":memory:", clock);
    const of = { ...request, commit: "a".repeat(40) };
    const runs = (more: Partial<JobRequest> = {}) => {
      clock.at += 1000;
      const { id } = store.add({ ...of, ...more });
      store.start(id, "local");
      store.end(id, "passed", 0);
      return id;
    };
    const given = { given: ITS_STANDBY, givenAs: "c" };
    const first = runs(given);
    const file = join(dir, "its.db");
    const there = fixedClock();
    there.id();
    const its = new Store(file, there);
    its.add(of);
    its.start("c", "local");
    its.end("c", "passed", 0);
    its.close();
    expect([first, store.takeIn(file).jobs]).toEqual(["z", ["c"]]);
    expect(store.history(0).map(({ id }) => id)).toEqual(["c"]);
    clock.id();
    const again = [runs(given), runs(given)];
    expect(store.history(0).map(({ id }) => id)).toEqual(["c", ...again]);
    expect(store.recent(9)).toHaveLength(3);
    // What it kept is found by the run that is said, not by the last.
    expect(store.ranFor("c")).toBe("z");
    store.close();
  });

  it("says how long a job that it ran for its standby ran and waited as it was here, once that one's word of it is here", () => {
    const of = { ...request, commit: "a".repeat(40) };
    const given = { given: ITS_STANDBY, givenAs: "c" };
    const usage = { cpuP95: 0.9, cpuAvg: 0.5, peakRss: 1000 };
    /** What the standby says: that it had the job from 2 s on, gave it at 3 s, and heard of its end at 700 s. */
    const taken = (ran: Partial<JobRequest>, state: "passed" | "lost" = "passed", came = 2000) => {
      const [here, there] = [fixedClock(), fixedClock()];
      const store = new Store(":memory:", here);
      const { id } = store.add({ ...of, ...ran });
      // It waited ten minutes for a lock here.
      here.at = 603_000;
      store.start(id, "local", null, 0.7);
      here.at = 663_000;
      store.end(id, "passed", 0, null, usage);
      const file = join(dir, `${crypto.randomUUID()}.db`);
      const its = new Store(file, there);
      there.id();
      there.at = came;
      its.add(of);
      there.at = Math.max(came, 3000);
      its.start("c", "local");
      there.at = 700_000;
      its.end("c", state, state === "passed" ? 0 : null);
      its.close();
      expect(store.takeIn(file).jobs).toEqual(["c"]);
      const { createdAt, startedAt, endedAt, cpuP95, cpuAvg, peakRss, waitLoad } = store.get("c") as Job;
      store.close();
      return [createdAt, startedAt, endedAt, cpuP95, cpuAvg, peakRss, waitLoad];
    };
    expect(taken(given)).toEqual([2000, 603_000, 663_000, 0.9, 0.5, 1000, 0.7]);
    // Its clock is ahead of this one's.
    expect(taken(given, "passed", 650_000).slice(0, 3)).toEqual([603_000, 603_000, 663_000]);
    // Another end, and a job that ran elsewhere: as it says itself.
    const said = [2000, 3000, 700_000, undefined, undefined, undefined, undefined];
    expect(taken(given, "lost")).toEqual(said);
    expect(taken({})).toEqual(said);
  });

  it("gives the last jobs that ended of those a machine pushed", () => {
    const clock = fixedClock();
    const store = new Store(":memory:", clock);
    const ended = [undefined, "m1", "m2", "m1", "m1"].map((pushedBy) => {
      clock.at += 1000;
      const job = store.add({ ...request, repo: "https://git.example/a.git", ...(pushedBy && { pushedBy }) });
      store.start(job.id, "local");
      return store.end(job.id, "passed", 0).id;
    });
    store.add({ ...request, pushedBy: "m1" });
    expect(store.recentOf("m1", 2).map((job) => job.id)).toEqual([ended[4], ended[3]] as string[]);
    expect(store.recentOf("m1", 9)).toHaveLength(3);
    expect(store.recentOf("m3", 9)).toEqual([]);
    expect(store.usualTimes([request], 0, 5, "https://git.example/a.git").size).toBe(1);
    expect(store.usualTimes([request], 0, 1, "https://git.example/b.git").size).toBe(0);
  });

  it("gives each job's usual time since a time in one query, and the last jobs that ended, newest first", () => {
    const clock = fixedClock();
    const store = new Store(":memory:", clock);
    const run = (startAt: number, endAt: number, state: "passed" | "failed", name = "e2e") => {
      clock.at = startAt;
      const job = store.add({ ...request, name });
      store.start(job.id, "local");
      clock.at = endAt;
      return store.end(job.id, state, state === "passed" ? 0 : 1);
    };
    const a = run(1000, 1500, "passed");
    const b = run(2000, 2700, "passed");
    const c = run(3000, 3100, "failed");
    const d = run(4000, 4200, "passed", "unit");
    const e = run(5000, 5900, "passed");
    const names = [
      { project: "web", name: "e2e" },
      { project: "web", name: "unit" },
      { project: "api", name: "e2e" },
    ];
    // web › e2e passed in 500, 700 and 900 ms: its nearest-rank median is 700. web › unit has one run, too few.
    expect(store.usualTimes(names, 0, 3)).toEqual(new Map([[JSON.stringify(["web", "e2e"]), 700]]));
    expect(store.usualTimes(names, 0, 1)).toEqual(
      new Map([
        [JSON.stringify(["web", "e2e"]), 700],
        [JSON.stringify(["web", "unit"]), 200],
      ]),
    );
    // Since 2000: 700 and 900, the 1st of 2 by nearest rank.
    expect(store.usualTimes(names, 2000, 2)).toEqual(new Map([[JSON.stringify(["web", "e2e"]), 700]]));
    expect(store.usualTimes([], 0, 1)).toEqual(new Map());
    // Of one repository alone, when asked: the name says nothing of whose it is.
    expect(store.usualTimes(names, 0, 1, "https://git.example/acme/web.git")).toEqual(new Map());
    // A name asked twice counts its runs once: web › unit's one run is still too few for 2.
    expect(store.usualTimes([names[1], names[1]] as typeof names, 0, 2)).toEqual(new Map());
    expect(store.recent(3).map((j) => j.id)).toEqual([e.id, d.id, c.id]);
    expect(store.recent(0)).toEqual([]);
    expect(a.state).toBe("passed");
  });

  it("keeps the locks a job names, sorted and each once, and none when it names none", () => {
    const store = new Store(":memory:", fixedClock());
    const job = store.add({ ...request, locks: ["port:8787", "db", "db"] });
    expect(store.get(job.id)?.locks).toEqual(["db", "port:8787"]);
    expect(store.get(store.add({ ...request, locks: [] }).id)).not.toHaveProperty("locks");
  });

  it("keeps the most of its project's jobs at once on its targets, and none when its settings say none", () => {
    const store = new Store(":memory:", fixedClock());
    expect(store.get(store.add({ ...request, maxJobs: { instabox: 5 } }).id)?.maxJobs).toEqual({ instabox: 5 });
    expect(store.get(store.add({ ...request, maxJobs: {} }).id)).not.toHaveProperty("maxJobs");
    expect(store.get(store.add(request).id)).not.toHaveProperty("maxJobs");
  });

  it("keeps what a job was run for, and the pull request found for it once", () => {
    const store = new Store(":memory:", fixedClock());
    const pr = { number: 12, url: "https://github.com/o/r/pull/12" };
    const job = store.add({ ...request, branch: "fix/login", repo: "https://github.com/o/r.git", pr });
    expect(store.get(job.id)).toMatchObject({ branch: "fix/login", repo: "https://github.com/o/r.git", pr });
    const other = store.add(request);
    expect(store.setPullRequest(other.id, { number: 3, url: null })).toBe(true);
    expect(store.setPullRequest(other.id, { number: 4, url: null })).toBe(false);
    expect(store.setPullRequest(job.id, { number: 5, url: null })).toBe(false);
    expect(store.get(other.id)?.pr).toEqual({ number: 3, url: null });
    expect(store.get(job.id)?.pr).toEqual(pr);
  });

  it("tells onChange of each queued and moved job, and of the jobs abandoned at a start once all are kept", () => {
    const store = new Store(":memory:", fixedClock());
    const heard: string[] = [];
    store.onChange = (job) => heard.push(`${job.id} ${job.state}`);
    const a = store.add({ ...request, report: true, commit: "c", repo: "r" });
    expect(a.report).toBe(true);
    store.start(a.id, "local");
    const b = store.add(request);
    expect(() => store.end(b.id, "passed")).toThrow(MoveRefused);
    store.abandon();
    expect(heard).toEqual([`${a.id} queued`, `${a.id} running`, `${b.id} queued`, `${a.id} lost`, `${b.id} canceled`]);
    // What it does with them never fails a move.
    const error = console.error;
    console.error = () => {};
    try {
      store.onChange = () => {
        throw new Error("deaf");
      };
      expect(store.add(request).state).toBe("queued");
    } finally {
      console.error = error;
    }
    expect(store.reported(a.id)).toBeUndefined();
    store.setReported(a.id, "error: lost");
    expect(store.reported(a.id)).toBe("error: lost");
    expect(store.reported("nope")).toBeUndefined();
  });

  it("refuses a file from a newer Towerline", () => {
    const path = join(dir, "state.db");
    const db = new Database(path);
    db.run("pragma user_version = 99");
    db.close();
    expect(() => new Store(path)).toThrow("from a newer Towerline (schema 99)");
    // It changed nothing in the file, and let go of it.
    const again = new Database(path);
    expect(again.query("pragma journal_mode").get()).toEqual({ journal_mode: "delete" });
    expect(again.query("pragma user_version").get()).toEqual({ user_version: 99 });
    again.close();
  });

  it("makes ids that differ, with the real clock", () => {
    const store = new Store(":memory:");
    const ids = new Set(Array.from({ length: 200 }, () => store.add(request).id));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id).toMatch(/^j[0-9a-z]+$/);
    const job = store.get([...ids][0] as string);
    expect(Math.abs((job?.createdAt ?? 0) - Date.now())).toBeLessThan(5000);
    store.close();
  });
});

describe("a commit's jobs", () => {
  it("are known by commit and repository, a canceled one not counted", () => {
    const store = new Store(":memory:", fixedClock());
    expect(store.hasCommit("abc", "r")).toBe(false);
    const job = store.add({ ...request, commit: "abc", repo: "r" });
    expect(store.hasCommit("abc", "r")).toBe(true);
    expect(store.hasCommit("abc", "other")).toBe(false);
    store.end(job.id, "canceled");
    expect(store.hasCommit("abc", "r")).toBe(false);
    // One that only waited waits still, while its run is to go on.
    const run = { project: "web", planned: ["a"], left: [], allowed: [], results: {} };
    store.runBegan({ ...run, id: "r1", commit: "def", how: { args: [], root: "/web" } });
    store.left(store.add({ ...request, commit: "def", repo: "r", run: "r1" }).id);
    expect(store.hasCommit("def", "r")).toBe(true);
    store.runEnded("r1", "a newer run has its jobs");
    expect([store.hasCommit("def", "r"), store.jobsOfRun("r1")[0]?.why]).toEqual([false, "a newer run has its jobs"]);
    // Nothing goes on with one that ran in a terminal.
    store.runBegan({ ...run, id: "r2", commit: "ghi" });
    store.left(store.add({ ...request, commit: "ghi", repo: "r", run: "r2" }).id);
    expect(store.hasCommit("ghi", "r")).toBe(false);
    // A working tree's changes aren't the commit.
    store.add({ ...request, commit: "abc", repo: "r", dirty: true });
    expect([store.hasCommit("abc", "r"), store.jobsOf("abc").map((j) => j.id)]).toEqual([false, [job.id]]);
  });

  it("are to come while a run of it isn't over, one that would be finished were its process gone", () => {
    const store = new Store(":memory:", fixedClock());
    const run = { project: "web", commit: "abc", planned: ["a"], left: ["a"], allowed: [], results: {} };
    store.runBegan({ ...run, id: "r1", repo: "r" });
    expect(store.isBegun("abc", "r")).toBe(false);
    store.runBegan({ ...run, id: "r2", repo: "r", how: { args: [], root: "/web" } });
    expect([store.isBegun("abc", "r"), store.isBegun("abc", "other"), store.isBegun("def", "r")]).toEqual([
      ...[true, false, false],
    ]);
    store.runEnded("r2");
    expect(store.isBegun("abc", "r")).toBe(false);
  });

  it("may be at a router, which took this machine's push of it", () => {
    const clock = fixedClock();
    const store = new Store(":memory:", clock);
    clock.at = 1000;
    store.pushed({ commit: "abc", repo: "r" }, "mac");
    expect([store.routerOf("abc"), store.routerOf("abc", "r"), store.routerOf("abc", "other")]).toEqual([
      ...["mac", "mac", undefined],
    ]);
    store.prune(2000);
    expect(store.routerOf("abc")).toBeUndefined();
  });

  it("have the runs they are of, over or not, kept as long as the jobs are", () => {
    const clock = fixedClock();
    const store = new Store(":memory:", clock);
    const run = { project: "web", commit: "abc", planned: ["a", "b"], left: ["a", "b"], allowed: [], results: {} };
    clock.at = 1000;
    store.runBegan({ ...run, id: "r1" });
    store.runBegan({ ...run, id: "r2" });
    const results = { a: { result: "success" as const, outputs: { word: "hello" } } };
    store.runNow("r1", { left: ["b"], allowed: ["j1"], results });
    clock.at = 2000;
    store.runEnded("r1");
    const { commit: _, ...kept } = run;
    const first = { ...kept, id: "r1", left: ["b"], allowed: ["j1"], results, beganAt: 1000, endedAt: 2000 };
    expect(store.runsOf("abc")).toEqual([first, { ...kept, id: "r2", beganAt: 1000, endedAt: null }]);
    // It ended for now, and goes on after all.
    const how = { args: ["--set", "all"], root: "/web" };
    store.runBegan({ ...run, id: "r3", commit: "def", how, rests: true });
    store.runBegan({ ...run, id: "r3", commit: "def", how });
    expect(store.openRuns("r3")[0]?.rests).toBe(false);
    // There again, after an agent before this one: it goes on, in its place.
    store.runBegan({ ...run, id: "r1", left: ["b"] });
    expect(store.runsOf("abc")[0]).toEqual({ ...first, allowed: [], results: {}, endedAt: null });
    store.runEnded("r1");
    store.prune(1500);
    expect(store.runsOf("abc").map((r) => r.id)).toEqual(["r1"]);
  });
});
