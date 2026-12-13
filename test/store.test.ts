import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobRequest } from "../src/model.ts";
import { type Clock, MoveRefused, Store } from "../src/store.ts";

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
    expect(db.query("pragma user_version").get()).toEqual({ user_version: 1 });
    db.close();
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
