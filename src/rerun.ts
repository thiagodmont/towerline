import { existsSync } from "node:fs";
import { join } from "node:path";
import { cannot, ONCE_BACK } from "./again.ts";
import type { CommitHere } from "./api.ts";
import { type Git, gitWith, remoteAddress, repositories } from "./checkout.ts";
import { EXIT, type Io } from "./cli.ts";
import { AgentClient } from "./client.ts";
import { repoUrl } from "./codehost.ts";
import { findJob } from "./commands.ts";
import { readConfig } from "./config.ts";
import { title } from "./history.ts";
import { jobNamed } from "./jobs.ts";
import { type Again, FINAL, type Job } from "./model.ts";
import { folder, paths } from "./paths.ts";
import { MACHINE } from "./routing.ts";
import { printable, run } from "./run.ts";
import { commitFiles, readSettings, watchedBy } from "./settings.ts";
import type { System } from "./system.ts";
import { runBefore } from "./unfinished.ts";
import { commitNow, commitOf, fine, isToCome, plans } from "./wait.ts";
import { headOf } from "./watch.ts";
import { plan, readWorkflows, repoRoot } from "./workflows.ts";

/*
 * `towerline rerun` (docs/plan/commits.md › Running a job again): the same job, for the same commit, as a background
 * run of its repository. It is a `towerline run --detach` with what the queue kept of the job, so it goes where that
 * would.
 */

/** `towerline rerun --finish <run>`: what the agent starts for a run whose process is gone (`Unfinished`). */
interface Finish {
  finish: string;
}

const USAGE = "usage: towerline rerun <job> [--on TARGET], or towerline rerun --failed [--commit C] [--on TARGET]";

interface Options {
  job?: string;
  failed: boolean;
  commit?: string;
  on?: string;
}

function parse(args: readonly string[]): Options | Finish | string {
  if (args.length === 2 && args[0] === "--finish") return { finish: args[1] as string };
  const options: Options = { failed: false };
  for (let i = 0; i < args.length; i++) {
    const [flag, joined] = (args[i] as string).split(/=(.*)/s, 2) as [string, string | undefined];
    if (flag === "--failed" && joined === undefined) options.failed = true;
    else if (flag === "--commit" || flag === "--on") {
      const value = joined ?? args[++i];
      if (value === undefined || value === "" || value.startsWith("-")) return `\`${flag}\` needs a value; ${USAGE}`;
      options[flag === "--commit" ? "commit" : "on"] = value;
    } else if (flag.startsWith("-")) return `unknown option \`${printable(args[i] as string)}\`; ${USAGE}`;
    else if (options.job !== undefined) return USAGE;
    else options.job = args[i] as string;
  }
  if (options.failed === (options.job !== undefined)) return USAGE;
  if (options.commit !== undefined && !options.failed) return "`--commit` goes with `--failed`: a job has its own";
  return options;
}

/**
 * The top folders of a repository, and its remote's name in each: those that background runs start from, as their checkouts
 * say, its project's first, and this one. By its remote's address, as two projects may share a name. With a commit, those
 * alone that have it.
 */
async function* foldersOf(
  { project, repo, commit }: Pick<Job, "project" | "repo" | "commit">,
  sys: System,
  dir: string,
  /** Where it was run from, when that is known. */
  before?: string,
): AsyncGenerator<{ root: string; remote: string }> {
  const git = gitWith(sys.env);
  const known = repositories(paths(dir).checkouts);
  const here = repoRoot(sys.cwd);
  const roots = [
    ...(before === undefined ? [] : [before]),
    ...known.filter((one) => one.project === project).map((one) => one.root),
    ...(here === undefined ? [] : [here]),
    ...known.filter((one) => one.project !== project).map((one) => one.root),
  ];
  for (const root of new Set(roots)) {
    if (!existsSync(root)) continue;
    if (commit !== undefined && (await git(["cat-file", "-e", `${commit}^{commit}`], root)).code !== 0) continue;
    const remote = repo === undefined ? "origin" : await remoteOf(root, repo, git);
    if (remote !== undefined) yield { root, remote };
  }
}

/** What a folder calls the remote with this address, or nothing when it has none. */
async function remoteOf(root: string, repo: string, git: Git): Promise<string | undefined> {
  const remotes = (await git(["remote"], root)).out.split("\n").filter((name) => name !== "");
  for (const name of remotes) {
    // What git makes of it, and what the settings have: a watched branch's job has that, whatever `insteadOf` says.
    const asked = [
      ["remote", "get-url", name],
      ["config", "--get", `remote.${name}.url`],
    ];
    for (const { out } of await Promise.all(asked.map((args) => git(args, root)))) {
      // As it is written too: a job from before Towerline 0.30.0 has the relative path.
      if (repoUrl(out) === repo || (await remoteAddress(out, root, git)) === repo) return name;
    }
  }
  return undefined;
}

/** The first of them that has the job's commit. */
async function folderOf(
  job: Pick<Job, "project" | "repo"> & { commit: string },
  sys: System,
  dir: string,
  before?: string,
): Promise<{ root: string; remote: string } | undefined> {
  for await (const folder of foldersOf(job, sys, dir, before)) return folder;
  return undefined;
}

/** What a job was run for, as `towerline run` takes it. */
function madeFor(job: Pick<Job, "project" | "commit" | "branch" | "repo" | "pr">): string[] {
  const { project, commit, branch, repo, pr } = job;
  return [
    ...["--project", project],
    ...["--commit", commit as string],
    // For none, as git says it: else the run would take the branch its repository has checked out now.
    ...["--branch", branch ?? "HEAD"],
    ...(repo === undefined ? [] : ["--repo", repo]),
    ...(pr === undefined ? [] : ["--pr", pr.url ?? String(pr.number)]),
  ];
}

/**
 * What the runs of these jobs said once over the settings, for one run of them all: what all of them said alike, and
 * every lock. `apart`: the options they weren't alike in, where the settings hold then. `asked`: `rerun --on`.
 */
function once(all: readonly Partial<Again>[], asked?: string): { words: string[]; apart: string[] } {
  const apart: string[] = [];
  const alike = (option: "on" | "container" | "weight"): string[] => {
    const [first, ...others] = new Set(all.map((one) => one[option]));
    if (others.length > 0) apart.push(`--${option}`);
    return others.length > 0 || first === undefined ? [] : [`--${option}`, String(first)];
  };
  const words = [
    ...(asked === undefined ? alike("on") : ["--on", asked]),
    ...alike("container"),
    ...alike("weight"),
    ...[...new Set(all.flatMap(({ locks = [] }) => locks))].flatMap((lock) => ["--lock", lock]),
  ];
  return { words, apart };
}

/** `towerline rerun`: runs a job again, or the failed ones of a commit, for the same commit, in the background. */
export async function rerun(args: readonly string[], io: Io, sys: System): Promise<number> {
  const say = (line: string) => io.err(`towerline rerun: ${line}\n`);
  const options = parse(args);
  if (typeof options === "string") {
    say(options);
    return EXIT.usage;
  }
  const dir = folder(sys.env, sys.platform, sys.home);
  const client = new AgentClient(paths(dir).socket);
  try {
    if ("finish" in options) return await finish(options.finish, client, io, sys, dir);
    return options.failed
      ? await rerunFailed(options, client, io, sys, dir)
      : await rerunOne(options, client, io, sys, dir);
  } catch (error) {
    say((error as Error).message);
    return EXIT.error;
  }
}

/** Goes on with a run whose process is gone, as it was started. */
async function finish(id: string, client: AgentClient, io: Io, sys: System, dir: string): Promise<number> {
  const { run: its } = await runBefore(client, id);
  const { how, commit, repo } = its;
  const found = await folderOf(its, sys, dir, how.root);
  if (found === undefined) {
    io.err(
      `towerline rerun: no repository known here has ${commit.slice(0, 12)}${repo === undefined ? "" : ` of ${printable(repo)}`}: its folder is gone, or the commit is\n`,
    );
    return EXIT.error;
  }
  // As it was: its worktree may have had another name, and its folder may be on another branch by now.
  const as = ["--project", its.project, "--branch", its.branch ?? "HEAD"];
  return run(["--detach", "--finish", id, ...as, ...how.args], io, { ...sys, cwd: found.root });
}

async function rerunOne({ job: ref, on }: Options, client: AgentClient, io: Io, sys: System, dir: string) {
  const say = (line: string) => io.err(`towerline rerun: ${line}\n`);
  const job = await findJob({ io, client }, ref as string);
  if (typeof job === "number") {
    const router = job === EXIT.error ? readConfig(paths(dir)).router : undefined;
    if (router !== undefined) say("this machine's router has queued jobs too: run it there for one of its own");
    return job;
  }
  const what = `${title(job)} (${job.id})`;
  if (!FINAL.has(job.state)) {
    say(`${what} is ${job.state} still: \`towerline cancel ${job.id}\` stops it`);
    return EXIT.error;
  }
  const why = cannot(job);
  if (why !== undefined) {
    say(`can't run ${what} again: ${why}`);
    return EXIT.error;
  }
  const here = await commitHere(client, job.commit as string);
  const other = here.jobs.find((j) => j.project === job.project && j.name === job.name && !FINAL.has(j.state));
  if (other !== undefined || isToCome(here, job)) {
    const how = other === undefined ? "a run that goes on is to queue it" : `${other.id} is ${other.state}`;
    say(`${what} is there again already: ${how}`);
    return EXIT.error;
  }
  return start([job], [], io, sys, dir, on);
}

/** The failed jobs of a commit, together: those that didn't pass, and those that then never ran. */
async function rerunFailed({ commit: asked, on }: Options, client: AgentClient, io: Io, sys: System, dir: string) {
  const say = (line: string) => io.err(`towerline rerun: ${line}\n`);
  const found = await commitOf(asked, sys);
  if ("why" in found) {
    say(found.why);
    return EXIT.usage;
  }
  const { commit } = found;
  const short = commit.slice(0, 12);
  const here = await commitHere(client, commit);
  if (here.standby === true) {
    say(`none of its jobs is here: those that the standby ran can be run again ${ONCE_BACK}`);
    return EXIT.error;
  }
  if (here.router !== null) {
    say(
      `its jobs are on this machine's router: run \`towerline rerun --failed --commit ${commit}\` on ${printable(here.router)}`,
    );
    return EXIT.error;
  }
  const { jobs, allowed, neverRan } = commitNow(here);
  if (jobs.length + neverRan.length === 0) {
    say(`no job of ${short} is known here`);
    return EXIT.error;
  }
  const goesOn = (job: Job) => !FINAL.has(job.state) || isToCome(here, job);
  const failed = jobs.filter((job) => !goesOn(job) && !fine(job, allowed));
  // One that a run left may be another's, which goes on.
  const missing = neverRan.filter(
    ({ project, name }) => !here.runs.some((run) => run.going && run.project === project && plans(run.left, name)),
  );
  const left = jobs.filter(goesOn).length + neverRan.length - missing.length;
  if (left > 0) say(`${left} of its jobs run, wait or are to come still: those aren't run again`);
  if (failed.length + missing.length === 0) {
    say(`no job of ${short} failed`);
    return EXIT.ok;
  }
  let code: number = EXIT.ok;
  const able: Job[] = [];
  for (const job of failed) {
    const why = cannot(job);
    if (why === undefined) able.push(job);
    else say(`can't run ${title(job)} (${job.id}) again: ${why}`);
  }
  // The others go on without it: what waits for the commit then says that this one didn't pass.
  if (able.length + missing.length === 0) return EXIT.error;
  for (const project of new Set([...able, ...missing].map((job) => job.project))) {
    const its = able.filter((job) => job.project === project);
    // What the ones that never ran were for, and how, is as the project's others of this commit were.
    const others = jobs.filter((job) => job.project === project);
    const like = its.at(-1) ??
      others.findLast((job) => job.again !== undefined && "job" in job.again) ??
      others.at(-1) ?? { project, commit };
    const names = missing.filter((job) => job.project === project).map((job) => job.name);
    // A command of a background run is a run of its own; the project's jobs are one run, so that what several of them
    // need runs once, before them.
    const own = its.filter((job) => "folder" in (job.again as Again));
    for (const job of own) code = (await start([job], [], io, sys, dir, on)) || code;
    const rest = its.filter((job) => !own.includes(job));
    if (rest.length + names.length > 0) code = (await start(rest, names, io, sys, dir, on, like)) || code;
  }
  return code;
}

/** Why no folder here of the job's repository has its branch watched, or nothing when one has: as the agent goes by them. */
async function unwatched(job: Pick<Job, "project" | "repo" | "branch">, sys: System, dir: string) {
  let why: string | undefined;
  const { project, repo, branch = "" } = job;
  for await (const { root } of foldersOf({ project, ...(repo === undefined ? {} : { repo }) }, sys, dir)) {
    const its = readSettings(root);
    if (typeof its !== "string" && watchedBy(its.watch ?? {}, branch)?.set) return undefined;
    why ??= typeof its === "string" ? its : `\`${root}\` doesn't watch its branch`;
  }
  return why ?? "no folder of its repository is known here";
}

/**
 * Why jobs that a standby ran aren't what the watched branches run here, or nothing when they are: the settings of a folder here
 * watch the branch, and the set that the commit's own settings name for it has the jobs, or some that need them. What ran there is
 * what its copy says, and another's branch, or a job that only a person starts, isn't to be run by a click.
 */
async function otherThanWatched(
  root: string,
  like: Pick<Job, "project" | "repo" | "commit" | "branch">,
  jobs: readonly { job: string }[],
  sys: System,
  dir: string,
): Promise<string | undefined> {
  const why = await unwatched(like, sys, dir);
  if (why !== undefined) return why;
  const { commit, branch = "" } = like;
  const files = await commitFiles(root, commit as string, sys.env);
  const own = typeof files === "string" ? files : readSettings(root, files);
  if (typeof files === "string" || typeof own === "string") return own as string;
  const set = watchedBy(own.watch ?? {}, branch)?.set;
  const workflows = readWorkflows(root, own, files);
  const its = (set ? (own.routing.sets[set] ?? []) : []).flatMap((key) => {
    const planned = plan(workflows, key);
    return [key, ...(typeof planned === "string" ? [] : planned.map((job) => job.key))];
  });
  const other = jobs.find(({ job }) => !its.includes(job));
  return other === undefined ? undefined : `its commit's settings don't run \`${other.job}\` for its branch`;
}

/** Starts one background run of these jobs, with those that `never` ran, by name. */
async function start(
  jobs: readonly Job[],
  never: readonly string[],
  io: Io,
  sys: System,
  dir: string,
  on: string | undefined,
  like: Pick<Job, "project" | "commit" | "branch" | "repo" | "pr" | "report" | "again"> &
    Partial<Pick<Job, "targets">> = jobs[0] as Job,
): Promise<number> {
  const say = (line: string) => io.err(`towerline rerun: ${line}\n`);
  const found = await folderOf({ ...like, commit: like.commit as string }, sys, dir);
  if (found === undefined) {
    say(
      `can't run ${jobs[0] === undefined ? printable(never[0] as string) : title(jobs[0])} again: no repository known here has ${like.commit?.slice(0, 12)}${like.repo === undefined ? "" : ` of ${printable(like.repo)}`} (its folder is gone, or the commit is): run this in one that has it`,
    );
    return EXIT.error;
  }
  const { root, remote } = found;
  // A job that never ran has its name, or an entry of its matrix has: then only that entry is run, as one that failed.
  const wanted = [
    ...jobs.flatMap(({ again }) => (again !== undefined && "job" in again ? [again] : [])),
    ...never.map(jobNamed),
  ];
  // Its commit and its branch are what a standby's copy said: as true as the remote has them now.
  if ([...jobs, like].some((job) => job.again?.back === true)) {
    const head = await headOf(root, like.branch ?? "", gitWith(sys.env), remote);
    if (head !== like.commit) {
      say(
        `can't run ${title(jobs[0] ?? { project: like.project, name: never[0] as string })} again: this machine's standby ran it, and ${head === undefined ? "its branch is gone" : "a newer commit is on its branch"}. In a terminal there, \`towerline run --job\` runs a job of any commit that is checked out`,
      );
      return EXIT.error;
    }
    const other = await otherThanWatched(root, like, wanted, sys, dir);
    if (other !== undefined) {
      say(
        `can't run ${title(jobs[0] ?? { project: like.project, name: never[0] as string })} again: this machine's standby ran it, and ${printable(other)}. In a terminal there, \`towerline run --job\` runs a job of any commit that is checked out`,
      );
      return EXIT.error;
    }
  }
  const again: Partial<Again> = jobs[0]?.again ?? {};
  const { words: said, apart } = once(
    (jobs.length > 0 ? jobs : [like]).map((job) => job.again ?? {}),
    on,
  );
  if (apart.length > 0) {
    say(`${jobs.map(title).join(", ")} were run with different ${apart.join(" and ")}: now as the settings say`);
  }
  const made = [
    "--detach",
    ...([...jobs, like].some((job) => job.report) ? ["--report"] : []),
    // Another machine could be given its commit then, so its remote has it, though no branch here may say so.
    ...([...jobs, like].some((job) => job.targets?.includes(MACHINE)) ? ["--on-remote"] : []),
    ...madeFor(like),
    ...said,
  ];
  const [first] = jobs;
  if (first !== undefined && "folder" in again) {
    const its = again.folder as string;
    const cwd = join(root, its);
    if (!existsSync(cwd)) {
      say(
        `can't run ${title(first)} again: \`${root}\` has no folder \`${printable(its)}\` now, where it was run from`,
      );
      return EXIT.error;
    }
    const words = [
      ...["--name", first.name, "--weight", String(first.weight)],
      ...(first.locks ?? []).flatMap((lock) => ["--lock", lock]),
      ...["--", ...first.command],
    ];
    return run([...made, ...words], io, { ...sys, cwd });
  }
  const keys = [...new Set(wanted.map(({ job }) => job))];
  const words = keys.flatMap((key) => {
    const its = wanted.filter(({ job }) => job === key);
    // One of them is the whole job: every entry then.
    const entries = its.some(({ entry }) => entry === undefined) ? [] : its.map(({ entry }) => entry as string);
    return ["--job", key, ...entries.flatMap((entry) => ["--entry", entry])];
  });
  return run([...made, "--reuse", ...words], io, { ...sys, cwd: root });
}

async function commitHere(client: AgentClient, commit: string): Promise<CommitHere> {
  const res = await client
    .request("GET", `/v1/commits/${commit}`, undefined, AbortSignal.timeout(5000))
    .catch(() => undefined);
  if (res === undefined) throw new Error("no agent runs, or it doesn't answer: what ran for the commit isn't known");
  if (res.status === 404)
    throw new Error("the agent is from before `rerun`: `towerline agent restart` has this version's take over");
  if (!res.ok) throw new Error(`the agent answered ${res.status}`);
  return (await res.json()) as CommitHere;
}
