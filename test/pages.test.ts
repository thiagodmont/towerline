import { describe, expect, it } from "bun:test";
import { historyView } from "../src/history.ts";
import type { Job } from "../src/model.ts";
import { escape, html, noRunPage, route, runPage, runsPage, timeline } from "../src/pages.ts";
import { lsView, statusView } from "../src/views.ts";
import { history, historyAt, info, jobs, passed } from "./fixtures/jobs.ts";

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

  it("shows what runs and waits, then the jobs that ended, with the filters chosen", () => {
    const view = historyView(history, historyAt, { stretch: WEEK, limit: 200 });
    const page = runsPage(ls, view, { since: "7d", project: "web" }, ["api", "web"], historyAt).text;
    expect(page).toContain("local: 1 of 2 slots in use");
    expect(page).toContain('<a href="#/runs/jmxm8fcg7613925b0">web › e2e</a>');
    expect(page).toContain('<span class="badge running">running</span>');
    expect(page).toContain('<span class="badge queued">waiting</span>');
    expect(page).toContain("longer than usual");
    expect(page).toContain(" · for the lock port:8787, held by web › e2e");
    expect(page).toContain('<option value="web" selected>web</option>');
    expect(page).toContain('<option value="7d" selected>7d</option>');
    expect(page).toContain("3 passed: p50 2 min 10 s, p90 2 min 20 s, slowest 2 min 20 s");
    expect(page).toContain('<span class="badge failed">failed (exit 1)</span>');
    expect(page).toContain('<span class="badge canceled">replaced</span>');
    expect(page).toContain("fix/login #12 9f8e7d6");
    expect(page).toContain("<td>60%</td><td>1.1 GB</td>");
  });

  it("says when nothing runs, waits or ended, and estimates a start", () => {
    const empty = historyView([], historyAt, { stretch: WEEK, limit: 200 });
    const none = lsView(undefined, [], {}, historyAt);
    const page = runsPage(none, empty, { since: "24h" }, [], historyAt).text;
    expect(page).toContain("no agent");
    expect(page).toContain("Nothing runs or waits.");
    expect(page).toContain("no passed run then");
    expect(page).toContain("No job ended then.");
    const waiting = lsView(
      info,
      jobs,
      { usual: { jmxm8fcg7613925b0: 9_000_000, jmxm8fcot0cce706e: 60_000 } },
      historyAt,
    );
    const estimated = runsPage(waiting, empty, { since: "7d" }, [], historyAt).text;
    // e2e started 59 min ago and usually takes 150 min; unit starts when it ends, then test (after unit's minute).
    expect(estimated).toContain(">about 91 min 1 s left<");
    expect(estimated).toContain(">starts in about 91 min 1 s<");
    expect(estimated).toContain(">starts in about 92 min 1 s · for the lock port:8787, held by web › e2e<");
    expect(runsPage(lsView(info, jobs, {}, historyAt), empty, { since: "7d" }, [], historyAt).text).toContain(
      "#2 in line",
    );
  });

  it("says a trend, and a slow run", () => {
    const view = {
      ...historyView(history, historyAt, { stretch: WEEK, limit: 1 }),
      trend: -0.25,
    };
    view.jobs = view.jobs.map((job) => ({ ...job, slow: true, ranMs: 600_000 }));
    const page = runsPage(ls, view, { since: "7d" }, [], historyAt).text;
    expect(page).toContain("; p50 25% faster than before");
    expect(page).toContain('10 min 0 s <span class="badge failed">slow</span>');
    expect(runsPage(ls, { ...view, trend: 0.1 }, { since: "7d" }, [], historyAt).text).toContain("10% slower");
    expect(runsPage(ls, { ...view, trend: 0.004 }, { since: "7d" }, [], historyAt).text).toContain(
      "; p50 as fast as before",
    );
  });

  it("escapes every name: a project's, a job's, a branch's", () => {
    const hostile = { ...passed, id: "jx", project: HOSTILE, name: HOSTILE, branch: HOSTILE };
    const view = historyView([hostile], historyAt, { stretch: WEEK, limit: 200 });
    const page = runsPage(ls, view, { since: "7d", name: HOSTILE }, [HOSTILE], historyAt).text;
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
