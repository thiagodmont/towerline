import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Job } from "../src/model.ts";
import type { PushedThere } from "../src/network.ts";
import type { PushedJob } from "../src/pushed.ts";
import { backOf, jobsThere, type LsBack, lsStandby, lsText, lsView, statusText, statusView } from "../src/views.ts";
import {
  back,
  closedInfo,
  cloudInfo,
  coming,
  info,
  jobs,
  lsAt,
  lsExtra,
  passed,
  pushed,
  routed,
  running,
  standbyInfo,
} from "./fixtures/jobs.ts";

const sample = (name: string): unknown =>
  JSON.parse(readFileSync(join(import.meta.dir, "..", "docs", "samples", name), "utf8"));

describe("ls", () => {
  it("says about when a running job ends and a waiting one starts, from their usual times", () => {
    const view = lsView(info, jobs, lsExtra, lsAt);
    const text = lsText(view, lsAt);
    expect(text).toContain("running  web › e2e   jmxm8fcg7613925b0  for 1 min 59 s, about 11 s left");
    expect(text).toContain("waiting  api › unit  jmxm8fcot0cce706e  for 1 min 0 s, starts in about 11 s, 1st in line");
    expect(text).toContain("waiting  cli › test  jmxm8fd1a2b3c4d5e  for 50 s, starts in about 2 min, 2nd in line");
    // Later: the running one is past its usual time, and the first waiting one about to start.
    const late = lsText(view, 1_800_000_500_000);
    expect(late).toContain(", longer than usual (2 min 10 s)");
    expect(late).toContain(", starts about now, 1st in line");
    // No usual times (an agent from before them): no estimate.
    expect(lsText(lsView(info, jobs, {}, lsAt), lsAt)).not.toContain("about");
    expect(lsView(undefined, jobs, lsExtra, lsAt).targets[0]?.queued[0]?.startsAt).toBeNull();
    // A recent job that never ended isn't one.
    expect(lsView(info, [], { recent: [{ ...running }] }, lsAt).recent).toEqual([]);
  });

  it("shows what was pushed from here apart, and what ended there for an hour", () => {
    const one: PushedJob = {
      ...{ id: "j1", project: "web", name: "ci/check", commit: "a".repeat(40), branch: "main", repo: null, pr: null },
      ...{ weight: 1, report: false, targets: ["local"], state: "running", target: "local", machine: null },
      ...{ createdAt: lsAt - 60_000, startedAt: lsAt - 41_000, endedAt: null, exitCode: null, why: null },
      ...{ replacedBy: null, log: true, usualMs: 100_000 },
    };
    const ended = (id: string, ago: number): PushedJob => ({ ...one, id, state: "failed", endedAt: lsAt - ago });
    const view = (pushed: PushedThere) => lsView(info, [], { ...lsExtra, pushed }, lsAt);
    const list = {
      waiting: [],
      jobs: [
        one,
        { ...one, id: "j2", target: "machine", machine: "phone", usualMs: null },
        { ...one, id: "j3", target: null, state: "queued" as const, startedAt: null, branch: null },
        // The router's clock is ahead.
        { ...one, id: "j6", startedAt: lsAt + 9_000, usualMs: null },
        ended("j4", 59 * 60_000),
        ended("j5", 61 * 60_000),
      ],
      toCome: [{ project: "web", name: "ci/e2e", commit: null, after: ["ci/check", "ci/lint"] }],
    };
    const own = lsText(lsView(info, [], lsExtra, lsAt), lsAt);
    const text = lsText(view({ router: "mac", ...list }), lsAt);
    expect(text).toStartWith(own);
    expect(text.slice(own.length)).toBe(
      [
        "pushed from here, on the router mac",
        "  running  web › ci/check  j1  for 41 s on mac, about 59 s left  main",
        "  running  web › ci/check  j2  for 41 s on phone  main",
        "  waiting  web › ci/check  j3  for 1 min 0 s",
        "  running  web › ci/check  j6  for 0 s on mac  main",
        "  failed  web › ci/check  j4  59 min 0 s ago on mac  main",
        "  to come  web › ci/e2e    after ci/check, ci/lint",
        "",
      ].join("\n"),
    );
    // Its slots and counts are this machine's own.
    expect(view({ router: "mac", ...list })).toMatchObject({ running: 0, queued: 0, pushed: { why: null, ...list } });
    // Nothing there is nothing to say, and why it isn't known is.
    expect(lsText(view({ router: "mac", waiting: [], jobs: [ended("j5", 61 * 60_000)], toCome: [] }), lsAt)).toBe(own);
    expect(lsText(view({ router: "mac", why: "no\u001b[2J" }), lsAt)).toStartWith(
      `${own}pushed from here: the router mac can't be asked how it goes: no`,
    );
    expect(view({ router: "mac", why: "it is away" }).pushed).toEqual({
      ...{ router: "mac", why: "it is away" },
      ...{ waiting: [], jobs: [], toCome: [] },
    });
  });

  it("is what docs/samples shows: the menu bar and scripts read these", () => {
    expect(lsView(info, jobs, lsExtra, lsAt)).toEqual(sample("ls.json") as ReturnType<typeof lsView>);
    expect(lsView({ ...info, running: 0, queued: 0 }, [], { towerline: "0.1.0" })).toEqual(
      sample("ls-idle.json") as ReturnType<typeof lsView>,
    );
    // A machine that only routes: no slots.
    expect(lsView({ ...info, slots: 0, running: 0, queued: 0 }, [], { towerline: "0.1.0" })).toEqual(
      sample("ls-router.json") as ReturnType<typeof lsView>,
    );
    expect(lsView(undefined, [], { towerline: "0.1.0" })).toEqual(
      sample("ls-no-agent.json") as ReturnType<typeof lsView>,
    );
    expect(lsView(cloudInfo, jobs, { coming, towerline: "0.1.0" }, lsAt)).toEqual(
      sample("ls-to-come.json") as ReturnType<typeof lsView>,
    );
    // An agent kept out of folders, one that doesn't answer, and what was pushed from here.
    const idle = { ...info, running: 0, queued: 0 };
    for (const [name, view] of [
      ["ls-folders.json", lsView(closedInfo, [], { towerline: "0.1.0" }, lsAt)],
      ["ls-unanswered.json", lsView(undefined, [], { unanswered: true, towerline: "0.1.0" }, lsAt)],
      ["ls-pushed.json", lsView(idle, [], { pushed, towerline: "0.1.0" }, lsAt)],
      ["ls-standby.json", lsView(standbyInfo, [], { back: backOf(back) as LsBack, towerline: "0.1.0" }, lsAt)],
    ] as const) {
      expect(JSON.parse(JSON.stringify(view))).toEqual(sample(name) as object);
    }
    // A Towerline from before it said its version.
    expect(lsView(undefined, [])).not.toHaveProperty("towerline");
  });

  it("says what a standby does, once that is known", () => {
    const there = (running: number, waiting: number) => jobsThere({ running, waiting });
    expect([
      jobsThere(null),
      there(0, 0),
      there(1, 0),
      there(4, 0),
      there(0, 1),
      there(0, 2),
      there(1, 1),
      there(4, 2),
    ]).toEqual([
      ...[undefined, "nothing runs there", "1 job runs there", "4 jobs run there", "1 job waits there"],
      ...["2 jobs wait there", "1 job runs there, 1 waits", "4 jobs run there, 2 wait"],
    ]);
  });

  it("says how the standby is in a word, and why when it isn't well", () => {
    const { standby } = routed;
    type Its = NonNullable<typeof standby>;
    const is = (more: Partial<Its>, takes = true) => {
      const { on, is, since, why, paused, jobs } = lsStandby({ ...(standby as Its), ...more }, takes, 0);
      return [on, is, since, why, paused, jobs];
    };
    const prepared = { version: "0.32.0", sent: "x", why: "npm has none" };
    const jobs = { running: 1, waiting: 0 };
    expect([
      is({}),
      is({ paused: true }),
      is({ prepared: null }),
      is({ prepared }),
      is({ stands: { since: 5, why: null, jobs } }, false),
      is({ stands: { since: 5, why: "no room", jobs }, paused: true }),
      // That it can't be asked is all that is known.
      is({ wrong: "no network", stands: { since: 5, why: null, jobs }, prepared }),
      is({ address: "https://its.example" }),
      is({ address: null }),
    ]).toEqual([
      ["Cloudflare", "ready", null, null, false, null],
      ["Cloudflare", "paused", null, null, true, null],
      ["Cloudflare", "preparing", null, null, false, null],
      ["Cloudflare", "broken", null, "npm has none", false, null],
      ["Cloudflare", "there", 5, null, false, jobs],
      ["Cloudflare", "there", 5, "no room", true, null],
      ["Cloudflare", "silent", 5, "no network", false, null],
      [null, "ready", null, null, false, null],
      [null, "ready", null, null, false, null],
    ]);
    // With none set up, nothing is said of one.
    expect(Object.keys(lsView(info, [], {}, lsAt))).not.toContain("standby");
    expect(Object.keys(lsView(info, [], {}, lsAt))).not.toContain("back");
  });

  it("lists what a standby did apart from what ended here: those that didn't pass, then the last", () => {
    const came = backOf(back) as LsBack;
    const view = lsView(standbyInfo, [], { back: came, recent: [{ ...passed, id: "mine" }] }, lsAt);
    expect(view.recent.map(({ id }) => id)).toEqual(["mine"]);
    expect(view.back?.jobs.map(({ name }) => name)).toEqual([
      ...["ci/e2e", "ci/deploy", "ci/test", "ci/types", "ci/build"],
    ]);
    expect(view.back?.ended).toBe(7);
    // What didn't pass is first, also when others ended since.
    const late = { ...passed, name: "late", endedAt: lsAt };
    const its = backOf({ ...back, jobs: [late, ...back.jobs] });
    expect(its?.jobs.slice(0, 3).map(({ name }) => name)).toEqual(["ci/e2e", "ci/deploy", "late"]);
    // One that only waited there is none of them: it runs here now, or a newer run has it.
    const waited = { ...passed, state: "canceled" as const, cut: true as const, startedAt: null };
    const { cut: _, ...replaced } = { ...waited, replacedBy: "jnewer" };
    expect(backOf({ ...back, jobs: [waited, replaced, ...back.jobs] })).toEqual(came);
    expect(backOf({ ...back, jobs: [waited, replaced] })).toBeUndefined();
    // One that was replaced as it ran is.
    expect(backOf({ ...back, jobs: [{ ...replaced, startedAt: lsAt - 9 }] })?.ended).toBe(1);
    // One that goes on still is among what runs; with none that ended there is nothing to say.
    const going = back.jobs.map((job) => ({ ...job, state: "running" as const, endedAt: null }));
    expect(backOf({ ...back, jobs: going })).toBeUndefined();
  });

  it("says of a job of weight 0 that it takes no slot, and gives it no place in the line", () => {
    const [ran, first, second] = jobs as [Job, Job, Job];
    const tiny = { ...first, id: "tiny", name: "changes", weight: 0 };
    const view = lsView(info, [ran, { ...ran, id: "tiny2", weight: 0 }, tiny, first, second], {}, lsAt);
    expect(view.targets[0]).toMatchObject({ used: 1, queued: [{ position: null }, { position: 1 }, { position: 2 }] });
    const text = lsText(view, lsAt);
    expect(text).toContain("local: 1 of 2 slots in use\n");
    expect(text).toMatch(/running {2}web › e2e +tiny2 {2}for 1 min 59 s, takes no slot {2}fix/);
    expect(text).toMatch(/waiting {2}api › changes +tiny {2}for 1 min 0 s, takes no slot\n/);
    // For a cloud first, it is in line there.
    const cloud = lsView(info, [{ ...tiny, targets: ["instabox", "local"] }], {}, lsAt);
    expect(lsText(cloud, lsAt)).toContain("for 1 min 0 s, 1st in line\n");
    // And it takes one place there while it runs, as on another of the user's machines.
    for (const target of ["instabox", "machine"]) {
      const there = lsView(info, [{ ...ran, weight: 0, targets: [target], target }], {}, lsAt);
      expect(there.targets.find((t) => t.name === target)?.used).toBe(1);
    }
  });

  it("says the target a lock is for, when it is for that one only", () => {
    const locksOn = { local: ["web:db"], machine: ["gpu", "web:db"] };
    const holds = { ...running, locks: [], locksOn };
    const waits = { ...(jobs[2] as Job), locksOn };
    const view = lsView(info, [holds, waits], {}, lsAt);
    expect(view.targets[0]?.queued[0]).toMatchObject({
      locks: ["port:8787"],
      locksOn,
      waitsFor: { lock: "web:db", on: "local", job: { id: running.id } },
    });
    expect(lsText(view, lsAt)).toContain(", for the lock web:db on local, held by web › e2e\n");
    expect(statusText(waits, lsAt)).toContain("\nlocks      port:8787, gpu on machine, web:db on local and machine\n");
    const sized = { ...waits, steps: { spec: {}, runsOn: [], sizes: { instabox: "8x16" } } };
    expect(statusText(sized, lsAt)).toContain("\nsize       8x16 on instabox\n");
    expect([statusView(sized).job.sizes, statusView(waits).job.sizes]).toEqual([{ instabox: "8x16" }, {}]);
    expect(statusView(waits).job.locksOn).toEqual(locksOn);
    // A target that can't run jobs now keeps no one waiting for its locks.
    const cloud = { ...waits, id: "c", targets: ["github", "local"], locks: [], locksOn: { github: ["quota"] } };
    const after = { ...cloud, id: "d" };
    expect(lsView(info, [cloud, after]).targets.find((t) => t.name === "github")?.queued[1]?.waitsFor).not.toBeNull();
    const away = lsView(cloudInfo, [cloud, after]).targets.find((t) => t.name === "github");
    expect(away?.queued.map((j) => j.waitsFor)).toEqual([null, null]);
  });

  it("lists the jobs that runs are still to queue under their first target, and an idle cloud's room", () => {
    const view = lsView(cloudInfo, jobs, { coming }, lsAt);
    const text = lsText(view, lsAt);
    expect(text).toContain("  to come  web › ci/passed  after ci/browser  fix/login\n");
    // The pull request found for a job it waits for is its own. GitHub can't run jobs and has none: not said.
    expect(text).toEndWith(
      "instabox: 0 of 1 in use\n  to come  web › ci/browser  after e2e (running), unit (1st in line here)  fix/login #12\n",
    );
    expect(view).toMatchObject({ running: 1, queued: 2 });
    // What only waits for the user's machines, on a standby: no job of its run is in the queue.
    const alone = { name: "ci/mine", targets: ["instabox"], after: [] };
    const waits = (job: object) =>
      lsText(lsView(cloudInfo, [], { coming: [{ project: "web", jobs: [{ ...alone, ...job }] }] }), lsAt);
    expect(waits({ away: ["mac"] })).toContain("  to come  web › ci/mine  for mac, which is away\n");
    expect(waits({})).toContain("  to come  web › ci/mine  as its run was cut short: it goes on in a moment\n");
    expect(lsText(lsView(cloudInfo, []), lsAt)).toBe(
      "local: 0 of 2 slots in use\n  nothing runs or waits\ninstabox: 0 of 1 in use\n",
    );
    // How each job it waits for is, wherever it waits.
    const [, unit] = jobs as [Job, Job];
    const after = (job: Partial<Job>) => {
      const its = { ...unit, ...job };
      const run = { project: "web", jobs: [{ name: "x", targets: [], after: [{ name: "a", jobs: [its.id] }] }] };
      return /after (.*)\n/.exec(lsText(lsView(info, [its], { coming: [run] }, lsAt), lsAt))?.[1];
    };
    expect(after({ targets: ["instabox"] })).toBe("a (1st in line for instabox)");
    expect(after({ targets: ["machine"] })).toBe("a (1st in line for another of your machines)");
    expect(after({ weight: 0 })).toBe("a (waiting)");
  });

  it("lists a waiting job where it may run: not here, when this machine doesn't have its labels", () => {
    const here = { ...info, targets: [{ name: "local", slots: 2, labels: ["db"] }, { name: "machine" }] };
    const waits = { ...(jobs[1] as Job), targets: ["local", "machine"], labels: ["chrome"], weight: 0 };
    const run = { project: "web", jobs: [{ name: "x", targets: [], after: [{ name: "a", jobs: [waits.id] }] }] };
    const view = lsView(here, [waits], { coming: [run] }, lsAt);
    expect(view.targets.find((t) => t.name === "machine")?.queued).toMatchObject([{ id: waits.id, position: 1 }]);
    const text = lsText(view, lsAt);
    expect(text).toContain("1st in line for another of your machines");
    expect(text).toContain("after a (1st in line for another of your machines)");
    expect(text).not.toContain("takes no slot");
    // One that has them is listed here, as is any while the agent doesn't say what this machine has.
    for (const of of [{ ...here, targets: [{ name: "local", labels: ["chrome"] }] }, info]) {
      expect(lsView(of, [waits], {}, lsAt).targets[0]).toMatchObject({ name: "local", queued: [{ id: waits.id }] });
    }
    // The machines it waits for, while none of them is there.
    const away = lsView(here, [waits], { away: { [waits.id]: ["mini", "nas"] } }, lsAt);
    expect(lsText(away, lsAt)).toContain(", 1st in line, for mini or nas, which are away\n");
  });

  it("names the machine that runs a job of `machine`, there and in its status", () => {
    const there = { ...running, target: "machine", targets: ["local", "machine"], remote: { id: "phone" } };
    const view = lsView(info, [there], {}, lsAt);
    expect(view.targets[1]).toMatchObject({ name: "machine", slots: null, running: [{ machine: "phone" }] });
    // In words the user's machines are one target: this one's slots, then the jobs of all of them.
    expect(lsText(view, lsAt)).toBe(
      "local: 0 of 2 slots in use, 1 job on your other machines\n  running  web › e2e  jmxm8fcg7613925b0  for 1 min 59 s on phone  fix/login #12\n",
    );
    const only = { ...(jobs[1] as Job), targets: ["machine"] };
    const waits = lsText(lsView(info, [there, { ...there, id: "two" }, only], {}, lsAt), lsAt);
    expect(waits).toContain("2 jobs on your other machines\n");
    expect(waits).toContain("1st in line for another of your machines");
    expect(statusText(there, lsAt)).toContain("started    1 min 59 s ago, on phone\n");
    expect(statusView(there).job).toMatchObject({ target: "machine", machine: "phone" });
    // A provider's id is no machine's name; nor has a job one before a machine took it.
    expect(statusView({ ...there, target: "boat" }).job.machine).toBeNull();
    expect(statusView({ ...running, target: "machine" }).job.machine).toBeNull();
  });

  it("groups what runs and waits by target, each waiting job under the target it wants first", () => {
    const view = lsView(info, [
      ...jobs,
      { ...running, id: "remote1", target: "mac-mini", targets: ["mac-mini"] },
      { ...(jobs[1] as Job), id: "remote2", targets: ["mac-mini", "local"] },
      { ...(jobs[2] as Job), id: "nowhere", targets: [] },
      { ...passed, id: "done" },
    ]);
    expect(view.targets.map((t) => [t.name, t.slots, t.used, t.running.length, t.queued.length])).toEqual([
      ["local", 2, 1, 1, 3],
      ["mac-mini", null, 1, 1, 1],
    ]);
    expect(view.targets[0]?.queued.map((j) => [j.id, j.position])).toEqual([
      ["jmxm8fcot0cce706e", 1],
      ["jmxm8fd1a2b3c4d5e", 2],
      ["nowhere", 3],
    ]);
    expect(view).toMatchObject({ running: 2, queued: 4 });
  });

  it("says, in words, what runs and waits on each target, and for how long", () => {
    const now = 1_800_000_190_000;
    expect(lsText(lsView(info, jobs), now)).toBe(
      [
        "local: 1 of 2 slots in use",
        "  running  web › e2e   jmxm8fcg7613925b0  for 2 min 9 s  fix/login #12",
        "  waiting  api › unit  jmxm8fcot0cce706e  for 1 min 10 s, 1st in line",
        "  waiting  cli › test  jmxm8fd1a2b3c4d5e  for 1 min 0 s, 2nd in line, for the lock port:8787, held by web › e2e",
        "",
      ].join("\n"),
    );
    expect(lsText(lsView({ ...info, slots: 1 }, []), now)).toBe("local: 0 of 1 slot in use\n  nothing runs or waits\n");
    expect(lsText(lsView({ ...info, slots: 0 }, []), now)).toBe("local: no slots\n  nothing runs or waits\n");
    expect(lsText(lsView(undefined, []), now)).toBe("no agent runs: nothing runs or waits\n");
  });

  it("shows another job's words safely, and counts its place in line in English", () => {
    const many = Array.from({ length: 23 }, (_, i) => ({ ...(jobs[2] as Job), id: `q${i + 1}` }));
    const text = lsText(lsView(info, [{ ...running, name: "e2e\u001b[2J" }, ...many]), 1_800_000_190_000);
    expect(text).toContain("web › e2e?[2J");
    const { pr: _, ...noPr } = running;
    const branchOnly = lsText(lsView(info, [{ ...noPr, branch: "a\u001bb" }]), 1_800_000_190_000);
    expect(branchOnly).toContain("for 2 min 9 s  a?b\n");
    for (const place of ["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "23rd"]) {
      expect(text).toContain(`, ${place} in line`);
    }
  });
});

describe("status", () => {
  it("is what docs/samples shows, every field there", () => {
    expect(statusView(passed)).toEqual(sample("status.json") as ReturnType<typeof statusView>);
    const { commit: _, branch: _b, repo: _r, pr: _p, ...bare } = passed;
    expect(statusView(bare).job).toMatchObject({ commit: null, branch: null, repo: null, pr: null });
  });

  it("says that a job waits for a machine of its provider's, and why one never ran", () => {
    const now = 1_800_000_360_000;
    const there = { ...running, target: "github", remote: { id: "7", waits: true as const } };
    expect(statusText(there, now)).toContain("\nwaits      for a machine on `github`\n");
    expect(statusText({ ...there, remote: { id: "7" } }, now)).not.toContain("waits ");
    const why = "it couldn't start on `github`: \u001b[31mno payments";
    const never = { ...passed, state: "failed" as const, exitCode: null, why };
    expect(statusText(never, now)).toMatch(/\nwhy {8}it couldn't start on `github`: [^\u001b]*no payments\n/);
    expect(statusView(never).job.why).toBe(why);
  });

  it("says the lock a waiting job waits for, and which job holds it or will have it first", () => {
    const now = 1_800_000_360_000;
    const waiting = jobs[2] as Job;
    const held = statusText(waiting, now, { lock: "port:8787", by: running });
    expect(held).toContain("\nwaits      for the lock port:8787, held by web › e2e (jmxm8fcg7613925b0)\n");
    expect(held).toContain("\nlocks      port:8787\n");
    const after = statusView(waiting, { lock: "port:8787", by: jobs[1] as Job }).job.waitsFor;
    expect(after).toEqual({
      lock: "port:8787",
      on: null,
      job: { id: "jmxm8fcot0cce706e", project: "api", name: "unit", state: "queued" },
    });
    expect(statusText(waiting, now, { lock: "port:8787", by: jobs[1] as Job })).toContain("after api › unit");
    expect(statusView(passed).job.waitsFor).toBeNull();
  });

  it("says a job in words: how it is, what it runs, and when", () => {
    const now = 1_800_000_360_000;
    expect(statusText(passed, now)).toBe(
      [
        "jmxm8fcg7613925b0  web › e2e",
        "state      passed",
        "command    pnpm e2e",
        "commit     4e3f386b6521138b8ff3e3fc20ebdf1810c007f7",
        "branch     fix/login",
        "pr         #12 https://github.com/acme/web/pull/12",
        "repo       https://github.com/acme/web.git",
        "locks      port:8787",
        "queued     5 min 0 s ago",
        "started    4 min 59 s ago, on local",
        "ended      1 min 0 s ago",
        "exit code  0",
        "cpu        p95 62%, average 41% of the machine",
        "memory     peak 1.2 GB",
        "machine    18% busy while it waited",
        "log        /Users/me/Library/Application Support/towerline/logs/jmxm8fcg7613925b0.log",
        "",
      ].join("\n"),
    );
    // A run that measured only some of it says only that.
    const { cpuP95: _p95, peakRss: _peak, waitLoad: _load, ...average } = passed;
    expect(statusText(average, now)).toContain("cpu        average 41% of the machine\n");
    expect(statusText(average, now)).not.toContain("memory");
    expect(statusText(average, now)).not.toContain("machine    ");
    expect(statusText({ ...passed, log: null }, now)).toContain(
      "log        none: its output went only where it was going (`towerline run --log` keeps it)\n",
    );
    expect(statusText(running, now)).toContain("state      running, for 4 min 59 s\n");
    const waiting = jobs[1] as Job;
    const text = statusText({ ...waiting, log: "https://ci.example/42" }, now);
    expect(text).toContain("state      waiting, for 4 min 0 s\n");
    expect(text).toContain("weight     2\n");
    expect(text).toContain("log        https://ci.example/42\n");
    expect(text).not.toContain("commit");
    expect(text).not.toContain("branch");
    expect(statusText({ ...passed, pr: { number: 7, url: null } }, now)).toContain("pr         #7\n");
    expect(statusText({ ...passed, dirty: true }, now)).toContain(
      "commit     4e3f386b6521138b8ff3e3fc20ebdf1810c007f7, with changes to tracked files\n",
    );
    expect(statusView({ ...passed, dirty: true }).job.dirty).toBe(true);
    expect(statusText({ ...passed, report: true }, now)).toContain(
      "reports    its status on its commit, as towerline/e2e\n",
    );
    expect(statusView({ ...passed, report: true }).job.report).toBe(true);
    const replaced = { ...passed, state: "canceled" as const, replacedBy: "jnewer" };
    expect(statusText(replaced, now)).toContain("replaced   by a newer run of this job, jnewer\n");
    expect(statusView(replaced).job.replacedBy).toBe("jnewer");
  });
});
