import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ConfigView } from "../src/configure.ts";
import { choicesOf } from "../src/filter.ts";
import { historyView, statsView } from "../src/history.ts";
import { escape, html, route } from "../src/html.ts";
import { type MachineView, viewOf } from "../src/machines.ts";
import type { Job } from "../src/model.ts";
import {
  type Clouds,
  type JobTimes,
  noPushedPage,
  noRunPage,
  type PushedView,
  performancePage,
  pushedPage,
  queuePage,
  type RunsFilter,
  type RunsView,
  routerPage,
  runPage,
  runsPage,
  settingsPage,
  signalsPage,
  sparkline,
  ticks,
  trip,
} from "../src/pages.ts";
import type { PushedList } from "../src/pushed.ts";
import { asJob } from "../src/pushed.ts";
import type { KnownTarget } from "../src/routing.ts";
import type { KeysView, KeyView } from "../src/savedkeys.ts";
import { type Signal, type SignalsView, signalsView } from "../src/signals.ts";
import { type LsTarget, lsStandby, lsView, statusView } from "../src/views.ts";
import {
  back,
  cloudInfo,
  history,
  historyAt,
  info,
  jobs,
  lsAt,
  passed,
  pushed,
  routed,
  signalJobs,
  signalsAt,
} from "./fixtures/jobs.ts";

const WEEK = 7 * 24 * 3600_000;
const H = 3600_000;
/** Times as UTC's clock: what the agent's own says is tested with its server. */
const clock = (ms: number, seconds = false) => new Date(ms).toISOString().slice(11, seconds ? 19 : 16);
const HOSTILE = `<script>alert("x")</script>&'`;

describe("HTML", () => {
  it("escapes what goes in it, but other templates and lists of them", () => {
    expect(escape(`<a href="x">'&'</a>\u0007\n`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;?\n");
    const inner = html`<b>${"<i>"}</b>`;
    expect(html`<p>${inner}${[html`<br>`, "&", null, undefined, false, 3]}</p>`.toString()).toBe(
      "<p><b>&lt;i&gt;</b><br>&amp;3</p>",
    );
  });

  it("links to a page with its query, leaving out what is empty", () => {
    expect(route("/")).toBe("#/");
    expect(route("/", { project: "web app", name: "", state: undefined, since: "7d" })).toBe(
      "#/?project=web+app&since=7d",
    );
  });
});

describe("the runs page", () => {
  const ls = lsView(info, jobs, { usual: { jmxm8fcg7613925b0: 130_000 } }, historyAt);
  const week = historyView(history, historyAt, { stretch: WEEK, limit: 200 });
  const empty = historyView([], historyAt, { stretch: WEEK, limit: 200 });
  const none = { projects: [], branches: [], pulls: [], names: [] };
  const shown = (view: Partial<RunsView>, filter: Partial<RunsFilter> = {}) =>
    runsPage(
      { ls, machines: [], history: empty, ended: { all: 0, states: {} }, choices: none, ...view },
      { since: "7d", ...filter },
      historyAt,
      clock,
    ).text;

  it("says that the standby has the pushes only while it does, and what it did once that is here", () => {
    const { standby } = routed;
    const of = (more: Partial<NonNullable<typeof standby>>, takes: boolean) =>
      shown({
        ls: { ...ls, standby: lsStandby({ ...(standby as NonNullable<typeof standby>), ...more }, takes, 0, "desk") },
      });
    const stands = { since: historyAt - 5 * H - 12 * 60_000, why: null, jobs: null };
    const has = "<h2>The standby has your pushes</h2>";
    expect(of({ stands }, false)).toContain(
      `${has}<p>On Cloudflare for 5 h 12 min. desk takes them back in a minute, with all that it did.</p>`,
    );
    expect(of({ stands, address: null }, false)).toContain("<p>For 5 h 12 min. desk takes");
    // Lent, it has them until they are taken back, however long it is there.
    const lent = { stands: { ...stands, jobs: { running: 4, waiting: 2 } }, lent: historyAt - 12 * 60_000 };
    const back1 = '<a href="#/router">Take them back on the Router page</a></p>';
    expect(of(lent, false)).toContain(
      `${has}<p>On Cloudflare for 12 min, as you asked: 4 jobs run there, 2 wait. ${back1}`,
    );
    expect(of({ ...lent, stands }, false)).toContain(`${has}<p>On Cloudflare for 12 min, as you asked. ${back1}`);
    for (const page of [of({ stands }, true), of({}, false), of({ wrong: "no network", stands }, false), shown({})])
      expect(page).not.toContain(has);
    expect(
      shown({ back, ls: { ...ls, standby: lsStandby(standby as NonNullable<typeof standby>, true, 0, "desk") } }),
    ).toContain("<h2>While desk was away <span>");
    const page = shown({ back });
    const list = page.slice(page.indexOf('<section class="standby away">'));
    expect(list).toStartWith(
      '<section class="standby away"><h2>While this machine was away <span>5 h 12 min, 7 jobs</span></h2><ul><li><span class="st failed">failed, exit 1</span><span><a class="job" href="#/runs/jmxm8b500000000000">web › ci/e2e</a> <span class="sub">on Instabox, <a href="#/?project=web&amp;branch=main&amp;since=7d"><code>main</code></a> <code class="quiet">4e3f386</code></span></span><span class="time">4 h ago, ran 2 min 59 s</span></li>',
    );
    // What never ran was on no target, and took no time.
    expect(list).toContain('ci/deploy</a> <span class="sub"><a href');
    expect(list).toContain('<span class="time">4 h ago</span>');
    expect(list).toContain('aria-expanded="false" aria-controls="away-more">4 more, all passed</button>');
    expect(list.match(/<li>/g)?.length).toBeGreaterThanOrEqual(7);
    // Those that didn't pass past the first few are said; few enough are all there.
    const bad = back.jobs.map((job) => ({ ...job, state: "failed" as const }));
    expect(shown({ back: { ...back, jobs: bad } })).toContain(">4 more, 4 of them didn&#39;t pass</button>");
    expect(shown({ back: { ...back, jobs: bad.slice(0, 3) } })).not.toContain("away-more");
    expect(shown({ back: { ...back, jobs: [] } })).not.toContain("was away");
    // When one that was lost stopped isn't known: only when that was noticed.
    const lost = shown({ back: { ...back, jobs: [{ ...(back.jobs[0] as Job), state: "lost" as const }] } });
    expect(lost.slice(lost.indexOf("was away"))).toMatch(/<span class="time">\d+ h ago<\/span>/);
  });

  it("shows what runs and waits on the line, with each target's branch", () => {
    const page = shown({});
    expect(page).toContain('<div class="branch t-local"><h3>Local<span>1 of 2 slots in use</span></h3>');
    expect(page).toContain('<a class="job" href="#/runs/jmxm8fcg7613925b0">web › e2e</a>');
    expect(page).toContain("over its usual 2 min 10 s");
    expect(page).toContain('aria-label="100% of its usual time"');
    expect(page).toContain("<h3>2 waiting</h3>");
    expect(page).toContain(
      '<span class="station">1</span><a class="job" href="#/runs/jmxm8fcot0cce706e">api › unit</a>',
    );
    expect(page).toContain("Waits for the lock port:8787, held by web › e2e");
    expect(page).toContain("Waits for a slot on Local");
    // Elsewhere too: a target with no slots to count, one that isn't known, and a job with no usual time.
    const [running] = jobs as [Job];
    const away = (id: string, target: string, state: Job["state"]) =>
      ({ ...running, id, target: state === "queued" ? null : target, targets: [target], state, locks: [] }) as Job;
    const cloud = [away("jb", "boat", "running"), away("jm", "mars", "running"), away("jg", "github", "queued")];
    const elsewhere = shown({ ls: lsView(info, cloud, {}, historyAt) });
    expect(elsewhere).toContain('<div class="branch t-boat"><h3>Boat<span>1 running</span></h3>');
    expect(elsewhere).toContain('<div class="branch t-other"><h3>mars<span>1 running</span></h3>');
    expect(elsewhere).toContain("Waits for GitHub</div>");
    expect(elsewhere).not.toContain("of its usual time");
    // On one of the user's machines: which.
    const phone = { ...away("jp", "machine", "running"), remote: { id: "phone<" } };
    const there = shown({ ls: lsView(info, [phone], {}, historyAt) });
    expect(there).toContain('<div class="branch t-local"><h3>Local<span>this machine 0 of 2 slots</span></h3>');
    expect(there).toContain('<div class="time">on phone&lt;, ');
    // They are one target with this one: each with its slots, and what waits for another only says so.
    const about = { version: "1.0.0", system: "linux", arch: "arm64", slots: 1, used: 1 };
    const runner = { router: false, runner: true };
    const machines = [
      viewOf("mac", { router: true, runner: true }, { here: true, connected: true, seenAt: null }, about),
      viewOf("phone<", runner, { connected: true, seenAt: 0 }, about),
      viewOf("tower", runner, { connected: false, seenAt: 0 }, about),
    ];
    const both = lsView(info, [running, phone, away("jw", "machine", "queued")], {}, historyAt);
    const one = shown({ ls: both, machines });
    expect(one.match(/class="branch /g)).toHaveLength(1);
    expect(one).toContain(
      "<h3>Local<span>this machine 1 of 2 slots, phone&lt; 1 of 1, tower not connected</span></h3>",
    );
    expect(one).toContain("Waits for another of your machines</div>");
    expect(shown({ ls: lsView(info, [], {}, historyAt), machines })).toContain(
      "Local: this machine 0 of 2 slots, phone&lt; 1 of 1, tower not connected<",
    );
    expect(shown({ ls: lsView({ ...info, slots: 0 }, [phone], {}, historyAt), machines })).toContain(
      "<span>this machine no slots, phone&lt; 1 of 1,",
    );
    // With no slots here and nothing on the others, theirs are still said; alone, it has nothing to show.
    const sends = lsView({ ...info, slots: 0 }, [away("jb", "boat", "running")], {}, historyAt);
    expect(shown({ ls: sends, machines })).toContain(
      "<span>this machine no slots, phone&lt; 1 of 1, tower not connected<",
    );
    expect(shown({ ls: sends })).not.toContain("<h3>Local<");
    // Where this one runs another's jobs, that one isn't among them.
    const [mac] = machines as [(typeof machines)[0]];
    expect(shown({ machines: [{ ...mac, here: false }] })).toContain("<h3>Local<span>1 of 2 slots in use</span></h3>");
    // With nothing waiting there is no such side.
    expect(shown({ ls: lsView(info, [running], {}, historyAt) })).toContain(
      '<div class="now none-wait"><div class="line">',
    );
  });

  it("shows the jobs to come at the end of their target, the first three by name", () => {
    /** So many jobs of a run to come on Instabox, each after `ci/build`. */
    const toCome = (n: number) => {
      const names = Array.from({ length: n }, (_, i) => `ci/e2e (${i + 1}/${n})`);
      const its = names.map((name) => ({ name, targets: ["instabox"], after: [{ name: "ci/build", jobs: [] }] }));
      return shown({ ls: lsView(cloudInfo, [], { coming: [{ project: "web", commit: "c", jobs: its }] }, historyAt) });
    };
    const three = toCome(3);
    expect(three).toContain('<div class="branch t-instabox"><h3>Instabox<span>0 of 1 in use</span></h3>');
    expect(three).toContain(
      '<li class="come"><div><span class="next"></span><span class="job">web › ci/e2e (1/3)</span>',
    );
    expect(three.match(/to come, after ci\/build/g)).toHaveLength(3);
    // Nothing waits: they hold no place in the line.
    expect(three).toContain('<div class="now none-wait">');
    expect(three).not.toContain("<button");
    // The rest are behind a button that says how many.
    const ten = toCome(10);
    const [before, after] = ten.split("<button") as [string, string];
    expect(before.match(/class="job">web › ci/g)).toHaveLength(3);
    expect(after).toContain('aria-expanded="false" aria-controls="come-instabox">7 more to come</button>');
    expect(after).toContain('<li class="rest" id="come-instabox" hidden>');
    expect(after.match(/class="job">web › ci/g)).toHaveLength(7);
  });

  it("shows what was pushed from here apart, with how each goes on its router", () => {
    const { waiting, jobs: there, toCome } = pushed as PushedList & { router: string };
    const its = (more: Partial<PushedView> = {}) => {
      const to = toCome.map((job) => ({ ...job, branch: null, pr: null }));
      const view = { router: "studio", why: null, waiting, jobs: there, toCome: to, ...more };
      const page = runsPage(
        {
          ...{ ls: lsView(info, [], {}, lsAt), machines: [], history: empty, choices: none },
          ...{ ended: { all: 0, states: {} }, pushed: view },
        },
        { since: "7d" },
        lsAt,
        clock,
      ).text;
      return /<section class="there">.*?<\/section>/s.exec(page)?.[0] ?? "";
    };
    const all = its();
    expect(all).toContain("waits for 8 s, until its remote has that commit</div>");
    expect(all).toContain('<a class="job" href="#/pushed/jmxm80a0000000000">web › ci/check</a>');
    expect(all).toContain('aria-label="63% of its usual time"');
    expect(all).toContain('on studio, 2 min 30 s, <span class="quiet">about 1 min 30 s left</span>');
    expect(all).toContain('<div class="time">on GitHub, 1 min 20 s</div>');
    expect(all).toContain('<div class="time">waits for 2 min 40 s</div>');
    expect(all).toContain("to come, after ci/check, ci/browser");
    expect(all).toMatch(
      /failed, exit 2<\/span> <a [^>]+>web › ci\/types<\/a> <span class="quiet">7 min ago, ran 55 s</,
    );
    // One that ended before it started, and one a machine runs that isn't the router.
    const [one] = there as [(typeof there)[0]];
    const canceled = { ...one, state: "canceled" as const, startedAt: null, endedAt: lsAt - 60_000 };
    expect(its({ jobs: [canceled] })).toContain('<span class="quiet">1 min ago</span>');
    expect(its({ jobs: [{ ...one, target: "machine", machine: "phone" }] })).toContain("on phone, 2 min 30 s");
    expect(its({ waiting: [], jobs: [], toCome: [] })).toBe("");
    // Its words are another machine's: never HTML.
    const named = { ...one, id: HOSTILE, project: HOSTILE, name: HOSTILE, branch: HOSTILE, machine: HOSTILE };
    const [push] = waiting as [(typeof waiting)[0]];
    const coming = [{ project: HOSTILE, name: HOSTILE, commit: null, branch: null, pr: null, after: [HOSTILE] }];
    for (const hostile of [
      its({ router: HOSTILE, jobs: [named], waiting: [{ ...push, what: HOSTILE, commit: "<b>" }], toCome: coming }),
      its({ router: HOSTILE, why: HOSTILE }),
    ]) {
      expect(hostile).toContain("&lt;script&gt;");
      expect(hostile).not.toMatch(/<script|<b>/);
    }
  });

  it("shows the jobs that ended, with the filters chosen", () => {
    const page = shown(
      {
        history: week,
        ended: { all: 5, states: { passed: 3, failed: 1, replaced: 1 } },
        choices: choicesOf(history),
      },
      { project: "web" },
    );
    expect(page).toContain('<label class="on">Project <select name="project">');
    expect(page).toContain("<label>Branch <input");
    expect(page).toContain('<option value="web" selected>web</option>');
    expect(page).toContain('<a href="#/?project=web&amp;since=7d" aria-current="true">7 days</a>');
    expect(page).toContain('<a href="#/?project=web&amp;since=24h">24 hours</a>');
    expect(page).toContain('<a href="#/?project=web&amp;since=7d" aria-current="true">All <b>5</b></a>');
    expect(page).toContain('<a href="#/?project=web&amp;state=failed&amp;since=7d">Failed <b>1</b></a>');
    expect(page).toContain("Lost <b>0</b>");
    // What the filters suggest: a pull request says its branch.
    expect(page).toContain('<option value="fix/login"></option>');
    expect(page).toContain('<option value="#12">fix/login</option>');
    expect(page).toContain('<a href="#/?since=7d">Clear filters</a>');
    expect(page).toContain('<span class="st failed">failed, exit 1</span>');
    expect(page).toMatch(/<span class="st replaced"><svg .*<\/svg>replaced<\/span>/);
    // A branch and a pull request lead to their runs; a job says where it ran, or that it never did.
    expect(page).toContain(
      '<a href="#/?project=web&amp;branch=fix%2Flogin&amp;since=7d"><code>fix/login</code></a> <a href="#/?project=web&amp;pr=12&amp;since=7d">#12</a> <code class="quiet">9f8e7d6</code>',
    );
    expect(page).toContain('<span class="dot t-local"></span>This machine</span></td>');
    expect(page).toContain('<td class="wide">-</td>');
    expect(page).toContain('<td class="n wide quiet">60%</td><td class="n wide quiet">1.1 GB</td>');
  });

  it("puts a push's jobs together, open when one of them asks to be looked at", () => {
    const end = historyAt - 60_000;
    const job = (id: string, fields: Partial<Job> = {}) =>
      ({ ...passed, id, name: id, commit: "aaaaaaa1", endedAt: end, ...fields }) as Job;
    const page = (of: Job[], filter: Partial<RunsFilter> = {}) =>
      shown({ history: historyView(of, historyAt, { stretch: WEEK, limit: 200 }) }, filter);
    const bad = job("bad", { commit: "bbbbbbb2", state: "failed", exitCode: 1, endedAt: end - 1000 });
    const other = job("other", { commit: "bbbbbbb2", endedAt: end - 2000 });
    const two = page([job("lint"), job("unit"), bad, other]);
    expect(two.match(/data-push=/g)).toHaveLength(2);
    expect(two).toContain('aria-expanded="false" aria-controls="push-0">web</button>');
    expect(two).toContain('<tbody class="push-jobs" id="push-0" hidden>');
    expect(two).toContain('<span class="sub names">unit, lint</span>');
    expect(two).toContain("2 passed</span>");
    expect(two).toContain('aria-expanded="true" aria-controls="push-1">web</button>');
    expect(two).toContain('<tbody class="push-jobs" id="push-1">');
    expect(two).toContain('<span class="st failed">1 failed</span><span class="st passed">');
    expect(two).toContain('1 passed</span><span class="ago">1 min ago</span>');
    // Asked for a state or a job, or alone: open. With no commit to say its push, a job is alone.
    expect(page([job("lint"), bad], { state: "passed,failed" })).not.toContain(" hidden>");
    expect(page([job("lint")])).not.toContain(" hidden>");
    const { commit: _, ...none } = job("none");
    expect(page([none as Job, { ...none, id: "none2" } as Job]).match(/data-push=/g)).toHaveLength(2);
    // Nor are those that ran changes over a commit of its push.
    const changed = page([job("lint"), job("unit", { dirty: true })]);
    expect(changed.match(/data-push=/g)).toHaveLength(2);
    expect(changed.match(/<span class="sub">with changes<\/span>/g)).toHaveLength(1);
  });

  it("says one job's times only, and when older jobs are left out", () => {
    expect(shown({ history: week, ended: { all: 5, states: {} } })).toMatch(
      /<p class="quiet count">5 jobs in \d push(es)?\.<\/p>/,
    );
    const job = { project: "web", name: "e2e" };
    expect(shown({ history: week, ended: { all: 5, states: {} }, job })).toContain(
      ". web › e2e, 3 passed: half under 2 min 10 s, nine in ten under 2 min 20 s, slowest 2 min 20 s.</p>",
    );
    expect(shown({ history: week, ended: { all: 900, states: {} } })).toMatch(
      /The newest 5 of 900 jobs, in \d pushes: filter to see older ones\./,
    );
    const one = { ...week, jobs: week.jobs.slice(0, 1) };
    expect(shown({ history: one, ended: { all: 9, states: { failed: 1 } } }, { state: "failed" })).toContain(
      ">1 job in 1 push.<",
    );
    // Several states, as a signal leads to: a choice of its own, counted together.
    const several = shown(
      { history: one, ended: { all: 9, states: { canceled: 1, replaced: 2 } } },
      { state: "canceled,replaced" },
    );
    expect(several).toContain(
      '<a href="#/?state=canceled%2Creplaced&amp;since=7d" aria-current="true">Canceled or replaced <b>3</b></a>',
    );
  });

  it("says when nothing runs, waits or ended, or matches, and estimates a start", () => {
    const page = shown({ ls: lsView(undefined, [], {}, historyAt) });
    expect(page).toContain("No agent runs.");
    expect(page).toContain("Nothing runs or waits.");
    expect(page).toContain("No job ended in the last 7 days.");
    expect(page).not.toContain("Clear filters");
    const filtered = shown({ ls: lsView(info, [], {}, historyAt) }, { branch: "nope" });
    expect(filtered).toContain("Nothing that matches runs or waits.");
    expect(filtered).toContain("Local: 0 of 2 slots in use");
    expect(filtered).toContain('No job that ended in the last 7 days matches. <a href="#/?since=7d">Clear filters</a>');
    expect(shown({}, { state: "lost", since: "24h" })).toContain("No job that ended in the last 24 hours matches.");
    const waiting = lsView(
      info,
      jobs,
      { usual: { jmxm8fcg7613925b0: 9_000_000, jmxm8fcot0cce706e: 60_000 } },
      historyAt,
    );
    const estimated = shown({ ls: waiting });
    // e2e started 59 min ago and usually takes 150 min; unit starts when it ends, then test (after unit's minute).
    expect(estimated).toContain("about 1 h 31 min left<");
    expect(estimated).toContain(">Waits for a slot on Local, starts in about 1 h 31 min<");
    expect(estimated).toContain(">Waits for the lock port:8787, held by web › e2e, starts in about 1 h 32 min<");
  });

  it("says a trend, and a slow run", () => {
    const view = { ...historyView(history, historyAt, { stretch: WEEK, limit: 1 }), trend: -0.25 };
    view.jobs = view.jobs.map((job) => ({ ...job, slow: true, ranMs: 600_000 }));
    const job = { project: "web", name: "e2e" };
    const page = shown({ history: view, job });
    expect(page).toContain(". Half of them 25% faster than before.");
    expect(page).toContain('<span class="slow">10 min 0 s<span class="sr">, slow</span></span>');
    expect(shown({ history: { ...view, trend: 0.1 }, job })).toContain("10% slower");
    expect(shown({ history: { ...view, trend: 0.004 }, job })).toContain("Half of them as fast as before");
  });

  it("escapes every name: a project's, a job's, a branch's", () => {
    const hostile = { ...passed, id: "jx", project: HOSTILE, name: HOSTILE, branch: HOSTILE };
    const view = historyView([hostile], historyAt, { stretch: WEEK, limit: 200 });
    const page = shown(
      { history: view, ended: { all: 1, states: {} }, job: hostile, choices: choicesOf([hostile]) },
      { name: HOSTILE, branch: HOSTILE, pr: HOSTILE, project: HOSTILE },
    );
    expect(page).not.toContain("<script>");
    expect(page).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;");
  });
});

describe("a run's page", () => {
  it("says what it is, how it went, and what ran while it waited", () => {
    const job = statusView({
      ...passed,
      dirty: true,
      weight: 2,
      labels: ["chrome", "db"],
      pr: { number: 12, url: "https://github.com/a/b/pull/12" },
    }).job;
    const meanwhile = [{ id: "jo", project: "api", name: "unit", state: "passed" as const }];
    const page = runPage(job, meanwhile, historyAt, clock, 130_000).text;
    expect(page).toContain('<h1 tabindex="-1" data-title="passed: web › e2e">web › e2e</h1>');
    expect(page).toContain("<dt>Command</dt><dd><code>pnpm e2e</code></dd>");
    expect(page).toContain("<code>4e3f386b6521138b8ff3e3fc20ebdf1810c007f7</code>, with changes to tracked files");
    expect(page).toContain('<a href="#/?project=web&amp;pr=12">Runs of #12</a>');
    expect(page).toContain('<a href="https://github.com/a/b/pull/12" rel="noreferrer">Open #12 on GitHub</a>');
    expect(page).toContain('<a href="#/?project=web&amp;name=e2e">All runs of this job</a>');
    expect(page).toContain("<dt>Weight</dt><dd>2</dd>");
    expect(page).toContain("<dt>Locks</dt><dd><code>port:8787</code></dd>");
    expect(page).toContain("<dt>Labels</dt><dd><code>chrome, db</code></dd>");
    expect(page).toContain("usually 2 min 10 s");
    expect(page).toContain("<dt>CPU</dt><dd>p95 62%, average 41% of the machine</dd>");
    expect(page).toContain("<dt>Memory</dt><dd>peak 1.2 GB</dd>");
    expect(page).toContain("<dt>Machine</dt><dd>18% busy while it waited</dd>");
    expect(page).toContain("among them the holders of its locks");
    expect(page).toContain('<a class="job" href="#/runs/jo">api › unit</a>');
    const elsewhere = statusView({ ...passed, pr: { number: 12, url: "https://x.test/12" } }).job;
    expect(runPage(elsewhere, [], historyAt, clock).text).toContain("Open #12 on x.test</a>");
  });

  it("leaves out what it hasn't, and links no address that isn't a web page", () => {
    const bare = {
      ...jobs[1],
      pr: { number: 3, url: "javascript:alert(1)" },
      replacedBy: "jnew",
      state: "canceled",
      startedAt: null,
      endedAt: historyAt,
    } as Job;
    const page = runPage(statusView(bare).job, [], historyAt, clock).text;
    expect(page).not.toContain("<dt>Commit</dt>");
    expect(page).not.toContain("<dt>CPU</dt>");
    expect(page).not.toContain("<dt>Labels</dt>");
    expect(page).not.toContain("javascript:");
    expect(page).toContain(">Runs of #3</a>");
    expect(page).not.toContain("Open #3");
    expect(page).toContain('<a class="job" href="#/runs/jnew">api › unit</a>');
    expect(page).toContain("Nothing ran on its target while it waited.");
    expect(page).not.toContain("among them");
    const odd = statusView({ ...bare, pr: { number: 3, url: "https://" } }).job;
    expect(runPage(odd, [], historyAt, clock).text).toContain("Open #3 on its host");
    const none = statusView({ ...bare, pr: { number: 3, url: null } }).job;
    expect(runPage(none, [], historyAt, clock).text).not.toContain("Open #3");
  });

  it("offers to run it again where it may run, or says why not", () => {
    const again = (its: Parameters<typeof runPage>[5]) =>
      /<div class="again">.*?<\/div>/.exec(
        runPage(statusView(passed).job, [], historyAt, clock, null, its).text,
      )?.[0] ?? "";
    const button = (on: string[]) => /<button[^>]*>(.*)<\/button>/.exec(again({ on }))?.[1];
    expect(button(["instabox"])).toBe("Run again on Instabox");
    expect(button(["local", "github"])).toBe("Run again on Local or GitHub");
    // The one machine that it was for, by its name, which may be any word.
    for (const name of ["phone", "constructor"]) expect(button([name])).toBe(`Run again on ${name}`);
    expect(button(["local", "instabox", "github"])).toBe("Run again on Local, Instabox or GitHub");
    expect(again({ on: ["local"] })).toContain('role="status">For the same commit.');
    expect(again({ why: "it is `<b>`" })).toBe(
      '<div class="again"><button type="button" disabled>Run again</button><p class="quiet">It is <code>&lt;b&gt;</code>.</p></div>',
    );
    expect(again(undefined)).toBe("");
  });

  it("is less of one pushed from here: what its router tells", () => {
    const [job] = (pushed as PushedList).jobs as [PushedList["jobs"][0]];
    const page = (more: Partial<typeof job> = {}, usualMs: number | null = null) =>
      pushedPage(statusView(asJob({ ...job, ...more })).job, "studio", lsAt, clock, usualMs).text;
    const running = page();
    expect(running).toContain('data-title="running: web › ci/check"');
    expect(running).toContain("<span>Pushed from here, on the router studio</span>");
    expect(running).toContain('<a href="https://github.com/acme/web/pull/14" rel="noreferrer">Open #14 on GitHub</a>');
    expect(running).toContain("<b>Started on studio</b>");
    expect(running).toContain(`<dt>Commit</dt><dd><code>${job.commit}</code></dd>`);
    for (const none of ["Command", "Weight", "Usual time", "Why"]) expect(running).not.toContain(`<dt>${none}</dt>`);
    expect(page({ target: "machine", machine: "phone" })).toContain("<b>Started on phone</b>");
    const waits = { state: "queued" as const, startedAt: null, target: null, weight: 2, commit: null, repo: null };
    const waiting = page({ ...waits, branch: null, pr: null, why: "no room" }, 61_000);
    expect(waiting).toContain("<dt>Usual time</dt><dd>1 min 1 s</dd>");
    expect(waiting).toContain("<dt>Weight</dt><dd>2</dd>");
    expect(waiting).toContain("<dt>Why</dt><dd>no room</dd>");
    expect(waiting).not.toContain("<dt>Commit</dt>");
    const hostile = page({ name: HOSTILE, branch: HOSTILE, repo: HOSTILE, why: HOSTILE, log: HOSTILE });
    expect(hostile).not.toContain("<script>");
    expect(page({ log: "javascript:alert(1)" })).toContain("<dt>Log</dt><dd>javascript:alert(1)</dd>");
    expect(noPushedPage("<b>").text).toContain("<code>&lt;b&gt;</code>");
    expect(noPushedPage("j1", { router: "<b>", why: "<i>" }).text).toContain(
      "The router &lt;b&gt; can&#39;t be asked now: &lt;i&gt;. Its jobs go on there.",
    );
  });

  it("escapes its command and names", () => {
    const job = statusView({ ...passed, command: [HOSTILE], name: HOSTILE }).job;
    const page = runPage(job, [], historyAt, clock).text;
    expect(page).not.toContain("<script>");
    expect(page).toContain(">web › &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;</h1>");
    expect(page).toContain("<code>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;</code>");
  });

  it("goes from its queue to its end, a station for each, in about the shares of its time", () => {
    const at = statusView({ ...passed, createdAt: 0, startedAt: 1000, endedAt: 4000 }).job;
    const ended = trip(at, 9000, clock).text;
    expect(ended).toContain(
      '<ol class="trip of3"><li><em><b>waited 1 s</b></em><b>Queued</b><span class="quiet">00:00:00</span></li>',
    );
    expect(ended).toContain(
      '<li class="t-local"><em><b>ran 3 s</b></em><b>Started on this machine</b><span class="quiet">00:00:01</span></li>',
    );
    expect(trip({ ...at, target: "machine", machine: "phone" }, 9000, clock).text).toContain(
      '<li class="t-local"><em><b>ran 3 s</b></em><b>Started on phone</b>',
    );
    expect(ended).toContain(
      '<li class="end"><b>Passed</b><span class="quiet">00:00:04</span><span class="quiet">, 5 s ago</span></li>',
    );
    expect(trip({ ...at, state: "failed", exitCode: 2 }, 9000, clock).text).toContain(
      '<li class="bad-end"><b>Failed, exit 2</b>',
    );
    // Each part keeps its room, however short; both at once is one that took no time.
    expect(trip({ ...at, startedAt: 0 }, 9000, clock).text).toContain("trip of1");
    expect(trip({ ...at, startedAt: 4000 }, 9000, clock).text).toContain("trip of9");
    expect(trip({ ...at, startedAt: 0, endedAt: 0 }, 9000, clock).text).toContain("trip of1");
    // Still running: up to now, and about how long is left. Where, when its target isn't known.
    const running = { ...at, state: "running" as const, endedAt: null, usualMs: 6000, endsAt: 7000, target: null };
    const going = trip(running, 5000, clock).text;
    expect(going).toContain("ran 4 s</b> <span");
    expect(going).toContain("Started on ?");
    expect(going).toContain('<li class="going"><b>Still running</b><span class="quiet">about 2 s left</span></li>');
    expect(trip({ ...running, usualMs: null, endsAt: null }, 5000, clock).text).toContain(
      '<span class="quiet"></span></li>',
    );
    // Still waiting: what for. Canceled while it waited: its wait until then.
    const waits = { ...at, state: "queued" as const, startedAt: null, endedAt: null };
    const waiting = trip(waits, 2000, clock).text;
    expect(waiting).toContain("trip one");
    expect(waiting).toContain('<b>Still waiting</b><span class="quiet">waits for a slot on Local</span>');
    expect(waiting).not.toContain("ran ");
    expect(trip({ ...waits, targets: [] }, 2000, clock).text).toContain("waits for a target");
    const away = (...names: string[]) => trip({ ...waits, away: names }, 2000, clock).text;
    expect(away("mini<")).toContain('<span class="quiet">waits for mini&lt;, which is away</span>');
    expect(away("mini", "nas")).toContain("waits for mini or nas, which are away</span>");
    const canceled = trip({ ...waits, state: "canceled", endedAt: 3000 }, 9000, clock).text;
    expect(canceled).toContain("waited 3 s</b>");
    expect(canceled).toContain('<li class="end"><b>Canceled</b>');
  });

  it("says when the run isn't kept", () => {
    expect(noRunPage("j<1>").text).toContain("<code>j&lt;1&gt;</code>");
  });
});

describe("the queue page", () => {
  const jobOf = (fields: Partial<Job>): Job => ({ ...passed, ...fields }) as Job;

  it("draws each target's lanes with its jobs, each a link, and how many waited", () => {
    const run = jobOf({ id: "j1", project: "web", startedAt: 1 * H, endedAt: 2 * H });
    const failed = jobOf({ id: "j2", project: HOSTILE, state: "failed", startedAt: 2 * H, endedAt: 3 * H });
    const going = jobOf({
      id: "j3",
      project: "web",
      target: "boat",
      state: "running",
      startedAt: 3 * H,
      endedAt: null,
    });
    const targets = [
      {
        target: "boat",
        machine: null,
        lanes: 1,
        placed: [{ job: going, lanes: [0], start: 4 * H - 1000, end: 4 * H }],
      },
      {
        target: "local",
        machine: null,
        lanes: 2,
        placed: [
          { job: run, lanes: [0], start: 1 * H, end: 2 * H },
          { job: failed, lanes: [0, 1], start: 2 * H, end: 3 * H },
        ],
      },
    ];
    const steps = [
      { at: 0, waiting: 0 },
      { at: H, waiting: 2 },
      { at: 2 * H, waiting: 0 },
    ];
    const draw = (project: string | undefined, projects: string[], order?: string[]) =>
      queuePage(
        targets,
        steps,
        0,
        4 * H,
        { since: "6h", ...(project === undefined ? {} : { project }) },
        projects,
        clock,
        () => 0,
        order,
      ).text;
    const page = draw(undefined, [HOSTILE, "web"]);
    // This machine first.
    expect(page).toMatch(/Local<\/h3><span class="sub">2 lanes<\/span>[^]*Boat<\/h3><span class="sub">1 lane<\/span>/);
    expect(page).toContain('<a href="#/queue?since=6h" aria-current="true">6 hours</a>');
    expect(page).toContain(
      '<a href="#/runs/j1" aria-label="web › e2e, fix/login, passed, 01:00 to 02:00, ran 1 h 0 min" data-tip="web › e2e\nfix/login, passed\n01:00 to 02:00, ran 1 h 0 min"><rect class="job p1" x="25.00%" y="14" width="25.00%" height="22"></rect></a>',
    );
    // A job of two lanes: a box in each, both in its link, each marked as it failed.
    expect(page).toMatch(
      /<a href="#\/runs\/j2"[^>]*>(<rect class="job p0" [^>]*><\/rect><rect class="failure" [^>]*><\/rect>){2}<\/a>/,
    );
    expect(page).toContain('<rect class="failure" x="50.00%" y="57"');
    // One that runs, said up to now; as short as it is, wide enough to see, and inside.
    expect(page).toContain("03:00 to now, for 1 h 0 min");
    expect(page).toContain('x="99.70%" y="14" width="0.30%"');
    expect(page).not.toContain("<script>");
    expect(page).toContain('<text class="tick" x="25.00%" y="15">01:00</text>');
    expect(page).toContain("At most 2 at once");
    expect(page).toContain('points="0,74 0.0,74.0 250.0,74.0 250.0,14.0 500.0,14.0 500.0,74.0 1000.0,74.0 1000,74"');
    // One project's jobs: the others' stay in grey, on the targets it ran on.
    const hostile = draw(HOSTILE, [HOSTILE, "web"]);
    expect(hostile).toContain('<rect class="job off" x="25.00%"');
    expect(hostile).toContain("other projects</span>");
    expect(hostile).not.toContain("Boat</h3>");
    // A project's colour is its place among every project kept, whatever the page shows; those past the last share one.
    const order = [...Array.from({ length: 8 }, (_, i) => `old${i}`), "web"];
    expect(draw(undefined, ["web"], order)).toContain('<span class="swatch p5"></span>web');
    expect(draw(undefined, ["web"], ["a", "b", "web"])).toContain('class="job p2"');
    // A project none of whose jobs ran: no lanes, and it says so.
    const none = draw("api", [HOSTILE, "web"]);
    expect(none).toContain("No job ran in the last 6 hours.");
    expect(none).not.toContain("Local</h3>");
  });

  it("draws the user's machines as one target, each with its lanes", () => {
    const at = (target: string, machine: string | null, project = "web") => ({
      target,
      machine,
      lanes: 1,
      placed: [{ job: { ...passed, project }, lanes: [0], start: 0, end: H }],
    });
    const draw = (project?: string) =>
      queuePage(
        [at("boat", null), at("local", null, "api"), at("machine", "phone<"), at("machine", "tower")],
        [],
        0,
        H,
        { since: "1h", ...(project === undefined ? {} : { project }) },
        ["api", "web"],
        clock,
      ).text;
    const page = draw();
    expect(page.match(/<h3><span class="dot/g)).toHaveLength(2);
    expect(page).toMatch(
      /class="lanes first"><div><h3><span class="dot t-local"><\/span>Local<\/h3><span class="sub">this machine, 1 lane<[^]*class="lanes more"><div><span class="sub">phone&lt;, 1 lane<[^]*class="lanes more"><div><span class="sub">tower, 1 lane<[^]*class="lanes"><div><h3><span class="dot t-boat">/,
    );
    expect(page).toContain('aria-label="The jobs that ran on phone&lt;"');
    // The first one drawn has the title, whichever it is.
    expect(draw("web")).toMatch(
      /class="lanes first"><div><h3><span class="dot t-local"><\/span>Local<\/h3><span class="sub">phone&lt;, 1 lane</,
    );
  });

  it("says when nothing ran or waited", () => {
    const page = queuePage([], [{ at: 0, waiting: 0 }], 0, H, { since: "1h" }, [], clock).text;
    expect(page).toContain("No job ran in the last 1 hour.");
    expect(page).toContain("No job waited.");
    const other = [
      { target: "mars", machine: null, lanes: 1, placed: [{ job: passed, lanes: [0], start: 0, end: H }] },
    ];
    expect(queuePage(other, [], 0, H, { since: "1h" }, ["web"], clock).text).toContain('t-other"></span>mars</h3>');
  });

  it("ticks its axis by the stretch", () => {
    const M = 60_000;
    expect(ticks(10 * M, 70 * M)).toEqual([15 * M, 30 * M, 45 * M, 60 * M]);
    expect(ticks(0, 6 * H)).toHaveLength(6);
    expect(ticks(0, 24 * H)).toEqual([0, 3, 6, 9, 12, 15, 18, 21].map((h) => h * H));
    expect(ticks(0, 3 * 24 * H)).toHaveLength(6);
    expect(ticks(0, 7 * 24 * H)).toHaveLength(7);
    // On the round times of the zone: 5 h 30 ahead, its hours fall at :30 of UTC's; 5 h behind, its midnight at 05:00.
    expect(ticks(0, 6 * H, () => 5.5 * H)).toEqual([0.5, 1.5, 2.5, 3.5, 4.5, 5.5].map((h) => h * H));
    expect(ticks(0, 7 * 24 * H, () => -5 * H)[0]).toBe(5 * H);
  });

  it("keeps its ticks on local round times when the clock changes in between", () => {
    // 4 h behind UTC until day 3 at 06:00 UTC (02:00 there), 5 h behind after: every midnight there.
    const change = 3 * 24 * H + 6 * H;
    const offset = (at: number) => (at < change ? -4 * H : -5 * H);
    expect(ticks(0, 7 * 24 * H, offset)).toEqual([4, 28, 52, 76, 101, 125, 149].map((h) => h * H));
    // Back the other way: 5 h behind, then 4 h; 3 hours apart, each tick on a local hour that is a multiple of 3.
    const spring = (at: number) => (at < 7 * H ? -5 * H : -4 * H);
    expect(ticks(0, 24 * H, spring)).toEqual([2, 5, 7, 10, 13, 16, 19, 22].map((h) => h * H));
    // The hour the clock goes back over has its ticks both times: 15 minutes apart, with no gap.
    const back = (at: number) => (at < 6 * H ? -4 * H : -5 * H);
    expect(ticks(5.25 * H, 7.25 * H, back)).toEqual([5.25, 5.5, 5.75, 6, 6.25, 6.5, 6.75, 7].map((h) => h * H));
  });
});

describe("the performance page", () => {
  const stats = statsView(history, historyAt, { stretch: WEEK });
  const row = stats.rows[0] as (typeof stats.rows)[0];
  const draw = (rows: Partial<typeof row>[], times: [string, JobTimes][] = []) =>
    performancePage(
      { ...stats, rows: rows.map((r) => ({ ...row, tooFew: false, ...r })) },
      new Map(times.map(([name, t]) => [JSON.stringify(["web", name]), t])),
      { since: "7d" },
      ["api", "web"],
    ).text;

  it("says each project's time, then each job's, the longest total first", () => {
    const e2e = stats.rows.find((r) => r.name === "e2e") as typeof row;
    const page = draw(
      [
        { ...e2e, name: "lint", failed: 0, tooFew: false },
        { ...e2e, tooFew: false },
      ],
      [
        ["e2e", { ranMs: 7_200_000, spark: [null, 120_000, null, 140_000] }],
        ["lint", { ranMs: 60_000, spark: [] }],
      ],
    );
    expect(page).toContain("<li><b>web</b>");
    expect(page).toContain("ran 12 min<br>waited 1 min");
    expect(page.indexOf("web › e2e</a>")).toBeLessThan(page.indexOf("web › lint</a>"));
    expect(page).toContain('<a class="job" href="#/?project=web&amp;name=e2e&amp;since=7d">web › e2e</a>');
    expect(page).toContain('<a class="bad" href="#/?project=web&amp;name=e2e&amp;state=failed&amp;since=7d">1</a>');
    expect(page).toContain('<td class="n"><span class="quiet">0</span></td>');
    expect(page).toContain('<td class="n">2 h 0 min</td><td class="n">2 min 10 s</td>');
    expect(page).toContain('<td class="n quiet">60%</td><td class="n quiet">1.1 GB</td>');
    expect(page).toContain('<polyline points="41.0,21.0 117.0,3.0"></polyline><circle cx="117.0" cy="3.0" r="3">');
    // A job with no line, or one point of it.
    expect(page).toContain('<span class="quiet">-</span></td></tr>');
    expect(sparkline([5000]).text).toContain('aria-label="from 5 s to 5 s"><circle cx="60.0" cy="12.0" r="3">');
    expect(sparkline([null, null]).text).toContain("-");
  });

  it("says a trend, or why there is none", () => {
    const trend = (r: Partial<typeof row>) => draw([r]);
    expect(trend({ trend: null, passedBefore: 2 })).toContain("only 2 before");
    expect(trend({ trend: null, passedBefore: 0 })).toContain("none before");
    expect(trend({ trend: null, passedBefore: 9 })).toContain('<td class="apart"><span class="quiet">-</span>');
    expect(trend({ trend: 0.2, passedBefore: 9 })).toContain('<td class="apart">20% slower</td>');
    expect(trend({ trend: 0.001, passedBefore: 9 })).toContain('<span class="quiet">as fast</span>');
    expect(trend({ p50Ms: null, cpuP95: null, peakRss: null })).toContain('<td class="n quiet">-</td>');
  });

  it("puts apart the jobs of too few passed runs, and says when none ended", () => {
    const page = draw([
      { project: "web", name: "bench", tooFew: true, runs: 2, failed: 1 },
      { name: "ok", tooFew: true, runs: 1, failed: 0 },
    ]);
    expect(page).toContain("<h3>Too few passed runs to compare</h3>");
    expect(page).toMatch(/web › bench<\/a> <span class="sub">2 runs, <a class="bad" [^>]*>1<\/a> failed, 0 s<\/span>/);
    expect(page).toContain('<span class="sub">1 run, 0 s</span>');
    expect(page).not.toContain("<table");
    expect(draw([{}])).not.toContain("Too few");
    expect(draw([])).toContain("No job ended in the last 7 days.");
  });
});

describe("the signals page", () => {
  const byId = new Map(signalJobs.map((job) => [job.id, job]));
  const draw = (view: SignalsView, of: ReadonlyMap<string, Job> = byId) =>
    signalsPage(view, { since: "7d" }, ["api", "cli", "web"], of, clock).text;

  it("shows each signal with its jobs, each leading to its runs, then those that didn't show", () => {
    const view = signalsView(signalJobs, signalsAt, { stretch: WEEK });
    const page = draw(view);
    expect(page).toContain("of 1 h 49 min run. A signal shows from 10 min.");
    expect(page).toContain("<h2>Waiting for a slot</h2><span>42 min over 6 runs</span>");
    expect(page).toMatch(/<p>The machine was \d+% busy .*another slot, or a lower weight, may help\.<\/p>/);
    expect(page).toContain(
      '<a class="job" href="#/?project=web&amp;name=e2e&amp;state=failed&amp;since=7d">web › e2e</a>',
    );
    expect(page).toContain("<code>towerline history --project web --name e2e --state failed --since 7d</code>");
    expect(page).toContain("<h2>Waiting for a lock</h2><span>12 min over 1 run</span>");
    expect(page).toContain('<a class="job" href="#/?project=cli&amp;name=test&amp;since=7d">cli › test</a>');
    expect(page).toContain("<code>towerline history --project cli --name test --since 7d</code>");
    // Each row's runs, each leading to its page, by its branch and when it started, with the time it counts.
    const [slot] = view.signals as [Signal];
    expect(page).toContain("<summary>6 runs</summary>");
    for (const id of (slot.rows[0] as Signal["rows"][0]).ids) expect(page).toContain(`<li><a href="#/runs/${id}">`);
    expect(page).toMatch(/\d\d:\d\d<\/a> <span class="quiet">waited \d+ min \d+ s<\/span><\/li>/);
    expect(page).toContain('<span class="quiet">failed after ');
    expect(page).toContain("<h2>Nothing to report</h2>");
    expect(page).toContain("Passed again (1 run, 8 min). ");
    expect(page).toContain("Canceled late. ");
  });

  it("leads a signal of several states to their runs, and says when the machine's load wasn't read", () => {
    const view = signalsView(signalJobs, signalsAt, { stretch: WEEK });
    const [slot, , flaky] = view.signals as [Signal, Signal, Signal];
    const page = draw({
      ...view,
      signals: [
        { ...slot, load: null },
        { ...flaky, kind: "canceled-late" },
        { ...flaky, kind: "rerun" },
      ],
    });
    expect(page).toContain("How busy the machine was while they waited isn&#39;t known");
    expect(page).toContain("state=canceled%2Creplaced&amp;since=7d");
    expect(page).toContain('<span class="quiet">canceled after ');
    expect(page).toContain('<span class="quiet">ran ');
    // A run that isn't kept any more goes by its id; one with no branch, by its time.
    expect(draw(view, new Map())).toMatch(/<li><a href="#\/runs\/[^"]+"><code>[^<]+<\/code><\/a><\/li>/);
    const bare = new Map(signalJobs.map(({ branch: _, ...job }) => [job.id, job as Job]));
    expect(draw(view, bare)).toMatch(/<li><a href="#\/runs\/[^"]+">\d\d:\d\d<\/a>/);
  });

  it("says when nothing ended, or no signal shows", () => {
    expect(draw(signalsView([], signalsAt, { stretch: WEEK }))).toContain("No job ended in the last 7 days.");
    const quiet = signalsView(signalJobs.slice(0, 2), signalsAt, { stretch: WEEK });
    expect(draw(quiet)).toContain("No signal shows.");
    const all = signalsView(signalJobs, signalsAt, { stretch: WEEK });
    expect(draw({ ...all, signals: all.signals.filter((s) => s.shown) })).not.toContain("Nothing to report");
  });
});

describe("the settings page", () => {
  const setting = <T>(value: T, running: T | null = value) => ({ value, set: true, running });
  const view = (over: Partial<ConfigView> = {}): ConfigView => ({
    schema: 1,
    file: "/t/<config>.json",
    role: { router: true, runner: true },
    slots: setting(3),
    targets: setting(["github", "boat"]),
    keys: { instabox: setting("CI_INSTABOX_KEY"), boat: setting("MY_BOAT_KEY") },
    most: {},
    size: {},
    listen: { value: null, set: false, running: null },
    router: { value: null, set: false, running: null },
    upgrade: { value: null, set: false, running: null },
    standby: { value: false, set: false, running: null },
    targetsOver: null,
    restart: false,
    ...over,
  });

  it("says what this machine is, and with 0 slots that nothing runs here, or goes on to its end", () => {
    expect(settingsPage(view(), 0).text).toContain("Now: router and runner");
    expect(settingsPage(view(), 0, { listen: { address: "mac:1", why: "no" } }).text).toContain(
      "Can&#39;t listen on mac:1 now: no",
    );
    const router = view({ role: { router: true, runner: false }, slots: setting(0, 0) });
    const page = settingsPage(router, 0).text;
    expect(page).toContain("Now: router only: it decides where jobs go, and runs none itself");
    expect(page).toContain("Nothing runs here");
    expect(settingsPage(router, 1).text).toContain("What ran here goes on to its end");
  });

  it("shows the slots, and the variable each cloud's key is in: the rest of a cloud is the Router page's", () => {
    const page = settingsPage(view(), 1).text;
    expect(page).toContain("<code>/t/&lt;config&gt;.json</code>");
    expect(page).toContain("1 of 3 slots in use now");
    expect(page).not.toContain('class="note"');
    expect(page).toContain("GH_TOKEN");
    expect(page).toContain('name="keys.instabox" value="CI_INSTABOX_KEY" data-usual="CI_INSTABOX_KEY"');
    expect(page).toContain('name="keys.boat" value="MY_BOAT_KEY" data-usual="CI_BOAT_KEY"');
    expect(page).toContain('save their keys in <a href="#/router">Your clouds</a>');
    expect(page).not.toContain('type="checkbox"');
  });

  it("says that the agent takes a variable once it restarts", () => {
    const page = settingsPage(view({ restart: true, slots: setting(3, null) }), 0).text;
    expect(page).toContain("Run <code>towerline agent restart</code>");
  });
});

describe("the Router page", () => {
  type Its = NonNullable<typeof routed.standby>;
  type Asked = NonNullable<Parameters<typeof routerPage>[4]>;
  const sample = JSON.parse(readFileSync(join(import.meta.dir, "..", "docs", "samples", "machines.json"), "utf8"));
  const [mac, , phone] = sample.machines as [MachineView, MachineView, MachineView];
  const now = lsAt;
  const ready: MachineView = { ...phone, version: mac.version, seenAt: now - 5000 };
  const target = (name: string, running: number, room: number | null, more: Partial<LsTarget> = {}): LsTarget => ({
    ...{ name, slots: null, used: 0, room, queued: [], toCome: [] },
    ...{ running: Array(running).fill({}), ...more },
  });
  const own = target("local", 1, null, { slots: 2, used: 1 });
  const known: KnownTarget[] = [
    { name: "local", slots: 2 },
    { name: "github", room: 20 },
  ];
  const cloudsOf = (value: string[], its: KnownTarget[] = known, targetsOver: string | null = null): Clouds => ({
    ...{ config: { targets: { value, set: true, running: null }, targetsOver, most: {}, size: {} }, known: its },
  });
  const at = (ms: number) => `[${(ms - now) / 60_000} min]`;
  const page = (machines: MachineView[], asked: Asked = {}, targets: LsTarget[] = [own], queued = 0) =>
    routerPage({ schema: 1, machines }, { running: 0, queued, targets }, now, at, asked).text;
  /** A part of the page as it is read, each of its texts apart. */
  const read = (text: string, from: string, to = "</section>") => {
    const start = text.indexOf(from);
    if (start < 0) return [];
    return text
      .slice(start, text.indexOf(to, start))
      .replace(/^[^>]*>/, "")
      .split(/<[^>]*>/)
      .map((words) => words.replaceAll("&#39;", "'").trim())
      .filter((words) => words !== "");
  };
  const map = (...of: Parameters<typeof page>) => read(page(...of), '<section class="map');
  const standby = (more: Partial<Its> = {}, router: Partial<typeof routed> = {}, asked: Asked = {}): Asked => ({
    ...{ router: { ...routed, standby: { ...(routed.standby as Its), ...more }, ...router }, pauses: true, ...asked },
  });

  /** What is done with the standby from the page, or was: what has it rest, and what doesn't. */
  const does = (part: "changing" | "cloudflare", what: string, ended: object | null = null) => {
    const work = { what, on: null, cloud: null, since: now, lines: [], ended };
    return (part === "changing"
      ? { changing: work }
      : { cloudflare: { made: null, work, said: [] } }) as unknown as Asked;
  };
  const resting = [does("changing", "use"), does("changing", "remove"), does("cloudflare", "remove")];
  const over = { ok: false, why: null, at: now };
  const working = [
    ...[does("changing", "add"), does("changing", "use", over), does("changing", "remove", over)],
    ...[does("cloudflare", "update"), does("cloudflare", "replace"), does("cloudflare", "remove", over)],
  ];

  it("is told by its parts, the same whatever they say, so each is put in place alone", () => {
    const parts = (text: string) => [...text.matchAll(/data-part="([a-z]+)"/g)].map(([, name]) => name);
    const all = ["counts", "map", "who", "standby", "list", "clouds"];
    expect(parts(page([mac]))).toEqual(all);
    expect(parts(page([mac, ready], standby({}, {}, { back, clouds: cloudsOf(["github"]) })))).toEqual(all);
    expect(
      parts(
        page(
          [
            { ...mac, here: false },
            { ...ready, here: true },
          ],
          { clouds: { wrong: "no" } },
        ),
      ),
    ).toEqual(all);
    // The page's policy lets no style in an attribute through.
    expect(page([mac, ready], standby({}, {}, { back, clouds: cloudsOf(["github"]) }))).not.toContain("style=");
  });

  it("says how much waits and runs", () => {
    const counts = (running: number, queued: number) =>
      read(routerPage(sample, { running, queued, targets: [] }, now, at).text, '<p class="quiet right"', "</p>")[0];
    expect([counts(0, 0), counts(1, 0), counts(3, 0), counts(0, 1), counts(1, 2)]).toEqual([
      ...["Nothing runs or waits", "1 job runs", "3 jobs run", "1 job waits", "2 jobs wait, 1 run"],
    ]);
  });

  it("draws who routes, its standby beside it, and each place that jobs can go to", () => {
    const boat = { name: "boat", room: 5, unavailable: "no key" };
    const instabox = { name: "instabox", room: 12 };
    const clouds = cloudsOf([], [...known, instabox, boat]);
    const targets = [
      ...[own, target("machine", 0, null), target("github", 5, 20), target("boat", 0, 5)],
      target("instabox", 2, 12, { full: [{ why: "no room", again: now }] }),
    ];
    const machines = [
      ...[mac, ready, { ...ready, name: "new", projects: [] }, { ...ready, name: "none", slots: 0 }],
      ...[phone, { ...ready, name: "gone", connected: false, seenAt: now - 3 * H, mayPush: true }],
    ];
    expect(map(machines, standby({}, {}, { clouds }), targets)).toEqual([
      ...["Where jobs go", "Projects", "api", "docs", "web"],
      ...["mac", "Routes now", "Cloudflare", "Takes over when mac is away"],
      ...["mac", "this machine", "1 of 2 slots in use", "phone", "Linux", "0 of 1 slot in use"],
      ...["new", "may run nothing yet", "no jobs go there", "none", "Linux", "no slots: it runs none"],
      ...["phone", "needs upgrade", "no jobs go there", "gone", "offline for 3 h", "no jobs go there"],
      ...["GitHub", "5 of 20 in use", "Boat", "can't run jobs now", "no jobs go there"],
      ...["Instabox", "takes none for now", "2 running, no new ones"],
    ]);
    // A line of dots to each that gets none.
    const lines = [
      ...page(machines, standby({}, {}, { clouds }), targets).matchAll(/<li class="(t-[a-z]+( none)?)">/g),
    ];
    expect(lines.map(([, of]) => of)).toEqual([
      ...["t-local", "t-local", "t-local none", "t-local none", "t-local none", "t-local none"],
      ...["t-github", "t-boat none", "t-instabox none"],
    ]);
    // One that refuses one repository's jobs takes the others'.
    const full = [{ why: "no access", again: now, repo: "acme/web" }];
    expect(map([mac], {}, [own, target("github", 0, 20, { full })]).slice(-2)).toEqual(["GitHub", "0 of 20 in use"]);
    // One that isn't turned on is a target of `ls` while a job waits for it: none goes there.
    const waits = [own, target("celesto", 0, null)];
    expect(map([mac], { clouds }, waits)).toEqual(
      expect.arrayContaining(["Celesto", "off", "no jobs go there", "Boat", "can't run jobs now"]),
    );
    // Not known here, as the settings can't be read: nothing is said against it.
    for (const none of [{}, { clouds: { wrong: "no" } }])
      expect(map([mac], none, waits).slice(-2)).toEqual(["Celesto", "0 running"]);
    // One that can't run jobs, and has none, is no target of `ls`: it is one here still.
    expect(map([mac], { clouds }, [own, target("github", 0, 20)]).slice(-5)).toEqual([
      ...["GitHub", "0 of 20 in use", "Boat", "can't run jobs now", "no jobs go there"],
    ]);
  });

  it("draws a router with no slots, with many projects, or with none and no standby", () => {
    expect(map([{ ...mac, slots: 0, used: 0, system: "linux", name: "desk" }])).toEqual([
      ...["Where jobs go", "desk", "Routes now", "desk", "this machine", "no slots: it runs none"],
    ]);
    // What ran as its slots were taken away runs still.
    expect(map([{ ...mac, slots: 0, used: 1 }]).at(-1)).toBe("no slots: what runs goes on to its end");
    expect(page([mac])).toContain('<section class="map bare"');
    const hears = (names: string[]) => names.map((project) => ({ project, repo: project }));
    const many = (names: string[]) =>
      map([mac], { router: { ...routed, standby: null, hears: hears(names), missing: [] } }).slice(2, -5);
    expect(many(["e", "d", "c", "b", "a", "a"])).toEqual(["a", "b", "c", "d", "e"]);
    expect(many(["f", "e", "d", "c", "b", "a"])).toEqual(["a", "b", "c", "d", "and 2 more"]);
  });

  it("draws the standby first where its user has it route, and what it can give jobs to", () => {
    const stands = { since: now - 11 * 60_000, why: null, jobs: null };
    const its = (more: Partial<Its> = {}, router: Partial<typeof routed> = {}, asked: Asked = {}) =>
      standby({ lent: now, works: true, brings: false, stands, ...more }, { takes: false, ...router }, asked);
    const known2 = [...known, { name: "instabox", room: 12 }, { name: "boat", room: 5, unavailable: "no key" }];
    const asked = { clouds: cloudsOf(["github", "instabox", "boat"], known2) };
    const keys = ["github", "boat"].map((cloud) => ({ cloud, ends: null, at: null }));
    const targets = [own, target("github", 5, 20), target("instabox", 2, 12), target("celesto", 0, null)];
    const machines = [mac, { ...ready, standby: true as const }, { ...ready, name: "mini" }];
    expect(map(machines, its({}, { keys }, asked), targets)).toEqual([
      ...["Where jobs go", "Projects", "api", "docs", "web"],
      ...["Cloudflare", "Routes now", "mac", "Only while Cloudflare can't be reached"],
      ...["mac", "this machine", "1 of 2 slots in use", "phone", "Linux", "0 of 1 slot in use"],
      ...["mini", "asks Cloudflare for none", "no jobs go there"],
      // What this machine lacks for one says nothing of the standby, and how many run there is the standby's to say.
      ...["GitHub", "5 from here", "jobs come from Cloudflare", "Instabox", "not set up there", "2 from here"],
      ...["Celesto", "off", "no jobs go there", "Boat", "jobs come from Cloudflare"],
    ]);
    // Not known which keys it was sent: nothing is said against one.
    expect(map([mac], its({}, { keys: null }, asked), targets)).toEqual(
      expect.arrayContaining(["Instabox", "2 from here", "jobs come from Cloudflare"]),
    );
    const hubs = (...of: Parameters<typeof its>) => {
      const text = page([mac], its(...of), targets);
      const yellow = [...text.matchAll(/<p class="hub( by)?( routes)?">/g)].map(([, , routes]) => routes !== undefined);
      return [read(text, '<p class="hub', "</p>")[1], read(text, '<p class="hub by', "</p>")[1], yellow];
    };
    const here = "Has the new pushes for now";
    const rests = "Only while Cloudflare can't be reached";
    expect(hubs()).toEqual(["Routes now", rests, [true, false]]);
    expect(hubs({ stands: null })).toEqual(["Is starting", rests, [false, false]]);
    expect(hubs({ stands: { ...stands, why: "no room" } })).toEqual([
      "Is there, and doesn't work",
      rests,
      [true, false],
    ]);
    expect(hubs({ stands: null, brings: true }, { takes: true })).toEqual(["Brings what it did", here, [false, true]]);
    expect(hubs({ wrong: "no network" }, { takes: true })).toEqual(["Doesn't answer", here, [false, true]]);
    // While this machine has them its own clouds count again.
    expect(map([mac], its({ wrong: "no network" }, { takes: true, keys }, asked), targets)).toContain("5 of 20 in use");
    // Its own part says so too, and has no button of its own for what is chosen above.
    const text = page([mac], its());
    expect(text).toContain("<span>your router</span>");
    expect(text).not.toContain("take-back");
    expect(text).not.toContain('data-machines="standby"');
  });

  it("draws a runner's router, and itself alone", () => {
    const router = { ...mac, here: false, slots: null, system: null };
    const its = { ...ready, here: true };
    const alone = ["phone", "this machine", "0 of 1 slot in use"];
    expect(map([router, its], { router: { ...routed, standby: null } }, [own, target("github", 0, 20)])).toEqual([
      ...["Where jobs go", "mac", "Routes now", ...alone],
    ]);
    const away = page([{ ...router, connected: false }, its]);
    expect(read(away, '<section class="map').slice(1, 3)).toEqual(["mac", "Not connected"]);
    expect(away).toContain('<p class="hub">');
    expect(read(away, '<div data-part="who">', "</div>")).toEqual([
      ...[
        "mac",
        "has the queue, and says where each job goes. This machine runs jobs for it, and what you start here.",
      ],
      "It isn't connected now: what you push here goes to the queue of this machine meanwhile.",
    ]);
    expect(page([router, its])).not.toContain("It isn't connected now");
    expect(page([router, its])).toContain("For the queue of this machine: the router has its own. The variable");
  });

  it("says who has the queue, and lets the standby take over or not", () => {
    const who = (machines: MachineView[], asked: Asked) =>
      read(page(machines, asked), '<div data-part="who">', "</div>");
    const queue = "has the queue, and says where each job goes.";
    const said = ["Cloudflare takes over while mac is away", "after 2 minutes, and gives everything back"];
    // Who can, to be chosen (`test/whoroutes.test.ts`), then what becomes of the pushes while this one is away.
    expect(who([mac], standby()).slice(-2)).toEqual(said);
    expect(page([mac], standby())).toContain('<ul class="routers"');
    expect(page([mac], standby())).toContain('<input type="checkbox" data-machines="standby" checked>');
    expect(page([mac], standby({ paused: true }))).toContain('<input type="checkbox" data-machines="standby">');
    const none = who([{ ...mac, slots: 0 }], standby({ address: null }));
    expect([none[2], none.at(-2)]).toEqual([
      ...[`It ${queue} It has no slots, so it runs none itself.`, "Your standby takes over while mac is away"],
    ]);
    // A question about a machine or a cloud is none of who routes.
    const asks = { change: "route-there" };
    expect(page([mac], standby({}, {}, asks))).toContain("Make Cloudflare the router?");
    expect(page([mac], standby({}, {}, { ...asks, cloud: "boat" }))).not.toContain("the router?");
    // The clouds that are on are said there.
    const clouds = cloudsOf(["github"]);
    const keys = [{ cloud: "github", ends: null, at: null }];
    expect(page([mac], standby({}, { keys }, { ...asks, clouds }))).toContain("GitHub gets jobs from it.");
    expect(page([mac], standby({}, { keys }, { ...asks, clouds: { wrong: "no" } }))).not.toContain("jobs from it.");
    // One set up before this machine joined another's queue is there still, and takes over for this one's.
    const joined = [
      { ...mac, here: false, name: "desk" },
      { ...mac, role: ready.role },
    ];
    expect(who(joined, standby()).slice(2)).toEqual(said);
    expect(page(joined, standby({ paused: true }))).toContain('<input type="checkbox" data-machines="standby">');
    expect(who(joined, { router: { ...routed, standby: null } })).toHaveLength(2);
    // It may have been made the router before that: it is one no more, and the pushes can be taken back.
    const lent = { lent: now, works: true, stands: { since: now, why: null, jobs: null } };
    const there = page(joined, standby(lent, { takes: false }));
    expect([there.includes('data-machines="take-back"'), there.includes("your standby")]).toEqual([true, true]);
    const drawn = map(joined, standby(lent, { takes: false }));
    expect(drawn.slice(drawn.indexOf("desk")).slice(0, 2)).toEqual(["desk", "Routes now"]);
    expect(drawn).not.toContain("Cloudflare");
    // Only shown, by a dashboard that changes nothing.
    expect(who([mac], standby({}, {}, { pauses: false }))[2]).toBe(`${said.join(", ")}.`);
    expect(who([mac], standby({ paused: true }, {}, { pauses: false }))[2]).toBe(
      "Cloudflare is paused: it takes over no more.",
    );
    // Nor while it rests to be removed or changed over from here: going on would end that.
    const text = (its: Asked) => page([mac], standby({ paused: true }, {}, its));
    for (const its of resting)
      expect(text(its)).toMatch(
        /^(?!.*data-machines="standby").*<p>Cloudflare is paused: it takes over no more\.<\/p>/s,
      );
    for (const its of working) expect(text(its)).toContain('<input type="checkbox" data-machines="standby">');
    for (const none of [{}, { router: { ...routed, standby: null } }])
      expect(who([mac], none).slice(2)).toEqual([
        ...["Nothing takes over while it is away: jobs wait for it. In a terminal,", "towerline router add cloudflare"],
        ...["sets up a standby in your Cloudflare account that does.", "How a standby works"],
      ]);
  });

  it("says of its standby whose pushes it hears and whose not, what it did last, and when its starter answered", () => {
    const part = (...of: Parameters<typeof standby>) =>
      read(page([mac], standby(...of)), '<section class="routing standby"');
    const docs = ["Doesn't hear", "docs: its", "towerline.yml", "watches no branch (", "watch:", ")"];
    const answered = ["Its starter answered", "12 s ago, at towerline-mac-4f9c.acme.workers.dev"];
    expect(part()).toEqual([
      ...["Cloudflare", "your standby, ready with Towerline 0.32.0", "Hand over now…", "Pause…"],
      ...["Hears", "web and api", ...docs, ...answered],
    ]);
    expect(part({}, {}, { back }).slice(12, 16)).toEqual([
      ...["Stood in last", "[-313 min] to [-1 min]:", "7 jobs", ", 2 of them didn't pass"],
    ]);
    const passed = back.jobs.filter((job) => job.state === "passed");
    expect(part({}, {}, { back: { ...back, jobs: passed } }).slice(14, 16)).toEqual(["5 jobs", ", all passed"]);
    // Of those that did nothing there, nothing is said.
    expect(part({}, {}, { back: { ...back, jobs: [] } })).not.toContain("Stood in last");
    // For how long it stood in this month, by its starter's count.
    const stood = { month: new Date(now).toISOString().slice(0, 7), ms: 38 * H, before: 12 * H, since: 0 };
    const [on, off] = [part({ stood }), part({ stood: { ...stood, month: "2001-01" } })];
    expect(on.slice(on.indexOf("This month"), -2)).toEqual([
      ...["This month", "It stood in for 38 h 0 min; 12 h 0 min last month"],
    ]);
    expect(off).not.toContain("This month");
    // Nothing with none set up, but the place for one.
    expect(part({}, { standby: null })).toEqual([]);
    expect(page([mac], standby({}, { standby: null }))).toContain('<section data-part="standby" hidden></section>');
    // What isn't known isn't said, and a token's end once it is time for another.
    const bare = standby({ heard: null, address: null, tokenEnds: null }, { hears: [], missing: [] });
    expect(page([mac], bare)).toContain('<h2 id="standby-title">Standby <span></span></h2>');
    expect(page([mac], bare)).toContain("<dl></dl>");
    expect(part({ address: null }).at(-1)).toBe("12 s ago");
    // On another machine, its sign-in to GitHub is that machine's own, and the one on Cloudflare is only there too.
    const there = { machine: "phone", address: "https://192.168.1.10:7433", tokenEnds: now + 6 * 24 * H };
    const made = { version: "0.1.0", isThis: false, starts: true };
    const cloudflare = { made, work: null, said: [] } as unknown as never;
    const places = [
      { machine: "phone", inUse: true, isThere: true, why: null },
      { machine: null, inUse: false, isThere: true, why: null },
    ];
    const onPhone = page([mac], standby(there, { places }, { cloudflare }));
    expect(read(onPhone, '<section class="routing standby"').slice(0, 2)).toEqual([
      ...["phone", "your standby, ready with Towerline 0.32.0"],
    ]);
    expect(part(there).slice(-2)).toEqual(["Its GitHub token", "ends in 6 d: renew it on phone"]);
    expect(onPhone).toContain("<dd>Cloudflare, which takes over nothing</dd>");
    for (const its of ["towerline router add cloudflare", "Update"])
      expect([its, onPhone.includes(its)]).toEqual([its, false]);
    expect(part({ tokenEnds: now + 6 * 24 * H }).slice(-4)).toEqual([
      ...["Its GitHub token", "ends in 6 d: make another, and", "towerline router add cloudflare", "takes it"],
    ]);
  });

  it("says what is wrong with it, whose the pushes are, and that it is paused, whatever else it is", () => {
    const stands = { since: now - 5 * H, why: null, jobs: null };
    const says = (more: Partial<Its>, router: Partial<typeof routed> = {}, machines = [mac]) => {
      const text = page(machines, standby(more, router));
      const [short = "", routes = ""] = [
        read(text, '<p class="hub by', "</p>")[1],
        read(text, '<p class="hub', "</p>")[1],
      ];
      return [/<p class="is">(.*?)<\/p>/.exec(text)?.[1], short, routes];
    };
    expect(says({})).toEqual([undefined, "Takes over when mac is away", "Routes now"]);
    expect(says({ paused: true })).toEqual([
      ...["<b>Paused.</b> Pushes wait for mac while it is away.", "Paused", "Routes now"],
    ]);
    const desk = [{ ...mac, system: "linux" }];
    expect(says({ paused: true }, {}, desk)[0]).toBe("<b>Paused.</b> Pushes wait for mac while it is away.");
    expect(says({ prepared: null }).slice(0, 2)).toEqual([
      ...["<b>Not ready yet.</b> Its starter prepares it.", "Not ready yet"],
    ]);
    expect(says({}, { hears: [] }).slice(0, 2)).toEqual([
      ...['<b class="bad">It hears no push,</b> so it takes over nothing.', "Hears no push"],
    ]);
    const why = "npm has no <0.32.0> yet";
    expect(says({ prepared: { version: "0.32.0", sent: "x", why } }).slice(0, 2)).toEqual([
      ...[`<b class="bad">It can't start.</b> npm has no &lt;0.32.0&gt; yet.`, "Can't start"],
    ]);
    expect(says({ wrong: "no network", paused: true }).slice(0, 2)).toEqual([
      `<b class="bad">Its starter doesn't answer:</b> no network. It is paused here, and its starter is told once it answers.`,
      "Doesn't answer",
    ]);
    // The one that has the pushes is the one that routes.
    expect(says({ stands }, { takes: false })).toEqual([
      "<b>It has your pushes</b>, for 5 h 0 min. mac takes them back in a minute, with all that it did.",
      ...["Has your pushes now", "Routes again in a minute"],
    ]);
    expect(page([mac], standby({ stands }, { takes: false }))).toContain('<p class="hub"><b>mac</b>');
    // While it doesn't answer, the pushes aren't this machine's until that one is sure to have stopped.
    const silent = page([mac], standby({ wrong: "no network", stands }, { takes: false }));
    expect(silent).toContain('<p class="hub"><b>mac</b> <span>Routes again in a minute</span>');
    expect(silent).toContain('<p class="hub by"><b>Cloudflare</b>');
    expect(page([mac], standby({ wrong: "no network" }))).toContain('<p class="hub routes"><b>mac</b>');
    expect(page([mac], standby({ stands }, { takes: false }))).toContain('<p class="hub by routes">');
    expect(says({ stands, paused: true })).toEqual([
      "<b>It ends what it began.</b> It is there for 5 h 0 min. New pushes are mac's. It is paused, and takes over no more.",
      ...["Ends what it began", "Routes now"],
    ]);
    expect(says({ stands: { ...stands, why: "no room" } }).slice(0, 2)).toEqual([
      `<b class="bad">It is there for 5 h 0 min, and doesn't work:</b> no room.`,
      "Is there, and doesn't work",
    ]);
  });

  const section = (more: Partial<Its>, router: Partial<typeof routed> = {}, asked: Partial<Asked> = {}) => {
    const text = page([mac], { ...standby(more, router), pauses: true, ...asked });
    return text.slice(text.indexOf('data-part="standby"'), text.indexOf("<dl>"));
  };

  it("pauses the standby once that is asked for sure, and has it go on", () => {
    const link = '<a class="b" href="#/router?do=pause-standby">Pause…</a>';
    const resume = '<button type="button" class="b" data-machines="resume-standby">Resume</button>';
    const form = '<form class="panel" data-machines="pause-standby" aria-labelledby="pause-title">';
    expect([section({}).includes(link), section({}).includes(resume)]).toEqual([true, false]);
    // Beside handing the pushes over, and also when it doesn't work or its starter doesn't answer.
    expect(section({}).indexOf("Hand over now…")).toBeLessThan(section({}).indexOf(link));
    expect(section({ wrong: "no network" })).toContain(link);
    expect([section({ paused: true }).includes(link), section({ paused: true }).includes(resume)]).toEqual([
      false,
      true,
    ]);
    // Not by a dashboard that changes nothing, nor where that one routes for good.
    expect(section({}, {}, { pauses: false, change: "pause-standby" })).not.toMatch(/Pause…|pause-standby/);
    const stands = { since: now, why: null, jobs: null };
    const routes = section({ lent: now, works: true, stands }, { takes: false }, { change: "pause-standby" });
    expect(routes).not.toMatch(/Pause…|pause-standby/);
    const asks = section({}, {}, { change: "pause-standby" });
    expect([asks.includes(form), asks.includes(link)]).toEqual([true, false]);
    expect(asks).toContain('data-first tabindex="-1">Pause Cloudflare?</h2>');
    expect(asks).toContain(
      "<p>While mac is away, your pushes wait for it. What Cloudflare began goes on to its end, and comes here. It stays set up, with its keys, until you resume it.</p>",
    );
    // The pushes that it was handed for now, and one on a machine, which has that one's own sign-ins.
    const lent = section({ lent: now, works: false, stands }, { takes: false }, { change: "pause-standby" });
    expect(lent).toContain("your pushes wait for it. Your new pushes are mac&#39;s again first. What Cloudflare began");
    expect(section({ machine: "phone" }, {}, { change: "pause-standby" })).toContain(
      "It stays set up, until you resume it.",
    );
    // Not while it rests to be removed or changed over, as going on would end that; beside other work, it can be.
    const says = (paused: boolean, its: Asked) => section({ paused }, {}, { ...its, change: "pause-standby" });
    for (const its of resting)
      for (const paused of [true, false]) expect(says(paused, its)).not.toMatch(/Pause…|Resume|pause-standby/);
    for (const its of working)
      expect([says(true, its), says(false, its)]).toEqual([
        ...[expect.stringContaining(resume), expect.stringContaining(form)],
      ]);
    // Paused already, or a machine's own question, also once that one is gone: nothing is asked of it.
    expect(section({}, {}, { change: "pause" })).not.toContain(form);
    expect(section({ paused: true }, {}, { change: "pause-standby" })).not.toContain(form);
  });

  it("has it take the new pushes though this machine is there, once that is asked for sure, and gives them back", () => {
    const link = '<a class="b" href="#/router?do=hand-over">Hand over now…</a>';
    expect(section({})).toContain(link);
    // Only where it can be: here, and to one that works and hears something.
    expect(section({}, {}, { pauses: false, change: "hand-over" })).not.toMatch(/hand-over|data-machines="lend"/);
    for (const [why, more, router] of [
      ["The standby is paused: <code>towerline router resume</code> first.", { paused: true }],
      ["The standby isn&#39;t ready yet: it is being prepared.", { prepared: null }],
      [
        "Its starter is from before this: <code>towerline router add cloudflare</code> sends this one&#39;s.",
        { lends: false },
      ],
      ["Its starter doesn&#39;t answer: no &lt;network&gt;.", { wrong: "no <network>" }],
      ["The standby hears no push: <code>towerline router</code> says why.", {}, { hears: [] }],
    ] as [string, Partial<Its>, Partial<typeof routed>?][]) {
      expect(section(more, router)).not.toContain("hand-over");
      // Asked already, it stays, and says why it can't be.
      const text = section(more, router, { change: "hand-over" });
      expect(text).toContain('<form class="panel" data-machines="lend"');
      expect(text).toContain(`<p class="said refused" id="lend-said" data-own role="status">${why}</p>`);
    }
    const asks = section({}, {}, { change: "hand-over" });
    expect(asks).toContain('<p class="said" id="lend-said" role="status"></p>');
    expect(asks).not.toContain(link);
    expect(asks).toContain(
      '<form class="panel" data-machines="lend" aria-labelledby="lend-title"><h2 id="lend-title" data-first tabindex="-1">Hand over now?</h2>',
    );
    expect(asks).toContain(
      "<p>Cloudflare takes your new pushes from now on, though mac is awake, until you take them back.",
    );
    // A project that watches nothing has no push to wait for.
    expect(asks).toContain("can run waits until then. What a pre-push hook");
    const why = "the standby's GitHub token isn't enough: it is expired";
    const missing = [...routed.missing, { project: "a<pi", why }, { project: "app", why }];
    expect(section({}, { missing }, { change: "hand-over" })).toContain(
      "can run waits until then, and so do the pushes of a&lt;pi and app. What a pre-push hook",
    );
    // What is asked of a machine or a cloud is another question.
    expect(section({}, {}, { change: "hand-over", cloud: "boat" })).toContain(link);

    const lent = now - 12 * 60_000;
    const stands = { since: now - 11 * 60_000, why: null, jobs: { running: 1, waiting: 1 } };
    const takeBack = '<button type="button" class="b solid" data-machines="take-back">Take them back</button>';
    const its = (more: Partial<Its>, takes = false, hears = routed.hears) => {
      const text = section({ lent, ...more }, { takes, hears });
      expect(text).toContain(takeBack);
      expect(text).not.toContain("hand-over");
      return /<p class="is">(.*?)<\/p>/.exec(text)?.[1];
    };
    expect(its({ stands })).toBe("<b>It has your new pushes</b> for 12 min, as you asked: 1 job runs there, 1 waits.");
    expect(its({ stands: { ...stands, jobs: null } })).toBe("<b>It has your new pushes</b> for 12 min, as you asked.");
    expect(its({})).toBe("<b>It gets your new pushes</b> in a moment, as you asked.");
    expect(its({ stands: { ...stands, why: "no room" } })).toBe(
      `<b class="bad">It is there for 11 min 0 s, and doesn't work:</b> no room. mac takes your pushes back by itself when that lasts for 10 minutes.`,
    );
    expect(its({ wrong: "no network" }, true)).toBe(
      `<b class="bad">Its starter doesn't answer:</b> no network. New pushes run on mac until it does.`,
    );
    // For the moment in which its work comes here, as it is once this machine was away.
    const brings =
      "<b>What it did comes here,</b> as it does now and then. New pushes run on mac for these few minutes.";
    expect([its({ stands, brings: true }), its({ brings: true }, true)]).toEqual([brings, brings]);
    expect(its({ brings: true, prepared: { version: "1.2.3", sent: "x", why: "no" } }, true)).toBe(
      `<b class="bad">It can't start.</b> no.`,
    );
    // One whose token hears nothing any more: they aren't its again in a few minutes.
    expect(its({ brings: true }, true, [])).toBe(`<b class="bad">It hears no push,</b> so it takes over nothing.`);
    expect(section({ lent }, { takes: false }, { pauses: false })).not.toContain("take-back");
    const map = (more: Partial<Its>, takes = false, hears = routed.hears) => {
      const text = page([mac], standby({ lent, ...more }, { takes, hears }));
      return [read(text, '<p class="hub', "</p>")[1], read(text, '<p class="hub by', "</p>")[1]];
    };
    expect(map({ stands })).toEqual(["Handed its new pushes over", "Has your pushes now"]);
    expect(map({})).toEqual(["Handed its new pushes over", "Is starting"]);
    expect(map({ stands, brings: true })).toEqual(["Routes again in a minute", "Brings what it did"]);
    expect(map({ brings: true }, true)).toEqual(["Routes now", "Brings what it did"]);
    expect(map({ brings: true, wrong: "no" }, true)).toEqual(["Routes now", "Doesn't answer"]);
    expect(map({ brings: true }, true, [])).toEqual(["Routes now", "Hears no push"]);
    expect(map({ wrong: "no network" })).toEqual(["Routes again in a minute", "Doesn't answer"]);
    expect(map({ wrong: "no network" }, true)).toEqual(["Routes now", "Doesn't answer"]);
  });

  it("says how each cloud is, how many of its jobs run, and where its key is, never the key", () => {
    const rows = (clouds: Asked["clouds"], targets: LsTarget[] = [own, target("github", 5, 20)]) =>
      page([mac], clouds === undefined ? {} : { clouds }, targets)
        .split('<div data-part="clouds">')[1]
        ?.split("</div>")[0]
        ?.split("<tr")
        .slice(2)
        .map((row) => read(`<tr${row}`, "<tr", "</tr>"));
    const token = ["GH_TOKEN", "or", "GITHUB_TOKEN", ", else the sign-in of", "gh"];
    const its: KnownTarget[] = [
      ...known,
      { name: "instabox", room: 12, key: { variable: "MY_KEY", set: true } },
      { name: "boat", room: 5, unavailable: "sign in: `boat login`", key: { variable: "CI_BOAT_KEY", set: false } },
    ];
    expect(rows(cloudsOf(["github", "instabox", "boat"], its))).toEqual([
      ["GitHub", "Ready", "5", "20", ...token],
      ["Instabox", "Ready", "0", "12", "In", "MY_KEY"],
      ["Boat", "Can't run jobs now:", "sign in:", "boat login", "0", "5", "Its CLI's own sign-in"],
      ["Celesto", "Off", "-", "-", "-"],
    ]);
    // One saved here is told by its end, and by none when it has none to show.
    const saved = (ends: string | null) => {
      const key = { variable: "CI_BOAT_KEY", set: true, saved: { at: 1, ends } };
      return rows(cloudsOf(["boat"], [{ name: "boat", key }]))?.[2]?.slice(4);
    };
    expect(saved("7f3a")).toEqual(["Saved here, ends in", "••••", "7f3a"]);
    expect(saved(null)).toEqual(["Saved here"]);
    // What was changed since the agent started; and what it says while it takes no job.
    const full = [{ why: "no room", again: now + 60_000 }];
    const changed = cloudsOf(
      ["celesto"],
      [{ name: "github" }, { name: "instabox", full, key: { variable: "K", set: true } }],
    );
    expect(rows(changed)).toEqual([
      ["GitHub", "Ready. Off once the agent restarts", "5", "-", ...token],
      ["Instabox", "Takes no job now: no room; asked again in 60 s. Off once the agent restarts", "0", "-", "In", "K"],
      ["Boat", "Off", "-", "-", "-"],
      ["Celesto", "On once the agent restarts", "-", "-", "-"],
    ]);
    // The agent's environment says them over the file; one turned off still ends a job.
    const over = cloudsOf(["boat"], [{ name: "github" }], "TOWERLINE_TARGETS");
    expect(rows(over, [own, target("celesto", 1, null)])?.map((row) => row.slice(1, 3))).toEqual([
      ...[
        ["Ready", "0"],
        ["Off", "-"],
        ["Off", "-"],
        ["Off. What runs there goes on to its end", "1"],
      ],
    ]);
  });

  it("has a cloud turned on and off, and its limit and size changed, by its row", () => {
    const setting = <V>(value: V) => ({ value, set: true, running: null });
    const instabox: KnownTarget = { name: "instabox", room: 12, plan: 100, sizes: ["4x8", "2x4", "8x16"] };
    const clouds = (most: number | null = null, size: string | null = null, its = [...known, instabox]): Clouds => {
      const { config } = cloudsOf(["github", "instabox"]);
      return {
        config: { ...config, most: { instabox: setting(most) }, size: { instabox: setting(size) } },
        known: its,
      };
    };
    const part = (asked: Asked, targets: LsTarget[] = [own]) =>
      page([mac], { clouds: clouds(), edits: true, ...asked }, targets).split(' data-part="clouds"')[1] as string;
    const under = (asked: Asked, targets?: LsTarget[]) => read(part(asked, targets), "<fieldset>", "</fieldset>");
    // Each has what its row does; none on a page that only shows, and no turning where the variable says which are on.
    const acts = (html: string) => [...html.matchAll(/aria-label="((?:Edit|Turn) [^"]+)"/g)].map(([, name]) => name);
    expect(acts(part({}))).toEqual([
      ...["Edit GitHub", "Turn off GitHub", "Edit Instabox", "Turn off Instabox"],
      ...["Edit Boat", "Turn on Boat", "Edit Celesto", "Turn on Celesto"],
    ]);
    expect(acts(part({ edits: false }))).toEqual([]);
    const over = { clouds: cloudsOf(["boat"], known, "TOWERLINE_TARGETS") };
    expect(acts(part(over))).toEqual(["Edit GitHub", "Edit Instabox", "Edit Boat", "Edit Celesto"]);
    expect(page([mac], { ...over, edits: true })).toContain(
      "The agent was started with <code>TOWERLINE_TARGETS</code>, which says which ones are on.",
    );
    expect(under({ ...over, cloud: "boat", change: "off" })[0]).toBe("Edit Boat");
    // Its limit, and the sizes its plan has: its own when none is chosen, or that one is.
    expect(under({ cloud: "instabox" })).toEqual([
      ...["Edit Instabox", "At most, at once", "Size of a box"],
      ...["4 processors, 8 GB", "2 processors, 4 GB", "8 processors, 16 GB"],
      ...["With no number: as many as its plan runs, 100 now.", "Save", "Cancel"],
    ]);
    const fields = (most: number | null, size: string | null, its?: KnownTarget[]) => {
      const html = part({ cloud: "instabox", clouds: clouds(most, size, its) });
      const [, value, placeholder] = /name="most"[^>]* value="([^"]*)" placeholder="([^"]*)"/.exec(html) ?? [];
      return [value, placeholder, /<option value="([^"]*)" selected>([^<]*)/.exec(html)?.slice(1).join(": ")];
    };
    expect(fields(null, null)).toEqual(["", "100", ": 4 processors, 8 GB"]);
    expect(fields(12, "4x8")).toEqual(["12", "100", "4x8: 4 processors, 8 GB"]);
    // The same size now, and yet not the same choice: the plan's own may change, and this one can be taken back.
    expect(under({ cloud: "instabox", clouds: clouds(12, "4x8") }).slice(3, 7)).toEqual([
      ...["Instabox's own", "2 processors, 4 GB", "8 processors, 16 GB", "4 processors, 8 GB"],
    ]);
    expect(fields(12, "8x16")).toEqual(["12", "100", "8x16: 8 processors, 16 GB"]);
    // One that its plan hasn't, or whose plan isn't known, as it is off; and none to choose from.
    expect(fields(null, "16x32")).toEqual(["", "100", "16x32: 16 processors, 32 GB, which its plan hasn&#39;t"]);
    expect(fields(null, "8x16", known)).toEqual(["", "", "8x16: 8 processors, 16 GB"]);
    expect(fields(null, null, known)).toEqual(["", "", undefined]);
    expect(under({ cloud: "instabox", clouds: clouds(null, null, known) })).toContain(
      "With no number: as many as its plan runs.",
    );
    expect(under({ cloud: "github" }).slice(0, 4)).toEqual([
      ...["Edit GitHub", "At most, at once", "With no number: 20, as many as GitHub Free runs.", "Its token is in"],
    ]);
    // Turned off once asked, with what becomes of what runs there.
    const off = (n: number, more: Asked = {}) =>
      under({ cloud: "instabox", change: "off", ...more }, [own, target("instabox", n, 12)]);
    expect(off(0)).toEqual(["Turn Instabox off?", "No new job goes there.", "Turn off", "Cancel"]);
    expect(off(1)).toEqual([
      ...["Turn Instabox off?", "No new job goes there. 1 job runs there now."],
      ...["Turn off, let it end", "Turn off, end it now", "Cancel"],
    ]);
    const saved = { at: 1, ends: "7f3a" };
    const keys: KeysView = {
      ...{ schema: 1, kept: "file" },
      keys: [{ name: "instabox", variable: "K", set: false, saved, on: true }],
    };
    expect(off(2, { keys }).slice(1, 4)).toEqual([
      "No new job goes there. 2 jobs run there now. The key stays saved, for when you turn it on again.",
      ...["Turn off, let them end", "Turn off, end them now"],
    ]);
    // One that is off has nothing to turn off, and no other name is a cloud.
    expect(under({ cloud: "boat", change: "off" })[0]).toBe("Edit Boat");
    for (const cloud of ["mars", "local"]) expect(part({ cloud })).not.toContain("<fieldset>");
  });

  it("has a cloud's key saved, replaced and removed under its row, and shows its end alone", () => {
    const keysOf = (its: Partial<KeyView> = {}, kept: KeysView["kept"] = "keychain"): KeysView => ({
      ...{ schema: 1, kept },
      keys: [
        { name: "instabox", variable: "CI_INSTABOX_KEY", set: false, saved: { at: now, ends: "9e1c" }, on: false },
        { name: "boat", variable: "CI_BOAT_KEY", set: false, saved: null, on: true, ...its },
      ],
    });
    const saved = { at: now, ends: "7f3a" };
    const part = (asked: Asked, targets: LsTarget[] = [own]) =>
      page(
        [mac],
        { clouds: cloudsOf(["boat"], [{ name: "boat" }]), edits: true, keys: keysOf(), ...asked },
        targets,
      ).split(' data-part="clouds"')[1] as string;
    /** What is under Boat's row, as it is read. */
    const under = (its: Partial<KeyView>, more: Asked = {}, targets?: LsTarget[]) => {
      const html = part({ cloud: "boat", keys: keysOf(its), ...more }, targets);
      return read(html, "<fieldset>", "</fieldset>").join(" ");
    };
    // None is a form until it is edited.
    const list = part({});
    expect(list).toContain('<span aria-hidden="true">•••• </span>9e1c</td>');
    expect(list).not.toContain("<fieldset>");
    // None saved: the field, whatever is asked of it. A browser is told to keep nothing of it, and that it isn't a password.
    const limit = "At most, at once With no number: as many as its plan runs.";
    for (const change of [undefined, "replace", "remove"]) {
      expect(under({}, { change })).toBe(
        `Edit Boat ${limit} Boat key A job must be able to run with it, or it isn't saved. It is kept in this machine's Keychain, and this page never shows more than its last 4 characters. Save Cancel`,
      );
    }
    // It is what is asked for first, where jobs can't run without it.
    const first = (html: string) => /name="([a-z]+)"[^>]* data-first>/.exec(html)?.[1];
    const without = cloudsOf(["boat"], [{ name: "boat", unavailable: "it isn't signed in" }]);
    expect([first(part({ cloud: "boat" })), first(part({ cloud: "boat", clouds: without }))]).toEqual(["most", "key"]);
    expect(part({ cloud: "boat" })).toContain('type="text" placeholder="Paste it here" autocomplete="off"');
    expect(under({ set: true }, { keys: keysOf({ set: true }, "file") })).toContain(
      "It is used instead of the one in CI_BOAT_KEY . It is kept in a file of this machine that only you can read,",
    );
    // Saved: how it is, with what is done with it.
    expect(under({ saved })).toBe(
      `Edit Boat ${limit} Key ends in •••• 7f3a ✓ Works. Saved [0 min], in this machine's Keychain. Test Replace Remove Save Cancel`,
    );
    expect(under({ saved: { at: now, ends: null } })).toStartWith(`Edit Boat ${limit} Key ✓ Works. Saved`);
    expect(under({ saved, unavailable: "no" })).toContain("7f3a Saved [0 min], in this machine's Keychain. Test");
    expect(under({ saved, on: false })).toContain("Keychain. It is used once Boat is on. Test");
    expect(under({ saved: { at: null, ends: null, why: "`keys.json` is <odd>" } })).toContain(
      "Key It can't be read: keys.json is &lt;odd&gt;. Test",
    );
    expect(under({ saved }, { change: "replace" })).toContain(
      "It takes the place of the key that ends in 7f3a, once a job could run with it.",
    );
    // Removed: what is used then, and not while jobs run with it.
    expect(under({ saved }, { change: "remove" })).toBe(
      "Edit Boat Remove the Boat key that ends in 7f3a? Then no job runs there, unless its CLI is signed in on this machine. The key itself goes on working until you end it at Boat. Remove it Keep it",
    );
    expect(under({ saved, set: true }, { change: "remove" })).toContain("Jobs there then use the one in CI_BOAT_KEY .");
    const runs = (n: number) => under({ saved }, { change: "remove" }, [own, target("boat", n, 5)]);
    expect(runs(1)).toEndWith("1 job runs there now with it: it can be removed once that one ends. Keep it");
    expect(runs(2)).toEndWith("2 jobs run there now with it: it can be removed once they end. Keep it");
    // Another one saved, or another thing asked, is another form: what was typed isn't kept for it.
    const from = (asked: Asked) => / data-from="([^"]*)"/.exec(part({ cloud: "boat", ...asked }))?.[1];
    expect([from({}), from({ keys: keysOf({ saved }) }), from({ change: "replace" })]).toEqual([
      ...["boat  ", `boat  ${now}`, "boat replace "],
    ]);
  });

  it("shows the rest when the settings file can't be read", () => {
    const wrong = page([mac], { clouds: { wrong: "`config.json` isn't <JSON>" } });
    expect(wrong).toContain('<p class="bad"><code>config.json</code> isn&#39;t &lt;JSON&gt;.</p>');
    expect(wrong).toContain("Routes now");
  });
});
