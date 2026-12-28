import { describe, expect, it } from "bun:test";
import type { Event } from "../src/api.ts";
import { parseRequest } from "../src/api.ts";
import { labelList, labelsNamed, labelsProblem, labelsText, lacking, MOST_LABELS, noneHas } from "../src/labels.ts";
import type { JobRequest } from "../src/model.ts";
import { Queue, Refused } from "../src/queue.ts";
import { jobRouting, parseRouting, type Routing } from "../src/routing.ts";
import { Store } from "../src/store.ts";
import { FakeTarget } from "./fixtures/target.ts";

describe("labels", () => {
  it("are words, each once, and no system or processor, which Towerline knows", () => {
    for (const good of [[], ["chrome"], ["a", "node-24.x_y", "3d"], ["a".repeat(32)]]) {
      expect(labelsProblem(good)).toBeUndefined();
    }
    for (const bad of ["", "Chrome", "a b", "-a", ".a", "é", "a".repeat(33), "a\nb"]) {
      expect(labelsProblem(["ok", bad])).toBe(
        `a label is 1 to 32 lowercase letters, digits, \`.\`, \`_\` and \`-\`, a letter or a digit first: not \`${bad}\``,
      );
    }
    for (const value of ["chrome", undefined, null, { a: 1 }, [1]]) {
      expect(labelsProblem(value)).toBe("`labels` is a list of labels (`chrome`)");
    }
    expect(labelsProblem(["chrome", "macos"])).toContain("a job says those with `runs-on`");
    const many = Array.from({ length: MOST_LABELS + 1 }, (_, i) => `l${i}`);
    expect(labelsProblem(many)).toBe("16 labels at most");
    expect(labelsProblem([...many.slice(1), "l1"])).toBeUndefined();
    expect(labelList(["b", "a", "b"])).toEqual(["a", "b"]);
    expect([labelsText(["a", "b"]), labelsText([])]).toEqual(["a, b", "no label"]);
  });
});

describe("a job's labels", () => {
  const routing = (defaults: unknown, jobs: unknown) => parseRouting(defaults, jobs) as Routing;

  it("are the defaults' and its own together, and only its own let a command leave this machine", () => {
    const read = routing(
      { labels: ["db"] },
      { "ci/a": { labels: ["chrome", "db"] }, "x/y": { run: "make" }, "x/z": { run: "make", labels: [] } },
    );
    expect(jobRouting(read, "ci/a")).toMatchObject({ labels: ["chrome", "db"], ownLabels: true });
    for (const key of ["x/y", "x/z", "ci/other"]) {
      expect(jobRouting(read, key).labels).toEqual(["db"]);
      expect(jobRouting(read, key)).not.toHaveProperty("ownLabels");
    }
  });

  it("are checked where they are written, those of both places together", () => {
    const many = Array.from({ length: MOST_LABELS }, (_, i) => `l${i}`);
    for (const [defaults, jobs, why] of [
      [{ labels: "chrome" }, {}, "`defaults: labels`: `labels` is a list of labels"],
      [{}, { "ci/a": { labels: ["macos"] } }, "`jobs: ci/a: labels`: `macos` isn't a label"],
      [{}, { "ci/a": { labels: ["My Mac"] } }, "`jobs: ci/a: labels`: a label is 1 to 32 lowercase letters"],
      [{ labels: many }, { "ci/a": { labels: ["one"] } }, "`jobs: ci/a: labels`: with the defaults', it names more"],
      [{}, { "ci/a": { on: { local: { labels: ["chrome"] } } } }, "`jobs: ci/a: on: local: labels`: unknown key"],
    ] as const) {
      expect(parseRouting(defaults, jobs)).toStartWith(why);
    }
    expect(typeof parseRouting({ labels: many }, { "ci/a": { labels: ["l1"] } })).toBe("object");
  });

  it("are missing from a machine by name, and say which no machine has, or that no one has them all", () => {
    expect([lacking(["a", "b"], ["b", "c"]), lacking(undefined, [])]).toEqual([["a"], []]);
    expect([labelsNamed(["a"]), labelsNamed(["a", "b"])]).toEqual(["the label `a`", "the labels `a`, `b`"]);
    const none = "no machine of yours that can run it has ";
    expect(noneHas(["a", "b"], [["a"], []])).toBe(`${none}the label \`b\` (\`towerline machines label\` gives it)`);
    expect(noneHas(["a", "b"], [])).toBe(`${none}the labels \`a\`, \`b\` (\`towerline machines label\` gives them)`);
    expect(noneHas(["a", "b"], [["a"], ["b"]])).toContain(`${none}the labels \`a\`, \`b\` together (`);
  });

  it("come with its request, and are kept with it", () => {
    const given = { project: "p", name: "n", command: ["a"], labels: ["gpu", "chrome", "gpu"] };
    expect(parseRequest(given)).toMatchObject({ labels: ["chrome", "gpu"] });
    expect(parseRequest({ ...given, labels: [] })).not.toHaveProperty("labels");
    for (const labels of ["chrome", [1], ["Chrome"], null])
      expect(typeof parseRequest({ ...given, labels })).toBe("string");
    const store = new Store(":memory:");
    const request = parseRequest(given) as JobRequest;
    expect(store.get(store.add({ ...request, labels: ["gpu", "chrome"] }).id)?.labels).toEqual(["chrome", "gpu"]);
    expect(store.get(store.add({ ...request, labels: [] }).id)).not.toHaveProperty("labels");
  });
});

describe("a job for one machine", () => {
  const given = { project: "p", name: "n", command: ["a"], targets: ["machine"], onMachine: "phone" };

  it("names it, and has no other target", () => {
    expect(parseRequest(given)).toMatchObject({ targets: ["machine"], onMachine: "phone" });
    for (const onMachine of ["", "a b", "-x", 1, null])
      expect(parseRequest({ ...given, onMachine })).toBe("`onMachine` is a machine's name");
    for (const targets of [undefined, ["local"], ["machine", "local"], ["instabox"]])
      expect(parseRequest({ ...given, targets })).toBe("a job for one machine has `machine` as its only target");
  });

  it("is kept with its name, and follows a new one, also when it is run again", () => {
    const store = new Store(":memory:");
    const request = parseRequest(given) as JobRequest;
    const add = (more: Partial<JobRequest>) => store.add({ ...request, ...more }).id;
    const phone = add({ again: { job: "ci/check", on: "machine:phone", weight: 2 } });
    const [bare, nas] = [
      add({ onMachine: "PHONE" }),
      add({ onMachine: "nas", again: { job: "ci/check", on: "machine:nas" } }),
    ];
    const { onMachine: _, ...any } = request;
    const free = store.add({ ...any, again: { job: "ci/check", on: "phone" } }).id;
    store.renamed("phone", "pixel");
    expect(store.get(phone)).toMatchObject({
      onMachine: "pixel",
      again: { job: "ci/check", on: "machine:pixel", weight: 2 },
    });
    expect(store.get(bare)?.onMachine).toBe("pixel");
    expect(store.get(bare)).not.toHaveProperty("again");
    expect(store.get(nas)).toMatchObject({ onMachine: "nas", again: { on: "machine:nas" } });
    expect(store.get(free)).toMatchObject({ again: { on: "phone" } });
    expect(store.get(free)).not.toHaveProperty("onMachine");
  });
});

describe("a job whose labels this machine may not have", () => {
  const request: JobRequest = { project: "web", name: "ui", command: ["x"], weight: 1, targets: ["local"] };
  const steps = { spec: { job: "ui" }, runsOn: ["x"], pushed: true };
  function queue(has: string[], targets: FakeTarget[] = []) {
    const labels = { has };
    const q = new Queue(new Store(":memory:"), { slots: 1, labels: () => labels.has, targets });
    const submit = (more: Partial<JobRequest> = {}) => {
      const events: Event[] = [];
      const { id } = q.submit({ ...request, ...more }, (e) => void events.push(e));
      return { id, events, kinds: () => events.map((e) => e.event), job: () => q.get(id) };
    };
    return { q, submit, labels };
  }

  it("runs here with all of them, and without one fails alone, at once, without running, saying which", async () => {
    const { q, submit, labels } = queue(["chrome", "db"]);
    const runs = submit({ labels: ["chrome", "db"] });
    await q.idle();
    expect(runs.kinds()).toEqual(["queued", "started"]);
    const fails = submit({ labels: ["chrome", "gpu"], report: true, commit: "abc", repo: "https://x.example/r" });
    // It came to the queue as any other: its commit, its history and `rerun` have it.
    expect(fails.events[0]).toMatchObject({ event: "queued", job: { state: "queued", labels: ["chrome", "gpu"] } });
    await q.idle();
    const why = "no machine of yours that can run it has the label `gpu` (`towerline machines label` gives it)";
    expect(fails.events.slice(1)).toMatchObject([{ event: "ended", why, job: { state: "failed" } }]);
    expect(fails.job()).toMatchObject({ state: "failed", why, startedAt: null, target: null, exitCode: null });
    // The others go on.
    expect(runs.job()?.state).toBe("running");
    expect(q.empty()).toBe(false);
    q.end(runs.id, 0, (runs.events[0] as { token: string }).token);
    await q.idle();
    expect(q.empty()).toBe(true);
    // Once the machine has it, it runs.
    labels.has = ["chrome", "gpu"];
    const again = submit({ labels: ["chrome", "gpu"] });
    await q.idle();
    expect(again.kinds()).toEqual(["queued", "started"]);
  });

  it("is refused as any other for what is wrong with it, whatever its labels", () => {
    const { submit } = queue([]);
    expect(() => submit({ labels: ["gpu"], weight: 5 })).toThrow(Refused);
    expect(() => submit({ labels: ["gpu"], targets: ["nowhere"] })).toThrow("no target is called `nowhere`");
    expect(() => submit({ labels: ["GPU"] })).toThrow("a label is 1 to 32 lowercase letters");
  });

  it("takes the place of the older one it replaces, and one canceled before it could end stays canceled", async () => {
    const { q, submit } = queue([]);
    const line = { branch: "fix", repo: "https://x.example/r", replace: "running" as const };
    const holder = submit({ name: "slot" });
    await q.idle();
    const older = submit(line);
    const newer = submit({ ...line, labels: ["gpu"] });
    await q.idle();
    expect(older.job()).toMatchObject({ state: "canceled", replacedBy: newer.id });
    expect(newer.job()?.state).toBe("failed");
    const left = submit({ labels: ["gpu"] });
    void q.cancel(left.id);
    await q.idle();
    expect([left.job()?.state, left.kinds()]).toEqual(["canceled", ["queued", "canceled"]]);
    expect(holder.job()?.state).toBe("running");
  });

  it("goes to a cloud, which needs none, holding no slot, lock or place here meanwhile", async () => {
    const cloud = new FakeTarget("cloud", 1);
    const { q, submit, labels } = queue([], [cloud]);
    const there = { targets: ["local", "cloud"], steps, labels: ["gpu"], locksOn: { local: ["db"] } };
    const first = submit(there);
    const second = submit(there);
    await q.idle();
    expect(first.job()).toMatchObject({ state: "running", target: "cloud" });
    expect(second.job()?.state).toBe("queued");
    // Neither its slot nor its lock here is held for the one that waits, and no one here waits behind it.
    const here = submit({ locks: ["db"] });
    expect(here.events[0]).toMatchObject({ event: "queued", ahead: [] });
    await q.idle();
    expect(here.kinds()).toEqual(["queued", "started"]);
    expect(second.events.at(-1)).toMatchObject({ ahead: [{ id: first.id }] });
    // This machine has it from now: it is the first of its targets again.
    q.end(here.id, 0, (here.events[0] as { token: string }).token);
    labels.has = ["gpu"];
    q.look();
    await q.idle();
    expect(second.job()).toMatchObject({ state: "running", target: "local" });
  });

  it("still holds up those behind it here while it runs, though this machine has its label no more", async () => {
    const { q, submit, labels } = queue(["gpu"]);
    const runs = submit({ labels: ["gpu"] });
    await q.idle();
    labels.has = [];
    const next = submit();
    expect(next.events[0]).toMatchObject({ event: "queued", ahead: [{ id: runs.id, state: "running" }] });
  });

  it("is known to need them of this machine while no other could run it, and it waits", async () => {
    const cloud = new FakeTarget("cloud", 1);
    const { q, submit, labels } = queue(["chrome", "gpu"], [cloud]);
    submit({ labels: ["gpu"] });
    await q.idle();
    const waits = submit({ labels: ["gpu", "chrome"] });
    submit();
    submit({ targets: ["local", "cloud"], steps, labels: ["gpu"] });
    submit({ targets: ["local", "cloud"], steps, labels: ["gpu"] });
    await q.idle();
    // Neither the one that runs, nor the one that names none, nor those that a cloud takes.
    expect(q.onlyOn().map((job) => job.id)).toEqual([waits.id]);
    expect(q.onlyOn("phone")).toEqual([]);
    // The cloud can run nothing now: this machine is what they have left.
    cloud.away = "its login is missing";
    expect(q.onlyOn()).toHaveLength(2);
    labels.has = ["gpu"];
    expect(q.onlyOn().map((job) => job.id)).not.toContain(waits.id);
    expect(q.nowhere().map((job) => job.id)).toEqual([waits.id]);
  });

  it("waits, once no machine has them any more, until one does", async () => {
    const { q, submit, labels } = queue(["gpu"]);
    const holder = submit();
    await q.idle();
    const waits = submit({ labels: ["gpu"] });
    await q.idle();
    labels.has = [];
    q.end(holder.id, 0, (holder.events[0] as { token: string }).token);
    await q.idle();
    expect(waits.job()?.state).toBe("queued");
    expect(q.nowhere().map((job) => job.id)).toEqual([waits.id]);
    labels.has = ["gpu"];
    q.look();
    await q.idle();
    expect(waits.job()?.state).toBe("running");
  });
});
