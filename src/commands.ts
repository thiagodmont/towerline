import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { inWords } from "./address.ts";
import type { Labelled, Limited, Paused, SlotsSaid } from "./agent.ts";
import type { FullAt } from "./api.ts";
import { type Asking, RIGHT } from "./byname.ts";
import { EXIT, type Io } from "./cli.ts";
import { AgentClient, ensureAgent, unansweringText } from "./client.ts";
import type { Waiting } from "./configure.ts";
import { LOG_CHUNK, PAGES, pageNamed } from "./dashboard.ts";
import { filesOf, keptOf, listFiles } from "./files.ts";
import {
  HISTORY_STATES,
  historyText,
  historyView,
  parseStretch,
  readSince,
  statsText,
  statsView,
  title,
} from "./history.ts";
import { labelsText } from "./labels.ts";
import { atOnce, type MachinesView, machinesText, olderOf } from "./machines.ts";
import { FINAL, type Job } from "./model.ts";
import { type Adding, type Joining, namesToJoin, type PushedThere } from "./network.ts";
import { folder, paths } from "./paths.ts";
import { asJob, type PushedJob } from "./pushed.ts";
import { repositoryNames, shownRepository } from "./repositories.ts";
import { GITHUB, machineOf } from "./routing.ts";
import { madeFor, printable } from "./run.ts";
import type { LockWait } from "./scheduler.ts";
import { starter } from "./service.ts";
import { signalsText, signalsView } from "./signals.ts";
import { bytes } from "./size.ts";
import type { System } from "./system.ts";
import { VERSION } from "./version.ts";
import {
  estimates,
  FILES_GONE,
  LOG_GONE,
  type LsExtra,
  lsText,
  lsView,
  NO_LOG,
  type StatusEstimate,
  statusText,
  statusView,
  waitsAmong,
} from "./views.ts";

/** What a command needs: its words, where it writes, and the agent to ask. */
interface Call {
  args: readonly string[];
  io: Io;
  client: AgentClient;
}

/** Runs `towerline <name> args`, with its arguments checked and its errors said. */
export async function command(
  name: "ls" | "status" | "logs" | "files" | "cancel",
  args: readonly string[],
  io: Io,
  sys: System,
  /** How long `cancel` waits for a running job to stop. */
  cancelWaitMs = 10_000,
): Promise<number> {
  const allowed: readonly string[] = {
    ls: ["--json"],
    status: ["--json"],
    logs: ["--follow", "-f"],
    files: ["--json"],
    cancel: [],
  }[name];
  const flags = args.filter((a) => a.startsWith("-"));
  const words = args.filter((a) => !a.startsWith("-"));
  const unknown = flags.find((f) => !allowed.includes(f));
  const wanted = name === "ls" ? 0 : 1;
  if (unknown !== undefined || words.length !== wanted) {
    const usage = {
      ls: "ls [--json]",
      status: "status <job> [--json]",
      logs: "logs <job> [--follow]",
      files: "files <job> [--json]",
      cancel: "cancel <job>",
    };
    io.err(
      `towerline ${name}: ${unknown === undefined ? "" : `unknown option \`${unknown}\`; `}usage: towerline ${usage[name]}\n`,
    );
    return EXIT.usage;
  }
  const call: Call = { args, io, client: new AgentClient(paths(folder(sys.env, sys.platform, sys.home)).socket) };
  try {
    if (name === "ls") return await ls(call);
    const job = await findJob(call, words[0] as string, (ref) => findPushed(call.client, ref));
    if (typeof job === "number") return job;
    // Pushed from here: its router has it.
    if ("router" in job) {
      if (name === "status") return statusThere(call, job);
      if (name === "logs") return await logsThere(call, job);
      if (name === "cancel") return await cancel(call, job.job, cancelWaitMs, `/v1/pushed/${job.job.id}`);
      io.err(
        `towerline files: job \`${job.job.id}\` runs on the router ${printable(job.router)}: its files stay there\n`,
      );
      return EXIT.error;
    }
    if (name === "status") return await status(call, job);
    if (name === "logs") return await logs(call, job);
    if (name === "files") return await files(call, job, paths(folder(sys.env, sys.platform, sys.home)).files);
    return await cancel(call, job, cancelWaitMs);
  } catch (error) {
    io.err(`towerline ${name}: ${(error as Error).message}\n`);
    return EXIT.error;
  }
}

/** `towerline ls`: what runs and waits. With no agent, nothing does: it doesn't start one to say so. */
async function ls({ args, io, client }: Call): Promise<number> {
  const probe = await client.probe();
  const info = typeof probe === "object" ? probe : undefined;
  // With each job's usual time and the last jobs that ended: an agent from before them says neither.
  const [answered, pushed] =
    info === undefined
      ? [{ jobs: [] }]
      : await Promise.all([
          answer<{ jobs: Job[] } & LsExtra>(
            client,
            "GET",
            "/v1/jobs?state=queued,running&usual=1&recent=5&coming=1&waits=1&back=1",
          ),
          pushedThere(client),
        ]);
  // With this Towerline's version: the menu bar's icon, asking, sees an upgrade.
  const said = {
    ...answered,
    towerline: VERSION,
    unanswered: probe === "unknown",
    ...(pushed === undefined ? {} : { pushed }),
  };
  const view = lsView(info, answered.jobs, said, Date.now());
  io.out(args.includes("--json") ? `${JSON.stringify(view)}\n` : lsText(view, Date.now()));
  return EXIT.ok;
}

async function status({ args, io, client }: Call, job: Job): Promise<number> {
  const { wait, full, ...estimate } =
    job.state === "queued" || job.state === "running" ? await nowOf(client, job) : { full: [] };
  io.out(
    args.includes("--json")
      ? `${JSON.stringify(statusView(job, wait, estimate))}\n`
      : statusText(job, Date.now(), wait, estimate, full),
  );
  return EXIT.ok;
}

/**
 * `towerline logs <job>`: the log its target keeps: a file's contents (followed until the job ends, with
 * `--follow`), or where it is. A local job keeps one only when its run was asked to (`towerline run --log`).
 */
async function logs({ args, io, client }: Call, given: Job): Promise<number> {
  const follow = args.includes("--follow") || args.includes("-f");
  const again = async (job: Job) => {
    await Bun.sleep(250);
    return (await answer<{ job: Job }>(client, "GET", `/v1/jobs/${encodeURIComponent(job.id)}`)).job;
  };
  let job = given;
  // Followed, a job that waits has no log yet, and one that just started may not have made it yet: wait for them.
  while (
    follow &&
    (job.state === "queued" || (job.state === "running" && job.log?.startsWith("/") && !existsSync(job.log)))
  ) {
    job = await again(job);
  }
  const log = job.log;
  if (log === null) {
    io.err(`towerline logs: job \`${job.id}\` keeps no log: ${NO_LOG}\n`);
    return EXIT.error;
  }
  if (!log.startsWith("/")) {
    io.out(`${log}\n`);
    return EXIT.ok;
  }
  if (!existsSync(log)) {
    const why = FINAL.has(job.state) ? LOG_GONE : "isn't there yet";
    io.err(`towerline logs: job \`${job.id}\`'s log \`${log}\` ${why}\n`);
    return EXIT.error;
  }
  let at = 0;
  // One decoder throughout: a character the writer had only partly written when read is finished by the next read.
  const decoder = new TextDecoder();
  for (;;) {
    at = copy(log, at, io, decoder);
    if (!follow || FINAL.has(job.state)) {
      const rest = decoder.decode();
      if (rest !== "") io.out(rest);
      if (job.state === "failed" && job.again !== undefined && !job.dirty) {
        io.err(`towerline logs: it failed: \`towerline rerun ${job.id}\` runs it again\n`);
      }
      return EXIT.ok;
    }
    job = await again(job);
  }
}

/** `towerline files <job>`: the files its steps kept: the folder they are in, then each, by its path there. */
async function files({ args, io, client }: Call, job: Job, all: string): Promise<number> {
  let [id, kept] = [job.id, keptOf(all, job.id)];
  if (kept === undefined) {
    // One that its standby gave this machine, which kept them as those of its own copy.
    const { ran } = await answer<{ ran?: string }>(client, "GET", `/v1/jobs/${encodeURIComponent(job.id)}`);
    if (ran !== undefined) [id, kept] = [ran, keptOf(all, ran)];
  }
  if (kept === undefined) {
    const its = machineOf(job);
    const why = () => {
      if (!FINAL.has(job.state)) return "has none yet: they are kept as it ends";
      if (job.state === "canceled") return "has none: a job that was canceled keeps none";
      if (its !== null)
        return `has none here: those of a job that ran on ${printable(its)} stay there, and its log says so`;
      return job.target === GITHUB ? `has none: Towerline takes none from \`${GITHUB}\` yet` : FILES_GONE;
    };
    io.err(`towerline files: job \`${job.id}\` ${why()}\n`);
    return EXIT.error;
  }
  const [top, found] = [filesOf(all, id), await listFiles(all, id)];
  if (args.includes("--json")) {
    io.out(`${JSON.stringify({ schema: 1, job: job.id, folder: top, files: found, left: kept.left })}\n`);
    return EXIT.ok;
  }
  const sizes = found.map(({ size }) => bytes(size));
  const wide = Math.max(...sizes.map((size) => size.length));
  io.out(`${top}\n${found.map(({ path }, i) => `  ${sizes[i]?.padStart(wide)}  ${printable(path)}\n`).join("")}`);
  if (kept.left > 0) io.err(`towerline files: ${kept.left} more were left out: its log says why\n`);
  return EXIT.ok;
}

/** Writes what `path` holds from byte `from` on; says where it ended. */
function copy(path: string, from: number, io: Io, decoder: TextDecoder): number {
  const size = statSync(path).size;
  if (size <= from) return from;
  const fd = openSync(path, "r");
  try {
    const bytes = Buffer.alloc(size - from);
    // Fewer bytes than that when the file was cut short since: only those read are shown, and counted.
    const read = readSync(fd, bytes, 0, bytes.length, from);
    const text = decoder.decode(bytes.subarray(0, read), { stream: true });
    if (text !== "") io.out(text);
    return from + read;
  } finally {
    closeSync(fd);
  }
}

/**
 * `towerline cancel <job>`: a waiting job is canceled at once; a running one is asked to stop (its run stops the
 * command), and this waits, `waitMs` at most in all, to say how it ended: `canceled`, or `lost` when its run went away
 * without saying it stopped the command (exit 1 then, and when it is still stopping).
 */
async function cancel(
  { io, client }: Call,
  job: Pick<Job, "id">,
  waitMs: number,
  /** Where the agent says it: among the jobs here, or those its router has. */
  path = `/v1/jobs/${encodeURIComponent(job.id)}`,
): Promise<number> {
  const until = Date.now() + waitMs;
  const left = () => Math.max(1, until - Date.now());
  let res: Response;
  try {
    res = await client.request("POST", `${path}/cancel`, undefined, AbortSignal.timeout(Math.min(5000, left())));
  } catch (error) {
    if (Date.now() < until) throw error;
    throw new Error(`the agent didn't answer in time: job \`${job.id}\` may be stopping or not`);
  }
  const body = (await res.json()) as { job?: Pick<Job, "id" | "state">; error?: string };
  if (res.status === 404 && body.error?.startsWith("no such endpoint")) {
    throw new Error("this agent can't cancel a job: it is from an older Towerline (restart it)");
  }
  if (!res.ok) {
    io.err(`towerline cancel: ${printable(`${body.error}`)}\n`);
    return EXIT.error;
  }
  let current = body.job as Pick<Job, "id" | "state">;
  if (current.state === "canceled") {
    io.out(`canceled ${job.id} (it was waiting)\n`);
    return EXIT.ok;
  }
  io.err(`towerline cancel: asked ${job.id} to stop\n`);
  while (!FINAL.has(current.state) && Date.now() < until) {
    await Bun.sleep(Math.min(100, left()));
    try {
      current = (await answer<{ job: Job }>(client, "GET", path, Math.min(5000, left()))).job;
    } catch (error) {
      // Out of time while the agent was asked: what it would have said isn't known, so it is still stopping.
      if (Date.now() < until) throw error;
    }
  }
  if (!FINAL.has(current.state)) {
    io.out(`${job.id} is still stopping\n`);
    return EXIT.error;
  }
  io.out(`${current.state} ${job.id}\n`);
  return current.state === "canceled" ? EXIT.ok : EXIT.error;
}

/** A job pushed from here, as its router tells it. */
interface There {
  router: string;
  job: PushedJob;
}

/** What was pushed from this machine to its router. An agent from before that, or one too busy to say, says nothing. */
async function pushedThere(client: AgentClient): Promise<PushedThere | undefined> {
  try {
    const { pushed } = await answer<{ pushed: PushedThere | null }>(client, "GET", "/v1/pushed");
    return pushed ?? undefined;
  } catch {
    return undefined;
  }
}

/** The job of the router's that this names, when it was pushed from here; or why that can't be known. */
async function findPushed(
  client: AgentClient,
  ref: string,
): Promise<There | { why: string; code: number } | undefined> {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(ref)) return undefined;
  const res = await client.request("GET", `/v1/pushed/${ref}`, undefined, AbortSignal.timeout(12_000));
  const { router, job, error } = (await res.json()) as Partial<There> & { error?: string };
  if (router === undefined || res.status === 404) return undefined;
  if (res.ok && job !== undefined) return { router, job };
  const at = `the router ${printable(router)}`;
  return res.status === 409
    ? { why: `, and ${at} has several pushed from here that start so: give more of it`, code: EXIT.usage }
    : { why: `, and ${at} can't be asked: ${printable(`${error}`)}`, code: EXIT.error };
}

function statusThere({ args, io }: Call, { router, job }: There): number {
  const its = asJob(job);
  const estimate = job.usualMs === null ? {} : { usualMs: job.usualMs };
  io.out(
    args.includes("--json")
      ? `${JSON.stringify({ ...statusView(its, undefined, estimate), router })}\n`
      : statusText(its, Date.now(), undefined, estimate, [], { router, keepsLog: job.log === true }),
  );
  return EXIT.ok;
}

/** `towerline logs` of a job its router has: its log there, part by part, followed until it ends with `--follow`. */
async function logsThere({ args, io, client }: Call, { router, job }: There): Promise<number> {
  const follow = args.includes("--follow") || args.includes("-f");
  const at = `the router ${printable(router)}`;
  if (typeof job.log === "string") {
    io.out(`${printable(job.log)}\n`);
    return EXIT.ok;
  }
  if (!follow && job.state === "queued") {
    io.err(`towerline logs: job \`${job.id}\` waits on ${at}: it has no log yet\n`);
    return EXIT.error;
  }
  const decoder = new TextDecoder();
  let said = false;
  for (let from = 0; ; ) {
    const path = `/v1/pushed/${job.id}/log?from=${from}`;
    const res = await client.request("GET", path, undefined, AbortSignal.timeout(12_000));
    if (!res.ok) {
      const { error } = (await res.json()) as { error?: string };
      const why = res.status === 404 ? "keeps no log of it (any more)" : `can't be asked: ${printable(`${error}`)}`;
      io.err(`towerline logs: ${at} ${why}\n`);
      return EXIT.error;
    }
    const part = await res.arrayBuffer();
    const text = decoder.decode(part, { stream: true });
    if (text !== "") io.out(text);
    said ||= text !== "";
    const next = Number(res.headers.get("x-log-next"));
    const more = next > from && part.byteLength > 0;
    if (more) from = next;
    const done = res.headers.get("x-log-done") === "1";
    // All there was when it was asked: one that prints on isn't run after. Nor is one that says the same again.
    if (done || (!follow && (!more || part.byteLength < LOG_CHUNK))) {
      // Of a cloud's job, the router has it only once the job ended.
      if (!done && !said) {
        io.err(`towerline logs: ${at} has nothing of its log yet (\`--follow\` waits for it)\n`);
        return EXIT.error;
      }
      const rest = decoder.decode();
      if (rest !== "") io.out(rest);
      return EXIT.ok;
    }
    if (!more) await Bun.sleep(FOLLOW_THERE_MS);
  }
}

/** How often the router is asked for more of a log that is followed. */
const FOLLOW_THERE_MS = 1_000;

/**
 * The job `ref` names: its id, or the start of one id (the agent's jobs are asked, then `elsewhere`). Or the exit code,
 * said: an error when there is none (or no agent), a usage mistake when the start names several.
 */
export async function findJob<T extends object = never>(
  { io, client }: Pick<Call, "io" | "client">,
  ref: string,
  elsewhere?: (ref: string) => Promise<T | { why: string; code: number } | undefined>,
): Promise<Job | T | number> {
  const probe = await client.probe();
  if (typeof probe === "string") {
    const why = probe === "absent" ? "no agent runs, so there is no job" : "the agent doesn't answer: can't look for";
    io.err(`towerline: ${why} \`${ref}\`\n`);
    return EXIT.error;
  }
  const { jobs } = await answer<{ jobs: Job[] }>(client, "GET", "/v1/jobs");
  const exact = jobs.find((j) => j.id === ref);
  if (exact !== undefined) return exact;
  const matching = jobs.filter((j) => j.id.startsWith(ref));
  const there = matching.length > 1 ? undefined : await elsewhere?.(ref);
  if (matching.length === 1) {
    // One it starts there too: neither is meant for sure. Not known, when the router can't be asked.
    if (there === undefined || ("why" in there && there.code !== EXIT.usage)) return matching[0] as Job;
    io.err(`towerline: \`${ref}\` starts a job's id here, and one's pushed from here to the router: give more of it\n`);
    return EXIT.usage;
  }
  if (matching.length === 0) {
    if (there !== undefined && !("why" in there)) return there;
    io.err(`towerline: no job \`${ref}\`${there === undefined ? "" : ` here${there.why}`}\n`);
    return there?.code ?? EXIT.error;
  }
  io.err(`towerline: \`${ref}\` starts ${matching.length} jobs' ids: give more of it\n`);
  return EXIT.usage;
}

/**
 * What the agent says of a running or queued job now: its usual time, when a queued one starts, about, the lock it
 * waits for, if it does, and behind whom, and the targets that refuse to start it, when each that could take it does.
 */
async function nowOf(client: AgentClient, job: Job): Promise<StatusEstimate & { wait?: LockWait; full: FullAt[] }> {
  const info = await client.info();
  const {
    jobs,
    usual = {},
    waits,
    full = {},
    away = {},
    paused = [],
  } = await answer<{ jobs: Job[] } & LsExtra>(client, "GET", "/v1/jobs?state=queued,running&usual=1&waits=1");
  const times = new Map(Object.entries(usual));
  const usualMs = times.get(job.id);
  const startsAt = estimates(info, jobs, times, Date.now()).get(job.id);
  const wait = waitsAmong(info, jobs, waits).get(job.id);
  return {
    full: full[job.id] ?? [],
    ...{ away: away[job.id] ?? [], paused },
    ...(usualMs === undefined ? {} : { usualMs }),
    ...(startsAt === undefined ? {} : { startsAt }),
    ...(wait === undefined ? {} : { wait }),
  };
}

/** Asks the agent, and says its answer; throws its error, or when it doesn't answer within `ms`. */
async function answer<T>(client: AgentClient, method: string, path: string, ms = 5000): Promise<T> {
  const res = await client.request(method, path, undefined, AbortSignal.timeout(ms));
  const body = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(body.error ?? `the agent answered ${res.status}`);
  return body;
}

/** `history`'s, `stats`' and `signals`' flags, and what each takes. */
const REPORT_FLAGS = {
  history: ["--project", "--name", "--state", "--since", "-n", "--json"],
  stats: ["--project", "--since", "--json"],
  signals: ["--project", "--since", "--json"],
} as const;

/** The commands that report on the jobs the agent keeps. */
export type ReportName = keyof typeof REPORT_FLAGS;

const REPORT_USAGE = {
  history: "history [--project P] [--name N] [--state S[,S…]] [--since 7d] [-n 20] [--json]",
  stats: "stats [--project P] [--since 7d] [--json]",
  signals: "signals [--project P] [--since 7d] [--json]",
};

/**
 * `towerline history`, `stats` and `signals`: what the jobs the agent keeps say (docs/plan/commits.md › History and
 * stats, docs/plan/running.md › Signals). Asks the agent, starting it when none runs.
 */
export async function report(
  name: ReportName,
  args: readonly string[],
  io: Io,
  sys: System,
  now: () => number = Date.now,
): Promise<number> {
  const options = parseReport(name, args);
  if (typeof options === "string") {
    io.err(`towerline ${name}: ${options}; usage: towerline ${REPORT_USAGE[name]}\n`);
    return EXIT.usage;
  }
  const dir = folder(sys.env, sys.platform, sys.home);
  try {
    await ensureAgent(dir, { self: sys.self, start: starter(sys) });
    const asked = now();
    const client = new AgentClient(paths(dir).socket);
    const res = await client.request(
      "GET",
      `/v1/history?since=${readSince(asked, options.stretch)}`,
      undefined,
      AbortSignal.timeout(10_000),
    );
    if (res.status === 404) {
      const version = (await client.info())?.version ?? "an older one";
      io.err(
        `towerline ${name}: the agent (Towerline ${version}) is from before history: restart it into this version once nothing runs or waits (\`towerline agent restart\`)\n`,
      );
      return EXIT.error;
    }
    const body = (await res.json()) as { jobs: Job[]; error?: string };
    if (!res.ok) throw new Error(body.error ?? `the agent answered ${res.status}`);
    // Now, once read: a job that ended while the agent answered is in the stretch, its numbers too.
    const at = now();
    if (name === "history") {
      const view = historyView(body.jobs, at, {
        stretch: options.stretch,
        limit: options.limit,
        ...(options.project === undefined ? {} : { project: options.project }),
        ...(options.name === undefined ? {} : { name: options.name }),
        ...(options.states === undefined ? {} : { states: options.states }),
      });
      io.out(options.json ? `${JSON.stringify(view)}\n` : historyText(view));
    } else if (name === "signals") {
      const view = signalsView(body.jobs, at, {
        stretch: options.stretch,
        ...(options.project === undefined ? {} : { project: options.project }),
      });
      io.out(options.json ? `${JSON.stringify(view)}\n` : signalsText(view));
    } else {
      const view = statsView(body.jobs, at, {
        stretch: options.stretch,
        ...(options.project === undefined ? {} : { project: options.project }),
      });
      io.out(options.json ? `${JSON.stringify(view)}\n` : statsText(view));
    }
    return EXIT.ok;
  } catch (error) {
    io.err(`towerline ${name}: ${(error as Error).message}\n`);
    return EXIT.error;
  }
}

interface ReportOptions {
  stretch: number;
  limit: number;
  project?: string;
  name?: string;
  states?: string[];
  json: boolean;
}

/** `history`'s, `stats`' or `signals`' arguments, or why they aren't right. */
export function parseReport(name: ReportName, args: readonly string[]): ReportOptions | string {
  const options: ReportOptions = { stretch: 7 * 24 * 3600_000, limit: 20, json: false };
  const allowed: readonly string[] = REPORT_FLAGS[name];
  for (let i = 0; i < args.length; i++) {
    const flag = args[i] as string;
    if (!allowed.includes(flag)) return `unknown option \`${flag}\``;
    if (flag === "--json") {
      options.json = true;
      continue;
    }
    const value = args[++i];
    if (value === undefined) return `\`${flag}\` needs a value`;
    if (flag === "--since") {
      const stretch = parseStretch(value);
      if (typeof stretch === "string") return stretch;
      options.stretch = stretch;
    } else if (flag === "-n") {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1) return "`-n` is a whole number, at least 1";
      options.limit = n;
    } else if (flag === "--state") {
      const states = value.split(",");
      const unknown = states.find((s) => !(HISTORY_STATES as readonly string[]).includes(s));
      if (unknown !== undefined) return `\`--state\` is one of ${HISTORY_STATES.join(", ")}: not \`${unknown}\``;
      options.states = states;
    } else if (flag === "--project") options.project = value;
    else options.name = value;
  }
  return options;
}

/**
 * `towerline dashboard [<page>] [--no-open] [--no-start]`: the dashboard's address, from the agent (which starts it when first
 * asked, and is started itself when none runs, but with `--no-start`: the menu bar's, which starts no agent), opened
 * in the browser. Its key is in the address, after `#`.
 */
export async function dashboard(args: readonly string[], io: Io, sys: System): Promise<number> {
  const [page, ...rest] = args.filter((arg) => arg !== "--no-open" && arg !== "--no-start");
  const unknown = page === undefined || pageNamed(page) !== undefined ? rest[0] : page;
  if (unknown !== undefined) {
    const what = unknown.startsWith("-") ? "option" : "page";
    const usage = `towerline dashboard [${PAGES.join("|")}] [--no-open] [--no-start]`;
    io.err(`towerline dashboard: unknown ${what} \`${unknown}\`; usage: ${usage}\n`);
    return EXIT.usage;
  }
  const dir = folder(sys.env, sys.platform, sys.home);
  try {
    const client = new AgentClient(paths(dir).socket);
    if (!args.includes("--no-start")) await ensureAgent(dir, { self: sys.self, start: starter(sys) });
    else {
      const probe = await client.probe();
      if (typeof probe === "string") {
        const why = "no agent runs: the dashboard is the agent's (`towerline agent` starts one)";
        io.err(`towerline dashboard: ${probe === "absent" ? why : unansweringText(dir)}\n`);
        return EXIT.error;
      }
    }
    // By the name that an agent from before 0.33.0 has for it too: that one opens at the runs for a name it doesn't know.
    const at = page === "router" ? "machines" : page;
    const res = await client.request("POST", "/v1/dashboard", { page: at }, AbortSignal.timeout(10_000));
    if (res.status === 404) {
      const version = (await client.info())?.version ?? "an older one";
      io.err(
        `towerline dashboard: the agent (Towerline ${version}) is from before the dashboard: restart it into this version once nothing runs or waits (\`towerline agent restart\`)\n`,
      );
      return EXIT.error;
    }
    const body = (await res.json()) as { url?: string; open?: string; error?: string };
    if (!res.ok || body.url === undefined) throw new Error(body.error ?? `the agent answered ${res.status}`);
    io.out(`${body.url}\n`);
    if (args.includes("--no-open")) return EXIT.ok;
    // Never opened with the key: an agent that gives no ticket isn't opened.
    if (body.open === undefined) {
      io.err("towerline dashboard: the agent gave no address to open it at: open the address above\n");
      return EXIT.ok;
    }
    const opener = sys.platform === "darwin" ? "open" : "xdg-open";
    // Opened with a ticket, good once for a minute, not the key: another user can read a command line while it runs.
    // `xdg-open` may run the browser itself: in the background, its outputs elsewhere, so it holds nothing up.
    const command =
      opener === "open"
        ? [opener, body.open]
        : [
            "sh",
            "-c",
            'command -v xdg-open >/dev/null || exit 127; xdg-open "$1" >/dev/null 2>&1 </dev/null &',
            "sh",
            body.open,
          ];
    const opened = await sys.exec(command).catch(() => ({ code: 127 }));
    if (opened.code !== 0) {
      io.err(`towerline dashboard: couldn't open it in the browser (\`${opener}\`): open the address above\n`);
    }
    return EXIT.ok;
  } catch (error) {
    io.err(`towerline dashboard: ${(error as Error).message}\n`);
    return EXIT.error;
  }
}

const MACHINES_USAGE =
  "usage: towerline machines [--json] | machines add [name] [--may-push] [--only <project>]... | machines limit <name> <project>... | machines limit <name> --off | machines label <name> <label>... | machines label <name> --off | machines slots <name> <number> | machines slots <name> --off | machines pause <name> [--end] | machines resume <name> | machines rename <name> <new name> | machines remove <name> | machines remove --all";

const isOff = (rest: readonly string[]) => rest.length === 1 && rest[0] === "--off";
const areWords = (rest: readonly string[]) =>
  rest.length > 0 && rest.every((word) => word !== "" && !word.startsWith("-"));

/** What may stand after the machine's name, by what is asked of it. */
const AFTER_NAME: Readonly<Record<string, (rest: readonly string[]) => boolean>> = {
  add: (rest) => rest.length === 0,
  limit: (rest) => isOff(rest) || areWords(rest),
  label: (rest) => isOff(rest) || areWords(rest),
  slots: (rest) => isOff(rest) || (rest.length === 1 && /^\d{1,4}$/.test(rest[0] as string)),
  pause: (rest) => rest.length === 0 || (rest.length === 1 && rest[0] === "--end"),
  resume: (rest) => rest.length === 0,
  rename: (rest) => rest.length === 1,
  remove: (rest) => rest.length === 0,
};

/** `towerline machines`: every machine that shares this queue, with how it is; or one added, changed, paused or removed. */
export async function machines(
  args: readonly string[],
  io: Io,
  sys: System,
  now: () => number = Date.now,
  pollMs = 1000,
): Promise<number> {
  const asked = args[0] === "add" ? addOptions(args) : { words: [...args], mayPush: false };
  const { mayPush, only } = asked;
  const [what, name, ...rest] = asked.words;
  const list = what === undefined || (what === "--json" && name === undefined);
  const all = what === "remove" && name === "--all";
  const named = name === undefined ? what === "add" : all || !name.startsWith("-");
  const off = isOff(rest);
  if (!list && (!Object.hasOwn(AFTER_NAME, what) || !named || AFTER_NAME[what]?.(rest) !== true)) {
    io.err(`towerline machines: ${MACHINES_USAGE}\n`);
    return EXIT.usage;
  }
  const dir = folder(sys.env, sys.platform, sys.home);
  try {
    await ensureAgent(dir, { self: sys.self, start: starter(sys) });
    const client = new AgentClient(paths(dir).socket);
    const projects = await projectsAsked(only ?? (what === "limit" && !off ? rest : []), sys);
    const its = (path: string, body?: unknown) => [`/${encodeURIComponent(name as string)}/${path}`, body] as const;
    const asks: Record<string, () => readonly [path: string, body: unknown]> = {
      add: () => [
        "",
        {
          ...(name === undefined ? {} : { name }),
          ...(mayPush ? { mayPush } : {}),
          ...(only === undefined ? {} : { only: projects }),
          // Someone is here to type a number, and this command waits: a machine may ask by name.
          ...((["stdin", "stdout", "stderr"] as const).every((stream) => sys.terminal(stream)) ? { waits: true } : {}),
        },
      ],
      limit: () => its("limit", { only: off ? null : projects }),
      label: () => its("label", { labels: off ? [] : rest }),
      slots: () => its("slots", { most: off ? null : Number(rest[0]) }),
      pause: () => its("pause", { paused: true, end: rest[0] === "--end" }),
      resume: () => its("pause", { paused: false }),
      rename: () => its("rename", { name: rest[0] }),
      remove: () => (all ? ["/remove", undefined] : its("remove")),
    };
    const [path, body] = asks[what ?? ""]?.() ?? ["", undefined];
    const res = await client.request(list ? "GET" : "POST", `/v1/machines${path}`, body, AbortSignal.timeout(10_000));
    const said = (await res.json()) as MachinesView &
      Added &
      Limited &
      Labelled &
      SlotsSaid &
      Paused & { removed: string[]; away?: string[]; error?: string };
    // One from before codes answers with a line, or has no such path, or wants a name.
    // One from before limits makes a code with none: it is said nowhere, so no machine joins with it.
    const before =
      what === "add" &&
      ((said.code === undefined && (res.ok || (res.status === 400 && name === undefined))) ||
        (res.ok && only !== undefined && !Array.isArray(said.projects)));
    if (!res.ok || before) {
      const old = before || (res.status === 404 && said.error?.startsWith("no such endpoint"));
      throw new Error(
        old
          ? "the agent is from before this: `towerline agent restart`"
          : (said.error ?? `the agent answered ${res.status}`),
      );
    }
    if (list) io.out(what === "--json" ? `${JSON.stringify(said)}\n` : machinesText(said, now()));
    else if (what === "add") {
      const watched = sys.terminal("stdout");
      const { before, after } = addedText(name, mayPush, said, watched);
      io.err(before);
      io.out(`${watched ? "  " : ""}towerline join ${said.code}\n`);
      io.err(after);
      if (watched) return await joins(name, said, client, io, sys, now, pollMs);
    } else if (what === "limit") io.err(limitedText(name as string, said));
    else if (what === "label") io.err(labelledText(said));
    else if (what === "slots") io.err(slotsText(name as string, off ? null : Number(rest[0]), said));
    else if (what === "pause") io.err(pausedText(said, rest[0] === "--end"));
    else if (what === "resume") io.err(`✓ ${said.name} gets jobs again\n`);
    else if (what === "rename") io.err(`✓ ${name} is ${rest[0]} now\n`);
    else if (all) {
      const { removed, away = [] } = said;
      const those =
        removed.length === 0 ? "there was no machine to remove" : `${removed.join(", ")} may connect no more`;
      io.err(`towerline machines: ${those}. This one has a new certificate: add again those you keep\n`);
      if (away.length > 0)
        io.err(
          `towerline machines: ${away.join(", ")} ${away.length === 1 ? "isn't" : "aren't"} connected, and can't hear of it. One that hosted a standby of this machine's before may have it still: \`towerline config unset router\` there ends that\n`,
        );
    } else io.err(`towerline machines: ${name} may connect no more\n`);
    return EXIT.ok;
  } catch (error) {
    io.err(`towerline machines: ${(error as Error).message}\n`);
    return EXIT.error;
  }
}

/** What `machines add` was given: its words, and its options, which may stand anywhere among them. */
function addOptions(args: readonly string[]): { words: string[]; mayPush: boolean; only?: string[] } {
  const words: string[] = [];
  const only: string[] = [];
  let mayPush = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    const next = args[i + 1];
    if (arg === "--may-push") mayPush = true;
    // With no project after it, it is left among the words: a mistake, never a machine with no limit.
    else if (arg === "--only" && next !== undefined && next !== "" && !next.startsWith("-")) {
      only.push(next);
      i++;
    } else words.push(arg);
  }
  return { words, mayPush, ...(only.length === 0 ? {} : { only }) };
}

/** The projects as they were given, but this folder's (`.`), which only this command knows: its repository's address. */
async function projectsAsked(given: readonly string[], sys: System): Promise<string[]> {
  if (!given.includes(".")) return [...given];
  const { repo } = await madeFor({}, sys);
  if (repo === undefined) throw new Error("`.` is this folder's repository: it has no remote, or isn't one");
  return given.map((project) => (project === "." ? repo : project));
}

/** What a machine's limit changed, a line each. */
function limitedText(name: string, { projects, mayPush, running, waiting }: Limited): string {
  const what =
    projects === null
      ? "may run every project"
      : `runs only ${repositoryNames(projects)
          .map((its, i) => {
            const whole = shownRepository(projects[i] as string);
            return printable(its === whole ? its : `${its} (${whole})`);
          })
          .join(", ")}`;
  return [
    `✓ ${name} ${what} from now on`,
    ...(mayPush && projects !== null
      ? ["  It may push, so what it pushes of these runs here, and can read what this machine can, other projects too"]
      : []),
    ...running.map((job) => `  ${title(job)} runs there now, and will finish`),
    ...waiting.map(nowhereText),
    "",
  ].join("\n");
}

const nowhereText = (job: Waiting) => `  ${title(job)} waits, and can run nowhere now: \`towerline cancel ${job.id}\``;

/** How many of a machine's slots are used now, and which jobs that leaves with nowhere to run. `slots`: this machine's own. */
function slotsText(name: string, most: number | null, { waiting, slots }: SlotsSaid): string {
  const count = (n: number) => `${n} slot${n === 1 ? "" : "s"}`;
  const its = most === null ? "uses all the slots it has" : `uses at most ${count(most)}`;
  const now = `${slots === undefined ? its : `has ${count(slots)}`} from now on`;
  const unset = slots !== undefined && most === null ? ": its own setting is gone" : "";
  return [`✓ ${name} ${now}${unset}`, ...waiting.map(nowhereText), ""].join("\n");
}

/** That a machine rests, what becomes of what it runs, and what waits for it. */
function pausedText({ name, running, waiting }: Paused, ends: boolean): string {
  return [
    `✓ ${name} is paused: it gets no job until \`towerline machines resume ${name}\``,
    ...running.map((job) => `  ${title(job)} runs there now, and ${ends ? "is asked to stop" : "will finish"}`),
    ...waiting.map((job) => `  ${title(job)} waits for it`),
    "",
  ].join("\n");
}

/** What a machine's labels are now, and what they were when that is something else. */
function labelledText({ name, labels, before, waiting = [] }: Labelled): string {
  const were = labels.join() === before.join() ? "as before" : `before: ${labelsText(before)}`;
  return [`✓ ${name} has ${labelsText(labels)} now (${were})`, ...waiting.map(nowhereText), ""].join("\n");
}

/** What the agent says of a machine it made a code for. */
interface Added extends Adding {
  /** The agent's version, which the other machine needs too. */
  version: string;
  /** Where this machine listens, when adding this one turned it on. */
  listening?: string;
}

/** What to do with the code that adds a machine, before it and after it. `watched`: this command waits for the machine. */
function addedText(
  name: string | undefined,
  mayPush: boolean,
  { version, listening, tailscale, projects, ...called }: Added,
  watched: boolean,
) {
  const names = namesToJoin(called);
  const on =
    listening === undefined
      ? ""
      : `This machine now listens on ${inWords(listening)} (found by itself; \`towerline config unset listen\` turns it off).\n\n`;
  const runs = projects ? `runs only ${projects.map((one) => printable(shownRepository(one))).join(", ")}, and ` : "";
  // What it pushes runs here, as this user: no limit holds that.
  const pushes = projects ? "of those, which can read what this one can" : "";
  const can = `It ${runs}can read the code of the jobs it runs${mayPush ? `, and have this one run any commit ${pushes}`.trimEnd() : ""}`;
  return {
    before:
      `${on}On ${name ?? "the other machine"}, with git and Towerline ${version} (https://towerline.dev/docs/quickstart), run this.\n` +
      "It works once, for 15 minutes:\n\n",
    after:
      (names.length === 0 ? "" : "\n") +
      names.map(({ where, name }) => `Or, ${where}, while this waits: \`towerline join ${name}\`\n`).join("") +
      `\n${can}: add only a machine of yours.\n` +
      (tailscale === undefined
        ? ""
        : "Tailscale runs here: `towerline config set listen` has your machines connect over it too. Then add this one again.\n") +
      (watched ? "" : "`towerline machines` says when it is connected.\n"),
  };
}

/** Waits for the machine a code was made for, and says when it joined and when it is connected. */
async function joins(
  asked: string | undefined,
  { id, until, ...called }: Added,
  client: AgentClient,
  io: Io,
  sys: System,
  now: () => number,
  pollMs: number,
): Promise<number> {
  const get = async <T>(path: string) =>
    (await (await client.request("GET", path, undefined, AbortSignal.timeout(10_000))).json()) as T;
  const asks = byNumber(io, sys, now, namesToJoin(called).length > 0, async (n, number) => {
    const res = await client.request("POST", `/v1/joins/${id}`, { n, number }, AbortSignal.timeout(10_000));
    return ((await res.json()) as { right: boolean | null }).right;
  });
  io.err(`\nWaiting for ${asked ?? "it"}… (Ctrl-C stops waiting; the code stays good)\n`);
  for (let seen = 0; ; await Bun.sleep(pollMs)) {
    // The name first: a machine that joined is in a list asked for after.
    const [joining, view] = await get<Joining>(`/v1/joins/${id}`)
      .then(async (joining) => [joining, await get<MachinesView>("/v1/machines")] as const)
      .catch(() => {
        const its = `If ${asked ?? "it"} hadn't joined yet, its code is no longer good: add it again`;
        throw new Error(`the agent stopped. ${its}`);
      });
    const { name } = joining;
    asks(joining);
    const machine = view.machines.find((m) => !m.here && m.name === name);
    if (machine?.connected === true) {
      const { system, arch, slots, version } = machine;
      const its = view.machines.find((m) => m.here)?.version ?? VERSION;
      const can = version === its ? "" : `. It gets no job yet: upgrade ${olderOf(version as string, its)}`;
      io.err(`✓ ${name} is connected: ${system} ${arch}, ${atOnce(slots as number)}${can}\n`);
      if (asked === undefined) io.err(`To call it otherwise: \`towerline machines rename ${name} <new name>\`\n`);
      return EXIT.ok;
    }
    if (name !== null && machine === undefined) throw new Error(`${name} was removed`);
    // One whose agent runs connects at once: said only when it doesn't.
    if (machine !== undefined && ++seen === 2) io.err(`✓ ${name} joined. Its agent isn't connected yet\n`);
    if (now() < until) continue;
    if (machine !== undefined) {
      throw new Error(
        `${name} joined, but no agent of its connected: run \`towerline agent install\` there (on a phone: \`towerline agent\`, left open). \`towerline machines\` says when it is`,
      );
    }
    const [who, again] = asked === undefined ? ["no machine joined", ""] : [`${asked} didn't join`, ` ${asked}`];
    throw new Error(`${who} within 15 minutes: \`towerline machines add${again}\` makes another code`);
  }
}

/** How long a machine has to join once its person said yes there: its agent may have to start first. The code made here is used by then. */
const TAKEN_MS = 30_000;

/**
 * Has a person type the number of each machine that asks to join by name, as the wait goes on: given how it is each time
 * it is asked. What is typed is for the machine it was asked for: once that asks no more, it is for none.
 */
function byNumber(
  io: Io,
  sys: System,
  now: () => number,
  open: boolean,
  typed: (n: number, number: string | null) => Promise<boolean | null>,
): (joining: Joining) => void {
  let asking: Asking | undefined;
  /** Since when one whose person said yes there is joining. */
  let taken: number | undefined;
  /** The last one refused here: a wait that was asked before says it still. */
  let refused = 0;
  let reading = false;
  const question = "Type the number it shows, or only Enter to refuse it: ";
  const read = async () => {
    reading = true;
    while (asking?.state === "waits") {
      const line = await sys.line();
      // No one types here any more: it isn't asked again.
      if (line === undefined) return;
      // For the machine that asks now, which may not be the one that did as the line began: a number is one machine's.
      const its = asking;
      if (its?.state !== "waits") break;
      const number = line.trim() === "" ? null : line;
      const right = await typed(its.n, number).catch(() => null);
      if (right === true) {
        io.err(`${RIGHT(line.replace(/\s/g, ""))}. Now say yes there\n`);
        break;
      }
      if (number === null) {
        refused = its.n;
        asking = undefined;
        io.err("It was refused\n");
      } else if (right === false) {
        io.err(
          `That isn't the number of the machine that asks here. If it is what your new machine shows, another one is in between.\n${question}`,
        );
      }
    }
    reading = false;
  };
  return (joining) => {
    // Its person said yes there: it joins now, and none asks after it.
    if (joining.taken) {
      if (taken === undefined) {
        io.err("It said yes, and is joining. The code above opens nothing any more\n");
        taken = now();
      }
      asking = undefined;
      if (joining.name === null && now() - taken > TAKEN_MS) {
        throw new Error("a yes was said there, but the machine didn't join: `towerline machines add` again");
      }
      return;
    }
    const before = asking;
    asking = joining.asking?.n === refused ? undefined : joining.asking;
    if (before !== undefined && asking?.n !== before.n && joining.name === null) io.err("\nIt asks no more\n");
    if (asking !== undefined && asking.n !== before?.n) {
      const { name, system, arch, from } = asking;
      // The name is its own word for itself, chosen to look like anything: quoted, and never at the start of a line.
      io.err(`\nA machine that calls itself "${name}" (${system} ${arch}), at ${from}, asks to join.\n${question}`);
    }
    if (asking?.state === "waits" && !reading) void read();
    if (open && !joining.open && joining.name === null) {
      open = false;
      io.err("\nNo machine may join by name any more here: use the code above, or start again\n");
    }
  };
}
