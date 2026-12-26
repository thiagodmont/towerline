import type { PullRequest } from "./codehost.ts";

/*
 * Which runs the dashboard's runs page shows: those of a project, a branch, a pull request and a job, running, waiting
 * or ended alike (docs/plan/interfaces.md › The dashboard). Pure.
 */

/** What a run is of: a kept job, or one `ls` shows. */
export interface Made {
  project: string;
  name: string;
  branch?: string | null;
  commit?: string | null;
  pr?: PullRequest | null;
}

/** What is asked for, as it was typed. */
export interface Asked {
  project?: string | undefined;
  branch?: string | undefined;
  /** A pull request's number: `12` or `#12`. */
  pr?: string | undefined;
  /** A job's name. */
  name?: string | undefined;
}

/**
 * The push a job is of, as a key: its project, branch and commit. Those that ran a working tree with changes are apart:
 * they say nothing of the commit. A job that says no commit is alone.
 */
export function pushOf(job: Made & { id: string; dirty?: boolean }): string {
  return JSON.stringify([job.project, job.branch ?? null, job.commit ?? { id: job.id }, job.dirty === true]);
}

/**
 * The jobs, each with the pull request of another run of its commit and branch (among `known`) when it has none of its
 * own: a push is often queued before its pull request is opened, so its first jobs don't know it.
 */
export function withPulls<T extends Made>(jobs: readonly T[], known: readonly Made[] = jobs): T[] {
  const push = (job: Made) => JSON.stringify([job.project, job.branch ?? null, job.commit]);
  const pulls = new Map<string, PullRequest>();
  for (const job of known) if (job.pr != null && job.commit != null) pulls.set(push(job), job.pr);
  return jobs.map((job) => {
    const pr = job.pr == null && job.commit != null ? pulls.get(push(job)) : undefined;
    return pr === undefined ? job : { ...job, pr };
  });
}

/**
 * Whether a run is one asked for. A branch or a job is the one of exactly that name when `among` (the runs to choose
 * from) has one, else any whose name has the text in it, in any case: `main` isn't `maintenance`, and `e2e` finds
 * `ci/e2e`. What isn't a pull request's number is none's.
 */
export function asks(asked: Asked, among: readonly Made[]): (job: Made) => boolean {
  const ofProject = (job: Made) => asked.project === undefined || job.project === asked.project;
  const from = among.filter(ofProject);
  const named = (text: string | undefined, of: (job: Made) => string | null | undefined) => {
    if (text === undefined) return () => true;
    if (from.some((job) => of(job) === text)) return (job: Made) => of(job) === text;
    const part = text.toLowerCase();
    return (job: Made) => of(job)?.toLowerCase().includes(part) === true;
  };
  const ofBranch = named(asked.branch, (job) => job.branch);
  const ofName = named(asked.name, (job) => job.name);
  const number = asked.pr === undefined ? undefined : Number(/^#?([0-9]+)$/.exec(asked.pr)?.[1] ?? Number.NaN);
  const ofPull = (job: Made) => number === undefined || job.pr?.number === number;
  return (job) => ofProject(job) && ofBranch(job) && ofName(job) && ofPull(job);
}

/** What there is to choose from: the names the filters suggest. */
export interface Choices {
  projects: readonly string[];
  branches: readonly string[];
  /** Newest first (by number), each with its branch and project to tell it by. */
  pulls: readonly { number: number; branch: string | null; project: string }[];
  names: readonly string[];
}

/** The choices among `jobs`: every project, and the branches, pull requests and jobs of the project asked for. */
export function choicesOf(jobs: readonly Made[], project?: string): Choices {
  const sorted = (values: Iterable<string>) => [...new Set(values)].sort((a, b) => a.localeCompare(b));
  const of = jobs.filter((job) => project === undefined || job.project === project);
  const pulls = new Map<string, Choices["pulls"][number]>();
  for (const { pr, branch, project } of of)
    if (pr != null)
      pulls.set(JSON.stringify([project, pr.number]), { number: pr.number, branch: branch ?? null, project });
  return {
    projects: sorted(jobs.map((job) => job.project)),
    branches: sorted(of.flatMap((job) => job.branch ?? [])),
    pulls: [...pulls.values()].sort((a, b) => b.number - a.number || a.project.localeCompare(b.project)),
    names: sorted(of.map((job) => job.name)),
  };
}
