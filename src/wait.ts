import { ONCE_BACK } from "./again.ts";
import type { CommitHere } from "./api.ts";
import { gitWith } from "./checkout.ts";
import { EXIT, type Io } from "./cli.ts";
import { AgentClient, ensureAgent } from "./client.ts";
import { title } from "./history.ts";
import { FINAL, type Job } from "./model.ts";
import type { CommitThere } from "./network.ts";
import { folder, paths } from "./paths.ts";
import { asJob, type PushedCommit } from "./pushed.ts";
import { duration, printable } from "./run.ts";
import { starter } from "./service.ts";
import type { System } from "./system.ts";
import { type StatusView, statusView } from "./views.ts";

/*
 * `towerline wait` (docs/plan/commits.md › Waiting for a commit): says how each job of a commit ends, and exits once
 * all have. What can't be known is never said to have passed, nor to have failed: it has an exit code of its own.
 */

const USAGE = "usage: towerline wait [--commit <sha>] [--timeout 30m] [--json]";

/** How long the first job may take to come: a watched branch's comes up to 30 seconds after the push, once fetched. */
const FIRST_MS = 60_000;

/** How long an agent that went away may take to be there again. */
const AGENT_MS = 60_000;

/** How often the agent is asked. */
const ASK_MS = 1000;
/** How many times less often its standby is asked. */
const ASK_STANDBY = 5;

/** How a commit's jobs ended: `unknown` when it can't be said. */
export type Verdict = "passed" | "failed" | "unknown";

/** What `towerline wait --json` prints. */
export interface WaitView {
  schema: 1;
  commit: string;
  result: Verdict;
  /** Why it can't be said how they ended; null when it can. */
  why: string | null;
  /** The last job of each name, in the order they came, as `towerline status --json` has a job. */
  jobs: (StatusView["job"] & {
    /** Whether its failure is allowed (`continue-on-error`): it doesn't count. */
    allowed: boolean;
  })[];
  /** Jobs that should have run and never came to the queue: their run was over first. */
  neverRan: { project: string; name: string }[];
  /** The router that has them, when they were pushed there from this machine; null when this one has. */
  router: string | null;
}

/** A commit's jobs that count, and whether more may come. */
export interface CommitNow {
  /** The last job of each name, by project. */
  jobs: Job[];
  allowed: ReadonlySet<string>;
  neverRan: { project: string; name: string }[];
  /** Whether all of them ended, and no run of the commit goes on. */
  over: boolean;
  /** Whether a run of the commit, or a job, came at all. */
  came: boolean;
}

/** Whether a run's jobs have this one: by its name, or an entry of its matrix by the job's (`ci/test (1)`). */
export const plans = (planned: readonly string[], name: string) =>
  planned.some((job) => name === job || name.startsWith(`${job} (`));

/**
 * Whether a run that goes on is still to queue a job of this name: one that came since it began isn't to come, but for one
 * that only waited as that run was cut short.
 */
export const isToCome = (
  { runs }: Pick<CommitHere, "runs">,
  job: Pick<Job, "project" | "name" | "createdAt" | "cut" | "run">,
): boolean =>
  runs.some(
    (run) =>
      run.going &&
      ((job.cut === true && job.run === run.id) ||
        (run.project === job.project && plans(run.left, job.name) && job.createdAt < run.beganAt)),
  );

/** What there is of a commit, from what the agent has of it, and its router. */
export function commitNow({ jobs, runs, fetching }: Pick<CommitHere, "jobs" | "runs" | "fetching">): CommitNow {
  const last = new Map<string, Job>();
  for (const job of jobs) {
    // Where the last one is in the order, not the first of its name.
    const key = JSON.stringify([job.project, job.name]);
    last.delete(key);
    last.set(key, job);
  }
  const never = new Map<string, { project: string; name: string }>();
  for (const [i, run] of runs.entries()) {
    if (run.going) continue;
    for (const name of run.left) {
      // A later run has it as its own, to settle or not.
      const again = runs.slice(i + 1).some((other) => other.project === run.project && plans(other.planned, name));
      // Its run went away before it could say that the job ended. The name is an entry's, once its matrix was known.
      const came = jobs.some((j) => j.project === run.project && j.name === name && j.createdAt >= run.beganAt);
      if (!again && !came) never.set(JSON.stringify([run.project, name]), { project: run.project, name });
    }
  }
  const counted = [...last.values()];
  return {
    jobs: counted,
    allowed: new Set(runs.flatMap((run) => run.allowed)),
    neverRan: [...never.values()],
    came: runs.length + jobs.length > 0,
    over: !fetching && runs.every((run) => !run.going) && counted.every((job) => FINAL.has(job.state)),
  };
}

/** Whether a job that ended doesn't count against its commit. */
export const fine = (job: Job, allowed: ReadonlySet<string>) =>
  job.state === "passed" || (job.state === "failed" && allowed.has(job.id));

/** A job that ended, in words: how, and for one that didn't pass what shows its log. `there`: those its router keeps. */
export function endedLine(job: Job, allowed: ReadonlySet<string>, there: ReadonlySet<string> = new Set()): string {
  const ran = job.startedAt === null || job.endedAt === null ? "" : ` in ${duration(job.endedAt - job.startedAt)}`;
  const code = job.exitCode === null || job.state !== "failed" ? "" : ` (exit ${job.exitCode})`;
  const line = `${job.state.padEnd(8)}  ${title(job)}  ${job.id}${ran}${code}`;
  if (job.state === "passed") return line;
  if (job.replacedBy !== undefined) return `${line}: replaced by a newer run, ${printable(job.replacedBy)}`;
  const log = job.log === null && !there.has(job.id) ? "it kept no log" : `towerline logs ${job.id}`;
  return `${line}${allowed.has(job.id) ? ", which its run allows" : ""}: ${log}`;
}

/** How a commit's jobs ended, in a line. */
function sumLine(commit: string, { jobs, allowed, neverRan }: CommitNow): string {
  const bad = jobs.filter((job) => !fine(job, allowed)).length;
  const its = `${jobs.length} job${jobs.length === 1 ? "" : "s"}`;
  const at = commit.slice(0, 12);
  // A run came, and each of its jobs was skipped by its own `if:`.
  if (jobs.length + neverRan.length === 0) return `${at} passed: no job had to run`;
  if (bad + neverRan.length === 0) {
    const spared = jobs.filter((job) => job.state !== "passed").length;
    return `${at} passed: ${its}${spared === 0 ? "" : ` (${spared} failed, which its run allows)`}`;
  }
  const said = [
    ...(bad === 0 ? [] : [`${bad} of its ${its} didn't pass`]),
    ...(neverRan.length === 0 ? [] : [`${neverRan.length} never ran`]),
  ];
  return `${at} didn't pass: ${said.join(", ")}`;
}

/** What `--json` prints of a commit's jobs: how they ended, or why that isn't known. */
export function waitView(
  commit: string,
  { jobs, allowed, neverRan }: CommitNow,
  why?: string,
  router: string | null = null,
): WaitView {
  const failed = neverRan.length > 0 || jobs.some((job) => !fine(job, allowed));
  return {
    schema: 1,
    commit,
    result: why !== undefined ? "unknown" : failed ? "failed" : "passed",
    why: why ?? null,
    jobs: jobs.map((job) => ({ ...statusView(job).job, allowed: allowed.has(job.id) })),
    neverRan,
    router,
  };
}

/** How far apart two clocks are that say the same: an answer takes a moment to come. */
const SAME_CLOCK_MS = 5_000;

/**
 * The jobs and runs of a commit that this machine pushed to its router, beside its own, as one agent has them. The
 * router's times are made this machine's: which job of a name is the last is told by them.
 */
export function together(
  here: Pick<CommitHere, "jobs" | "runs" | "fetching">,
  there: PushedCommit,
  now = Date.now(),
): Pick<CommitHere, "jobs" | "runs" | "fetching"> {
  const by = Math.abs(now - there.now) < SAME_CLOCK_MS ? 0 : now - there.now;
  const at = <T extends number | null>(time: T) => (time === null ? time : time + by) as T;
  const jobs = there.jobs.map(asJob).map((job) => ({
    ...job,
    ...{ createdAt: at(job.createdAt), startedAt: at(job.startedAt), endedAt: at(job.endedAt) },
  }));
  const runs = there.runs.map((run) => ({ ...run, beganAt: at(run.beganAt) }));
  return {
    jobs: [...here.jobs, ...jobs].sort((a, b) => a.createdAt - b.createdAt),
    runs: [...here.runs, ...runs].sort((a, b) => a.beganAt - b.beganAt),
    fetching: here.fetching || there.fetching,
  };
}

/** What its router has of a commit pushed from here, or why it can't say; nothing when it may not be asked. */
async function askRouter(client: AgentClient, commit: string): Promise<CommitThere | undefined> {
  const res = await client.request("GET", `/v1/pushed?commit=${commit}`, undefined, AbortSignal.timeout(6000));
  if (!res.ok) throw new Error(`the agent answered ${res.status}`);
  return ((await res.json()) as { pushed: CommitThere | null }).pushed ?? undefined;
}

interface Options {
  commit?: string;
  timeoutMs?: number;
  json: boolean;
}

const UNITS: Readonly<Record<string, number>> = { s: 1000, m: 60_000, h: 3_600_000 };

function parse(args: readonly string[]): Options | string {
  const options: Options = { json: false };
  for (let i = 0; i < args.length; i++) {
    const [flag, joined] = (args[i] as string).split(/=(.*)/s, 2) as [string, string | undefined];
    if (flag === "--json" && joined === undefined) options.json = true;
    else if (flag === "--commit" || flag === "--timeout") {
      const value = joined ?? args[++i];
      if (value === undefined || value === "" || value.startsWith("-")) return `\`${flag}\` needs a value; ${USAGE}`;
      if (flag === "--commit") options.commit = value;
      else {
        const match = /^([1-9][0-9]{0,6})([smh])$/.exec(value);
        if (match === null) return "`--timeout` is seconds, minutes or hours: `90s`, `30m`, `2h`";
        options.timeoutMs = Number(match[1]) * (UNITS[match[2] as string] as number);
      }
    } else return `unknown argument \`${printable(args[i] as string)}\`; ${USAGE}`;
  }
  return options;
}

/** The full id of the commit asked for, or why there is none. */
export async function commitOf(asked: string | undefined, sys: System): Promise<{ commit: string } | { why: string }> {
  const { code, out } = await gitWith(sys.env)(
    ["rev-parse", "--verify", "--quiet", "--end-of-options", `${asked ?? "HEAD"}^{commit}`],
    sys.cwd,
  );
  if (code === 0 && out !== "") return { commit: out };
  // One this repository doesn't have, or from outside of any: by its full id.
  if (asked !== undefined && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(asked)) return { commit: asked };
  if (asked === undefined) return { why: "no repository with a commit is here: `--commit` with a full id says which" };
  return { why: `\`${printable(asked)}\` is no commit here: give its full id, or run this in its repository` };
}

/** How long each wait of `towerline wait` is, short in tests. */
export interface WaitTimes {
  firstMs?: number;
  agentMs?: number;
  askMs?: number;
}

/** `towerline wait`: prints each job of a commit as it ends, and exits with their result once all have. */
export async function wait(
  args: readonly string[],
  io: Io,
  sys: System,
  { firstMs = FIRST_MS, agentMs = AGENT_MS, askMs = ASK_MS }: WaitTimes = {},
): Promise<number> {
  const say = (line: string) => io.err(`towerline wait: ${line}\n`);
  const options = parse(args);
  if (typeof options === "string") {
    say(options);
    return EXIT.usage;
  }
  const found = await commitOf(options.commit, sys);
  if ("why" in found) {
    say(found.why);
    return EXIT.usage;
  }
  const { commit } = found;
  const began = Date.now();
  let now: CommitNow = { jobs: [], allowed: new Set(), neverRan: [], over: false, came: false };
  /** The router that took the commit's push from here, once it said how it goes, and the jobs whose logs it keeps. */
  let router: string | null = null;
  let logsThere = new Set<string>();
  /** The jobs it has, and whether one of the commit's never ran there. */
  let idsThere = new Set<string>();
  let neverThere = false;
  /** That router is this machine's standby: what it ran comes here, and nobody types there. */
  let isStandby = false;
  /** Since when a first job is waited for: anew once its standby is gone, as this machine may run a push that one left. */
  let since = began;
  /** Ends it: with the jobs' result, or with why it can't be said. */
  const end = (why?: string): number => {
    const view = waitView(commit, now, why, router);
    if (why !== undefined) say(why);
    if (options.json) io.out(`${JSON.stringify(view)}\n`);
    else if (why === undefined) {
      for (const job of now.neverRan)
        io.out(`${"never ran".padEnd(8)} ${title(job)}  its run ended before it ran this commit\n`);
      io.out(`${sumLine(commit, now)}\n`);
      if (view.result === "failed") {
        const its = options.commit === undefined ? "" : ` --commit ${commit}`;
        const own = now.jobs.filter((job) => !fine(job, now.allowed) && !idsThere.has(job.id));
        if (router === null) say(`\`towerline rerun --failed${its}\` runs those that didn't pass again`);
        else {
          for (const job of own) say(`\`towerline rerun ${job.id}\` runs ${title(job)} again, which ran here`);
          if (view.jobs.some((job) => idsThere.has(job.id) && job.state !== "passed" && !job.allowed) || neverThere) {
            const on = isStandby ? ONCE_BACK : `on ${printable(router)}, in the repository,`;
            say(`\`towerline rerun --failed --commit ${commit}\` ${on} runs those that didn't pass again`);
          }
        }
      }
    }
    return { passed: EXIT.ok, failed: EXIT.error, unknown: EXIT.unknown }[view.result];
  };
  const dir = folder(sys.env, sys.platform, sys.home);
  try {
    await ensureAgent(dir, { self: sys.self, start: starter(sys) });
  } catch (error) {
    return end((error as Error).message);
  }
  const client = new AgentClient(paths(dir).socket);
  const short = commit.slice(0, 12);
  const said = new Set<string>();
  const seen = new Set<string>();
  let waiting = "";
  let startedAt: number | undefined;
  /** Since when no agent answers, and since when the router can't be asked. */
  let away: number | undefined;
  let routerAway: number | undefined;
  for (;;) {
    let here: CommitHere | undefined;
    let there: CommitThere | undefined;
    try {
      const res = await client.request("GET", `/v1/commits/${commit}`, undefined, AbortSignal.timeout(5000));
      if (res.status === 404) {
        const version = (await client.info())?.version ?? "an older one";
        return end(
          `the agent (Towerline ${version}) is from before \`wait\`: \`towerline agent restart\` has this version's take over`,
        );
      }
      if (!res.ok) throw new Error(`the agent answered ${res.status}`);
      const its = (await res.json()) as CommitHere;
      if (its.pushed === true) there = await askRouter(client, commit);
      here = its;
    } catch (error) {
      if (away === undefined) say(`the agent went away (${(error as Error).message}): waiting for it to be back`);
      away ??= Date.now();
      if (Date.now() - away >= agentMs) return end("the agent didn't come back: how the jobs ended isn't known");
    }
    if (here !== undefined) {
      if (startedAt !== undefined && startedAt !== here.startedAt) say("the agent started again: going on");
      startedAt = here.startedAt;
      if (isStandby && here.standby !== true) since = Date.now();
      isStandby = here.standby === true;
      // What its standby had of it is here by now.
      if (here.router === null) router = null;
      away = undefined;
      if (here.router !== null && there === undefined) {
        now = commitNow(here);
        const its = printable(here.router);
        return end(`its jobs are on this machine's router: run \`towerline wait --commit ${commit}\` on ${its}`);
      }
    }
    if (there !== undefined && "why" in there) {
      router = there.router;
      const at = `the router ${printable(router)}`;
      if (routerAway === undefined) say(`${at} can't be asked (${printable(there.why)}): waiting for it`);
      routerAway ??= Date.now();
      if (Date.now() - routerAway >= agentMs) return end(`${at} can't be asked: how the jobs ended isn't known`);
      // What this machine has of the commit isn't all of it.
      here = undefined;
    }
    if (here !== undefined) {
      let nothingThere = false;
      if (there !== undefined && "jobs" in there) {
        routerAway = undefined;
        router = there.router;
        nothingThere = there.jobs.length + there.runs.length === 0;
        // This machine has another router since (or that one another name), and this one knows nothing of the push.
        if (nothingThere && !there.fetching && here.router !== router) {
          now = commitNow(here);
          router = here.router;
          const its = printable(`${router}`);
          return end(
            `its jobs are on the router it was pushed to: run \`towerline wait --commit ${commit}\` on ${its}`,
          );
        }
        idsThere = new Set(there.jobs.map((job) => job.id));
        neverThere = commitNow({ ...there, jobs: there.jobs.map(asJob) }).neverRan.length > 0;
        logsThere = new Set(there.jobs.filter((job) => job.log === true).map((job) => job.id));
        now = commitNow(together(here, there));
      } else now = commitNow(here);
      if (!options.json) {
        for (const job of now.jobs.filter((job) => FINAL.has(job.state) && !said.has(job.id))) {
          // Its run says a moment later whether it allows that: one that failed is said at the next look.
          if (job.state === "failed" && !seen.has(job.id) && !now.over) {
            seen.add(job.id);
            continue;
          }
          said.add(job.id);
          io.out(`${endedLine(job, now.allowed, logsThere)}\n`);
        }
      }
      const none = now.jobs.length + now.neverRan.length === 0;
      // What this machine ran of the commit says nothing of a push that its router ran nothing of.
      if (now.over && now.came && !nothingThere) return end();
      // A standby lets a push lie for a moment, in case a hook runs it here, and is looked at now and then only.
      const patience = isStandby ? 2 * firstMs : firstMs;
      if (now.over && Date.now() - since >= patience) {
        if (nothingThere && !isStandby) {
          return end(
            `the router ${printable(`${router}`)} took the push of ${short} and ran no job: its agent's log says why`,
          );
        }
        return end(
          `no job of ${short} came within ${duration(patience)}: is it pushed, and does a hook or \`watch:\` run its jobs?`,
        );
      }
      const left = now.jobs.filter((job) => !FINAL.has(job.state));
      const what = none
        ? "its first job"
        : left.length === 0
          ? "its next job"
          : left.map((j) => printable(j.name)).join(", ");
      if (what !== waiting) say(`${short}: waiting for ${what}`);
      waiting = what;
    }
    const spent = Date.now() - began;
    if (options.timeoutMs !== undefined && spent >= options.timeoutMs) {
      return end(`${short}: not over after ${duration(options.timeoutMs)} (\`--timeout\`)`);
    }
    // Each question starts a program where its standby is.
    const pause = isStandby ? ASK_STANDBY * askMs : askMs;
    await Bun.sleep(Math.min(pause, (options.timeoutMs ?? Number.POSITIVE_INFINITY) - spent));
  }
}
