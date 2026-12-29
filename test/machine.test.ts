import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { cpus as cores, tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, type AgentOptions, startAgent } from "../src/agent.ts";
import { type CommitHere, type Event, parseRequest } from "../src/api.ts";
import type { Commits } from "../src/boxes.ts";
import { cli } from "../src/cli.ts";
import { AgentClient } from "../src/client.ts";
import { type Code, parseCode } from "../src/code.ts";
import { aboutNow } from "../src/configure.ts";
import { labelledPlaces, placesSent } from "../src/jobs.ts";
import { join as joinRouter, readRouter, routerSide } from "../src/link.ts";
import { LOG_CAP } from "../src/logs.ts";
import {
  type Ask,
  MachineTarget,
  type MachineTargetOptions,
  parseAsk,
  parseReport,
  type SaidEnd,
} from "../src/machine.ts";
import { type About, type MachineView, parseAbout, viewOf } from "../src/machines.ts";
import { FINAL, invalid, type Job, type JobRequest, NotNow, type Steps, systemsOf, whyNot } from "../src/model.ts";
import { paths } from "../src/paths.ts";
import { LINUX_VAR } from "../src/program.ts";
import { Queue } from "../src/queue.ts";
import { jobRouting, noTargetHere } from "../src/routing.ts";
import { schedule } from "../src/scheduler.ts";
import { NO_SETTINGS } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import { realSystem } from "../src/system.ts";
import { VERSION } from "../src/version.ts";
import { clearRuns, Worker, type WorkerOptions } from "../src/worker.ts";
import { fakeEngines } from "./fixtures/engine.ts";
import { until } from "./until.ts";

const COMMIT = "a".repeat(40);
const MAIN = join(import.meta.dir, "..", "src", "main.ts");
const HERE = systemsOf(process.platform)[0] as string;

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tl-mac-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const job = (more: Partial<Job> = {}): Job => ({
  id: "j1",
  project: "web",
  name: "ci/check",
  command: ["towerline", "steps", "spec.json"],
  weight: 1,
  targets: ["machine"],
  commit: COMMIT,
  repo: "https://example.com/acme/web.git",
  steps: { spec: { job: "check" }, runsOn: ["ubuntu-latest"], pushed: true },
  state: "running",
  target: "machine",
  createdAt: 0,
  startedAt: 0,
  endedAt: null,
  exitCode: null,
  log: null,
  ...more,
});
const on = (label: string) => ({ spec: {}, runsOn: [label], pushed: true });

describe("the router's side", () => {
  const known = (name: string, more: Partial<MachineView> = {}): MachineView => ({
    ...viewOf(name, { router: false, runner: true }, { connected: true, seenAt: 0 }, null),
    system: "linux",
    arch: "arm64",
    version: "1.0.0",
    slots: 1,
    ...more,
  });
  let now: number;
  let ended: string[];
  let machines: MachineView[];
  const commits: Commits = {
    async bundle(_repo, _commit, _name, into) {
      writeFileSync(join(into, "job.bundle"), "bundle");
      return true;
    },
  };
  const target = (more: Partial<MachineTargetOptions> = {}) =>
    new MachineTarget({
      machines: () => machines,
      listening: () => ({ on: true }),
      commits,
      version: "1.0.0",
      onEnd: (id) => ended.push(id),
      takeMs: 50,
      noTakerMs: 400,
      now: () => now,
      ...more,
    });
  /** A runner that asks with this room, its ask held until the test ends it. */
  const asks = (of: MachineTarget, name: string, free: number, jobs: string[] = []) => {
    const over = new AbortController();
    return { given: of.next(name, { free, jobs }, over.signal), end: () => over.abort() };
  };
  const nothing = new Uint8Array();
  beforeEach(() => {
    now = 1_000_000;
    ended = [];
    machines = [known("phone")];
  });

  it("is another matter on a standby: what a machine can't have from there waits for the router", async () => {
    machines = [known("phone"), known("nas", { connected: false }), known("pad", { paused: true })];
    let gives: string[] = [];
    const away = { router: "mac", gives: (name: string) => gives.includes(name) };
    const never: Commits = { bundle: () => Promise.reject(new Error("no commit is asked for")) };
    const of = target({ away, commits: never, betweenMs: 60_000, now: Date.now });
    // The phone is there, and the job isn't one for it from here.
    expect([of.awaits(job()), of.able(job())]).toEqual([
      ["mac", "nas", "pad"],
      ["phone", "nas", "pad"],
    ]);
    const phone = asks(of, "phone", 1);
    expect(of.hasRoom(job(), [])).toBe(false);
    // One that waits for the router holds up nothing that the machine can have.
    gives = ["phone"];
    expect([of.awaits(job()), of.hasRoom(job(), [])]).toEqual([[], true]);
    const ahead = job({ id: "j0", repo: "https://example.com/other.git" });
    const some = target({ away: { ...away, gives: (_, { id }) => id !== "j0" }, now: Date.now });
    asks(some, "phone", 1);
    expect([some.hasRoom(job(), [], [ahead]), of.hasRoom(job(), [], [ahead])]).toEqual([true, false]);
    // It is given with no commit, and asked for none.
    const started = of.start(job());
    expect((await phone.given)?.id).toBe("j1");
    expect(of.report("phone", "j1", { at: 0, log: nothing })).toMatchObject({ stop: false, ended: false });
    expect(await started).toEqual({ log: null, remote: { id: "phone" } });
    expect(of.bundle("phone", "j1")).toBeUndefined();
    // Whoever asked last may be its router's again: a job that nobody takes waits as before, and is no failure.
    machines = [known("nas")];
    gives = ["nas"];
    asks(of, "nas", 1);
    await expect(of.start(job({ id: "j2" }))).rejects.toThrow(NotNow);
  });

  it("tells the router itself which locks a job holds there, and any other machine nothing of them", async () => {
    const locked = job({ locks: ["db", "sim"] });
    for (const [locks, said] of [
      [undefined, undefined],
      [() => [], undefined],
      [({ locks = [] }: Job) => locks, ["db", "sim"]],
    ] as const) {
      const of = target({ away: { router: "mac", gives: () => true, ...(locks && { locks }) } });
      const phone = asks(of, "phone", 1);
      const started = of.start(locked);
      const given = await phone.given;
      expect([given?.id, given?.locks, given !== undefined && "locks" in given]).toEqual([
        "j1",
        said,
        said !== undefined,
      ] as never);
      of.report("phone", "j1", { at: 0, log: nothing });
      await started;
    }
  });

  it.each([
    ["with none of its log", false],
    ["with a part of its log", true],
  ])("goes on with a job that a standby before this one gave, %s, from the start", async (_, left) => {
    expect(target().follow).toBeUndefined();
    const of = target({ away: { router: "mac", gives: () => true } });
    const log = join(root, "j1.log");
    // The agent alone started again there: what the one before had of it is said again. In another container there is none.
    if (left) writeFileSync(log, "one\nt");
    of.follow?.(job({ log, remote: { id: "phone" } }));
    expect(await of.status(job())).toEqual({ state: "running" });
    // The machine goes on from where it was: it is told that nothing of that is here.
    const says = (at: number, text: string, more = {}) =>
      of.report("phone", "j1", { at, log: Buffer.from(text), ...more });
    expect(says(4, "two\n")).toEqual({ received: 0, stop: false, ended: false });
    expect(says(0, "")).toEqual({ received: 0, stop: false, ended: false });
    // Until it is, the log is what was kept.
    expect(existsSync(log) && readFileSync(log, "utf8")).toBe(left && "one\nt");
    expect(says(0, "one\n")).toEqual({ received: 4, stop: false, ended: false });
    expect(says(4, "two\n")).toEqual({ received: 8, stop: false, ended: false });
    expect(of.report("nas", "j1", { at: 0, log: nothing })).toMatchObject({ stop: true, ended: true });
    expect(says(8, "", { ended: { exitCode: 0, result: { result: "success", outputs: {} } } })).toMatchObject({
      ended: true,
    });
    expect([readFileSync(log, "utf8"), await of.status(job())]).toEqual([
      "one\ntwo\n",
      { state: "passed", exitCode: 0, result: { result: "success", outputs: {} } },
    ]);
  });

  it("is there while the machine listens, and can run jobs once another was added", () => {
    expect(target({ listening: () => ({ on: false }) }).off()).toBe(true);
    expect(target().off()).toBe(false);
    expect(target().unavailable()).toBeUndefined();
    expect(target({ listening: () => ({ on: true, why: "taken" }) }).unavailable()).toBe(
      "it can't listen for other machines: taken",
    );
    expect(target().systems).toEqual(["linux"]);
    // The most one of them has, unless one hasn't said yet: it may have more.
    machines = [known("phone"), known("tower", { slots: 4 })];
    expect(target().mostSlots).toBe(4);
    machines = [known("phone"), known("new", { connected: false, slots: null })];
    expect(target().mostSlots).toBeUndefined();
    expect(target().refuses(job({ dirty: true }))).toContain("only a commit runs on another machine");
    expect(target().refuses(job())).toBeUndefined();
    machines = [];
    expect(target().unavailable()).toBe("no machine was added (`towerline machines add`)");
    expect(target().systems).toBeUndefined();
    expect(target().mostSlots).toBeUndefined();
  });

  it("gives a job to the machine with the most room, of its system and the router's version", async () => {
    machines = [
      known("a", { slots: 2 }),
      known("b", { slots: 4 }),
      known("mac", { system: "macos", slots: 8 }),
      known("old", { version: "0.9.0", slots: 8 }),
      known("away", { slots: 8 }),
      known("new", { system: null, slots: null }),
    ];
    const of = target();
    expect(of.hasRoom(job(), [])).toBe(false);
    for (const { name, slots } of machines) if (name !== "away") asks(of, name, slots ?? 1);
    expect(of.fits(job({ weight: 8 }))).toBe(true);
    expect(of.fits(job({ weight: 9 }))).toBe(false);
    expect(of.fits(job({ weight: 1, steps: on("windows-latest") }))).toBe(false);
    expect(of.hasRoom(job({ weight: 4 }), [])).toBe(true);
    // Only `away` and `old` have 8 slots for Linux: one isn't there, the other is of another version.
    expect(of.hasRoom(job({ weight: 5 }), [])).toBe(false);
    expect(of.hasRoom(job({ weight: 8, steps: on("macos-latest") }), [])).toBe(true);
    // One that takes no slot here takes one there, as any other: a full machine has no room for it.
    const none = ["1", "2", "3", "4", "5", "6"].map((id) => job({ id, weight: 0 }));
    expect(of.hasRoom(job({ id: "7", weight: 0 }), none.slice(1))).toBe(true);
    expect(of.hasRoom(job({ id: "7", weight: 0 }), none)).toBe(false);
    // Those started that no machine has yet are counted where they will go: `b` twice, then `a`.
    const two = (id: string) => job({ id, weight: 2 });
    expect(of.hasRoom(two("3"), [two("1"), two("2")])).toBe(true);
    expect(of.hasRoom(two("4"), [two("1"), two("2"), two("3")])).toBe(false);
  });

  it("tells a machine what its user said of it at once, with the ask it holds", async () => {
    const of = target();
    const held = asks(of, "phone", 1);
    of.told("phone");
    expect(await held.given).toBeUndefined();
    of.told("phone");
  });

  it("holds a machine for the job that waits for it, and leaves the others to those after", () => {
    machines = [known("phone"), known("mac", { system: "macos" })];
    const of = target();
    asks(of, "phone", 0);
    asks(of, "mac", 1);
    const queued = (id: string, label: string) =>
      job({ id, state: "queued", target: null, startedAt: null, steps: on(label) });
    const jobs = [queued("1", "ubuntu-latest"), queued("2", "macos-latest"), queued("3", "macos-latest")];
    expect(schedule(jobs, [of])).toEqual([{ job: "2", target: "machine" }]);
    // One for any system waits for both: none passes it.
    asks(of, "mac", 0);
    const any = [queued("1", "self-hosted"), queued("2", "macos-latest")];
    expect(schedule(any, [of])).toEqual([]);
  });

  it("sends a job to the machine it was started for, not to one an earlier job waits for", async () => {
    machines = [known("linux", { slots: 3 }), known("mac", { system: "macos" })];
    const waiting = job({ id: "1", state: "queued", target: null, weight: 3 });
    const any = job({ id: "2", steps: on("self-hosted") });
    const of = target({ ahead: () => [waiting], now: Date.now });
    const [linux, mac] = [asks(of, "linux", 2), asks(of, "mac", 1)];
    expect(of.hasRoom(any, [], [waiting])).toBe(true);
    const started = of.start(any);
    expect((await mac.given)?.id).toBe("2");
    // It leaves as it is given it: the other is better than none.
    machines = [known("linux", { slots: 3 })];
    expect((await linux.given)?.id).toBe("2");
    asks(of, "linux", 1, ["2"]);
    expect((await started).remote).toEqual({ id: "linux" });
  });

  it("sends a job where it was started for, though one started after it has no machine yet", async () => {
    machines = [known("linux", { slots: 2 }), known("mac", { system: "macos" })];
    const bundled = { "1": Promise.withResolvers<void>(), "2": Promise.withResolvers<void>() };
    const slow: Commits = {
      async bundle(_repo, _commit, name, into) {
        await (name.endsWith("1") ? bundled["1"] : bundled["2"]).promise;
        writeFileSync(join(into, "job.bundle"), "bundle");
        return true;
      },
    };
    const of = target({ commits: slow, now: Date.now });
    const [linux, mac] = [asks(of, "linux", 2), asks(of, "mac", 1)];
    const first = of.start(job({ id: "1", weight: 2 }));
    const second = of.start(job({ id: "2", steps: on("self-hosted") }));
    bundled["1"].resolve();
    expect((await linux.given)?.id).toBe("1");
    asks(of, "linux", 0, ["1"]);
    expect((await first).remote).toEqual({ id: "linux" });
    bundled["2"].resolve();
    expect((await mac.given)?.id).toBe("2");
    asks(of, "mac", 0, ["2"]);
    expect((await second).remote).toEqual({ id: "mac" });
  });

  it("gives a started job up at once when the machine listens for no other any more", async () => {
    let on = true;
    const of = target({ listening: () => ({ on }), now: Date.now, noTakerMs: 60_000 });
    const started = of.start(job());
    await Bun.sleep(20);
    on = false;
    await expect(started).rejects.toThrow("this machine listens for no other any more");
  });

  it("starts a job once a machine says it has it, giving it again when the answer was lost", async () => {
    const of = target();
    const first = asks(of, "phone", 1);
    const started = of.start(job({ branch: "main" }));
    const given = await first.given;
    expect(given).toEqual({
      id: "j1",
      project: "web",
      name: "ci/check",
      weight: 1,
      commit: COMMIT,
      branch: "main",
      repo: "https://example.com/acme/web.git",
      spec: { job: "check" },
    });
    // It asks without it: it never heard.
    expect(await of.next("phone", { free: 1, jobs: [] }, undefined)).toEqual(given);
    expect(of.bundle("other", "j1")).toBeUndefined();
    const second = asks(of, "phone", 0, ["j1"]);
    expect(await started).toEqual({ log: null, remote: { id: "phone" } });
    const bundle = of.bundle("phone", "j1") as string;
    expect(readFileSync(bundle, "utf8")).toBe("bundle");
    expect(await of.status(job())).toEqual({ state: "running" });
    second.end();
    expect(await second.given).toBeUndefined();
    const said = { exitCode: 0, result: { result: "success" as const, outputs: { a: "b" } } };
    expect(of.report("phone", "j1", { at: 0, log: nothing, ended: said })).toEqual({
      received: 0,
      stop: false,
      ended: true,
    });
    expect(ended).toEqual(["j1"]);
    expect(existsSync(bundle)).toBe(false);
    expect(of.bundle("phone", "j1")).toBeUndefined();
    expect(await of.status(job())).toEqual({ state: "passed", ...said });
    expect(await of.logs(job())).toBeNull();
    of.kept(job());
    expect(await of.status(job())).toEqual({ state: "lost", exitCode: null });
  });

  it("asks another machine when the first never takes it, and fails when none does", async () => {
    const clock = { now: Date.now };
    machines = [known("a", { slots: 2 }), known("b")];
    const of = target(clock);
    const a = asks(of, "a", 2);
    const started = of.start(job());
    expect((await a.given)?.id).toBe("j1");
    // It went away with it; the other has room.
    const b = asks(of, "b", 1);
    machines = [known("b")];
    expect((await b.given)?.id).toBe("j1");
    asks(of, "b", 0, ["j1"]);
    expect((await started).remote).toEqual({ id: "b" });
    // The first has it after all: it is told to stop.
    expect(of.report("a", "j1", { at: 0, log: nothing })).toMatchObject({ stop: true, ended: true });
    expect(await of.status(job())).toEqual({ state: "running" });

    await expect(target(clock).start(job({ id: "j2" }))).rejects.toThrow("no machine with room for it took it");
    const never: Commits = { bundle: async () => false };
    await expect(target({ commits: never }).start(job())).rejects.toThrow("its commit isn't on https://example.com");
  });

  it("hears only from the machine that has a job, and only of that job", async () => {
    machines = [known("phone"), known("other")];
    const log = join(root, "j1.log");
    const of = target();
    asks(of, "phone", 1);
    const started = of.start(job({ log }));
    await until("it to be offered", () => of.bundle("phone", "j1"));
    await started;
    const text = Buffer.from("secret\n");
    expect(of.bundle("other", "j1")).toBeUndefined();
    const no = { received: 7, stop: true, ended: true };
    const lies = { at: 0, log: text, ended: { exitCode: 0 } };
    expect(of.report("other", "j1", lies)).toEqual(no);
    expect(of.report("phone", "nothing", lies)).toEqual(no);
    expect(existsSync(log)).toBe(false);
    expect(await of.status(job())).toEqual({ state: "running" });
    // An ask of the other's that names it changes nothing either.
    await of.next("other", { free: 1, jobs: ["j1"] }, undefined);
    expect(of.bundle("phone", "j1")).toBeDefined();
  });

  it("gives a job to a machine that has all its labels, waits for one that is away, and says when none has", () => {
    const [web, api] = ["https://example.com/acme/web.git", "https://example.com/acme/api.git"];
    machines = [
      known("phone", { slots: 4, labels: ["chrome"] }),
      known("nas", { labels: ["chrome", "db"] }),
      known("mac", { system: "macos", labels: ["gpu"] }),
      known("new", { system: null, slots: null, labels: ["db"] }),
    ];
    const of = target();
    for (const name of ["phone", "mac"]) asks(of, name, 4);
    const needs = (...labels: string[]) => job({ labels });
    // The one with the most room isn't it: each of the others lacks one.
    expect(of.refuses(needs("chrome", "db"))).toBeUndefined();
    expect(of.fits(needs("chrome", "db"))).toBe(true);
    expect(of.hasRoom(needs("chrome", "db"), [])).toBe(false);
    expect(of.hasRoom(needs("chrome"), [])).toBe(true);
    asks(of, "nas", 1);
    expect(of.hasRoom(needs("chrome", "db"), [])).toBe(true);
    // One that waits for it holds up only those that could take it.
    expect(of.hasRoom(job({ id: "2" }), [], [needs("db")])).toBe(true);
    expect(of.hasRoom(job({ id: "2", labels: ["db"] }), [], [needs("db")])).toBe(false);
    // Its system and its labels, on one machine: a label none that runs it has is said, whichever does.
    expect(of.refuses(needs("gpu"))).toBe("none of them has the label `gpu`");
    expect(of.labelsFor(needs("gpu"))).toEqual([["chrome"], ["chrome", "db"]]);
    expect(of.machines).toEqual([
      { system: "linux", labels: ["chrome"] },
      { system: "linux", labels: ["chrome", "db"] },
      { system: "macos", labels: ["gpu"] },
    ]);
    // Only while none of those that could run it is there is it said to wait for them, by name.
    expect(of.awaits(needs("db"))).toEqual([]);
    machines = machines.map((m) => (m.name === "nas" ? { ...m, connected: false } : m));
    expect(of.awaits(needs("db"))).toEqual(["nas"]);
    expect(of.awaits(needs("chrome"))).toEqual([]);
    expect(of.awaits(needs("gpu"))).toEqual([]);
    // Those that could run it, there now or not.
    expect(["db", "chrome", "gpu"].map((label) => of.able(needs(label)).length)).toEqual([1, 2, 0]);
    expect(of.able(needs("db"))).toEqual(["nas"]);
    // One that it wouldn't take for what it is (a tree with changes) waits for none of them.
    const q = new Queue(new Store(":memory:"), { labels: () => [], targets: [of] });
    const dirty = { ...needs("db"), targets: ["machine", "local"], state: "queued" as const };
    expect([...q.away([dirty, { ...dirty, id: "j2", dirty: true }])]).toEqual([["j1", ["nas"]]]);
    // One that has them and may not run its project is no better than none.
    machines = [known("phone", { projects: [web], labels: ["chrome"] }), known("mac", { system: "macos" })];
    expect(of.refuses(job({ repo: api, labels: ["chrome"] }))).toBe(
      "none of those that run ubuntu-latest and have the label `chrome` may run example.com/acme/api (`towerline machines limit` changes that)",
    );
    expect(of.labelsFor(job({ repo: api, labels: ["db"] }))).toEqual([]);
    expect(of.labelsFor(job({ dirty: true, labels: ["db"] }))).toEqual([]);
    expect(of.forRepository(web).machines).toEqual([
      { system: "linux", labels: ["chrome"] },
      { system: "macos", labels: [] },
    ]);
  });

  it("gives a job for one machine to that one alone, waits for it, and says why it could never run it", async () => {
    const [web, api] = ["https://example.com/acme/web.git", "https://example.com/acme/api.git"];
    machines = [
      known("phone", { slots: 2, labels: ["chrome"], projects: [web] }),
      known("nas", { slots: 4, containers: true }),
      known("mac", { system: "macos", labels: ["gpu"] }),
      known("new", { system: null, slots: null }),
    ];
    const of = target();
    const its = (more: Partial<Job> = {}) => job({ onMachine: "phone", ...more });
    const other = asks(of, "nas", 4);
    expect(of.refuses(its())).toBeUndefined();
    expect([1, 2, 3].map((weight) => of.fits(its({ weight })))).toEqual([true, true, false]);
    expect(of.able(its())).toEqual(["phone"]);
    // Another one that has room is no room for it, and none that it takes from the others that wait.
    expect(of.hasRoom(its(), [])).toBe(false);
    expect(of.hasRoom(job({ id: "2" }), [], [its()])).toBe(true);
    expect(of.awaits(its())).toEqual([]);
    machines = machines.map((m) => (m.name === "phone" ? { ...m, connected: false } : m));
    expect(of.awaits(its())).toEqual(["phone"]);
    machines = machines.map((m) => ({ ...m, connected: true }));
    const { given } = asks(of, "phone", 2);
    expect(of.hasRoom(its(), [])).toBe(true);
    expect(of.hasRoom(job({ id: "2", onMachine: "phone", weight: 2 }), [], [its()])).toBe(false);
    const started = of.start(its());
    expect((await given)?.id).toBe("j1");
    asks(of, "phone", 1, ["j1"]);
    expect((await started).remote).toEqual({ id: "phone" });
    other.end();
    expect(await other.given).toBeUndefined();
    // What it lacks is said of it, whatever the others have.
    for (const [more, why] of [
      [{ steps: on("macos-15") }, "phone doesn't run macos-15"],
      [{ steps: { ...on("ubuntu-latest"), container: "node:24" } }, "phone can't make the container it needs"],
      [{ labels: ["gpu"] }, "phone doesn't have the label `gpu`"],
      [{ repo: api }, "phone may not run example.com/acme/api (`towerline machines limit` changes that)"],
      [{ onMachine: "gone" }, "no machine is called gone now"],
      [{ dirty: true }, "its working tree has changes"],
    ] as const) {
      expect(of.refuses(its(more as Partial<Job>))).toStartWith(why);
    }
    expect(of.able(its({ repo: api }))).toEqual([]);
    // Of one that never said what it is, nobody can say whether it could: said so, and not waited for.
    const never = "new never said what it runs: start Towerline there first";
    expect(of.refuses(its({ onMachine: "new" }))).toBe(never);
    expect(of.forRepository(web, "new")).toEqual({ unavailable: never });
    // Its slots, system and labels are what a run is told, and why it can't run there.
    expect(of.forRepository(web, "phone")).toEqual({
      systems: ["linux"],
      mostSlots: 2,
      machines: [{ system: "linux", labels: ["chrome"] }],
    });
    // It is waited for while it is away: what it said last counts, where any machine must be there now.
    const away = { system: "linux", labels: ["chrome"] };
    machines = machines.map((m) => ({ ...m, connected: false }));
    expect(of.forRepository(web, "nas")).toMatchObject({ mostSlots: 4, containers: true });
    expect(of.forRepository(web)).not.toHaveProperty("containers");
    expect(of.forRepository(web, "phone").machines).toEqual([away]);
    expect(of.forRepository(api, "phone").unavailable).toStartWith("phone may not run example.com/acme/api (");
    expect(of.forRepository(api, "gone").unavailable).toBe("no machine is called gone now");
  });

  it("follows the one machine that a started job is for as it is renamed, and says so when it is removed", async () => {
    machines = [known("phone"), known("nas", { slots: 4 })];
    const of = target({ noTakerMs: 5000 });
    asks(of, "nas", 4);
    // It asks for nothing yet: the job is started, and no machine has it.
    const started = of.start(job({ onMachine: "phone" }));
    await Bun.sleep(20);
    machines = [known("pixel"), known("nas", { slots: 4 })];
    of.renamed("phone", "pixel");
    expect((await asks(of, "pixel", 1).given)?.id).toBe("j1");
    asks(of, "pixel", 0, ["j1"]);
    expect((await started).remote).toEqual({ id: "pixel" });
    const next = of.start(job({ id: "j2", onMachine: "pixel" }));
    await Bun.sleep(20);
    machines = [known("nas", { slots: 4 })];
    of.removed("pixel");
    await expect(next).rejects.toThrow("it was for pixel alone, which was removed");
  });

  it("puts a job for one machine back in the queue when that one went before it was offered it, and no other", async () => {
    machines = [known("phone"), known("nas", { slots: 4 })];
    const of = target({ noTakerMs: 60, now: () => Date.now() });
    const went = of.start(job({ onMachine: "phone" }));
    await expect(went).rejects.toBeInstanceOf(NotNow);
    // It may have started where its answer was lost: it isn't started twice.
    const { given, end } = asks(of, "phone", 1);
    const lost = of.start(job({ id: "j2", onMachine: "phone" }));
    expect((await given)?.id).toBe("j2");
    end();
    await expect(lost).rejects.toThrow("no machine with room for it took it: is one still connected?");
    await expect(of.start(job({ id: "j3" }))).rejects.not.toBeInstanceOf(NotNow);
  });

  it("knows a machine by its new name, with the jobs it has and was offered, and its old name as another's", async () => {
    machines = [known("phone", { slots: 3 })];
    const named: string[] = [];
    const onRenamed = (from: string, to: string) => named.push(`${from} > ${to}`);
    const of = target({ takeMs: 5000, noTakerMs: 5000, onRenamed, onRemoved: (name) => named.push(name) });
    asks(of, "phone", 3);
    const has = of.start(job());
    await until("it to be offered", () => of.bundle("phone", "j1"));
    expect((await has).remote).toEqual({ id: "phone" });
    // The second is on its way, its answer not heard yet.
    const second = asks(of, "phone", 2, ["j1"]);
    const offered = of.start(job({ id: "j2" }));
    expect((await second.given)?.id).toBe("j2");
    machines = [known("phone"), known("pixel", { slots: 3 })];
    of.renamed("phone", "pixel");
    // Another machine takes the old name: neither job is its own.
    expect(await of.next("phone", { free: 1, jobs: ["j1", "j2"] }, undefined)).toBeUndefined();
    expect(of.bundle("phone", "j1")).toBeUndefined();
    const held = asks(of, "pixel", 1, ["j1", "j2"]);
    expect((await offered).remote).toEqual({ id: "pixel" });
    expect(await of.status(job())).toEqual({ state: "running" });
    // An ask it held is answered, with nothing: it hears its name with that.
    of.renamed("pixel", "tab");
    expect(await held.given).toBeUndefined();
    expect(named).toEqual(["phone > pixel", "pixel > tab"]);
    expect(of.report("tab", "j1", { at: 0, log: nothing, ended: { exitCode: 1 } })).toMatchObject({ ended: true });
    expect(await of.status(job())).toMatchObject({ state: "failed", exitCode: 1 });
    of.removed("tab");
    expect(await of.status(job({ id: "j2" }))).toMatchObject({ state: "lost" });
    expect(named.at(-1)).toBe("tab");
  });

  it("gives a machine no job of a project it may not run, and says so when none may", async () => {
    const [web, api] = ["https://example.com/acme/web.git", "https://example.com/acme/api.git"];
    machines = [known("phone", { projects: [web], slots: 4 }), known("nas")];
    const of = target();
    const [phone, nas] = [asks(of, "phone", 4), asks(of, "nas", 1)];
    // The one with the most room, but for what it may not run: by where its code is, whatever the job is called.
    const start = of.start(job({ id: "a", repo: api, project: "web" }));
    expect((await nas.given)?.id).toBe("a");
    asks(of, "nas", 1, ["a"]);
    expect(await start).toMatchObject({ remote: { id: "nas" } });
    machines = [known("phone", { projects: [web], slots: 4 })];
    expect(of.fits(job())).toBe(true);
    for (const repo of [api, undefined, `${web}/../api.git`]) {
      expect(of.fits({ ...job(), repo } as Job)).toBe(false);
      expect(of.hasRoom({ ...job({ id: "b" }), repo } as Job, [])).toBe(false);
    }
    const why = "none of them may run example.com/acme/api (`towerline machines limit` changes that)";
    expect(of.refuses(job({ repo: api }))).toBe(why);
    expect(of.refuses(job())).toBeUndefined();
    expect(of.forRepository(api)).toEqual({ unavailable: why });
    expect(of.forRepository(web)).toEqual({
      systems: ["linux"],
      mostSlots: 4,
      machines: [{ system: "linux", labels: [] }],
    });
    // What the others run is no answer for this one: said before a run queues anything.
    machines.push(known("mini", { system: "macos", slots: 8 }));
    expect(of.forRepository(api)).toMatchObject({ systems: ["macos"], mostSlots: 8 });
    expect(of.refuses(job({ repo: api }))).toBe(
      "none of those that run ubuntu-latest may run example.com/acme/api (`towerline machines limit` changes that)",
    );
    expect(of.refuses(job({ repo: api, steps: on("macos-latest") }))).toBeUndefined();
    expect(target({ listening: () => ({ on: true, why: "taken" }) }).forRepository(web)).toEqual({
      unavailable: "it can't listen for other machines: taken",
    });
    phone.end();
  });

  it("lets a job wait for a machine without holding one that may not run it", () => {
    machines = [known("phone", { projects: ["https://example.com/acme/web.git"] })];
    const of = target();
    asks(of, "phone", 1);
    expect(of.hasRoom(job({ id: "b" }), [], [job({ id: "a", repo: "https://example.com/acme/api.git" })])).toBe(true);
    expect(of.hasRoom(job({ id: "b" }), [], [job({ id: "a" })])).toBe(false);
  });

  it("takes back what a machine was offered once it may not run it, but not what it was sent", async () => {
    const other = ["https://example.com/acme/other.git"];
    const limit = (projects: string[] | null) => {
      machines = [known("phone", { projects })];
    };
    // Offered, and not yet said to be there.
    const of = target({ takeMs: 5000 });
    const phone = asks(of, "phone", 1);
    const offered = of.start(job({ id: "a" }));
    expect((await phone.given)?.id).toBe("a");
    limit(other);
    expect(of.limited("phone")).toEqual([]);
    expect(of.bundle("phone", "a")).toBeUndefined();
    expect(of.report("phone", "a", { at: 0, log: nothing })).toMatchObject({ stop: true });
    // It waits for one that may, and goes there.
    limit(null);
    machines.push(known("nas"));
    machines[0] = known("phone", { projects: other });
    const nas = asks(of, "nas", 1);
    of.limited("phone");
    expect((await nas.given)?.id).toBe("a");
    expect(of.bundle("nas", "a")).toEndWith("job.bundle");
    expect(await offered).toMatchObject({ remote: { id: "nas" } });

    // Said to be there, its commit not asked for yet: lost, and the commit isn't given.
    limit(null);
    const next = target();
    const given = asks(next, "phone", 1);
    const taken = next.start(job({ id: "b" }));
    expect((await given.given)?.id).toBe("b");
    asks(next, "phone", 1, ["b"]);
    await taken;
    limit(other);
    // The check where it is sent stands alone, too.
    expect(next.bundle("phone", "b")).toBeUndefined();
    expect(next.limited("phone")).toEqual([]);
    expect(await next.status(job({ id: "b" }))).toEqual({ state: "lost", exitCode: null });
    expect(next.bundle("phone", "b")).toBeUndefined();

    // Sent: it goes on to its end, and may be asked for again (an answer lost).
    limit(null);
    const last = target();
    const has = asks(last, "phone", 1);
    const sent = last.start(job({ id: "c" }));
    await has.given;
    expect(last.bundle("phone", "c")).toEndWith("job.bundle");
    await sent;
    limit(other);
    expect(last.limited("phone")).toEqual([{ project: "web", name: "ci/check" }]);
    expect(last.bundle("phone", "c")).toEndWith("job.bundle");
    expect(last.report("phone", "c", { at: 0, log: nothing, ended: { exitCode: 1 } })).toMatchObject({ ended: true });
    expect(await last.status(job({ id: "c" }))).toMatchObject({ state: "failed" });
    expect(last.limited("phone")).toEqual([]);
  });

  it("gives a paused machine no job: one on its way waits again, and one that it took goes on", async () => {
    const rests = (paused: boolean) => {
      machines = [known("phone", { paused, slots: 2 })];
    };
    rests(false);
    const of = target({ takeMs: 5000, noTakerMs: 5000 });
    const phone = asks(of, "phone", 2);
    const took = of.start(job({ id: "a" }));
    expect((await phone.given)?.id).toBe("a");
    // Said to be there; its commit isn't asked for yet.
    const second = asks(of, "phone", 1, ["a"]);
    await took;
    const offered = of.start(job({ id: "b" }));
    expect((await second.given)?.id).toBe("b");
    rests(true);
    expect(of.limited("phone")).toEqual([]);
    await expect(offered).rejects.toThrow(NotNow);
    expect(of.report("phone", "b", { at: 0, log: nothing })).toMatchObject({ stop: true });
    expect(of.jobsOf("phone").map(({ id }) => id)).toEqual(["a"]);
    expect(of.bundle("phone", "a")).toEndWith("job.bundle");
    // It is no reason to refuse a job, which waits for it by name.
    asks(of, "phone", 1, ["a"]);
    expect(of.hasRoom(job({ id: "c" }), [])).toBe(false);
    expect([of.fits(job()), of.refuses(job()), of.able(job())]).toEqual([true, undefined, ["phone"]]);
    expect([of.awaits(job()), of.paused()]).toEqual([["phone"], ["phone"]]);
    // One that is there and doesn't rest is waited for as ever, with nothing said.
    machines.push(known("nas"));
    expect([of.awaits(job()), of.paused()]).toEqual([[], ["phone"]]);
    rests(false);
    expect([of.awaits(job()), of.paused(), of.hasRoom(job({ id: "c" }), [])]).toEqual([[], [], true]);
    expect(of.report("phone", "a", { at: 0, log: nothing, ended: { exitCode: 0 } })).toMatchObject({ ended: true });
    expect(of.jobsOf("phone")).toEqual([]);
  });

  it("ends a start at once when a pause leaves no machine for it, and looks for one a while otherwise", async () => {
    const clock = { now: Date.now, noTakerMs: 50 };
    machines = [known("phone", { paused: true }), known("nas", { projects: [] })];
    await expect(target(clock).start(job())).rejects.toThrow("the machines that could run it are paused");
    // Another that could have it is there and full: it waits for either of them in the queue.
    machines = [known("phone", { paused: true }), known("nas")];
    const full = target({ now: Date.now, noTakerMs: 60_000 });
    asks(full, "nas", 0);
    await expect(full.start(job())).rejects.toThrow(NotNow);
    machines = [known("phone", { paused: true, projects: [] }), known("nas")];
    await expect(target(clock).start(job())).rejects.toThrow("no machine with room for it took it");
    // One that it was offered to may have it, whose answer was lost: it isn't started again for another's pause.
    machines = [known("phone"), known("nas", { paused: true })];
    const of = target({ ...clock, takeMs: 5 });
    const phone = asks(of, "phone", 1);
    const start = of.start(job());
    expect((await phone.given)?.id).toBe("j1");
    asks(of, "phone", 0);
    machines = [known("phone", { connected: false }), known("nas", { paused: true })];
    await expect(start).rejects.toThrow("no machine with room for it took it");
  });

  it("uses no more of a machine's slots than its user says", () => {
    machines = [known("phone", { slots: 4, most: 2 })];
    const of = target();
    asks(of, "phone", 4);
    const small = (id: string) => job({ id });
    expect(of.mostSlots).toBe(2);
    expect([2, 3].map((weight) => of.fits(job({ weight })))).toEqual([true, false]);
    expect(of.hasRoom(small("2"), [small("1")])).toBe(true);
    expect(of.hasRoom(small("3"), [small("1"), small("2")])).toBe(false);
    machines = [known("phone", { slots: 4 })];
    expect(of.mostSlots).toBe(4);
    expect(of.hasRoom(small("3"), [small("1"), small("2")])).toBe(true);
    // Its own jobs leave it less than that; and it has no more for a number over its slots.
    machines = [known("phone", { slots: 4, most: 9 })];
    expect(of.mostSlots).toBe(4);
    asks(of, "phone", 1);
    expect(of.hasRoom(small("2"), [small("1")])).toBe(false);
  });

  it("keeps a log as it comes, each part once, and no more than a log's most", async () => {
    const log = join(root, "j1.log");
    const of = target();
    asks(of, "phone", 1);
    const started = of.start(job({ log }));
    await until("it to be offered", () => of.bundle("phone", "j1"));
    await started;
    const send = (at: number, text: string | Uint8Array) => of.report("phone", "j1", { at, log: Buffer.from(text) });
    expect(send(0, "one\n")).toEqual({ received: 4, stop: false, ended: false });
    // Sent again: its answer was lost.
    expect(send(0, "one\n")).toEqual({ received: 4, stop: false, ended: false });
    expect(send(4, "two\n").received).toBe(8);
    expect(readFileSync(log, "utf8")).toBe("one\ntwo\n");
    await of.cancel(job());
    expect(send(8, new Uint8Array(LOG_CAP)).stop).toBe(true);
    expect(readFileSync(log).length).toBe(LOG_CAP);
    send(8 + LOG_CAP, "over");
    expect(readFileSync(log).length).toBe(LOG_CAP);
    // A log that can't be written costs the log only.
    const said: string[] = [];
    const other = target({ say: (line) => said.push(line) });
    asks(other, "phone", 1);
    const another = other.start(job({ log: join(root, "no", "log") }));
    await until("it to be offered", () => other.bundle("phone", "j1"));
    await another;
    expect(other.report("phone", "j1", { at: 0, log: Buffer.from("x") }).received).toBe(1);
    expect(said[0]).toStartWith("couldn't keep a job's log: ");
  });

  it("loses a job whose machine is silent for 12 minutes, counting none of those it slept itself", async () => {
    const log = join(root, "j1.log");
    const of = target();
    asks(of, "phone", 1);
    const started = of.start(job({ log }));
    await until("it to be offered", () => of.bundle("phone", "j1"));
    await started;
    const look = (minutes: number) => {
      now += minutes * 60_000;
      return of.status(job());
    };
    // Asleep for an hour: one look.
    expect((await look(60)).state).toBe("running");
    for (let i = 0; i < 45; i++) expect((await look(0.25)).state).toBe("running");
    // Heard, between two looks: it starts again from there.
    now += 15_000;
    of.report("phone", "j1", { at: 0, log: nothing });
    for (let i = 0; i < 47; i++) expect((await look(0.25)).state).toBe("running");
    expect(await look(0.25)).toEqual({ state: "lost", exitCode: null });
    expect(readFileSync(log, "utf8")).toContain("`phone` wasn't heard from for 12 minutes: the job is lost");
    expect(of.report("phone", "j1", { at: 0, log: nothing })).toMatchObject({ stop: true, ended: true });
  });

  it("loses a job its machine doesn't have any more, or that was on a machine removed", async () => {
    const of = target();
    const take = async (id: string) => {
      asks(of, "phone", 1);
      const started = of.start(job({ id }));
      await until("it to be offered", () => of.bundle("phone", id));
      await started;
    };
    await take("j1");
    await of.next("phone", { free: 1, jobs: [] }, undefined);
    expect(await of.status(job())).toEqual({ state: "lost", exitCode: null });
    of.kept(job());
    await take("j2");
    of.removed("phone");
    expect(await of.status(job({ id: "j2" }))).toEqual({ state: "lost", exitCode: null });
    expect(ended).toEqual(["j1", "j2"]);
    // Its name, given again, is another machine's.
    expect(of.report("phone", "j2", { at: 0, log: nothing })).toMatchObject({ stop: true });
    // Removed before it took it: it isn't its any more.
    const ask = asks(of, "phone", 1);
    const started = of.start(job({ id: "j3" }));
    await ask.given;
    of.removed("phone");
    expect(of.bundle("phone", "j3")).toBeUndefined();
    machines = [];
    await expect(Promise.race([started, Bun.sleep(100).then(() => "waits")])).resolves.toBe("waits");
    await of.abandon(job({ id: "j3" }));
    started.catch(() => {});
    now += 1_000_000;
  });

  it("takes only what a runner would say", () => {
    for (const body of [{}, { free: 1 }, { free: "1", jobs: [] }, { free: 1, jobs: [1] }])
      expect(typeof parseAsk(body)).toBe("string");
    expect(parseAsk({ free: -1, jobs: ["a"] })).toEqual({ free: -1, jobs: ["a"] } satisfies Ask);
    // A job said twice is no more room.
    expect(parseAsk({ free: 0, jobs: ["a", "a", "b"] })).toEqual({ free: 0, jobs: ["a", "b"] } satisfies Ask);
    const report = { at: 0, log: "" };
    const wrong: Record<string, unknown>[] = [
      {},
      { at: -1, log: "" },
      { at: 0 },
      { ...report, ended: {} },
      { ...report, ended: { exitCode: 0, result: "success" } },
      { ...report, ended: { exitCode: null, state: "passed" } },
    ];
    for (const body of wrong) expect(typeof parseReport(body)).toBe("string");
    const end = { exitCode: null, state: "lost" };
    expect(parseReport({ ...report, log: "aGk=", ended: end })).toEqual({
      at: 0,
      log: Buffer.from("hi"),
      ended: end,
    } as never);
  });
});

describe("a job's settings for `machine`", () => {
  it("allow no sudo unless they say so: the machine is someone's", () => {
    const sudo = (target: string, defaults = {}) =>
      jobRouting({ ...NO_SETTINGS.routing, defaults }, "ci/check", target).sudo;
    expect([sudo("local"), sudo("machine"), sudo("boat")]).toEqual([false, false, true]);
    expect(sudo("machine", { on: { machine: { sudo: true } } })).toBe(true);
  });

  it("are skipped where no other machine may connect, while another target remains", () => {
    expect(noTargetHere("ci/check", ["machine", "local"], ["local"])).toBeUndefined();
    expect(noTargetHere("ci/check", ["machine"], ["local"])).toBe(
      "ci/check: none of its targets is on this machine: `machine` is on once this machine listens for others (`towerline config set listen`); there are: local",
    );
    const both = noTargetHere("ci/check", ["machine", "boat"], ["local"]);
    expect(both).toContain("`boat` isn't turned on here (");
    expect(both).toContain("; `machine` is on once this machine listens for others");
  });
});

describe("a job for `local` whose commit isn't pushed", () => {
  it("stays on this machine, unless its push goes with it, or nowhere else will do", () => {
    const both = ["local", "machine", "boat"];
    const at = (asked: string[], sent: boolean, report: boolean, background: boolean, places = both) =>
      placesSent(places, asked, sent, { report }, background).includes("machine");
    expect(at(["local", "boat"], true, false, true)).toBe(true);
    expect(at(["local", "boat"], false, true, true)).toBe(true);
    expect(at(["local", "boat"], false, false, true)).toBe(false);
    expect(at(["local", "boat"], false, true, false)).toBe(false);
    // Its settings ask for the others by name, or only they run it: it is theirs to wait for its commit, or refuse it.
    expect(at(["local", "boat", "machine"], false, false, true)).toBe(true);
    expect(at(["local"], false, false, true, ["machine"])).toBe(true);
  });
});

describe("a listed job whose labels this machine doesn't have", () => {
  it("goes to a machine that has them and runs its system, or to a cloud, and is said to run nowhere otherwise", () => {
    const known = [
      { name: "local", labels: [] },
      {
        name: "machine",
        machines: [
          { system: "macos", labels: [] },
          { system: "linux", labels: ["gpu"] },
        ],
      },
    ];
    const places = ["local", "machine"];
    const of = { key: "checks/ui", labels: ["gpu"], run: "true" };
    expect(labelledPlaces(of, places, known)).toEqual(["machine"]);
    expect(labelledPlaces({ ...of, runsOn: ["linux"] }, places, known)).toEqual(["machine"]);
    expect(labelledPlaces({ ...of, runsOn: ["macos"] }, places, known)).toStartWith(
      "checks/ui: no machine of yours that can run it has the label `gpu` (",
    );
    // In a container any of them is Linux.
    expect(labelledPlaces({ ...of, runsOn: ["macos"], container: "node" }, places, known)).toEqual(["machine"]);
    expect(labelledPlaces({ ...of, labels: ["db"] }, [...places, "github"], known)).toEqual(["github"]);
    // An agent from before labels doesn't say: its run does.
    expect(labelledPlaces(of, places, [{ name: "local" }, { name: "machine" }])).toEqual(places);
  });
});

describe("a command of the settings", () => {
  const job: JobRequest = {
    project: "web",
    name: "checks/lint",
    command: ["sh", "-c", "true"],
    weight: 1,
    targets: ["local"],
    commit: COMMIT,
    repo: "https://example.com/web.git",
    steps: { spec: { command: "checks/lint" }, runsOn: ["linux", "x64"], pushed: true, command: true },
  };
  it("is said to be one by its recipe, or the agent refuses it: a provider's machines would run it", () => {
    const { command: _, ...workflow } = job.steps as Steps;
    expect(parseRequest(job)).toMatchObject({ steps: { command: true } });
    expect(parseRequest({ ...job, steps: workflow })).toContain("`steps` is");
    expect(parseRequest({ ...job, steps: { ...workflow, spec: { job: "check" }, command: true } })).toContain(
      "`steps` is",
    );
  });

  it("goes to the user's machines only, and to one that runs what it names", () => {
    const boat = { name: "boat", runsJobs: true } as never;
    expect(whyNot(boat, job)).toContain("it runs workflow jobs only");
    const about = { version: VERSION, system: "linux", slots: 1 };
    const of = (...archs: string[]) => {
      const role = { router: false, runner: true };
      const views = archs.map((arch) => viewOf(arch, role, { connected: true, seenAt: 1 }, { ...about, arch }));
      return new MachineTarget({
        machines: () => views,
        listening: () => ({ on: true }),
        commits: {} as Commits,
        version: VERSION,
      });
    };
    expect(whyNot(of("arm64", "x64"), job)).toBeUndefined();
    expect(of("arm64", "x64").fits(job)).toBe(true);
    expect(of("arm64").fits(job)).toBe(false);
    expect(invalid({ ...job, targets: ["machine"] }, [of("arm64")])).toBe(
      "another of your machines can't take it: none of them runs linux, x64",
    );
    expect(whyNot(of(), job)).toContain("no machine was added");
  });
});

describe("a job that asks for a container", () => {
  const container = { image: "node:24" };
  const role = { router: false, runner: true };
  const view = (name: string, about: Partial<About> = {}, connected = true) =>
    viewOf(
      name,
      role,
      { connected, seenAt: 1 },
      { version: VERSION, system: "macos", arch: "arm64", slots: 2, ...about },
    );
  const of = (...views: MachineView[]) =>
    new MachineTarget({
      machines: () => views,
      listening: () => ({ on: true }),
      commits: {} as Commits,
      version: VERSION,
    });
  const job = (runsOn: string[], more: Partial<Steps> = {}): Job =>
    ({
      id: "j",
      weight: 1,
      commit: "a".repeat(40),
      repo: "https://example.com/acme/web.git",
      steps: { spec: {}, runsOn, pushed: true, container, ...more },
    }) as unknown as Job;

  it("goes only to a machine that can make one, which runs Linux whatever it is itself", () => {
    const able = view("mac", { containers: true });
    const not = view("linux", { system: "linux" });
    expect(of(able).fits(job(["ubuntu-latest"]))).toBe(true);
    expect(of(able).fits(job(["ubuntu-24.04-arm"]))).toBe(true);
    expect(of(able).fits(job(["linux"], { command: true }))).toBe(true);
    // A command that may run on macOS too has Linux there: that is what its container is.
    expect(of(able).fits(job(["macos", "linux"], { command: true }))).toBe(true);
    for (const labels of [["macos-latest"], ["ubuntu-latest", "x64"]]) expect(of(able).fits(job(labels))).toBe(false);
    expect(of(not).fits(job(["ubuntu-latest"]))).toBe(false);
    expect(of(not).refuses(job(["ubuntu-latest"]))).toBe("none of them can make the container it needs");
    // One that can, for another processor: its engine isn't what is missing.
    expect(of(able, not).refuses(job(["linux", "x64"]))).toBe("none of them runs linux, x64 in a container");
    expect(of(not, able).refuses(job(["ubuntu-latest"]))).toBeUndefined();
    // One that can may not run its project, and one that may can't: the system isn't what is missing.
    const kept = { ...view("mac", { containers: true }), projects: ["https://example.com/acme/api.git"] };
    expect(of(not, kept).refuses(job(["ubuntu-latest"]))).toBe(
      "none of those that can make the container it needs may run example.com/acme/web (`towerline machines limit` changes that)",
    );
    // And one with none goes by the machine's own system, as ever.
    const { container: _, ...plain } = job(["ubuntu-latest"]).steps as Steps;
    expect(of(able).fits({ ...job([]), steps: plain })).toBe(false);
    expect(of(not).fits({ ...job([]), steps: plain })).toBe(true);
  });

  it("is said to be possible while such a machine is connected", () => {
    expect(of(view("a", { containers: true })).containers).toBe(true);
    expect(of(view("a", { containers: true }, false)).containers).toBe(false);
    expect(of(view("a")).containers).toBe(false);
    const web = "https://example.com/acme/web.git";
    expect(of(view("a", { containers: true })).forRepository(web)).toMatchObject({ containers: true });
  });

  it("is said by a machine that can, and by no other", () => {
    const about = aboutNow({ slots: 1, containers: true });
    expect(parseAbout(about)).toMatchObject({ containers: true });
    expect(parseAbout({ ...about, containers: "yes" })).not.toHaveProperty("containers");
    expect(aboutNow({ slots: 1 })).not.toHaveProperty("containers");
    expect(viewOf("new", role, { connected: false, seenAt: null }, null).containers).toBeNull();
  });
});

describe("two machines", () => {
  let agents: Agent[];
  let errors: typeof console.error;
  beforeEach(() => {
    agents = [];
    errors = console.error;
    console.error = () => {};
  });
  afterEach(async () => {
    await Promise.all(agents.map((agent) => agent.stop()));
    console.error = errors;
  });

  const home = (name: string) => join(root, name);
  /** The environment a runner's agent has: only the first two names are a job's to see. */
  const { PATH, HOME, GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM } = process.env;
  const env = { PATH, HOME, GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM, CI_BOAT_KEY: "k3y", MY_SECRET: "s3cret" };
  function machine(name: string, more: Partial<AgentOptions> = {}): Agent {
    const agent = startAgent({
      dir: home(name),
      network: { name, holdMs: 1000, retryMs: 10, listenAgainMs: 20 },
      followMs: 50,
      checkMs: 10,
      self: [process.execPath, MAIN],
      env,
      workerTimes: { reportMs: 30 },
      ...more,
    });
    agents.push(agent);
    return agent;
  }
  const post = async (name: string, path: string, body: unknown) => {
    const res = await new AgentClient(paths(home(name)).socket).request("POST", path, body);
    if (!res.ok) throw new Error(await res.text());
    return res.json();
  };
  let address: string;
  let code: string;
  /** A router with no slots of its own, and a code for a machine called `phone`. */
  async function router(more: Partial<AgentOptions> = {}): Promise<Agent> {
    const agent = machine("mac", more);
    const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    address = `127.0.0.1:${free.port}`;
    await free.stop(true);
    await post("mac", "/v1/config", { listen: address });
    code = ((await post("mac", "/v1/machines", { name: "phone" })) as { code: string }).code;
    return agent;
  }
  async function runner(more: Partial<AgentOptions> = {}): Promise<Agent> {
    const agent = machine("phone", more);
    await post("phone", "/v1/config", { router: code });
    return agent;
  }
  /** A repository whose workflow `ci` has a job `check` with this step, and its commit. */
  function repository(run: string, more = ""): { repo: string; commit: string } {
    const repo = join(root, "repo");
    mkdirSync(join(repo, ".towerline", "workflows"), { recursive: true });
    const script = run.replaceAll("\n", "\n          ");
    writeFileSync(
      join(repo, ".towerline", "workflows", "ci.yml"),
      `on: push\njobs:\n  check:\n    runs-on: self-hosted\n    outputs:\n      said: \${{ steps.say.outputs.said }}\n${more}    steps:\n      - uses: actions/checkout@v4\n      - id: say\n        run: |\n          ${script}\n`,
    );
    const git = (...args: string[]) => {
      const who = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
      const { stdout, exitCode } = Bun.spawnSync(["git", ...who, ...args], { cwd: repo, env: process.env });
      if (exitCode !== 0) throw new Error(`git ${args.join(" ")}`);
      return stdout.toString().trim();
    };
    git("init", "-q", "-b", "main");
    git("add", ".");
    git("commit", "-q", "-m", "one");
    return { repo, commit: git("rev-parse", "HEAD") };
  }
  const request = (of: { repo: string; commit: string }, more: Partial<JobRequest> = {}): JobRequest => ({
    project: "web",
    name: "ci/check",
    command: ["towerline", "steps", "spec.json"],
    weight: 1,
    targets: ["machine"],
    commit: of.commit,
    repo: of.repo,
    branch: "main",
    steps: {
      spec: {
        file: ".towerline/workflows/ci.yml",
        job: "check",
        entry: {},
        needs: {},
        github: {},
        inputs: {},
        strategy: { "fail-fast": true, "job-index": 0, "job-total": 1, "max-parallel": 1 },
      },
      runsOn: ["self-hosted"],
      pushed: true,
    },
    ...more,
  });
  /** A job queued on an agent: its events, and the end it waits for. */
  function queued(agent: Agent, of: JobRequest) {
    const events: Event[] = [];
    const { promise, resolve } = Promise.withResolvers<Extract<Event, { event: "ended" | "canceled" }>>();
    const { id } = agent.queue.submit(of, (event) => {
      events.push(event);
      if (event.event === "ended" || event.event === "canceled") resolve(event);
    });
    const log = () => {
      const path = agent.queue.get(id)?.log;
      return path && existsSync(path) ? readFileSync(path, "utf8") : "";
    };
    return { id, events, ended: promise, log };
  }
  const left = (name: string) => {
    const { runs } = paths(home(name));
    return existsSync(runs) ? readdirSync(runs) : [];
  };
  /** What `agent` knows of a machine. */
  const its = async (agent: Agent, name: string): Promise<Partial<MachineView>> => {
    const res = await new AgentClient(agent.socket).request("GET", "/v1/machines");
    return ((await res.json()) as { machines: MachineView[] }).machines.find((m) => m.name === name) ?? {};
  };
  const connected = (agent: Agent) =>
    until("the runner to have room", () => agent.queue.targets().find((t) => t.name === "machine")?.systems);

  it("run a job on the other, from its commit alone, with its log as it goes and nothing left behind", async () => {
    const go = join(root, "go");
    const of = repository(
      [
        'echo "target $TOWERLINE_TARGET in $PWD"',
        'echo "said=$(git log --format=%s -1) on $(git branch -r --list)" >> "$GITHUB_OUTPUT"',
        `env | sed 's/=.*//' | sort | tr '\\n' ' '`,
        'echo "path $PATH"',
        "sleep 600 &",
        'echo "left $!"',
        `until [ -e '${go}' ]; do sleep 0.02; done`,
        // More than one report takes.
        "head -c 400000 /dev/zero | tr '\\0' x; echo; echo the end",
      ].join("\n"),
    );
    const mac = await router();
    const phone = await runner();
    await connected(mac);
    const { ended, log, events, id } = queued(mac, request(of));
    // Its log is there while it runs, and both machines say what runs.
    const pid = Number((await until("its log to come", () => /left (\d+)\n/.exec(log()) ?? undefined))[1]);
    expect(mac.queue.get(id)).toMatchObject({ state: "running", target: "machine", remote: { id: "phone" } });
    expect(phone.queue.list("running")).toMatchObject([{ project: "web", name: "ci/check", target: "local" }]);
    expect(left("phone")).toHaveLength(1);
    writeFileSync(go, "");
    expect(await ended).toMatchObject({
      event: "ended",
      job: { state: "passed", exitCode: 0 },
      result: { result: "success", outputs: { said: "one on   origin/main" } },
    });
    expect(events.find((e) => e.event === "started")).toMatchObject({ remote: true });
    const text = log();
    expect(text).toContain("towerline: it runs on phone\n");
    expect(text).toContain(`towerline: on phone, ${process.platform} ${process.arch}, commit ${of.commit}\n`);
    expect(text).toMatch(/target machine in \/.*\/runs\/[^/]+\/job\n/);
    expect(text.match(/x{400000}\nthe end\n/)).not.toBeNull();
    // Homebrew's folders too: launchd starts an agent without them.
    expect(text).toMatch(/path .*\/opt\/homebrew\/bin/);
    // Once, whole: nothing sent twice.
    expect(text.split("the end\n")).toHaveLength(2);
    // None of what its agent was started with but the few names an agent is given.
    expect(text).not.toContain("MY_SECRET");
    expect(text).not.toContain("CI_BOAT_KEY");
    await until("its folder to be gone", () => left("phone").length === 0);
    await until("what it left running to be gone", () => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });
    expect(phone.queue.recent(1)).toMatchObject([{ name: "ci/check", state: "passed", exitCode: 0 }]);
  });

  it("keep a job's files where it ran, and say so in its log", async () => {
    const of = repository("echo report > report.html; exit 3");
    const file = join(of.repo, ".towerline", "workflows", "ci.yml");
    const upload =
      "      - uses: actions/upload-artifact@v7\n        if: failure()\n        with: { path: report.html }\n";
    writeFileSync(file, `${readFileSync(file, "utf8")}${upload}`);
    const who = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
    Bun.spawnSync(["git", ...who, "commit", "-qam", "two"], { cwd: of.repo, env: process.env });
    const commit = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: of.repo, env: process.env })
      .stdout.toString()
      .trim();
    const mac = await router();
    const phone = await runner();
    await connected(mac);
    const { ended, log, id } = queued(mac, request({ repo: of.repo, commit }));
    expect(await ended).toMatchObject({ job: { state: "failed", exitCode: 3 } });
    const there = phone.queue.recent(1)[0]?.id as string;
    expect(log()).toContain(
      `towerline: kept 1 file, 7 B on phone, not here: \`towerline files ${there}\` there says where\n`,
    );
    const files = async (name: string, job: string) => {
      const said = { out: "", err: "" };
      const sys = { ...realSystem(), env: { ...env, TOWERLINE_HOME: home(name) } };
      await cli(["files", job], { out: (text) => (said.out += text), err: (text) => (said.err += text) }, sys);
      return said;
    };
    const folder = join(paths(home("phone")).files, there);
    expect((await files("phone", there)).out).toBe(`${folder}\n  7 B  artifact/report.html\n`);
    expect(await files("mac", id)).toEqual({
      out: "",
      err: `towerline files: job \`${id}\` has none here: those of a job that ran on phone stay there, and its log says so\n`,
    });
  });

  it("run a job in a container when it asks for one, on a machine that can make it", async () => {
    const bin = fakeEngines(root);
    let why: string | undefined = "Docker doesn't run";
    const mac = await router();
    const phone = await runner({
      env: { ...env, PATH: `${bin}:${env.PATH}`, [LINUX_VAR]: MAIN },
      canContain: async () => why,
      sweepMs: 10,
    });
    await post("phone", "/v1/config", { slots: 2 });
    const of = repository(
      [
        'echo "said=$TOWERLINE_TARGET$TOWERLINE_CONTAINER" >> "$GITHUB_OUTPUT"; echo "[$MY_SECRET]"',
        // Where its commit came from is a path of that machine, and git's log names its user.
        'echo "told [$(grep -rl job.bundle .git; ls .git | grep logs)]"',
      ].join("\n"),
    );
    const { steps, ...rest } = request(of);
    const asks = { ...rest, steps: { ...(steps as Steps), container: { image: "node:24" } } };
    const able = () => mac.queue.targets().find((t) => t.name === "machine")?.containers === true;
    await connected(mac);
    expect(able()).toBe(false);
    // It can't now: refused, and nothing ran there.
    await expect(post("mac", "/v1/jobs", asks)).rejects.toThrow("none of them can make the container it needs");
    // Its status there says what it told its router, whatever engine the shell that asks would find.
    const status = async () => {
      let out = "";
      const sys = { ...realSystem(), env: { ...env, PATH: "/nowhere", TOWERLINE_HOME: home("phone") } };
      await cli(["agent", "status"], { out: (text) => (out += text), err: () => {} }, sys);
      return /^containers: .*$/m.exec(out)?.[0];
    };
    expect(await status()).toBe("containers: Docker doesn't run");
    why = undefined;
    await until("it to say it can", able);
    expect(await status()).toBe("containers: yes, for the jobs that ask for one");
    const { ended, log } = queued(mac, asks);
    expect(await ended).toMatchObject({
      job: { state: "passed", exitCode: 0 },
      result: { outputs: { said: "machine1" } },
    });
    expect(log()).toContain("in a container of node:24 (");
    expect(log()).toContain("\n[]\ntold []\n");
    // Half of a machine with two slots.
    const [, cpus] = /--cpus (\d+)/.exec(readFileSync(join(root, "asked"), "utf8")) as unknown as [string, string];
    expect(Number(cpus)).toBe(Math.max(1, Math.floor(cores().length / 2)));
    expect(readdirSync(paths(home("phone")).containers)).toEqual(["images"]);
    expect(phone.queue.recent(1)).toMatchObject([{ name: "ci/check", state: "passed" }]);
    // It stops running: no such job is given to it again.
    why = "gone";
    await until("it to say it can't", () => !able());
  });

  it("say as they join whether they can make a container, not at their next look", async () => {
    const mac = await router();
    // Though it still removes what killed runs left, which may take long.
    let sweeps = 0;
    const sweepContainers = () => {
      sweeps++;
      return new Promise<void>(() => {});
    };
    let looks: () => Promise<string | undefined> = async () => undefined;
    machine("phone", { canContain: () => looks(), sweepMs: 3600_000, sweepContainers });
    await until("its first look to be over", () => sweeps === 1);
    await post("phone", "/v1/config", { router: code });
    await until("it to say so", () => mac.queue.targets().find((t) => t.name === "machine")?.containers);
    const said = async () => {
      const res = await new AgentClient(paths(home("phone")).socket).request("GET", "/v1/machines");
      const { machines } = (await res.json()) as { machines: MachineView[] };
      return Object.fromEntries(machines.map((m) => [m.name, m.containers]));
    };
    await until("it to hear its router's name", async () => "mac" in (await said()));
    // Its router isn't said to be unable: it doesn't look.
    expect(await said()).toEqual({ mac: null, phone: true });
    // With no router, nor does it.
    await post("phone", "/v1/config", { router: null });
    expect(Object.values(await said())).toEqual([null]);
    // One that can't even look can't make any, and says why.
    looks = async () => {
      throw new Error("no more files");
    };
    const { code: again } = (await post("mac", "/v1/machines", { name: "phone2" })) as { code: string };
    await post("phone", "/v1/config", { router: again });
    await until("it to say why", async () => {
      const info = await new AgentClient(paths(home("phone")).socket).info();
      return info?.containers?.why === "no more files";
    });
  });

  it("say which router took a push, to who waits for its commit's jobs", async () => {
    await router();
    code = ((await post("mac", "/v1/machines", { name: "phone", mayPush: true })) as { code: string }).code;
    await runner();
    const commit = "a".repeat(40);
    const repo = "https://example.com/acme/web.git";
    const push = { project: "web", set: "all", commit, branch: "b", repo, report: false };
    await until("it to be taken", async () => ((await post("phone", "/v1/push", push)) as { router?: string }).router);
    const here = async (name: string, of = commit) => {
      const res = await new AgentClient(paths(home(name)).socket).request("GET", `/v1/commits/${of}`);
      const { router, fetching, jobs, runs } = (await res.json()) as CommitHere;
      return { router, fetching, jobs, runs };
    };
    const none = { router: null, fetching: false, jobs: [], runs: [] };
    expect(await here("phone")).toEqual({ ...none, router: "mac" });
    expect(await here("phone", "b".repeat(40))).toEqual(none);
    // Nor does a job its router gave it say how the commit's ended: the others are there.
    const other = "c".repeat(40);
    const job = {
      project: "web",
      name: "x",
      commit: other,
      command: ["x"],
      weight: 1,
      targets: ["local"],
      given: "old mac",
    };
    expect((agents[1] as Agent).queue.submit(job, () => {})).toMatchObject({ given: "old mac" });
    expect(await here("phone", other)).toEqual({ ...none, router: "old mac" });
    // An agent that starts again knows it still.
    await (agents[1] as Agent).stop();
    machine("phone");
    expect(await here("phone")).toEqual({ ...none, router: "mac" });
    // There it is looked for on its remote, until its jobs are queued.
    expect(await here("mac")).toEqual({ ...none, fetching: true });
  });

  it("share a project's `local` jobs: this one first, then the other, a command only when it says what it runs on", async () => {
    const other = HERE === "linux" ? "macos" : "linux";
    const arch = process.arch === "x64" ? "arm64" : "x64";
    const of = repository('echo "a workflow on $TOWERLINE_TARGET"');
    writeFileSync(
      join(of.repo, ".towerline", "towerline.yml"),
      `jobs:
  checks/any: { run: 'echo "$WHO on $TOWERLINE_TARGET"', runs-on: [macos, linux], env: { WHO: any } }
  checks/bad: { run: 'exit 7', runs-on: ${HERE} }
  checks/mine: { run: 'echo "mine on $TOWERLINE_TARGET"' }
  checks/pinned: { run: 'echo pinned', runs-on: ${HERE}, targets: [here] }
  checks/away: { run: 'true', runs-on: ${other} }
  checks/chip: { run: 'true', runs-on: [${HERE}, ${arch}] }
  checks/cloud: { run: 'true', targets: [boat] }
  checks/lost: { run: 'true', runs-on: ${HERE}, targets: [boat] }
  checks/typo: { run: 'true', runs-on: ${HERE}, targets: [machine, machien] }
  checks/heavy: { run: 'true', runs-on: ${HERE}, weight: 5 }
  checks/wide: { run: 'true', runs-on: ${HERE}, weight: 2 }
  checks/others: { run: 'true', runs-on: ${HERE}, targets: [machine] }
`,
    );
    const git = (...args: string[]) => {
      const who = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
      expect(Bun.spawnSync(["git", ...who, ...args], { cwd: of.repo, env: process.env }).exitCode).toBe(0);
    };
    git("init", "-q", "--bare", join(root, "origin.git"));
    git("add", ".");
    git("commit", "-q", "-m", "two");
    git("remote", "add", "origin", join(root, "origin.git"));
    git("push", "-q", "origin", "main");
    const mac = await router({ slots: 1 });
    const sys = {
      ...realSystem(),
      env: { ...process.env, TOWERLINE_HOME: home("mac"), TOWERLINE_JOB: "", TOWERLINE_TARGETS: "" },
      cwd: of.repo,
      self: [process.execPath, MAIN],
    };
    const towerline = async (...args: string[]) => {
      const said = { out: "", err: "" };
      const code = await cli(args, { out: (t) => (said.out += t), err: (t) => (said.err += t) }, sys);
      return { code, ...said };
    };
    // None added yet: all as if there were no such thing.
    const alone = await towerline("run", "--job", "ci/check");
    expect(alone.code).toBe(0);
    // But for what its settings are told of `here`, which one of its jobs says.
    expect(alone.err.replace(/^.* stops working in a later version .*\n/m, "")).not.toContain("machine");
    const phone = await runner({ slots: 2 });
    await connected(mac);
    expect((await towerline("run", "--job", "checks/any")).err).not.toContain("it runs on");
    const list = (await towerline("jobs")).out;
    expect(list).toMatch(/ci\/check +runs here\n/);
    expect(list).toMatch(/checks\/any +runs here · runs-on macos, linux · /);
    expect(list).toMatch(/checks\/pinned +runs here only · /);
    expect(list).toMatch(new RegExp(`checks/away +can't run here: runs on ${other}: this machine is ${HERE} `));
    expect(list).toMatch(/checks\/cloud +doesn't run here/);
    // What keeps it from running is its targets, not this machine's system.
    expect(list).toMatch(/checks\/lost +doesn't run here \(its targets don't have `local`\) · on boat · runs-on /);
    expect(list).toMatch(/checks\/others +runs elsewhere · on machine · runs-on /);
    // This machine's one slot is taken: the next go to the other, but a command that says nothing.
    const held = queued(mac, { project: "web", name: "holds", command: ["true"], weight: 1, targets: ["local"] });
    const any = await towerline("run", "--job", "checks/any");
    expect(any).toMatchObject({ code: 0, err: expect.stringContaining("towerline run: it runs on phone\n") });
    expect(any.out).toContain("any on machine\n");
    expect((await towerline("run", "--job", "checks/bad")).code).toBe(7);
    expect((await towerline("run", "--job", "checks/wide")).err).toContain("it runs on phone\n");
    const steps = await towerline("run", "--job", "ci/check");
    expect(steps).toMatchObject({ code: 0, err: expect.stringContaining("it runs on phone\n") });
    expect(steps.out).toContain("a workflow on machine\n");
    expect(phone.queue.recent(5).map((j) => j.name)).toEqual(["ci/check", "checks/wide", "checks/bad", "checks/any"]);
    // Nor does a commit that isn't pushed, in the background either: no one says it ever will be.
    git("commit", "-q", "--allow-empty", "-m", "three");
    for (const job of ["checks/any", "ci/check"]) {
      expect((await towerline("run", "--detach", "--job", job)).code).toBe(0);
      const [waiting] = await until("it to wait for this machine", () => {
        const all = mac.queue.list("queued");
        return all.length === 1 && all;
      });
      expect(waiting).toMatchObject({ name: job, targets: ["local"], background: true });
      await mac.queue.cancel((waiting as Job).id);
    }
    // One with room only there is then refused before it is queued.
    const wide = await towerline("run", "--job", "checks/wide");
    expect(wide).toMatchObject({ code: 2, err: expect.stringContaining("takes (local: 1 slots)") });
    git("push", "-q", "origin", "main");
    const waits = ["checks/mine", "checks/pinned"].map((job) => towerline("run", "--job", job));
    await until("both to wait for this machine", () => mac.queue.list("queued").length === 2);
    expect(mac.queue.list("queued").map((j) => j.targets)).toEqual([["local"], ["local"]]);
    await mac.queue.cancel(held.id);
    mac.queue.leave(held.id);
    expect((await Promise.all(waits)).map((w) => w.code)).toEqual([0, 0]);
    // What none of them runs is refused at once, and a command for a provider's machines says what to do.
    const refused = async (job: string) => {
      const { code, err } = await towerline("run", "--job", job);
      expect(code).toBe(2);
      return err;
    };
    expect(await refused("checks/away")).toContain("and no other of yours connected to it runs that");
    expect(await refused("checks/chip")).toContain(
      `another of your machines can't take it: none of them runs ${HERE}, ${arch}`,
    );
    expect(await refused("checks/typo")).toContain(
      "checks/typo: no target is called `machien` (there are: local, machine)",
    );
    // Before any job of the run is queued, not halfway through a set.
    expect(await refused("checks/heavy")).toContain(
      "its weight, 5, is more than any of its targets takes (local: 1 slots, another of your machines: 2 slots)",
    );
    expect(await refused("checks/cloud")).toContain("(`--on here` runs it here this once)");
    expect((await towerline("run", "--job", "checks/cloud", "--on", "here")).code).toBe(0);
    // It runs some twenty jobs: 30 s on a phone.
  }, 120_000);

  it("run on the other what only its settings there let run, with the entries it runs, holding no turn here", async () => {
    const of = repository("echo unused");
    const [mine, theirs] =
      process.platform === "darwin" ? ["ubuntu-latest", "macos-latest"] : ["macos-latest", "ubuntu-latest"];
    // It ends once the set's other job ran, which takes its turn on this machine.
    const wait = `until [ -e "${root}/near" ]; do sleep 0.02; done`;
    writeFileSync(
      join(of.repo, ".towerline", "workflows", "n.yml"),
      `on: push
jobs:
  away:
    runs-on: \${{ matrix.os }}
    strategy: { matrix: { os: [${mine}, ${theirs}] } }
    steps: [{id: sign, run: 'echo "\${{ secrets.KEY }}"'}, {run: ${JSON.stringify(wait)}}]
  near: { runs-on: x, steps: [{run: ${JSON.stringify(`touch "${root}/near"`)}}] }
  ui:
    runs-on: \${{ matrix.os }}
    strategy: { matrix: { os: [${mine}, ${theirs}] } }
    steps: [{run: 'true'}]
`,
    );
    const settings =
      "jobs:\n  n/away: { on: { machine: { skip: [sign] } } }\n  n/ui: { labels: [chrome] }\nsets:\n  both: [n/away, n/near]\n";
    writeFileSync(join(of.repo, ".towerline", "towerline.yml"), settings);
    const git = (...args: string[]) => {
      const who = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
      expect(Bun.spawnSync(["git", ...who, ...args], { cwd: of.repo, env: process.env }).exitCode).toBe(0);
    };
    git("init", "-q", "--bare", join(root, "origin.git"));
    git("add", ".");
    git("commit", "-q", "-m", "two");
    git("remote", "add", "origin", join(root, "origin.git"));
    git("push", "-q", "origin", "main");
    const mac = await router({ slots: 1 });
    const phone = await runner({ slots: 2 });
    await connected(mac);
    // This machine runs another system than the other: of the job's entries, only the other's can run.
    const sys = {
      ...realSystem(),
      platform: process.platform === "darwin" ? "linux" : "darwin",
      env: { ...process.env, TOWERLINE_HOME: home("mac"), TOWERLINE_JOB: "", TOWERLINE_TARGETS: "" },
      cwd: of.repo,
      self: [process.execPath, MAIN],
    } as const;
    const towerline = async (...args: string[]) => {
      const said = { out: "", err: "" };
      const code = await cli(args, { out: (t) => (said.out += t), err: (t) => (said.err += t) }, sys);
      return { code, ...said };
    };
    const why = "n/away can't run here (the secret `KEY`): it goes to machine\n";
    expect(await towerline("run", "--set", "both")).toMatchObject({ code: 0, err: expect.stringContaining(why) });
    expect(phone.queue.recent(5).map((j) => j.name)).toEqual([`n/away (${theirs})`]);
    // In the background too, whose run is a process of its own, of this machine's real system.
    const detached = await towerline("run", "--detach", "--set", "both");
    expect(detached).toMatchObject({ code: 0, err: expect.stringContaining(why) });
    await until("both to have run there", () => mac.queue.recent(9).filter((j) => j.state === "passed").length === 4);
    expect(phone.queue.recent(5).map((j) => j.name)).toEqual(Array(2).fill(`n/away (${theirs})`));
    // Here this once, it can't.
    const here = await towerline("run", "--job", "n/away", "--on", "here");
    expect(here).toMatchObject({ code: 125, err: "towerline run: n/away can't run here: the secret `KEY`\n" });
    // A label that no machine has is this machine's entry to fail for; one that only the other has, that one's to run.
    const none = await towerline("run", "--job", "n/ui");
    expect(none).toMatchObject({ code: 125, err: expect.stringContaining("has the label `chrome`") });
    await post("mac", "/v1/machines/phone/label", { labels: ["chrome"] });
    expect((await towerline("run", "--job", "n/ui")).code).toBe(0);
    expect(mac.queue.recent(2).map((j) => [j.name, j.state])).toEqual([
      [`n/ui (${theirs})`, "passed"],
      [`n/ui (${mine})`, "failed"],
    ]);
    // Kept to this machine, it is this machine's entry again, whatever the other has.
    const only = await towerline("run", "--job", "n/ui", "--on", "here");
    expect(only).toMatchObject({ code: 125, err: expect.stringContaining("has the label `chrome`") });
    expect(mac.queue.recent(1)[0]?.name).toBe(`n/ui (${mine})`);
  }, 60_000);

  it("say how it failed: its step's code, sudo refused, a commit that can't be had", async () => {
    const of = repository("exit 7");
    const mac = await router();
    await runner();
    await connected(mac);
    expect(await queued(mac, request(of)).ended).toMatchObject({ job: { state: "failed", exitCode: 7 } });
    rmSync(of.repo, { recursive: true });
    const sudo = repository("sudo true");
    const refused = queued(mac, request(sudo));
    expect(await refused.ended).toMatchObject({ job: { state: "failed", exitCode: 125 } });
    expect(refused.log()).toContain("it runs `sudo`, which Towerline doesn't on `machine` unless");
    const missing = queued(mac, request({ repo: sudo.repo, commit: "b".repeat(40) }));
    expect(await missing.ended).toMatchObject({ job: { state: "failed" }, why: expect.stringContaining("pushed to") });
  });

  it("stop a job canceled on the router, or on the runner", async () => {
    const of = repository("echo started; sleep 600");
    const mac = await router();
    const phone = await runner();
    await connected(mac);
    for (const cancel of [
      (id: string) => mac.queue.cancel(id),
      () => phone.queue.cancel((phone.queue.list("running")[0] as Job).id),
    ]) {
      const { id, ended, log } = queued(mac, request(of));
      await until("its step to start", () => log().includes("started\n"));
      await cancel(id);
      expect(await ended).toMatchObject({ job: { state: "canceled" } });
      await until("its folder to be gone", () => left("phone").length === 0);
      expect(phone.queue.recent(1)[0]?.state).toBe("canceled");
    }
  });

  it("have room again at once when the runner's upgrade is taken back", async () => {
    const of = repository("true");
    // An ask is held for longer than a test may take: only what the runner says at once is heard.
    const mac = await router({ network: { name: "mac", holdMs: 200_000, retryMs: 10, listenAgainMs: 20 } });
    const program = join(root, "towerline");
    writeFileSync(program, "old");
    let says = "9.9.9";
    const phone = await runner({ watch: { program, everyMs: 5, version: async () => says } });
    await post("phone", "/v1/config", { slots: 2 });
    await connected(mac);
    let token = "";
    const local: JobRequest = { project: "mine", name: "own", command: ["true"], weight: 1, targets: ["local"] };
    const own = phone.queue.submit(local, (event) => {
      if (event.event === "queued") token = event.token as string;
    });
    const leaving = async () => (await new AgentClient(paths(home("phone")).socket).info())?.leaving;
    writeFileSync(program, "upgraded");
    await until("the upgrade to be seen", async () => (await leaving())?.why === "upgrade");
    // What it says next to its router says too that it has no room.
    await post("phone", "/v1/config", { slots: 3 });
    await until("its router to hear so", async () => (await its(mac, "phone")).slots === 3);
    const { id, ended } = queued(mac, request(of));
    await Bun.sleep(100);
    expect(mac.queue.get(id)?.state).toBe("queued");
    says = VERSION;
    writeFileSync(program, "this version again");
    expect(await ended).toMatchObject({ job: { state: "passed" } });
    phone.queue.end(own.id, 0, token);
  });

  it("have one version again by themselves, once the runner's user said so; its router hears why not yet", async () => {
    const mac = await router();
    const bin = mkdtempSync(join(root, "bin-"));
    const program = join(bin, "towerline");
    writeFileSync(program, "old", { mode: 0o755 });
    writeFileSync(join(bin, "towerline.sh"), `#!/bin/sh\n[ "$1" = config ] || echo ${VERSION}\n`, { mode: 0o755 });
    const { stdout: archive } = Bun.spawnSync(
      [
        "sh",
        "-c",
        'cp towerline.sh "$1/towerline" && tar -czf - -C "$1" towerline',
        "sh",
        mkdtempSync(join(root, "tar-")),
      ],
      { cwd: bin },
    );
    const name = `towerline-${VERSION}-linux-x64.tar.gz`;
    let there = false;
    const fetch = async (url: string) =>
      !there
        ? new Response(null, { status: 404 })
        : new Response(
            url.endsWith(".txt")
              ? `${new Bun.CryptoHasher("sha256").update(archive).digest("hex")}  ${name}\n`
              : archive,
          );
    const phone = await runner({
      watch: { program, everyMs: 5, version: async () => "9.9.9" },
      // As if it were an older one: both are this one here.
      upgrades: { own: "0.0.1", kind: "linux-x64", everyMs: 5, retryMs: 5, fetch },
    });
    await connected(mac);
    await Bun.sleep(50);
    expect((await its(mac, "phone")).upgrade).toBeNull();
    await post("phone", "/v1/config", { upgrade: "router" });
    const why = `there is no release ${VERSION} with checksums.txt`;
    await until("its router to hear why", async () => (await its(mac, "phone")).upgrade?.why === why);
    expect(readFileSync(program, "utf8")).toBe("old");
    there = true;
    expect(await phone.left).toEqual({ restart: true });
    expect(readFileSync(program, "utf8")).toContain(VERSION);
    expect(readFileSync(join(paths(home("phone")).upgrades, "towerline-0.0.1"), "utf8")).toBe("old");
  });

  it("have the runner go to its router's version, or stay, as soon as its settings say so", async () => {
    const mac = await router();
    const program = join(root, "towerline");
    writeFileSync(program, "old", { mode: 0o755 });
    // A look every 10 minutes: only the change of the settings has it look here. The download never ends by itself.
    const fetch = (_: string, { signal }: { signal: AbortSignal }) =>
      new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    const phone = await runner({
      watch: { program, everyMs: 600_000, version: async () => "9.9.9" },
      upgrades: { own: "0.0.1", kind: "linux-x64", everyMs: 600_000, fetch },
    });
    await connected(mac);
    await until("the runner to know its router", async () => (await its(phone, "mac")).connected);
    await post("phone", "/v1/config", { upgrade: "router" });
    await until("its router to hear so", async () => (await its(mac, "phone")).upgrade?.to === VERSION);
    await post("phone", "/v1/config", { upgrade: null });
    await until("its router to hear so", async () => (await its(mac, "phone")).upgrade === null);
  });

  it("give a job its turn behind the runner's own, and cancel it there while it waits", async () => {
    const of = repository("true");
    const mac = await router();
    const phone = await runner();
    await connected(mac);
    // Its slot is its own run's: the router has no room there.
    let token = "";
    const own = phone.queue.submit(
      { project: "mine", name: "own", command: ["true"], weight: 1, targets: ["local"] },
      (event) => {
        if (event.event === "queued") token = event.token as string;
      },
    );
    await until("its own to run", () => phone.queue.get(own.id)?.state === "running");
    await until("its router to hear so", async () => (await its(mac, "phone")).used === 1);
    const { id, ended } = queued(mac, request(of));
    await Bun.sleep(100);
    expect(mac.queue.get(id)?.state).toBe("queued");
    phone.queue.end(own.id, 0, token);
    expect(await ended).toMatchObject({ job: { state: "passed" } });
  });

  it("start a job though one before it waits for a lock", async () => {
    const of = repository("true");
    const mac = await router();
    await runner();
    await connected(mac);
    let token = "";
    const local: JobRequest = { project: "web", name: "db", command: ["true"], weight: 1, targets: ["local"] };
    const holder = mac.queue.submit({ ...local, locks: ["db"] }, (event) => {
      if (event.event === "queued") token = event.token as string;
    });
    await until("the lock to be held", () => mac.queue.get(holder.id)?.state === "running");
    const first = queued(mac, request(of, { name: "first", locks: ["db"] }));
    expect(await queued(mac, request(of)).ended).toMatchObject({ job: { state: "passed" } });
    expect(mac.queue.get(first.id)?.state).toBe("queued");
    mac.queue.end(holder.id, 0, token);
    expect(await first.ended).toMatchObject({ job: { state: "passed" } });
  });

  it("lose a job when the runner stops, is removed, or is gone", async () => {
    const of = repository("echo started; sleep 600");
    const mac = await router();
    const phone = await runner();
    await connected(mac);
    const first = queued(mac, request(of));
    await until("its step to start", () => first.log().includes("started\n"));
    await phone.stop();
    agents = [mac];
    expect(await first.ended).toMatchObject({ job: { state: "lost" } });
    expect(left("phone")).toEqual([]);
    // It connects again by itself, with what an agent that ended at once left cleared.
    mkdirSync(join(paths(home("phone")).runs, "old"), { recursive: true });
    const again = machine("phone");
    expect(left("phone")).toEqual([]);
    const second = queued(mac, request(of));
    await until("its step to start", () => second.log().includes("started\n"));
    await post("mac", "/v1/machines/phone/remove", undefined);
    expect(await second.ended).toMatchObject({ job: { state: "lost" } });
    expect(second.log()).toContain("`phone` was removed: the job is lost\n");
    await until("the runner to stop it", () => left("phone").length === 0);
    expect(again.queue.recent(1)[0]?.state).toBe("canceled");
  });

  it("stop a job whose router started again, or doesn't answer for too long, or that runs too long", async () => {
    const of = repository("echo started; sleep 600");
    const mac = await router();
    const phone = await runner({ workerTimes: { reportMs: 30, aloneMs: 200, limitMs: 60_000 } });
    await connected(mac);
    const first = queued(mac, request(of));
    await until("its step to start", () => first.log().includes("started\n"));
    await mac.stop();
    agents = [phone];
    await until("the runner to stop it", () => left("phone").length === 0);
    expect(phone.queue.recent(1)[0]?.state).toBe("canceled");
    // Its router again, with the same machines.
    const next = machine("mac");
    await phone.stop();
    agents = [next];
    // Long enough for its steps to start on a slow machine: stopped before that, they say no result.
    machine("phone", { workerTimes: { reportMs: 30, limitMs: 5000 } });
    const late = queued(next, request(of));
    expect(await late.ended).toMatchObject({ job: { state: "failed" }, result: { result: "failure" } });
    expect(late.log()).toContain("its limit: stopped\n");
  });

  it("give no job to a machine whose disk is nearly full without saying why", async () => {
    const of = repository("true");
    const mac = await router();
    await runner({ workerTimes: { reportMs: 30, freeBytes: () => 1024 ** 2 } });
    await connected(mac);
    const { ended, log } = queued(mac, request(of));
    expect(await ended).toMatchObject({ job: { state: "failed", exitCode: null } });
    expect(log()).toContain("it couldn't run on phone: its disk is nearly full (1 MB free");
  });

  it("go on with a job while its machine is renamed, and the next one runs under the new name", async () => {
    const go = join(root, "go");
    const of = repository(`echo started; until [ -e '${go}' ]; do sleep 0.02; done; echo the end`);
    const mac = await router();
    await runner();
    await connected(mac);
    const first = queued(mac, request(of));
    await until("its step to start", () => first.log().includes("started\n"));
    await post("mac", "/v1/machines/phone/rename", { name: "pixel" });
    // Reports, under a key it had before.
    await Bun.sleep(200);
    expect(mac.queue.get(first.id)?.state).toBe("running");
    writeFileSync(go, "");
    expect(await first.ended).toMatchObject({ job: { state: "passed", remote: { id: "phone" } } });
    expect(first.log()).toContain("the end\n");
    const next = queued(mac, request(of));
    expect(await next.ended).toMatchObject({ job: { state: "passed", remote: { id: "pixel" } } });
    expect(next.log()).toContain("towerline: on pixel, ");
    // What ran keeps the name it ran under.
    expect(mac.queue.get(first.id)?.remote).toMatchObject({ id: "phone" });
  });

  it("have the labels their router's user gave them, each told its own at once, and none they say themselves", async () => {
    // An ask is held for longer than a test may take: only what the router says at once is heard.
    const mac = await router({ network: { name: "mac", holdMs: 200_000, retryMs: 10, listenAgainMs: 20 } });
    const phone = await runner();
    await connected(mac);
    const said = async (args: string[], on = "mac") => {
      const out = { out: "", err: "" };
      const env = { ...process.env, TOWERLINE_HOME: home(on), TOWERLINE_JOB: "", TOWERLINE_TARGETS: "" };
      const sys = { ...realSystem(), env, self: [process.execPath, MAIN], terminal: () => false };
      const code = await cli(["machines", ...args], { out: (t) => (out.out += t), err: (t) => (out.err += t) }, sys);
      return { code, ...out };
    };
    const has = async (agent: Agent, name: string) => (await its(agent, name)).labels;
    expect((await said([])).out).not.toContain("LABELS");
    expect([await has(mac, "mac"), await has(mac, "phone")]).toEqual([[], []]);
    expect(await said(["label", "PHONE", "gpu", "chrome", "gpu"])).toEqual({
      code: 0,
      out: "",
      err: "✓ phone has chrome, gpu now (before: no label)\n",
    });
    // It hears them with the ask it holds, and knows them while its router is away: of the router's, nothing.
    await until("the runner to hear its labels", async () => (await has(phone, "phone"))?.length === 2);
    expect(await has(phone, "mac")).toBeNull();
    const { labels, ...rest } = JSON.parse(readFileSync(paths(home("phone")).router, "utf8"));
    expect(labels).toEqual(["chrome", "gpu"]);
    // Labels that can't be read aren't known: they are no reason to have no router.
    const file = join(root, "router.json");
    for (const wrong of ["chrome", ["macos"], [1]]) {
      writeFileSync(file, JSON.stringify({ ...rest, labels: wrong }));
      expect(readRouter(file)).toEqual(rest);
    }
    // This one's are a setting of its own.
    expect((await said(["label", "mac", "cloudflare"])).err).toBe("✓ mac has cloudflare now (before: no label)\n");
    expect(JSON.parse(readFileSync(paths(home("mac")).config, "utf8")).labels).toEqual(["cloudflare"]);
    expect((await said([])).out).toMatch(
      /^NAME +STATUS +SLOTS +LABELS +NOW\nmac \(here\) +router +\S.* +cloudflare +idle\nphone +connected .* chrome, gpu +idle\n$/,
    );
    expect((await said(["label", "mac", "cloudflare"])).err).toBe("✓ mac has cloudflare now (as before)\n");
    expect((await said(["label", "mac", "--off"])).err).toBe("✓ mac has no label now (before: cloudflare)\n");
    expect(JSON.parse(readFileSync(paths(home("mac")).config, "utf8")).labels).toBeUndefined();
    expect((await said(["label", "phone", "--off"])).code).toBe(0);
    await until("the runner to hear it has none", async () => (await has(phone, "phone"))?.length === 0);
    for (const [args, why, on] of [
      [["phone", "macos"], "`macos` isn't a label", "mac"],
      [["nobody", "chrome"], "no machine is called `nobody`", "mac"],
      [["phone", "chrome"], "which says what it has: run `towerline machines label` there", "phone"],
    ] as const) {
      expect(await said(["label", ...args], on)).toMatchObject({ code: 1, err: expect.stringContaining(why) });
    }
    await expect(post("mac", "/v1/machines/phone/label", {})).rejects.toThrow("`labels` is a list of labels");
    const get = await new AgentClient(paths(home("mac")).socket).request("GET", "/v1/machines/phone/label");
    expect(get.status).toBe(405);
  });

  it("rest while their user says so: what one runs goes on, or is ended, and the next job waits for it", async () => {
    const go = join(root, "go");
    const of = repository(`echo started; until [ -e '${go}' ]; do sleep 0.02; done`);
    // An ask is held for longer than a test may take: only what the router says at once is heard.
    const mac = await router({ network: { name: "mac", holdMs: 200_000, retryMs: 10, listenAgainMs: 20 } });
    const phone = await runner();
    await connected(mac);
    const said = async (args: string[], on = "mac") => {
      const out = { out: "", err: "" };
      const env = { ...process.env, TOWERLINE_HOME: home(on), TOWERLINE_JOB: "", TOWERLINE_TARGETS: "" };
      const sys = { ...realSystem(), env, self: [process.execPath, MAIN], terminal: () => false };
      const code = await cli(args, { out: (t) => (out.out += t), err: (t) => (out.err += t) }, sys);
      return { code, ...out };
    };
    const list = async (on: string) => (await said(["machines"], on)).out;
    const first = queued(mac, request(of));
    await until("it to run there", () => first.log().includes("started"));
    const next = queued(mac, request(of, { name: "ci/next" }));
    expect(await said(["machines", "pause", "PHONE"])).toEqual({
      code: 0,
      out: "",
      err:
        "✓ phone is paused: it gets no job until `towerline machines resume phone`\n" +
        "  web › ci/check runs there now, and will finish\n  web › ci/next waits for it\n",
    });
    expect(await list("mac")).toMatch(/\nphone +paused by you +1 of 1 +web › ci\/check\n/);
    // It hears so with the ask it holds, and says who did it.
    await until("the runner to hear it", async () => (await its(phone, "phone")).paused);
    expect(await list("phone")).toMatch(/\nphone \(here\) +paused by mac /);
    expect(next.events.at(-1)).toMatchObject({ event: "waiting", away: ["phone"], paused: ["phone"] });
    expect((await said(["ls"])).out).toMatch(/ waiting +web › ci\/next .* for phone, which is paused/);
    expect((await said(["status", next.id])).out).toContain("for phone, which is paused\n");
    expect(JSON.parse((await said(["status", next.id, "--json"])).out).job).toMatchObject({
      away: ["phone"],
      paused: ["phone"],
    });
    const { url } = (await post("mac", "/v1/dashboard", {})) as { url: string };
    const { origin, hash } = new URL(url);
    for (const [at, words] of [
      ["runs", "Waits for phone, which is paused"],
      [`runs/${next.id}`, "waits for phone, which is paused</span>"],
      ["router", "Paused by you, still runs <b>web › ci/check</b>"],
    ] as const) {
      const res = await fetch(`${origin}/api/${at}`, { headers: { authorization: `Bearer ${hash.slice(5)}` } });
      expect(await res.text()).toContain(words);
    }
    writeFileSync(go, "");
    expect(await first.ended).toMatchObject({ job: { state: "passed", remote: { id: "phone" } } });
    await Bun.sleep(300);
    expect(mac.queue.get(next.id)?.state).toBe("queued");
    // The one that waited goes there at once.
    expect(await said(["machines", "resume", "phone"])).toMatchObject({ code: 0, err: "✓ phone gets jobs again\n" });
    expect(await next.ended).toMatchObject({ job: { state: "passed", remote: { id: "phone" } } });
    await until("the runner to hear that too", async () => (await its(phone, "phone")).paused === false);
    // What it runs is ended when that is asked.
    rmSync(go);
    const last = queued(mac, request(of));
    await until("it to run there", () => last.log().includes("started"));
    expect((await said(["machines", "pause", "phone", "--end"])).err).toContain(
      "ci/check runs there now, and is asked to stop\n",
    );
    expect(await last.ended).toMatchObject({ job: { state: "canceled" } });
    for (const [args, why, on] of [
      [["pause", "mac"], "`mac` is this machine itself: `towerline config set slots 0` has it run no job", "mac"],
      [["pause", "nobody"], "no machine is called `nobody`", "mac"],
      [["pause", "phone"], "which says when it rests: run `towerline machines pause` there", "phone"],
      [["resume", "phone"], "which says when it rests: run `towerline machines resume` there", "phone"],
    ] as const) {
      expect(await said(["machines", ...args], on)).toMatchObject({ code: 1, err: expect.stringContaining(why) });
    }
    for (const body of [{}, { paused: "yes" }, { paused: true, end: "yes" }])
      await expect(post("mac", "/v1/machines/phone/pause", body)).rejects.toThrow("true or false");
    const get = await new AgentClient(paths(home("mac")).socket).request("GET", "/v1/machines/phone/pause");
    expect(get.status).toBe(405);
  });

  it("are used up to the slots that their user says, this one's own too", async () => {
    const go = join(root, "go");
    const of = repository(`echo started; until [ -e '${go}' ]; do sleep 0.02; done`);
    const mac = await router();
    await runner({ slots: 3 });
    await until("it to connect", async () => (await its(mac, "phone")).connected);
    const slots = async (...args: string[]) => {
      const out = { out: "", err: "" };
      const env = { ...process.env, TOWERLINE_HOME: home("mac"), TOWERLINE_JOB: "", TOWERLINE_TARGETS: "" };
      const sys = { ...realSystem(), env, self: [process.execPath, MAIN], terminal: () => false };
      const io = { out: (t: string) => (out.out += t), err: (t: string) => (out.err += t) };
      return { code: await cli(["machines", ...args], io, sys), ...out };
    };
    expect(await slots("slots", "phone", "1")).toEqual({
      code: 0,
      out: "",
      err: "✓ phone uses at most 1 slot from now on\n",
    });
    expect((await slots()).out).toMatch(/\nphone +connected +0 of 3, at most 1 +idle\n/);
    const [first, second] = [queued(mac, request(of)), queued(mac, request(of, { name: "ci/next" }))];
    await until("one to run there", () => first.log().includes("started"));
    await Bun.sleep(200);
    expect(mac.queue.get(second.id)?.state).toBe("queued");
    // One that needs more than that waits for good, and it is said.
    expect((await slots("slots", "phone", "--off")).err).toBe("✓ phone uses all the slots it has from now on\n");
    await until("both to run there", () => second.log().includes("started"));
    const wide = queued(mac, request(of, { name: "ci/wide", weight: 2 }));
    expect((await slots("slots", "phone", "1")).err).toMatch(/ {2}web › ci\/wide waits, and can run nowhere now: /);
    await mac.queue.cancel(wide.id);
    writeFileSync(go, "");
    await Promise.all([first.ended, second.ended]);
    // This machine's is its own setting.
    expect(await slots("slots", "mac", "0")).toMatchObject({ code: 0, err: "✓ mac has 0 slots from now on\n" });
    expect(JSON.parse(readFileSync(paths(home("mac")).config, "utf8")).slots).toBe(0);
    expect((await slots("slots", "mac", "--off")).err).toBe("✓ mac has 1 slot from now on: its own setting is gone\n");
    expect(readFileSync(paths(home("mac")).config, "utf8")).not.toContain("slots");
    expect(await slots("slots", "phone", "0")).toMatchObject({ code: 1, err: expect.stringContaining("1 to 1000") });
    await expect(post("mac", "/v1/machines/phone/slots", {})).rejects.toThrow("`most` is a number, or null for all");
  });

  it("run a job on the one that has its labels: a command too, which fails alone when none has", async () => {
    const of = repository('echo "a workflow on $TOWERLINE_TARGET"');
    writeFileSync(
      join(of.repo, ".towerline", "towerline.yml"),
      `defaults: { labels: [db] }
jobs:
  ci/check: { labels: [chrome] }
  checks/ui: { run: 'echo "ui on $TOWERLINE_TARGET"', labels: [chrome] }
  checks/here: { run: 'echo "here on $TOWERLINE_TARGET"' }
  checks/none: { run: 'echo never', labels: [cloudflare] }
  checks/both: { run: 'echo never', labels: [chrome, only-mac] }
  checks/other: { run: 'echo never', labels: [chrome], runs-on: ${HERE === "linux" ? "macos" : "linux"} }
sets:
  all: [checks/none, checks/ui, checks/here, ci/check]
`,
    );
    const git = (...args: string[]) => {
      const who = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
      expect(Bun.spawnSync(["git", ...who, ...args], { cwd: of.repo, env: process.env }).exitCode).toBe(0);
    };
    git("init", "-q", "--bare", join(root, "origin.git"));
    git("add", ".");
    git("commit", "-q", "-m", "two");
    git("remote", "add", "origin", join(root, "origin.git"));
    git("push", "-q", "origin", "main");
    const mac = await router({ slots: 1 });
    const phone = await runner({ slots: 2 });
    await connected(mac);
    const towerline = async (args: string[], env: Record<string, string> = {}) => {
      const said = { out: "", err: "" };
      const sys = {
        ...realSystem(),
        env: { ...process.env, TOWERLINE_HOME: home("mac"), TOWERLINE_JOB: "", TOWERLINE_TARGETS: "", ...env },
        cwd: of.repo,
        self: [process.execPath, MAIN],
      };
      const code = await cli(args, { out: (t) => (said.out += t), err: (t) => (said.err += t) }, sys);
      return { code, ...said };
    };
    expect((await towerline(["machines", "label", "mac", "db", "only-mac"])).code).toBe(0);
    expect((await towerline(["machines", "label", "phone", "db", "chrome"])).code).toBe(0);
    const list = (await towerline(["jobs"])).out;
    const without = "not here: this machine doesn't have the label `chrome`";
    expect(list).toMatch(new RegExp(`ci/check +runs elsewhere · on local · labels chrome, db · ${without}\n`));
    expect(list).toMatch(new RegExp(`checks/ui +runs elsewhere · .* · ${without}\n`));
    expect(list).toMatch(/checks\/here +runs here · labels db · /);
    const none = "no machine of yours that can run it has the label `cloudflare` (`towerline machines label` gives it)";
    expect(list).toContain(` can't run here: ${none} · labels cloudflare, db · `);
    expect(list).toContain("has the labels `chrome`, `db`, `only-mac` together (");
    // One that has its label, and doesn't run its system, is none of those that could.
    expect(list).toMatch(/checks\/other +can't run here: runs on /);
    const json = JSON.parse((await towerline(["jobs", "--json"])).out).jobs as { key: string }[];
    expect(json.find((j) => j.key === "checks/ui")).toEqual({
      key: "checks/ui",
      file: join(".towerline", "towerline.yml"),
      needs: [],
      blockers: [],
      notes: [without],
      targets: ["local"],
      weight: 1,
      locks: [],
      labels: ["chrome", "db"],
      outside: false,
      run: 'echo "ui on $TOWERLINE_TARGET"',
      runsHere: false,
    } as never);
    // Of a set, only the one that no machine can run fails; the defaults' labels keep a command where it is.
    const ran = await towerline(["run", "--set", "all"]);
    expect(ran.code).toBe(125);
    expect(ran.err).toContain(`towerline run: checks/none: ${none}\n`);
    expect(ran.out).toContain("ui on machine\n");
    expect(ran.out).toContain("a workflow on machine\n");
    const last = () => mac.queue.recent(9).map((j) => [j.name, j.state, j.target].join(" "));
    expect(last().sort()).toEqual([
      "checks/here passed local",
      "checks/none failed ",
      "checks/ui passed machine",
      "ci/check passed machine",
    ]);
    // Nor does `--on here` lift them, where no other machine is one of its targets.
    expect(await towerline(["run", "--job", "checks/ui", "--on", "here"])).toMatchObject({
      code: 125,
      err: expect.stringContaining("no machine of yours that can run it has the label `chrome`"),
    });
    // One whose commit isn't there can only be told so by the machine that has them.
    writeFileSync(join(of.repo, ".towerline", "workflows", "ci.yml"), "on: push\njobs: {}\n");
    writeFileSync(
      join(of.repo, ".towerline", "towerline.yml"),
      "jobs: { checks/ui: { run: 'true', labels: [chrome] } }\n",
    );
    const dirty = await towerline(["run", "--job", "checks/ui"]);
    expect(dirty.code).toBe(125);
    expect(dirty.err).toContain("and another of your machines can't take it: its working tree has changes");
    git("checkout", "-q", ".");
    // In the slot of a job that runs here, only what this machine has counts.
    const held = queued(mac, { project: "web", name: "holds", command: ["true"], weight: 1, targets: ["local"] });
    await until("it to have its slot", () => mac.queue.get(held.id)?.state === "running");
    const inJob = { TOWERLINE_JOB: held.id };
    expect((await towerline(["run", "--job", "checks/here"], inJob)).code).toBe(0);
    expect(await towerline(["run", "--job", "checks/ui"], inJob)).toMatchObject({
      code: 125,
      err: expect.stringContaining(
        "it runs in its job's slot (web › holds), on this machine, which doesn't have the label `chrome`\n",
      ),
    });
    mac.queue.leave(held.id);
    // The one that has them is away, as a router that just started has heard from none: it waits for it, and says so.
    await Promise.all([phone.stop(), mac.stop()]);
    agents.length = 0;
    const again = machine("mac");
    expect((await its(again, "phone")).connected).toBe(false);
    const waits = towerline(["run", "--job", "checks/ui"]);
    const [waiting] = await until("it to wait", () => {
      const all = again.queue.list("queued");
      return all.length === 1 && all;
    });
    const { id } = waiting as Job;
    const ls = await towerline(["ls"]);
    expect(ls.out).toMatch(/ waiting +repo › checks\/ui .*, 1st in line, for phone, which is away/);
    const now = JSON.parse((await towerline(["ls", "--json"])).out).targets as { name: string; queued: object[] }[];
    expect(now.find((t) => t.name === "machine")?.queued).toMatchObject([
      { id, away: ["phone"], labels: ["chrome", "db"] },
    ]);
    expect((await towerline(["status", id])).out).toMatch(
      /\nwaits +for phone, which is away\n(.*\n)*labels +chrome, db\n/,
    );
    expect(JSON.parse((await towerline(["status", id, "--json"])).out).job).toMatchObject({ away: ["phone"] });
    // The dashboard says so too, and what taking a label from that machine would do, before it is done.
    const { url } = (await post("mac", "/v1/dashboard", {})) as { url: string };
    const { origin, hash } = new URL(url);
    const page = async (path: string) =>
      (await fetch(`${origin}/api/${path}`, { headers: { authorization: `Bearer ${hash.slice(5)}` } })).text();
    expect(await page("runs")).toContain("Waits for phone, which is away");
    expect(await page(`runs/${id}`)).toContain("waits for phone, which is away</span>");
    expect(await page("router?machine=phone")).toMatch(
      /<p class="stays">Without <b>chrome<\/b> or <b>db<\/b>, <b>.* › checks\/ui<\/b>, which waits, could run nowhere\.<\/p>/,
    );
    const own = await page("router?machine=mac");
    expect(own).toContain("Edit mac");
    expect(own).not.toContain("could run nowhere");
    // It has them no more: no one does, and the job still waits.
    const off = await towerline(["machines", "label", "phone", "--off"]);
    expect(off.err).toMatch(
      /^✓ phone has no label now \(before: chrome, db\)\n {2}.* › checks\/ui waits, and can run nowhere now: /,
    );
    expect(again.queue.get(id)?.state).toBe("queued");
    // This machine has them: it took no turn in the working tree, so it never starts there.
    expect(again.queue.get(id)?.targets).toEqual(["machine"]);
    expect((await towerline(["machines", "label", "mac", "chrome", "db"])).code).toBe(0);
    await again.queue.idle();
    expect(again.queue.get(id)?.state).toBe("queued");
    await again.queue.cancel(id);
    expect((await waits).err).toContain("towerline run: waiting for phone, which is away\n");
    // In the background it has a checkout of its own: it runs on the first that has them.
    expect((await towerline(["machines", "label", "mac", "db"])).code).toBe(0);
    expect((await towerline(["machines", "label", "phone", "chrome", "db"])).code).toBe(0);
    expect((await towerline(["run", "--detach", "--job", "checks/ui"])).code).toBe(0);
    const [detached] = await until("it to wait too", () => {
      const all = again.queue.list("queued");
      return all.length === 1 && all;
    });
    expect((detached as Job).targets).toEqual(["local", "machine"]);
    // Its run stays there for it, however long that takes: only a standby's ends for now, after a second.
    await Bun.sleep(1500);
    expect(again.queue.get((detached as Job).id)?.state).toBe("queued");
    expect((await towerline(["machines", "label", "mac", "chrome", "db"])).code).toBe(0);
    await until("it to run here", () => again.queue.get((detached as Job).id)?.state === "passed");
    expect(again.queue.get((detached as Job).id)?.target).toBe("local");
  }, 120_000);

  it("run a job on the one that `--on` names alone: it waits for it, follows its new name, and goes with it", async () => {
    const go = join(root, "go");
    const of = repository(`echo "a workflow on $TOWERLINE_TARGET"; until [ -e '${go}' ]; do sleep 0.02; done; exit 3`);
    writeFileSync(
      join(of.repo, ".towerline", "towerline.yml"),
      `jobs:
  checks/where: { run: 'echo on $TOWERLINE_TARGET', targets: [boat], runs-on: ${HERE} }
  checks/mine: { run: 'echo never' }
  checks/gpu: { run: 'echo never', labels: [gpu] }
  checks/boxed: { run: 'echo never', container: 'node:24' }
`,
    );
    const git = (...args: string[]) => {
      const who = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
      expect(Bun.spawnSync(["git", ...who, ...args], { cwd: of.repo, env: process.env }).exitCode).toBe(0);
    };
    git("init", "-q", "--bare", join(root, "origin.git"));
    git("add", ".");
    git("commit", "-q", "-m", "two");
    git("remote", "add", "origin", join(root, "origin.git"));
    git("push", "-q", "origin", "main");
    const mac = await router({ slots: 1 });
    // No engine for containers there, whatever this computer has.
    const bin = join(root, "no-engine");
    mkdirSync(bin);
    for (const name of ["docker", "container"]) writeFileSync(join(bin, name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await runner({ slots: 1, env: { ...env, PATH: `${bin}:${PATH}` } });
    const { code: its_ } = (await post("mac", "/v1/machines", { name: "nas" })) as { code: string };
    machine("nas", { slots: 4 });
    await post("nas", "/v1/config", { router: its_ });
    await until(
      "both to connect",
      async () => (await its(mac, "phone")).connected && (await its(mac, "nas")).connected,
    );
    const towerline = async (args: string[], { on = "mac", cwd = of.repo, job = "" } = {}) => {
      const said = { out: "", err: "" };
      const sys = {
        ...realSystem(),
        env: { ...process.env, TOWERLINE_HOME: home(on), TOWERLINE_JOB: job, TOWERLINE_TARGETS: "" },
        cwd,
        self: [process.execPath, MAIN],
      };
      const code = await cli(args, { out: (t) => (said.out += t), err: (t) => (said.err += t) }, sys);
      return { code, ...said };
    };
    /** The command of its settings, on this one: its own say `boat`. */
    const where = (name: string, more = {}) => towerline(["run", "--job", "checks/where", "--on", name], more);
    const last = () => mac.queue.recent(1)[0] as Job;
    // A command of the settings and a workflow's job, each in place of the targets that its project says.
    const ran = await where("PHONE");
    expect(ran).toMatchObject({
      code: 0,
      out: expect.stringMatching(/^towerline: on phone, .*(\n.*)*\non machine\n$/m),
    });
    expect(last()).toMatchObject({ onMachine: "phone", targets: ["machine"], remote: { id: "phone" } });
    const failed = towerline(["run", "--job", "ci/check", "--on", "phone"]);
    const running = await until("it to run there", () => mac.queue.list("running")[0]);
    expect((await towerline(["status", running.id])).out).toMatch(/\nfor +phone alone\n/);
    expect(running.again).toMatchObject({ job: "ci/check", on: "machine:phone" });
    // The phone's one slot is taken: the next waits, though the other machine has room.
    const next = queued(mac, request(of, { name: "ci/next", onMachine: "phone" }));
    await Bun.sleep(200);
    expect(mac.queue.get(next.id)?.state).toBe("queued");
    const ls = JSON.parse((await towerline(["ls", "--json"])).out).targets as { name: string; queued: object[] }[];
    expect(ls.find((t) => t.name === "machine")?.queued).toMatchObject([{ id: next.id, onMachine: "phone" }]);
    expect((await towerline(["ls"])).out).toMatch(/ waiting +web › ci\/next .*, 1st in line for phone /);
    const { origin, hash } = new URL(((await post("mac", "/v1/dashboard", {})) as { url: string }).url);
    for (const [at, words] of [
      ["runs", "Waits for phone<"],
      [`runs/${next.id}`, "waits for phone<"],
    ]) {
      const page = await fetch(`${origin}/api/${at}`, { headers: { authorization: `Bearer ${hash.slice(5)}` } });
      expect(await page.text()).toContain(words as string);
    }
    // Its name is another's to have now: what waits for it follows, and so does what is run again.
    expect((await towerline(["machines", "rename", "phone", "pixel"])).code).toBe(0);
    writeFileSync(go, "");
    expect(await failed).toMatchObject({ code: 3, out: expect.stringContaining("a workflow on machine\n") });
    expect(await next.ended).toMatchObject({ job: { exitCode: 3, remote: { id: "pixel" }, onMachine: "pixel" } });
    expect(mac.queue.get(running.id)).toMatchObject({ onMachine: "pixel", again: { on: "machine:pixel" } });
    expect((await towerline(["rerun", running.id])).code).toBe(0);
    await until("it to have run again", () => last().id !== next.id && FINAL.has(last().state));
    expect(last()).toMatchObject({ name: "ci/check", onMachine: "pixel", remote: { id: "pixel" } });
    // This machine's own name is this machine, in the folder it is in.
    expect((await where("mac")).code).toBe(0);
    expect(last()).toMatchObject({ name: "checks/where", target: "local", targets: ["local"], state: "passed" });
    expect(last().onMachine).toBeUndefined();
    // What can't be is said before anything is queued.
    const before = last().id;
    expect(await towerline(["run", "--job", "checks/mine", "--on", "pixel"])).toMatchObject({
      code: 2,
      err: expect.stringContaining("checks/mine doesn't run on this machine (--on pixel): "),
    });
    expect(await where("phone")).toMatchObject({
      code: 2,
      err: "towerline run: no target and no machine is called `phone` (targets: here, local, machine, github, instabox, boat, celesto; machines: mac, nas, pixel)\n",
    });
    expect(await where("nas", { on: "phone" })).toMatchObject({
      code: 2,
      err: "towerline run: this machine runs jobs for mac, which knows the machines: `--on nas` is for a run there\n",
    });
    expect((await where("pixel", { on: "phone" })).code).toBe(0);
    // The other one has slots enough: it is the one that was named that says how heavy a job may be.
    const heavy = await towerline(["run", "--job", "checks/where", "--on", "pixel", "--weight", "2"]);
    expect(heavy).toMatchObject({
      code: 2,
      err: expect.stringMatching(/its weight, 2, is more than any .* \(another of your machines: 1 slots\)/),
    });
    const none = "https://example.com/acme/other";
    expect((await towerline(["machines", "limit", "nas", none])).code).toBe(0);
    expect(await where("nas")).toMatchObject({
      code: 2,
      err: expect.stringMatching(/nas may not run .*origin.* \(`towerline machines limit` changes that\)/),
    });
    // Why it can't make a container is its limit first: that is what is to be changed.
    const boxed = (name: string) => towerline(["run", "--job", "checks/boxed", "--on", name]);
    expect((await boxed("nas")).err).toMatch(/ needs a container, and nas may not run .*: it never runs without\n/);
    expect((await boxed("pixel")).err).toContain(
      " needs a container, and pixel can't make one: it never runs without\n",
    );
    // What it lacks is said of it, though the other one has it.
    expect((await towerline(["machines", "label", "nas", "gpu"])).code).toBe(0);
    expect(await towerline(["run", "--job", "checks/gpu", "--on", "pixel"])).toMatchObject({
      code: 125,
      err: "towerline run: pixel doesn't have the label `gpu`\n",
    });
    // In the slot of a job that runs here it would run here.
    const held = queued(mac, { project: "web", name: "holds", command: ["true"], weight: 1, targets: ["local"] });
    await until("it to have its slot", () => mac.queue.get(held.id)?.state === "running");
    expect(await where("pixel", { job: held.id })).toMatchObject({
      code: 125,
      err: "towerline run: it runs in its job's slot, on this machine, and not on pixel\n",
    });
    mac.queue.leave(held.id);
    expect(mac.queue.recent(9).find((j) => j.id !== held.id && j.name !== "checks/gpu")?.id).toBe(before);
    // With a target's name it is still that machine, for what is run again too: `machine:` says so on a command line.
    expect((await where("pixel")).code).toBe(0);
    const { id: old } = last();
    expect((await towerline(["machines", "rename", "pixel", "boat"])).code).toBe(0);
    expect((await towerline(["rerun", old])).code).toBe(0);
    await until("it to run there", () => last().id !== old && FINAL.has(last().state));
    expect(last()).toMatchObject({ state: "passed", target: "machine", remote: { id: "boat" }, onMachine: "boat" });
    expect((await where("machine:boat")).code).toBe(0);
    expect((await where("boat")).err).toContain("doesn't run on this machine (--on boat)");
    // With its machine removed, nothing else is to run it.
    expect((await towerline(["machines", "pause", "boat"])).code).toBe(0);
    const gone = queued(mac, request(of, { name: "ci/gone", onMachine: "Boat" }));
    const any = queued(mac, request(of, { name: "ci/any" }));
    await until("both to wait", () => mac.queue.list("queued").length === 2);
    expect((await towerline(["machines", "remove", "boat"])).code).toBe(0);
    const why = "it was for boat alone, which was removed";
    expect(await gone.ended).toMatchObject({ why, job: { state: "failed", target: null } });
    expect(JSON.parse((await towerline(["status", gone.id, "--json"])).out).job).toMatchObject({
      why,
      onMachine: "Boat",
    });
    expect(mac.queue.get(any.id)?.state).toBe("queued");
  }, 120_000);

  it("keep a project from a machine that may not run it, its name too, and what it had goes on", async () => {
    const go = join(root, "go");
    const of = repository(`echo started; until [ -e '${go}' ]; do sleep 0.02; done; echo the end`);
    const mac = await router({ slots: 1 });
    const phone = await runner();
    await connected(mac);
    const said = async (args: string[], cwd = of.repo) => {
      const out = { out: "", err: "" };
      const env = { ...process.env, TOWERLINE_HOME: home("mac"), TOWERLINE_JOB: "", TOWERLINE_TARGETS: "" };
      const sys = { ...realSystem(), env, cwd, self: [process.execPath, MAIN], terminal: () => false };
      const code = await cli(args, { out: (t) => (out.out += t), err: (t) => (out.err += t) }, sys);
      return { code, ...out };
    };
    const first = queued(mac, request(of));
    await until("its step to start", () => first.log().includes("started\n"));
    const waits = queued(mac, request(of, { name: "ci/next" }));
    const local = queued(mac, request(of, { name: "ci/here", targets: ["local", "machine"], weight: 1 }));
    await until("this machine to run one", () => mac.queue.get(local.id)?.state === "running");
    // The runner hears what its router runs of its projects.
    const heard = async () => {
      const view = await new AgentClient(paths(home("phone")).socket).request("GET", "/v1/machines");
      return ((await view.json()) as { machines: MachineView[] }).machines[0] as MachineView;
    };
    await until("the runner to hear of it", async () => (await heard()).running.length === 1);

    const limited = await said(["machines", "limit", "PHONE", "https://example.com/acme/other"]);
    expect(limited).toEqual({
      code: 0,
      out: "",
      err:
        "✓ PHONE runs only other (example.com/acme/other) from now on\n" +
        "  web › ci/check runs there now, and will finish\n" +
        `  web › ci/next waits, and can run nowhere now: \`towerline cancel ${waits.id}\`\n`,
    });
    const list = await said(["machines"]);
    expect(list.out).toMatch(
      /NAME +STATUS +SLOTS +MAY RUN +NOW\nmac \(here\) +router +1 of 1 +- .*\nphone .* other +web › ci\/check\n/,
    );
    expect(JSON.parse((await said(["machines", "--json"])).out).machines.map((m: MachineView) => m.projects)).toEqual([
      null,
      ["https://example.com/acme/other"],
    ]);
    await until("the runner to hear no more of it", async () => (await heard()).running.length === 0);
    expect((await heard()).used).toBe(1);
    writeFileSync(go, "");
    expect(await first.ended).toMatchObject({ job: { state: "passed" } });
    expect(first.log()).toContain("the end\n");
    await Bun.sleep(100);
    expect(mac.queue.get(waits.id)?.state).toBe("queued");
    expect(() => queued(mac, request(of))).toThrow("none of them may run");
    expect(phone.queue.recent(5)).toHaveLength(1);

    // Named as its jobs were, or by the folder: allowed again, the one that waited goes there.
    const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: of.repo, env: process.env });
    git("remote", "add", "origin", of.repo);
    expect((await said(["machines", "limit", "phone", "."])).err).toContain(`✓ phone runs only repo (${of.repo})`);
    expect(await waits.ended).toMatchObject({ job: { state: "passed", remote: { id: "phone" } } });
    expect((await said(["machines", "limit", "phone", "web"])).code).toBe(0);
    expect((await said(["machines", "limit", "phone", "--off"])).err).toBe(
      "✓ phone may run every project from now on\n",
    );
    expect((await said(["machines"])).out).not.toContain("MAY RUN");

    // Before a run queues any of its jobs, it is told: not halfway.
    await said(["machines", "limit", "phone", "https://example.com/acme/other"]);
    const run = await said(["run", "--job", "ci/check", "--on", "machine"]);
    expect(run.code).toBe(2);
    expect(run.err).toContain("`machine` can't run jobs now: none of them may run");
    expect((await said(["jobs"])).out).toContain("ci/check");

    // What can't be made out changes nothing.
    for (const [args, why] of [
      [["phone", "nothing"], "no repository whose jobs ran here is called `nothing`"],
      [["nobody", "web"], "no machine is called `nobody`"],
      [["mac", "web"], "`mac` is this machine itself"],
    ] as const) {
      expect(await said(["machines", "limit", ...args])).toMatchObject({ code: 1, err: expect.stringContaining(why) });
    }
    expect((await said(["machines", "limit", "phone", "."], root)).err).toContain("it has no remote, or isn't one");
    for (const body of [{}, { only: "web" }, { only: [1] }]) {
      await expect(post("mac", "/v1/machines/phone/limit", body)).rejects.toThrow("`only` is a list of projects");
    }
    await expect(post("mac", "/v1/machines/phone/limit", { only: [] })).rejects.toThrow("one project at least");
    await expect(post("phone", "/v1/machines/mac/limit", { only: null })).rejects.toThrow(
      "which says what it may run: run `towerline machines limit` there",
    );
    const get = await new AgentClient(paths(home("mac")).socket).request("GET", "/v1/machines/phone/limit");
    expect(get.status).toBe(405);
  });

  it("limit a machine from its first job, when it is added so", async () => {
    const of = repository("true");
    const mac = await router();
    // In place of the code made for it before.
    const added = (await post("mac", "/v1/machines", { name: "phone", only: ["https://example.com/acme/other"] })) as {
      code: string;
      projects: string[];
    };
    expect(added.projects).toEqual(["https://example.com/acme/other"]);
    code = added.code;
    await runner();
    await connected(mac);
    expect(() => queued(mac, request(of))).toThrow("none of them may run");
    await expect(post("mac", "/v1/machines", { only: "web" })).rejects.toThrow("`only` is a list of projects");
    await expect(post("mac", "/v1/machines", { only: ["web"] })).rejects.toThrow("no repository whose jobs ran here");
    await expect(post("mac", "/v1/machines", { only: [] })).rejects.toThrow("one project at least");
  });

  it("tell a job's commit and take its report over the network only from the machine that has it", async () => {
    const of = repository("echo started; sleep 600");
    const mac = await router();
    await runner();
    await connected(mac);
    const { id, log } = queued(mac, request(of));
    await until("its step to start", () => log().includes("started\n"));
    const { code } = (await post("mac", "/v1/machines", { name: "other" })) as { code: string };
    const about = { version: VERSION, system: HERE, arch: "arm64", slots: 1, used: 0, running: [] };
    const other = routerSide(await joinRouter(parseCode(code) as Code, about, "other"));
    const file = join(root, "stolen");
    await expect(other.bundle(id, file, AbortSignal.timeout(5000))).rejects.toThrow("the router answered 404");
    expect(existsSync(file)).toBe(false);
    const lie = { at: 0, log: Buffer.from("lie").toString("base64"), ended: { exitCode: 0 } };
    expect(await other.report(id, lie)).toMatchObject({ stop: true });
    await expect(other.report(id, { ...lie, at: -1 })).rejects.toThrow("the router answered 400");
    expect(log()).not.toContain("lie");
    expect(mac.queue.get(id)?.state).toBe("running");
    await mac.queue.cancel(id);
  });
});

describe("a runner's job", () => {
  /** A worker whose router takes every report, in a queue that gives each job its turn. */
  function worker(more: Partial<WorkerOptions>) {
    const said = { log: "", ended: undefined as unknown, left: [] as string[] };
    const idle = Promise.withResolvers<void>();
    const queue = {
      submit: (_: JobRequest, listen: (event: Event) => void) => {
        listen({ event: "queued", job: job(), ahead: [], token: "t" });
        queueMicrotask(() => listen({ event: "started", job: job() }));
        return job({ id: "here" });
      },
      // A store that fails: the job's slot and its stop don't wait for it.
      end: () => {
        throw new Error("disk full");
      },
      cancel: () => Promise.reject(new Error("disk full")),
      leave: (id: string) => said.left.push(id),
    } as unknown as WorkerOptions["queue"];
    const made = new Worker({
      runs: join(root, "runs"),
      dir: root,
      queue,
      self: [process.execPath, MAIN],
      slots: () => 1,
      env: { PATH: process.env.PATH },
      name: () => "phone",
      router: {
        async report(_id, { at, log, ended }) {
          const bytes = Buffer.from(log, "base64");
          said.log += bytes.toString();
          said.ended ??= ended;
          return { received: at + bytes.length, stop: false, ended: ended !== undefined };
        },
        bundle: () => Promise.reject(new Error("no answer")),
      },
      say: () => {},
      onIdle: idle.resolve,
      reportMs: 10,
      ...more,
    });
    return { made, said, idle: idle.promise };
  }
  const given = { id: "j1", project: "web", name: "ci/check", weight: 2, commit: COMMIT, repo: "r", spec: {} };

  it("fails when its commit doesn't come, asked three times, and lets go of its slot", async () => {
    let asked = 0;
    const { made, said, idle } = worker({});
    made.take(given);
    // Twice the same, or one whose id is no folder's name: nothing more.
    made.take(given);
    made.take({ ...given, id: "../up" });
    expect([made.jobs, made.weight, made.weightOver]).toEqual([["j1"], 2, 0]);
    await idle;
    expect(said).toMatchObject({ ended: { exitCode: null }, left: ["here"] });
    expect(said.log).toContain("it couldn't run on phone: its commit didn't come: no answer\n");
    expect(made.jobs).toEqual([]);
    expect(existsSync(join(root, "up"))).toBe(false);
    // Not a commit's id: nothing is asked for.
    const report = async (_: string, { at, ended }: { at: number; ended?: unknown }) => ({
      received: at,
      stop: false,
      ended: ended !== undefined,
    });
    const other = worker({ router: { report, bundle: async () => void asked++ } });
    other.made.take({ ...given, commit: "main" });
    await other.idle;
    expect(asked).toBe(0);
    // Stopping, it takes no more.
    await other.made.stop();
    other.made.take({ ...given, id: "j2" });
    expect(other.made.jobs).toEqual([]);
  });

  it("goes on as with no router, and gives up after a while, when one takes nothing of its log, or not its end", async () => {
    for (const takes of ["nothing", "all but its end"]) {
      const at: number[] = [];
      const says: string[] = [];
      const { made, idle } = worker({
        router: {
          report: async (_, its) => {
            at.push(its.at);
            const length = Buffer.from(its.log, "base64").length;
            return { received: takes === "nothing" ? 0 : its.at + length, stop: false, ended: false };
          },
          bundle: () => Promise.reject(new Error("x".repeat(takes === "nothing" ? 1024 * 1024 : 10))),
        },
        ...{ reportMs: 20, aloneMs: 200, say: (line) => says.push(line) },
      });
      made.take({ ...given, id: takes === "nothing" ? "j3" : "j4" });
      await idle;
      expect(says).toEqual([expect.stringMatching(/^the router never heard how job `j[34]` ended: it didn't answer$/)]);
      expect(made.jobs).toEqual([]);
      // It waits between two, as there is no news.
      expect(at.length).toBeWithin(3, 40);
    }
  });

  it("says how it ended as its agent stops, though the answer before that was lost", async () => {
    let [has, lost] = [0, false];
    let end: unknown;
    const { made } = worker({
      router: {
        report: async (_, { at, log, ended }) => {
          if (at !== has) return { received: has, stop: false, ended: false };
          has += Buffer.from(log, "base64").length;
          // It has these, and the machine doesn't know.
          if (has > 0 && !lost) {
            lost = true;
            throw new Error("no answer");
          }
          end = ended;
          return { received: has, stop: false, ended: ended !== undefined };
        },
        bundle: (_id, _to, signal) =>
          new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("stopped")))),
      },
      reportMs: 1000,
    });
    made.take(given);
    await until("an answer to be lost", () => lost);
    const at = Date.now();
    await made.stop();
    expect(end).toEqual({ exitCode: null, state: "lost" });
    // There may be no time for the next turn.
    expect(Date.now() - at).toBeLessThan(900);
    // One that never takes the end is told it, and not waited for.
    const says: unknown[] = [];
    const other = worker({
      router: {
        report: async (_, { at, ended }) => {
          says.push(ended);
          return { received: at, stop: false, ended: false };
        },
        bundle: (_id, _to, signal) =>
          new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("stopped")))),
      },
      reportMs: 1000,
    });
    other.made.take(given);
    const then = Date.now();
    await other.made.stop();
    expect(says.at(-1)).toEqual({ exitCode: null, state: "lost" });
    expect(Date.now() - then).toBeLessThan(900);
  });

  it("stops while its commit comes, even when its queue can't be told", async () => {
    const { made, said, idle } = worker({
      router: {
        async report(_id, { at, ended }) {
          said.ended ??= ended;
          return { received: at, stop: true, ended: ended !== undefined };
        },
        bundle: (_id, _to, signal) =>
          new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("stopped")))),
      },
    });
    made.take(given);
    await idle;
    expect(said.ended).toEqual({ exitCode: null, state: "canceled" });
  });
});

describe("a runner's job that git or its own output would hold up", () => {
  /** A worker whose router gives a file that is no bundle, and whose `git` is this script. */
  function withGit(script: string, more: Partial<WorkerOptions> = {}) {
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "git"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    const ends: unknown[] = [];
    const said = { log: "", ended: undefined as SaidEnd | undefined, ends };
    const idle = Promise.withResolvers<void>();
    let tell: (event: Event) => void = () => {};
    const queue = {
      submit: (_: JobRequest, listen: (event: Event) => void) => {
        tell = listen;
        listen({ event: "queued", job: job(), ahead: [], token: "t" });
        queueMicrotask(() => listen({ event: "started", job: job() }));
        return job({ id: "here" });
      },
      end: (_id: string, code: number | null) => ends.push(code),
      cancel: async () => tell({ event: "cancel" }),
    } as unknown as WorkerOptions["queue"];
    let away = false;
    const made = new Worker({
      runs: join(root, "runs"),
      dir: root,
      queue,
      slots: () => 1,
      self: [process.execPath, MAIN],
      env: { PATH: `${bin}:${process.env.PATH}` },
      name: () => "phone",
      router: {
        async report(_id, { at, log, ended }) {
          if (away) throw new Error("away");
          const bytes = Buffer.from(log, "base64");
          if (said.log.length < 1000) said.log += bytes.toString();
          said.ended ??= ended;
          return { received: at + bytes.length, stop: false, ended: ended !== undefined };
        },
        bundle: async (_id, to) => writeFileSync(to, ""),
      },
      say: () => {},
      onIdle: idle.resolve,
      reportMs: 10,
      graceMs: 200,
      ...more,
    });
    made.take({ id: "j1", project: "web", name: "ci/check", weight: 1, commit: COMMIT, repo: "r", spec: {} });
    return { made, said, idle: idle.promise, leave: (gone: boolean) => (away = gone) };
  }
  const asleep = 'echo "git $$"; trap "" TERM; while :; do sleep 0.05; done';
  const gone = (pid: number) =>
    until("git to be gone", () => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });

  it("is stopped with the git it waits for, even one that won't stop", async () => {
    const { made, said } = withGit(asleep);
    const pid = Number((await until("git to start", () => /git (\d+)/.exec(said.log) ?? undefined))[1]);
    await made.stop();
    await gone(pid);
    expect(said.ended).toEqual({ exitCode: null, state: "lost" });
  });

  it("has its limit from when it has its slot, and fails here as it does at its router", async () => {
    const { said, idle } = withGit(asleep, { limitMs: 300 });
    await idle;
    expect(said.ended).toEqual({ exitCode: null });
    expect(said.ends).toEqual([1]);
    expect(said.log).toContain("its limit: stopped\n");
  });

  it("keeps no more of its output than a log's most, though its router is away", async () => {
    const log = join(root, "runs", "j1", "log");
    const { made, leave } = withGit(`head -c ${LOG_CAP + 1_000_000} /dev/zero; echo full >> "${root}/full"; ${asleep}`);
    leave(true);
    await until("it to write too much", () => existsSync(join(root, "full")));
    await until("its file to be cut", () => statSync(log).size <= LOG_CAP + 100);
    expect(statSync(log).size).toBeGreaterThanOrEqual(LOG_CAP);
    await made.stop();
  });
});

describe("what a runner's agent that ended at once left", () => {
  it("is cleared: its folders, and the job still running in one, but no other process", async () => {
    const runs = join(root, "runs");
    const left = (name: string) => {
      mkdirSync(join(runs, name), { recursive: true });
      return join(runs, name, "spec.json");
    };
    const start = (...args: string[]) =>
      Bun.spawn(["sh", "-c", "sleep 60; true", ...args], { detached: true } as never);
    const [job, other] = [start(left("job")), start("another")];
    writeFileSync(join(runs, "job", "group"), String(job.pid));
    left("reused");
    writeFileSync(join(runs, "reused", "group"), String(other.pid));
    left("never");
    clearRuns(runs, () => {});
    expect(readdirSync(runs)).toEqual([]);
    await job.exited;
    expect(job.signalCode).toBe("SIGKILL");
    expect(other.exitCode).toBeNull();
    other.kill("SIGKILL");
    clearRuns(join(root, "none"), () => {});
  });
});
