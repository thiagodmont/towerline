import type { KeyPlace } from "../../src/keys.ts";
import type { Ended, Job, Started, StartRefused, StartTurn, Status, Target } from "../../src/model.ts";

/**
 * A target that runs its jobs itself, as a cloud provider's would, held by the test: it says each job runs until the
 * test ends it (`end`), and keeps what it was asked.
 */
export class FakeTarget implements Target {
  readonly runsJobs = true;
  readonly name: string;
  /** How many weight-1 jobs it runs at once. */
  readonly room: number;
  /** The jobs it started, in order. */
  readonly started: Job[] = [];
  /** The ids of the jobs it was asked to stop, in order. */
  readonly canceled: string[] = [];
  /** Each job's log, as it gives it once the job ended. */
  readonly logsOf = new Map<string, string>();
  /** What a start throws, when it fails. */
  startError: Error | undefined;
  /** What asking after a job throws, when it fails. */
  statusError: Error | undefined;
  /** What a cancel throws, when it fails. */
  cancelError: Error | undefined;
  /** What reading a log throws, when it fails. */
  logsError: Error | undefined;
  /** What asking after a job waits for first: a target that doesn't answer until the test lets it. */
  statusHold: Promise<void> | undefined;
  /** What reading a log waits for first: a log that never comes, until the test lets it. */
  logsHold: Promise<void> | undefined;
  /** What a start waits for first: a start that hangs until the test lets it go. */
  hold: Promise<void> | undefined;
  /** Whether a start says where its job runs (`remote`): a target that doesn't is broken. */
  saysWhere = true;
  /** Why it can't run jobs now, when it can't. */
  away: string | undefined;
  /** The sizes its plan has, when it says. */
  sizes?: readonly string[];
  /** Whether its provider takes a job before it has a machine for it (`machine`, `refuse`). */
  waits = false;
  /** The variable its provider's key comes from, and whether it is set. */
  key?: KeyPlace;
  readonly #statuses = new Map<string, Status>();

  /** The systems it runs: any when it doesn't say. */
  readonly systems?: readonly string[];

  constructor(name = "cloud", room = 2, systems?: readonly string[]) {
    this.name = name;
    this.room = room;
    if (systems !== undefined) this.systems = systems;
  }

  unavailable(): string | undefined {
    return this.away;
  }

  fits(job: Pick<Job, "weight">): boolean {
    return job.weight <= this.room;
  }

  hasRoom(job: Pick<Job, "weight">, running: readonly Pick<Job, "weight">[]): boolean {
    return running.reduce((used, j) => used + j.weight, 0) + job.weight <= this.room;
  }

  async start(job: Job, _turn?: StartTurn): Promise<Started> {
    await this.hold;
    if (this.startError !== undefined) throw this.startError;
    // As a provider would: no more than its room at once.
    const running = this.started.filter((j) => this.#statuses.get(j.id)?.state === "running");
    if (!this.hasRoom(job, running)) throw new Error(`no room for job \`${job.id}\``);
    this.started.push(job);
    const waits = this.waits ? { waits: true as const } : {};
    this.#statuses.set(job.id, { state: "running", ...waits });
    const remote = { id: `run-${job.id}`, url: `https://cloud.example/runs/${job.id}`, ...waits };
    return { log: null, ...(this.saysWhere ? { remote } : {}) };
  }

  async status(job: Job): Promise<Status> {
    await this.statusHold;
    if (this.statusError !== undefined) throw this.statusError;
    return this.#statuses.get(job.id) ?? { state: "lost", exitCode: null };
  }

  async logs(job: Job): Promise<string | null> {
    await this.logsHold;
    if (this.logsError !== undefined) throw this.logsError;
    return this.logsOf.get(job.id) ?? null;
  }

  async cancel(job: Job): Promise<void> {
    this.canceled.push(job.id);
    if (this.cancelError !== undefined) throw this.cancelError;
    if (this.#statuses.get(job.id)?.state === "running")
      this.#statuses.set(job.id, { state: "canceled", exitCode: 143 });
  }

  /** Ends a job it runs, as its provider would say. */
  end(id: string, status: Ended, log?: string): void {
    this.#statuses.set(id, status);
    if (log !== undefined) this.logsOf.set(id, log);
  }

  /** Gives a job that waits a machine, as its provider would. */
  machine(id: string): void {
    this.#statuses.set(id, { state: "running" });
  }

  /** Ends a job without giving it a machine, as its provider would. */
  refuse(id: string, why: StartRefused): void {
    this.#statuses.set(id, { state: "refused", why });
  }

  /** Forgets a job, as a provider that lost it would. */
  forget(id: string): void {
    this.#statuses.delete(id);
  }
}

/** One whose jobs outlive the agent that started them, as a provider's do: the next agent is given this same one. */
export class LastingTarget extends FakeTarget {
  /** The jobs an agent followed on, in order. */
  readonly followed: string[] = [];
  /** The jobs it was told it needs keep nothing more of, in order. */
  readonly let: string[] = [];

  follow(job: Job): void {
    this.followed.push(job.id);
  }

  kept(job: Pick<Job, "id">): void {
    this.let.push(job.id);
  }
}
