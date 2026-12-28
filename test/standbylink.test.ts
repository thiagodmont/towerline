import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Git } from "../src/checkout.ts";
import type { GivenJob, RunnersWork } from "../src/machine.ts";
import type { About } from "../src/machines.ts";
import type { RunnerWork } from "../src/network.ts";
import type { AskedJob } from "../src/ownjob.ts";
import type { StandsFor } from "../src/standby.ts";
import { Reads, STANDBY_REPORT_MS, StandbyLink, type StandbyLinkOptions } from "../src/standbylink.ts";
import { StandbyMachines } from "../src/standbymachines.ts";
import type { ToldStandby } from "../src/toldstandby.ts";
import { VERSION } from "../src/version.ts";
import { Refusal, type RouterSide } from "../src/worker.ts";
import { until } from "./until.ts";

const PHONE = "0123456789abcdef".repeat(2);
const SHA = "a".repeat(40);
const WEB = "https://git.example/acme/web.git";
const about: About = {
  ...{ version: VERSION, system: "linux", arch: "arm64", slots: 2, used: 1, containers: true },
  running: [{ project: "private", name: "ci/other" }],
};
const asked: AskedJob = {
  ...{ id: "j1", name: "ci/there", weight: 1, commit: SHA, branch: "main", repo: WEB },
  needs: { build: { result: "success", outputs: { word: "yes" } } },
};

describe("a machine that its router leaves to the standby", () => {
  let server: ReturnType<typeof Bun.serve>;
  let heard: { authorization: string | null; body: Record<string, unknown> }[];
  /** How often another path than the standby's was asked. */
  let elsewhere = 0;
  let says: (body: Record<string, unknown>, request: Request) => Response | Promise<Response>;
  let link: StandbyLink | undefined;
  let told: ToldStandby | undefined;
  let left: boolean;
  let said: string[];
  let side: RouterSide;
  let work: RunnerWork & { jobs: string[]; took: GivenJob[] };
  beforeEach(() => {
    heard = [];
    said = [];
    elsewhere = 0;
    left = true;
    says = () => new Response(null, { status: 204 });
    server = Bun.serve({
      ...{ hostname: "127.0.0.1", port: 0 },
      fetch: async (request) => {
        if (new URL(request.url).pathname !== "/machine") {
          elsewhere++;
          return gives();
        }
        const body = (await request.json()) as Record<string, unknown>;
        heard.push({ authorization: request.headers.get("authorization"), body });
        return says(body, request);
      },
    });
    told = {
      ...{ id: "f".repeat(32), address: `http://127.0.0.1:${server.port}`, machine: PHONE, key: "b".repeat(64) },
      repositories: [{ project: "web", repo: WEB, watch: { main: "all" } }],
    };
    const took: GivenJob[] = [];
    work = {
      ...{ jobs: [], weight: 0, weightOver: 0, took, stop: async () => {} },
      take: (job) => {
        took.push(job);
        work.jobs.push(job.id);
      },
    };
  });
  afterEach(async () => {
    await link?.stop();
    link = undefined;
    await server.stop(true);
  });
  const starts = (more: Partial<StandbyLinkOptions> = {}) => {
    link = new StandbyLink({
      ...{ told: () => told, isLeft: () => left, about: () => about, free: () => 1 - work.jobs.length },
      worker: (its) => {
        side = its;
        return work;
      },
      own: {
        git: async () => ({ code: 0, out: "", err: "" }),
        env: {},
        here: () => ({ ...about, labels: [] }),
      } as never,
      reads: { of: async (all) => [...all], by: (repo) => repo },
      ...{ say: (line) => void said.push(line), pace: 200, ...more },
    });
    return link;
  };
  const gives = (its: unknown = asked) => Response.json({ version: VERSION, job: its });

  it("asks it, by the key of its own, and says no more than what a job is placed by", async () => {
    const its = starts();
    await until("it to ask twice", () => heard.length > 1);
    expect(heard[0]).toEqual({
      authorization: `Machine ${PHONE}.${"b".repeat(64)}`,
      body: {
        ...{ ask: "next", free: 1, jobs: [], reads: [WEB] },
        about: { version: VERSION, system: "linux", arch: "arm64", slots: 2, containers: true, used: 0, running: [] },
      },
    });
    // None works: that is no news.
    expect(its.state).toEqual({ asks: true, connected: false, why: "none works now" });
    expect(said).toEqual([]);
    says = () => Response.json({ version: VERSION });
    await until("it to be connected", () => its.state.connected);
    says = () => new Response("it broke\n", { status: 503 });
    await until("it to hear that it isn't", () => !its.state.connected);
    says = () => Response.json({ version: "0.1.0" });
    await until("it to hear of another version", () => said.length > 2);
    says = () => new Response("not found\n", { status: 404 });
    await until("it to hear that it is nobody", () => said.length > 3);
    says = () => gives({ ...asked, commit: "main" });
    await until("what isn't a job", () => said.length > 4);
    says = () => new Response("x".repeat(3 * 1024 * 1024));
    await until("one that is too long", () => said.length > 5);
    // Its key goes to that address alone, also when it leads to another.
    says = () => new Response(null, { status: 307, headers: { location: "/elsewhere" } });
    await until("one that leads elsewhere", () => said.length > 6);
    expect(elsewhere).toBe(0);
    expect(said).toEqual([
      `connected to the standby, at ${told?.address}`,
      "not connected to the standby: it answers 503: it broke",
      `not connected to the standby: it is Towerline 0.1.0, and this is ${VERSION}`,
      "not connected to the standby: it doesn't know this machine",
      "not connected to the standby: what it gave isn't a job: `commit` is a commit's full id",
      "not connected to the standby: its answer is too long, or didn't come whole in time",
      expect.stringContaining("not connected to the standby: "),
    ]);
    expect(work.took).toEqual([]);
  });

  it("asks nothing while its router has it, nor with no standby, nor once its user has it ask none", async () => {
    left = false;
    const its = starts();
    await Bun.sleep(100);
    expect([heard.length, its.state]).toEqual([0, { asks: false, connected: false }]);
    left = true;
    says = () => Response.json({ version: VERSION });
    await until("it to be connected", () => its.state.connected);
    const there = told;
    told = undefined;
    await until("it to ask no more", () => !its.state.asks);
    const asks = heard.length;
    await Bun.sleep(100);
    expect(heard).toHaveLength(asks);
    expect(said.at(-1)).toBe("asks the standby for no more jobs: its router gives them again");
    told = there;
    await until("it to ask again", () => heard.length > asks);
  });

  it("takes none that it is given once its user has it ask none, and ends the ask that is held for one", async () => {
    let [ended, late] = [0, 0];
    says = async (_, request) => {
      await new Promise((resolve) => request.signal.addEventListener("abort", resolve));
      ended++;
      return gives();
    };
    const its = starts({ pace: 20 });
    await until("it to ask", () => heard.length === 1);
    const there = told;
    told = undefined;
    its.changed();
    await until("the ask to be ended", () => ended === 1);
    // One that comes in the same moment.
    told = there;
    says = () => {
      late++;
      told = undefined;
      return gives();
    };
    await until("a job to come late", () => late === 1);
    // It was connected with that, and is no more.
    await until("it to ask no more", () => said.length === 2);
    // The same once its router has it rest, or is back.
    told = there;
    says = () => {
      late++;
      left = false;
      return gives();
    };
    await until("another to come late", () => late === 2);
    await until("it to ask no more", () => said.length === 4);
    expect([work.took, its.state.asks]).toEqual([[], false]);
  });

  it("says what is free as it asks, not as it began to look what it can read", async () => {
    const read = Promise.withResolvers<string[]>();
    let free = 2;
    let looks = 0;
    const of = async () => {
      looks++;
      return read.promise;
    };
    const its = starts({ free: () => free, reads: { of, by: (repo) => repo } });
    await until("it to look", () => looks === 1);
    free = 0;
    its.changed();
    read.resolve([WEB]);
    await until("it to ask", () => heard.length > 0);
    expect(heard[0]?.body).toMatchObject({ free: 0, reads: [WEB] });
  });

  it("asks no more, or by what it is told now, when that changed while it looked what it can read", async () => {
    let read = Promise.withResolvers<string[]>();
    let looks = 0;
    const of = async () => {
      looks++;
      return read.promise;
    };
    starts({ reads: { of, by: (repo) => repo } });
    await until("it to look", () => looks === 1);
    left = false;
    read.resolve([WEB]);
    await Bun.sleep(100);
    expect(heard).toEqual([]);
    read = Promise.withResolvers();
    left = true;
    await until("it to look again", () => looks === 2);
    told = { ...(told as ToldStandby), key: "c".repeat(64) };
    read.resolve([WEB]);
    await until("it to ask", () => heard.length > 0);
    expect(heard[0]?.authorization).toBe(`Machine ${PHONE}.${"c".repeat(64)}`);
  });

  it("begins a job only once the standby said that it is this machine's", async () => {
    says = ({ ask }) => (ask === "next" ? gives() : new Response(null, { status: 204 }));
    starts();
    await until("the job", () => work.took.length > 0);
    let began = "";
    const bundle = side.bundle("j1", "/nowhere/job.bundle", new AbortController().signal);
    void bundle.catch((error: Error) => {
      began = error.message;
    });
    const nothing = { at: 0, log: "" };
    await expect(side.report("j1", nothing)).rejects.toThrow("no standby answers");
    says = ({ ask }) => (ask === "next" ? gives() : Response.json({ received: 0, stop: true, ended: true }));
    // It is another's: its worker stops it, and the wait with it.
    await side.report("j1", nothing);
    await Bun.sleep(50);
    expect(began).toBe("");
    for (const signal of [AbortSignal.abort(), AbortSignal.timeout(20)])
      await expect(side.bundle("j1", "/nowhere/job.bundle", signal)).rejects.toThrow("it was stopped");
    says = ({ ask }) => (ask === "next" ? gives() : Response.json({ received: 0, stop: false, ended: false }));
    await side.report("j1", nothing);
    // There is no git here: it is asked.
    await until("its commit to be asked for", () => began !== "");
  });

  it("has a job by what its own router calls its project, and says how it goes to whoever gave it", async () => {
    says = () => gives();
    const its = starts();
    await until("the job", () => work.took.length > 0);
    // Given twice, as when an answer was lost, it is one.
    await until("it to say that it has it", () => heard.at(-1)?.body.jobs?.toString() === "j1");
    expect(work.took).toEqual([{ ...asked, project: "web", spec: {} }]);
    // What its router says of its standby since is nothing to this job.
    told = undefined;
    await until("it to ask no more", () => !its.state.asks);
    const reported: unknown[] = [];
    says = (body) => {
      reported.push(body);
      return Response.json({ received: 4, stop: true, ended: false, more: "x" });
    };
    const ended = { exitCode: 0 };
    const limits = spyOn(AbortSignal, "timeout");
    try {
      expect(await side.report("j1", { at: 0, log: "bG9n", ended })).toEqual({ received: 4, stop: true, ended: false });
      // A worker counts three times its wait as silence for each report at most: longer ones would have it stop too late.
      expect(limits.mock.calls.length).toBeGreaterThan(0);
      for (const [ms] of limits.mock.calls) expect(STANDBY_REPORT_MS + ms).toBeLessThanOrEqual(3 * STANDBY_REPORT_MS);
    } finally {
      limits.mockRestore();
    }
    expect(reported).toContainEqual({ ask: "report", id: "j1", at: 0, log: "bG9n", ended });
    // None works now, it says something else, or the job is none of its own: as a router that doesn't answer.
    for (const [id, answer] of [
      ["j1", () => new Response(null, { status: 204 })],
      ["j1", () => Response.json({ received: "4", stop: false, ended: false })],
      ["j2", () => Response.json({ received: 4, stop: false, ended: false })],
    ] as const) {
      says = answer;
      await expect(side.report(id, { at: 0, log: "" })).rejects.toThrow("no standby answers");
    }
  });

  it("has one that its router told it nothing of be refused where its commit would be asked for", async () => {
    const other = { ...asked, repo: "https://git.example/evil/web.git" };
    says = ({ ask }) => (ask === "next" ? gives(other) : Response.json({ received: 0, stop: false, ended: false }));
    starts();
    await until("the job", () => work.took.length > 0);
    expect(work.took[0]?.project).toBe("unknown");
    await side.report("j1", { at: 0, log: "" });
    const signal = new AbortController().signal;
    await expect(side.bundle("j1", "/nowhere/job.bundle", signal)).rejects.toThrow("told it of");
    await expect(side.bundle("j2", "/nowhere/job.bundle", signal)).rejects.toThrow("nothing is known of it here");
  });

  it("takes no more than it has room for, whatever it is given, and begins none once its user has it run none", async () => {
    let [free, on] = [2, true];
    const from: ToldStandby[] = [];
    const isOn = (one: ToldStandby) => {
      from.push(one);
      return on;
    };
    let count = 0;
    says = ({ ask }) =>
      ask === "next"
        ? gives({ ...asked, id: `j${++count}`, weight: count === 1 ? 3 : count === 4 ? 0 : 1 })
        : Response.json({ received: 0, stop: false, ended: false });
    const took = work.take;
    work.take = (job) => {
      took(job);
      free -= Math.max(1, job.weight);
    };
    starts({ free: () => free, isOn });
    await until("it to be given many", () => count > 6);
    // The first is more than there is, and those from the fourth on come to no room: one that says it takes none too.
    expect(work.took.map(({ id }) => id)).toEqual(["j2", "j3"]);
    expect(free).toBe(0);
    on = false;
    await side.report("j2", { at: 0, log: "" });
    const signal = new AbortController().signal;
    // Whoever is in use by then, or none: it is asked of the one that gave the job.
    const gave = told;
    told = undefined;
    const why = await side.bundle("j2", "/nowhere/job.bundle", signal).catch((error: Refusal) => error);
    expect(from).toEqual([gave as ToldStandby]);
    expect([why instanceof Refusal, (why as Refusal).message, (why as Refusal).state]).toEqual([
      ...[true, "its user has it run nothing more for the standby", "canceled"],
    ]);
  });

  it("asks anew soon after it has more room or less, and not again for each change", async () => {
    let free = 2;
    const over: string[] = [];
    says = async (body, request) => {
      await new Promise((resolve) => request.signal.addEventListener("abort", resolve));
      over.push(String(body.free));
      return Response.json({ version: VERSION });
    };
    const its = starts({ free: () => free, pace: 20 });
    // With none held, there is nothing to end.
    its.changed();
    await until("it to ask", () => heard.length === 1);
    its.changed();
    await Bun.sleep(200);
    expect(heard).toHaveLength(1);
    for (free of [1, 2, 0]) its.changed();
    await until("it to ask again", () => heard.length === 2);
    expect([over, heard[1]?.body.free]).toEqual([["2"], 0]);
    expect(said).toEqual([]);
  });

  it("stops what it runs as it ends, and doesn't wait long for its last word to be heard", async () => {
    says = () => gives();
    const last = Promise.withResolvers<string>();
    work.stop = async () => {
      says = () => new Promise(() => {});
      await side.report("j1", { at: 0, log: "" }).catch((error: Error) => last.resolve(error.name));
    };
    starts();
    await until("the job", () => work.took.length > 0);
    await link?.stop();
    link = undefined;
    expect(await last.promise).toBe("AbortError");
  });
});

describe("the repositories that a machine can read", () => {
  let folder: string;
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "tl-reads-"));
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  it("are asked of git now and then, of GitHub over HTTPS first", async () => {
    const asks: string[] = [];
    const can = new Set([
      "https://github.com/acme/web.git",
      "ssh://git@git.example/a.git",
      "git@github.com:acme/own.git",
    ]);
    const git: Git = async (args) => {
      const by = args.at(-2) as string;
      asks.push(args.join(" "));
      return { code: can.has(by) ? 0 : 128, out: "", err: "" };
    };
    let now = 0;
    const reads = new Reads(git, join(folder, "runs"), () => now);
    const all = [
      ...["git@github.com:acme/web.git", "git@github.com:acme/own.git", "ssh://git@git.example/a.git"],
      "https://git.example/private.git",
    ];
    const signal = new AbortController().signal;
    expect(await reads.of(all, signal)).toEqual(all.slice(0, 3));
    expect(asks.sort()).toEqual(
      [
        ...["https://github.com/acme/web.git", "https://github.com/acme/own.git", "git@github.com:acme/own.git"],
        ...["ssh://git@git.example/a.git", "https://git.example/private.git"],
      ]
        .map((by) => `ls-remote -q --end-of-options ${by} HEAD`)
        .sort(),
    );
    expect(all.map((repo) => reads.by(repo))).toEqual(["https://github.com/acme/web.git", ...all.slice(1)]);
    asks.length = 0;
    expect(await reads.of(all, signal)).toEqual(all.slice(0, 3));
    expect(asks).toEqual([]);
    // One that it couldn't read is asked for again sooner than one that it could.
    can.add("https://git.example/private.git");
    now += 31 * 60_000;
    expect(await reads.of(all, signal)).toEqual(all);
    expect(asks).toHaveLength(1);
    now += 30 * 60_000;
    can.clear();
    expect(await reads.of(all, signal)).toEqual(["https://git.example/private.git"]);
    // Ended in the middle: nothing is known by that.
    now += 31 * 60_000;
    can.add("ssh://git@git.example/a.git");
    expect(await reads.of(all, AbortSignal.abort())).toEqual(["https://git.example/private.git"]);
    expect(await reads.of(all, signal)).toEqual(["ssh://git@git.example/a.git"]);
  });
});

describe("a standby's machines", () => {
  const machine = { system: "linux", arch: "x64", slots: 4, containers: false, labels: ["fast"] };
  const standsFor: StandsFor = {
    router: { ...machine, name: "mac" },
    machines: [
      { ...machine, name: "phone", projects: [WEB], asks: PHONE, most: 1 },
      { ...machine, name: "nas", projects: null },
    ],
    ...{ targets: [], repositories: [] },
  };
  const word = (its: object, id = PHONE) => ({ machine: id, asked: JSON.stringify(its) });
  const next = { ask: "next", about, free: 5, jobs: ["j0"], reads: [WEB] };
  const signal = new AbortController().signal;

  it("are there for as long as they ask, as they say themselves; and what their router says of them holds", async () => {
    let gone = 0;
    const its = new StandbyMachines({ standsFor, onGone: () => gone++, now: () => 7, thereMs: 200, holdMs: 20 });
    const asks: unknown[] = [];
    let job: GivenJob | undefined;
    const work: Pick<RunnersWork, "next" | "report"> = {
      next: async (name, ask, over) => {
        asks.push([name, ask]);
        await new Promise((resolve) => over?.addEventListener("abort", resolve));
        return job;
      },
      report: (name, id, report) => {
        asks.push([name, id, report.at]);
        return { received: 0, stop: false, ended: false };
      },
    };
    const away = its.views();
    expect(away.map(({ name, connected }) => [name, connected])).toEqual([
      ["phone", false],
      ["nas", false],
    ]);
    // Heard for the first time by a report: what it is, isn't known.
    const report = { ask: "report", id: "j0", at: 3, log: "" };
    expect(await its.hear(word(report), () => work, signal)).toEqual({ received: 0, stop: false, ended: false });
    expect(its.views()).toEqual(away);
    expect(await its.hear(word(next), () => work, signal)).toEqual({ version: VERSION });
    expect(asks).toEqual([
      ["phone", "j0", 3],
      // No more slots than it has.
      ["phone", { free: 2, jobs: ["j0"] }],
    ]);
    const [phone, nas] = its.views();
    expect(nas).toEqual(away[1] as never);
    expect(phone).toEqual({
      ...(away[0] as (typeof away)[0]),
      ...{ connected: true, seenAt: 7, version: VERSION, arch: "arm64", slots: 2, used: 1, containers: true },
    });
    expect(phone).toMatchObject({ projects: [WEB], labels: ["fast"], most: 1 });
    // What it can be given from here: of a repository that it reads, and with what a script may have.
    const steps = (outputs: Record<string, string>) =>
      ({ spec: { needs: { build: { result: "success", outputs } } }, runsOn: [] }) as never;
    expect([
      its.gives("phone", { repo: WEB, steps: steps({ a: "1" }) }),
      its.gives("phone", { repo: WEB }),
      its.gives("phone", { repo: WEB, steps: steps({ a: "1; evil" }) }),
      its.gives("phone", { repo: "https://git.example/other.git" }),
      its.gives("phone", {}),
      its.gives("nas", { repo: WEB }),
    ]).toEqual([true, true, false, false, false, false]);
    // One with another Towerline is there, and gets no job.
    await its.hear(word({ ...next, about: { ...about, version: "0.1.0" } }), () => work, signal);
    expect([its.views()[0]?.connected, its.gives("phone", { repo: WEB })]).toEqual([true, false]);
    const { needs, ...rest } = asked;
    const spec = { needs, file: "ci.yml", command: "x" };
    job = { ...rest, project: "web", spec, container: { image: "x" } as never };
    expect(await its.hear(word(next), () => work, signal)).toEqual({ version: VERSION, job: asked });
    // A report says too that it is there.
    for (let i = 0; i < 4; i++) {
      await Bun.sleep(100);
      await its.hear(word(report), () => work, signal);
    }
    expect([its.views()[0]?.connected, gone]).toEqual([true, 0]);
    await until("it to be gone", () => gone === 1);
    expect(its.views()).toEqual(away);
    expect(its.gives("phone", { repo: WEB })).toBe(false);
    await its.hear(word(next), () => work, signal);
    its.stop();
    await Bun.sleep(300);
    expect(gone).toBe(1);
  });

  it("are with their router itself when it asks too, which has work of its own", async () => {
    const own = "f".repeat(32);
    const both = { ...standsFor, router: { ...standsFor.router, asks: own } };
    const its = new StandbyMachines({ standsFor: both, onGone: () => {}, now: () => 7, holdMs: 20 });
    expect(its.router().map(({ name, connected, projects }) => [name, connected, projects])).toEqual([
      ["mac", false, null],
    ]);
    expect(new StandbyMachines({ standsFor, onGone: () => {} }).router()).toEqual([]);
    const asks: unknown[] = [];
    const given: GivenJob = { ...asked, project: "web", spec: { needs: asked.needs }, locks: ["db"] } as never;
    const workOf = (isRouter: boolean): Pick<RunnersWork, "next" | "report"> => ({
      next: async (name) => {
        asks.push([name, isRouter]);
        return isRouter ? given : undefined;
      },
      report: () => ({ received: 0, stop: false, ended: false }),
    });
    // With the locks that it holds there: its own jobs wait for them too.
    expect(await its.hear(word(next, own), workOf, signal)).toEqual({
      version: VERSION,
      job: { ...asked, locks: ["db"] },
    });
    expect(await its.hear(word(next), workOf, signal)).toEqual({ version: VERSION });
    expect(asks).toEqual([
      ["mac", true],
      ["phone", false],
    ]);
    expect(its.router()).toMatchObject([{ name: "mac", connected: true, slots: 2, projects: null }]);
    expect(its.views().map(({ name, connected }) => [name, connected])).toEqual([
      ["phone", true],
      ["nas", false],
    ]);
    expect(its.gives("mac", { repo: WEB })).toBe(true);
    its.stop();
  });

  it("tell their router alone of the jobs there, which isn't one of them for that", async () => {
    const own = "f".repeat(32);
    const both = { ...standsFor, router: { ...standsFor.router, asks: own } };
    const its = new StandbyMachines({ standsFor: both, onGone: () => {} });
    const asks: unknown[] = [];
    const hear = (value: unknown) =>
      its.hear(
        value,
        () => ({}) as never,
        signal,
        async (what) => {
          asks.push(what);
          return Response.json({ job: "x" }, { status: 409 });
        },
      );
    const says = { status: 409, headers: {}, body: btoa('{"job":"x"}') };
    expect(await hear(word({ ask: "pushed" }, own))).toEqual(says);
    expect(await hear(word({ ask: "pushed", ref: "j1", what: "log", from: 5, by: "phone" }, own))).toEqual(says);
    expect(asks).toEqual([{}, { ref: "j1", what: "log", from: 5 }]);
    await expect(hear(word({ ask: "pushed", ref: "../x" }, own))).rejects.toThrow("asks of all jobs, or of one");
    await expect(hear(word({ ask: "pushed" }))).rejects.toThrow("asks for its next job, or reports on one");
    // Its router asks that awake or not: it says nothing of whether it has room for a job.
    expect([asks.length, its.router()[0]?.connected]).toEqual([2, false]);
  });

  it("are none but those that their router said ask, and say nothing else than one does", async () => {
    const its = new StandbyMachines({ standsFor, onGone: () => {} });
    const work = { next: async () => undefined, report: () => ({}) } as never;
    const why = (value: unknown) =>
      its
        .hear(value, () => work, signal)
        .then(
          () => "",
          (error: Error) => error.message,
        );
    for (const [value, said] of [
      ...[undefined, {}, { machine: PHONE }, word(next, "f".repeat(32)), word(next, "nas")].map((value) => [
        value,
        "no machine of its router's asks so",
      ]),
      [{ machine: PHONE, asked: "{" }, "JSON"],
      [word([]), "a machine says an object"],
      [word({}), "a machine asks for its next job, or reports on one"],
      [word({ ...next, about: {} }), "a machine says its `version`, `system` and `arch`"],
      [word({ ...next, free: "1" }), "`free` is a whole number"],
      [word({ ...next, reads: undefined }), "`reads` is a list of repositories"],
      [word({ ...next, reads: [1] }), "`reads` is a list of repositories"],
      [word({ ...next, reads: Array(201).fill(WEB) }), "`reads` is a list of repositories"],
      [word({ ask: "report", id: "j1", at: -1, log: "" }), "`at` is a whole number, 0 or more"],
      [word({ ask: "report", at: 0, log: "" }), "a report isn't one"],
    ] as [unknown, string][])
      expect(await why(value)).toContain(said);
    expect(its.views().some(({ connected }) => connected)).toBe(false);
  });
});
