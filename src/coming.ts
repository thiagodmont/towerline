import { AgentClient, events } from "./client.ts";
import { type PullRequest, repoUrl } from "./codehost.ts";
import { targetsHere } from "./routing.ts";

/*
 * The jobs a run still has to queue (docs/PLAN.md › Jobs to come): a job is queued once those it needs ended, and until
 * then only its run knows of it. The run says them to the agent (`Telling`), which keeps them while it is connected
 * (`Coming`). They hold nothing: no place, slot or lock.
 */

/** A job a run is still to queue, and the run's jobs it waits for. */
export interface JobToCome {
  name: string;
  /** Where it may run, in the order it prefers them. */
  targets: string[];
  /** The jobs it waits for that haven't ended, by name, each with the jobs of the queue it is so far (its entries). */
  after: { name: string; jobs: string[] }[];
}

/** What a run says of itself, with its jobs to come. */
export interface RunToCome {
  project: string;
  commit?: string;
  branch?: string;
  repo?: string;
  pr?: PullRequest;
  jobs: JobToCome[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
const areTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);

/** The jobs to come as a run says them, checked: or why they aren't. */
export function parseJobsToCome(jobs: unknown): JobToCome[] | string {
  const wrong = "`jobs` is a list of `{name, targets, after: [{name, jobs}]}`";
  if (!Array.isArray(jobs)) return wrong;
  const read: JobToCome[] = [];
  for (const job of jobs) {
    if (!isObject(job) || !isText(job.name) || !areTexts(job.targets) || job.targets.length === 0) return wrong;
    if (!Array.isArray(job.after)) return wrong;
    const after: JobToCome["after"] = [];
    for (const one of job.after) {
      if (!isObject(one) || !isText(one.name) || !areTexts(one.jobs)) return wrong;
      after.push({ name: one.name, jobs: one.jobs });
    }
    read.push({ name: job.name, targets: job.targets, after });
  }
  return read;
}

/** What a run says as it connects, checked: or what is wrong with it. */
export function parseRunToCome(body: unknown): RunToCome | string {
  if (!isObject(body)) return "a run is a JSON object";
  const { project, commit, branch, repo, pr } = body;
  if (!isText(project)) return "`project` is a string";
  for (const [name, value] of Object.entries({ commit, branch, repo })) {
    if (value !== undefined && !isText(value)) return `\`${name}\` is a string, not a blank one`;
  }
  if (pr !== undefined && !(isObject(pr) && Number.isSafeInteger(pr.number) && (pr.url === null || isText(pr.url)))) {
    return "`pr` is `{number, url}`: a whole number, and a string or null";
  }
  const jobs = parseJobsToCome(body.jobs);
  if (typeof jobs === "string") return jobs;
  return {
    project,
    ...(isText(commit) ? { commit } : {}),
    ...(isText(branch) ? { branch } : {}),
    // Shown: without the credentials a URL may carry, as a job's.
    ...(isText(repo) ? { repo: repoUrl(repo) } : {}),
    ...(isObject(pr) ? { pr: { number: pr.number as number, url: pr.url as string | null } } : {}),
    jobs,
  };
}

/** The jobs to come of the runs connected now, as the agent keeps them: in memory, for as long as each is connected. */
export class Coming {
  readonly #runs = new Map<string, RunToCome>();

  /** A run connected: the id it changes its jobs by. */
  add(run: RunToCome): string {
    const id = crypto.randomUUID();
    this.#runs.set(id, run);
    return id;
  }

  /** A run's jobs to come are these now. Whether it is connected. */
  set(id: string, jobs: JobToCome[]): boolean {
    const run = this.#runs.get(id);
    if (run === undefined) return false;
    this.#runs.set(id, { ...run, jobs });
    return true;
  }

  remove(id: string): void {
    this.#runs.delete(id);
  }

  /** Every run's, in the order they connected, on the targets there are `here`: a job goes to none of the others. */
  list(here: readonly string[]): RunToCome[] {
    return [...this.#runs.values()].map((run) => ({
      ...run,
      jobs: run.jobs.map((job) => {
        const { targets } = targetsHere(job.targets, here);
        return targets.length === 0 ? job : { ...job, targets };
      }),
    }));
  }
}

/** How long the agent has to take a change. */
const TELL_MS = 5000;

/**
 * Says a run's jobs to come to the agent, over a connection held while there are some. It never fails the run nor holds
 * it up: what can't be said isn't shown. After an agent that went away, the next change is said to the one there then.
 */
export class Telling {
  readonly #client: AgentClient;
  readonly #run: () => Promise<Omit<RunToCome, "jobs">>;
  #jobs: readonly JobToCome[] = [];
  /** What was said last, or tried. */
  #said = "[]";
  /** Whether a change is being said: it goes on until the last is. */
  #saying = false;
  #held: { id: string; abort: AbortController } | undefined;
  /** The connection being made. */
  #opening: AbortController | undefined;
  #over = false;

  constructor(socket: string, run: () => Promise<Omit<RunToCome, "jobs">>) {
    this.#client = new AgentClient(socket);
    this.#run = run;
  }

  /** Its jobs to come are these now: the last said is what counts. */
  say(jobs: readonly JobToCome[]): void {
    this.#jobs = jobs;
    if (!this.#saying) void this.#catchUp();
  }

  /** The run is over: it has none to come. */
  close(): void {
    this.#over = true;
    this.#opening?.abort();
    this.#held?.abort.abort();
  }

  async #catchUp(): Promise<void> {
    this.#saying = true;
    for (;;) {
      const text = JSON.stringify(this.#jobs);
      if (this.#over || text === this.#said) break;
      this.#said = text;
      try {
        await this.#tell(this.#jobs);
      } catch {
        // No agent, or one that is going: said again with the next change.
        this.#held?.abort.abort();
        this.#held = undefined;
      }
    }
    // With nothing awaited since the last look: a change said from here on starts another.
    this.#saying = false;
  }

  async #tell(jobs: readonly JobToCome[]): Promise<void> {
    if (jobs.length === 0) {
      this.#held?.abort.abort();
      this.#held = undefined;
      return;
    }
    if (this.#held !== undefined) {
      const path = `/v1/coming/${this.#held.id}`;
      const kept = await this.#client
        .request("POST", path, { jobs }, AbortSignal.timeout(TELL_MS))
        .catch(() => undefined);
      if (kept?.ok) return;
      // Another agent, which doesn't know this run.
      this.#held?.abort.abort();
      this.#held = undefined;
    }
    const run = await this.#run();
    if (this.#over) return;
    const abort = new AbortController();
    this.#opening = abort;
    try {
      const res = await this.#client.request("POST", "/v1/coming", { ...run, jobs }, abort.signal);
      if (!res.ok) {
        // An agent from before them: nothing to say to it, now or later.
        this.#over = res.status === 404;
        return;
      }
      const stream = events(res) as AsyncGenerator<unknown>;
      const first = (await stream.next()).value as { id: string };
      this.#held = { id: first.id, abort };
      // Read on, so its heartbeats don't pile up: it ends when the agent goes, or the run is over.
      void (async () => {
        for await (const _ of stream);
      })().catch(() => {});
    } finally {
      this.#opening = undefined;
    }
  }
}
