import { type CodeHost, type CommitStatus, hostOf as codeHostOf } from "./codehost.ts";
import { FINAL, type Job } from "./model.ts";
import { printable } from "./printable.ts";
import { LOCAL, machineOf, takesNoSlot } from "./routing.ts";
import { awayText, duration } from "./run.ts";
import type { Store } from "./store.ts";

/**
 * What a job's status says on its commit, at the code host: its state there, its name, and a line of words, which say
 * the target that runs it (`passed on github in 1 min 41 s`), or which of the user's machines (`passed on phone`). The name never does: the code host keys a status by its
 * name, and a job's target is known only once it has a slot, so a name with it would leave its pending status behind.
 * `goesOn`: its run was cut short, and is to be finished (`Unfinished`). `away`: the machines it waits for, on a standby.
 */
export function statusOf(job: Job, goesOn = false, away: readonly string[] = [], hands = false): CommitStatus {
  const context = `towerline/${job.name}`.slice(0, 200);
  const took = job.startedAt === null || job.endedAt === null ? "" : ` in ${duration(job.endedAt - job.startedAt)}`;
  const on = job.target === null ? "" : ` on ${machineOf(job) ?? job.target}`;
  // One that its target is asked to start waits still: refused, it goes back in the queue, and its status with it.
  const waits = job.state === "running" && job.remote?.waits === true;
  const starting = waits || (job.state === "running" && (job.target !== LOCAL || hands) && job.remote === undefined);
  const [state, description]: [CommitStatus["state"], string] = (() => {
    switch (starting ? "queued" : job.state) {
      case "queued":
        if (waits) return ["pending", `waiting for a machine${on}`];
        if (job.state === "queued" && away.length > 0) return ["pending", `waiting for ${awayText(away)}`];
        // Where it will run, when only one target may run it.
        return [
          "pending",
          `waiting for ${job.targets.length === 1 && takesNoSlot(job, job.targets[0]) ? "its turn" : "a slot"}${job.targets.length === 1 ? ` on ${job.targets[0]}` : ""}`,
        ];
      case "running":
        return ["pending", `running${on}`];
      case "passed":
        return ["success", `passed${on}${took}`];
      case "failed":
        if (job.why !== undefined) return ["failure", `failed: ${job.why}`];
        return ["failure", `failed${on}${job.exitCode === null ? "" : ` (exit ${job.exitCode})`}${took}`];
      case "canceled":
        if (job.cut && goesOn)
          return [
            "pending",
            away.length > 0 ? `waiting for ${awayText(away)}` : "waiting to be queued again, as its run was cut short",
          ];
        if (job.why !== undefined) return ["error", `canceled: ${job.why}`];
        return ["error", job.replacedBy === undefined ? "canceled" : "replaced by a newer run"];
      case "lost":
        return ["error", "lost: its run went away"];
    }
  })();
  const url = job.remote?.url;
  return { state, context, description: description.slice(0, 140), ...(url === undefined ? {} : { url }) };
}

/**
 * Kept as a job's `reported` once its status won't be posted: its commit never reached the code host, or another agent
 * says it (`Reporter.leave`).
 */
export const GAVE_UP = "gave up";

/** The longest wait before a post is tried again. */
const MAX_RETRY_MS = 60_000;

/** The most posts that go out at once: each may be a program of its own (`gh`), and a sweep has a job for every status. */
const AT_ONCE = 8;

/** Kept as a job's `reported` once a later job of the same repository, commit and name reports instead. */
export const SUPERSEDED = "superseded";

/** What a job's last posted status was, as `reported` keeps it. */
function key(status: CommitStatus): string {
  return `${status.state}: ${status.description}${status.url === undefined ? "" : ` ${status.url}`}`;
}

export interface ReporterOptions {
  store: Store;
  /** Cancels a job (its commit never reached the code host). */
  cancel: (id: string) => unknown;
  hostOf?: (repo: string) => CodeHost | undefined;
  /** How long until a post is tried again, when its commit isn't at the code host yet or the post failed. */
  retryMs?: number;
  /** How long after a job came a commit that isn't at the code host is given up on: its push never happened. */
  giveUpMs?: number;
  /** How many times in a row a failing post is tried, before it waits for the next change or start. */
  tries?: number;
  now?: () => number;
  say?: (text: string) => void;
  /** Waits until what is posted is saved elsewhere (`Saving`), for a standby. */
  saved?: () => Promise<void>;
  /** The user's machines that a queued job waits for, none of them there: said where they don't come and go (a standby). */
  away?: (job: Job) => readonly string[] | undefined;
  /** Whether a job of `local` is handed to another machine, as on a standby: it runs once that one has it, and not before. */
  hands?: boolean;
}

/**
 * Posts the status of the jobs that asked for it (`towerline run --report`) on their commits at the code host, as
 * they change: pending while they wait and run, then how they ended. One post at a time for each job, always its
 * latest state, kept in the store once posted (`reported`), so a status missed while the agent was away is posted when
 * it starts again (`sweep`). A push's jobs are queued before its commits reach the code host: the post is tried again
 * until they do, and once `giveUpMs` passed without them the job is canceled (its push never happened).
 */
export class Reporter {
  readonly #store: Store;
  readonly #cancel: (id: string) => unknown;
  readonly #hostOf: (repo: string) => CodeHost | undefined;
  readonly #retryMs: number;
  readonly #giveUpMs: number;
  readonly #tries: number;
  readonly #now: () => number;
  readonly #say: (text: string) => void;
  readonly #saved: (() => Promise<void>) | undefined;
  readonly #away: (job: Job) => readonly string[] | undefined;
  readonly #hands: boolean;
  /** The jobs being posted: a change meanwhile is posted by the same loop. */
  readonly #posting = new Map<string, Promise<void>>();
  /** The jobs that changed while being posted. */
  readonly #again = new Set<string>();
  /** How to wake the post of a job that waits to try again. */
  readonly #waiting = new Map<string, () => void>();
  /** What was said once already, not to say it at each post. */
  readonly #said = new Set<string>();
  /** How many posts go out now, and those that wait for one of them to be over. */
  #out = 0;
  readonly #turns: (() => void)[] = [];
  #closed = false;
  readonly #wake = new Set<() => void>();

  constructor({
    store,
    cancel,
    hostOf = (repo) => codeHostOf(repo),
    retryMs = 5000,
    giveUpMs = 10 * 60_000,
    tries = 5,
    now = Date.now,
    say = (text) => console.error(`towerline agent: ${text}`),
    saved,
    away = () => undefined,
    hands = false,
  }: ReporterOptions) {
    this.#hands = hands;
    this.#saved = saved;
    this.#away = away;
    this.#store = store;
    this.#cancel = cancel;
    this.#hostOf = hostOf;
    this.#retryMs = retryMs;
    this.#giveUpMs = giveUpMs;
    this.#tries = tries;
    this.#now = now;
    this.#say = say;
  }

  /** Its status, which is no end for one that is to be queued again. */
  #statusOf(job: Job): CommitStatus {
    const goesOn = job.cut === true && job.run !== undefined && this.#store.isOpen(job.run);
    return statusOf(job, goesOn, this.#away(job), this.#hands);
  }

  /** A job changed: its status is posted, when it asked for that. */
  changed(job: Job): void {
    if (job.report !== true || this.#closed) return;
    // Being posted: the loop reads its latest state again before it ends, and once more after (`#again`).
    if (this.#posting.has(job.id)) {
      this.#again.add(job.id);
      // Waiting to try again: it tries now, with the new state (a foreground job's end, its push just landed).
      this.#waiting.get(job.id)?.();
      return;
    }
    const posting = this.#post(job.id)
      .catch((error: unknown) => this.#say(`job \`${job.id}\`: its status wasn't posted: ${String(error)}`))
      .finally(() => {
        this.#posting.delete(job.id);
        if (this.#again.delete(job.id)) {
          const now = this.#closed ? undefined : this.#store.get(job.id);
          if (now !== undefined) this.changed(now);
        }
      });
    this.#posting.set(job.id, posting);
  }

  /** Whether a status is being posted now, but for those that wait to be tried again. */
  get busy(): boolean {
    return this.#posting.size > this.#waiting.size;
  }

  /** Posts what wasn't, for the jobs that asked: those that changed while no agent was there to post it. */
  sweep(): void {
    for (const job of this.#store.list()) {
      const reported = this.#store.reported(job.id);
      if (job.report === true && reported !== SUPERSEDED && reported !== key(this.#statusOf(job))) this.changed(job);
    }
  }

  /**
   * Leaves the statuses of the jobs there are to the agent this queue was copied from: those that hadn't ended, and those
   * it hadn't posted yet. Before they are ended here: what is posted of them would be false there.
   */
  leave(): void {
    for (const job of this.#store.list()) {
      if (job.report !== true) continue;
      const reported = this.#store.reported(job.id);
      // As it ends here: one that only waited is said to come still, which is the other agent's to change.
      if (reported === SUPERSEDED || (FINAL.has(job.state) && reported === key(statusOf(job)))) continue;
      this.#store.setReported(job.id, GAVE_UP);
    }
  }

  /** Stops posting: waits `ms` at most for the posts going on; the rest are posted when the agent starts again. */
  async close(ms: number): Promise<void> {
    await Promise.race([Promise.all(this.#posting.values()), Bun.sleep(ms)]);
    this.#closed = true;
    for (const wake of this.#wake) wake();
  }

  /** Does a post once fewer than `AT_ONCE` go out, in the order they were asked. */
  async #inTurn<T>(work: () => Promise<T>): Promise<T> {
    if (this.#out >= AT_ONCE) await new Promise<void>((go) => this.#turns.push(go));
    else this.#out++;
    try {
      return await work();
    } finally {
      // Its place is the next one's at once.
      const next = this.#turns.shift();
      if (next === undefined) this.#out--;
      else next();
    }
  }

  async #post(id: string): Promise<void> {
    for (let failed = 0, missing = 0; !this.#closed; ) {
      const job = this.#store.get(id);
      const reported = this.#store.reported(id);
      if (job === undefined || reported === GAVE_UP || reported === SUPERSEDED) return;
      // A later run of the same job on the same commit: its status is the one shown, not to be replaced by this one's.
      if (this.#store.superseded(id)) {
        this.#store.setReported(id, SUPERSEDED);
        return;
      }
      const status = this.#statusOf(job);
      if (reported === key(status)) return;
      const host = job.repo === undefined ? undefined : this.#hostOf(job.repo);
      if (host === undefined || job.commit === undefined) {
        this.#once(
          `no-host ${job.repo}`,
          `can't report jobs of \`${job.repo ?? "no repository"}\`: Towerline doesn't know its code host`,
        );
        return;
      }
      if (this.#saved !== undefined) {
        // One that will never be saved here is for whoever goes on with it to post.
        const kept = await this.#saved().then(
          () => true,
          () => false,
        );
        if (!kept || this.#closed) return;
        const now = this.#store.get(id);
        // It changed meanwhile: that is saved first.
        if (now === undefined || key(this.#statusOf(now)) !== key(status)) continue;
      }
      const { commit } = job;
      const posted = await this.#inTurn(async () => {
        // It may have changed, or stopped, while it waited.
        const now = this.#closed ? undefined : this.#store.get(id);
        return now === undefined || key(this.#statusOf(now)) !== key(status)
          ? "changed"
          : await host.postStatus(commit, status);
      });
      if (posted === "changed") continue;
      if (this.#closed) return;
      if (posted === "posted") {
        this.#store.setReported(id, key(status));
        failed = 0;
        missing = 0;
        // A later run of the job came while this post was on its way, and may have posted first: its status is the
        // one to show, and is posted again over this one.
        const newest = this.#store.newestReporting(id);
        if (newest !== id) {
          this.#store.setReported(id, SUPERSEDED);
          this.#store.clearReported(newest);
          const job = this.#store.get(newest);
          if (job !== undefined) this.changed(job);
          return;
        }
        continue;
      }
      if (posted === "no-commit") {
        // A background job's push goes on at once: its commit not there in time, the push didn't happen, and the job
        // is canceled. A foreground one holds its push until it ends: its time counts from then, and it isn't.
        const since = job.background === true ? job.createdAt : job.endedAt;
        if (since !== null && this.#now() - since >= this.#giveUpMs) {
          this.#store.setReported(id, GAVE_UP);
          this.#say(`job \`${id}\`: its commit ${job.commit.slice(0, 12)} never reached the code host: not reported`);
          if (job.background === true && !FINAL.has(job.state)) await this.#cancel(id);
          return;
        }
        missing++;
      } else if (++failed >= this.#tries) {
        this.#say(`job \`${id}\`: its status couldn't be posted (${this.#tries} tries): ${printable(posted.failed)}`);
        return;
      }
      // Asked less often the longer it waits: a foreground job may hold its push for an hour.
      const tries = Math.max(failed, Math.floor(missing / 6));
      await this.#sleep(Math.min(this.#retryMs * 2 ** Math.max(0, tries - 1), MAX_RETRY_MS), id);
    }
  }

  #once(what: string, text: string): void {
    if (this.#said.has(what)) return;
    this.#said.add(what);
    this.#say(text);
  }

  /** Waits `ms`, or until the job `id` changes, or the reporter closes. */
  #sleep(ms: number, id: string): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.#wake.delete(wake);
        this.#waiting.delete(id);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.#wake.add(wake);
      this.#waiting.set(id, wake);
    });
  }
}
