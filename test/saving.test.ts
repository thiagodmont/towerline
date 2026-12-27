import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CodeHost, CommitStatus } from "../src/codehost.ts";
import type { Job, JobRequest, Status, Target } from "../src/model.ts";
import { Queue } from "../src/queue.ts";
import { Reporter } from "../src/report.ts";
import { Saving, Unsaved } from "../src/saving.ts";
import { Store } from "../src/store.ts";
import { until } from "./until.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-saving-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Whether a promise is settled by now, and how. */
async function now(promise: Promise<unknown>): Promise<string> {
  return Promise.race([
    promise.then(
      () => "done",
      (error: Error) => error.constructor.name,
    ),
    Bun.sleep(1).then(() => "waits"),
  ]);
}

describe("what is saved before it is done outside", () => {
  it("is in a copy that began after it, and that is kept", async () => {
    const saving = new Saving();
    expect(saving.due).toBe(false);
    const first = saving.saved();
    const at = saving.taking();
    // Came as the copy was being taken: that one may not have it.
    const second = saving.saved();
    expect(await now(first)).toBe("waits");
    saving.took(at);
    expect([await now(first), await now(second), saving.due]).toEqual(["done", "waits", true]);
    // Said again, or late, it changes nothing.
    saving.took(at);
    saving.took(0);
    expect(await now(second)).toBe("waits");
    saving.took(saving.taking());
    expect([await now(second), saving.due]).toEqual(["done", false]);
  });

  it("is waited for by whoever takes the copies, for a while", async () => {
    const saving = new Saving();
    expect(await saving.change(1)).toBe(false);
    const change = saving.change(60_000);
    saving.changed();
    expect(await change).toBe(true);
    // It is still to be saved: said at once.
    expect(await saving.change(60_000)).toBe(true);
  });

  it("never comes once the standby stops", async () => {
    const saving = new Saving();
    const before = saving.saved();
    saving.close();
    expect([await now(before), await now(saving.saved())]).toEqual([Unsaved.name, Unsaved.name]);
  });
});

const COMMIT = "a".repeat(40);
const request: JobRequest = {
  project: "web",
  name: "ci/test",
  command: ["towerline", "steps", "spec.json"],
  weight: 1,
  targets: ["cloud"],
  steps: { spec: { job: "test" }, runsOn: ["ubuntu-latest"] },
  commit: COMMIT,
  repo: "https://github.com/acme/web.git",
  report: true,
  background: true,
  run: "r",
};

/** What isn't lost with a standby's folder: a provider and its boxes, a commit's statuses, and the copy that was kept. */
class Outside {
  readonly boxes = new Map<string, Status>();
  readonly started: string[] = [];
  readonly posted: string[] = [];
  copy: string | undefined;

  /** The job as the kept copy has it. */
  kept(id: string): Job | undefined {
    if (this.copy === undefined) return undefined;
    const store = new Store(this.copy);
    try {
      return store.get(id);
    } finally {
      store.close();
    }
  }
}

let standbys = 0;

/** A standby, from the copy that was kept: it stops for good as it comes to step `dies` of all it does outside. */
class Standby {
  readonly queue: Queue;
  readonly store: Store;
  readonly saving = new Saving();
  readonly #folder: string;
  readonly #dies: number;
  readonly #outside: Outside;
  readonly errors: string[] = [];
  #steps = 0;
  died: string | undefined;

  constructor(outside: Outside, dies = Number.POSITIVE_INFINITY) {
    this.#outside = outside;
    this.#dies = dies;
    this.#folder = mkdtempSync(join(dir, `${++standbys}-`));
    const state = join(this.#folder, "state.db");
    if (outside.copy !== undefined) writeFileSync(state, readFileSync(outside.copy));
    this.store = new Store(state);
    const saved = () => this.saving.saved();
    const reporter = new Reporter({
      store: this.store,
      cancel: () => {},
      saved,
      hostOf: () => ({ postStatus: (_: string, status: CommitStatus) => this.#post(status) }) as unknown as CodeHost,
    });
    this.queue = new Queue(this.store, {
      targets: [this.#target()],
      logs: this.#folder,
      followMs: 1,
      saved,
      onError: (error) => void this.errors.push(String(error)),
    });
    this.store.onChange = (job) => {
      this.saving.changed();
      reporter.changed(job);
    };
    this.queue.recover();
    reporter.sweep();
    void this.#copies();
  }

  /** One step outside, or right after one: the one it dies at never returns. */
  async #step(name: string): Promise<void> {
    if (this.died === undefined && ++this.#steps === this.#dies) this.died = name;
    if (this.died !== undefined) await new Promise(() => {});
  }

  /** As its starter does: takes a copy whenever there is something new, and keeps it. */
  async #copies(): Promise<void> {
    for (let n = 0; ; n++) {
      if (!(await this.saving.change(1000))) continue;
      const at = this.saving.taking();
      const copy = join(this.#folder, `copy-${n}`);
      this.store.copyTo(copy);
      await this.#step("a copy is taken");
      this.#outside.copy = copy;
      await this.#step("a copy is kept");
      this.saving.took(at);
    }
  }

  async #post({ state, description }: CommitStatus) {
    await this.#step("a status is posted");
    this.#outside.posted.push(`${state}: ${description}`);
    await this.#step("a status was posted");
    return "posted";
  }

  #target(): Target {
    const { boxes, started } = this.#outside;
    return {
      name: "cloud",
      runsJobs: true,
      fits: () => true,
      hasRoom: () => true,
      follow: () => {},
      start: async (job) => {
        await this.#step("a job starts");
        // What says that it is being started is kept.
        expect(this.#outside.kept(job.id)?.state).toBe("running");
        started.push(job.id);
        boxes.set(job.id, { state: "running" });
        await this.#step("a job started");
        return { log: null, remote: { id: `box-${job.id}` } };
      },
      status: async (job) => {
        await this.#step("a job is asked after");
        const its = boxes.get(job.id);
        // It ends by itself, while no one looks.
        if (its?.state === "running")
          boxes.set(job.id, { state: "passed", exitCode: 0, result: { result: "success", outputs: { v: "1" } } });
        return its ?? { state: "lost", exitCode: null };
      },
      logs: async () => "said\n",
      cancel: async () => {},
      clear: async (job) => {
        await this.#step("a box is deleted");
        boxes.delete(job.id);
        await this.#step("a box was deleted");
      },
    };
  }

  /** Stops what is left of one that died, or is done. */
  async close(): Promise<void> {
    this.died ??= "closed";
    await this.queue.close();
    this.store.close();
  }
}

describe("a standby that stops at any moment, started from what was saved", () => {
  it("starts no job twice, and loses only one whose start wasn't kept yet", async () => {
    const deaths = new Set<string>();
    for (let dies = 1; ; dies++) {
      const outside = new Outside();
      let standby = new Standby(outside, dies);
      const ended = () => {
        const last = standby.store.list().at(-1);
        return last !== undefined && ["passed", "lost"].includes(last.state) && outside.posted.at(-1);
      };
      const over = () => standby.died !== undefined || /^(success|error)/.test(ended() || "");
      standby.queue.submit(request, () => {});
      await until(`the end, dying at step ${dies}`, over);
      const { died } = standby;
      let lost = false;
      if (died !== undefined) {
        deaths.add(died);
        await standby.close();
        const before = outside.started.map((id) => outside.kept(id));
        standby = new Standby(outside);
        // Its run is finished as `Unfinished` does: what only waited is queued again, and a push no copy has is heard again.
        const its = standby.store.list().at(-1);
        lost = its?.state === "lost";
        if (lost) expect(before.every((job) => job?.remote === undefined)).toBe(true);
        if (its === undefined || its.cut === true) standby.queue.submit(request, () => {});
        await until(`the end after step ${dies} (${died})`, over);
      }
      const last = standby.store.list().at(-1) as Job;
      expect([dies, died, last.state]).toEqual([dies, died, lost ? "lost" : "passed"]);
      expect(outside.started.length).toBe(lost ? outside.started.length : 1);
      expect(outside.started.length).toBeLessThanOrEqual(1);
      expect(standby.store.gave(last.id)).toEqual(lost ? undefined : { result: "success", outputs: { v: "1" } });
      expect(outside.posted.at(-1)).toMatch(lost ? /^error: lost/ : /^success: passed/);
      // Nothing is left there, but for one that was lost as it started: its provider ends it.
      if (!lost) expect(outside.boxes.size).toBe(0);
      expect(standby.errors).toEqual([]);
      await standby.close();
      if (died === undefined) break;
    }
    // Every kind of step was one it died at.
    expect([...deaths].toSorted()).toEqual([
      "a box is deleted",
      "a box was deleted",
      "a copy is kept",
      "a copy is taken",
      "a job is asked after",
      "a job started",
      "a job starts",
      "a status is posted",
      "a status was posted",
    ]);
  });
});
