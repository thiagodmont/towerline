import { AgentClient, events } from "./client.ts";
import { type PullRequest, repoUrl } from "./codehost.ts";
import { targetsHere } from "./routing.ts";

/*
 * The jobs a run still has to queue (docs/plan/queue.md › Jobs to come): a job is queued once those it needs ended, and
 * until then only its run knows of it. The run says them to the agent (`Telling`), which keeps them while it is
 * connected (`Coming`). They hold nothing: no place, slot or lock.
 *
 * That it goes on is said the same way, from before its first job to its end, with what it hasn't settled (› Waiting for
 * a commit): `towerline wait` can't tell from the queue, which has nothing of a run between two of its jobs.
 */

/** A job a run is still to queue, and the run's jobs it waits for. */
export interface JobToCome {
  name: string;
  /** Where it may run, in the order it prefers them. */
  targets: string[];
  /** The jobs it waits for that haven't ended, by name, each with the jobs of the queue it is so far (its entries). */
  after: { name: string; jobs: string[] }[];
  /** The user's machines it waits for once none of those is left, none of them there: as the agent says it (a standby). */
  away?: readonly string[];
}

/** What a run says of itself, with its jobs to come. */
export interface RunToCome {
  project: string;
  commit?: string;
  branch?: string;
  repo?: string;
  pr?: PullRequest;
  jobs: JobToCome[];
  /** The machine that pushed it (`JobRequest.pushedBy`). */
  pushedBy?: string;
  /** Its id, the same for every agent it says itself to; none from a Towerline before `wait`. */
  id?: string;
  /** Whether its working tree has changes: its jobs aren't its commit's. */
  dirty?: boolean;
  /** Its jobs, by name. */
  planned?: string[];
  /** Those of them it hasn't settled: that didn't end, or should have run and never were in the queue. */
  left?: string[];
  /** The jobs of the queue whose failure doesn't fail it (`continue-on-error`), by id. */
  allowed?: string[];
  /** What those of its jobs that passed, or were skipped by their `if:`, gave, by name: for a run that reuses it. */
  results?: Record<string, Given>;
  /** How it is started again, for a run in the background: once its process is gone, the agent finishes it (`Unfinished`). */
  how?: RunHow;
  /** Whether its jobs replace those of older runs of its branch (`--replace`). */
  replaces?: boolean;
  /** Whether it goes on with the run of that id, whose process is gone. */
  goesOn?: boolean;
  /** Whether it says its end itself: one whose connection only closes was cut short, as the computer shut down, say. */
  over?: boolean;
  /** Whether all it has left waits for machines of the user's, on a standby, where none is ever there: it ends for now. */
  rests?: boolean;
}

/** How a run is started again. */
export interface RunHow {
  /** What `towerline run` was given, but for what says where it runs (`--detach`) and what it replaces. */
  args: string[];
  /** A folder of its repository: its main working tree, or the one it was started in when there is none. */
  root: string;
  /** When a standby gave it back: how old it is counts from then, as it waited for this machine. */
  back?: number;
}

/** What a job that needn't run again gave: its result, and its outputs for the jobs that need it. */
export interface Given {
  result: "success" | "skipped";
  outputs: Record<string, string>;
}

/** What of a run changes as it goes. */
export interface RunNow {
  jobs: JobToCome[];
  left?: string[];
  allowed?: string[];
  results?: Record<string, Given>;
  over?: boolean;
  rests?: boolean;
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
  const { project, commit, branch, repo, pr, id, dirty, planned, pushedBy, how, goesOn, replaces } = body;
  if (!isText(project)) return "`project` is a string";
  for (const [name, value] of Object.entries({ commit, branch, repo, id, pushedBy })) {
    if (value !== undefined && !isText(value)) return `\`${name}\` is a string, not a blank one`;
  }
  if (pr !== undefined && !(isObject(pr) && Number.isSafeInteger(pr.number) && (pr.url === null || isText(pr.url)))) {
    return "`pr` is `{number, url}`: a whole number, and a string or null";
  }
  if (dirty !== undefined && typeof dirty !== "boolean") return "`dirty` is true or false";
  if (planned !== undefined && !areTexts(planned)) return "`planned` is a list of jobs' names";
  if (how !== undefined && !isHow(how)) return "`how` is `{args, root}`: a list of strings, and a folder";
  if (goesOn !== undefined && typeof goesOn !== "boolean") return "`goesOn` is true or false";
  if (replaces !== undefined && typeof replaces !== "boolean") return "`replaces` is true or false";
  const now = parseRunNow(body);
  if (typeof now === "string") return now;
  return {
    project,
    ...(isText(commit) ? { commit } : {}),
    ...(isText(branch) ? { branch } : {}),
    // Shown: without the credentials a URL may carry, as a job's.
    ...(isText(repo) ? { repo: repoUrl(repo) } : {}),
    ...(isObject(pr) ? { pr: { number: pr.number as number, url: pr.url as string | null } } : {}),
    ...(isText(id) ? { id } : {}),
    ...(isText(pushedBy) ? { pushedBy } : {}),
    ...(dirty === true ? { dirty } : {}),
    ...(areTexts(planned) ? { planned } : {}),
    ...(isHow(how) ? { how: { args: how.args, root: how.root } } : {}),
    ...(replaces === true ? { replaces } : {}),
    ...(goesOn === true ? { goesOn } : {}),
    ...now,
  };
}

/** What of a run is so now, as it says it, checked: or what is wrong with it. */
export function parseRunNow(body: unknown): RunNow | string {
  const { jobs: given, left, allowed, results, over, rests } = Object(body) as Record<string, unknown>;
  const jobs = parseJobsToCome(given);
  if (typeof jobs === "string") return jobs;
  if (left !== undefined && !areTexts(left)) return "`left` is a list of jobs' names";
  if (allowed !== undefined && !areTexts(allowed)) return "`allowed` is a list of jobs' ids";
  if (results !== undefined && !areGiven(results)) {
    return "`results` is an object of `{result, outputs}` by job: `success` or `skipped`, and an object of strings";
  }
  return {
    jobs,
    ...(left === undefined ? {} : { left }),
    ...(allowed === undefined ? {} : { allowed }),
    ...(results === undefined ? {} : { results }),
    ...(over === true ? { over } : {}),
    ...(rests === true ? { rests } : {}),
  };
}

const isHow = (value: unknown): value is RunHow =>
  isObject(value) &&
  Array.isArray(value.args) &&
  value.args.every((arg) => typeof arg === "string") &&
  isText(value.root);

const areGiven = (value: unknown): value is Record<string, Given> =>
  isObject(value) &&
  Object.values(value).every(
    (one) =>
      isObject(one) &&
      (one.result === "success" || one.result === "skipped") &&
      isObject(one.outputs) &&
      Object.values(one.outputs).every((output) => typeof output === "string"),
  );

/** What is kept of a run as it begins. */
export interface RunBegan {
  id: string;
  project: string;
  commit: string;
  planned: string[];
  repo?: string;
  /** The machine that pushed it (`JobRequest.pushedBy`). */
  pushedBy?: string;
  branch?: string;
  how?: RunHow;
  replaces?: boolean;
}

/** Where the runs of commits are kept (`Store`): what they had left, once they are over or the agent started again. */
export interface RunsKept {
  runBegan(run: RunBegan & RunKept): void;
  runNow(id: string, now: RunKept): void;
  runEnded(id: string): void;
}

/** What is kept of a run as it goes. */
export interface RunKept {
  left: string[];
  allowed: string[];
  results: Record<string, Given>;
  /** The jobs it was still to queue: shown until it is finished, when its process is gone. */
  jobs?: JobToCome[];
  /** Whether it ended for now, as all it has left waits for machines of the user's (a standby's). */
  rests?: boolean;
}

/** How long a run that was cut short is kept as one that goes on, in case the agent is stopped too (a shutdown). */
export const CUT_MS = 30_000;

/** The runs connected now, as the agent keeps them: in memory, for as long as each is connected. */
export class Coming {
  /** Each with the connection it is held by: the last it made. */
  readonly #runs = new Map<string, { run: RunToCome; held: symbol }>();
  readonly #kept: RunsKept | undefined;
  readonly #cutMs: number;
  /** Those cut short a moment ago, whose end isn't kept yet. */
  readonly #cut = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #onCut: ((id: string, rests: boolean) => void) | undefined;

  /**
   * `onCut` hears of each run that ended and isn't over, whose end isn't kept then: on a standby, where nobody stops one by
   * hand. `rests`: it ended for now, by itself.
   */
  constructor(kept?: RunsKept, cutMs = CUT_MS, onCut?: (id: string, rests: boolean) => void) {
    this.#kept = kept;
    this.#cutMs = cutMs;
    this.#onCut = onCut;
  }

  /** The agent stops: a run cut short just before was by the same shutdown, and is the next agent's to finish. */
  stop(): void {
    for (const timer of this.#cut.values()) clearTimeout(timer);
    this.#cut.clear();
  }

  /** A run connected: the id it says its changes by, and what lets go of it once its connection closes. */
  add(run: RunToCome): { id: string; remove: () => void } {
    const { id = crypto.randomUUID(), project, commit, dirty, planned, left, allowed = [], results = {} } = run;
    const { jobs, rests = false } = run;
    const held = Symbol(id);
    // Only a commit's: jobs that ran changes of the working tree say nothing of the commit.
    const kept = commit !== undefined && dirty !== true && planned !== undefined && left !== undefined;
    // Kept first: were it to fail after, no connection would let go of the run.
    const { repo, pushedBy, branch, how, replaces } = run;
    const whose = {
      ...(repo === undefined ? {} : { repo }),
      ...(pushedBy === undefined ? {} : { pushedBy }),
      ...(branch === undefined ? {} : { branch }),
      ...(how === undefined ? {} : { how }),
      ...(replaces === true ? { replaces } : {}),
    };
    if (kept) this.#kept?.runBegan({ id, project, commit, planned, left, allowed, results, jobs, rests, ...whose });
    this.#runs.set(id, { run, held });
    clearTimeout(this.#cut.get(id));
    this.#cut.delete(id);
    const remove = () => {
      // It connected again since: the end of an older connection isn't the run's.
      const its = this.#runs.get(id);
      if (its?.held !== held) return;
      this.#runs.delete(id);
      if (!kept) return;
      const end = () => {
        this.#cut.delete(id);
        this.#kept?.runEnded(id);
      };
      if (how === undefined || its.run.over === true) end();
      else if (this.#onCut !== undefined) this.#onCut(id, its.run.rests === true);
      else this.#later(id, end);
    };
    return { id, remove };
  }

  /** Keeps the end of a run that was cut short in a while: one that can't be kept then (a full disk, say) is tried again. */
  #later(id: string, end: () => void): void {
    const timer = setTimeout(() => {
      try {
        end();
      } catch {
        this.#later(id, end);
      }
    }, this.#cutMs);
    timer.unref?.();
    this.#cut.set(id, timer);
  }

  /** A run is this now. Whether it is connected. */
  set(id: string, now: RunNow): boolean {
    const its = this.#runs.get(id);
    if (its === undefined) return false;
    const before = its.run;
    // It may go on after all.
    const run = { ...before, rests: false, ...now };
    const { left, allowed = [], results = {}, jobs, rests = false } = run;
    const same = Bun.deepEquals(
      [left, allowed, results, jobs, rests],
      [before.left, before.allowed ?? [], before.results ?? {}, before.jobs, before.rests ?? false],
    );
    // Kept first: one that isn't is said again, and is still a change then.
    if (left !== undefined && !same) this.#kept?.runNow(id, { left, allowed, results, jobs, rests });
    its.run = run;
    return true;
  }

  /** Whether a run is connected. */
  has(id: string): boolean {
    return this.#runs.has(id);
  }

  /**
   * The jobs to come of every run that has some, in the order they connected, on the targets there are `here`: a job goes
   * to none of the others.
   */
  list(here: readonly string[]): RunToCome[] {
    return [...this.#runs.values()].flatMap(({ run }) => {
      if (run.jobs.length === 0) return [];
      const {
        id: _i,
        dirty: _d,
        planned: _p,
        left: _l,
        allowed: _a,
        results: _r,
        how: _h,
        goesOn: _g,
        replaces: _c,
        over: _o,
        rests: _s,
        ...shown
      } = run;
      return { ...shown, jobs: onTargets(run.jobs, here) };
    });
  }
}

/** Jobs to come, on the targets there are `here`. */
export const onTargets = (jobs: readonly JobToCome[], here: readonly string[]): JobToCome[] =>
  jobs.map((job) => {
    const { targets } = targetsHere(job.targets, here);
    return targets.length === 0 ? job : { ...job, targets };
  });

/** How long the agent has to take a change. */
export const TELL_MS = 5000;

/** How long after its agent went away a run looks for another: twice as long each time, up to `AGAIN_MOST` times it. */
const AGAIN_MS = 250;
const AGAIN_MOST = 16;

/** How long a run that ends looks for one, to say its end. */
const END_MS = 2000;

/** What a run says of itself that doesn't change. */
export type RunSaid = Omit<RunToCome, keyof RunNow | "id">;

/**
 * Says a run to the agent, over a connection held from before its first job is queued to its end: that it goes on, and
 * how it is (`RunNow`). It never fails the run. When the agent goes away, it is all said again to the next, by the same id:
 * an agent leaves once its queue is empty, which it is between two jobs of a run.
 */
export class Telling {
  readonly #client: AgentClient;
  readonly #run: () => Promise<RunSaid>;
  readonly #againMs: number;
  readonly #endMs: number;
  readonly #taken: (() => void) | undefined;
  /** Its id: that of the run it goes on with, when it does. */
  readonly id: string;
  /** What it says now, and what was said last, or is being said: nothing when that failed. */
  #now: RunNow = { jobs: [] };
  #said = "";
  /** The changes being said: they go on until the last is. */
  #saying: Promise<void> | undefined;
  #held: { id: string; abort: AbortController } | undefined;
  /** The connection being made. */
  #opening: AbortController | undefined;
  #again: ReturnType<typeof setTimeout> | undefined;
  /** What it says of itself: found once, as it was when the run began. */
  #made: RunSaid | undefined;
  /** The tries since an agent had it. */
  #tries = 0;
  /** Whether an agent had it. */
  #known = false;
  #over = false;

  constructor(
    socket: string,
    run: () => Promise<RunSaid>,
    {
      againMs = AGAIN_MS,
      endMs = END_MS,
      id = crypto.randomUUID(),
      taken,
    }: {
      againMs?: number;
      endMs?: number;
      id?: string;
      /** Told when the agent has another process finish it, having taken this one for gone. */
      taken?: () => void;
    } = {},
  ) {
    this.#client = new AgentClient(socket);
    this.#run = run;
    this.#againMs = againMs;
    this.#endMs = endMs;
    this.id = id;
    this.#taken = taken;
  }

  /**
   * The run is so now: the last said is what counts. Done once the agent has it, or can't: a run waits for it before it
   * queues its first job, so that no agent takes a pause of the run for its end.
   */
  say(now: RunNow): Promise<void> {
    this.#now = now;
    if (this.#saying === undefined) {
      if (this.#over || JSON.stringify(now) === this.#said) return Promise.resolve();
      this.#saying = this.#catchUp();
    }
    return this.#saying;
  }

  /**
   * As `say`, again and again until an agent has it, or `enough`: one that goes away before it does has the run's jobs, and
   * nothing that says what is left of it. Whether one has it.
   */
  async known(now: RunNow, enough: AbortSignal): Promise<boolean> {
    const over = new Promise<void>((resolve) => {
      if (enough.aborted) resolve();
      else enough.addEventListener("abort", () => resolve(), { once: true });
    });
    while (!enough.aborted && !this.#over) {
      await Promise.race([this.say(now), over]);
      if (this.heard) return true;
      await Promise.race([Bun.sleep(this.#againMs), over]);
    }
    return this.heard;
  }

  /**
   * The run is over, with these left: jobs that should have run, and never will. An agent that just left is given a moment
   * to be there again: it leaves as the queue empties, which a run's last job may do. One that was `cut` short, by a signal,
   * doesn't say that it is over.
   */
  async end({ jobs = [], ...now }: Omit<RunNow, "over" | "jobs"> & { jobs?: JobToCome[] }, cut = false): Promise<void> {
    // One no agent knew has no end to say.
    const until = Date.now() + (this.#known ? this.#endMs : 0);
    while (!this.#over && Date.now() < until) {
      await Promise.race([
        this.say(cut ? { ...now, jobs } : { ...now, jobs: [], over: true }),
        Bun.sleep(until - Date.now()),
      ]);
      if (this.#said !== "") break;
      await Bun.sleep(Math.min(this.#againMs, until - Date.now()));
    }
    this.close();
  }

  /** Whether an agent has what was said last. */
  get heard(): boolean {
    return !this.#over && this.#said !== "" && this.#saying === undefined;
  }

  /** Lets go of the agent. */
  close(): void {
    this.#over = true;
    clearTimeout(this.#again);
    this.#opening?.abort();
    this.#held?.abort.abort();
  }

  async #catchUp(): Promise<void> {
    for (;;) {
      const text = JSON.stringify(this.#now);
      if (this.#over || text === this.#said) break;
      this.#said = text;
      try {
        await this.#tell(this.#now);
      } catch {
        // No agent, one that is going, or one too busy to answer: said again in a moment, to the one there then.
        this.#later();
        break;
      }
    }
    // With nothing awaited since the last look: a change said from here on starts another.
    this.#saying = undefined;
  }

  /** Says it all again in a moment. The connection it has stays: an agent takes its end for the run's. */
  #later(): void {
    this.#said = "";
    clearTimeout(this.#again);
    if (this.#over) return;
    const wait = this.#againMs * Math.min(2 ** this.#tries++, AGAIN_MOST);
    this.#again = setTimeout(() => void this.say(this.#now), wait);
    this.#again.unref?.();
  }

  async #tell(now: RunNow): Promise<void> {
    if (this.#held !== undefined) {
      const path = `/v1/coming/${encodeURIComponent(this.#held.id)}`;
      const kept = await this.#client.request("POST", path, now, AbortSignal.timeout(TELL_MS)).catch(() => undefined);
      if (kept?.ok) return;
    }
    // None yet, another agent, which doesn't know this run, or one too busy to answer: the connection it has, if any, is
    // let go of once the next is there, as the end of its last one is the run's.
    const before = this.#held;
    this.#made ??= await this.#run();
    if (this.#over) return;
    const abort = new AbortController();
    this.#opening = abort;
    const late = setTimeout(() => abort.abort(), TELL_MS);
    try {
      const res = await this.#client.request(
        "POST",
        "/v1/coming",
        { ...this.#made, id: this.id, ...now },
        abort.signal,
      );
      if (!res.ok) {
        if (res.status >= 500) throw new Error(`the agent answered ${res.status}`);
        if (res.status === 409) this.#taken?.();
        // An agent from before this: nothing to say to it, now or later.
        this.#over = true;
        return;
      }
      const stream = events(res) as AsyncGenerator<unknown>;
      // Its id as the agent says it: one from before runs had their own gives another.
      const first = (await stream.next()).value as { id: string };
      const held = { id: first.id, abort };
      this.#held = held;
      before?.abort.abort();
      this.#known = true;
      this.#tries = 0;
      // Read on, so its heartbeats don't pile up: it ends when the agent goes, or the run is over.
      void (async () => {
        for await (const _ of stream);
      })()
        .catch(() => {})
        .then(() => {
          if (this.#held !== held) return;
          // The agent went away.
          this.#held = undefined;
          this.#later();
        });
    } finally {
      clearTimeout(late);
      this.#opening = undefined;
    }
  }
}
