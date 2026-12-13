import { describe, expect, it } from "bun:test";
import type { Event } from "../src/api.ts";
import type { JobRequest } from "../src/model.ts";
import { Queue, Refused } from "../src/queue.ts";
import { MoveRefused, Store } from "../src/store.ts";

const request: JobRequest = { project: "web", name: "e2e", command: ["pnpm", "e2e"], weight: 1, targets: ["local"] };

/** A run: what it was told. */
function run() {
  const events: Event[] = [];
  return { events, listen: (e: Event) => void events.push(e), kinds: () => events.map((e) => e.event) };
}

function queue(slots = 1) {
  return new Queue(new Store(":memory:"), { slots });
}

describe("the queue", () => {
  it("refuses a request it can't run, saying why", () => {
    const q = queue();
    expect(q.check({ ...request, targets: ["mars"] })).toBe("no target is called `mars`");
    expect(() => q.submit({ ...request, weight: 2 }, run().listen)).toThrow(Refused);
    expect(q.list()).toEqual([]);
  });

  it("tells a run its job is queued, then started when it has a slot", async () => {
    const q = queue();
    const a = run();
    const job = q.submit(request, a.listen);
    expect(a.events[0]).toEqual({ event: "queued", job, ahead: [] });
    await q.idle();
    expect(a.kinds()).toEqual(["queued", "started"]);
    expect(a.events[1]).toMatchObject({ event: "started", job: { id: job.id, state: "running", target: "local" } });
  });

  it("keeps the next run waiting behind the first, and starts it when the first ends", async () => {
    const q = queue();
    const [a, b] = [run(), run()];
    const first = q.submit(request, a.listen);
    await q.idle();
    const second = q.submit({ ...request, name: "unit" }, b.listen);
    await q.idle();
    expect(b.events).toEqual([
      { event: "queued", job: second, ahead: [{ id: first.id, project: "web", name: "e2e", state: "running" }] },
    ]);
    expect(q.end(first.id, 0)).toMatchObject({ state: "passed", exitCode: 0 });
    expect(a.kinds()).toEqual(["queued", "started", "ended"]);
    await q.idle();
    expect(b.kinds()).toEqual(["queued", "started"]);
    expect(q.end(second.id, 3)).toMatchObject({ state: "failed", exitCode: 3 });
  });

  it("tells a waiting run when who it waits behind changes", async () => {
    const q = queue();
    const [a, b, c] = [run(), run(), run()];
    const first = q.submit(request, a.listen);
    await q.idle();
    const second = q.submit(request, b.listen);
    q.submit(request, c.listen);
    await q.idle();
    expect(c.events[0]).toMatchObject({ event: "queued", ahead: [{ id: first.id }, { id: second.id }] });
    q.leave(second.id);
    await q.idle();
    expect(c.events.at(-1)).toEqual({ event: "waiting", ahead: [expect.objectContaining({ id: first.id })] });
    expect(q.get(second.id)?.state).toBe("canceled");
  });

  it("counts a run that leaves without saying how its job ended as lost, and frees its slot", async () => {
    const q = queue();
    const [a, b] = [run(), run()];
    const first = q.submit(request, a.listen);
    const second = q.submit(request, b.listen);
    await q.idle();
    q.leave(first.id);
    await q.idle();
    expect(q.get(first.id)).toMatchObject({ state: "lost", exitCode: null });
    expect(q.get(second.id)?.state).toBe("running");
    // Leaving after the end, or twice, changes nothing.
    q.end(second.id, 0);
    q.leave(second.id);
    q.leave(second.id);
    expect(q.get(second.id)?.state).toBe("passed");
  });

  it("refuses an end for a job that isn't running", async () => {
    const q = queue();
    const a = run();
    const job = q.submit({ ...request }, a.listen);
    const waiting = q.submit({ ...request }, run().listen);
    await q.idle();
    expect(() => q.end("nope", 0)).toThrow(new MoveRefused("no job `nope`"));
    expect(() => q.end(waiting.id, 0)).toThrow("is queued: only a running job ends");
    q.end(job.id, null);
    expect(q.get(job.id)).toMatchObject({ state: "failed", exitCode: null });
    expect(() => q.end(job.id, 0)).toThrow("is failed");
  });

  it("cancels a job whose run left before its slot was handed out", async () => {
    const q = queue();
    const job = q.submit(request, run().listen);
    // The run goes while the pass is yet to run: the slot finds no one.
    q.leave(job.id);
    await q.idle();
    expect(q.get(job.id)?.state).toBe("canceled");
    expect(await q.local.status(job)).toEqual({ state: "lost", exitCode: null });
  });

  it("cancels a job when handing out its slot fails", async () => {
    const store = new Store(":memory:");
    const q = new Queue(store);
    const job = store.add(request);
    // Queued with no run listening (as if it had been queued by another agent): the hand-off fails, and the slot
    // goes to the next job.
    const next = run();
    q.submit(request, next.listen);
    await q.idle();
    expect(q.get(job.id)?.state).toBe("canceled");
    expect(next.kinds()).toEqual(["queued", "started"]);
  });

  it("runs as many jobs at once as the local target has slots", async () => {
    const q = queue(2);
    const runs = [run(), run(), run()];
    for (const r of runs) q.submit(request, r.listen);
    await q.idle();
    expect(runs.map((r) => r.kinds().at(-1))).toEqual(["started", "started", "waiting"]);
  });

  it("abandons what was left from before it started", () => {
    const store = new Store(":memory:");
    const [a, b] = [store.add(request), store.add(request)];
    store.start(a.id, "local");
    expect(
      new Queue(store)
        .recover()
        .map((j) => [j.id, j.state])
        .sort(),
    ).toEqual(
      [
        [a.id, "lost"],
        [b.id, "canceled"],
      ].sort(),
    );
  });

  it("takes back a start when the run left while its target was starting it, and gives the slot on", async () => {
    const q = queue();
    const [a, b] = [run(), run()];
    const first = q.submit(request, a.listen);
    const second = q.submit(request, b.listen);
    const start = q.local.start.bind(q.local);
    q.local.start = async (job) => {
      const started = await start(job);
      if (job.id === first.id) q.leave(first.id);
      return started;
    };
    await q.idle();
    expect(q.get(first.id)?.state).toBe("canceled");
    expect(await q.local.status(first)).toEqual({ state: "lost", exitCode: null });
    expect(b.kinds()).toEqual(["queued", "started"]);
  });

  it("reports a pass that fails, keeps the job queued, and schedules again on the next change", async () => {
    const store = new Store(":memory:");
    const errors: unknown[] = [];
    const q = new Queue(store, { onError: (e) => errors.push(e) });
    const startInStore = store.start.bind(store);
    store.start = () => {
      throw new Error("disk full");
    };
    const a = run();
    const job = q.submit(request, a.listen);
    await q.idle();
    expect(errors).toEqual([new Error("disk full")]);
    expect(q.get(job.id)?.state).toBe("queued");
    expect(await q.local.status(job)).toEqual({ state: "lost", exitCode: null });
    store.start = startInStore;
    q.submit(request, run().listen);
    await q.idle();
    expect(a.kinds()).toEqual(["queued", "started"]);
    await q.close();
  });

  it("reports a failed pass on stderr by default", async () => {
    const store = new Store(":memory:");
    const q = new Queue(store);
    store.start = () => {
      throw new Error("disk full");
    };
    const said: unknown[] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => void said.push(args.join(" "));
    try {
      q.submit(request, run().listen);
      await q.idle();
    } finally {
      console.error = error;
    }
    expect(said).toEqual(["towerline agent: a scheduling pass failed: disk full"]);
  });

  it("changes nothing once closed", async () => {
    const q = queue();
    const job = q.submit(request, run().listen);
    await q.idle();
    await q.close();
    q.leave(job.id);
    expect(q.get(job.id)?.state).toBe("running");
  });
});
