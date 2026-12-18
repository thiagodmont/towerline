import { describe, expect, it } from "bun:test";
import { choicesOf } from "../src/filter.ts";
import { historyView, statsView } from "../src/history.ts";
import type { Job } from "../src/model.ts";
import {
  escape,
  html,
  noRunPage,
  performancePage,
  queuePage,
  type RunsFilter,
  type RunsView,
  route,
  runPage,
  runsPage,
  signalsPage,
  sparkline,
  ticks,
  timeline,
} from "../src/pages.ts";
import { type Signal, signalsView } from "../src/signals.ts";
import { lsView, statusView } from "../src/views.ts";
import { history, historyAt, info, jobs, passed, signalJobs, signalsAt } from "./fixtures/jobs.ts";

const WEEK = 7 * 24 * 3600_000;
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
      { ls, history: empty, ended: { all: 0, states: {} }, choices: none, ...view },
      { since: "7d", ...filter },
      historyAt,
    ).text;

  it("shows what runs and waits, then the jobs that ended, with the filters chosen", () => {
    const page = shown(
      {
        history: week,
        ended: { all: 5, states: { passed: 3, failed: 1, replaced: 1 } },
        choices: choicesOf(history),
      },
      { project: "web" },
    );
    expect(page).toContain("local: 1 of 2 slots in use");
    expect(page).toContain('<a href="#/runs/jmxm8fcg7613925b0">web › e2e</a>');
    expect(page).toContain('<span class="badge running">running</span>');
    expect(page).toContain('<span class="badge queued">waiting</span>');
    expect(page).toContain("longer than usual");
    expect(page).toContain(" · for the lock port:8787, held by web › e2e");
    expect(page).toContain('<option value="web" selected>web</option>');
    expect(page).toContain('<a href="#/?project=web&amp;since=7d" aria-current="true">7 days</a>');
    expect(page).toContain('<a href="#/?project=web&amp;since=24h">24 hours</a>');
    expect(page).toContain('<a href="#/?project=web&amp;since=7d" aria-current="true">All <b>5</b></a>');
    expect(page).toContain('<a href="#/?project=web&amp;state=failed&amp;since=7d">failed <b>1</b></a>');
    expect(page).toContain("lost <b>0</b>");
    // What the filters suggest: a pull request says its branch.
    expect(page).toContain('<option value="fix/login"></option>');
    expect(page).toContain('<option value="#12">fix/login</option>');
    expect(page).toContain('<a href="#/?since=7d">Clear filters</a>');
    expect(page).toContain('<span class="badge failed">failed (exit 1)</span>');
    expect(page).toContain('<span class="badge canceled">replaced</span>');
    // A branch and a pull request lead to their runs; a job says where it ran, or that it never did.
    expect(page).toContain(
      '<a href="#/?project=web&amp;branch=fix%2Flogin&amp;since=7d">fix/login</a> <a href="#/?project=web&amp;pr=12&amp;since=7d">#12</a> <code>9f8e7d6</code></td><td>local</td>',
    );
    expect(page).toContain("</a> </td><td>-</td>");
    expect(page).toContain("<td>60%</td><td>1.1 GB</td>");
  });

  it("says one job's times only, and when older jobs are left out", () => {
    expect(shown({ history: week, ended: { all: 5, states: {} } })).toContain('<p class="quiet">5 jobs</p>');
    const job = { project: "web", name: "e2e" };
    expect(shown({ history: week, ended: { all: 5, states: {} }, job })).toContain(
      "5 jobs · web › e2e, 3 passed: p50 2 min 10 s, p90 2 min 20 s, slowest 2 min 20 s</p>",
    );
    expect(shown({ history: week, ended: { all: 900, states: {} } })).toContain(
      "The newest 5 of 900 jobs: filter to see older ones",
    );
    const one = { ...week, jobs: week.jobs.slice(0, 1) };
    expect(shown({ history: one, ended: { all: 9, states: { failed: 1 } } }, { state: "failed" })).toContain(">1 job<");
    // Several states, as a signal leads to: a choice of its own, counted together.
    const several = shown(
      { history: one, ended: { all: 9, states: { canceled: 1, replaced: 2 } } },
      { state: "canceled,replaced" },
    );
    expect(several).toContain(
      '<a href="#/?state=canceled%2Creplaced&amp;since=7d" aria-current="true">canceled or replaced <b>3</b></a>',
    );
  });

  it("says when nothing runs, waits or ended, or matches, and estimates a start", () => {
    const page = shown({ ls: lsView(undefined, [], {}, historyAt) });
    expect(page).toContain("no agent");
    expect(page).toContain("Nothing runs or waits.");
    expect(page).toContain("<p>No job ended then.</p>");
    expect(page).not.toContain("Clear filters");
    const filtered = shown({ ls: lsView(undefined, [], {}, historyAt) }, { branch: "nope" });
    expect(filtered).toContain("Nothing that matches runs or waits.");
    expect(filtered).toContain('No job that ended then matches. <a href="#/?since=7d">Clear filters</a>');
    expect(shown({}, { state: "lost" })).toContain("No job that ended then matches.");
    const waiting = lsView(
      info,
      jobs,
      { usual: { jmxm8fcg7613925b0: 9_000_000, jmxm8fcot0cce706e: 60_000 } },
      historyAt,
    );
    const estimated = shown({ ls: waiting });
    // e2e started 59 min ago and usually takes 150 min; unit starts when it ends, then test (after unit's minute).
    expect(estimated).toContain(">about 91 min 1 s left<");
    expect(estimated).toContain(">starts in about 91 min 1 s<");
    expect(estimated).toContain(">starts in about 92 min 1 s · for the lock port:8787, held by web › e2e<");
    expect(shown({ ls: lsView(info, jobs, {}, historyAt) })).toContain("#2 in line");
  });

  it("says a trend, and a slow run", () => {
    const view = { ...historyView(history, historyAt, { stretch: WEEK, limit: 1 }), trend: -0.25 };
    view.jobs = view.jobs.map((job) => ({ ...job, slow: true, ranMs: 600_000 }));
    const job = { project: "web", name: "e2e" };
    const page = shown({ history: view, job });
    expect(page).toContain("; p50 25% faster than before");
    expect(page).toContain('10 min 0 s <span class="badge failed">slow</span>');
    expect(shown({ history: { ...view, trend: 0.1 }, job })).toContain("10% slower");
    expect(shown({ history: { ...view, trend: 0.004 }, job })).toContain("; p50 as fast as before");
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
    const job = statusView(
      { ...passed, dirty: true, weight: 2, pr: { number: 12, url: "https://x.test/12" } },
      undefined,
      {
        usualMs: 130_000,
      },
    ).job;
    const page = runPage(job, [{ id: "jo", project: "api", name: "unit", state: "passed" }], historyAt).text;
    expect(page).toContain("<h2>web › e2e</h2>");
    expect(page).toContain("<tr><th>command</th><td>pnpm e2e</td></tr>");
    expect(page).toContain("<tr><th>exit code</th><td>0</td></tr>");
    expect(page).toContain("4e3f386b6521138b8ff3e3fc20ebdf1810c007f7, with changes to tracked files");
    expect(page).toContain('<a href="https://x.test/12" rel="noreferrer">#12</a>');
    expect(page).toContain("<tr><th>weight</th><td>2</td></tr>");
    expect(page).toContain("<tr><th>locks</th><td>port:8787</td></tr>");
    expect(page).toContain("<tr><th>usual time</th><td>2 min 10 s</td></tr>");
    expect(page).toContain("<tr><th>cpu</th><td>p95 62%, average 41% of the machine</td></tr>");
    expect(page).toContain("<tr><th>memory</th><td>peak 1.2 GB</td></tr>");
    expect(page).toContain("<tr><th>machine</th><td>18% busy while it waited</td></tr>");
    expect(page).toContain("among them the holders of its locks");
    expect(page).toContain('<a href="#/runs/jo">api › unit</a>');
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
    const page = runPage(statusView(bare).job, [], historyAt).text;
    expect(page).not.toContain("<th>commit</th>");
    expect(page).not.toContain("<th>cpu</th>");
    expect(page).not.toContain("javascript:");
    expect(page).toContain("<td>#3</td>");
    expect(page).toContain('<a href="#/runs/jnew">api › unit</a>');
    expect(page).toContain("Nothing ran on its target while it waited.");
    expect(page).not.toContain("among them");
    expect(runPage(statusView({ ...bare, pr: { number: 3, url: null } }).job, [], historyAt).text).toContain(
      "<td>#3</td>",
    );
  });

  it("escapes its command and names", () => {
    const job = statusView({ ...passed, command: [HOSTILE], name: HOSTILE }).job;
    const page = runPage(job, [], historyAt).text;
    expect(page).not.toContain("<script>");
    expect(page).toContain("<h2>web › &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;</h2>");
    expect(page).toContain("<td>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;</td>");
  });

  it("draws its wait, then its run, on one scale", () => {
    const at = { createdAt: 0, startedAt: 1000, endedAt: 4000 };
    expect(timeline(at, 9000).text).toContain('<rect class="waited" x="0" y="8" width="250.0"');
    expect(timeline(at, 9000).text).toContain('<rect class="ran" x="250.0" y="8" width="750.0"');
    expect(timeline(at, 9000).text).not.toContain("still going");
    // Still running: up to now. Still waiting: all wait. Canceled while it waited: its wait until then.
    expect(timeline({ ...at, endedAt: null }, 5000).text).toContain("ran 4 s · still going");
    const waiting = timeline({ createdAt: 0, startedAt: null, endedAt: null }, 2000).text;
    expect(waiting).toContain('width="1000.0"');
    expect(waiting).not.toContain("ran ");
    expect(timeline({ createdAt: 0, startedAt: null, endedAt: 3000 }, 9000).text).toContain("waited 3 s</p>");
  });

  it("says when the run isn't kept", () => {
    expect(noRunPage("j<1>").text).toContain("<code>j&lt;1&gt;</code>");
  });
});

describe("the queue page", () => {
  const H = 3600_000;
  const at = (ms: number) => new Date(ms).toISOString().slice(11, 16);
  const jobOf = (fields: Partial<Job>): Job => ({ ...passed, ...fields }) as Job;

  it("draws each target's lanes with its jobs, each a link, and how many waited", () => {
    const run = jobOf({ id: "j1", project: "web", startedAt: 1 * H, endedAt: 2 * H });
    const failed = jobOf({ id: "j2", project: HOSTILE, state: "failed", startedAt: 2 * H, endedAt: 3 * H });
    const targets = [
      {
        target: "local",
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
    const page = queuePage(targets, steps, 0, 4 * H, { since: "6h" }, [HOSTILE, "web"], at).text;
    expect(page).toContain("<h3>local: 2 lanes</h3>");
    expect(page).toContain('<a href="#/queue?since=6h" aria-current="true">6 hours</a>');
    expect(page).toContain(
      '<a href="#/runs/j1"><rect class="job p1 passed" x="250.0" y="0" width="250.0" height="20">',
    );
    // A job of two lanes: a box in each, both in its link.
    expect(page).toContain(
      '<a href="#/runs/j2"><rect class="job p0 failed" x="500.0" y="0" width="250.0" height="20">',
    );
    expect(page).toMatch(/<a href="#\/runs\/j2">(<rect [^>]*><title>[^<]*<\/title><\/rect>){2}<\/a>/);
    expect(page).toContain('class="job p0 failed" x="500.0" y="24"');
    expect(page).toContain("<title>web › e2e: passed, ran 60 min 0 s</title>");
    expect(page).not.toContain("<script>");
    expect(page).toContain('<text class="tick" x="250.0" y="63">01:00</text>');
    expect(page).toContain("At most 2 waiting at once.");
    expect(page).toContain('points="0.0,60.0 250.0,60.0 250.0,0.0 500.0,0.0 500.0,60.0 1000.0,60.0"');
    // One project's jobs only.
    const web = queuePage(targets, steps, 0, 4 * H, { since: "6h", project: "web" }, [HOSTILE, "web"], at).text;
    expect(web).toContain("#/runs/j1");
    expect(web).not.toContain("#/runs/j2");
    // A project's colour is its place among every project kept, whatever the page shows; those past the last share one.
    const order = [...Array.from({ length: 8 }, (_, i) => `old${i}`), "web"];
    const kept = queuePage(targets, steps, 0, 4 * H, { since: "6h" }, ["web"], at, () => 0, order).text;
    expect(kept).toContain('<span class="swatch p8"></span> web');
    expect(
      queuePage(targets, steps, 0, 4 * H, { since: "6h" }, ["web"], at, () => 0, ["a", "b", "web"]).text,
    ).toContain('class="job p2 passed"');
    // A project none of whose jobs ran: no lanes, and it says so.
    const none = queuePage(targets, steps, 0, 4 * H, { since: "6h", project: "api" }, [HOSTILE, "web"], at).text;
    expect(none).toContain("No job ran then.");
    expect(none).not.toContain("<h3>local");
  });

  it("says when nothing ran or waited", () => {
    const page = queuePage([], [{ at: 0, waiting: 0 }], 0, H, { since: "1h" }, [], at).text;
    expect(page).toContain("No job ran then.");
    expect(page).toContain("No job waited then.");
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
  it("says each job's runs, times, trend, CPU and memory, with a line of its run times", () => {
    const stats = statsView(history, historyAt, { stretch: WEEK });
    const sparks = new Map([[JSON.stringify(["web", "e2e"]), [null, 120_000, null, 140_000]]]);
    const page = performancePage(stats, sparks, { since: "7d" }, ["api", "web"]).text;
    expect(page).toContain('<a href="#/?project=web&amp;name=e2e&amp;since=7d">web › e2e</a>');
    expect(page).toContain("<td>2 min 10 s</td>");
    expect(page).toContain("only 3 passed runs");
    expect(page).toContain("<td>60%</td><td>1.1 GB</td>");
    expect(page).toContain('<polyline points="40.0,22.0 120.0,2.0"></polyline>');
    expect(page).toContain("web: ran 12 min, waited 1 min");
    // A job with no line, or one point of it.
    expect(page).toContain('<span class="quiet">-</span>');
    expect(sparkline([5000]).text).toContain('<circle cx="60.0" cy="12.0" r="2">');
    expect(sparkline([null, null]).text).toContain("-");
  });

  it("says a trend, or why there is none", () => {
    const stats = statsView(history, historyAt, { stretch: WEEK });
    const row = stats.rows[0] as (typeof stats.rows)[0];
    const page = (r: Partial<typeof row>) =>
      performancePage({ ...stats, rows: [{ ...row, ...r }] }, new Map(), { since: "7d" }, []).text;
    expect(page({ tooFew: false, trend: null, passedBefore: 2 })).toContain("only 2 before");
    expect(page({ tooFew: false, trend: null, passedBefore: 9 })).toContain("<td>-</td><td>");
    expect(page({ tooFew: false, trend: 0.2, passedBefore: 9 })).toContain("<td>20% slower</td>");
    expect(page({ tooFew: false, trend: 0.001, passedBefore: 9 })).toContain("<td>as fast</td>");
    expect(page({ passed: 1, tooFew: true, sharePassed: null, cpuP95: null, peakRss: null })).toContain(
      "only 1 passed run<",
    );
    expect(performancePage({ ...stats, rows: [] }, new Map(), { since: "7d" }, []).text).toContain(
      "No job ended then.",
    );
  });
});

describe("the signals page", () => {
  it("shows each signal with its jobs, each leading to its runs, then those that didn't show", () => {
    const view = signalsView(signalJobs, signalsAt, { stretch: WEEK });
    const page = signalsPage(view, { since: "7d" }, ["api", "cli", "web"]).text;
    expect(page).toContain("1 h 49 min run; a signal shows from 10 min.");
    expect(page).toContain("<h3>waiting for a slot: 42 min over 6 runs</h3>");
    expect(page).toContain("another slot, or a lower weight, may help");
    expect(page).toContain('<a href="#/?project=web&amp;name=e2e&amp;state=failed&amp;since=7d">web › e2e</a>');
    expect(page).toContain("<code>towerline history --project web --name e2e --state failed --since 7d</code>");
    expect(page).toContain("<h3>waiting for a lock: 12 min over 1 run</h3>");
    expect(page).toContain('<a href="#/?project=cli&amp;name=test&amp;since=7d">cli › test</a>');
    expect(page).toContain("<code>towerline history --project cli --name test --since 7d</code>");
    // Each row's runs, each leading to its page: however many runs the job has after them.
    const [slot] = view.signals as [Signal];
    expect(page).toContain('<details class="runs"><summary>6 runs</summary>');
    for (const id of (slot.rows[0] as Signal["rows"][0]).ids)
      expect(page).toContain(`<a href="#/runs/${id}"><code>${id}</code></a>`);
    expect(page).toContain("<h3>No sign of</h3>");
    expect(page).toContain("<li>the same commit passed again: 1 run, 8 min</li>");
    expect(page).toContain("<li>canceled after half the usual time or more</li>");
  });

  it("leads a signal of several states to their runs, and says when the machine's load wasn't read", () => {
    const view = signalsView(signalJobs, signalsAt, { stretch: WEEK });
    const [slot, , flaky] = view.signals as [Signal, Signal, Signal];
    const page = signalsPage(
      {
        ...view,
        signals: [
          { ...slot, load: null },
          { ...flaky, kind: "canceled-late" },
        ],
      },
      { since: "7d" },
      [],
    ).text;
    expect(page).toContain("how busy the machine was while they waited isn&#39;t known");
    expect(page).toContain(
      '<a href="#/?project=web&amp;name=e2e&amp;state=canceled%2Creplaced&amp;since=7d">web › e2e</a>',
    );
  });

  it("says when nothing ended, or no signal shows", () => {
    expect(signalsPage(signalsView([], signalsAt, { stretch: WEEK }), { since: "7d" }, []).text).toContain(
      "No job ended then.",
    );
    const quiet = signalsView(signalJobs.slice(0, 2), signalsAt, { stretch: WEEK });
    expect(signalsPage(quiet, { since: "7d" }, []).text).toContain("No signal shows.");
    const all = signalsView(signalJobs, signalsAt, { stretch: WEEK });
    const noneQuiet = { ...all, signals: all.signals.filter((s) => s.shown) };
    expect(signalsPage(noneQuiet, { since: "7d" }, []).text).not.toContain("No sign of");
  });
});
