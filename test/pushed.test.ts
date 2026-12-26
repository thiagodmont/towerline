import { describe, expect, it } from "bun:test";
import { asJob, type PushedJob, readPushed, readPushedList } from "../src/pushed.ts";

const COMMIT = "a".repeat(40);
const job: PushedJob = {
  id: "j1",
  project: "web",
  name: "ci/one",
  commit: COMMIT,
  branch: "main",
  repo: "https://git.example/acme/web.git",
  pr: { number: 7, url: "https://git.example/acme/web/pull/7" },
  weight: 1,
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
    const ended: PushedJob = {
      ...job,
      ...{ commit: null, branch: null, repo: null, pr: null, target: null, machine: null, startedAt: null },
      ...{ state: "canceled", endedAt: 3000, exitCode: 1, why: "stopped", replacedBy: "j2", log: "https://ci/1" },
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
      { name: undefined },
      { project: "x".repeat(5000) },
      { commit: "\u001b[2J" },
      { branch: 1 },
      { pr: { number: "7" } },
      { pr: { number: 7, url: 1 } },
      { targets: "local" },
      { targets: [1] },
      { state: "gone" },
      { createdAt: "now" },
      { startedAt: "now" },
      { exitCode: "0" },
      { usualMs: Number.NaN },
      { log: null },
    ]) {
      expect(readPushed({ ...job, ...wrong })).toBeUndefined();
      expect(readPushedList({ waiting: [], jobs: [{ ...job, ...wrong }], toCome: [] })).toBeUndefined();
    }
    for (const no of [undefined, null, "job", {}]) {
      expect(readPushed(no)).toBeUndefined();
      expect(readPushedList(no)).toBeUndefined();
    }
    const push = { project: "web", what: "all", commit: COMMIT, branch: "main", at: 1 };
    for (const wrong of [null, { ...push, commit: "main" }, { ...push, at: null }, { ...push, branch: 1 }]) {
      expect(readPushedList({ waiting: [wrong], jobs: [], toCome: [] })).toBeUndefined();
    }
    const next = { project: "web", name: "ci/two", commit: null, after: [] };
    for (const wrong of [null, { ...next, commit: "x" }, { ...next, after: null }, { ...next, after: [1] }]) {
      expect(readPushedList({ waiting: [], jobs: [], toCome: [wrong] })).toBeUndefined();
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
      ...{ commit: null, branch: null, repo: null, pr: null, target: "local", log: "https://ci/1" },
      ...{ why: "stopped", replacedBy: "j2" },
    });
    expect(bare).toMatchObject({ log: "https://ci/1", why: "stopped", replacedBy: "j2" });
    for (const field of ["commit", "branch", "repo", "pr", "remote"]) expect(bare).not.toHaveProperty(field);
  });
});
