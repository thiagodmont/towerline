import { type Exec, execWith, githubRepo } from "./codehost.ts";
import {
  type Job,
  type JobRequest,
  type Remote,
  StartCanceled,
  type Started,
  StartRefused,
  type StartTurn,
  type Status,
  type Target,
} from "./model.ts";
import { resultIn } from "./remote.ts";
import { GITHUB } from "./routing.ts";

/** An answer of GitHub's REST API: its HTTP status and its body. */
export interface Answer {
  status: number;
  body: string;
}

/**
 * GitHub's REST API, as the GitHub target asks it: through `gh` (the user's login, or `GH_TOKEN` in its environment),
 * or over HTTPS with a token (a router with no `gh`). Never with a token from a repository.
 */
export interface GitHubApi {
  /** Asks it. A body's values are strings, booleans or one level of strings (`inputs`). Throws when it can't ask. */
  request(method: "GET" | "POST", path: string, body?: Record<string, unknown>): Promise<Answer>;
  /** Why it can't ask now (no `gh`, not logged in, a token refused), or nothing when it can. */
  ready(): Promise<string | undefined>;
}

/** How long one request to GitHub may take. */
const REQUEST_MS = 60_000;

/** The API through `gh api`, its answer read whole (`--include`: the status line first, whatever the status). */
export function ghApi(exec: Exec = execWith(undefined, REQUEST_MS)): GitHubApi {
  // A job's log has terminal escape sequences (its colors), which a newer `gh` prints only when told it may; an older
  // one prints them anyway and doesn't know the flag. Asked until `gh` answers once.
  let escapes: string[] | undefined;
  const allowEscapes = async () => {
    if (escapes !== undefined) return escapes;
    const { code, out } = await exec(["gh", "api", "--help"]);
    const flags = out.includes("--allow-escape-sequences") ? ["--allow-escape-sequences"] : [];
    if (code === 0) escapes = flags;
    return flags;
  };
  return {
    async request(method, path, body = {}) {
      const flags = ["--include", ...(await allowEscapes()), "--method", method];
      const { code, out } = await exec(["gh", "api", ...flags, path, ...fieldArgs(body)]);
      if (code === 127) throw new Error("`gh` isn't installed");
      const answer = parseAnswer(out);
      if (answer === undefined) throw new Error(`\`gh api\` said nothing (exit ${code})`);
      return answer;
    },
    async ready() {
      const { code } = await exec(["gh", "auth", "status"]);
      if (code === 127) return "`gh` isn't installed (or give the agent a token: `GH_TOKEN`)";
      return code === 0
        ? undefined
        : "`gh` isn't logged in (`gh auth login`, or `GH_TOKEN` in the agent's environment)";
    },
  };
}

/** `gh api`'s field flags for a body: `-f` for strings (as they are), `-F` for booleans, `name[key]` one level down. */
function fieldArgs(body: Record<string, unknown>): string[] {
  return Object.entries(body).flatMap(([key, value]) => {
    if (typeof value === "boolean") return ["-F", `${key}=${value}`];
    if (typeof value === "object" && value !== null) {
      return Object.entries(value).flatMap(([inner, v]) => ["-f", `${key}[${inner}]=${String(v)}`]);
    }
    return ["-f", `${key}=${String(value)}`];
  });
}

/** `gh api --include`'s output as an answer: `HTTP/2.0 200 OK`, the headers, a blank line, the body. */
export function parseAnswer(out: string): Answer | undefined {
  const status = /^HTTP\/[\d.]+ (\d{3})/.exec(out);
  if (status === null) return undefined;
  const blank = /\r?\n\r?\n/.exec(out);
  return { status: Number(status[1]), body: blank === null ? "" : out.slice(blank.index + blank[0].length) };
}

/** The API over HTTPS with a token, given as a bearer: what a machine with no `gh` uses. */
export function httpApi(token: string, fetcher: typeof fetch = fetch): GitHubApi {
  const ask = async (method: "GET" | "POST", path: string, body?: Record<string, unknown>) => {
    const res = await fetcher(`https://api.github.com/${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "towerline",
        ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
      },
      ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
      signal: AbortSignal.timeout(REQUEST_MS),
    });
    return { status: res.status, body: await res.text() };
  };
  return {
    request: ask,
    async ready() {
      const { status } = await ask("GET", "rate_limit");
      return status === 200 ? undefined : `GitHub refused the token in \`GH_TOKEN\` (${status})`;
    },
  };
}

/** The API for this environment: over HTTPS when it has a token (`GH_TOKEN`, `GITHUB_TOKEN`), else through `gh`. */
export function githubApi(env: Record<string, string | undefined> = process.env): GitHubApi {
  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  return token ? httpApi(token) : ghApi(execWith(env.PATH, REQUEST_MS));
}

/** What the GitHub target is given: its API, the Towerline version GitHub's machines install, and its limits. */
export interface GitHubOptions {
  api: GitHubApi;
  /** The Towerline release the dispatcher installs: this agent's own. */
  version: string;
  /** How many of its jobs run at once. */
  room?: number;
  /** The dispatcher's file name in a repository's `.github/workflows`. */
  workflow?: string;
  /** How long a start waits for its commit to reach GitHub (a push in progress), and how often it looks. */
  pushWaitMs?: number;
  pushPollMs?: number;
  /** How long a run that ended may take to have its log. */
  logWaitMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** The systems GitHub's hosted runners run Towerline on: Linux and macOS (Towerline has no Windows build). */
export const GITHUB_SYSTEMS: readonly string[] = Object.freeze(["linux", "macos"]);

/** A run's job, as GitHub says it. */
interface RunJob {
  id: number;
  conclusion?: unknown;
  runner_id?: unknown;
  steps?: unknown;
}

/** Whether GitHub gave a job a machine: it says none by null while the job waits, and by 0 once it ended without. */
const hasMachine = ({ runner_id }: RunJob) => typeof runner_id === "number" && runner_id !== 0;

/** Whether GitHub ended a job without giving it a machine: none of its steps began. Never one that was canceled. */
const neverStarted = ({ conclusion, runner_id, steps }: RunJob) =>
  conclusion === "failure" && (runner_id === 0 || runner_id === null) && Array.isArray(steps) && steps.length === 0;

/** Towerline's own repository: where its releases are, which GitHub's machines install. */
const RELEASES = "thiagodmont/towerline";

/**
 * GitHub's machines (docs/plan/github.md › GitHub's machines): a job runs in a run of the repository's dispatcher
 * (`.github/workflows/towerline.yml`), started for its commit with its spec and tools, followed, its log kept. Only a
 * workflow job of a commit that is (or is about to be) on GitHub, from a clean tree, goes there.
 */
export class GitHubTarget implements Target {
  readonly name = GITHUB;
  readonly runsJobs = true;
  readonly systems = [...GITHUB_SYSTEMS];
  readonly #api: GitHubApi;
  readonly #version: string;
  readonly #room: number;
  readonly #workflow: string;
  readonly #pushWaitMs: number;
  readonly #pushPollMs: number;
  readonly #logWaitMs: number;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  #why: string | undefined = "not checked yet";
  #released: Promise<void> | undefined;
  readonly #branches = new Map<string, Promise<string>>();
  /** Each ended job's log, once read: what its end said, and its log. */
  readonly #logs = new Map<string, string>();
  /** When each run was first seen ended without its log: its log is waited for a while. */
  readonly #ended = new Map<string, number>();

  constructor({
    api,
    version,
    room = 20,
    workflow = "towerline.yml",
    pushWaitMs = 10 * 60_000,
    pushPollMs = 5_000,
    logWaitMs = 2 * 60_000,
    now = Date.now,
    sleep = Bun.sleep,
  }: GitHubOptions) {
    this.#api = api;
    this.#version = version;
    this.#room = room;
    this.#workflow = workflow;
    this.#pushWaitMs = pushWaitMs;
    this.#pushPollMs = pushPollMs;
    this.#logWaitMs = logWaitMs;
    this.#now = now;
    this.#sleep = sleep;
  }

  unavailable(): string | undefined {
    return this.#why;
  }

  async check(): Promise<void> {
    try {
      this.#why = await this.#api.ready();
    } catch (error) {
      this.#why = `GitHub couldn't be asked: ${(error as Error).message}`;
    }
  }

  refuses(job: JobRequest): string | undefined {
    if (job.commit === undefined) return "it has no commit: GitHub runs a commit";
    if (job.dirty === true) return "its working tree has changes: only a commit runs on GitHub";
    if (job.repo === undefined || githubRepo(job.repo) === undefined) return "its repository isn't on github.com";
    // A run in the foreground of a pre-push hook holds the push: its commit won't be there while it waits.
    if (job.background !== true && job.steps?.pushed !== true) return "its commit isn't pushed yet";
    return undefined;
  }

  fits(): boolean {
    return true;
  }

  hasRoom(_job: Pick<Job, "weight">, running: readonly Pick<Job, "weight">[]): boolean {
    return running.length < this.#room;
  }

  /** How many of its jobs run at once. */
  get room(): number {
    return this.#room;
  }

  /** Each repository's own account pays, and a public one's jobs are free: what GitHub refuses one says nothing of others. */
  scope(job: Pick<Job, "repo">): string | undefined {
    return job.repo === undefined ? undefined : githubRepo(job.repo)?.toLowerCase();
  }

  async start(job: Job, turn?: StartTurn): Promise<Started> {
    const slug = githubRepo(job.repo as string) as string;
    const commit = job.commit as string;
    const steps = job.steps;
    if (steps === undefined) throw new Error("it isn't a workflow job");
    await this.#isReleased();
    await this.#pushed(slug, commit, job.background === true, turn);
    const ref = await this.#defaultBranch(slug);
    const runsOn = steps.runsOn.length === 1 ? steps.runsOn[0] : steps.runsOn;
    const inputs = {
      name: `${job.name} · ${job.id}`,
      commit,
      "runs-on": JSON.stringify(runsOn ?? "ubuntu-latest"),
      towerline: this.#version,
      spec: JSON.stringify(steps.spec),
      tools: JSON.stringify(steps.tools ?? {}),
    };
    // GitHub takes at most 65,535 characters of inputs in all.
    const size = Object.values(inputs).reduce((n, v) => n + v.length, 0);
    if (size > 65_000) throw new Error(`its spec is too long for GitHub's inputs (${size} characters)`);
    // The project's dispatcher (towerline.yml's `dispatcher:`), else Towerline's own name for it.
    const workflow = steps.dispatcher ?? this.#workflow;
    const answer = await this.#api.request("POST", `repos/${slug}/actions/workflows/${workflow}/dispatches`, {
      ref,
      inputs,
      return_run_details: true,
    });
    if (answer.status === 200) {
      const run = json(answer.body) as { workflow_run_id?: unknown; html_url?: unknown };
      if (typeof run.workflow_run_id !== "number") throw new Error("GitHub didn't say which run it started");
      const remote: Remote = { id: String(run.workflow_run_id), waits: true };
      if (typeof run.html_url === "string") remote.url = run.html_url;
      return { log: null, remote };
    }
    if (answer.status === 401 || answer.status === 403) {
      this.#why = `GitHub refused the login (${answer.status}): ${message(answer)}`;
      void this.check();
      throw new Error(this.#why);
    }
    if (answer.status === 404) {
      throw new Error(
        `${slug} has no .github/workflows/${workflow} on ${ref}, or this login can't start it: copy Towerline's dispatcher there (docs/plan/github.md › GitHub's machines)`,
      );
    }
    if (answer.status === 422) {
      throw new Error(
        `GitHub refused its inputs (${message(answer)}): ${slug}'s .github/workflows/${workflow} may be older than this Towerline's`,
      );
    }
    throw new Error(`GitHub answered ${answer.status}: ${message(answer)}`);
  }

  /** Its run is all there is to ask after, whoever started it. */
  follow(): void {}

  async status(job: Job): Promise<Status> {
    const slug = githubRepo(job.repo as string) as string;
    const id = (job.remote as Remote).id;
    const answer = await this.#api.request("GET", `repos/${slug}/actions/runs/${id}`);
    if (answer.status === 404) return { state: "lost", exitCode: null };
    if (answer.status !== 200) throw new Error(`GitHub answered ${answer.status}: ${message(answer)}`);
    const run = json(answer.body) as { status?: unknown; conclusion?: unknown };
    if (run.status !== "completed") {
      if ((job.remote as Remote).waits !== true) return { state: "running" };
      // By its job, not by the run: that has others, skipped, which may count as begun.
      const its = await this.#jobOf(slug, id);
      return its !== undefined && hasMachine(its) ? { state: "running" } : { state: "running", waits: true };
    }
    const { url: page, waits } = job.remote as Remote;
    const its = this.#logs.has(job.id) ? undefined : await this.#jobOf(slug, id);
    if (run.conclusion === "failure" && its !== undefined && neverStarted(its)) {
      this.#ended.delete(job.id);
      return { state: "refused", why: await this.#whyNot(slug, its.id, page) };
    }
    // Its end is said with its log, which says how its steps ended: a log not there yet is waited for a while.
    const log = await this.#log(slug, its, job.id);
    if (log === undefined) {
      const since = this.#ended.get(job.id) ?? this.#now();
      this.#ended.set(job.id, since);
      if (this.#now() - since < this.#logWaitMs) {
        // Its job may still be to end, refused: it isn't said to have had a machine unless it had one.
        return waits === true && !(its !== undefined && hasMachine(its))
          ? { state: "running", waits: true }
          : { state: "running" };
      }
    }
    this.#ended.delete(job.id);
    const end = log === undefined ? undefined : resultIn(log);
    const state = run.conclusion === "success" ? "passed" : run.conclusion === "cancelled" ? "canceled" : "failed";
    // A run that passed without saying how its steps ended passed nothing: its outputs are unknown.
    if (end?.result === undefined)
      return { state: state === "passed" ? "failed" : state, exitCode: end?.exitCode ?? null };
    return { state, exitCode: end.exitCode ?? (state === "passed" ? 0 : null), result: end.result };
  }

  async logs(job: Job): Promise<string | null> {
    const slug = githubRepo(job.repo as string) as string;
    const log =
      this.#logs.get(job.id) ?? (await this.#log(slug, await this.#jobOf(slug, (job.remote as Remote).id), job.id));
    this.#logs.delete(job.id);
    return log === undefined ? null : readable(log);
  }

  async cancel(job: Job): Promise<void> {
    const slug = githubRepo(job.repo as string) as string;
    const answer = await this.#api.request("POST", `repos/${slug}/actions/runs/${(job.remote as Remote).id}/cancel`);
    // 409: it ended already, which is what was asked.
    if (answer.status !== 202 && answer.status !== 409) {
      throw new Error(`GitHub answered ${answer.status}: ${message(answer)}`);
    }
  }

  /** The job a run was dispatched for, when GitHub says it: the dispatcher's others, for pull requests, are skipped. */
  async #jobOf(slug: string, runId: string): Promise<RunJob | undefined> {
    const jobs = await this.#api.request("GET", `repos/${slug}/actions/runs/${runId}/jobs`);
    if (jobs.status !== 200) throw new Error(`GitHub answered ${jobs.status}: ${message(jobs)}`);
    const its = (json(jobs.body) as { jobs?: RunJob[] }).jobs?.find((one) => one.conclusion !== "skipped");
    return typeof its?.id === "number" ? its : undefined;
  }

  /**
   * Why GitHub gave a job no machine, in its words when this login may read them (a fine-grained personal token may not,
   * in a private repository). It never fails: what it can't read, the run's page says. None of the reasons it gives is
   * known to end by itself (payments that failed, a spending limit reached).
   */
  async #whyNot(slug: string, id: number, page: string | undefined): Promise<StartRefused> {
    let said: string | undefined;
    try {
      const answer = await this.#api.request("GET", `repos/${slug}/check-runs/${id}/annotations`);
      const notes = answer.status === 200 ? json(answer.body) : undefined;
      if (Array.isArray(notes)) {
        said = (notes as { message?: unknown }[])
          .map((n) => n?.message)
          .find((m): m is string => typeof m === "string");
      }
    } catch {
      // GitHub couldn't be asked: said without its words.
    }
    const words = said
      ?.replace(/\s+/g, " ")
      .replace(/^The job was not started because /, "")
      .trim()
      .slice(0, 300);
    return new StartRefused(words || `GitHub gave it no machine: ${page ?? "its run's page"} says why`, {
      ends: false,
    });
  }

  /** The log of a run's job, kept once read; nothing while GitHub has none yet. */
  async #log(slug: string, its: RunJob | undefined, jobId: string): Promise<string | undefined> {
    const kept = this.#logs.get(jobId);
    if (kept !== undefined) return kept;
    if (its === undefined) return undefined;
    const log = await this.#api.request("GET", `repos/${slug}/actions/jobs/${its.id}/logs`);
    // Not there yet (404): waited for. Anything else is GitHub failing to say, asked again later.
    if (log.status === 404) return undefined;
    if (log.status !== 200) throw new Error(`GitHub answered ${log.status}: ${message(log)}`);
    this.#logs.set(jobId, log.body);
    return log.body;
  }

  /** GitHub's machines install this version from Towerline's releases: one that isn't released can't run there. */
  #isReleased(): Promise<void> {
    this.#released ??= (async () => {
      const answer = await this.#api.request("GET", `repos/${RELEASES}/releases/tags/v${this.#version}`);
      if (answer.status === 404) {
        throw new Error(
          `Towerline ${this.#version} isn't released: GitHub's machines install a released Towerline, the agent's version`,
        );
      }
      if (answer.status !== 200) throw new Error(`GitHub answered ${answer.status}: ${message(answer)}`);
    })().catch((error: unknown) => {
      this.#released = undefined;
      throw error;
    });
    return this.#released;
  }

  /**
   * Waits for the commit to be on GitHub: a run in the background is queued as its push goes. One that never comes
   * means the push didn't happen: the job is canceled. A run in the foreground was pushed before it ran: a commit not
   * there went to another remote, and fails the job at once.
   */
  async #pushed(slug: string, commit: string, background: boolean, turn?: StartTurn): Promise<void> {
    const until = this.#now() + (background ? this.#pushWaitMs : 0);
    for (let waited = false; ; waited = true) {
      const answer = await this.#api.request("GET", `repos/${slug}/commits/${commit}`);
      if (answer.status === 200) {
        if (waited) turn?.asks();
        return;
      }
      if (answer.status !== 404 && answer.status !== 422) {
        throw new Error(`GitHub answered ${answer.status}: ${message(answer)}`);
      }
      if (!background) throw new Error(`its commit isn't on GitHub (${slug}): pushed to another remote?`);
      if (this.#now() >= until) throw new StartCanceled(`its commit never reached GitHub: the push didn't happen`);
      if (!waited) turn?.waits();
      await this.#sleep(this.#pushPollMs);
    }
  }

  /** The repository's default branch, where its dispatcher is read from: asked once. */
  #defaultBranch(slug: string): Promise<string> {
    let branch = this.#branches.get(slug);
    if (branch === undefined) {
      branch = (async () => {
        const answer = await this.#api.request("GET", `repos/${slug}`);
        const name = (json(answer.body) as { default_branch?: unknown }).default_branch;
        if (answer.status !== 200 || typeof name !== "string") {
          throw new Error(`GitHub didn't say ${slug}'s default branch (${answer.status}): ${message(answer)}`);
        }
        return name;
      })();
      branch.catch(() => this.#branches.delete(slug));
      this.#branches.set(slug, branch);
    }
    return branch;
  }
}

/** A body as JSON, or nothing. */
function json(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return {};
  }
}

/** What an answer's body says went wrong: GitHub's `message`, or the first line of a body that isn't JSON. */
function message(answer: Answer): string {
  let said: unknown;
  try {
    said = JSON.parse(answer.body);
  } catch {
    return answer.body.split("\n")[0]?.slice(0, 200) || "no message";
  }
  const text = (said as { message?: unknown } | null)?.message;
  return typeof text === "string" ? text : "no message";
}

/** A GitHub log as it reads: each line without its timestamp, the first without its byte-order mark. */
export function readable(log: string): string {
  return log
    .replace(/^﻿/, "")
    .split("\n")
    .map((line) => line.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, ""))
    .join("\n");
}
