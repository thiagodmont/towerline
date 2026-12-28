import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Git } from "./checkout.ts";
import { repoUrl } from "./codehost.ts";
import type { Asker, Pusher, PushWaiting } from "./pushed.ts";
import { SET_NAME } from "./routing.ts";
import { lastLine, type Ran, startCommand } from "./watch.ts";

/*
 * A push from a runner (docs/plan/machines.md › A push from a runner): the runner asks its router to run the project's
 * jobs for a commit, and the router runs them as its own, from a clone of its own.
 */

/** What a runner asks of its router for a push: which of the project's jobs to run, for what, and no more. */
export interface Push {
  project: string;
  /** One of the two: a set of the project's jobs, or one of them (`<workflow>/<job>`). */
  set?: string;
  job?: string;
  commit: string;
  branch?: string;
  repo: string;
  report: boolean;
  replace?: "queued" | "running";
}

/** A text that is one argument of a command: nothing a terminal would act on, and not an option. */
function isWord(value: unknown): value is string {
  return (
    typeof value === "string" && /^[^-\s\u0000-\u001f\u007f-\u009f][^\u0000-\u001f\u007f-\u009f]{0,254}$/.test(value)
  );
}

/**
 * Whether a repository's URL is one the router asks for another machine: over https or ssh (`git@host:owner/repo` too).
 * Not a folder of the router's, nor any other of git's transports, some of which run a command (`ext::`).
 */
export function isRemote(repo: string): boolean {
  if (/[\s\u0000-\u001f\u007f-\u009f]/.test(repo) || repo.length > 2000) return false;
  if (/^(https|ssh):\/\//.test(repo)) return URL.canParse(repo) && /^[A-Za-z0-9[]/.test(new URL(repo).hostname);
  return /^[A-Za-z0-9_][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9.-]*:[^:-]/.test(repo);
}

/** What another machine asks for a push, checked, or what is wrong with it. */
export function parsePush(body: Record<string, unknown>): Push | string {
  const { project, set, job, commit, branch, repo, report, replace } = body;
  if (!isWord(project)) return "`project` is a project's name";
  if ((set === undefined) === (job === undefined)) return "a push runs a `set` or a `job`";
  if (set !== undefined && (typeof set !== "string" || !SET_NAME.test(set))) return "`set` is a set's name";
  if (job !== undefined && (!isWord(job) || !/^[^/\s]+\/[^/\s]+$/.test(job))) return "`job` is `<workflow>/<job>`";
  if (typeof commit !== "string" || !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(commit))
    return "`commit` is a commit's full id";
  if (branch !== undefined && !isWord(branch)) return "`branch` is a branch's name";
  if (typeof repo !== "string" || !isRemote(repo)) return "its repository's URL isn't an https or ssh one";
  if (typeof report !== "boolean") return "`report` is true or false";
  if (replace !== undefined && replace !== "queued" && replace !== "running")
    return "`replace` is `queued` or `running`";
  return {
    project,
    ...(set === undefined ? {} : { set: set as string }),
    ...(job === undefined ? {} : { job: job as string }),
    commit,
    ...(branch === undefined ? {} : { branch }),
    repo: repoUrl(repo),
    report,
    ...(replace === undefined ? {} : { replace }),
  };
}

/** Where the clone of a repository is, among those of `folder` (`Paths.pushed`). */
export const cloneOf = (folder: string, repo: string): string =>
  join(folder, createHash("sha256").update(repo).digest("hex").slice(0, 16));

/**
 * The clones being made, by their folder: one at a time each, as git fails when two make the same one at once. As a standby
 * starts, both its watcher and a run that it goes on with need it.
 */
const making = new Map<string, Promise<void>>();

/** Makes the clone of a repository, with nothing in it yet, when it isn't there: git finds its remote as `origin`. */
export async function makeClone(clone: string, repo: string, git: Git): Promise<void> {
  const mine = (making.get(clone) ?? Promise.resolve()).catch(() => {}).then(() => make(clone, repo, git));
  making.set(clone, mine);
  try {
    await mine;
  } finally {
    if (making.get(clone) === mine) making.delete(clone);
  }
}

async function make(clone: string, repo: string, git: Git): Promise<void> {
  mkdirSync(clone, { recursive: true, mode: 0o700 });
  if (!existsSync(join(clone, ".git", "config"))) {
    const said = await git(["init", "-q"], clone);
    if (said.code !== 0) throw new Error(`\`git init\` failed: ${lastLine(said.err) || `exit ${said.code}`}`);
  }
  // Only when it isn't: it is asked for at each look.
  if ((await git(["config", "--get", "remote.origin.url"], clone)).out === repo) return;
  const said = await git(["config", "remote.origin.url", repo], clone);
  if (said.code !== 0) throw new Error(`\`git config\` failed: ${lastLine(said.err) || `exit ${said.code}`}`);
}

/** How long a push's commit is waited for on its remote, and how often it is looked for. */
const ARRIVES_MS = 10 * 60_000;
const LOOK_MS = 5_000;

export interface PushesOptions {
  /** Where the clones are (`Paths.pushed`), made when one is needed. */
  folder: string;
  /** How to start Towerline again (`selfCommand`): what is pushed is a `towerline run --detach`. */
  self: readonly string[];
  /** The environment the run gets. */
  env: Readonly<Record<string, string | undefined>>;
  git: Git;
  say: (line: string) => void;
  /** Starts a command in a folder and says how it ended. */
  start?: (command: readonly string[], cwd: string) => Promise<Ran>;
  arrivesMs?: number;
  lookMs?: number;
}

/** The router's side: the pushes it took, each until its run is started. */
export class Pushes {
  readonly #o: Required<PushesOptions>;
  readonly #taken = new Map<Promise<void>, { push: Push; by: string; at: number }>();
  readonly #left = new AbortController();
  /** What each clone is doing: one thing at a time. */
  readonly #busy = new Map<string, Promise<unknown>>();

  constructor(options: PushesOptions) {
    this.#o = {
      start: (command, cwd) => startCommand(command, cwd, options.env),
      arrivesMs: ARRIVES_MS,
      lookMs: LOOK_MS,
      ...options,
    };
  }

  /** Whether one waits for its commit still, or is being started. */
  get busy(): boolean {
    return this.#taken.size > 0;
  }

  /**
   * Takes a push from a machine, which its jobs say by its id (`by`): they are run once its commit is on its remote. What
   * fails is said.
   */
  take(from: string, by: string, push: Push): void {
    const what = `${push.project} ${push.set ?? push.job} at ${push.commit.slice(0, 12)}, pushed from ${from}`;
    const taken = this.#run(push, by, (line) => this.#o.say(`${what}: ${line}`))
      .then(
        (done) => this.#o.say(`${what}: ${done}`),
        (error: Error) => this.#o.say(`${what}: not run: ${error.message}`),
      )
      .finally(() => this.#taken.delete(taken));
    this.#taken.set(taken, { push, by, at: Date.now() });
  }

  /** Whether one of this commit waits for it still, or is being started. */
  has(commit: string): boolean {
    return [...this.#taken.values()].some(({ push }) => push.commit === commit);
  }

  /** Those of a machine whose jobs aren't queued yet, of the repositories it may run now. */
  of({ by, may }: Asker): PushWaiting[] {
    return [...this.#taken.values()].flatMap(({ push, by: its, at }) => {
      const { project, set, job, commit, branch = null, repo } = push;
      return its === by && may(repo) ? [{ project, what: (set ?? job) as string, commit, branch, at }] : [];
    });
  }

  /** Leaves those that wait or are looked for: they aren't run. One being started isn't waited for longer than a moment. */
  async stop(): Promise<void> {
    this.#left.abort();
    await Promise.race([Promise.all(this.#taken.keys()), Bun.sleep(1000)]);
  }

  async #run(push: Push, by: string, say: (line: string) => void): Promise<string> {
    const { folder, self, start, arrivesMs, lookMs } = this.#o;
    const { signal } = this.#left;
    const clone = cloneOf(folder, push.repo);
    const until = Date.now() + arrivesMs;
    // Why it couldn't look, the last time: no network for a moment, say. The machine that pushed left it to this one.
    let failed: string | undefined;
    const arrived = async () => {
      try {
        // One whose turn in the clone comes once the agent stopped doesn't look.
        const has = await this.#alone(clone, async () => !signal.aborted && (await this.#fetched(clone, push)));
        failed = undefined;
        return has;
      } catch (error) {
        if (signal.aborted) return false;
        const why = (error as Error).message;
        if (failed === undefined) say(`${why}; trying again for ${Math.round(arrivesMs / 60_000)} minutes`);
        failed = why;
        return false;
      }
    };
    const stopped = () => {
      if (signal.aborted) throw new Error("the agent stopped before its jobs were queued");
    };
    for (;;) {
      const has = await arrived();
      // Whatever it found: an agent that leaves starts nothing.
      stopped();
      if (has) break;
      if (Date.now() >= until) throw new Error(failed ?? "its commit never reached its remote: the push didn't happen");
      await new Promise<void>((resolve) => {
        const over = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", over);
          resolve();
        };
        const timer = setTimeout(over, lookMs);
        signal.addEventListener("abort", over);
      });
      stopped();
    }
    const ran = await start(
      [
        ...self,
        "run",
        "--detach",
        ...(push.report ? ["--report"] : []),
        ...(push.replace === undefined ? [] : [push.replace === "running" ? "--replace=running" : "--replace"]),
        "--project",
        push.project,
        ...(push.set === undefined ? ["--job", push.job as string] : ["--set", push.set]),
        "--commit",
        push.commit,
        ...(push.branch === undefined ? [] : ["--branch", push.branch]),
        "--repo",
        push.repo,
        "--pushed-by",
        by,
      ],
      clone,
    );
    if (ran.code !== 0) throw new Error(lastLine(ran.err) || `exit ${ran.code}`);
    return `queued (${ran.out.trim()})`;
  }

  /** Has a commit in the clone of its repository, made again when it is gone, for a run from there that is gone on with. */
  async bring(repo: string, commit: string): Promise<void> {
    const clone = cloneOf(this.#o.folder, repo);
    // Its remote is asked only when the commit isn't there: it may not answer just as the agent starts.
    const has = async () => (await this.#has(clone, commit)) || (await this.#fetched(clone, { repo, commit }));
    if (!(await this.#alone(clone, has))) throw new Error(`${commit.slice(0, 12)} isn't on ${repo} any more`);
  }

  async #alone<T>(clone: string, work: () => Promise<T>): Promise<T> {
    const mine = (this.#busy.get(clone) ?? Promise.resolve()).catch(() => {}).then(work);
    this.#busy.set(clone, mine);
    try {
      return await mine;
    } finally {
      if (this.#busy.get(clone) === mine) this.#busy.delete(clone);
    }
  }

  /**
   * Fetches the repository, made with no file checked out when it isn't there. Whether it has the commit. A fetch is
   * stopped with the agent: its remote may take long, or never answer.
   */
  async #fetched(clone: string, { repo, commit }: Pick<Push, "repo" | "commit">): Promise<boolean> {
    const { signal } = this.#left;
    const git = async (args: readonly string[], until?: AbortSignal) => {
      const said = await this.#o.git(args, clone, until);
      if (said.code !== 0) throw new Error(`\`git ${args[0]}\` failed: ${lastLine(said.err) || `exit ${said.code}`}`);
    };
    await makeClone(clone, repo, this.#o.git);
    const fetch = ["fetch", "-q", "--no-write-fetch-head", "--prune", "origin"];
    await git([...fetch, "+refs/heads/*:refs/remotes/origin/*"], signal);
    // A commit on no branch any more (another push came right after) is asked for by its id: a remote may refuse.
    if (!(await this.#has(clone, commit))) await this.#o.git([...fetch, commit], clone, signal);
    return this.#has(clone, commit);
  }

  async #has(clone: string, commit: string): Promise<boolean> {
    return (await this.#o.git(["cat-file", "-e", `${commit}^{commit}`], clone)).code === 0;
  }
}
