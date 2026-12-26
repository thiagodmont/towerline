import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CommitHere } from "./api.ts";
import { gitWith, remoteAddress, repositories } from "./checkout.ts";
import { EXIT, type Io } from "./cli.ts";
import { AgentClient } from "./client.ts";
import { repoUrl } from "./codehost.ts";
import { findJob } from "./commands.ts";
import { readConfig } from "./config.ts";
import { title } from "./history.ts";
import { keyOf } from "./jobs.ts";
import { type Again, FINAL, type Job } from "./model.ts";
import { folder, paths } from "./paths.ts";
import { MACHINE } from "./routing.ts";
import { printable, run } from "./run.ts";
import type { System } from "./system.ts";
import { commitNow, commitOf, fine, plans } from "./wait.ts";
import { repoRoot } from "./workflows.ts";

/*
 * `towerline rerun` (docs/plan/commits.md › Running a job again): the same job, for the same commit, as a background
 * run of its repository. It is a `towerline run --detach` with what the queue kept of the job, so it goes where that
 * would.
 */

const USAGE = "usage: towerline rerun <job> [--on TARGET], or towerline rerun --failed [--commit C] [--on TARGET]";

interface Options {
  job?: string;
  failed: boolean;
  commit?: string;
  on?: string;
}

function parse(args: readonly string[]): Options | string {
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

/** Words as a shell takes them, for a command to copy. */
const shell = (words: readonly string[]) =>
  words.map((word) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`)).join(" ");

/** Why a job can't be run again, and what to type instead; nothing when it can. */
function cannot(job: Job): string | undefined {
  const { again } = job;
  const name = ["--name", job.name];
  if (job.given !== undefined) return `the router ${printable(job.given)} gave it to this machine: run it again there`;
  if (again === undefined) {
    // A command in a terminal, or what a Towerline from before this ran: neither kept what it takes. A workflow's job
    // ran `towerline steps`, with a file that went with its run.
    if (["steps", "contain"].includes(job.command.at(-2) ?? "")) {
      return `it was run by a Towerline from before \`rerun\`, which kept too little of it: run it with \`towerline run --job ${printable(keyOf(job.name))}\``;
    }
    return job.background
      ? "it was run by a Towerline from before `rerun`, which kept too little of it: push again, or run it with `towerline run --detach`"
      : `it ran in a terminal, whose folder and environment aren't kept: run it there, with \`towerline run ${printable(shell([...name, "--", ...job.command]))}\``;
  }
  if (job.commit === undefined) return "it was run for no commit";
  if (job.dirty) {
    return `it ran changes of a working tree, which aren't kept: run it there, with \`towerline run ${"job" in again ? `--job ${printable(again.job)}` : printable(shell([...name, "--", ...job.command]))}\``;
  }
  return undefined;
}

/**
 * The top folder of a repository that has the commit of a job: one its project's background runs start from, as their
 * checkouts say, else this one. By its remote and commit, not by the project's name, which two may share.
 */
async function folderOf(
  { project, repo, commit }: Pick<Job, "project" | "repo"> & { commit: string },
  sys: System,
  dir: string,
): Promise<string | undefined> {
  const git = gitWith(sys.env);
  const known = repositories(paths(dir).checkouts);
  const here = repoRoot(sys.cwd);
  const roots = [
    ...known.filter((one) => one.project === project).map((one) => one.root),
    ...(here === undefined ? [] : [here]),
    ...known.filter((one) => one.project !== project).map((one) => one.root),
  ];
  for (const root of new Set(roots)) {
    if (!existsSync(root) || (await git(["cat-file", "-e", `${commit}^{commit}`], root)).code !== 0) continue;
    if (repo === undefined) return root;
    const remotes = (await git(["remote"], root)).out.split("\n").filter((name) => name !== "");
    for (const name of remotes) {
      // What git makes of it, and what the settings have: a watched branch's job has that, whatever `insteadOf` says.
      const asked = [
        ["remote", "get-url", name],
        ["config", "--get", `remote.${name}.url`],
      ];
      for (const { out } of await Promise.all(asked.map((args) => git(args, root)))) {
        // As it is written too: a job from before Towerline 0.30.0 has the relative path.
        if (repoUrl(out) === repo || (await remoteAddress(out, root, git)) === repo) return root;
      }
    }
  }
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

/** Whether a run that goes on is still to queue a job of this name: one that came since it began isn't to come. */
const isToCome = ({ runs }: CommitHere, job: Job) =>
  runs.some(
    (run) => run.going && run.project === job.project && plans(run.left, job.name) && job.createdAt < run.beganAt,
  );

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
    return options.failed
      ? await rerunFailed(options, client, io, sys, dir)
      : await rerunOne(options, client, io, sys, dir);
  } catch (error) {
    say((error as Error).message);
    return EXIT.error;
  }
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
  const root = await folderOf({ ...like, commit: like.commit as string }, sys, dir);
  if (root === undefined) {
    say(
      `can't run ${jobs[0] === undefined ? printable(never[0] as string) : title(jobs[0])} again: no repository known here has ${like.commit?.slice(0, 12)}${like.repo === undefined ? "" : ` of ${printable(like.repo)}`} (its folder is gone, or the commit is): run this in one that has it`,
    );
    return EXIT.error;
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
  // A job that never ran has its name, or an entry of its matrix has: then only that entry is run, as one that failed.
  const wanted = [
    ...jobs.map(({ again }) => again as { job: string; entry?: string }),
    ...never.map((name) => {
      const job = keyOf(name);
      return job === name ? { job } : { job, entry: name };
    }),
  ];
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
