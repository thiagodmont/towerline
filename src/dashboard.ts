import { timingSafeEqual } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { byClick } from "./again.ts";
import type { MachineChanged, Paused } from "./agent.ts";
import type { CommitHere } from "./api.ts";
import type { RouterView } from "./beats.ts";
import type { OnPage } from "./cloudflare/onpage.ts";
import { isId } from "./cloudflare/wrangler.ts";
import { SET_UP, setUpPage } from "./cloudflarepage.ts";
import { type CloudChange, MOST, SIZE } from "./clouds.ts";
import { changeStatus } from "./config.ts";
import type { ConfigChanged, ConfigView } from "./configure.ts";
import { asks, choicesOf, type Made, pushOf, withPulls } from "./filter.ts";
import {
  ended,
  historyView,
  key,
  meanwhile,
  parseStretch,
  percentile,
  ranMs,
  readSince,
  stateOf,
  statsView,
  USUAL_MS,
  usualTimes,
} from "./history.ts";
import type { Clock } from "./html.ts";
import { keyOf } from "./jobs.ts";
import { labelsProblem } from "./labels.ts";
import { placeJobs, waitingSteps } from "./lanes.ts";
import type { MachineChange, MachinesView } from "./machines.ts";
import { FINAL, type Job } from "./model.ts";
import type { Adding, Joining, NetworkStatus, PushedThere } from "./network.ts";
import {
  type Again,
  type Clouds,
  type JobTimes,
  type NeedsLabels,
  noPushedPage,
  noRunPage,
  type PushedView,
  performancePage,
  pushedPage,
  queuePage,
  routerPage,
  runPage,
  runsPage,
  STATE_CHOICES,
  settingsPage,
  signalsPage,
  wrongSettingsPage,
} from "./pages.ts";
import { asJob, type PushedJob } from "./pushed.ts";
import type { Queue } from "./queue.ts";
import { CLOUD_NAMES, type KnownTarget, LOCAL } from "./routing.ts";
import { KEY_NAMES, type KeysHere, keyProblem } from "./savedkeys.ts";
import { signalsView } from "./signals.ts";
import { parseChange, type StandbyChanges } from "./standbychanges.ts";
import { type BackJobs, LOG_GONE, type LsView, NO_LOG, pushedShown, statusView } from "./views.ts";
import { isToCome } from "./wait.ts";
import app from "./web/app.js" with { type: "text" };
import archivo from "./web/fonts/archivo.woff2" with { type: "file" };
import fontsLicence from "./web/fonts/OFL.txt" with { type: "text" };
import overpassMono from "./web/fonts/overpass-mono.woff2" with { type: "file" };
import icon from "./web/icon.svg" with { type: "text" };
import indexPage from "./web/index.html" with { type: "text" };
import style from "./web/style.css" with { type: "text" };

/*
 * The dashboard: pages of what the agent keeps, served on 127.0.0.1 only, behind a key (docs/plan/interfaces.md › The
 * dashboard). The agent starts it when it is first asked for (`POST /v1/dashboard`, on its socket), so an agent nobody
 * opens it for listens on no port. It only reads, but for this machine's settings (`POST /api/settings`), the machines
 * that may connect to it (`POST /api/machines/…`: add one, type the number of one that asks by name, edit, pause,
 * remove), its standby there, which it pauses, and sets up, changes and deletes on Cloudflare (`POST /api/cloudflare/…`) or on one of
 * those machines (`POST /api/standby/…`), its
 * clouds' API keys (`POST /api/keys/…`: save, test, remove; none is ever given back), and a job that didn't pass, which it runs
 * again (`POST /api/runs/<id>/again`): each with its key and from its own page. With the key, one can do what `towerline
 * machines` and `towerline router` do, but give a machine the permission to push; and start again what ran here already, for the
 * same commit, never a command of one's own.
 */

/** What the dashboard reads: the agent's queue, what runs and waits as `ls` says it, and where logs are. */
export interface DashboardSource {
  queue: Pick<Queue, "get" | "list" | "history">;
  /** What runs and waits now, with each job's usual time and when a waiting one starts (`ls --json`). */
  ls(now: number): LsView;
  /** This machine's settings, and the agent's targets. Throws when `config.json` is wrong. */
  settings(): { config: ConfigView; targets: readonly KnownTarget[]; network?: NetworkStatus };
  /** Every machine that shares this queue. */
  machines(): MachinesView;
  /** Whose what is pushed is, and how this machine's standby is (`towerline router`). */
  router?(): Promise<RouterView | undefined>;
  /** What that one did while this machine was away, for as long as it is shown. */
  back?(now: number): BackJobs | undefined;
  /** Changes the machines, or throws why it can't (`towerline machines`); none on a dashboard that only shows them. */
  changeMachines?: MachineChanges;
  /** The clouds' API keys that are saved here (`towerline keys`); none on a dashboard that only shows. */
  keys?: KeysHere;
  /** What was pushed from this machine to its router, as that one said it lately; none on one that may not push. */
  pushed?(): Promise<PushedThere | undefined>;
  /** One of those jobs, as its router tells it, or a part of its log: never another job of the router's (`ofPushed`). */
  ofPushed?(id: string, what: "log" | undefined, from: string): Promise<Response>;
  /** What there is of a commit here, as `rerun` asks it: which of its jobs its runs are still to queue. */
  commit?(commit: string): Pick<CommitHere, "runs">;
  /** Runs a job again, by its id, or throws why it can't (`towerline rerun`). */
  again?(id: string): Promise<void>;
  /** The standby on Cloudflare (`towerline router add cloudflare`); none where there can be no standby, or that only shows. */
  cloudflare?(): OnPage | undefined;
  /** What changes which standby there is (`towerline router add`, `use` and `remove`): none, as for that. */
  standby?(): Pick<StandbyChanges, "begin" | "seen" | "stop" | "view"> | undefined;
  /** Turns a cloud on or off, or changes its limit or its machines' size, or throws why it can't. */
  changeCloud?(name: string, change: CloudChange): Promise<Pick<ConfigChanged, "waiting">>;
  /** Changes `config.json` (`changeConfig`), or throws why it can't be. */
  configure(change: unknown): ConfigView | Promise<ConfigView>;
  /** The logs folder: a job's log is served only from there. */
  logs: string | undefined;
  now?: () => number;
  /** The time zone times are said in: the agent's own by default. */
  timeZone?: string;
}

/** What is asked of a machine: what isn't named stays. */
export interface MachineEdit extends Pick<MachineChange, "name" | "labels" | "most"> {
  only?: string[] | null;
}

/** What the Router page changes of the machines, as `towerline machines` does: never a machine that may push. */
export interface MachineChanges {
  /** A code for a machine to join with, waiting for one that asks by name too: `listening` says where, if only now. */
  add(): Promise<Adding & { listening?: string }>;
  /** How the add of this `id` is: asked for by the page while it waits, which keeps the by-name wait open. */
  joining(id: string): Joining;
  /** What was typed for the `n`th machine that asks: whether it is its number; null refuses it. */
  typed(id: string, n: number, number: string | null): boolean | undefined;
  /**
   * Changes what is said of a machine, this one too: its name, its labels, how many of its slots are used at most (all with
   * null), and the repositories whose jobs it may run (any with null). All that is asked, or nothing.
   */
  edit(name: string, change: MachineEdit): Promise<Pick<MachineChanged, "waiting">>;
  /** Has a machine rest, or not any more; `end`: the jobs that it has from here are ended too. */
  pause(name: string, paused: boolean, end: boolean): Promise<Pick<Paused, "waiting">>;
  remove(name: string): boolean;
  /** The repositories jobs ran of here, by their addresses, the latest first. */
  repositories(): string[];
  /** Limits the machine being added, joined or not, to these repositories. With none in the list, it runs nothing until one is. */
  limitAdding(id: string, only: string[] | null): void;
  /** Has its standby take over no more, or again (`towerline router pause`). */
  pauseStandby(paused: boolean): Promise<void>;
  /**
   * Lends the pushes to it though this machine is there, or takes them back (`towerline router hand-over`). `works`: for good, while
   * this machine runs what that one gives it. Throws when it can't.
   */
  lendPushes(on: boolean, works: boolean): Promise<void>;
  /** The waiting jobs that only the other machine called `name` could run, or only this one with none, for their labels. */
  needing(name?: string): NeedsLabels[];
  /** How many jobs of this queue the other machine called `name` runs now, whatever it was called as they started. */
  runningOn(name: string): number;
}

export interface Dashboard {
  port: number;
  /** Its address, at a page of it, with its key after `#`: the browser keeps the key, and never sends it in an address. */
  url(page?: string): string;
  /**
   * An address to open it at, with a ticket after `#` instead of the key: good once, for `TICKET_MS`, for the page to
   * get the key with (`GET /api/key`). The browser is started with it: the command line of a process can be read by
   * the machine's other users while it runs, and a ticket read there is soon used or old.
   */
  open(page?: string): string;
  stop(): Promise<void>;
}

/** A new key, or ticket: 32 random bytes, in hex. */
export function newKey(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
}

/** How long a ticket is good for. */
export const TICKET_MS = 60_000;

/**
 * The dashboard's key, and the tickets for it: each good once, for `TICKET_MS`. A used ticket given again means
 * someone else had it too: the key is replaced then, and the pages that have the old one must be opened again.
 */
export class Access {
  #key: string;
  readonly #tickets = new Map<string, { until: number; used: boolean }>();
  constructor(
    key: string = newKey(),
    readonly now: () => number = Date.now,
  ) {
    this.#key = key;
  }

  get key(): string {
    return this.#key;
  }

  /** A new ticket. */
  ticket(): string {
    const now = this.now();
    for (const [ticket, { until }] of this.#tickets) if (until < now) this.#tickets.delete(ticket);
    const ticket = newKey();
    this.#tickets.set(ticket, { until: now + TICKET_MS, used: false });
    return ticket;
  }

  /** Whether `ticket` is good: then it is used, and good no more. */
  claim(ticket: string): boolean {
    const found = this.#tickets.get(ticket);
    if (found === undefined || found.until < this.now()) return false;
    if (found.used) {
      this.#key = newKey();
      return false;
    }
    found.used = true;
    return true;
  }

  /** Whether a request carries the key (`Authorization: Bearer <key>`), compared in constant time. */
  keyed(req: Request): boolean {
    const given = /^Bearer ([0-9a-f]+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
    const [a, b] = [Buffer.from(given), Buffer.from(this.key)];
    return a.length === b.length && timingSafeEqual(a, b);
  }
}

/**
 * How long an answer may take, in seconds, before its connection is given up: over the minute that a job run again may
 * take to start (`startCommand`), what a router has to say something of a job pushed from here, and what a cloud has to say
 * whether it takes a key, and its target after. Bun's own is 10.
 */
const ANSWER_S = 180;

/** The pages that it can be opened at. */
export const PAGES = ["runs", "queue", "performance", "signals", "router", "settings"];
/** The page of this name, if there is one: `machines` is what the router's was called until 0.33.0. */
export const pageNamed = (name: string) => (name === "machines" ? "router" : PAGES.find((page) => page === name));
/** What an address says to open at this page: nothing for one that isn't there. */
function pageOf(name = ""): string {
  const page = pageNamed(name);
  return page === undefined ? "" : `&page=${page}`;
}

/** Starts the dashboard on 127.0.0.1, on `port` (any free one by default). */
export function startDashboard(source: DashboardSource, { port = 0, access = new Access() } = {}): Dashboard {
  // The port it got, once listening: a request comes only then.
  let at = port;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: ANSWER_S,
    fetch: (req): Promise<Response> => serve(req, source, access, at),
    error: () => text(500, "the dashboard failed"),
  });
  at = server.port as number;
  return {
    port: at,
    url: (page) => `http://127.0.0.1:${at}/#key=${access.key}${pageOf(page)}`,
    open: (page) => `http://127.0.0.1:${at}/#ticket=${access.ticket()}${pageOf(page)}`,
    stop: () => server.stop(true),
  };
}

/** The headers of every answer: nothing from elsewhere, no script but its own, never in a frame, nothing kept. */
const HEADERS = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "cross-origin-resource-policy": "same-origin",
  "cache-control": "no-store",
};

function text(status: number, body: string, type = "text/plain; charset=utf-8", extra: Record<string, string> = {}) {
  return new Response(body, { status, headers: { ...HEADERS, "content-type": type, ...extra } });
}

/** The page, as text: Bun's types take an HTML import for a bundle, but `type: "text"` gives its text. */
const index = indexPage as unknown as string;

const FILES: Record<string, [string, string]> = {
  "/": [index, "text/html; charset=utf-8"],
  "/app.js": [app, "text/javascript; charset=utf-8"],
  "/style.css": [style, "text/css; charset=utf-8"],
  "/icon.svg": [icon, "image/svg+xml; charset=utf-8"],
  "/fonts/OFL.txt": [fontsLicence, "text/plain; charset=utf-8"],
};

/** The page's fonts: files in the binary (beside this one, when it isn't built). */
const FONTS: Record<string, string> = {
  "/fonts/archivo.woff2": archivo,
  "/fonts/overpass-mono.woff2": overpassMono,
};

const RUN = /^\/api\/runs\/([^/]+)$/;
const MACHINE_CHANGE = /^\/api\/machines\/(add|edit|pause|remove|standby|joins\/[0-9a-f-]{36}(?:\/limit)?)$/;
const KEY_CHANGE = new RegExp(`^/api/keys/(${KEY_NAMES.join("|")})(?:/(test|remove))?$`);
const CLOUD_CHANGE = new RegExp(`^/api/clouds/(${CLOUD_NAMES.join("|")})$`);
const CLOUDFLARE_CHANGE =
  /^\/api\/cloudflare\/(look|token|cloud-key|forget|send|update|replace|remove-key|remove|stop|seen|close)$/;
const STANDBY_CHANGE = /^\/api\/standby\/(add|use|remove|stop|seen)$/;
const LOG = /^\/api\/runs\/([^/]+)\/log$/;
const AGAIN = /^\/api\/runs\/([^/]+)\/again$/;
const PUSHED = /^\/api\/pushed\/([A-Za-z0-9-]{1,64})(?:\/(log))?$/;

/** One request to the dashboard. Exported for its tests. */
export async function serve(req: Request, source: DashboardSource, access: Access, port: number): Promise<Response> {
  // Only for this address: a page of another site's name that resolves here (DNS rebinding) is refused.
  const host = req.headers.get("host");
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return text(403, "not this address");
  const url = new URL(req.url);
  const settings = url.pathname === "/api/settings";
  const machines = MACHINE_CHANGE.test(url.pathname);
  const again = AGAIN.exec(url.pathname)?.[1];
  const keys = KEY_CHANGE.test(url.pathname);
  const cloud = CLOUD_CHANGE.exec(url.pathname)?.[1];
  const cloudflare = CLOUDFLARE_CHANGE.exec(url.pathname)?.[1];
  const standby = STANDBY_CHANGE.exec(url.pathname)?.[1];
  // A change that is never a page: only a settings' address is both.
  const only = machines || keys || [cloud, cloudflare, standby, again].some((its) => its !== undefined);
  const changes = (settings || only) && req.method === "POST";
  if (req.method !== "GET" && req.method !== "HEAD" && !changes)
    return text(
      405,
      "the dashboard only reads, but for its settings, its machines, its clouds, its standby and a job run again",
      undefined,
      {
        allow: settings ? "GET, POST" : only ? "POST" : "GET",
      },
    );
  if (only && !changes) return text(405, "a change is a POST", undefined, { allow: "POST" });
  const file = FILES[url.pathname];
  if (file !== undefined) return text(200, file[0], file[1]);
  const font = FONTS[url.pathname];
  if (font !== undefined)
    return new Response(await Bun.file(font).bytes(), { headers: { ...HEADERS, "content-type": "font/woff2" } });
  if (!url.pathname.startsWith("/api/")) return text(404, "no such page");
  // A ticket, for the key: once.
  if (url.pathname === "/api/key") {
    const ticket = /^Ticket ([0-9a-f]+)$/.exec(req.headers.get("authorization") ?? "")?.[1];
    return ticket !== undefined && access.claim(ticket)
      ? text(200, access.key)
      : text(401, "this address was used already, or is older than a minute: open it again with `towerline dashboard`");
  }
  if (!access.keyed(req))
    return text(401, "this page's key is not the agent's: open it again with `towerline dashboard`");
  const now = (source.now ?? Date.now)();
  if (changes) {
    // From this page alone: a browser says whose page asks, and another's hasn't the key either.
    if (req.headers.get("origin") !== `http://${host}`) return text(403, "not from this page");
    if (again !== undefined) return runAgain(decoded(again), source);
    if (keys) return changeKey(url.pathname, await req.text(), source, req.signal);
    if (cloudflare !== undefined) return changeCloudflare(cloudflare, await req.text(), source, req.signal);
    if (standby !== undefined) return changeStandby(standby, await req.text(), source);
    if (cloud !== undefined) return changeCloud(cloud, await req.text(), source);
    return machines ? changeMachines(url.pathname, await req.text(), source) : change(await req.text(), source, now);
  }
  if (settings) return page(settingsOf(source, now));
  if (url.pathname === "/api/runs") return page(runs(url.searchParams, source, now, await source.pushed?.()));
  if (url.pathname === "/api/queue") return page(queue(url.searchParams, source, now));
  if (url.pathname === "/api/performance") return page(performance(url.searchParams, source, now));
  if (url.pathname === "/api/router") return page(routerOf(url.searchParams, source, now, await source.router?.()));
  if (url.pathname === "/api/signals") return page(signals(url.searchParams, source, now));
  const log = LOG.exec(url.pathname);
  if (log !== null) return logPart(source, decoded(log[1] as string), url.searchParams.get("from"));
  const pushed = PUSHED.exec(url.pathname);
  if (pushed !== null) {
    const [, id, what] = pushed as unknown as [string, string, "log" | undefined];
    return what === "log" ? pushedLog(source, id, url.searchParams.get("from")) : pushedRun(source, id, now);
  }
  const run = RUN.exec(url.pathname);
  if (run !== null) {
    const id = decoded(run[1] as string);
    const job = source.queue.get(id);
    return page(job === undefined ? noRunPage(id).text : runOf(job, source, now));
  }
  return text(404, "no such page");
}

/** A part of a path, decoded; as it is when it isn't a whole escape (then it names no job). */
function decoded(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

function page(body: string): Response {
  return text(200, body, "text/html; charset=utf-8");
}

/** A page's stretch (`since`: `24h`, `7d`…, else `fallback`) and project, as its query says them. */
function stretchOf(query: URLSearchParams, fallback: string): { since: string; ms: number; project?: string } {
  const asked = query.get("since") ?? fallback;
  const stretch = parseStretch(asked);
  const since = typeof stretch === "number" ? asked : fallback;
  return {
    since,
    ms: typeof stretch === "number" ? stretch : (parseStretch(fallback) as number),
    ...(query.get("project") ? { project: query.get("project") as string } : {}),
  };
}

/** Says times in the agent's time zone: "10:12", "10:12:04", and with its day when it isn't `now`'s, "17 Dec, 10:12". */
function clockOf(now: number, timeZone?: string): Clock {
  const zone = timeZone === undefined ? {} : { timeZone };
  const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", ...zone });
  const format = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", ...options, ...zone });
  const [short, long] = [format({}), format({ second: "2-digit" })];
  const today = day.format(now);
  return (ms, seconds = false) => {
    const on = day.format(ms);
    return `${on === today ? "" : `${on}, `}${(seconds ? long : short).format(ms)}`;
  };
}

function projectsOf(jobs: readonly Job[]): string[] {
  return [...new Set(jobs.map((job) => job.project))].sort();
}

/** Each queue's projects, in the order they first came: read from every job kept once, then told of new ones. */
const ORDERS = new WeakMap<DashboardSource["queue"], readonly string[]>();

/** Every project whose jobs are kept, the first to have one first: their colours, whatever a page shows (`jobs`). */
function projectOrder({ queue }: DashboardSource, jobs: readonly Job[]): readonly string[] {
  const known = ORDERS.get(queue) ?? queue.history(0).map((job) => job.project);
  const order = [...new Set([...known, ...jobs.map((job) => job.project)])];
  ORDERS.set(queue, order);
  return order;
}

/** The most ended jobs the runs page lists, in whole pushes: what a push says of its jobs is true of them all. */
const LISTED = 200;

/** The newest pushes of `jobs`, as many as have `LISTED` jobs at most, and how many to list: the newest alone can have more. */
function newestPushes(jobs: readonly Job[]): { pushes: ReadonlySet<string>; listed: number } {
  const counts = new Map<string, number>();
  for (const job of jobs) counts.set(pushOf(job), (counts.get(pushOf(job)) ?? 0) + 1);
  const pushes = new Set<string>();
  let listed = 0;
  for (const job of jobs.toSorted((a, b) => (b.endedAt as number) - (a.endedAt as number))) {
    const push = pushOf(job);
    if (pushes.has(push)) continue;
    const more = counts.get(push) as number;
    if (listed > 0 && listed + more > LISTED) break;
    pushes.add(push);
    listed += more;
  }
  return { pushes, listed: Math.min(listed, LISTED) };
}

function runs(query: URLSearchParams, source: DashboardSource, now: number, there?: PushedThere): string {
  const { ms, ...stretch } = stretchOf(query, "7d");
  // One state, or several with commas (`canceled,replaced`); any that isn't one is left out.
  const states = [
    ...new Set((query.get("state") ?? "").split(",").filter((s) => (STATE_CHOICES as readonly string[]).includes(s))),
  ];
  const given = (name: string) => query.get(name)?.trim() || undefined;
  const filter = {
    ...stretch,
    branch: given("branch"),
    pr: given("pr"),
    name: given("name"),
    state: states.length === 0 ? undefined : states.join(","),
  };
  const jobs = withPulls(source.queue.history(readSince(now, ms)));
  // Those to choose from: what runs and waits, and what ended in the stretch.
  const recent = jobs.filter((job) => job.endedAt === null || job.endedAt >= now - ms);
  const ls = source.ls(now);
  const back = source.back?.(now);
  // With the jobs to come, those pushed from here, and what its standby did: a name that only they have is a name too.
  const among = [...recent, ...ls.targets.flatMap((t) => t.toCome), ...madeThere(there), ...(back?.jobs ?? [])];
  const only = asks(filter, among);
  const done = recent.filter((job) => ended(job) && only(job));
  const counts: Record<string, number> = {};
  for (const job of done) counts[stateOf(job)] = (counts[stateOf(job)] ?? 0) + 1;
  const [first] = done;
  // One job's runs: then their times are said, against that job's alone before (others may have matched then).
  const one = first !== undefined && done.every((job) => key(job) === key(first));
  const ofOne = one ? (job: Job) => only(job) && key(job) === key(first) : only;
  const wanted = states.length === 0 ? {} : { states };
  const { pushes, listed } = newestPushes(
    states.length === 0 ? done : done.filter((job) => states.includes(stateOf(job))),
  );
  const live = <T extends Made>(of: readonly T[]) => withPulls(of, jobs).filter(only);
  return runsPage(
    {
      ls: {
        ...ls,
        targets: ls.targets.map((t) => ({
          ...t,
          running: live(t.running),
          queued: live(t.queued),
          toCome: live(t.toCome),
        })),
      },
      on: Object.fromEntries(ls.targets.map((t) => [t.name, t.running.length])),
      ...(there === undefined ? {} : { pushed: pushedOf(there, only, now) }),
      ...(back === undefined ? {} : { back: { ...back, jobs: withPulls(back.jobs, jobs).filter(only) } }),
      machines: source.machines().machines,
      history: {
        // Their times, over every run asked for; then the runs listed.
        ...historyView(jobs, now, { stretch: ms, limit: 0, only: ofOne }),
        jobs: historyView(jobs, now, {
          stretch: ms,
          limit: listed,
          only: (job) => only(job) && pushes.has(pushOf(job)),
          ...wanted,
        }).jobs,
      },
      ended: { all: done.length, states: counts },
      ...(one ? { job: first } : {}),
      choices: choicesOf(among, filter.project),
    },
    filter,
    now,
    clockOf(now, source.timeZone),
  ).text;
}

/** The queue over the stretch (6 hours by default): each target's lanes, and how many jobs waited. */
function queue(query: URLSearchParams, source: DashboardSource, now: number): string {
  const { ms, ...filter } = stretchOf(query, "6h");
  const from = now - ms;
  const jobs = source.queue.history(from);
  const slots = new Map(source.ls(now).targets.map((t) => [t.name, t.slots]));
  const theirs = new Map(source.machines().machines.map((m) => [m.name, m.slots]));
  const asked = jobs.filter((job) => filter.project === undefined || job.project === filter.project);
  return queuePage(
    placeJobs(jobs, from, now, (target, machine) => (machine === null ? slots.get(target) : theirs.get(machine)) ?? 1),
    waitingSteps(asked, from, now),
    from,
    now,
    filter,
    projectsOf(jobs),
    clockOf(now, source.timeZone),
    (at) => zoneOffset(at, source.timeZone),
    projectOrder(source, jobs),
  ).text;
}

/** How far ahead of UTC a time zone (the agent's own by default) is at `at`, in ms: its ticks fall on its round times. */
export function zoneOffset(at: number, timeZone?: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    ...(timeZone === undefined ? {} : { timeZone }),
  }).formatToParts(at);
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const local = Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second"));
  return local - Math.floor(at / 1000) * 1000;
}

/** How many parts a stretch's run times are cut into, for the line of each job's. */
export const SPARK_PARTS = 12;

/** Each project's jobs over the stretch (a week by default), and the median of their passed runs in each part of it. */
function performance(query: URLSearchParams, source: DashboardSource, now: number): string {
  const { ms, ...filter } = stretchOf(query, "7d");
  const jobs = source.queue.history(readSince(now, ms));
  const stats = statsView(jobs, now, {
    stretch: ms,
    ...(filter.project === undefined ? {} : { project: filter.project }),
  });
  const from = now - ms;
  const parts = new Map<string, number[][]>();
  const totals = new Map<string, number>();
  for (const job of jobs) {
    const ran = ranMs(job);
    if (ran === null || (job.endedAt as number) < from) continue;
    const k = JSON.stringify([job.project, job.name]);
    totals.set(k, (totals.get(k) ?? 0) + ran);
    if (job.state !== "passed") continue;
    const list = parts.get(k) ?? Array.from({ length: SPARK_PARTS }, () => []);
    list[Math.min(SPARK_PARTS - 1, Math.floor((((job.endedAt as number) - from) / ms) * SPARK_PARTS))]?.push(ran);
    parts.set(k, list);
  }
  const times = new Map<string, JobTimes>(
    [...totals].map(([k, ran]) => [
      k,
      { ranMs: ran, spark: (parts.get(k) ?? []).map((list) => percentile(list, 0.5)) },
    ]),
  );
  return performancePage(stats, times, filter, projectsOf(jobs)).text;
}

/** The signals over the stretch (a week by default). */
function signals(query: URLSearchParams, source: DashboardSource, now: number): string {
  const { ms, ...filter } = stretchOf(query, "7d");
  const jobs = source.queue.history(readSince(now, ms));
  const view = signalsView(jobs, now, {
    stretch: ms,
    ...(filter.project === undefined ? {} : { project: filter.project }),
  });
  const byId = new Map(jobs.map((job) => [job.id, job]));
  return signalsPage(view, filter, projectsOf(jobs), byId, clockOf(now, source.timeZone)).text;
}

/** This machine's settings, or why `config.json` can't be followed. */
function settingsOf(source: DashboardSource, now: number): string {
  try {
    const { config, network } = source.settings();
    const local = source.ls(now).targets.find((t) => t.name === LOCAL);
    return settingsPage(config, local?.used ?? 0, network).text;
  } catch (error) {
    return wrongSettingsPage((error as Error).message).text;
  }
}

/** The Router page, with what its query asks for: the machine being added, or one of them, or a cloud, being changed. */
function routerOf(query: URLSearchParams, source: DashboardSource, now: number, router?: RouterView): string {
  const [id, machine, cloud, there, change] = ["join", "machine", "cloud", "there", "do"].map(
    (name) => query.get(name) ?? undefined,
  );
  const changes = source.changeMachines;
  const view = source.machines();
  const [cloudflare, standby] = [source.cloudflare?.(), source.standby?.()];
  if (cloudflare !== undefined && router !== undefined && change === SET_UP) {
    cloudflare.opened();
    return setUpPage(cloudflare.view(), router, cloud).text;
  }
  const edited = machine === undefined ? undefined : view.machines.find((m) => m.name === machine);
  // Asked for again and again while the page waits: the wait by name stays open while it is.
  const joining = changes !== undefined && id !== undefined && UUID.test(id) ? changes.joining(id) : undefined;
  const back = source.back?.(now);
  return routerPage(view, source.ls(now), now, clockOf(now, source.timeZone), {
    ...(router === undefined ? {} : { router, pauses: changes !== undefined }),
    ...(back === undefined ? {} : { back }),
    ...(cloudflare === undefined ? {} : { cloudflare: cloudflare.view() }),
    ...(standby === undefined ? {} : { changing: standby.view() }),
    ...(there === undefined ? {} : { there }),
    clouds: cloudsOf(source),
    edits: source.changeCloud !== undefined,
    ...(source.keys === undefined ? {} : { keys: source.keys.view() }),
    change,
    ...(cloud === undefined ? {} : { cloud }),
    ...(joining === undefined ? {} : { join: { id: id as string, joining } }),
    ...(changes === undefined || (joining === undefined && edited === undefined)
      ? {}
      : { repositories: changes.repositories() }),
    ...(changes === undefined || edited === undefined
      ? {}
      : {
          ...{ machine: edited.name, needing: changes.needing(edited.here ? undefined : edited.name) },
          runs: edited.here ? 0 : changes.runningOn(edited.name),
        }),
  }).text;
}

/** The clouds as the settings have them, or why those can't be read: the rest of the page is there still. */
function cloudsOf(source: DashboardSource): Clouds | { wrong: string } {
  try {
    const { config, targets } = source.settings();
    return { config, known: targets };
  } catch (error) {
    return { wrong: (error as Error).message };
  }
}

const UUID = /^[0-9a-f-]{36}$/;

/** Changes a cloud's key as the page asks: JSON with nothing of it, or why nothing changed, in words. */
async function changeKey(
  path: string,
  body: string,
  { keys }: DashboardSource,
  signal: AbortSignal,
): Promise<Response> {
  if (keys === undefined) return text(404, "no such page");
  const [, name, what] = KEY_CHANGE.exec(path) as unknown as [string, string, "test" | "remove" | undefined];
  const said = (value: unknown) => text(200, JSON.stringify(value), "application/json");
  try {
    if (what === "test") return said(await keys.test(name));
    if (what === "remove") {
      await keys.remove(name);
      return said({});
    }
    let key: unknown;
    try {
      ({ key } = Object(JSON.parse(body)) as { key?: unknown });
    } catch {
      // Said as one that isn't there: the parser's words may have a part of it.
    }
    const wrong = keyProblem(key);
    if (wrong !== undefined) return text(400, wrong);
    await keys.set(name, key as string, signal);
    return said({});
  } catch (error) {
    return text(409, (error as Error).message);
  }
}

/** Which one is to be stopped, or was read: by when it began, as the page shows it. Another may have begun since, on another page. */
const sinceOf = ({ since }: Record<string, unknown>): number | undefined =>
  Number.isSafeInteger(since) ? (since as number) : undefined;
const WHICH = "`since` is when it began";

/** How one ended was read, on Cloudflare or on a machine. The page shows the later of the two: the other is no news either. */
function putAway(source: DashboardSource, since: number): void {
  source.standby?.()?.seen(since);
  source.cloudflare?.()?.seen(since);
}

/** Changes the standby on Cloudflare as the page asks: JSON with nothing of it, or why nothing was begun, in words. */
async function changeCloudflare(
  what: string,
  body: string,
  source: DashboardSource,
  signal: AbortSignal,
): Promise<Response> {
  const its = source.cloudflare?.();
  if (its === undefined) return text(404, "no such page");
  let asked: Record<string, unknown> = {};
  try {
    asked = Object(JSON.parse(body === "" ? "{}" : body)) as Record<string, unknown>;
  } catch {
    // Said as nothing asked: the parser's words may have a part of a key.
  }
  const { account, cloud, key, force = false } = asked;
  const isText = (value: unknown) => value === undefined || typeof value === "string";
  if (![account, key].every(isText) || typeof force !== "boolean")
    return text(400, "`account` and `key` are texts, and `force` is true or false");
  if (account !== undefined && !isId(account)) return text(400, "`account` is what Cloudflare calls one");
  if (["cloud-key", "forget", "replace", "remove-key"].includes(what) && !CLOUD_NAMES.includes(String(cloud)))
    return text(400, `\`cloud\` is one of ${CLOUD_NAMES.join(", ")}`);
  if (["cloud-key", "replace"].includes(what) && key === undefined) return text(400, "the key is a text");
  const since = sinceOf(asked);
  if (["stop", "seen"].includes(what) && since === undefined) return text(400, WHICH);
  const [of, typed] = [String(cloud), key as string | undefined];
  const does: Record<string, () => unknown> = {
    // Its answer is on the page, once it is there.
    look: () => void its.look(account as string | undefined),
    token: () => its.token(typed, signal),
    "cloud-key": () => its.key(of, typed as string, signal),
    forget: () => its.key(of),
    // The one that the page shows: with none said, it is no page of this.
    send: () => its.send(String(account)),
    update: () => its.update(),
    replace: () => its.replace(of, typed as string, signal),
    "remove-key": () => its.removeKey(of),
    remove: () => its.remove(force),
    stop: () => its.stop(since),
    seen: () => putAway(source, since as number),
    close: () => its.forget(),
  };
  try {
    await does[what]?.();
    return text(200, "{}", "application/json");
  } catch (error) {
    return text(409, (error as Error).message);
  }
}

/** Begins to change which standby there is, as the page asks, or stops that: JSON with nothing of it, or why nothing was begun. */
async function changeStandby(what: string, body: string, source: DashboardSource): Promise<Response> {
  const its = source.standby?.();
  if (its === undefined) return text(404, "no such page");
  let asked: unknown;
  try {
    asked = JSON.parse(body === "" ? "{}" : body);
  } catch {
    return text(400, "a change is JSON");
  }
  const since = sinceOf(Object(asked));
  if (["stop", "seen"].includes(what) && since === undefined) return text(400, WHICH);
  try {
    if (what === "stop") await its.stop(since);
    else if (what === "seen") putAway(source, since as number);
    else {
      const change = parseChange({ ...Object(asked), what });
      if (typeof change === "string") return text(400, change);
      its.begin(change);
    }
    return text(200, "{}", "application/json");
  } catch (error) {
    return text(409, (error as Error).message);
  }
}

/**
 * Changes a cloud as the page asks: JSON with why it can't run jobs now, when it can't, and the jobs that wait for nothing
 * after it; or why nothing changed, in words.
 */
async function changeCloud(name: string, body: string, source: DashboardSource): Promise<Response> {
  if (source.changeCloud === undefined) return text(404, "no such page");
  let asked: Record<string, unknown>;
  try {
    asked = Object(JSON.parse(body)) as Record<string, unknown>;
  } catch {
    return text(400, "a change is JSON");
  }
  const { on, end, most, size } = asked;
  const flag = (value: unknown) => value === undefined || typeof value === "boolean";
  if (!flag(on) || !flag(end)) return text(400, "`on` and `end` are true or false");
  if (most != null && !(Number.isInteger(most) && Number(most) >= 1 && Number(most) <= MOST)) {
    return text(400, `how many run at once at most is a whole number, 1 to ${MOST}`);
  }
  if (size != null && !SIZE.test(String(size))) return text(400, "a size is its processors and its GB, such as `4x8`");
  try {
    const { waiting = [] } = await source.changeCloud(name, {
      ...(on === undefined ? {} : { on: on as boolean }),
      ...(end === undefined ? {} : { end: end as boolean }),
      ...(most === undefined ? {} : { most: most as number | null }),
      ...(size === undefined ? {} : { size: size as string | null }),
    });
    const why = source.settings().targets.find((target) => target.name === name)?.unavailable;
    return text(200, JSON.stringify({ why: why ?? null, waiting }), "application/json");
  } catch (error) {
    return text(changeStatus(error), (error as Error).message);
  }
}

const areRepositories = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((repo) => typeof repo === "string");
const NO_LIST = "`only` is a list of repositories, or null for every project";

/** Changes the machines as the page asks: JSON, or why nothing changed, in words. */
async function changeMachines(path: string, body: string, source: DashboardSource): Promise<Response> {
  const changes = source.changeMachines;
  if (changes === undefined) return text(404, "no such page");
  let asked: Record<string, unknown>;
  try {
    asked = Object(JSON.parse(body === "" ? "{}" : body)) as Record<string, unknown>;
  } catch {
    return text(400, "a change is JSON");
  }
  const said = (value: unknown) => text(200, JSON.stringify(value), "application/json");
  const what = (MACHINE_CHANGE.exec(path) as RegExpExecArray)[1] as string;
  try {
    // Never one that may push: that takes a terminal.
    if (what === "add") return said(await changes.add());
    if (what === "edit") {
      const { name, to, most, labels, only } = asked;
      if (typeof name !== "string" || !["string", "undefined"].includes(typeof to))
        return text(400, "`name` is a machine's, and `to` what it is called from now");
      if (most != null && typeof most !== "number")
        return text(400, "`most` is a number, or null for all of its slots");
      const wrong = labels === undefined ? undefined : labelsProblem(labels);
      if (wrong !== undefined) return text(400, wrong);
      if (only != null && !areRepositories(only)) return text(400, NO_LIST);
      if (only?.length === 0) return text(400, "tick one project at least, or choose every one");
      const { waiting } = await changes.edit(name, {
        ...(to === undefined ? {} : { name: String(to).trim() }),
        ...(most === undefined ? {} : { most }),
        ...(labels === undefined ? {} : { labels: labels as string[] }),
        ...(only === undefined ? {} : { only }),
      });
      return said({ waiting });
    }
    if (what === "pause") {
      const { name, paused, end = false } = asked;
      if (typeof name !== "string") return text(400, "`name` is a machine's");
      if (typeof paused !== "boolean" || typeof end !== "boolean")
        return text(400, "`paused` and `end` are true or false");
      const { waiting } = await changes.pause(name, paused, end);
      return said({ waiting });
    }
    if (what === "remove") {
      if (typeof asked.name !== "string") return text(400, "`name` is a machine's");
      return changes.remove(asked.name) ? said({}) : text(404, `no machine is called \`${asked.name}\``);
    }
    if (what.endsWith("/limit")) {
      const { only } = asked;
      // Said each time, so that nothing left out is taken for every project.
      if (only !== null && !areRepositories(only)) return text(400, NO_LIST);
      changes.limitAdding(what.slice("joins/".length, -"/limit".length), only);
      return said({});
    }
    if (what === "standby") {
      const { paused, lent, works = false } = asked;
      if (typeof works !== "boolean" || (works && lent !== true))
        return text(400, "`works` goes with `lent`, both true");
      if (typeof lent === "boolean" && paused === undefined) await changes.lendPushes(lent, works);
      else if (typeof paused === "boolean" && lent === undefined) await changes.pauseStandby(paused);
      else return text(400, "one of `paused` and `lent`, true or false");
      return said({});
    }
    const { n, number } = asked;
    if (typeof n !== "number" || (number !== null && typeof number !== "string")) {
      return text(400, "`n` is which machine, and `number` the text typed for it, or null");
    }
    return said({ right: changes.typed(what.slice("joins/".length), n, number) ?? null });
  } catch (error) {
    return text(409, (error as Error).message);
  }
}

/** Changes the settings as the page asks: the page with them changed, or why they weren't, in words. */
async function change(body: string, source: DashboardSource, now: number): Promise<Response> {
  let asked: unknown;
  try {
    asked = JSON.parse(body);
  } catch {
    return text(400, "a change is JSON");
  }
  try {
    await source.configure(asked);
  } catch (error) {
    return text(changeStatus(error), (error as Error).message);
  }
  return page(settingsOf(source, now));
}

/** The jobs and sets pushed from here, as runs to choose from. */
function madeThere(there: PushedThere | undefined): Made[] {
  if (there === undefined || "why" in there) return [];
  return [...there.jobs, ...there.toCome, ...there.waiting.map(({ what, ...push }) => ({ ...push, name: what }))];
}

/** What was pushed from here, of the runs asked for: each job to come with the branch and pull request of its push. */
function pushedOf(there: PushedThere, only: (job: Made) => boolean, now: number): PushedView {
  const { router } = there;
  if ("why" in there) return { router, why: there.why, waiting: [], jobs: [], toCome: [] };
  const jobs = withPulls(pushedShown(there.jobs, now), there.jobs);
  const toCome = there.toCome.map((job) => {
    const its = there.jobs.find((one) => one.project === job.project && one.commit === job.commit);
    return { ...job, branch: its?.branch ?? null, pr: its?.pr ?? null };
  });
  return {
    router,
    why: null,
    waiting: there.waiting.filter(({ project, what, commit, branch }) => only({ project, name: what, commit, branch })),
    jobs: jobs.filter(only),
    toCome: withPulls(toCome, there.jobs).filter(only),
  };
}

/** A job pushed from here, as its router tells it now, or why it can't be asked; nothing when it knows no such job. */
async function toldOf(source: DashboardSource, id: string): Promise<Told | undefined> {
  const res = await source.ofPushed?.(id, undefined, "0");
  return res === undefined || res.status === 404 ? undefined : ((await res.json()) as Told);
}
type Told = { router: string; job?: PushedJob; error?: string };

/** The page of a job pushed from here: less than is known of one here. */
async function pushedRun(source: DashboardSource, id: string, now: number): Promise<Response> {
  const told = await toldOf(source, id);
  if (told === undefined) return page(noPushedPage(id).text);
  const { router, job, error } = told;
  if (job === undefined) return page(noPushedPage(id, { router, why: String(error) }).text);
  const { usualMs } = job;
  const status = statusView(asJob(job), undefined, usualMs === null ? {} : { usualMs });
  return page(pushedPage(status.job, router, now, clockOf(now, source.timeZone), usualMs).text);
}

/** A part of its log, as `logPart` gives one of a job here: from its start when none is asked for. */
async function pushedLog(source: DashboardSource, id: string, from: string | null): Promise<Response> {
  const res = await source.ofPushed?.(id, "log", from ?? "0");
  if (res === undefined || res.status === 404) {
    // A provider may have it instead: the router says where, as `towerline logs` does.
    const at = (await toldOf(source, id))?.job?.log;
    return text(404, typeof at === "string" ? `its log is ${at}` : "its router keeps no log of it (any more)");
  }
  if (!res.ok) {
    const { error } = (await res.json()) as { error?: string };
    return text(res.status, `its log can't be asked for now: ${error}`);
  }
  const said = ["x-log-from", "x-log-next", "x-log-done"].flatMap((name) => {
    const value = res.headers.get(name);
    return value === null ? [] : [[name, value] as const];
  });
  return new Response(res.body, {
    headers: { ...HEADERS, "content-type": "application/octet-stream", ...Object.fromEntries(said) },
  });
}

/** Runs a job again as the page asks: its page as it is then, or why it isn't run, in words. */
async function runAgain(id: string, source: DashboardSource): Promise<Response> {
  const job = source.queue.get(id);
  if (job === undefined || source.again === undefined) return text(404, "no such run");
  const click = byClick(job);
  if (click === undefined) return text(409, "it passed, goes on or was replaced: it isn't run again");
  if ("why" in click) return text(409, click.why);
  try {
    await source.again(id);
  } catch (error) {
    return text(409, (error as Error).message);
  }
  return page(runOf(source.queue.get(id) ?? job, source, (source.now ?? Date.now)()));
}

/** What a job's page says of running it again: what a click does, or how it goes since it was. */
function againOf(job: Job, ls: LsView, source: DashboardSource): Again | undefined {
  if (source.again === undefined) return undefined;
  const same = (
    one: { project: string; name: string; commit?: string | null; repo?: string | null },
    name = job.name,
  ) =>
    one.project === job.project &&
    one.name === name &&
    one.commit === job.commit &&
    (one.repo ?? undefined) === job.repo;
  const click = byClick(job);
  if (click === undefined || job.commit === undefined) return click;
  // One that ran a working tree's changes says nothing of the commit.
  const newer = source.queue
    .history(job.createdAt)
    .filter((one) => one.createdAt > job.createdAt && one.dirty !== true && same(one));
  const latest = newer.reduce<Job | undefined>(
    (a, b) => (a === undefined || b.createdAt > a.createdAt ? b : a),
    undefined,
  );
  const going = ls.targets.flatMap((t) => [...t.running, ...t.queued]).find((one) => one.id === latest?.id);
  if (latest !== undefined && going !== undefined) return { latest, going };
  // One that is to come is newer than any that ended. An entry of a matrix comes by the job's name, for all those its run
  // is to queue: whether it is one of them, the run says.
  const all = ls.targets.flatMap((t) => t.toCome);
  const its = () => source.commit !== undefined && isToCome(source.commit(job.commit as string), job);
  const toCome = all.find((one) => same(one)) ?? (its() ? all.find((one) => same(one, keyOf(job.name))) : undefined);
  if (toCome !== undefined) return { toCome };
  return latest === undefined ? click : { latest };
}

function runOf(kept: Job, source: DashboardSource, now: number): string {
  // Its pull request, from another run of its push when it was queued before the pull request was opened.
  const [job = kept] = withPulls([kept], source.queue.history(kept.createdAt));
  const ls = source.ls(now);
  const shown = ls.targets.flatMap((t) => [...t.running, ...t.queued]).find((j) => j.id === job.id);
  const status = statusView(job, undefined, {
    ...(shown === undefined ? {} : { away: shown.away, paused: shown.paused }),
    ...(shown?.usualMs === null || shown === undefined ? {} : { usualMs: shown.usualMs }),
    ...(shown?.startsAt === null || shown === undefined ? {} : { startsAt: shown.startsAt }),
  });
  // What ran on its target while it waited: of the jobs that ended since it was queued, and those still going.
  const around = meanwhile(job, source.queue.history(job.createdAt), now);
  return runPage(
    { ...status.job, waitsFor: shown?.waitsFor ?? null },
    around.map(({ id, project, name, state }) => ({ id, project, name, state })),
    now,
    clockOf(now, source.timeZone),
    status.job.usualMs ?? usualTimes(source.queue.history(now - USUAL_MS), now).get(key(job)) ?? null,
    againOf(kept, ls, source),
  ).text;
}

/** No log so far: from 0, again later. */
function nothingYet(): Response {
  return text(200, "", "application/octet-stream", { "x-log-from": "0", "x-log-next": "0" });
}

/** The most of a log one answer carries, and how much of its end the first answer shows. */
export const LOG_CHUNK = 256 * 1024;
export const LOG_TAIL = 64 * 1024;

/**
 * A part of a job's log: from byte `from`, or its last `LOG_TAIL` bytes. Its headers say where it started
 * (`x-log-from`), where the next part starts (`x-log-next`), and, once the job ended and nothing is left, that it is
 * done (`x-log-done`).
 */
export function logPart(source: Pick<DashboardSource, "queue" | "logs">, id: string, from: string | null): Response {
  const job = source.queue.get(id);
  if (job === undefined) return text(404, "no such run");
  // A waiting job has no log yet: nothing so far, until it starts.
  if (job.state === "queued") return nothingYet();
  if (job.log === null) return text(404, `it keeps no log: ${NO_LOG}`);
  const path = resolve(job.log);
  // Only a file in the logs folder: whatever a job's record says, nothing else is read.
  if (source.logs === undefined || !path.startsWith(resolve(source.logs) + sep))
    return text(404, `its log is ${job.log}`);
  if (from !== null && !/^[0-9]+$/.test(from)) return text(400, "`from` is a byte, from 0");
  let fd: number;
  try {
    // Where it really is, links followed: in the logs folder still, or not read.
    if (!realpathSync(path).startsWith(realpathSync(source.logs) + sep)) return text(404, `its log is ${job.log}`);
    fd = openSync(path, "r");
  } catch {
    // A job that just started may not have made its log yet.
    return FINAL.has(job.state) ? text(404, `its log ${LOG_GONE}`) : nothingYet();
  }
  try {
    const size = fstatSync(fd).size;
    const start = from === null ? Math.max(0, size - LOG_TAIL) : Math.min(Number(from), size);
    const bytes = Buffer.alloc(Math.min(LOG_CHUNK, size - start));
    const read = bytes.length === 0 ? 0 : readSync(fd, bytes, 0, bytes.length, start);
    const next = start + read;
    return new Response(bytes.subarray(0, read), {
      headers: {
        ...HEADERS,
        "content-type": "application/octet-stream",
        "x-log-from": String(start),
        "x-log-next": String(next),
        ...(FINAL.has(job.state) && next >= size ? { "x-log-done": "1" } : {}),
      },
    });
  } finally {
    closeSync(fd);
  }
}
