import { type GivenJob, parseAsk, parseReport, type RunnersWork } from "./machine.ts";
import { type About, type MachineView, parseAbout } from "./machines.ts";
import type { Placed } from "./model.ts";
import { type AskedJob, arePlain, type Needs } from "./ownjob.ts";
import type { PushedAsk } from "./pushed.ts";
import { isObject, machinesAway, type StandsFor } from "./standby.ts";
import { carried, parsePushedAsk } from "./standbyjobs.ts";
import { VERSION } from "./version.ts";

/*
 * A standby's side of the user's machines that ask it for jobs (docs/plan/standby-machines.md › Who is there): its router said which
 * of its machines may, and each is there for as long as it asks. It is told of a job by its name alone.
 */

/** For how long after its last word a machine is there still: one that waits for a job asks again long before. */
export const THERE_MS = 90_000;
/** How long an ask is held for a job to come: less than a starter waits for its answer (`Starter.machine`). */
export const HELD_MS = 25_000;
/** How long after its last ask was answered it asks again, at most: by way of the starter, which starts a program here for each. */
export const BETWEEN_MS = 20_000;
/** How many repositories a machine says that it can read, at most. */
const MOST_READ = 200;

/** What a machine asks, and what it hears: `job`, when there is one for it. */
export interface MachineSays {
  /** The standby's Towerline: a machine of another version is given nothing. */
  version: string;
  job?: AskedJob;
}

interface There {
  about: About;
  /** The repositories that it can read by itself, by their address: it has no commit from here. */
  reads: ReadonlySet<string>;
  /** When it was heard last. */
  at: number;
  gone?: ReturnType<typeof setTimeout>;
}

export interface StandbyMachinesOptions {
  standsFor: StandsFor;
  /** Hears that a machine isn't there any more: what waits for it is told so. */
  onGone: () => void;
  now?: () => number;
  thereMs?: number;
  holdMs?: number;
}

export class StandbyMachines {
  readonly #o: Required<StandbyMachinesOptions>;
  readonly #away: readonly MachineView[];
  /** The router itself, when it asks too: what only that one may run is given to it then. */
  readonly #router: readonly MachineView[];
  /** Each one's name, by what the starter knows it by: a machine never says its own. */
  readonly #names: ReadonlyMap<string, string>;
  readonly #there = new Map<string, There>();

  constructor(options: StandbyMachinesOptions) {
    this.#o = { now: Date.now, thereMs: THERE_MS, holdMs: HELD_MS, ...options };
    const { standsFor } = options;
    const { router, machines } = standsFor;
    this.#away = machinesAway(machines, VERSION);
    this.#router = router.asks === undefined ? [] : machinesAway([{ ...router, projects: null }], VERSION);
    const all = [router, ...machines];
    this.#names = new Map(all.flatMap(({ asks, name }) => (asks === undefined ? [] : [[asks, name]])));
  }

  /** The router's machines as it said them; and of those that are there, what they said of themselves since. */
  views(): MachineView[] {
    return this.#seen(this.#away);
  }

  /** The same for the router itself: none, unless it asks too. */
  router(): MachineView[] {
    return this.#seen(this.#router);
  }

  #seen(machines: readonly MachineView[]): MachineView[] {
    return machines.map((machine) => {
      const its = this.#there.get(machine.name);
      if (its === undefined) return machine;
      const { version, system, arch, slots, used, containers = false } = its.about;
      return { ...machine, version, system, arch, slots, used, containers, connected: true, seenAt: its.at };
    });
  }

  /**
   * Whether a machine that is there can be given this job from here: it has the same Towerline, fetches the commit itself, and takes
   * of the jobs before it what is plain alone. Any other waits for the router, which gives it all that it needs.
   */
  gives(name: string, { repo, steps }: Pick<Placed, "repo" | "steps">): boolean {
    const its = this.#there.get(name);
    return (
      its !== undefined &&
      its.about.version === VERSION &&
      repo !== undefined &&
      its.reads.has(repo) &&
      arePlain(needsOf(steps?.spec))
    );
  }

  /**
   * What a machine asked by way of the starter, which says which it is. `workOf`: what gives the router itself its jobs, or the
   * others theirs. `pushed`: what the router is told of the jobs here. Throws, saying why, when it isn't what one asks.
   */
  async hear(
    value: unknown,
    workOf: (isRouter: boolean) => Pick<RunnersWork, "next" | "report">,
    over: AbortSignal,
    pushed?: (asked: PushedAsk) => Promise<Response>,
  ): Promise<object> {
    const { machine, asked } = Object(value) as Record<string, unknown>;
    const name = this.#names.get(String(machine));
    if (name === undefined || typeof asked !== "string") throw new Error("no machine of its router's asks so");
    const isRouter = machine === this.#o.standsFor.router.asks;
    const work = workOf(isRouter);
    const said: unknown = JSON.parse(asked);
    if (!isObject(said)) throw new Error("a machine says an object");
    const { ask, id } = said;
    // What all of the jobs here are is its router's to know, and no other machine's.
    if (ask === "pushed" && isRouter && pushed !== undefined) {
      const its = parsePushedAsk(said);
      if (its === undefined) throw new Error("its router asks of all jobs, or of one");
      return carried(await pushed(its));
    }
    if (ask === "report") {
      const report = parseReport(said);
      if (typeof report === "string" || typeof id !== "string") throw new Error(`a report isn't one: ${report}`);
      this.#heard(name);
      return work.report(name, id, report);
    }
    if (ask !== "next") throw new Error("a machine asks for its next job, or reports on one");
    const about = parseAbout(said.about);
    if (typeof about === "string") throw new Error(about);
    const its = parseAsk(said);
    if (typeof its === "string") throw new Error(its);
    const { reads } = said;
    if (!Array.isArray(reads) || reads.length > MOST_READ || !reads.every((repo) => typeof repo === "string"))
      throw new Error("`reads` is a list of repositories");
    this.#heard(name, { about, reads: new Set(reads) });
    const hold = AbortSignal.any([over, AbortSignal.timeout(this.#o.holdMs)]);
    // Never more than it has, as of any machine.
    const job = await work.next(name, { ...its, free: Math.min(its.free, about.slots) }, hold);
    this.#heard(name);
    return { version: VERSION, ...(job === undefined ? {} : { job: askedOf(job) }) } satisfies MachineSays;
  }

  /** It is there, for a while from now. */
  #heard(name: string, news?: Pick<There, "about" | "reads">): void {
    const before = this.#there.get(name);
    clearTimeout(before?.gone);
    const its = news ?? before;
    // One that only reports, to a standby that started since: what it is comes with its next ask.
    if (its === undefined) return;
    const gone = setTimeout(() => {
      this.#there.delete(name);
      this.#o.onGone();
    }, this.#o.thereMs);
    gone.unref?.();
    this.#there.set(name, { about: its.about, reads: its.reads, at: this.#o.now(), gone });
  }

  stop(): void {
    for (const { gone } of this.#there.values()) clearTimeout(gone);
  }
}

/** How the jobs that one needs ended, as its steps are told it. */
const needsOf = (spec: GivenJob["spec"] = {}): Needs => (spec.needs ?? {}) as Needs;

/** A job as a machine is told of it: which it is, and no more. */
const askedOf = ({ id, name, weight, commit, branch = "", repo, spec, locks }: GivenJob): AskedJob => ({
  ...{ id, name, weight, commit, branch, repo },
  needs: needsOf(spec),
  ...(locks === undefined ? {} : { locks }),
});
