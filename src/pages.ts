import { ago, bytes, type HistoryJob, type HistoryView, percent, title } from "./history.ts";
import type { Job } from "./model.ts";
import { duration } from "./run.ts";
import type { LsJob, LsView, StatusJob } from "./views.ts";

/*
 * The dashboard's pages, as HTML fragments the page puts in its main part (docs/PLAN.md › The dashboard). Pure: the
 * views the CLI's `--json` gives come in, HTML comes out. Every value is escaped: a project, a branch, a command and a
 * log are anyone's text. The page's policy runs no script from them either (`Content-Security-Policy`).
 */

/** HTML already escaped, or made here: put as it is. */
export class Html {
  constructor(readonly text: string) {}
  toString(): string {
    return this.text;
  }
}

/** Text as HTML: the five characters that mean something there escaped, and control characters shown as `?`. */
export function escape(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "?")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

type Part = string | number | Html | null | undefined | false | readonly Part[];

function part(value: Part): string {
  if (value === null || value === undefined || value === false) return "";
  if (value instanceof Html) return value.text;
  if (Array.isArray(value)) return value.map(part).join("");
  return escape(String(value));
}

/** A template of HTML: what goes in it is escaped, but `Html` (other templates) and lists of them. */
export function html(strings: TemplateStringsArray, ...values: Part[]): Html {
  return new Html(strings.reduce((out, s, i) => out + s + (i < values.length ? part(values[i] as Part) : ""), ""));
}

/** A link to a page of the dashboard: its route (after `#`), with a query of the values given. */
export function route(path: string, query: Record<string, string | undefined> = {}): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== "") params.set(key, value);
  const q = params.toString();
  return `#${path}${q === "" ? "" : `?${q}`}`;
}

/** A job's state as a badge: "passed", "failed (exit 1)", "replaced", "running"… */
function badge(job: { state: string; exitCode: number | null; replacedBy?: string | null }): Html {
  const replaced = job.state === "canceled" && job.replacedBy !== undefined && job.replacedBy !== null;
  const word = replaced
    ? "replaced"
    : job.state === "failed" && job.exitCode !== null
      ? `failed (exit ${job.exitCode})`
      : job.state === "queued"
        ? "waiting"
        : job.state;
  return html`<span class="badge ${replaced ? "canceled" : job.state}">${word}</span>`;
}

function jobLink(job: { id: string; project: string; name: string }): Html {
  return html`<a href="${route(`/runs/${encodeURIComponent(job.id)}`)}">${title(job)}</a>`;
}

/** What a job ran for, in a few words: its branch, pull request and commit. */
function madeFor(job: { branch: string | null; pr: { number: number } | null; commit: string | null }): string {
  return [job.branch, job.pr === null ? null : `#${job.pr.number}`, job.commit === null ? null : job.commit.slice(0, 7)]
    .filter((s): s is string => s !== null)
    .join(" ");
}

/** The filters of the runs page, as its route's query says them. */
export interface RunsFilter {
  project?: string;
  name?: string;
  state?: string;
  /** `--since`'s words: `24h`, `7d`, `30d`. */
  since: string;
}

export const SINCE_CHOICES = ["24h", "7d", "30d"] as const;
export const STATE_CHOICES = ["passed", "failed", "canceled", "replaced", "lost"] as const;

/** The runs page: what runs and waits now, then the jobs that ended, filtered. */
export function runsPage(
  ls: LsView,
  history: HistoryView,
  filter: RunsFilter,
  projects: readonly string[],
  now: number,
): Html {
  const live = ls.targets.flatMap((t) => [...t.running, ...t.queued]);
  const slots = ls.targets.map((t) =>
    t.slots === null ? `${t.name}: ${t.used} in use` : `${t.name}: ${t.used} of ${t.slots} slots in use`,
  );
  const p = history.passed;
  const option = (value: string, chosen: string | undefined, label = value) =>
    html`<option value="${value}"${value === (chosen ?? "") ? html` selected` : ""}>${label}</option>`;
  return html`<section>
<h2>Now</h2>
<p class="quiet">${slots.join(" · ") || "no agent"}</p>
${
  live.length === 0
    ? html`<p>Nothing runs or waits.</p>`
    : html`<table><thead><tr><th>state</th><th>job</th><th>for</th><th>since</th><th></th></tr></thead><tbody>${live.map(
        (job) => liveRow(job, now),
      )}</tbody></table>`
}
</section>
<section>
<h2>Ended</h2>
<form class="filters" data-route="/">
<label>project <select name="project">${option("", filter.project, "any")}${projects.map((name) => option(name, filter.project))}</select></label>
<label>job <input name="name" value="${filter.name ?? ""}" placeholder="any"></label>
<label>state <select name="state">${option("", filter.state, "any")}${STATE_CHOICES.map((s) => option(s, filter.state))}</select></label>
<label>since <select name="since">${SINCE_CHOICES.map((s) => option(s, filter.since))}</select></label>
<button>Show</button>
</form>
<p class="quiet">${
    p === null
      ? "no passed run then"
      : `${p.runs} passed: p50 ${duration(p.p50Ms)}, p90 ${duration(p.p90Ms)}, slowest ${duration(p.slowestMs)}${
          history.trend === null ? "" : `; p50 ${trendText(history.trend)} before`
        }`
  }</p>
${
  history.jobs.length === 0
    ? html`<p>No job ended then.</p>`
    : html`<table><thead><tr><th>state</th><th>job</th><th>for</th><th>ended</th><th>waited</th><th>ran</th><th>cpu p95</th><th>memory</th></tr></thead><tbody>${history.jobs.map(
        (job) => endedRow(job, now),
      )}</tbody></table>`
}
</section>`;
}

function liveRow(job: LsJob, now: number): Html {
  const since = duration(now - job.since);
  const estimate =
    job.state === "running"
      ? job.endsAt === null
        ? ""
        : job.endsAt > now
          ? `about ${duration(job.endsAt - now)} left`
          : "longer than usual"
      : job.startsAt === null
        ? `${job.position === null ? "" : `#${job.position} in line`}`
        : `starts in about ${duration(Math.max(0, job.startsAt - now))}`;
  return html`<tr><td>${badge({ state: job.state, exitCode: null })}</td><td>${jobLink(job)}</td><td>${madeFor(job)}</td><td>${since}</td><td class="quiet">${estimate}${
    job.waitsFor === null ? "" : ` · ${lockText(job.waitsFor)}`
  }</td></tr>`;
}

/** How the p50 changed, in words: "25% slower than", "as fast as". */
function trendText(change: number): string {
  const pct = Math.round(Math.abs(change) * 100);
  return pct === 0 ? "as fast as" : `${pct}% ${change > 0 ? "slower" : "faster"} than`;
}

/** The lock a job waits for, and who holds it or is ahead for it: "for the lock port:8787, held by web › e2e". */
function lockText(wait: { lock: string; job: { project: string; name: string; state: string } }): string {
  return `for the lock ${wait.lock}, ${wait.job.state === "running" ? "held by" : "after"} ${title(wait.job)}`;
}

function endedRow(job: HistoryJob, now: number): Html {
  const ran =
    job.ranMs === null
      ? "-"
      : html`${duration(job.ranMs)}${job.slow ? html` <span class="badge failed">slow</span>` : ""}`;
  return html`<tr><td>${badge(job)}</td><td>${jobLink(job)}</td><td>${madeFor(job)}</td><td>${ago(now - job.endedAt)} ago</td><td>${duration(job.waitedMs)}</td><td>${ran}</td><td>${
    job.cpuP95 === null ? "-" : percent(job.cpuP95)
  }</td><td>${job.peakRss === null ? "-" : bytes(job.peakRss)}</td></tr>`;
}

/** A run's page: what it is, how it went, its times as a timeline, and what ran while it waited. Its log comes apart. */
export function runPage(
  job: StatusJob,
  meanwhile: readonly Pick<Job, "id" | "project" | "name" | "state">[],
  now: number,
): Html {
  const rows: [string, Part][] = [
    ["state", badge(job)],
    ["command", job.command.join(" ")],
    ["commit", job.commit === null ? null : `${job.commit}${job.dirty ? ", with changes to tracked files" : ""}`],
    ["branch", job.branch],
    ["pull request", job.pr === null ? null : prLink(job.pr)],
    ["repository", job.repo],
    ["locks", job.locks.length === 0 ? null : job.locks.join(", ")],
    ["weight", job.weight === 1 ? null : String(job.weight)],
    ["queued", `${ago(now - job.createdAt)} ago`],
    ["started", job.startedAt === null ? null : `${ago(now - job.startedAt)} ago, on ${job.target ?? "?"}`],
    ["ended", job.endedAt === null ? null : `${ago(now - job.endedAt)} ago`],
    ["exit code", job.exitCode === null ? null : String(job.exitCode)],
    ["waits", job.waitsFor === null ? null : lockText(job.waitsFor)],
    ["usual time", job.usualMs === null ? null : duration(job.usualMs)],
    ["cpu", cpuText(job)],
    ["memory", job.peakRss === null ? null : `peak ${bytes(job.peakRss)}`],
    ["machine", job.waitLoad === null ? null : `${percent(job.waitLoad)} busy while it waited`],
    [
      "replaced by",
      job.replacedBy === null ? null : jobLink({ id: job.replacedBy, project: job.project, name: job.name }),
    ],
  ];
  return html`<h2>${title(job)}</h2>
<p class="quiet">${job.id}</p>
<table class="fields"><tbody>${rows
    .filter(([, value]) => value !== null && value !== undefined)
    .map(([name, value]) => html`<tr><th>${name}</th><td>${value}</td></tr>`)}</tbody></table>
<h3>Timeline</h3>
${timeline(job, now)}
<h3>While it waited</h3>
${
  meanwhile.length === 0
    ? html`<p class="quiet">Nothing ran on its target while it waited.</p>`
    : html`<p class="quiet">What ran on its target meanwhile${
        job.locks.length === 0 ? "" : ", among them the holders of its locks"
      }:</p><ul>${meanwhile.map((other) => html`<li>${badge({ state: other.state, exitCode: null })} ${jobLink(other)}</li>`)}</ul>`
}`;
}

function prLink(pr: { number: number; url: string | null }): Html {
  // Only a web page's address is a link: anything else stays text.
  return pr.url !== null && /^https?:\/\//.test(pr.url)
    ? html`<a href="${pr.url}" rel="noreferrer">#${pr.number}</a>`
    : html`#${pr.number}`;
}

function cpuText(job: StatusJob): string | null {
  const parts = [
    ...(job.cpuP95 === null ? [] : [`p95 ${percent(job.cpuP95)}`]),
    ...(job.cpuAvg === null ? [] : [`average ${percent(job.cpuAvg)}`]),
  ];
  return parts.length === 0 ? null : `${parts.join(", ")} of the machine`;
}

/** Its wait, then its run, as bars on one scale (an SVG: the page's policy allows no inline style). */
export function timeline(job: Pick<StatusJob, "createdAt" | "startedAt" | "endedAt">, now: number): Html {
  const end = job.endedAt ?? now;
  const started = job.startedAt ?? (job.endedAt === null ? null : job.endedAt);
  const total = Math.max(1, end - job.createdAt);
  const waited = (started ?? end) - job.createdAt;
  const ran = started === null || job.startedAt === null ? 0 : end - started;
  const x = (ms: number) => ((ms / total) * 1000).toFixed(1);
  return html`<svg class="timeline" viewBox="0 0 1000 40" preserveAspectRatio="none" role="img" aria-label="waited ${duration(waited)}${job.startedAt === null ? "" : `, ran ${duration(ran)}`}">
<rect class="waited" x="0" y="8" width="${x(waited)}" height="24"></rect>
<rect class="ran" x="${x(waited)}" y="8" width="${x(ran)}" height="24"></rect>
</svg>
<p class="quiet"><span class="key waited"></span> waited ${duration(waited)}${
    job.startedAt === null ? "" : html` · <span class="key ran"></span> ran ${duration(ran)}`
  }${job.endedAt === null ? " · still going" : ""}</p>`;
}

/** The page when a run isn't there (any more): jobs are kept 60 days. */
export function noRunPage(id: string): Html {
  return html`<h2>No such run</h2><p>The agent keeps no job <code>${id}</code>: it keeps jobs 60 days after they end.</p>`;
}
