import { type RouterView, type StandbyView, WATCHES_NONE, whyNotLent } from "./beats.ts";
import { RIGHT } from "./byname.ts";
import type { CloudflareView } from "./cloudflare/onpage.ts";
import { askedThere, buttonsThere, keysThere, olderThere, SET_UP, workPanel } from "./cloudflarepage.ts";
import { sizeText } from "./clouds.ts";
import { isRelativePath } from "./codehost.ts";
import { DEFAULT_PORT } from "./config.ts";
import type { ConfigView } from "./configure.ts";
import { type Asked, type Choices, pushOf } from "./filter.ts";
import {
  ago,
  type HistoryJob,
  type HistoryView,
  MIN_TREND,
  minutes,
  percent,
  ranMs,
  type StatsRow,
  type StatsView,
  stateOf,
  title,
  trendText,
  waitedMs,
} from "./history.ts";
import {
  type Clock,
  capital,
  Html,
  html,
  listed,
  type Part,
  plural,
  type Query,
  quoted,
  ROUTER,
  route,
  span,
  systemName,
  TARGETS,
  THIS,
  targetName,
} from "./html.ts";
import type { Step, TargetLanes } from "./lanes.ts";
import {
  type MachinesView,
  type MachineView,
  MOST_SLOTS,
  machineStatus,
  mayRunText,
  slotsGiven,
  slotsInUse,
} from "./machines.ts";
import type { Job } from "./model.ts";
import { type Joining, type NetworkStatus, namesToJoin, networkText } from "./network.ts";
import type { PushedJob, PushWaiting } from "./pushed.ts";
import { eachOnce, repositoryNames, sameRepository, shownRepository } from "./repositories.ts";
import { roleText } from "./role.ts";
import {
  CLOUD_NAMES,
  fullText,
  GITHUB,
  GITHUB_ROOM,
  KEY_VARS,
  type KnownTarget,
  LOCAL,
  MACHINE,
  machineOf,
  takesNoSlot,
} from "./routing.ts";
import { awayText, duration } from "./run.ts";
import type { KeysView, KeyView } from "./savedkeys.ts";
import {
  loadText,
  type Signal,
  type SignalKind,
  type SignalRow,
  type SignalsView,
  STATES,
  shellWord,
  time as signalTime,
} from "./signals.ts";
import { bytes } from "./size.ts";
import type { ChangeView } from "./standbychanges.ts";
import { buttonsOf, changePanel, placeRows, REMOVE_THERE, removePanel, standbyHost } from "./standbyplaces.ts";
import { VERSION } from "./version.ts";
import {
  type BackJobs,
  backInOrder,
  jobsThere,
  type LsJob,
  type LsStandby,
  type LsTarget,
  type LsToCome,
  type LsView,
  locksText,
  lsStandby,
  ordinal,
  placeOf,
  type StatusJob,
  stoodText,
  TOKEN_SOON_MS,
  tokenText,
} from "./views.ts";
import { cloudsThere, isResting, routesThere, type WhoAsked, whoPart } from "./whoroutes.ts";

/*
 * The dashboard's pages, as HTML fragments the page puts in its main part (docs/plan/interfaces.md › The dashboard).
 * Pure: the views the CLI's `--json` gives come in, HTML comes out. Every value is escaped: a project, a branch, a
 * command and a log are anyone's text. The page's policy runs no script from them either (`Content-Security-Policy`).
 */

/** Whether a target is the user's own machines: this one, or the others. */
const isOwn = (target: string) => target === LOCAL || target === MACHINE;

function targetClass(target: string): string {
  return `t-${isOwn(target) ? LOCAL : target in TARGETS ? target : "other"}`;
}

/** Where a job runs, by name: which of the user's machines, or the target. */
function placeName(target: string, machine: string | null): string {
  return machine ?? (target === LOCAL ? THIS : targetName(target));
}

/** Where a job ran: its target's colour beside its name, or beside its machine's when it is one of the user's. */
function onTarget({ target, machine }: Pick<HistoryJob, "target" | "machine">): Html | string {
  if (target === null) return "-";
  const name = placeName(target, machine);
  // A machine's name is as its owner wrote it.
  return html`<span class="on-target"><span class="dot ${targetClass(target)}"></span>${machine === null ? capital(name) : name}</span>`;
}

const CHECK = html`<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M1.5 6.5 4.6 9.5 10.5 2.5"></path></svg>`;
const DASH = html`<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2 6H10"></path></svg>`;

interface Ended {
  state: Job["state"];
  exitCode?: number | null;
  replacedBy?: string | null;
}

/** A job's state in words: "passed", "failed, exit 1", "replaced", "running", "waiting". */
function stateText(job: Ended): string {
  const state = stateName(job);
  if (state === "failed" && job.exitCode != null) return `failed, exit ${job.exitCode}`;
  return state === "queued" ? "waiting" : state;
}

/** A state as the filters name it: a job a newer one replaced is `replaced`. */
function stateName({ state, replacedBy }: Ended): string {
  return stateOf({ state, ...(replacedBy == null ? {} : { replacedBy }) });
}

/** A state's words, with its mark: a failure is a solid block, anything else is quiet. */
function stateMark(state: string, words: Part): Html {
  const icon = state === "passed" ? CHECK : state === "canceled" || state === "replaced" ? DASH : "";
  return html`<span class="st ${state}">${icon}${words}</span>`;
}

function badge(job: Ended): Html {
  return stateMark(stateName(job), stateText(job));
}

const runRoute = (id: string) => route(`/runs/${encodeURIComponent(id)}`);

function jobLink(job: { id: string; project: string; name: string }): Html {
  return html`<a class="job" href="${runRoute(job.id)}">${title(job)}</a>`;
}

/** What a job ran for: its branch and pull request, each a link to its runs in the page's stretch, and its commit. */
function madeFor(job: Pick<LsJob, "project" | "branch" | "pr" | "commit">, since: string): Html {
  const { project, branch, pr, commit } = job;
  const parts = [
    branch === null ? "" : html`<a href="${route("/", { project, branch, since })}"><code>${branch}</code></a>`,
    pr === null ? "" : html`<a href="${route("/", { project, pr: String(pr.number), since })}">#${pr.number}</a>`,
    commit === null ? "" : html`<code class="quiet">${commit.slice(0, 7)}</code>`,
  ];
  return html`${parts.filter((p) => p !== "").map((p, i) => html`${i === 0 ? "" : " "}${p}`)}`;
}

/** A bar of a share (0 to 1) of its width: an SVG, as the page's policy allows no inline style. */
function bar(share: number, rest = ""): Html {
  return html`<rect width="${(Math.min(1, Math.max(0, share)) * 100).toFixed(1)}%" height="100%"${new Html(rest)}></rect>`;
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
  return plural(Number.parseInt(since, 10), since.endsWith("h") ? "hour" : "day");
}

/** A choice among a few, as links to the same page with it: the chosen one is said so, to a screen reader too. */
function tabs(
  label: string,
  choices: readonly { text: string; count?: number; to: string; chosen: boolean }[],
  more = "",
): Html {
  return html`<nav class="tabs${more}" aria-label="${label}">${choices.map(
    (c) =>
      html`<a href="${c.to}"${c.chosen ? html` aria-current="true"` : ""}>${c.text}${
        c.count === undefined ? "" : html` <b>${c.count}</b>`
      }</a>`,
  )}</nav>`;
}

/** The stretches a page can show, as links that keep its other filters. */
function sinceTabs(path: string, filter: { since: string }, choices: readonly string[]): Html {
  return tabs(
    "How far back",
    choices.map((since) => ({
      text: stretchText(since),
      to: route(path, { ...filter, since }),
      chosen: since === filter.since,
    })),
    " right",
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

/** A filter that is set is marked so. */
const marked = (value: string | undefined) => (value === undefined ? "" : html` class="on"`);

/** The projects, as a select: every one by default. The one chosen is among them even with no job in the stretch. */
function projectField(projects: readonly string[], chosen: string | undefined): Html {
  const option = (value: string, label = value) =>
    html`<option value="${value}"${value === (chosen ?? "") ? html` selected` : ""}>${label}</option>`;
  const listed = [...new Set([...projects, ...(chosen === undefined ? [] : [chosen])])].sort((a, b) =>
    a.localeCompare(b),
  );
  return html`<label${marked(chosen)}>Project <select name="project">${option("", "All projects")}${listed.map((p) => option(p))}</select></label>`;
}

/** A field that suggests values, and takes a part of one too. */
function textField(
  name: string,
  label: string,
  value: string | undefined,
  any: string,
  suggested: readonly { value: string; text?: string }[],
): Html {
  return html`<label${marked(value)}>${label} <input name="${name}" list="${name}-choices" value="${value ?? ""}" placeholder="${any}" autocomplete="off" spellcheck="false"></label><datalist id="${name}-choices">${suggested.map(
    (s) => html`<option value="${s.value}">${s.text}</option>`,
  )}</datalist>`;
}

/** What the runs page shows: what runs and waits, the jobs that ended, and what there is of each. */
export interface RunsView {
  /** What runs and waits now, and is to come, of the runs asked for. */
  ls: LsView;
  /** How many jobs run on each target, those not asked for too: they take its room all the same. */
  on?: Readonly<Record<string, number>>;
  /** What was pushed from this machine to its router, of the same. */
  pushed?: PushedView;
  /** What this machine's standby did while it was away, of the same. */
  back?: BackJobs;
  /** Every machine that shares this queue, with its slots. */
  machines: readonly MachineView[];
  /** The jobs that ended, of the runs and states asked for: the newest, every one of each push shown (but of one with more than it lists). */
  history: HistoryView;
  /** How many ended in the stretch of the runs asked for, whatever their state, and by state. */
  ended: { all: number; states: Readonly<Record<string, number>> };
  /** The one job they all are runs of: only then do their times say something together. */
  job?: { project: string; name: string };
  choices: Choices;
}

/** What was pushed from here, as the runs page shows it: `why` it can't be asked now, or its lists. */
export interface PushedView {
  router: string;
  why: string | null;
  waiting: readonly PushWaiting[];
  jobs: readonly PushedJob[];
  toCome: readonly ToCome[];
}

/** A job to come: here (`LsToCome`), or on the router. */
type ToCome = Pick<LsToCome, "project" | "name" | "commit" | "branch" | "pr"> & {
  after: readonly (string | { name: string })[];
};

/** The runs page: its filters, what runs and waits now, then the jobs that ended, by push. */
export function runsPage(view: RunsView, filter: RunsFilter, now: number, clock: Clock): Html {
  const { history, ended, choices } = view;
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
      text: capital(state.split(",").join(" or ")),
      count: countOf(ended.states, state),
      to: route("/", { ...filter, state }),
      chosen: filter.state === state,
    })),
  ];
  const total = filter.state === undefined ? ended.all : countOf(ended.states, filter.state);
  const pushes = Map.groupBy(history.jobs, pushOf);
  // Asked for a state or a job, they are what's looked for; a push alone is too: nothing is folded.
  const open = filter.state !== undefined || filter.name !== undefined || pushes.size === 1;
  return filtered(
    "/",
    { state: filter.state, since: filter.since },
    fields,
    html`<h1 class="sr" tabindex="-1">Runs</h1>
${nowPart(view, asked, filter.since, now)}
${view.ls.standby === undefined ? "" : holdsPart(view.ls.standby, now)}
${view.back === undefined ? "" : backPart(view.back, filter.since, now, view.ls.standby?.of)}
${view.pushed === undefined ? "" : pushedPart(view.pushed, filter.since, now)}
<section>
<div class="bar"><h2>Ended</h2>${tabs("State", states)}${sinceTabs("/", filter, SINCE_CHOICES)}</div>
${
  history.jobs.length === 0
    ? html`<p class="empty">${
        asked || filter.state !== undefined
          ? html`No job that ended in the last ${stretchText(filter.since)} matches. ${clear}`
          : `No job ended in the last ${stretchText(filter.since)}.`
      }</p>`
    : html`<p class="quiet count">${endedText(total, history, pushes.size, view.job)}</p>
<table class="runs"><thead><tr><th scope="col">State</th><th scope="col">Job</th><th scope="col" class="wide">Ran on</th><th scope="col" class="n wide">Ended</th><th scope="col" class="n wide">Waited</th><th scope="col" class="n">Ran</th><th scope="col" class="n wide">Usually</th><th scope="col" class="n wide">CPU p95</th><th scope="col" class="n wide">Memory</th></tr></thead>${[
        ...pushes.entries(),
      ].map(([key, jobs], i) => push(key, jobs, i, open, filter.since, now, clock))}</table>`
}
</section>`,
  );
}

/** How many of a state, or of several with commas. */
function countOf(states: Readonly<Record<string, number>>, asked: string): number {
  return asked.split(",").reduce((n, state) => n + (states[state] ?? 0), 0);
}

/** What the list of ended jobs is: how many, whether older ones are left out, and one job's times. */
function endedText(total: number, history: HistoryView, pushes: number, job: RunsView["job"]): string {
  const shown = history.jobs.length;
  const count =
    shown < total
      ? `The newest ${shown} of ${total} jobs, in ${plural(pushes, "push", "pushes")}: filter to see older ones`
      : `${plural(total, "job")} in ${plural(pushes, "push", "pushes")}`;
  const p = history.passed;
  if (job === undefined || p === null) return `${count}.`;
  const times = `half under ${span(p.p50Ms)}, nine in ten under ${span(p.p90Ms)}, slowest ${span(p.slowestMs)}`;
  const trend = history.trend === null ? "" : `. Half of them ${trendText(history.trend)} before`;
  return `${count}. ${title(job)}, ${p.runs} passed: ${times}${trend}.`;
}

/** A branch of the line: a target, its jobs that run and wait, its slots in words, and whether it has any to show. */
type Branch = Pick<LsTarget, "name" | "slots" | "running" | "queued" | "toCome"> & { said: string; room: boolean };

/** The targets as branches: the user's machines are one, whose words say each machine's slots. */
function branchesOf(ls: LsView, machines: readonly MachineView[], on: RunsView["on"]): Branch[] {
  const own = ls.targets.filter((t) => isOwn(t.name));
  const clouds = ls.targets
    .filter((t) => !isOwn(t.name))
    .map((t) => ({ ...t, said: slotsText(t, on?.[t.name]), room: (t.slots ?? 0) > 0 }));
  const here = own.find((t) => t.name === LOCAL);
  if (here === undefined && own.length === 0) return clouds;
  // Those that run this one's jobs: none, when this one runs another's.
  const others = machines.filter((m) => !m.here && !m.role.router);
  const alone = others.length === 0 && own.every((t) => t === here);
  const slots =
    (here?.slots ?? null) === null || here?.slots === 0 ? "no slots" : `${here?.used} of ${here?.slots} slots`;
  const said = [
    `this machine ${slots}`,
    ...others.map((m) => `${m.name} ${m.connected ? `${m.used ?? 0} of ${m.slots ?? 0}` : "not connected"}`),
  ];
  return [
    {
      name: LOCAL,
      slots: here?.slots ?? null,
      running: own.flatMap((t) => t.running),
      queued: own.flatMap((t) => t.queued),
      toCome: own.flatMap((t) => t.toCome),
      said: alone && here !== undefined ? slotsText(here, on?.[LOCAL]) : said.join(", "),
      // The others' slots are there to see when this one has none.
      room: !alone || (here?.slots ?? 0) > 0,
    },
    ...clouds,
  ];
}

/** What runs and waits, as the line it is: those that wait on it, in their order, and a branch for each target, whose
 * jobs to come are at its end. */
function nowPart({ ls, machines, on }: RunsView, asked: boolean, since: string, now: number): Html {
  const branches = branchesOf(ls, machines, on);
  const waiting = branches.flatMap((t) => t.queued);
  const used = branches.filter((t) => t.running.length + t.toCome.length > 0 || t.room);
  if (waiting.length === 0 && branches.every((t) => t.running.length + t.toCome.length === 0)) {
    const slots = branches.filter((t) => t.slots !== null).map((t) => `${targetName(t.name)}: ${t.said}`);
    return html`<section class="idle"><h2>Now</h2><span>${
      asked ? "Nothing that matches runs or waits." : "Nothing runs or waits."
    }</span><span class="quiet">${slots.join(" · ") || "No agent runs."}</span></section>`;
  }
  return html`<section><h2>Now</h2>
<div class="now${waiting.length === 0 ? " none-wait" : ""}">${
    waiting.length === 0
      ? ""
      : html`<div class="wait"><h3>${waiting.length} waiting</h3><ul>${waiting.map(
          (job) =>
            html`<li><span class="station">${job.position ?? "·"}</span>${jobLink(job)}<div class="sub">${madeFor(job, since)}</div><div class="sub">${capital(waitText(job, now))}</div></li>`,
        )}</ul></div>`
  }<div class="line"></div><div class="branches">${used.map(
    (t) =>
      html`<div class="branch ${targetClass(t.name)}"><h3>${targetName(t.name)}<span>${t.said}</span></h3><ul>${t.running.map(
        (job) => runningItem(job, since, now),
      )}${toComeItems(t.toCome, t.name, since)}</ul></div>`,
  )}</div></div></section>`;
}

/** How many of a target's jobs to come are named: a run may have dozens. */
const NAMED = 3;

/**
 * The jobs that runs are still to queue: each a station that isn't on the line yet, with those it waits for. They have no
 * page. The ones past the first few are behind a button, which the page's script keeps as the reader left it (`data-push`).
 */
function toComeItems(jobs: readonly ToCome[], of: string, since: string): Html {
  const item = (job: ToCome) => {
    const after = job.after.map((one) => (typeof one === "string" ? one : one.name)).join(", ");
    return html`<li class="come"><div><span class="next"></span><span class="job">${title(job)}</span> <span class="sub made">${madeFor(job, since)}</span></div><div class="time quiet">to come${after === "" ? "" : `, after ${after}`}</div></li>`;
  };
  const more = jobs.slice(NAMED);
  if (more.length === 0) return html`${jobs.map(item)}`;
  return html`${jobs.slice(0, NAMED).map(item)}<li class="come"><div><span class="next"></span><button type="button" class="more" data-push="to come ${of}" aria-expanded="false" aria-controls="come-${of}">${more.length} more to come</button></div></li><li class="rest" id="come-${of}" hidden><ul>${more.map(item)}</ul></li>`;
}

/**
 * What was pushed from here, which this machine's router runs: apart, as it takes none of this machine's slots and is not
 * in its line. Nothing when nothing goes on there, nor ended lately.
 */
function pushedPart({ router, why, waiting, jobs, toCome }: PushedView, since: string, now: number): Html | string {
  if (why === null && waiting.length + jobs.length + toCome.length === 0) return "";
  const heading = html`<h2>Pushed from here <span>on the router ${router}</span></h2>`;
  if (why !== null) {
    return html`<section class="there">${heading}<p class="quiet">The router can't be asked now: ${why}. Its jobs go on there.</p></section>`;
  }
  const going = jobs.filter((job) => job.endedAt === null);
  const link = (job: PushedJob) =>
    html`<a class="job" href="${route(`/pushed/${encodeURIComponent(job.id)}`)}">${title(job)}</a>`;
  const item = (job: PushedJob) => {
    const { usualMs, startedAt, createdAt } = job;
    if (job.state !== "running") {
      return html`<li class="${targetClass(job.targets[0] ?? LOCAL)}"><div>${link(job)} <span class="sub made">${madeFor(job, since)}</span></div><div class="time">waits for ${span(now - createdAt)}</div></li>`;
    }
    const at = startedAt ?? createdAt;
    const endsAt = usualMs === null ? null : at + usualMs;
    // On the router's own machine, its name says where.
    const on = job.machine ?? (job.target === LOCAL ? router : targetName(job.target ?? router));
    return html`<li class="${targetClass(job.target ?? LOCAL)}"><div>${link(job)} <span class="sub made">${madeFor(job, since)}</span></div>${meter(now - at, usualMs)}<div class="time">${progress({ on, ranMs: now - at, usualMs, endsAt }, now)}</div></li>`;
  };
  return html`<section class="there">${heading}<div class="branches"><div class="branch t-local"><ul>${waiting.map(
    ({ project, what, commit, at }) =>
      html`<li><div><span class="job">${title({ project, name: what })}</span> <code class="quiet">${commit.slice(0, 7)}</code></div><div class="time quiet">waits for ${span(now - at)}, until its remote has that commit</div></li>`,
  )}${going.map(item)}${toComeItems(toCome, "router", since)}</ul>${jobs
    .filter((job) => job.endedAt !== null)
    .map(
      (job) =>
        html`<p class="ended">${badge(job)} ${link(job)} <span class="quiet">${ago(now - (job.endedAt as number))} ago${
          job.startedAt === null ? "" : `, ran ${span((job.endedAt as number) - job.startedAt)}`
        }</span></p>`,
    )}</div></div></section>`;
}

/** That the standby has the pushes now: lent to it, or for the minute that this machine is back, and what it did isn't here yet. */
function holdsPart({ of = THIS, on, takes, is, since, lent, jobs }: LsStandby, now: number): Html | string {
  if (takes || is !== "there" || since === null) return "";
  const there = `${on === null ? "For" : `On ${on} for`} ${lent === null ? span(now - since) : lentFor(now - lent)}`;
  const does = jobsThere(jobs);
  return html`<section class="standby strip"><h2>The standby has your pushes</h2><p>${
    lent === null
      ? `${there}. ${of} takes them back in a minute, with all that it did.`
      : html`${there}, as you asked${does === undefined ? "" : `: ${does}`}. <a href="${route(ROUTER)}">Take them back on the Router page</a>`
  }</p></section>`;
}

/** How long the pushes are lent: no seconds, as the page isn't drawn again for them. */
function lentFor(ms: number): string {
  return ms < 60_000 ? ago(ms) : minutes(ms);
}

/** How many of a standby's jobs the page has behind that button, at most. */
const BACK_MOST = 100;

/** What the standby did while this machine was away: what didn't pass first, and past the first few behind a button. */
function backPart({ since, at, jobs }: BackJobs, stretch: string, now: number, name = THIS): Html | string {
  const ended = backInOrder(jobs);
  if (ended.length === 0) return "";
  const item = (job: (typeof ended)[number]) => {
    const on = job.target === null ? "" : html`on ${placeName(job.target, machineOf(job))}, `;
    const { project, branch, pr, commit } = job;
    const ran = ranMs(job);
    const made = madeFor({ project, branch: branch ?? null, pr: pr ?? null, commit: commit ?? null }, stretch);
    return html`<li>${badge(job)}<span>${jobLink(job)} <span class="sub">${on}${made}</span></span><span class="time">${ago(now - job.endedAt)} ago${ran === null ? "" : `, ran ${span(ran)}`}</span></li>`;
  };
  const more = ended.slice(NAMED);
  const listed = more.slice(0, BACK_MOST);
  const rest = more.length - listed.length;
  const bad = more.filter((job) => job.state !== "passed").length;
  const words = bad === 0 ? "all passed" : `${bad} of them didn't pass`;
  return html`<section class="standby away"><h2>While ${name} was away <span>${span(at - since)}, ${plural(ended.length, "job")}</span></h2><ul>${ended
    .slice(0, NAMED)
    .map(item)}</ul>${
    more.length === 0
      ? ""
      : html`<button type="button" class="more" data-push="while away" aria-expanded="false" aria-controls="away-more">${more.length} more, ${words}</button><ul id="away-more" hidden>${listed.map(item)}${rest === 0 ? "" : html`<li><span class="sub">and ${rest} more, among the jobs below</span></li>`}</ul>`
  }</section>`;
}

/** A target's slots in words, `on` it so many jobs. */
function slotsText(t: LsTarget, on = t.running.length): string {
  if (t.slots === null) return t.room === null ? `${on} running` : `${on} of ${t.room} in use`;
  if (t.slots === 0) return on === 0 ? "no slots" : `${on} running, no slots`;
  return `${t.used} of ${t.slots} slots in use`;
}

/** What a waiting job waits for, and about when it starts. */
function waitText(
  job: Pick<LsJob, "waitsFor" | "away" | "paused" | "startsAt" | "weight" | "onMachine"> & {
    targets: readonly string[];
  },
  now: number,
): string {
  const what =
    job.waitsFor !== null
      ? lockText(job.waitsFor)
      : job.away.length > 0
        ? `for ${awayText(job.away, job.paused)}`
        : takesNoSlot(job, job.targets[0])
          ? "for its turn beside the slots"
          : job.targets[0] === "local"
            ? "for a slot on Local"
            : `for ${job.onMachine ?? targetName(job.targets[0] ?? "a target")}`;
  return `waits ${what}${job.startsAt === null ? "" : `, starts in about ${span(Math.max(0, job.startsAt - now))}`}`;
}

/** The lock a job waits for, and who holds it or is ahead for it: "for the lock port:8787, held by web › e2e". */
function lockText(wait: {
  lock: string;
  on: string | null;
  job: { project: string; name: string; state: string };
}): string {
  return `for the lock ${wait.lock}${wait.on === null ? "" : ` on ${targetName(wait.on)}`}, ${wait.job.state === "running" ? "held by" : "after"} ${title(wait.job)}`;
}

/** About how long is left of a running job, against its usual time; nothing when it has none. */
function leftText(job: Pick<LsJob, "endsAt" | "usualMs">, now: number): string | null {
  if (job.endsAt === null || job.usualMs === null) return null;
  return job.endsAt > now ? `about ${span(job.endsAt - now)} left` : `over its usual ${span(job.usualMs)}`;
}

/** A running job: how far it is of its usual time, and about how long is left. */
function runningItem(job: LsJob, since: string, now: number): Html {
  const ran = now - job.since;
  const { usualMs, endsAt, machine } = job;
  return html`<li><div>${jobLink(job)} <span class="sub made">${madeFor(job, since)}</span></div>${meter(ran, usualMs)}<div class="time">${progress({ on: machine, ranMs: ran, usualMs, endsAt }, now)}</div></li>`;
}

/** How far a running job is of its usual time, as a bar; nothing when it has none. */
function meter(ranMs: number, usualMs: number | null): Html | string {
  if (usualMs === null) return "";
  const share = Math.min(1, ranMs / usualMs);
  return html`<svg class="meter" role="img" aria-label="${percent(share)} of its usual time">${bar(1, ' class="track"')}${bar(share, ' class="fill"')}</svg>`;
}

/** The same in words: where it runs, how long it ran, and about how long is left. */
function progress(
  { on, ranMs, ...times }: { on: string | null; ranMs: number; usualMs: number | null; endsAt: number | null },
  now: number,
): Html {
  const left = leftText(times, now);
  return html`${on === null ? "" : `on ${on}, `}${span(ranMs)}${left === null ? "" : html`, <span class="quiet">${left}</span>`}`;
}

/**
 * A push's jobs: a row that says what it is and how they went, and folds them. It starts open when one of them asks to
 * be looked at (it failed, was lost or was slow); the page's script keeps what the reader chose since (`data-push`).
 */
function push(
  key: string,
  jobs: readonly HistoryJob[],
  at: number,
  asked: boolean,
  since: string,
  now: number,
  clock: Clock,
): Html {
  const [newest] = jobs as [HistoryJob];
  const counts = new Map<string, number>();
  for (const job of jobs) counts.set(stateName(job), (counts.get(stateName(job)) ?? 0) + 1);
  const bad = jobs.some((job) => job.state === "failed" || job.state === "lost" || job.slow);
  const open = asked || bad;
  const sum = ["failed", "lost", "passed", "canceled", "replaced"].flatMap((state) => {
    const n = counts.get(state);
    return n === undefined ? [] : [stateMark(state, `${n} ${state}`)];
  });
  return html`<tbody class="push"><tr><th colspan="9" scope="rowgroup"><div class="push-row"><button type="button" data-push="${key}" aria-expanded="${String(open)}" aria-controls="push-${at}">${newest.project}</button><span>${madeFor(newest, since)}</span>${newest.dirty ? html`<span class="sub">with changes</span>` : ""}<span class="sub names">${jobs.map((job) => job.name).join(", ")}</span><span class="sum">${sum}<span class="ago">${ago(now - newest.endedAt)} ago</span></span></div></th></tr></tbody><tbody class="push-jobs" id="push-${at}"${open ? "" : html` hidden`}>${jobs.map((job) => endedRow(job, clock))}</tbody>`;
}

function endedRow(job: HistoryJob, clock: Clock): Html {
  const ran =
    job.ranMs === null
      ? "-"
      : job.slow
        ? html`<span class="slow">${span(job.ranMs)}<span class="sr">, slow</span></span>`
        : span(job.ranMs);
  return html`<tr><td>${badge(job)}</td><td><a class="job" href="${runRoute(job.id)}">${job.name}</a></td><td class="wide">${onTarget(job)}</td><td class="n wide">${clock(job.endedAt)}</td><td class="n wide quiet">${span(job.waitedMs)}</td><td class="n">${ran}</td><td class="n wide quiet">${
    job.usualMs === null ? "-" : span(job.usualMs)
  }</td><td class="n wide quiet">${job.cpuP95 === null ? "-" : percent(job.cpuP95)}</td><td class="n wide quiet">${
    job.peakRss === null ? "-" : bytes(job.peakRss)
  }</td></tr>`;
}

/** What a job's page says of running it again: what a click does, or how it goes since it was. */
export type Again =
  | { on: string[] }
  | { why: string }
  | { toCome: LsToCome }
  | { latest: Pick<Job, "id" | "state" | "exitCode" | "endedAt" | "replacedBy">; going?: LsJob };

/**
 * A job that didn't pass, run again from its page: the button, why there is none to press, or the run it was given, which
 * the page's script gives the focus to once the button it had is gone.
 */
function againPart(again: Again, now: number): Html {
  if ("on" in again) {
    const [last, ...others] = again.on.map(targetName).reverse() as [string, ...string[]];
    const on = others.length === 0 ? last : `${others.reverse().join(", ")} or ${last}`;
    return html`<div class="again"><button type="button" data-again>Run again on ${on}</button><p class="quiet" role="status">For the same commit. The jobs it needs that passed aren't run again.</p></div>`;
  }
  if ("why" in again) {
    return html`<div class="again"><button type="button" disabled>Run again</button><p class="quiet">${quoted(`${capital(again.why)}.`)}</p></div>`;
  }
  if ("toCome" in again) {
    const after = again.toCome.after.map((one) => one.name).join(", ");
    return html`<div class="again"><p tabindex="-1">It is to run again${after === "" ? "" : `, after ${after}`}.</p></div>`;
  }
  const { latest, going } = again;
  const link = html`<a class="job" href="${runRoute(latest.id)}">${latest.id}</a>`;
  if (going === undefined) {
    return html`<div class="again"><p tabindex="-1">It ran again: ${link}, ${stateText(latest)}${latest.endedAt === null ? "" : ` ${ago(now - latest.endedAt)} ago`}.</p></div>`;
  }
  const on = going.target ?? going.targets[0] ?? LOCAL;
  const how =
    going.state === "running"
      ? `running on ${placeName(on, going.machine)} for ${span(now - going.since)}`
      : going.position === null
        ? `waiting for ${span(now - going.since)}`
        : `${ordinal(going.position)} in line for ${going.onMachine ?? targetName(on)}`;
  return html`<div class="again"><p tabindex="-1">It runs again: ${link}, ${how}.</p></div>`;
}

/** The head of a run's page: what it is, how it went, then what else there is of it. */
function runHead(job: Pick<StatusJob, "project" | "name" | "state" | "exitCode" | "replacedBy">): Html {
  return html`<p class="crumb"><a href="${route("/")}">Runs</a></p>
<div class="head"><h1 tabindex="-1" data-title="${stateText(job)}: ${title(job)}">${title(job)}</h1>${badge(job)}</div>`;
}

/** A run's details, those of them that there are. */
function details(rows: readonly [string, Part][]): Html {
  return html`<h2>Details</h2>
<dl>${rows.filter(([, value]) => value !== null).map(([label, value]) => html`<dt>${label}</dt><dd>${value}</dd>`)}</dl>`;
}

/** Its pull request's page at the code host: only a web page's address is a link. */
function pullLink(pr: StatusJob["pr"]): Html | null {
  return pr?.url != null && /^https?:\/\//.test(pr.url)
    ? html`<a href="${pr.url}" rel="noreferrer">Open #${pr.number} on ${hostOf(pr.url)}</a>`
    : null;
}

/**
 * The page of a job pushed from here, as its router tells it: with no command, no use of the machine, and not what ran
 * while it waited, which are the router's own to know. Its log comes apart, from there.
 */
export function pushedPage(job: StatusJob, router: string, now: number, clock: Clock, usualMs: number | null): Html {
  const { commit, repo, weight, branch } = job;
  // On the router's own machine, its name says where.
  const machine = job.machine ?? (job.target === LOCAL ? router : null);
  return html`<div class="trip-part">
${runHead(job)}
<div class="meta">${branch === null ? null : html`<code>${branch}</code>`}<span>Pushed from here, on the router ${router}</span>${pullLink(job.pr)}</div>
${trip({ ...job, machine }, now, clock, usualMs)}
</div>
<aside class="details">${details([
    ["Commit", commit === null ? null : html`<code>${commit}</code>`],
    ["Repository", repo === null ? null : html`<code>${repo}</code>`],
    ["Weight", weight === 1 ? null : String(weight)],
    ["Usual time", job.startedAt !== null || usualMs === null ? null : span(usualMs)],
    ["Why", job.why],
    // Where a provider has it, as the router says: only a web page's address is a link.
    [
      "Log",
      job.log === null
        ? null
        : /^https:\/\//.test(job.log)
          ? html`<a href="${job.log}" rel="noreferrer">Open it on ${hostOf(job.log)}</a>`
          : job.log,
    ],
    ["Run", html`<code>${job.id}</code>`],
  ])}
<p class="sub">The router keeps the rest: its command, what it used of the machine, and its files.</p></aside>`;
}

/** The page when that job can't be shown: the router has none of that id from here, or can't be asked. */
export function noPushedPage(id: string, asked?: { router: string; why: string }): Html {
  const why =
    asked === undefined
      ? html`Nothing called <code>${id}</code> was pushed from here, or its router keeps it no more.`
      : `The router ${asked.router} can't be asked now: ${asked.why}. Its jobs go on there.`;
  return html`<div class="trip-part"><p class="crumb"><a href="${route("/")}">Runs</a></p><h1 tabindex="-1">${asked === undefined ? "No such run" : "Not known now"}</h1><p class="empty">${why}</p></div>`;
}

/**
 * A run's page: what it is, how it went, its trip from the queue to its end, then its details, and what ran while it
 * waited. Its log comes apart. `usualMs` is its job's usual time, of a run that ended too.
 */
export function runPage(
  job: StatusJob,
  meanwhile: readonly Pick<Job, "id" | "project" | "name" | "state">[],
  now: number,
  clock: Clock,
  usualMs: number | null = job.usualMs,
  again?: Again,
): Html {
  const { project, branch, pr, name } = job;
  const rows: [string, Part][] = [
    ["Command", html`<code>${job.command.join(" ")}</code>`],
    [
      "Commit",
      job.commit === null
        ? null
        : html`<code>${job.commit}</code>${job.dirty ? ", with changes to tracked files" : ""}`,
    ],
    ["Repository", job.repo === null ? null : html`<code>${job.repo}</code>`],
    ["Locks", locksText(job) === "" ? null : html`<code>${locksText(job)}</code>`],
    ["Labels", job.labels.length === 0 ? null : html`<code>${job.labels.join(", ")}</code>`],
    ["Weight", job.weight === 1 ? null : String(job.weight)],
    // Said on its trip once it started.
    ["Usual time", job.startedAt !== null || usualMs === null ? null : span(usualMs)],
    ["CPU", cpuText(job)],
    ["Memory", job.peakRss === null ? null : `peak ${bytes(job.peakRss)}`],
    ["Machine", job.waitLoad === null ? null : `${percent(job.waitLoad)} busy while it waited`],
    ["Replaced by", job.replacedBy === null ? null : jobLink({ id: job.replacedBy, project, name })],
    ["Run", html`<code>${job.id}</code>`],
  ];
  const links = [
    branch === null ? null : html`<a href="${route("/", { project, branch })}"><code>${branch}</code></a>`,
    pr === null ? null : html`<a href="${route("/", { project, pr: String(pr.number) })}">Runs of #${pr.number}</a>`,
    pullLink(pr),
    html`<a href="${route("/", { project, name })}">All runs of this job</a>`,
  ];
  return html`<div class="trip-part">
${runHead(job)}
${again === undefined ? "" : againPart(again, now)}
<div class="meta">${links}</div>
${trip(job, now, clock, usualMs)}
</div>
<aside class="details">${details(rows)}
<h3>While it waited</h3>
${
  meanwhile.length === 0
    ? html`<p class="sub">Nothing ran on its target while it waited.</p>`
    : html`<p class="sub">What ran on its target meanwhile${
        locksText(job) === "" ? "" : ", among them the holders of its locks"
      }. Towerline doesn't say which one held it back.</p><ul>${meanwhile.map((other) => html`<li>${jobLink(other)} ${badge({ state: other.state })}</li>`)}</ul>`
}</aside>`;
}

/** The code host a pull request's address is at: GitHub by its name, any other by its address. */
function hostOf(url: string): string {
  const host = URL.canParse(url) ? new URL(url).hostname : "its host";
  return host === "github.com" ? "GitHub" : host;
}

function cpuText(job: StatusJob): string | null {
  const parts = [
    ...(job.cpuP95 === null ? [] : [`p95 ${percent(job.cpuP95)}`]),
    ...(job.cpuAvg === null ? [] : [`average ${percent(job.cpuAvg)}`]),
  ];
  return parts.length === 0 ? null : `${parts.join(", ")} of the machine`;
}

/**
 * A run's trip: a station when it was queued, when it started and when it ended, and between them how long it waited
 * and ran, in about the shares of its time they took. One that didn't end says what comes next instead.
 */
export function trip(
  job: Pick<
    StatusJob,
    "createdAt" | "startedAt" | "endedAt" | "state" | "exitCode" | "replacedBy" | "target" | "machine"
  > &
    Pick<
      StatusJob,
      "waitsFor" | "away" | "paused" | "targets" | "startsAt" | "endsAt" | "usualMs" | "weight" | "onMachine"
    >,
  now: number,
  clock: Clock,
  usualMs: number | null = job.usualMs,
): Html {
  const end = job.endedAt ?? now;
  const waited = (job.startedAt ?? end) - job.createdAt;
  const ran = job.startedAt === null ? null : end - job.startedAt;
  // In tenths, one at least of each: the parts' words need their room.
  const share = ran === null ? "one" : `of${Math.min(9, Math.max(1, Math.round((waited / (waited + ran || 1)) * 10)))}`;
  const time = (at: number) => html`<span class="quiet">${clock(at, true)}</span>`;
  const usually = usualMs === null ? "" : html` <span class="quiet">usually ${span(usualMs)}</span>`;
  const last =
    job.endedAt !== null
      ? html`<li class="${job.state === "failed" || job.state === "lost" ? "bad-end" : "end"}"><b>${capital(stateText(job))}</b>${time(job.endedAt)}<span class="quiet">, ${ago(now - job.endedAt)} ago</span></li>`
      : html`<li class="going"><b>${job.state === "running" ? "Still running" : "Still waiting"}</b><span class="quiet">${
          job.state === "running" ? leftText(job, now) : waitText(job, now)
        }</span></li>`;
  return html`<ol class="trip ${share}"><li><em><b>waited ${span(waited)}</b></em><b>Queued</b>${time(job.createdAt)}</li>${
    ran === null || job.startedAt === null
      ? ""
      : html`<li class="${targetClass(job.target ?? "")}"><em><b>ran ${span(ran)}</b>${usually}</em><b>Started on ${placeName(job.target ?? "?", job.machine)}</b>${time(job.startedAt)}</li>`
  }${last}</ol>`;
}

/** The page when a run isn't there (any more): jobs are kept 60 days. */
export function noRunPage(id: string): Html {
  return html`<div class="trip-part"><p class="crumb"><a href="${route("/")}">Runs</a></p><h1 tabindex="-1">No such run</h1><p class="empty">The agent keeps no job <code>${id}</code>: it keeps jobs 60 days after they end.</p></div>`;
}

/** The project colours there are (`.p0`…): the projects after them share the last class, a grey. */
const COLOURS = 5;

/** The colour class of a project, by its place among every project kept: the same whatever the page shows. */
function colour(order: readonly string[], project: string): string {
  const at = order.indexOf(project);
  return `p${at < 0 || at > COLOURS ? COLOURS : at}`;
}

/** A page that shows a stretch, of a project's jobs or all: its title, its filters, then what it shows. */
function stretchPage(
  name: string,
  filter: { project?: string; since: string },
  projects: readonly string[],
  shown: Html,
  choices: readonly string[] = SINCE_CHOICES,
): Html {
  const path = `/${name.toLowerCase()}`;
  return html`<div class="bar top"><h1 tabindex="-1">${name}</h1>${sinceTabs(path, filter, choices)}</div>
${filtered(path, { since: filter.since }, projectField(projects, filter.project), shown)}`;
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

const LANE = 22;
const GAP = 6;
/** Above a target's lanes, and the least its row is high: its name and how many lanes it has, beside them. */
const TOP = 14;
const ROW = 74;

/**
 * The queue over a stretch: each target's lanes (the user's machines together, each with its own), its jobs on them (a
 * link to each), the times along them, and how many jobs waited. `clock` says a time in the agent's own time zone; `order` is every project kept, whose places are
 * their colours. With a project asked for, the others' jobs stay, in grey: they are what its jobs waited behind.
 */
export function queuePage(
  targets: readonly TargetLanes[],
  steps: readonly Step[],
  from: number,
  to: number,
  filter: { project?: string; since: string },
  projects: readonly string[],
  clock: Clock,
  offset: Offset = () => 0,
  order: readonly string[] = projects,
): Html {
  const x = (ms: number) => ((Math.min(Math.max(ms, from), to) - from) / (to - from)) * 100;
  const marks = ticks(from, to, offset);
  const grid = marks.map(
    (t) => html`<line class="tick" x1="${x(t).toFixed(2)}%" x2="${x(t).toFixed(2)}%" y1="0" y2="100%"></line>`,
  );
  const asked = (job: Job) => filter.project === undefined || job.project === filter.project;
  const place = (target: string) => {
    const at = Object.keys(TARGETS).indexOf(target);
    return at < 0 ? Number.MAX_SAFE_INTEGER : at;
  };
  // This machine first, then the user's others, then the clouds. One none of the project's jobs ran on isn't drawn.
  const drawn = [...targets]
    .sort((a, b) => place(a.target) - place(b.target))
    .filter((target) => target.placed.some((p) => asked(p.job)));
  const several = drawn.some((target) => target.target === MACHINE);
  const lanes = drawn.map((target, i) => {
    const own = isOwn(target.target);
    // Under the title of the machine before it: they are one target.
    const more = own && i > 0;
    const name = placeName(target.target, target.machine);
    return html`<div class="lanes${i === 0 ? " first" : more ? " more" : ""}"><div>${
      more
        ? ""
        : html`<h3><span class="dot ${targetClass(target.target)}"></span>${targetName(own ? LOCAL : target.target)}</h3>`
    }<span class="sub">${own && several ? `${name}, ` : ""}${plural(target.lanes, "lane")}${target.beside === undefined ? "" : `, ${target.beside} beside the slots`}</span></div>
<svg height="${Math.max(more ? 0 : ROW, TOP + target.lanes * (LANE + GAP) + TOP - GAP)}" role="group" aria-label="The jobs that ran on ${name}">${grid}
${target.placed.map((p) => {
  // Wide enough to see, and to point at.
  const width = Math.max(0.3, x(p.end) - x(p.start));
  const left = Math.min(x(p.start), 100 - width);
  const at = (lane: number, top: number, height: number) =>
    html` x="${left.toFixed(2)}%" y="${TOP + lane * (LANE + GAP) + top}" width="${width.toFixed(2)}%" height="${height}"`;
  const failed = p.job.state === "failed" || p.job.state === "lost";
  const going = p.job.endedAt === null;
  const tip = [
    title(p.job),
    [p.job.branch, stateText(p.job)].filter((s) => s != null).join(", "),
    `${clock(p.job.startedAt ?? p.start)} to ${going ? "now" : clock(p.job.endedAt ?? p.end)}, ${going ? "for" : "ran"} ${span((p.job.endedAt ?? to) - (p.job.startedAt ?? p.start))}`,
  ];
  return html`<a href="${runRoute(p.job.id)}" aria-label="${tip.join(", ")}" data-tip="${tip.join("\n")}">${p.lanes.map(
    (lane) =>
      html`<rect class="job ${asked(p.job) ? colour(order, p.job.project) : "off"}"${at(lane, 0, LANE)}></rect>${
        failed ? html`<rect class="failure"${at(lane, LANE - 7, 7)}></rect>` : ""
      }`,
  )}</a>`;
})}</svg></div>`;
  });
  const peak = Math.max(0, ...steps.map((s) => s.waiting));
  const y = (n: number) => (ROW - (n / Math.max(1, peak)) * (ROW - TOP)).toFixed(1);
  const points = steps.flatMap((s, i) => {
    const next = steps[i + 1]?.at ?? to;
    return [`${(x(s.at) * 10).toFixed(1)},${y(s.waiting)}`, `${(x(next) * 10).toFixed(1)},${y(s.waiting)}`];
  });
  const legend = projects.filter((p) => filter.project === undefined || p === filter.project);
  return stretchPage(
    "Queue",
    filter,
    projects,
    html`${
      lanes.length === 0
        ? html`<p class="empty">No job ran in the last ${stretchText(filter.since)}.</p>`
        : html`<p class="legend">${legend.map((p) => html`<span><span class="swatch ${colour(order, p)}"></span>${p}</span>`)}${
            legend.length < projects.length ? html`<span><span class="swatch off"></span>other projects</span>` : ""
          }<span><span class="swatch fails"></span>failed or lost</span></p>
${lanes}`
    }
<div class="lanes${lanes.length === 0 ? " first" : ""}"><div><h3>Waiting</h3><span class="sub">${
      peak === 0 ? "No job waited." : `At most ${peak} at once`
    }</span></div>
<svg height="${ROW}" role="img" aria-label="${peak === 0 ? "No job waited" : `Jobs waiting, at most ${peak} at once`}">${grid}<svg viewBox="0 0 1000 ${ROW}" preserveAspectRatio="none" width="100%" height="${ROW}"><polygon class="waiting" points="0,${ROW} ${points.join(" ")} 1000,${ROW}"></polygon></svg></svg></div>
<div class="lanes axis"><div></div><svg height="24" aria-hidden="true">${marks.map(
      (t) => html`<text class="tick" x="${x(t).toFixed(2)}%" y="15">${clock(t)}</text>`,
    )}</svg></div>`,
    QUEUE_CHOICES,
  );
}

/** A line of values (nothing where there is none) in a small box, its last one marked: how a time went. */
export function sparkline(values: readonly (number | null)[]): Html {
  const known = values.filter((v): v is number => v !== null);
  if (known.length === 0) return html`<span class="quiet">-</span>`;
  const [low, high] = [Math.min(...known), Math.max(...known)];
  const w = 120;
  const h = 24;
  const at = (i: number) => (values.length === 1 ? w / 2 : 3 + (i / (values.length - 1)) * (w - 6)).toFixed(1);
  const level = (v: number) => (high === low ? h / 2 : h - 3 - ((v - low) / (high - low)) * (h - 6)).toFixed(1);
  const points = values.flatMap((v, i) => (v === null ? [] : [{ x: at(i), y: level(v) }]));
  const last = points.at(-1);
  return html`<svg class="spark" viewBox="0 0 ${w} ${h}" role="img" aria-label="from ${span(low)} to ${span(high)}">${
    points.length === 1 ? "" : html`<polyline points="${points.map((p) => `${p.x},${p.y}`).join(" ")}"></polyline>`
  }<circle cx="${last?.x}" cy="${last?.y}" r="3"></circle></svg>`;
}

/** What the performance page says of a job beyond its stats: the time it ran in all, and its line of run times. */
export interface JobTimes {
  ranMs: number;
  spark: readonly (number | null)[];
}

/** Where the time went: each project's, then its jobs, the longest total first, with their times and their trend. */
export function performancePage(
  stats: StatsView,
  times: ReadonlyMap<string, JobTimes>,
  filter: { project?: string; since: string },
  projects: readonly string[],
): Html {
  const time = (ms: number | null) => (ms === null ? "-" : span(ms));
  const ofJob = (r: StatsRow) => times.get(JSON.stringify([r.project, r.name])) ?? { ranMs: 0, spark: [] };
  const rows = [...stats.rows].sort((a, b) => ofJob(b).ranMs - ofJob(a).ranMs);
  const runsLink = (r: StatsRow) =>
    html`<a class="job" href="${route("/", { project: r.project, name: r.name, since: filter.since })}">${title(r)}</a>`;
  const failures = (r: StatsRow) =>
    html`<a class="bad" href="${route("/", { project: r.project, name: r.name, state: "failed", since: filter.since })}">${r.failed}</a>`;
  const trendOf = (r: StatsRow) => {
    if (r.trend === null)
      return html`<span class="quiet">${r.passedBefore < MIN_TREND ? (r.passedBefore === 0 ? "none before" : `only ${r.passedBefore} before`) : "-"}</span>`;
    const text = trendText(r.trend)
      .replace(/ than$/, "")
      .replace("as fast as", "as fast");
    return text === "as fast" ? html`<span class="quiet">${text}</span>` : text;
  };
  const compared = rows.filter((r) => !r.tooFew);
  const few = rows.filter((r) => r.tooFew);
  const byTime = [...stats.projects].sort((a, b) => b.ranMs - a.ranMs);
  const most = Math.max(1, ...byTime.flatMap((p) => [p.ranMs, p.waitedMs]));
  return stretchPage(
    "Performance",
    filter,
    projects,
    stats.rows.length === 0
      ? html`<p class="empty">No job ended in the last ${stretchText(filter.since)}.</p>`
      : html`<section><h2>Time by project</h2>
<ul class="minutes">${byTime.map(
          (p) =>
            html`<li><b>${p.project}</b><svg aria-hidden="true"><rect class="ran" width="${((p.ranMs / most) * 100).toFixed(1)}%" height="12"></rect><rect class="waited" y="14" width="${((p.waitedMs / most) * 100).toFixed(1)}%" height="4"></rect></svg><span class="sub">ran ${minutes(p.ranMs)}<br>waited ${minutes(p.waitedMs)}</span></li>`,
        )}</ul></section>
<section class="part"><h2>Jobs, longest total first</h2>
${
  compared.length === 0
    ? ""
    : html`<div class="scroll"><table class="rows"><thead><tr><th scope="col">Job</th><th scope="col" class="n">Runs</th><th scope="col" class="n">Failed</th><th scope="col" class="n">Total</th><th scope="col" class="n">p50</th><th scope="col" class="n">p90</th><th scope="col" class="n">Slowest</th><th scope="col" class="n">Waited, p50</th><th scope="col" class="n">CPU p95</th><th scope="col" class="n">Memory</th><th scope="col" class="apart">Against the ${stretchText(filter.since)} before</th><th scope="col">Run times</th></tr></thead><tbody>${compared.map(
        (r) =>
          html`<tr><td>${runsLink(r)}</td><td class="n">${r.runs}</td><td class="n">${
            r.failed === 0 ? html`<span class="quiet">0</span>` : failures(r)
          }</td><td class="n">${span(ofJob(r).ranMs)}</td><td class="n">${time(r.p50Ms)}</td><td class="n">${time(r.p90Ms)}</td><td class="n">${time(r.slowestMs)}</td><td class="n quiet">${time(r.waitP50Ms)}</td><td class="n quiet">${
            r.cpuP95 === null ? "-" : percent(r.cpuP95)
          }</td><td class="n quiet">${r.peakRss === null ? "-" : bytes(r.peakRss)}</td><td class="apart">${trendOf(r)}</td><td>${sparkline(ofJob(r).spark)}</td></tr>`,
      )}</tbody></table></div>`
}${
  few.length === 0
    ? ""
    : html`<div class="few"><h3>Too few passed runs to compare</h3><ul>${few.map(
        (r) =>
          html`<li>${runsLink(r)} <span class="sub">${plural(r.runs, "run")}, ${
            r.failed === 0 ? "" : html`${failures(r)} failed, `
          }${span(ofJob(r).ranMs)}</span></li>`,
      )}</ul></div>`
}</section>`,
  );
}

/** Each signal on its page: its title, what it counts, and what it says of one of its runs. */
const SIGNAL_TEXT: Record<SignalKind, { title: string; what: string; of: (job: Job) => string }> = {
  "slot-wait": { title: "Waiting for a slot", what: "", of: (job) => `waited ${span(waitedMs(job) ?? 0)}` },
  "lock-wait": {
    title: "Waiting for a lock",
    what: "A job that held the same lock ran meanwhile.",
    of: (job) => `waited ${span(waitedMs(job) ?? 0)}`,
  },
  flaky: {
    title: "Flaky runs",
    what: "They failed on a commit that also passed.",
    of: (job) => `failed after ${span(ranMs(job) ?? 0)}`,
  },
  rerun: {
    title: "Passed again",
    what: "The same commit had passed already.",
    of: (job) => `ran ${span(ranMs(job) ?? 0)}`,
  },
  "canceled-late": {
    title: "Canceled late",
    what: "They were canceled after half their usual time or more.",
    of: (job) => `canceled after ${span(ranMs(job) ?? 0)}`,
  },
};

/** What cost time: each signal that shows, with its jobs and their runs (`jobs`, by id), then those that don't. */
export function signalsPage(
  view: SignalsView,
  filter: { project?: string; since: string },
  projects: readonly string[],
  jobs: ReadonlyMap<string, Job>,
  clock: Clock,
): Html {
  const shown = view.signals.filter((s) => s.shown);
  const quiet = view.signals.filter((s) => !s.shown);
  const runsOf = (s: Signal, { project, name }: SignalRow) =>
    route("/", { project, name, state: STATES[s.kind]?.join(","), since: filter.since });
  const runItem = (s: Signal, id: string) => {
    const job = jobs.get(id);
    return job === undefined
      ? html`<li><a href="${runRoute(id)}"><code>${id}</code></a></li>`
      : html`<li><a href="${runRoute(id)}">${job.branch === undefined ? "" : html`<code>${job.branch}</code>, `}${clock(job.startedAt ?? job.createdAt)}</a> <span class="quiet">${SIGNAL_TEXT[s.kind].of(job)}</span></li>`;
  };
  return stretchPage(
    "Signals",
    filter,
    projects,
    view.ended === 0
      ? html`<p class="empty">No job ended in the last ${stretchText(filter.since)}.</p>`
      : html`<p class="quiet">What cost you time, the most first, of ${signalTime(view.ranMs)} run. A signal shows from ${signalTime(view.minMs)}.</p>
${
  shown.length === 0
    ? html`<p class="empty">No signal shows.</p>`
    : shown.map((s) => {
        const text = SIGNAL_TEXT[s.kind];
        const most = Math.max(1, ...s.rows.map((row) => row.ms));
        return html`<section class="signal"><div class="bar"><h2>${text.title}</h2><span>${signalTime(s.ms)} over ${plural(s.runs, "run")}</span></div>
<p>${s.kind === "slot-wait" ? `${capital(loadText(s.load))}.` : text.what}</p>
<ul class="cost">${s.rows.map(
          (row) =>
            html`<li><b class="n">${signalTime(row.ms)}</b><svg aria-hidden="true">${bar(row.ms / most)}</svg><a class="job" href="${runsOf(s, row)}">${title(row)}</a><details data-key="${JSON.stringify([s.kind, row.project, row.name])}"><summary>${plural(row.runs, "run")}</summary><ul>${row.ids.map(
              (id) => runItem(s, id),
            )}</ul><p class="sub">In a terminal: <code>${row.history.map(shellWord).join(" ")}</code></p></details></li>`,
        )}</ul></section>`;
      })
}
${
  quiet.length === 0
    ? ""
    : html`<section class="signal nothing"><h2>Nothing to report</h2><p class="quiet">${quiet.map(
        (s) =>
          `${SIGNAL_TEXT[s.kind].title}${s.runs === 0 ? "" : ` (${plural(s.runs, "run")}, ${signalTime(s.ms)})`}. `,
      )}</p></section>`
}`,
  );
}

/**
 * This machine's settings, each part a form the page's script sends when it is saved (`data-setting`). A refresh
 * replaces each `data-part` alone, but a form being changed; what a save said (`role="status"`) is no part: it stays.
 */
export function settingsPage(view: ConfigView, used: number, network: NetworkStatus = {}): Html {
  const { slots, keys, listen, router } = view;
  const save = html`<button name="save" class="save" aria-disabled="true">Save</button>`;
  const row = (name: string) => {
    const key = keys[name];
    const usual = KEY_VARS[name];
    return html`<li><p class="turn"><span aria-hidden="true" class="dot ${targetClass(name)}"></span>${targetName(name)}</p>
${
  key === undefined
    ? html`<p class="sub">Its token is in <code>GH_TOKEN</code> or <code>GITHUB_TOKEN</code></p>`
    : html`<label class="key"><span>Variable <span class="sr">${targetName(name)}'s</span><span aria-hidden="true">its</span> API key is in</span> <input name="keys.${name}" value="${key.value}" data-usual="${usual}" placeholder="${usual}" aria-describedby="targets-said" autocomplete="off" autocapitalize="off" spellcheck="false"></label>`
}</li>`;
  };
  return html`<div class="bar top"><h1 tabindex="-1">Settings</h1></div>
<p class="quiet where">This machine's, for every project. Kept in <code>${view.file}</code></p>
<div data-part="restart">${
    view.restart
      ? html`<p class="note">Saved, but the agent still runs with the old settings. Run <code>towerline agent restart</code>: it restarts once its jobs end. Then open this page again with <code>towerline dashboard</code>.</p>`
      : ""
  }</div>
<section class="setting" aria-labelledby="slots-title"><h2 id="slots-title">Local slots</h2>
<p class="quiet" id="slots-what">How many jobs run on this machine at once. A job of weight 2 takes two. With 0, it only sends jobs elsewhere.</p>
<p class="quiet" data-part="role">Now: ${roleText(view.role)}</p>
<div class="slots"><form data-setting="slots" data-part="slots" aria-labelledby="slots-title"><div class="stepper"><button type="button" name="fewer" data-step="-1" aria-label="One slot fewer">−</button><input name="slots" value="${slots.value}" inputmode="numeric" pattern="[0-9]+" title="A whole number, 0 or more" required aria-labelledby="slots-title" aria-describedby="slots-what slots-said" autocomplete="off"><button type="button" name="more" data-step="1" aria-label="One slot more">+</button></div>${save}</form><p class="quiet" data-part="use">${slotsUsed(used, slots.running ?? slots.value)}</p></div>
<p class="said" id="slots-said" role="status"></p></section>
<section class="setting" aria-labelledby="targets-title"><h2 id="targets-title">Clouds</h2>
<p class="quiet">Turn them on and off, limit them and save their keys in <a href="${route(ROUTER)}">Your clouds</a>. Here you only name the variable that a key is in, when it isn't saved there. A change here needs an agent restart.</p>
<form data-setting="targets" data-part="targets" aria-labelledby="targets-title"><ul class="targets">${CLOUD_NAMES.map(row)}</ul>${save}<p class="quiet">Name the variable, never the key.</p></form>
<p class="said" id="targets-said" role="status"></p></section>
<section class="setting" aria-labelledby="among-title"><h2 id="among-title">Other machines</h2>
<p class="quiet">Your other computers can run this one's jobs, or this one can run another's: not both. <a href="${route(ROUTER)}">See the machines</a></p>
<p data-part="network">${networkText(network).map((line) => quoted(capital(line)))}</p>
<form class="address" data-setting="listen" data-part="listen" aria-labelledby="listen-what"><label class="key"><span id="listen-what">Let them connect here, at this machine's address (several with commas)</span><input name="listen" value="${listen.value ?? ""}" placeholder="192.168.1.10:${DEFAULT_PORT}" aria-describedby="listen-said" autocomplete="off" autocapitalize="off" spellcheck="false"></label>${save}</form>
<p class="said" id="listen-said" role="status"></p>
<form class="address" data-setting="router" data-part="router" aria-labelledby="router-what"><label class="key"><span id="router-what">Run the jobs of this router: the code <code>towerline machines add</code> makes there</span><input name="router" value="${router.value ?? ""}" placeholder="tl_…" aria-describedby="router-said" autocomplete="off" autocapitalize="off" spellcheck="false"></label>${save}</form>
<p class="said" id="router-said" role="status"></p></section>
<p class="quiet in-terminal">In a terminal: <code>towerline config set slots 3</code></p>`;
}

/** A waiting job that one machine alone could run, for the labels it names. */
export type NeedsLabels = Pick<Job, "project" | "name"> & { labels: readonly string[] };

/**
 * What the Router page shows beside the machines: how the router and its standby are, and the clouds; the machine being
 * added (`join`, its `machines add`), one limited, labelled, renamed or removed; the repositories to choose from; and the
 * waiting jobs that need the labels of the one labelled.
 */
export interface RouterAsked {
  /** What there is of that one on Cloudflare, where this page may change it; and the cloud whose key there is asked about. */
  cloudflare?: CloudflareView;
  there?: string;
  /** What is being changed of which standby there is, or was last (`/v1/router/standby`); none where this page can't change it. */
  changing?: ChangeView | null;
  /** Whose what is pushed is, and how this machine's standby is; and whether this page may pause that one. */
  router?: RouterView;
  pauses?: boolean;
  /** What that one did while this machine was away, for as long as it is shown. */
  back?: BackJobs;
  /** The settings of the clouds, and how the agent has each; or why `config.json` can't be read. */
  clouds?: Clouds | { wrong: string };
  /** Whether this page may turn them on and off, and edit them; and their API keys, when it may change those. */
  edits?: boolean;
  keys?: KeysView;
  /** The cloud being edited; or what else is asked of it: another key, or no key (`replace`, `remove`), or to turn it `off`. */
  cloud?: string;
  change?: string | undefined;
  join?: { id: string; joining: Joining };
  /** The machine being edited, or that is asked to `pause` or to be removed (`change`); with what it may be given. */
  machine?: string;
  repositories?: readonly string[];
  needing?: readonly NeedsLabels[];
  /** How many of this queue's jobs it runs now. */
  runs?: number;
}

/** The clouds, as this machine's settings and its agent have them. */
export interface Clouds {
  config: Pick<ConfigView, "targets" | "targetsOver" | "most" | "size">;
  known: readonly KnownTarget[];
}

/**
 * Who says where each job goes, and all that it can go to: a picture of them, whose the pushes are, this machine's standby,
 * the machines and the clouds. Its parts (`data-part`) are each put in place alone, so one being typed in stays: each is
 * there whatever it has to say, as a page whose parts differ is put whole.
 */
export function routerPage(
  view: MachinesView,
  ls: Pick<LsView, "running" | "queued" | "targets">,
  now: number,
  clock: Clock,
  asked: RouterAsked = {},
): Html {
  const here = view.machines.find((m) => m.here);
  const wait = ls.queued === 0 ? "" : `${plural(ls.queued, "job waits", "jobs wait")}`;
  const run =
    ls.running === 0 ? "" : ls.queued === 0 ? plural(ls.running, "job runs", "jobs run") : `${ls.running} run`;
  return html`<div class="bar top"><h1 tabindex="-1">Router</h1><p class="quiet right" data-part="counts">${
    [wait, run].filter((text) => text !== "").join(", ") || "Nothing runs or waits"
  }</p></div>
${mapPart(view, ls, now, asked)}
<section class="routing" aria-labelledby="who-title"><h2 id="who-title">Who routes</h2>
${whoPart(view, ls, whoAsked(asked))}
<p class="said" id="standby-said" role="status"></p></section>
${standbyPart(view, asked, now, clock)}
${
  asked.cloudflare === undefined || asked.router === undefined
    ? ""
    : keysThere(asked.cloudflare, asked.router, asked, { now, clock, isFree: isFree(asked) })
}
${
  (asked.cloudflare ?? asked.changing) === undefined || asked.router === undefined
    ? ""
    : html`<div data-part="doing" class="standby doing">${doing(asked, clock)}</div>`
}
${machinesPart(view, ls, now, asked)}
${cloudsPart(view, ls, now, clock, asked)}`;
}

/** What is being done with the standby, on a machine or on Cloudflare; or else what is asked; or else how the last of it ended. */
function doing(asked: RouterAsked, clock: Clock): Part {
  const { changing, router, cloudflare } = asked;
  const work = cloudflare?.work ?? null;
  if (changing?.ended === null) return changePanel(changing);
  if (work?.ended === null) return workPanel(work, false);
  const its = isOfMachine(asked) ? {} : asked;
  const host = changing === undefined ? undefined : standbyHost(router);
  if (its.change === REMOVE_THERE && host !== undefined) return removePanel(host);
  const question = cloudflare === undefined ? "" : askedThere(cloudflare, its, clock);
  if (question !== "") return question;
  if (changing != null && changing.ended.at >= (work?.ended.at ?? 0)) return changePanel(changing);
  return work === null ? "" : workPanel(work, false);
}

/** Whether nothing is being done with the standby now, by this page or in a terminal: only then another change can be asked for. */
const isFree = ({ changing, cloudflare }: RouterAsked) => changing?.ended !== null && cloudflare?.work?.ended !== null;

/** What the part that says who routes is told: what is asked of a machine or a cloud is no question of that one's. */
function whoAsked(asked: RouterAsked): WhoAsked {
  const { clouds, change, ...others } = asked;
  return {
    ...others,
    ...(isOfMachine(asked) ? {} : { change }),
    ...(clouds !== undefined && "config" in clouds ? { clouds: clouds.config.targets.value } : {}),
  };
}

/** Whether what is asked (`change`) is of a machine, a cloud or one of the standby's keys, and not of the standby. */
const isOfMachine = ({ machine, cloud, there }: RouterAsked) =>
  [machine, cloud, there].some((its) => its !== undefined);

/** A place that jobs can go to, as the picture has it: a line of its colour, dotted while none goes there. */
interface Place {
  name: string;
  what: string;
  said: string;
  target: string;
  goes: boolean;
}

const CANT_RUN = "can't run jobs now";

/** What gives a machine's clouds their jobs in its place: its name, and the clouds that it can run jobs on, when known. */
interface Giver {
  on: string;
  clouds: readonly string[] | undefined;
}

/**
 * How a cloud is where another gives it its jobs: how many run there is that one's to say, and what this machine lacks for it says
 * nothing. `running`: this machine's own.
 */
function theirs({ on, clouds }: Giver, name: string, running: number): Pick<Place, "what" | "said" | "goes"> {
  const some = running === 0 ? "" : `${running} from here`;
  return clouds?.includes(name) === false
    ? { what: "not set up there", said: some || "no jobs go there", goes: false }
    : { what: some, said: `jobs come from ${on}`, goes: true };
}

/** Where this machine's jobs can go: itself, the other machines, then the clouds. A runner knows of itself alone. */
function placesOf(
  { machines }: MachinesView,
  ls: Pick<LsView, "targets">,
  now: number,
  clouds: RouterAsked["clouds"],
  from?: Giver,
): Place[] {
  // What the agent says of each: not known where its settings can't be read, and then nothing is said against one.
  const all = clouds !== undefined && "known" in clouds ? clouds.known : undefined;
  const known = all ?? [];
  const router = machines.find((m) => m.role.router);
  const own = machines
    .filter((m) => m.here || m !== router)
    .map((m): Place => {
      const place = { name: m.name, target: LOCAL };
      const what = m.here ? THIS : m.system === null ? "" : systemName(m.system);
      const nowhere = { ...place, said: "no jobs go there", goes: false };
      // Its permission to push isn't about the jobs that go there.
      const [status] = machineStatus({ ...m, mayPush: null }, router, now);
      if (!m.here && !["connected", "runner"].includes(status)) {
        const ends = m.paused && m.running.length > 0;
        return { ...nowhere, what: status, ...(ends ? { said: "what runs goes on to its end" } : {}) };
      }
      if (m.slots === 0) {
        // What began before its slots were taken away goes on.
        const said = (m.used ?? 0) === 0 ? "no slots: it runs none" : "no slots: what runs goes on to its end";
        return { ...nowhere, what, said };
      }
      if (!m.here && m.projects?.length === 0) return { ...nowhere, what: "may run nothing yet" };
      if (!m.here && from !== undefined && m.standby !== true) return { ...nowhere, what: `asks ${from.on} for none` };
      const most = slotsGiven(m) === m.slots ? "" : `, at most ${m.most}`;
      return { ...place, what, said: `${m.used ?? 0} of ${plural(m.slots ?? 0, "slot")} in use${most}`, goes: true };
    });
  if (router?.here !== true) return own;
  const used = ls.targets
    .filter((t) => !isOwn(t.name))
    .map((t): Place => {
      const place = { name: targetName(t.name), target: t.name };
      const its = known.find(({ name }) => name === t.name);
      const isOff = its === undefined && all !== undefined;
      // Refused of one repository, it takes the others' still.
      const isFull = t.full?.some(({ repo }) => repo === undefined) === true;
      if (from !== undefined && !isOff) return { ...place, ...theirs(from, t.name, t.running.length) };
      if (!isOff && its?.unavailable === undefined && !isFull)
        return { ...place, what: "", said: slotsText(t), goes: true };
      const said = t.running.length === 0 ? "no jobs go there" : `${t.running.length} running, no new ones`;
      return { ...place, what: isOff ? "off" : isFull ? "takes none for now" : CANT_RUN, said, goes: false };
    });
  // `ls` leaves out one that can't run jobs and has none: here it is a place still, as a machine that is away is.
  const idle = known
    .filter((t) => t.unavailable !== undefined && !isOwn(t.name) && !ls.targets.some(({ name }) => name === t.name))
    .map((t): Place => {
      const place = { name: targetName(t.name), target: t.name };
      if (from !== undefined) return { ...place, ...theirs(from, t.name, 0) };
      return { ...place, what: CANT_RUN, said: "no jobs go there", goes: false };
    });
  return [...own, ...used, ...idle];
}

/** How many projects the picture names: it isn't their list. */
const PROJECTS_NAMED = 5;

/**
 * Who routes, as the line it is: the projects that it has jobs of, its station, that of its standby beside it, and a
 * branch for each place that jobs can go to. All of it is text: what is drawn says nothing more.
 */
function mapPart(
  view: MachinesView,
  ls: Pick<LsView, "targets">,
  now: number,
  { router: its, clouds, cloudflare }: RouterAsked,
): Html {
  const router = view.machines.find((m) => m.role.router);
  const here = view.machines.find((m) => m.here);
  // A runner's own projects are its router's too, but which others that one has isn't known here.
  const projects =
    router?.here === true && its !== undefined
      ? [...new Set([...its.hears, ...its.missing].map(({ project }) => project))].sort()
      : [];
  const named = projects.length > PROJECTS_NAMED ? projects.slice(0, PROJECTS_NAMED - 1) : projects;
  const more = projects.length - named.length;
  // On a machine that joined another's queue its own standby is none of that one's.
  const standby =
    its?.standby == null || router?.here === false ? undefined : lsStandby(its.standby, its.takes, 0, here?.name);
  const away = standby?.is === "there" && !standby.takes;
  const isLent = standby?.takes === false && standby.lent !== null && standby.is !== "silent";
  // One that had the pushes, and doesn't answer now, has them until it is sure to have stopped.
  const rests = away || (standby?.is === "silent" && !standby.takes);
  const [is, on] =
    router?.connected === false
      ? ["Not connected", false]
      : isLent
        ? ["Handed its new pushes over", false]
        : rests
          ? ["Routes again in a minute", false]
          : ["Routes now", true];
  const name = router?.name ?? "No router";
  const beside =
    standby === undefined ? undefined : standbyShort(standby, its?.hears.length === 0, its?.standby?.brings === true);
  const its_ = { name: standby?.on ?? "Its standby", is: beside, on: away };
  const mine = { name, is, on };
  // The one that its user has chosen comes first, whoever has the pushes for the moment.
  const isTheirs = routesThere(its, view);
  const [first, second] = isTheirs
    ? [
        { ...its_, is: away && standby?.why === null ? "Routes now" : beside },
        { ...mine, is: on ? "Has the new pushes for now" : `Only while ${its_.name} can't be reached`, on },
      ]
    : [mine, standby === undefined ? undefined : its_];
  const from =
    isTheirs && !on && its !== undefined ? { on: its_.name, clouds: cloudsThere(its, cloudflare) } : undefined;
  return html`<section class="map${projects.length === 0 ? " bare" : ""}" data-part="map" aria-labelledby="map-title"><h2 class="sr" id="map-title">Where jobs go</h2>
${
  projects.length === 0
    ? ""
    : html`<div class="of"><h3>Projects</h3><ul>${named.map((project) => html`<li><span>${project}</span></li>`)}${
        more === 0 ? "" : html`<li><span>and ${more} more</span></li>`
      }</ul></div>`
}
<div class="who"><p class="hub${first.on ? " routes" : ""}"><b>${first.name}</b> <span>${first.is}</span></p>${
    second === undefined
      ? ""
      : html`<p class="hub by${second.on ? " routes" : ""}"><b>${second.name}</b> <span>${second.is}</span></p>`
  }</div>
<ul class="to" aria-label="Places that jobs can go to">${placesOf(view, ls, now, clouds, from).map(
    ({ name, what, said, target, goes }) =>
      html`<li class="${targetClass(target)}${goes ? "" : " none"}"><span><b>${name}</b> <span class="sub">${what}</span></span> <span class="sub">${said}</span></li>`,
  )}</ul></section>`;
}

/** How a standby is, in the few words beside its station. */
function standbyShort({ of = THIS, is, takes, lent, why }: LsStandby, isDeaf: boolean, brings: boolean): Part {
  if (is === "silent") return html`<span class="bad">Doesn't answer</span>`;
  if (is === "there" && why !== null) return html`<span class="bad">Is there, and doesn't work</span>`;
  if (brings && !isDeaf && ["there", "ready", "preparing"].includes(is)) return "Brings what it did";
  if (is === "there") return takes ? "Ends what it began" : "Has your pushes now";
  if (is === "paused") return "Paused";
  if (is === "preparing") return "Not ready yet";
  if (is === "broken") return html`<span class="bad">Can't start</span>`;
  if (lent !== null && !takes) return "Is starting";
  return isDeaf ? html`<span class="bad">Hears no push</span>` : `Takes over when ${of} is away`;
}

/**
 * The machines that share this queue. On a router they are added, approved, edited, paused and removed here. The code that
 * joins is never in it: only the page that asked for it has it (`app.js`).
 */
function machinesPart(view: MachinesView, ls: Pick<LsView, "targets">, now: number, asked: RouterAsked): Html {
  const router = view.machines.find((m) => m.role.router);
  const here = view.machines.find((m) => m.here);
  // A runner's machines are its router's to change.
  const changes = here?.role.router !== false;
  const { join, machine, change, repositories = [], needing = [], runs = 0 } = asked;
  const edited = changes ? view.machines.find((m) => machine !== undefined && m.name === machine) : undefined;
  const cell = (what: string, value: string, none: boolean) =>
    html`<td class="${what}${none ? " none" : ""}">${value}</td>`;
  const host = standbyHost(asked.router);
  const row = (m: MachineView) => {
    const [status, does] = machineStatus(m, router, now);
    const hosts = m.name === host ? html`<span class="sub">, hosts your standby</span>` : "";
    const labels = (m.labels ?? []).join(", ");
    const act = (what: string, to: Query = {}) =>
      html` <a class="act" href="${route(ROUTER, { machine: m.name, ...to })}" aria-label="${what} ${m.name}">${what}</a>`;
    const acts = html`${act("Edit")}${
      m.here
        ? ""
        : html`${
            m.paused
              ? html` <button type="button" class="act" data-resume="${m.name}" aria-label="Resume ${m.name}">Resume</button>`
              : act("Pause", { do: "pause" })
          }${act("Remove", { do: "remove" })}`
    }`;
    return html`<tr data-key="${m.name}"${m.connected ? "" : html` class="quiet"`}><td><span aria-hidden="true" class="mark${
      m.connected && !m.paused ? " on" : ""
    }"></span><b>${m.name}</b> <span class="sub">${
      m.here ? "this machine" : m.system === null ? "" : `${systemName(m.system)} ${m.arch}`
    }</span></td><td class="is">${machineIs(m, status, does)}${hosts}</td><td class="used">${slotsInUse(m)}</td>${
      changes ? cell("may", m.here ? "-" : mayRunWords(m), m.here) : ""
    }${cell("labels", labels || "-", labels === "")}${changes ? html`<td class="acts">${acts}</td>` : ""}</tr>${
      m === edited
        ? html`<tr class="ask choose" data-key="${m.name} edit"><td colspan="6"><fieldset>${machinePanel(m, { change, runs, repositories, needing, hosts: m.name === host })}
<p class="said" id="machine-said" role="status"></p></fieldset></td></tr>`
        : ""
    }`;
  };
  const table = html`<div class="scroll"><table class="rows machines"><thead><tr><th scope="col">Name</th><th scope="col">Status</th><th scope="col">Slots</th>${
    changes ? html`<th scope="col">May run</th>` : ""
  }<th scope="col">Labels</th>${
    changes ? html`<th scope="col"><span class="sr">Change</span></th>` : ""
  }</tr></thead><tbody>${view.machines.map(row)}</tbody></table></div>`;
  // With a panel, the list is a form whose fields stay while they are changed.
  const list =
    edited === undefined
      ? html`<div data-part="list">${table}</div>`
      : html`<form data-part="list" data-machines="edit" data-name="${edited.name}" data-from="${edited.name} ${change}">${table}</form>`;
  const top =
    join === undefined
      ? html`<button type="button" class="b solid" data-machines="add">Add a machine</button>`
      : html`<a class="b" href="${route(ROUTER)}">Close</a>`;
  return html`<section class="routing" aria-labelledby="machines-title"><div class="bar"><h2 id="machines-title">Your machines</h2>${changes ? html`<span class="right">${top}</span>` : ""}</div>
<p class="said" id="machines-said" role="status"></p>
${join === undefined ? "" : joinPanel(join.id, join.joining, view, repositories, now)}
${list}
<p class="quiet in-terminal">${
    changes
      ? html`In a terminal: <code>towerline machines add</code>, and <code>--may-push</code> for one you will push from. Where this machine listens for them is in <a href="${route("/settings")}">Settings</a>.`
      : "A runner knows its router and itself. The router's own page shows every machine, and changes them."
  }</p></section>`;
}

/** How a machine is, and what it runs, or what it needs to be given jobs again. */
function machineIs({ paused, running }: MachineView, status: string, does: string): Part {
  if (status.includes("needs upgrade"))
    return html`<b>${capital(status)}</b> <span class="sub">Gets no job: upgrade ${does.startsWith("to ") ? `it ${does}` : does}</span>`;
  if (status.includes("upgrading itself")) return html`${capital(status)} <span class="sub">${does}</span>`;
  if (running.length > 0) return html`${capital(status)}, ${paused ? "still runs" : "runs"} <b>${does}</b>`;
  return does === "busy" ? `${capital(status)}, busy` : capital(status);
}

interface Given {
  change: string | undefined;
  runs: number;
  repositories: readonly string[];
  needing: readonly NeedsLabels[];
  /** Whether it hosts this router's standby, or is to: it stays, and may run every project, for as long as it does. */
  hosts: boolean;
}

/** Under a machine's row: all that can be changed of it, or what comes of pausing or removing it, once asked. */
function machinePanel(m: MachineView, { change, runs: running, repositories, needing, hosts }: Given): Html {
  const cancel = (words: string) => html`<a class="b" href="${route(ROUTER)}">${words}</a>`;
  if (change === "pause" && !m.here) {
    const goes =
      running === 0
        ? ""
        : running === 1
          ? " The one that runs there goes on to its end."
          : " Those that run there go on to their end.";
    return html`<legend>Pause ${m.name}?</legend>
<p data-first tabindex="-1">It gets no new job until you resume it.${goes}</p>
<p class="do"><button class="b solid" name="pause">Pause it</button> ${
      running === 0 ? "" : html`<button class="b" name="end">End its ${running === 1 ? "job" : "jobs"} too</button> `
    }${cancel("Cancel")}</p>`;
  }
  if (change === "remove" && hosts)
    return html`<legend>Remove ${m.name}?</legend>
<p data-first tabindex="-1">It hosts your standby. Remove that one first: what it did is brought here then.</p>
<p class="do"><a class="b" href="${route(ROUTER, { do: REMOVE_THERE })}">Remove the standby…</a> ${cancel("Keep it")}</p>`;
  if (change === "remove" && !m.here) {
    const lost = running === 0 ? "" : ` The ${running === 1 ? "job" : "jobs"} it runs now would be lost.`;
    return html`<legend>Remove ${m.name}?</legend>
<p data-first tabindex="-1">It can't ask for jobs any more, and has to be added again to come back. What it ran stays in your history.${lost}</p>
<p class="do"><button class="b red" name="remove">Remove it</button> ${cancel("Keep it")}</p>`;
  }
  const most = m.here
    ? html`<p><label for="machine-most">Slots</label><input id="machine-most" name="most" class="name" value="${m.slots}" inputmode="numeric" pattern="[0-9]{1,4}" title="A whole number, 0 or more" autocomplete="off" aria-describedby="machine-most-what machine-said" required></p>`
    : html`<p><label for="machine-most">At most, at once</label><input id="machine-most" name="most" class="name" value="${m.most ?? ""}" placeholder="${m.slots ?? ""}" inputmode="numeric" pattern="[1-9][0-9]{0,2}|${MOST_SLOTS}" title="A whole number, 1 to ${MOST_SLOTS}, or nothing" autocomplete="off" aria-describedby="machine-most-what machine-said"></p>`;
  return html`<legend>Edit ${m.name}</legend>
<div class="fields"><p><label for="machine-name">Name</label><input id="machine-name" name="name" class="name" value="${m.name}" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="32" required aria-describedby="machine-said" data-first></p>
${most}
<p><label for="machine-labels">Labels, with commas</label><input id="machine-labels" name="labels" class="name wide" value="${(m.labels ?? []).join(", ")}" placeholder="chrome, docker" autocomplete="off" autocapitalize="off" spellcheck="false" aria-describedby="machine-labels-what machine-said"></p></div>
<p class="quiet" id="machine-most-what">${
    m.here
      ? "Its slots are how many jobs run here at once. With 0 it runs none, and only says where each job goes."
      : `With no number, jobs from here use all of its slots${m.slots === null ? "" : `, ${m.slots} now`}.`
  }</p>
<p class="quiet" id="machine-labels-what">A label is a word of yours for what a machine has: Chrome, a sign-in, a database. A job that says <code>labels: [chrome]</code> in its towerline.yml runs only on one that has it.</p>
${without(needing)}
${
  m.here
    ? ""
    : html`<p class="what" id="machine-may">May run</p>
${hosts ? html`<p class="quiet">Every project, as it hosts your standby: that one hears them all.</p>` : html`<div role="group" aria-labelledby="machine-may">${choosing(m.projects, repositories)}</div>`}
<p class="quiet">It receives the whole repository of each job it runs. One not ticked, or new, is never sent to it. What runs there now goes on.</p>
${
  m.mayPush === true
    ? html`<p class="quiet">But it may push: what it pushes runs on this machine, and can read every project here. This doesn't hold that back.</p>`
    : ""
}`
}
<p class="do"><button class="b solid" name="save" aria-disabled="true">Save</button> ${cancel("Cancel")}</p>`;
}

/** To have the standby take the new pushes now, or to take them back. */
function lendButton(router: RouterView, asked: RouterAsked, isAsked: boolean): Html | "" {
  if (asked.pauses !== true || isAsked) return "";
  if (router.standby?.lent !== null)
    return html`<button type="button" class="b solid" data-machines="take-back">Take them back</button>`;
  if (whyNotLent(router) !== undefined) return "";
  return html`<a class="b" href="${route(ROUTER, { do: HAND_OVER })}">Hand over now…</a>`;
}

/** Whether that was pressed, and the page asks for sure: also when it can't be any more, which it says then. */
function asksToLend(router: RouterView, asked: RouterAsked): boolean {
  const { pauses, change } = asked;
  if (pauses !== true || change !== HAND_OVER || isOfMachine(asked)) return false;
  return router.standby?.lent === null;
}

/** What comes of handing the new pushes over, before it is done. */
function lendPanel({ missing }: RouterView, on: string, name: string): Html {
  const left = missing.filter(({ why }) => why !== WATCHES_NONE).map(({ project }) => project);
  return html`<form class="panel" data-machines="lend" aria-labelledby="lend-title"><h2 id="lend-title" data-first tabindex="-1">Hand over now?</h2>
<p>${on} takes your new pushes from now on, though ${name} is awake, until you take them back. What runs here goes on to its end. Good for trying it without closing the lid.</p>
<p class="quiet">A job that only your own machines can run waits until then${
    left.length === 0 ? "" : `, and so do the pushes of ${listed(left)}`
  }. What a pre-push hook or a terminal here starts still runs here.</p>
<p class="do"><button class="b solid" name="lend">Hand over</button> <a class="b" href="${route(ROUTER)}">Cancel</a></p></form>`;
}
const HAND_OVER = "hand-over";
// Not a machine's `pause`: with that machine gone, its question isn't this one.
const PAUSE = "pause-standby";

/**
 * What pauses the standby, which asks first, or has it take over again: only on this router's own page. One that routes for good
 * is paused by nobody: who does is chosen. Nor is one that is being removed or changed over, which rests for that.
 */
function pauseButton(router: RouterView, asked: RouterAsked, isAsked: boolean): Html | "" {
  if (asked.pauses !== true || isAsked || isResting(asked)) return "";
  return router.standby?.paused === true
    ? html`<button type="button" class="b" data-machines="resume-standby">Resume</button>`
    : html`<a class="b" href="${route(ROUTER, { do: PAUSE })}">Pause…</a>`;
}

/** Whether that was pressed, and the page asks for sure. One that is paused already isn't asked about. */
const asksToPause = (router: RouterView, asked: RouterAsked): boolean =>
  asked.pauses === true && asked.change === PAUSE && !isResting(asked) && router.standby?.paused === false;

/** What comes of pausing it, before it is done. */
function pausePanel({ lent, machine }: StandbyView, on: string, name: string): Html {
  const back = lent === null ? "" : ` Your new pushes are ${name}'s again first.`;
  return html`<form class="panel" data-machines="pause-standby" aria-labelledby="pause-title"><h2 id="pause-title" data-first tabindex="-1">Pause ${on}?</h2>
<p>While ${name} is away, your pushes wait for it.${back} What ${on} began goes on to its end, and comes here. It stays set up${machine === null ? ", with its keys" : ""}, until you resume it.</p>
<p class="do"><button class="b solid" name="pause">Pause it</button> <a class="b" href="${route(ROUTER)}">Cancel</a></p></form>`;
}

/** This router's standby: how it is, whose pushes it hears and whose it doesn't, and what it did last. Nothing, with none. */
function standbyPart(view: MachinesView, asked: RouterAsked, now: number, clock: Clock): Html {
  const { router, back } = asked;
  const name = view.machines.find((m) => m.here)?.name ?? THIS;
  if (router?.standby == null) return html`<section data-part="standby" hidden></section>`;
  const { standby, hears, missing } = router;
  const { address, heard, tokenEnds, prepared, brings } = standby;
  const its = lsStandby(standby, router.takes, 0, name);
  const stood = stoodText(standby.stood, now);
  const at = address === null ? "" : `, at ${new URL(address).host}`;
  const did = back === undefined ? [] : backInOrder(back.jobs);
  const bad = did.filter((job) => job.state !== "passed").length;
  const rows: [string, Part[]][] = [
    ["Hears", hears.length === 0 ? [] : [listed(hears.map(({ project }) => project))]],
    ["Doesn't hear", missing.map(({ project, why }) => html`${project}: ${quoted(why)}`)],
    [
      "Stood in last",
      back === undefined || did.length === 0
        ? []
        : [
            html`${clock(back.since)} to ${clock(back.at)}: <a href="${route("/")}">${plural(did.length, "job")}</a>, ${bad === 0 ? "all passed" : `${bad} of them didn't pass`}`,
          ],
    ],
    ["This month", stood === undefined ? [] : [`It stood in for ${stood}`]],
    ["Its starter answered", heard === null ? [] : [`${ago(now - heard)} ago${at}`]],
    ...placeRows(
      router,
      asked.changing !== undefined && isFree(asked),
      asked.cloudflare,
      isOfMachine(asked) ? undefined : asked.change,
    ),
    [
      "Its GitHub token",
      tokenEnds === null || tokenEnds - now >= TOKEN_SOON_MS
        ? []
        : [quoted(tokenText(tokenEnds - now, standby.machine))],
    ],
  ];
  // With a token that hears nothing any more it isn't over by itself, and that is what there is to say.
  const isBringing = brings && its.why === null && hears.length > 0;
  const isFine = its.is === "ready" && its.lent === null && hears.length > 0 && !isBringing;
  const isAsked = asksToLend(router, asked);
  const rests = asksToPause(router, asked);
  const whyNot = isAsked ? whyNotLent(router) : undefined;
  // What is on Cloudflare is nothing of one on a machine.
  const theirs = standby.machine === null ? asked.cloudflare : undefined;
  const isMine = standby.machine !== null && asked.changing !== undefined;
  const isRouter = routesThere(router, view);
  const buttons = [
    // Where that one routes for good, who does is chosen above.
    ...(isRouter ? [] : [lendButton(router, asked, isAsked), pauseButton(router, asked, rests)]),
    ...(theirs === undefined ? [] : buttonsThere(theirs, isOfMachine(asked) ? {} : asked)),
    ...(isMine ? buttonsOf(isOfMachine(asked) ? undefined : asked.change, asked.cloudflare !== undefined) : []),
  ].filter((one) => one !== "");
  return html`<section class="routing standby" data-part="standby" aria-labelledby="standby-title"><div class="bar"><h2 id="standby-title">${its.on ?? "Standby"} <span>${[
    isRouter ? "your router" : its.on === null ? "" : "your standby",
    isFine ? `ready with Towerline ${prepared?.version}` : "",
  ]
    .filter((text) => text !== "")
    .join(
      ", ",
    )}</span></h2>${buttons.length === 0 ? "" : html`<span class="right">${buttons.map((one, i) => html`${i === 0 ? "" : " "}${one}`)}</span>`}</div>${
    isFine
      ? ""
      : html`<p class="is">${isBringing ? html`<b>What it did comes here,</b> as it does now and then. New pushes run on ${name} for these few minutes.` : standbyWords(its, now, hears.length === 0)}</p>`
  }${isAsked ? lendPanel(router, its.on ?? "The standby", name) : ""}${
    rests && !isRouter ? pausePanel(standby, its.on ?? "the standby", name) : ""
  }<p class="said${whyNot === undefined ? "" : " refused"}" id="lend-said"${whyNot === undefined ? "" : html` data-own`} role="status">${
    whyNot === undefined ? "" : quoted(`${capital(whyNot)}.`)
  }</p><dl>${rows
    .filter(([, values]) => values.length > 0)
    .map(
      ([name, values]) => html`<dt>${name}</dt>${values.map((value) => html`<dd>${value}</dd>`)}`,
    )}</dl>${theirs === undefined || !isFree(asked) ? "" : olderThere(theirs, VERSION)}</section>`;
}

/** How a standby is, as its part of the page says it. */
function standbyWords(its: LsStandby, now: number, isDeaf: boolean): Part {
  const { of = THIS, takes, paused, lent, is, since, why } = its;
  const because = quoted(why === null ? "" : `${why}.`);
  const rests = paused ? " It is paused, and takes over no more." : "";
  // Whether it heard of the pause isn't known then.
  const kept = paused ? " It is paused here, and its starter is told once it answers." : "";
  const meanwhile = lent !== null && takes ? ` New pushes run on ${of} until it does.` : "";
  if (is === "silent") return html`<b class="bad">Its starter doesn't answer:</b> ${because}${kept}${meanwhile}`;
  if (is === "there") {
    const there = span(now - (since ?? now));
    const back = lent === null ? "" : ` ${of} takes your pushes back by itself when that lasts for 10 minutes.`;
    if (why !== null)
      return html`<b class="bad">It is there for ${there}, and doesn't work:</b> ${because}${rests}${back}`;
    if (lent !== null) {
      const does = jobsThere(its.jobs);
      return html`<b>It has your new pushes</b> for ${lentFor(now - lent)}, as you asked${does === undefined ? "" : `: ${does}`}.`;
    }
    return takes
      ? html`<b>It ends what it began.</b> It is there for ${there}. New pushes are ${of}'s.${rests}`
      : html`<b>It has your pushes</b>, for ${there}. ${of} takes them back in a minute, with all that it did.${rests}`;
  }
  if (is === "paused") return html`<b>Paused.</b> Pushes wait for ${of} while it is away.`;
  if (is === "preparing") return html`<b>Not ready yet.</b> Its starter prepares it.`;
  if (is === "broken") return html`<b class="bad">It can't start.</b> ${because}`;
  if (lent !== null) return html`<b>It gets your new pushes</b> in a moment, as you asked.`;
  return isDeaf ? html`<b class="bad">It hears no push,</b> so it takes over nothing.` : html`<b>Ready.</b>`;
}

/** The clouds that jobs can go to: how each is, how many of its jobs run, and where its key is; and the one being edited. */
function cloudsPart(
  view: MachinesView,
  ls: Pick<LsView, "targets">,
  now: number,
  clock: Clock,
  { clouds, edits = false, keys, cloud, change }: RouterAsked,
): Html {
  const router = view.machines.find((m) => m.role.router);
  const edited = edits && clouds !== undefined && !("wrong" in clouds) && CLOUD_NAMES.includes(cloud ?? "");
  const saved = keys?.keys.find((key) => key.name === cloud)?.saved;
  const over = clouds !== undefined && "config" in clouds ? clouds.config.targetsOver : null;
  const table = () => {
    if (clouds === undefined) return "";
    if ("wrong" in clouds) return html`<p class="bad">${quoted(clouds.wrong)}.</p>`;
    const { config, known } = clouds;
    const cell = (value: Part) => (value === undefined ? html`<td class="none">-</td>` : html`<td>${value}</td>`);
    const row = (name: string) => {
      const its = known.find((t) => t.name === name);
      const on = config.targets.value.includes(name);
      const running = ls.targets.find((t) => t.name === name)?.running.length ?? 0;
      const key = keys?.keys.find((one) => one.name === name);
      const turn =
        over !== null
          ? ""
          : on
            ? html` <a class="act" href="${route(ROUTER, { cloud: name, do: "off" })}" aria-label="Turn off ${targetName(name)}">Turn off</a>`
            : html` <button type="button" class="act" data-on="${name}" aria-label="Turn on ${targetName(name)}">Turn on</button>`;
      const acts = edits
        ? html`<td class="acts"><a class="act" href="${route(ROUTER, { cloud: name })}" aria-label="Edit ${targetName(name)}">Edit</a>${turn}</td>`
        : "";
      return html`<tr${its === undefined ? html` class="quiet"` : ""}><td><span aria-hidden="true" class="${its === undefined ? "mark" : `dot ${targetClass(name)}`}"></span><b>${targetName(name)}</b></td><td>${cloudStatus(on, over !== null, its, running, now)}</td>${cell(its === undefined && running === 0 ? undefined : running)}${cell(its?.room)}${cell(cloudKey(name, its, key))}${acts}</tr>${
        edited && name === cloud
          ? html`<tr class="ask choose" data-key="${name} edit"><td colspan="6"><fieldset>${editPart(name, { config, its, on: on && over === null, key, change, running, clock, keychain: keys?.kept === "keychain" })}
<p class="said" id="cloud-said" role="status"></p></fieldset></td></tr>`
          : ""
      }`;
    };
    return html`<div class="scroll"><table class="rows clouds"><thead><tr><th scope="col">Cloud</th><th scope="col">Status</th><th scope="col">In use</th><th scope="col">At most</th><th scope="col">Key</th>${
      edits ? html`<th scope="col"><span class="sr">Change</span></th>` : ""
    }</tr></thead><tbody>${CLOUD_NAMES.map(row)}</tbody></table></div>`;
  };
  // A cloud being edited, the list is a form whose fields stay while they are changed: what it is of is in `data-from`.
  const list = edited
    ? html`<form data-part="clouds" data-cloud="${cloud}" data-from="${[cloud, change, saved?.at].join(" ")}">${table()}</form>`
    : html`<div data-part="clouds">${table()}</div>`;
  return html`<section class="routing" aria-labelledby="clouds-title"><h2 id="clouds-title">Your clouds</h2>
<p class="said" id="clouds-said" role="status"></p>
${list}
<p class="quiet">${router?.here === false ? `For the queue of this machine: the router has its own. ` : ""}${
    over === null ? "" : html`The agent was started with <code>${over}</code>, which says which ones are on. `
  }The variable that a key is in, when it isn't saved here, is named in <a href="${route("/settings")}">Settings</a>.</p></section>`;
}

/** What the panel of a cloud is made of. */
interface Edited {
  config: Clouds["config"];
  its: KnownTarget | undefined;
  /** Whether it is on, and this page may turn it off. */
  on: boolean;
  key: KeyView | undefined;
  change: string | undefined;
  running: number;
  clock: Clock;
  keychain: boolean;
}

/** The panel under a cloud's row: all that can be changed of it, with one Save; or what is asked before one of the rest. */
function editPart(name: string, edited: Edited): Html {
  const { its, on, key, change, running, keychain } = edited;
  const cloud = targetName(name);
  const back = route(ROUTER, { cloud: name });
  if (change === "off" && on) {
    const [end, now] = running === 1 ? ["let it end", "end it now"] : ["let them end", "end them now"];
    return html`<legend>Turn ${cloud} off?</legend>
<p data-first tabindex="-1">No new job goes there.${running === 0 ? "" : ` ${plural(running, "job runs", "jobs run")} there now.`}${key?.saved == null ? "" : " The key stays saved, for when you turn it on again."}</p>
<p class="do">${
      running === 0
        ? html`<button class="b solid" name="off">Turn off</button>`
        : html`<button class="b solid" name="off">Turn off, ${end}</button> <button class="b red" name="end">Turn off, ${now}</button>`
    } <a class="b" href="${route(ROUTER)}">Cancel</a></p>`;
  }
  const where = keychain ? `this machine's Keychain` : `a file of this machine that only you can read`;
  if (change === "remove" && key?.saved != null) {
    return html`<legend>Edit ${cloud}</legend>
${removeKey(key, { running, back })}`;
  }
  // What is missing for it to run jobs is asked for first.
  const wantsKey =
    key !== undefined && (change === "replace" || (key.saved === null && its?.unavailable !== undefined));
  return html`<legend>Edit ${cloud}</legend>
${cloudFields(name, edited, !wantsKey)}
${
  key === undefined
    ? name === GITHUB
      ? html`<p class="quiet">Its token is in <code>GH_TOKEN</code> or <code>GITHUB_TOKEN</code>, else it is the sign-in of <code>gh</code>.</p>`
      : ""
    : keyPart(key, { replaces: change === "replace", isFirst: wantsKey, clock: edited.clock, where })
}
<p class="do"><button class="b solid" name="save" aria-disabled="true">Save</button> <a class="b" href="${change === "replace" ? back : route(ROUTER)}">Cancel</a></p>`;
}

/** How many jobs run on a cloud at most, and the size of its machines where there are some to choose from. */
function cloudFields(name: string, { config, its }: Edited, isFirst: boolean): Html {
  const [most, size] = [config.most[name]?.value ?? null, config.size[name]?.value ?? null];
  const plan = name === GITHUB ? GITHUB_ROOM : its?.plan;
  const [own, ...others] = its?.sizes ?? [];
  const choices = [
    // Its provider's own is what there is with none chosen; and one chosen may be the same, now.
    ["", own === undefined || size === own ? `${targetName(name)}'s own` : sizeText(own)],
    ...others.map((one) => [one, sizeText(one)]),
    ...(size === null || others.includes(size)
      ? []
      : [[size, `${sizeText(size)}${own === undefined || size === own ? "" : ", which its plan hasn't"}`]]),
  ] as [string, string][];
  return html`<div class="fields"><p><label for="cloud-most">At most, at once</label><input id="cloud-most" name="most" class="name" type="text" value="${most ?? ""}" placeholder="${plan ?? ""}" inputmode="numeric" pattern="[1-9][0-9]{0,2}|1000" title="A whole number, 1 to 1000, or nothing" autocomplete="off" aria-describedby="cloud-most-what cloud-said"${isFirst ? html` data-first` : ""}></p>${
    choices.length === 1
      ? ""
      : html`<p><label for="cloud-size">Size of a box</label><select id="cloud-size" name="size" class="name" aria-describedby="cloud-said">${choices.map(
          ([value, words]) =>
            html`<option value="${value}"${value === (size ?? "") ? html` selected` : ""}>${words}</option>`,
        )}</select></p>`
  }</div>
<p class="quiet" id="cloud-most-what">With no number: ${
    name === GITHUB
      ? `${GITHUB_ROOM}, as many as GitHub Free runs.`
      : `as many as its plan runs${plan === undefined ? "" : `, ${plan} now`}.`
  }</p>`;
}

/**
 * A cloud's API key, in its panel: the field that one is pasted in, or the one saved with what is done with it. No more of
 * it than its end is ever here. The field isn't a password's (its letters are hidden by the page's style), so that no
 * browser offers to keep what is in it.
 */
function keyPart(
  { name, variable, set, saved, on, unavailable }: KeyView,
  { replaces, isFirst, clock, where }: { replaces: boolean; isFirst: boolean; clock: Clock; where: string },
): Html {
  const cloud = targetName(name);
  if (saved === null || replaces) {
    const now =
      saved !== null
        ? html`It takes the place of the key${endsIn(saved)}, once a job could run with it.`
        : html`A job must be able to run with it, or it isn't saved.${set ? html` It is used instead of the one in <code>${variable}</code>.` : ""}`;
    return html`<label for="cloud-key">${cloud} key</label>
<p class="do key"><input id="cloud-key" name="key" class="name secret" type="text" placeholder="Paste it here" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" aria-describedby="key-what cloud-said"${isFirst ? html` data-first` : ""}></p>
<p class="quiet" id="key-what">${now} It is kept in ${where}, and this page never shows more than its last 4 characters.</p>`;
  }
  const at = saved.at === null ? "" : `Saved ${clock(saved.at)}, in ${where}.`;
  const how =
    saved.why !== undefined
      ? html`<b class="bad">It can't be read:</b> ${quoted(saved.why)}.`
      : on && unavailable === undefined
        ? html`<b><span aria-hidden="true">✓ </span>Works.</b> ${at}`
        : on
          ? at
          : `${at} It is used once ${cloud} is on.`;
  return html`<p class="its-key" tabindex="-1"><b>Key</b> <span class="ends">${
    saved.ends === null ? "" : html`<span class="sr">ends in </span><span aria-hidden="true">•••• </span>${saved.ends}`
  }</span> <span>${how}</span></p>
<p class="its-acts"><button type="button" class="act" name="test">Test</button> <a class="act" href="${route(ROUTER, { cloud: name, do: "replace" })}">Replace</a> <a class="act" href="${route(ROUTER, { cloud: name, do: "remove" })}">Remove</a></p>`;
}

const endsIn = (saved: KeyView["saved"]): Part => (saved?.ends == null ? "" : html` that ends in ${saved.ends}`);

/** Whether to remove a cloud's saved key, with what comes of it: not while jobs run with it. */
function removeKey(
  { name, variable, set, saved }: KeyView,
  { running, back }: { running: number; back: string },
): Html {
  const cloud = targetName(name);
  return html`<p data-first tabindex="-1"><b>Remove the ${cloud} key${endsIn(saved)}?</b> ${
    set
      ? html`Jobs there then use the one in <code>${variable}</code>.`
      : `Then no job runs there, unless its CLI is signed in on this machine.`
  } The key itself goes on working until you end it at ${cloud}.</p>
${
  running === 0
    ? ""
    : html`<p class="stays">${plural(running, "job runs", "jobs run")} there now with it: it can be removed once ${running === 1 ? "that one ends" : "they end"}.</p>`
}
<p class="do">${running === 0 ? html`<button class="b red" name="remove">Remove it</button> ` : ""}<a class="b" href="${back}">Keep it</a></p>`;
}

/** How a cloud is, for its row: as the agent has it, else what becomes of it once that restarts. */
function cloudStatus(on: boolean, over: boolean, its: KnownTarget | undefined, running: number, now: number): Part {
  if (its === undefined) {
    if (on && !over) return "On once the agent restarts";
    return running === 0 ? "Off" : "Off. What runs there goes on to its end";
  }
  const last = on || over ? "" : ". Off once the agent restarts";
  if (its.unavailable !== undefined)
    return html`<b class="bad">Can't run jobs now:</b> ${quoted(its.unavailable)}${last}`;
  const full = its.full ?? [];
  if (full.length === 0) return `Ready${last}`;
  return [full.map((one) => [quoted(capital(fullText(one, now))), ". "]), last === "" ? "" : last.slice(2)];
}

/** Where a cloud's key is: the end of one saved here, or a variable's name; never what is in it. */
function cloudKey(name: string, its: KnownTarget | undefined, key: KeyView | undefined): Part {
  const saved = key?.saved ?? its?.key?.saved ?? null;
  if (saved !== null)
    return saved.ends === null
      ? "Saved here"
      : html`<span class="sr">Saved here, ends in </span><span aria-hidden="true">•••• </span>${saved.ends}`;
  if (its === undefined) return undefined;
  if (its.key === undefined)
    return name === GITHUB
      ? html`<code>GH_TOKEN</code> or <code>GITHUB_TOKEN</code>, else the sign-in of <code>gh</code>`
      : undefined;
  return its.key.set ? html`In <code>${its.key.variable}</code>` : "Its CLI's own sign-in";
}

/** What a machine may run, as the page says it. */
function mayRunWords({ projects }: Pick<MachineView, "projects">): string {
  if (projects === null) return "Every project";
  return projects.length === 0 ? "Nothing yet" : mayRunText(projects);
}

/** Every project, or only those ticked of the repositories jobs ran of here, with those it may run already. */
function choosing(projects: readonly string[] | null, repositories: readonly string[]): Html {
  // A path from a folder is the address of no job any more: they have the whole one, which is here too.
  const all = eachOnce([...(projects ?? []), ...repositories]).filter((repo) => !isRelativePath(repo));
  // In the order they ran, as they were: one ticked doesn't move.
  const order = (repo: string) => {
    const at = repositories.findIndex((one) => sameRepository(one, repo));
    return at < 0 ? repositories.length : at;
  };
  const list = all.toSorted((a, b) => order(a) - order(b));
  const names = repositoryNames(list);
  const ticked = (repo: string) => projects?.some((one) => sameRepository(one, repo)) === true;
  const checked = (is: boolean) => (is ? html` checked` : "");
  return html`<div class="pick"><label><input type="radio" name="may" value="all"${checked(projects === null)}> <span><b>Every project</b>, new ones too</span></label>
<label><input type="radio" name="may" value="only"${checked(projects !== null)}> <b>Only these</b></label>
${
  list.length === 0
    ? html`<p class="quiet">None is known yet: one shows here once a job of it ran on this machine.</p>`
    : html`<div class="list" role="group" aria-label="Projects">${list.map(
        (repo, i) =>
          html`<label><input type="checkbox" name="only" value="${repo}"${checked(ticked(repo))}> <b>${names[i]}</b> <span class="sub">${shownRepository(repo)}</span></label>`,
      )}</div>`
}</div>`;
}

/** The waiting jobs that could run nowhere without labels of the machine being labelled: a line for each set of them. */
function without(needing: readonly NeedsLabels[]): Html[] {
  const bySet = Map.groupBy(needing, ({ labels }) => labels.join(" "));
  return [...bySet.values()].map((jobs) => {
    const labels = (jobs[0] as NeedsLabels).labels.map((label, i) => html`${i === 0 ? "" : " or "}<b>${label}</b>`);
    // One job of several commits waits once for each: it is named once.
    const names = [...new Set(jobs.map(title))].map((name, i) => html`${i === 0 ? "" : ", "}<b>${name}</b>`);
    return html`<p class="stays">Without ${labels}, ${names}, which ${names.length === 1 ? "waits" : "wait"}, could run nowhere.</p>`;
  });
}

/** The machine being added: the code to run there, the one that asks by name, or the one that joined. */
function joinPanel(
  id: string,
  joining: Joining,
  view: MachinesView,
  repositories: readonly string[],
  now: number,
): Html {
  const { name, open, asking, taken, until } = joining;
  const part = (body: Part, done = false) =>
    html`<div class="panel${done ? " done" : ""}" data-part="join" aria-live="polite">${body}</div>`;
  // Before the machine joins, what it may run comes first, and is kept as it is chosen.
  const chosen = (body: Html) =>
    html`<div class="panel"><form class="choose" data-part="may" data-machines="adding" data-id="${id}"><fieldset><legend>What may it run?</legend>${choosing(
      joining.projects ?? null,
      repositories,
    )}</fieldset></form><p class="said" id="may-said" role="status">${joining.projects?.length === 0 ? "With none ticked, it runs nothing." : ""}</p>${body}</div>`;
  if (name !== null) {
    const m = view.machines.find((one) => one.name === name);
    const is =
      m?.connected === true && m.system !== null
        ? `${systemName(m.system)} ${m.arch}, ${plural(m.slots ?? 0, "slot")}. ${m.projects?.length === 0 ? "It runs no job until you say what it may run, in the list below." : "It can take jobs now."}`
        : html`Its agent isn't connected yet: run <code>towerline agent install</code> there (on a phone, <code>towerline agent</code>, left open).`;
    return part(
      html`<p><b>${name} joined.</b> ${is}</p><a class="act" href="${route(ROUTER, { machine: name })}" aria-label="Edit ${name}">Edit</a>`,
      true,
    );
  }
  if (taken === true)
    return part(html`<p><b>It said yes, and is joining.</b> The code above opens nothing any more.</p>`, true);
  if (asking?.state === "right" && asking.number !== undefined) {
    return part(html`<p class="big">${RIGHT(asking.number)}</p><p>Now say yes on the new machine.</p>`, true);
  }
  if (asking !== undefined) {
    return chosen(html`<form class="asks" data-part="join" data-machines="number" data-id="${id}" data-n="${asking.n}" aria-labelledby="asks-title"><h2 id="asks-title">A machine asks to join</h2>
<dl><div><dt>Calls itself</dt><dd>“${asking.name}”</dd></div><div><dt>System</dt><dd>${systemName(
      asking.system,
    )} ${asking.arch}</dd></div><div><dt>Address</dt><dd>${asking.from}</dd></div></dl>
<label for="number">Type the number it shows</label><div class="num"><input id="number" name="number" inputmode="numeric" autocomplete="off" placeholder="000 000" maxlength="9" required aria-describedby="number-said"><button class="b solid" name="check">Check</button><button class="b" name="refuse" formnovalidate>Refuse</button></div>
<p class="said" id="number-said" role="status"></p>
<p class="quiet">Do it only for a machine in front of you now. It will read the code of the jobs it runs. This ends in ${duration(
      Math.max(0, asking.until - now),
    )}.</p></form>`);
  }
  if (until === undefined) {
    return part(
      html`<p><b>This code is no longer good:</b> it was used, or is older than 15 minutes. <button type="button" class="act" data-machines="add">Add a machine</button></p>`,
    );
  }
  return chosen(html`<div data-part="join" aria-live="polite"><h2>On the other machine, install Towerline ${view.machines.find((m) => m.here)?.version ?? ""} and run</h2>
<div class="cmd" id="join-code" data-id="${id}"><pre>…</pre><button type="button" class="b copy" data-copy>Copy</button></div>
${
  open
    ? namesToJoin(joining).map(
        ({ where, name }) =>
          html`<p class="or"><b>Or, ${where}, with no code:</b> <code>towerline join ${name}</code></p>`,
      )
    : html`<p class="or quiet">No machine may join by name now (it works while this page is seen, for three machines at most). The code still works.</p>`
}
<p class="quiet" id="join-listening" hidden></p>
<p class="holding"><span class="pulse" aria-hidden="true"></span><b>Waiting for it…</b> <span class="quiet">The code works once, for ${duration(
    Math.max(0, until - now),
  )} more.</span></p>
<p class="quiet">It connects over Tailscale or your home network, whichever it can reach. If you will push from it too, run <code>towerline machines add --may-push</code> in a terminal instead.</p></div>`);
}

/** How many of this machine's slots are in use: with none, what still runs from when it had some. */
function slotsUsed(used: number, slots: number): string {
  if (slots > 0) return `${used} of ${plural(slots, "slot")} in use now`;
  return used === 0 ? "Nothing runs here" : "What ran here goes on to its end";
}

/** The settings, when `config.json` can't be followed: why, and nothing to change. */
export function wrongSettingsPage(why: string): Html {
  return html`<div class="bar top"><h1 tabindex="-1">Settings</h1></div>
<p class="empty">${quoted(why)}. Nothing can be changed here until the file is right, and the next agent won't start on it.</p>`;
}
