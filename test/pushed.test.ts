import { describe, expect, it } from "bun:test";
import type { Job } from "../src/model.ts";
import {
  asJob,
  type PushedJob,
  PushedJobs,
  readPushed,
  readPushedCommit,
  readPushedList,
  withoutPaths,
} from "../src/pushed.ts";
import type { Queue } from "../src/queue.ts";
import { Store } from "../src/store.ts";

const COMMIT = "a".repeat(40);
/** Ids as long as a queue makes them. */
const [ID, OTHER] = ["jmxm80a0000000001", "jmxm80a0000000002"];
const job: PushedJob = {
  id: ID,
  project: "web",
  name: "ci/one",
  commit: COMMIT,
  branch: "main",
  repo: "https://git.example/acme/web.git",
  pr: { number: 7, url: "https://git.example/acme/web/pull/7" },
  weight: 1,
  report: true,
  targets: ["local", "machine"],
  state: "running",
  target: "machine",
  machine: "phone",
  createdAt: 1000,
  startedAt: 2000,
  endedAt: null,
  exitCode: null,
  why: null,
  replacedBy: null,
  log: true,
  usualMs: 5000,
};

describe("what a router says of the jobs pushed to it", () => {
  it("is taken when it is as this Towerline knows it", () => {
    expect(readPushed(job)).toEqual(job);
    // What it doesn't know is left out: it would be taken for a field of a job of this machine's.
    expect(readPushed({ ...job, locks: 5, remote: { waits: true }, pr: { ...job.pr, title: 1 } })).toEqual(job);
    const ended: PushedJob = {
      ...job,
      ...{ commit: null, branch: null, repo: null, pr: null, target: null, machine: null, startedAt: null },
      ...{ state: "canceled", endedAt: 3000, exitCode: 1, why: "stopped", replacedBy: OTHER, log: "https://ci/1" },
      usualMs: null,
    };
    expect(readPushed(ended)).toEqual(ended);
    const list = {
      waiting: [{ project: "web", what: "all", commit: COMMIT, branch: null, at: 1 }],
      jobs: [job, ended],
      toCome: [{ project: "web", name: "ci/two", commit: COMMIT, after: ["ci/one"] }],
    };
    expect(readPushedList({ ...list, more: 1 })).toEqual(list);
  });

  it("is nothing when a part of it isn't", () => {
    for (const wrong of [
      { id: "../jobs" },
      { id: 1 },
      // It might be the start of the id of a job here, which `cancel` would take it for.
      { id: ID.slice(0, -1) },
      { name: undefined },
      { project: "x".repeat(5000) },
      { commit: "\u001b[2J" },
      { branch: 1 },
      { pr: { number: "7" } },
      { pr: { number: 7, url: 1 } },
      { pr: { number: 7.5, url: null } },
      { weight: 1e300 },
      { targets: "local" },
      { targets: [1] },
      { state: "gone" },
      { createdAt: "now" },
      { startedAt: "now" },
      // No clock says it.
      { createdAt: 1e300 },
      { endedAt: -1e16 },
      { usualMs: 1e300 },
      { exitCode: "0" },
      { exitCode: 1e300 },
      { usualMs: Number.NaN },
      { log: null },
      { report: 1 },
      { replacedBy: "\u001b[2J" },
    ]) {
      expect(readPushed({ ...job, ...wrong })).toBeUndefined();
      expect(readPushedList({ waiting: [], jobs: [{ ...job, ...wrong }], toCome: [] })).toBeUndefined();
    }
    for (const no of [undefined, null, "job", {}]) {
      expect(readPushed(no)).toBeUndefined();
      expect(readPushedList(no)).toBeUndefined();
    }
    const push = { project: "web", what: "all", commit: COMMIT, branch: "main", at: 1 };
    for (const wrong of [
      null,
      { ...push, commit: "main" },
      { ...push, at: null },
      { ...push, at: 1e300 },
      { ...push, branch: 1 },
    ]) {
      expect(readPushedList({ waiting: [wrong], jobs: [], toCome: [] })).toBeUndefined();
    }
    const run = { id: "r1", project: "web", planned: ["a"], left: [], allowed: [ID], beganAt: 1, going: true };
    const commit = { now: 5, jobs: [job], runs: [run], fetching: false };
    expect(readPushedCommit({ ...commit, runs: [{ ...run, results: {} }], router: "x" })).toEqual(commit);
    for (const wrong of [
      undefined,
      { ...commit, now: "5" },
      { ...commit, jobs: undefined },
      { ...commit, jobs: [{ ...job, id: "" }] },
      { ...commit, fetching: 1 },
      { ...commit, runs: [null] },
      { ...commit, runs: [{ ...run, left: [1] }] },
      { ...commit, runs: [{ ...run, planned: "a" }] },
      { ...commit, runs: [{ ...run, going: null }] },
    ]) {
      expect(readPushedCommit(wrong)).toBeUndefined();
    }
    const next = { project: "web", name: "ci/two", commit: null, after: [] };
    for (const wrong of [null, { ...next, commit: "x" }, { ...next, after: null }, { ...next, after: [1] }]) {
      expect(readPushedList({ waiting: [], jobs: [], toCome: [wrong] })).toBeUndefined();
    }
  });

  it("names no folder of the router's in what a target said", () => {
    for (const [why, said] of [
      [
        "it couldn't start on boat: ENOSPC: no space left on device, mkdtemp '/var/folders/a b/tl-x'",
        "it couldn't start on boat: ENOSPC: no space left on device, mkdtemp '…'",
      ],
      ["spawn /opt/homebrew/bin/gh ENOENT", "spawn … ENOENT"],
      ["can't read ~/.config/towerline: denied (/etc/x)", "can't read …: denied (…)"],
      [
        "see https://github.com/acme/web/actions/runs/1 for why",
        "see https://github.com/acme/web/actions/runs/1 for why",
      ],
      ["acme/web has no minutes left, 1/2 done", "acme/web has no minutes left, 1/2 done"],
    ] as const) {
      expect(withoutPaths(why)).toBe(said);
    }
  });

  it("is a job with no command of ours, and no log here", () => {
    const { machine: _m, usualMs: _u, why: _w, replacedBy: _r, exitCode, endedAt, ...same } = job;
    expect(asJob(job)).toEqual({
      ...same,
      exitCode,
      endedAt,
      command: [],
      log: null,
      remote: { id: "phone" },
    } as never);
    const bare = asJob({
      ...job,
      ...{ commit: null, branch: null, repo: null, pr: null, target: "local", machine: null, log: "https://ci/1" },
      ...{ why: "stopped", replacedBy: OTHER },
    });
    expect(bare).toMatchObject({ log: "https://ci/1", why: "stopped", replacedBy: OTHER });
    for (const field of ["commit", "branch", "repo", "pr", "remote"]) expect(bare).not.toHaveProperty(field);
  });
});

describe("the jobs a machine pushed", () => {
  it("say which newer one replaced them only when that is its own", () => {
    const base = {
      ...{ project: "web", name: "e2e", command: ["true"], weight: 1, targets: ["local"] },
      pushedBy: "m1",
    };
    const store = new Store(":memory:", { now: () => 1, id: () => crypto.randomUUID() });
    const [mine, others, first, second] = [base, { ...base, pushedBy: "m2" }, base, base].map((request) =>
      store.add(request),
    ) as [Job, Job, Job, Job];
    const replaced = new Map([
      [first.id, mine.id],
      [second.id, others.id],
    ]);
    const get = (id: string) => {
      const job = store.get(id);
      const by = replaced.get(id);
      return job === undefined || by === undefined ? job : { ...job, replacedBy: by };
    };
    const jobs = new PushedJobs({
      queue: { get } as unknown as Queue,
      ...{ logs: "/nowhere", runs: () => [], waiting: () => [], usual: () => ({}) },
      commit: () => ({ jobs: [], runs: [] }),
    });
    const who = { by: "m1", may: () => true };
    expect(jobs.find(who, first.id)).toMatchObject({ id: first.id, replacedBy: mine.id });
    expect(jobs.find(who, second.id)).toMatchObject({ id: second.id, replacedBy: null });
  });
});
