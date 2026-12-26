import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CommitHere } from "./api.ts";
import { gitWith, repositories } from "./checkout.ts";
import { EXIT, type Io } from "./cli.ts";
import { AgentClient } from "./client.ts";
import { repoUrl } from "./codehost.ts";
import { findJob } from "./commands.ts";
import { readConfig } from "./config.ts";
import { title } from "./history.ts";
import { type Again, FINAL, type Job } from "./model.ts";
import { folder, paths } from "./paths.ts";
import { printable, run } from "./run.ts";
import type { System } from "./system.ts";
import { commitNow, commitOf, fine } from "./wait.ts";
import { repoRoot } from "./workflows.ts";

/*
 * `towerline rerun` (docs/PLAN.md › Running a job again): the same job, for the same commit, as a background run of its
 * repository. It is a `towerline run --detach` with what the queue kept of the job, so it goes where that would.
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
    // A command in a terminal, or what a Towerline from before this ran: neither kept what it takes.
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
      if (repoUrl((await git(["remote", "get-url", name], root)).out) === repo) return root;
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
    ...(branch === undefined ? [] : ["--branch", branch]),
    ...(repo === undefined ? [] : ["--repo", repo]),
    ...(pr === undefined ? [] : ["--pr", pr.url ?? String(pr.number)]),
  ];
}

const once = ({ on, container }: Pick<Again, "on" | "container">, asked?: string) => [
  ...(asked !== undefined || on !== undefined ? ["--on", asked ?? (on as string)] : []),
  ...(container === undefined ? [] : ["--container", container]),
];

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
  const { jobs } = await commitHere(client, job.commit as string);
  const other = jobs.find((j) => j.project === job.project && j.name === job.name && !FINAL.has(j.state));
  if (other !== undefined) {
    say(`${what} is there again already: ${other.id} is ${other.state}`);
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
  // One that a run has still, or is about to queue again, isn't.
  const going = new Set(here.runs.flatMap((run) => (run.going ? run.left : [])));
  const failed = jobs.filter((job) => FINAL.has(job.state) && !fine(job, allowed) && !going.has(job.name));
  const left = jobs.filter((job) => !FINAL.has(job.state)).length;
  if (left > 0) say(`${left} of its jobs run or wait still: those aren't run again`);
  if (failed.length + neverRan.length === 0) {
    say(`no job of ${short} failed`);
    return EXIT.ok;
  }
  let code: number = EXIT.ok;
  const able: Job[] = [];
  for (const job of failed) {
    const why = cannot(job);
    if (why === undefined) able.push(job);
    else {
      say(`can't run ${title(job)} (${job.id}) again: ${why}`);
      code = EXIT.error;
    }
  }
  for (const project of new Set([...able, ...neverRan].map((job) => job.project))) {
    const its = able.filter((job) => job.project === project);
    // What the ones that never ran were for is what the project's others of this commit were.
    const like = its.at(-1) ?? jobs.findLast((job) => job.project === project) ?? { project, commit };
    const names = neverRan.filter((job) => job.project === project).map((job) => job.name);
    // A command of a background run is a run of its own; the project's jobs are one run, so that what several of them
    // need runs once. One that was given a target of its own keeps it.
    const own = its.filter((job) => "folder" in (job.again as Again));
    for (const job of own) code = (await start([job], [], io, sys, dir, on)) || code;
    const rest = its.filter((job) => !own.includes(job));
    const ways = Map.groupBy(rest, (job) => JSON.stringify(once(job.again as Again, on)));
    const groups = ways.size === 0 && names.length > 0 ? [[]] : [...ways.values()];
    for (const [i, group] of groups.entries()) {
      code = (await start(group, i === 0 ? names : [], io, sys, dir, on, like)) || code;
    }
  }
  return code;
}

/** Starts one background run of these jobs, which are run the same way, with those that `never` ran, by name. */
async function start(
  jobs: readonly Job[],
  never: readonly string[],
  io: Io,
  sys: System,
  dir: string,
  on: string | undefined,
  like: Pick<Job, "project" | "commit" | "branch" | "repo" | "pr" | "report"> = jobs[0] as Job,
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
  const made = [
    "--detach",
    ...([...jobs, like].some((job) => job.report) ? ["--report"] : []),
    ...madeFor(like),
    ...once(again, on),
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
      const job = name.replace(/ \(.*$/s, "");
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
