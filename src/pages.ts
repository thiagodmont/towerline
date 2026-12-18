import type { Asked, Choices } from "./filter.ts";
import {
  ago,
  bytes,
  type HistoryJob,
  type HistoryView,
  MIN_TREND,
  minutes,
  percent,
  type StatsRow,
  type StatsView,
  title,
  trendText,
} from "./history.ts";
import type { Step, TargetLanes } from "./lanes.ts";
import type { Job } from "./model.ts";
import { duration } from "./run.ts";
import {
  loadText,
  type Signal,
  type SignalRow,
  type SignalsView,
  STATES,
  shellWord,
  time as signalTime,
  TITLES,
} from "./signals.ts";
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

/** What a page's query may say, in the order a link says it. */
const QUERY = ["project", "branch", "pr", "name", "state", "since"] as const;
type Query = { [K in (typeof QUERY)[number]]?: string | undefined };

/** A link to a page of the dashboard: its route (after `#`), with a query of the values given. */
export function route(path: string, query: Query = {}): string {
  const params = new URLSearchParams();
  for (const key of QUERY) if (query[key] !== undefined && query[key] !== "") params.set(key, query[key]);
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

/** What a job ran for: its branch and pull request, each a link to its runs in the page's stretch, and its commit. */
function madeFor(job: Pick<LsJob, "project" | "branch" | "pr" | "commit">, since: string): Html {
  const { project, branch, pr, commit } = job;
  return html`${branch === null ? "" : html`<a href="${route("/", { project, branch, since })}">${branch}</a> `}${
    pr === null ? "" : html`<a href="${route("/", { project, pr: String(pr.number), since })}">#${pr.number}</a> `
  }${commit === null ? "" : html`<code>${commit.slice(0, 7)}</code>`}`;
}

/** The filters of the runs page, as its route's query says them. */
export interface RunsFilter extends Asked {
  /** A state, or several with commas (`canceled,replaced`). */
  state?: string | undefined;
  /** `--since`'s words: `24h`, `7d`, `30d`. */
  since: string;
}

export const SINCE_CHOICES = ["24h", "7d", "30d"] as const;
/** The queue's stretches: shorter, to see the jobs of a push apart. */
export const QUEUE_CHOICES = ["1h", "6h", "24h", "7d"] as const;
export const STATE_CHOICES = ["passed", "failed", "canceled", "replaced", "lost"] as const;

/** A stretch's words, said in full: "24 hours", "7 days". */
function stretchText(since: string): string {
  const n = Number.parseInt(since, 10);
  const unit = since.endsWith("h") ? "hour" : "day";
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

/** A choice among a few, as links to the same page with it: the chosen one is said so, to a screen reader too. */
function tabs(label: string, choices: readonly { text: string; count?: number; to: string; chosen: boolean }[]): Html {
  return html`<nav class="tabs" aria-label="${label}">${choices.map(
    (c) =>
      html`<a href="${c.to}"${c.chosen ? html` aria-current="true"` : ""}>${c.text}${
        c.count === undefined ? "" : html` <b>${c.count}</b>`
      }</a>`,
  )}</nav>`;
}

/** The stretches a page can show, as links that keep its other filters. */
function sinceTabs(path: string, filter: { since: string }, choices: readonly string[]): Html {
  return tabs(
    "how far back",
    choices.map((since) => ({
      text: stretchText(since),
      to: route(path, { ...filter, since }),
      chosen: since === filter.since,
    })),
  );
}

/**
 * A page's filters: a form the page's script sends as they change. What isn't one of its fields (`kept`) goes along.
 * The page's other part is `live`: a refresh replaces that one alone while a filter is being typed.
 */
function filtered(path: string, kept: Record<string, string | undefined>, fields: Part, live: Html): Html {
  return html`<form class="filters" data-route="${path}">${fields}${Object.entries(kept).map(([name, value]) =>
    value === undefined ? "" : html`<input type="hidden" name="${name}" value="${value}">`,
  )}</form>
<div id="live">${live}</div>`;
}

/** The projects, as a select: every one by default. The one chosen is among them even with no job in the stretch. */
function projectField(projects: readonly string[], chosen: string | undefined): Html {
  const option = (value: string, label = value) =>
    html`<option value="${value}"${value === (chosen ?? "") ? html` selected` : ""}>${label}</option>`;
  const listed = [...new Set([...projects, ...(chosen === undefined ? [] : [chosen])])].sort((a, b) =>
    a.localeCompare(b),
  );
  return html`<label>Project <select name="project">${option("", "All projects")}${listed.map((p) => option(p))}</select></label>`;
}

/** A field that suggests values, and takes a part of one too. */
function textField(
  name: string,
  label: string,
  value: string | undefined,
  any: string,
  suggested: readonly { value: string; text?: string }[],
): Html {
  return html`<label>${label} <input name="${name}" list="${name}-choices" value="${value ?? ""}" placeholder="${any}" autocomplete="off" spellcheck="false"></label><datalist id="${name}-choices">${suggested.map(
    (s) => html`<option value="${s.value}">${s.text}</option>`,
  )}</datalist>`;
}

/** What the runs page shows: what runs and waits, the jobs that ended, and what there is of each. */
export interface RunsView {
  /** What runs and waits now, of the runs asked for. */
  ls: LsView;
  /** The jobs that ended, of the runs and states asked for: the newest. */
  history: HistoryView;
  /** How many ended in the stretch of the runs asked for, whatever their state, and by state. */
  ended: { all: number; states: Readonly<Record<string, number>> };
  /** The one job they all are runs of: only then do their times say something together. */
  job?: { project: string; name: string };
  choices: Choices;
}

/** The runs page: its filters, what runs and waits now, then the jobs that ended. */
export function runsPage(view: RunsView, filter: RunsFilter, now: number): Html {
  const { ls, history, ended, choices } = view;
  const live = ls.targets.flatMap((t) => [...t.running, ...t.queued]);
  const slots = ls.targets.map((t) =>
    t.slots === null ? `${t.name}: ${t.used} in use` : `${t.name}: ${t.used} of ${t.slots} slots in use`,
  );
  const asked = [filter.project, filter.branch, filter.pr, filter.name].some((v) => v !== undefined);
  const clear = html`<a href="${route("/", { since: filter.since })}">Clear filters</a>`;
  const fields = html`${projectField(choices.projects, filter.project)}
${textField(
  "branch",
  "Branch",
  filter.branch,
  "Any branch",
  choices.branches.map((value) => ({ value })),
)}
${textField(
  "pr",
  "Pull request",
  filter.pr,
  "Any",
  choices.pulls.map((p) => ({
    value: `#${p.number}`,
    text: [filter.project === undefined ? p.project : null, p.branch].filter((s) => s !== null).join(", "),
  })),
)}
${textField(
  "name",
  "Job",
  filter.name,
  "Any job",
  choices.names.map((value) => ({ value })),
)}
${asked ? clear : ""}`;
  const states = [
    {
      text: "All",
      count: ended.all,
      to: route("/", { ...filter, state: undefined }),
      chosen: filter.state === undefined,
    },
    ...[...STATE_CHOICES, ...(filter.state?.includes(",") ? [filter.state] : [])].map((state) => ({
      text: state.split(",").join(" or "),
      count: countOf(ended.states, state),
      to: route("/", { ...filter, state }),
      chosen: filter.state === state,
    })),
  ];
  const total = filter.state === undefined ? ended.all : countOf(ended.states, filter.state);
  return filtered(
    "/",
    { state: filter.state, since: filter.since },
    fields,
    html`<section>
<h2>Now</h2>
<p class="quiet">${slots.join(" · ") || "no agent"}</p>
${
  live.length === 0
    ? html`<p>${asked ? "Nothing that matches runs or waits." : "Nothing runs or waits."}</p>`
    : html`<table><thead><tr><th>state</th><th>job</th><th>for</th><th>since</th><th></th></tr></thead><tbody>${live.map(
        (job) => liveRow(job, now, filter.since),
      )}</tbody></table>`
}
</section>
<section>
<h2>Ended</h2>
${tabs("state", states)}
${sinceTabs("/", filter, SINCE_CHOICES)}
${
  history.jobs.length === 0
    ? html`<p>${asked || filter.state !== undefined ? html`No job that ended then matches. ${clear}` : "No job ended then."}</p>`
    : html`<p class="quiet">${endedText(total, history, view.job)}</p>
<table><thead><tr><th>state</th><th>job</th><th>for</th><th>ran on</th><th>ended</th><th>waited</th><th>ran</th><th>cpu p95</th><th>memory</th></tr></thead><tbody>${history.jobs.map(
        (job) => endedRow(job, now, filter.since),
      )}</tbody></table>`
}
</section>`,
  );
}

/** How many of a state, or of several with commas. */
function countOf(states: Readonly<Record<string, number>>, asked: string): number {
  return asked.split(",").reduce((n, state) => n + (states[state] ?? 0), 0);
}

/** What the list of ended jobs is: how many, whether older ones are left out, and one job's times. */
function endedText(total: number, history: HistoryView, job: RunsView["job"]): string {
  const shown = history.jobs.length;
  const count =
    shown < total
      ? `The newest ${shown} of ${total} jobs: filter to see older ones`
      : `${total} job${total === 1 ? "" : "s"}`;
  const p = history.passed;
  if (job === undefined || p === null) return count;
  const times = `p50 ${duration(p.p50Ms)}, p90 ${duration(p.p90Ms)}, slowest ${duration(p.slowestMs)}`;
  const trend = history.trend === null ? "" : `; p50 ${trendText(history.trend)} before`;
  return `${count} · ${title(job)}, ${p.runs} passed: ${times}${trend}`;
}

function liveRow(job: LsJob, now: number, pageSince: string): Html {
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
  return html`<tr><td>${badge({ state: job.state, exitCode: null })}</td><td>${jobLink(job)}</td><td>${madeFor(job, pageSince)}</td><td>${since}</td><td class="quiet">${estimate}${
    job.waitsFor === null ? "" : ` · ${lockText(job.waitsFor)}`
  }</td></tr>`;
}

/** The lock a job waits for, and who holds it or is ahead for it: "for the lock port:8787, held by web › e2e". */
function lockText(wait: { lock: string; job: { project: string; name: string; state: string } }): string {
  return `for the lock ${wait.lock}, ${wait.job.state === "running" ? "held by" : "after"} ${title(wait.job)}`;
}

function endedRow(job: HistoryJob, now: number, pageSince: string): Html {
  const ran =
    job.ranMs === null
      ? "-"
      : html`${duration(job.ranMs)}${job.slow ? html` <span class="badge failed">slow</span>` : ""}`;
  return html`<tr><td>${badge(job)}</td><td>${jobLink(job)}</td><td>${madeFor(job, pageSince)}</td><td>${job.target ?? "-"}</td><td>${ago(now - job.endedAt)} ago</td><td>${duration(job.waitedMs)}</td><td>${ran}</td><td>${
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

/** The project colours there are (`.p0`…): the projects after them share the last class, a grey. */
const COLOURS = 8;

/** The colour class of a project, by its place among every project kept: the same whatever the page shows. */
function colour(order: readonly string[], project: string): string {
  const at = order.indexOf(project);
  return `p${at < 0 || at > COLOURS ? COLOURS : at}`;
}

/** A page that shows a stretch, of a project's jobs or all: its filters, then what it shows. */
function stretchPage(
  path: string,
  filter: { project?: string; since: string },
  projects: readonly string[],
  shown: Html,
  choices: readonly string[] = SINCE_CHOICES,
): Html {
  return filtered(
    path,
    { since: filter.since },
    projectField(projects, filter.project),
    html`${sinceTabs(path, filter, choices)}
${shown}`,
  );
}

/** How far ahead of UTC a time zone is at a time, in ms. */
export type Offset = (at: number) => number;

/**
 * The ticks of a time axis over [from, to): 15 minutes apart up to 2 hours, then 1, 3, 12 and 24 hours; on round
 * times of the time zone `offset` says (local midnight, not UTC's), each at its own offset (a summer time starting
 * or ending in between moves the ticks after it).
 */
export function ticks(from: number, to: number, offset: Offset = () => 0): number[] {
  const span = to - from;
  const hour = 3600_000;
  const every =
    span <= 2 * hour
      ? hour / 4
      : span <= 6 * hour
        ? hour
        : span <= 24 * hour
          ? 3 * hour
          : span <= 3 * 24 * hour
            ? 12 * hour
            : 24 * hour;
  // The first round time from `after`, at the offset of then; if the clock changes before it, the first from the
  // change (found to the ms), at its new offset.
  const next = (after: number): number => {
    const before = offset(after);
    const t = Math.ceil((after + before) / every) * every - before;
    if (offset(t) === before) return t;
    let [lo, hi] = [after, t];
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (offset(mid) === before) lo = mid;
      else hi = mid;
    }
    return next(hi);
  };
  const out: number[] = [];
  for (let t = next(from); t < to; t = next(t + 1)) out.push(t);
  return out;
}

const WIDTH = 1000;
const LANE = 20;
const GAP = 4;
const AXIS = 22;

/**
 * The queue over a stretch: each target's lanes, its jobs on them (a link to each), the times along them, and how
 * many jobs waited. `label` says a time in the agent's own time zone; `order` is every project kept, whose places are
 * their colours.
 */
export function queuePage(
  targets: readonly TargetLanes[],
  steps: readonly Step[],
  from: number,
  to: number,
  filter: { project?: string; since: string },
  projects: readonly string[],
  label: (ms: number) => string,
  offset: Offset = () => 0,
  order: readonly string[] = projects,
): Html {
  const x = (ms: number) => ((Math.min(Math.max(ms, from), to) - from) / (to - from)) * WIDTH;
  const axis = (top: number) =>
    ticks(from, to, offset).map(
      (t) =>
        html`<line class="tick" x1="${x(t).toFixed(1)}" x2="${x(t).toFixed(1)}" y1="0" y2="${top}"></line><text class="tick" x="${x(t).toFixed(1)}" y="${top + 15}">${label(t)}</text>`,
    );
  const shown = (job: Job) => filter.project === undefined || job.project === filter.project;
  // A target none of whose jobs are shown (another project's) isn't drawn.
  const lanes = targets
    .filter((target) => target.placed.some((p) => shown(p.job)))
    .map((target) => {
      const height = target.lanes * (LANE + GAP);
      return html`<h3>${target.target}: ${target.lanes} lane${target.lanes === 1 ? "" : "s"}</h3>
<svg class="lanes" viewBox="0 0 ${WIDTH} ${height + AXIS}" role="img" aria-label="the jobs that ran on ${target.target}">
${axis(height)}
${target.placed
  .filter((p) => shown(p.job))
  .map((p) => {
    const left = x(p.start);
    const width = Math.max(1, x(p.end) - left);
    const ran = duration(p.end - p.start);
    return html`<a href="${route(`/runs/${encodeURIComponent(p.job.id)}`)}">${p.lanes.map(
      (lane) =>
        html`<rect class="job ${colour(order, p.job.project)} ${p.job.state}" x="${left.toFixed(1)}" y="${lane * (LANE + GAP)}" width="${width.toFixed(1)}" height="${LANE}"><title>${title(p.job)}: ${p.job.state === "queued" ? "waiting" : p.job.state}, ran ${ran}</title></rect>`,
    )}</a>`;
  })}
</svg>`;
    });
  const most = Math.max(1, ...steps.map((s) => s.waiting));
  const height = 60;
  const y = (n: number) => (height - (n / most) * height).toFixed(1);
  const points = steps
    .flatMap((s, i) => {
      const next = steps[i + 1]?.at ?? to;
      return [`${x(s.at).toFixed(1)},${y(s.waiting)}`, `${x(next).toFixed(1)},${y(s.waiting)}`];
    })
    .join(" ");
  const peak = Math.max(0, ...steps.map((s) => s.waiting));
  return stretchPage(
    "/queue",
    filter,
    projects,
    html`<p class="legend">${projects.map((p) => html`<span class="swatch ${colour(order, p)}"></span> ${p} `)}</p>
${lanes.length === 0 ? html`<p>No job ran then.</p>` : lanes}
<h3>Waiting</h3>
<p class="quiet">${peak === 0 ? "No job waited then." : `At most ${peak} waiting at once.`}</p>
<svg class="waiting" viewBox="0 0 ${WIDTH} ${height + AXIS}" role="img" aria-label="how many jobs waited">
${axis(height)}
<polyline class="waiting" points="${points}"></polyline>
</svg>`,
    QUEUE_CHOICES,
  );
}

/** A line of values (nothing where there is none) in a small box: how a time went over the stretch. */
export function sparkline(values: readonly (number | null)[]): Html {
  const known = values.filter((v): v is number => v !== null);
  if (known.length === 0) return html`<span class="quiet">-</span>`;
  const [low, high] = [Math.min(...known), Math.max(...known)];
  const w = 120;
  const h = 24;
  const at = (i: number) => (values.length === 1 ? w / 2 : (i / (values.length - 1)) * w).toFixed(1);
  const level = (v: number) => (high === low ? h / 2 : h - 2 - ((v - low) / (high - low)) * (h - 4)).toFixed(1);
  const points = values.flatMap((v, i) => (v === null ? [] : [`${at(i)},${level(v)}`]));
  return html`<svg class="spark" viewBox="0 0 ${w} ${h}" role="img" aria-label="from ${duration(low)} to ${duration(high)}">${
    points.length === 1
      ? html`<circle cx="${(points[0] as string).split(",")[0]}" cy="${(points[0] as string).split(",")[1]}" r="2"></circle>`
      : html`<polyline points="${points.join(" ")}"></polyline>`
  }</svg>`;
}

/** Each project's jobs: runs, share passed, times and their trend, CPU and memory, and each project's minutes. */
export function performancePage(
  stats: StatsView,
  sparks: ReadonlyMap<string, readonly (number | null)[]>,
  filter: { project?: string; since: string },
  projects: readonly string[],
): Html {
  const time = (ms: number | null) => (ms === null ? "-" : duration(ms));
  const trendOf = (r: StatsRow) =>
    r.tooFew
      ? `only ${r.passed} passed run${r.passed === 1 ? "" : "s"}`
      : r.trend === null
        ? r.passedBefore < MIN_TREND
          ? `only ${r.passedBefore} before`
          : "-"
        : trendText(r.trend)
            .replace(/ than$/, "")
            .replace("as fast as", "as fast");
  return stretchPage(
    "/performance",
    filter,
    projects,
    html`${
      stats.rows.length === 0
        ? html`<p>No job ended then.</p>`
        : html`<table><thead><tr><th>job</th><th>runs</th><th>passed</th><th>p50</th><th>p90</th><th>wait</th><th>slowest</th><th>cpu p95</th><th>memory</th><th>trend</th><th>run times</th></tr></thead><tbody>${stats.rows.map(
            (r) =>
              html`<tr><td><a href="${route("/", { project: r.project, name: r.name, since: filter.since })}">${title(r)}</a></td><td>${r.runs}</td><td>${
                r.sharePassed === null ? "-" : `${Math.round(r.sharePassed * 100)}%`
              }</td><td>${time(r.p50Ms)}</td><td>${time(r.p90Ms)}</td><td>${time(r.waitP50Ms)}</td><td>${time(r.slowestMs)}</td><td>${
                r.cpuP95 === null ? "-" : percent(r.cpuP95)
              }</td><td>${r.peakRss === null ? "-" : bytes(r.peakRss)}</td><td>${trendOf(r)}</td><td>${sparkline(
                sparks.get(JSON.stringify([r.project, r.name])) ?? [],
              )}</td></tr>`,
          )}</tbody></table>
<h3>Minutes</h3>
<ul>${stats.projects.map((p) => html`<li>${p.project}: ran ${minutes(p.ranMs)}, waited ${minutes(p.waitedMs)}</li>`)}</ul>`
    }`,
  );
}

/** The signals: each that shows, with its jobs and their runs, then those that didn't. */
export function signalsPage(
  view: SignalsView,
  filter: { project?: string; since: string },
  projects: readonly string[],
): Html {
  const shown = view.signals.filter((s) => s.shown);
  const quiet = view.signals.filter((s) => !s.shown);
  const runsOf = (s: Signal, row: SignalRow) => {
    const states = STATES[s.kind];
    return route("/", {
      project: row.project,
      name: row.name,
      state: states?.join(","),
      since: filter.since,
    });
  };
  return stretchPage(
    "/signals",
    filter,
    projects,
    html`${
      view.ended === 0
        ? html`<p>No job ended then.</p>`
        : html`<p class="quiet">${signalTime(view.ranMs)} run; a signal shows from ${signalTime(view.minMs)}.</p>
${
  shown.length === 0
    ? html`<p>No signal shows.</p>`
    : shown.map(
        (s) => html`<h3>${TITLES[s.kind]}: ${signalTime(s.ms)} over ${s.runs} run${s.runs === 1 ? "" : "s"}</h3>
${s.kind === "slot-wait" ? html`<p>${loadText(s.load)}</p>` : ""}
<table><tbody>${s.rows.map(
          (row) =>
            html`<tr><td>${signalTime(row.ms)}</td><td><a href="${runsOf(s, row)}">${title(row)}</a></td><td><details class="runs"><summary>${
              row.runs
            } run${row.runs === 1 ? "" : "s"}</summary>${row.ids.map(
              (id) => html`<a href="${route(`/runs/${encodeURIComponent(id)}`)}"><code>${id}</code></a> `,
            )}</details></td><td><code>${row.history.map(shellWord).join(" ")}</code></td></tr>`,
        )}</tbody></table>`,
      )
}
${
  quiet.length === 0
    ? ""
    : html`<h3>No sign of</h3><ul>${quiet.map(
        (s) =>
          html`<li>${TITLES[s.kind]}${s.runs === 0 ? "" : `: ${s.runs} run${s.runs === 1 ? "" : "s"}, ${signalTime(s.ms)}`}</li>`,
      )}</ul>`
}`
    }`,
  );
}
