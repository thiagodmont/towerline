import { isIPv4 } from "node:net";
import {
  addressesOf,
  everyNetwork,
  hostPort,
  inTailscale,
  inWords,
  isGone,
  NO_ADDRESS,
  ownAddresses,
} from "./address.ts";
import { type Asking, ByName } from "./byname.ts";
import { type Certificate, keptCertificate, newCertificate, writeSecret } from "./certificate.ts";
import { codeText, MOST_ADDRESSES } from "./code.ts";
import { DEFAULT_PORT } from "./config.ts";
import { answerFinds, answerRunners } from "./find.ts";
import { gatewayOf, readHome, systemAsks, writeHome } from "./home.ts";
import { type Hosted, nameOfHost } from "./hosted.ts";
import type { Hosting } from "./hosting.ts";
import { labelsText } from "./labels.ts";
import {
  askPushed,
  Link,
  PUSH_WAIT_MS,
  PUSHED_WAIT_MS,
  pushTo,
  type RouterFile,
  readRouter,
  routerSide,
  routerText,
  saidIn,
} from "./link.ts";
import type { Ask, GivenJob, RunnersWork } from "./machine.ts";
import {
  type About,
  type MachineChange,
  Machines,
  type MachinesView,
  type MachineView,
  viewOf,
  whyNotHost,
} from "./machines.ts";
import type { Job } from "./model.ts";
import type { Paths } from "./paths.ts";
import { type PushedCommit, type PushedJobs, type PushedList, readPushedCommit, readPushedList } from "./pushed.ts";
import type { Push } from "./pushes.ts";
import { shownRepository } from "./repositories.ts";
import { roleOf } from "./role.ts";
import { type RunnersServer, serveRunners } from "./runners.ts";
import type { StandbyJobs } from "./standbyjobs.ts";
import type { StandbyLink, StandbyLinkOptions, StandbyState } from "./standbylink.ts";
import { Strangers } from "./strangers.ts";
import { tailscaleName } from "./tailnames.ts";
import { type There, type ToldStandby, toldTo } from "./toldstandby.ts";

const GONE = "this machine doesn't have that address now (`towerline config set listen` finds those it has)";

/** How this machine is with the others, as the agent says it (`AgentInfo`): only what its settings ask for. */
export interface NetworkStatus {
  /** Where it listens for runners (several with commas); `why`: it can't now; `except`: it can't at these of them. */
  listen?: { address: string; why?: string; except?: { address: string; why: string }[] } | undefined;
  /** The router it runs jobs for; `at`: where it is connected to it, when that is another of its addresses. */
  router?: RouterStatus | undefined;
}

/** `standby`: how it is with that router's standby, on a machine whose user has it ask that one too. */
interface RouterStatus {
  address: string;
  connected: boolean;
  at?: string;
  name?: string;
  why?: string;
  standby?: StandbyState;
}

/** The settings it follows (`config.json`). */
export interface NetworkConfig {
  listen?: string;
  router?: string;
  name?: string;
  labels?: string[];
  standby?: true;
}

/** What this machine asks its router's standby with, of what its router said of both (`StandbyLink`). */
export interface AsksStandby extends Pick<StandbyLinkOptions, "told" | "isOn" | "isLeft" | "free"> {
  name: () => string;
  labels: () => readonly string[];
}

/** What hears of a change to the machines, for the jobs they have. `limited` says which go on all the same. */
interface MachinesHeard {
  removed(name: string): void;
  renamed(from: string, to: string): void;
  limited(name: string): Pick<Job, "project" | "name">[];
  /** What its router says of it changed: it hears that at once. */
  told(name: string): void;
  /** The jobs that it has now. */
  jobsOf(name: string): Job[];
}

/** Where each name this machine is joined by works, in words: one line where both are the same. */
export function namesToJoin({
  byName,
  overTailscale,
}: Pick<Adding, "byName" | "overTailscale">): { where: string; name: string }[] {
  if (byName !== undefined && byName.toLowerCase() === overTailscale?.toLowerCase())
    return [{ where: "on the same network, or over Tailscale from anywhere", name: byName }];
  return [
    { where: "on the same network", name: byName },
    { where: "over Tailscale, from anywhere", name: overTailscale },
  ].filter((one): one is { where: string; name: string } => one.name !== undefined);
}

/** How long an answer about the jobs pushed from here is used again: the menu bar asks every few seconds. */
const PUSHED_KEPT_MS = 1_500;

/** What a router says was pushed from this machine; or why it can't be asked. */
export type PushedThere = { router: string } & (PushedList | { why: string });

/** What a router says of a commit that was pushed from this machine; or why it can't be asked. */
export type CommitThere = { router: string } & (PushedCommit | { why: string });

/** How long a router has to say how a commit's jobs go: `towerline wait` asks again. */
const COMMIT_WAIT_MS = 4_000;

const OLD_ROUTER = "its Towerline is from before this: upgrade it";

/** What came of a push: the router that took it, or why none did (nothing when it was never to go to one). */
export type Pushed = { router: string } | { why?: string };

/** A runner's jobs, for as long as it has one router (`Worker`). */
export interface RunnerWork {
  readonly jobs: Ask["jobs"];
  /** What all of them weigh, and those that have left this machine's queue: their end isn't told yet. */
  readonly weight: number;
  readonly weightOver: number;
  take(job: GivenJob): void;
  stop(): Promise<void>;
}

/** What another machine joins this one with, until when, and which join it will be (`Machines.joined`). */
export interface Adding {
  code: string;
  until: number;
  id: string;
  /** The repositories whose jobs it may run, once it joined, by their addresses. Null: any. */
  projects: string[] | null;
  /** This machine's address on Tailscale, when it has one and doesn't listen there. */
  tailscale?: string;
  /**
   * What this machine is joined by with no code, while the command that adds one waits (`ByName`): on its network, and
   * over Tailscale, by the name that gives it. Each when it listens there; one of them at least while it waits.
   */
  byName?: string;
  overTailscale?: string;
}

/** How a `machines add` that waits is: the machine that joined, and with no code yet, the one that asks. */
export interface Joining {
  name: string | null;
  /** Whether a machine may ask by name. */
  open: boolean;
  asking?: Asking;
  /** Whether a person said yes for one on its own screen: it is joining. */
  taken?: true;
  /** Until when its code is good, while no machine used it; and the repositories whose jobs it may run (null: any). */
  until?: number;
  projects?: string[] | null;
  /** The names a machine may ask by now, as `Adding` has them. */
  byName?: string;
  overTailscale?: string;
}

/**
 * This machine among others (docs/plan/agent.md › Router and runner): as a router it listens for its runners, as a
 * runner it keeps a connection to its router. It follows the settings as they change; an address it can't listen on now
 * is tried again, and the agent serves everything else meanwhile.
 */
export class Network {
  readonly #p: Paths;
  /** This machine's name when its settings give none. */
  readonly #ownName: string;
  readonly #about: (may?: (repo: string | undefined) => boolean) => About;
  readonly #say: (line: string) => void;
  readonly #options: { holdMs?: number; retryMs?: number; listenAgainMs: number };
  /** The router's jobs its runners run. */
  readonly #work: RunnersWork & MachinesHeard;
  /** This machine's slots that no job uses or waits for, its router's included (`Ask.free`). */
  readonly #free: (worker: Pick<RunnerWork, "weight" | "weightOver">) => number;
  /** Takes a push of one of its runners, by its id: whether it did. */
  readonly #push: (name: string, by: string, push: Push) => boolean;
  /** What its runners may ask of the jobs they pushed. */
  readonly #pushed: PushedJobs;
  /** What it said last, however long ago (`pushedLately`): of which question, and over which link. */
  #lately: { nth: number; link: unknown; answer: PushedThere | undefined } | undefined;
  /** What its own router said last of what was pushed from here, for as long as `PUSHED_KEPT_MS`: many may ask at once. */
  #asked: { at: number; nth: number; link: unknown; answer: Promise<PushedThere | undefined> } | undefined;
  readonly #worker: (router: ReturnType<typeof routerSide>, name: () => string) => RunnerWork;
  readonly #standby: () => There;
  readonly #ofStandby: StandbyJobs["ask"] | undefined;
  readonly #asking: (its: AsksStandby) => StandbyLink;
  readonly #hosted: Hosted | undefined;
  readonly #hosting: Pick<Hosting, "isBy" | "said" | "wants" | "stop"> | undefined;
  readonly #addresses: () => Promise<string[]>;
  readonly #onTailscale: (own: string) => Promise<string | undefined>;
  #config: NetworkConfig = {};
  #machines: Machines | undefined;
  #certificate: Certificate | undefined;
  /** Each address it listens on, and each one it can't now: why, and its next try. */
  readonly #servers = new Map<string, RunnersServer>();
  readonly #failed = new Map<string, { why: string; again: ReturnType<typeof setTimeout> }>();
  /** Counts the changes of where it listens: only the last one opens anything. */
  #turn = 0;
  /** Those refused at any of them. */
  readonly #strangers: Strangers;
  readonly #byName = new ByName(() => (this.#certificate as Certificate).fingerprint);
  #finds: { close: () => void } | undefined;
  /** The names this machine is joined by, for the add that waits. */
  #called: Pick<Adding, "byName" | "overTailscale"> = {};
  /** Answers its runners that look for it again, on its home networks, while it listens there. */
  #answers: { close: () => void } | undefined;
  /** Where it may be reached now: told to its runners as they ask. */
  #told: string[] = [];
  /** Whether it is finding out if it may listen at its new home address: once at a time. */
  #following = false;
  readonly #gateway: () => Promise<string | undefined>;
  readonly #follow: ((listen: string) => Promise<unknown>) | undefined;
  readonly #gone: (host: string) => boolean;
  /** Looks, while it listens, for an address of its own that is gone: one it listened on doesn't say so. */
  #watch: ReturnType<typeof setInterval> | undefined;
  #began = false;
  /** Where it was told to listen while its gateway wasn't known: its home once it is, while it listens there still. */
  #unheard: string | undefined;
  /** `router` has the address it was last found at (`Link`). */
  #link: { link: Link; worker: RunnerWork; router: RouterFile; standby: StandbyLink } | undefined;
  /** The routers it is leaving: what ran for them is being stopped, and said so. */
  readonly #unlinking = new Set<Promise<void>>();
  /** The labels its router says this machine has, as kept: known while it is away too. */
  #said: readonly string[] = [];
  readonly #onLabels: () => void;

  constructor(options: {
    paths: Paths;
    name: string;
    /** What this machine says of itself: of what runs here, the jobs whose repository it `may` say. */
    about: (may?: (repo: string | undefined) => boolean) => About;
    say: (line: string) => void;
    work: RunnersWork & MachinesHeard;
    free: (worker: Pick<RunnerWork, "weight" | "weightOver">) => number;
    push: (name: string, by: string, push: Push) => boolean;
    pushed: PushedJobs;
    worker: (router: ReturnType<typeof routerSide>, name: () => string) => RunnerWork;
    asking: (its: AsksStandby) => StandbyLink;
    /** What asks this router's standby of the jobs that it has, as a machine asks its router of what it pushed. */
    ofStandby?: StandbyJobs["ask"];
    /** This router's standby, for those of its machines that ask that one too: none, or one that is paused, is nothing. */
    standby?: () => There;
    /** Which of its machines hosts this router's standby; and the standby that this machine hosts for its own router. */
    hosted?: Hosted;
    hosting?: Pick<Hosting, "isBy" | "said" | "wants" | "stop">;
    /** Where others may reach this machine (`ownAddresses`). */
    addresses?: () => Promise<string[]>;
    /** What Tailscale calls this machine, whose address there is this one (`tailscaleName`). */
    onTailscale?: (own: string) => Promise<string | undefined>;
    /** The hash of its gateway's hardware address (`gatewayOf`): which network it is on. */
    gateway?: () => Promise<string | undefined>;
    /** Has it listen at these addresses from now, as `config set listen` does: its home address changed. */
    follow?: (listen: string) => Promise<unknown>;
    /** Whether this machine doesn't have this address now (`isGone`). */
    gone?: (host: string) => boolean;
    /** Hears that this machine's own labels may be others now. */
    onLabels?: () => void;
    holdMs?: number;
    retryMs?: number;
    listenAgainMs?: number;
  }) {
    const {
      paths,
      name,
      about,
      say,
      work,
      free,
      push,
      pushed,
      worker,
      asking,
      standby,
      ofStandby,
      hosted,
      hosting,
      addresses,
      onTailscale,
      gateway,
      follow,
      gone,
      onLabels,
      listenAgainMs = 30_000,
      ...rest
    } = options;
    this.#p = paths;
    this.#ownName = name;
    this.#about = about;
    this.#say = say;
    this.#work = work;
    this.#free = free;
    this.#push = push;
    this.#pushed = pushed;
    this.#worker = worker;
    this.#standby = standby ?? (() => undefined);
    this.#ofStandby = ofStandby;
    this.#asking = asking;
    this.#hosted = hosted;
    this.#hosting = hosting;
    this.#addresses = addresses ?? ownAddresses;
    this.#onTailscale = onTailscale ?? ((address) => tailscaleName(address));
    this.#gateway = gateway ?? (() => gatewayOf(process.platform, systemAsks));
    this.#follow = follow;
    this.#gone = gone ?? isGone;
    this.#onLabels = onLabels ?? (() => {});
    this.#strangers = new Strangers(say);
    this.#options = { ...rest, listenAgainMs };
  }

  /** Follows these settings from now. `again`: the router's file changed, though its address may not have. */
  async follow({ listen, router, name, labels, standby }: NetworkConfig, again = false): Promise<void> {
    const before = this.#config;
    this.#config = {
      ...(listen === undefined ? {} : { listen }),
      ...(router === undefined ? {} : { router }),
      ...(name === undefined ? {} : { name }),
      ...(labels === undefined ? {} : { labels }),
      ...(standby === undefined ? {} : { standby }),
    };
    // Its router hears it at once.
    if (before.standby !== standby) this.changed();
    // Chosen (`config set listen`): not where it started, nor followed.
    const chosen = this.#began && !this.#following;
    this.#began = true;
    if (before.router !== router || again) {
      const kept = router === undefined ? undefined : readRouter(this.#p.router);
      this.#said = (kept?.address === router && kept?.labels) || [];
    }
    this.#onLabels();
    if (before.listen !== listen) await this.#relisten(chosen);
    const isOther = before.router !== router || again;
    if (isOther) await this.#unlink();
    // The router that it left, now or while no agent ran here, can't say that its standby isn't wanted here any more; and with none,
    // none is. One that it joined again knows it by another key, as another at the same address does.
    const kept = router === undefined ? undefined : readRouter(this.#p.router);
    if (router === undefined || (kept !== undefined && this.#hosting?.isBy(kept.key) === false))
      this.#hosting?.wants(undefined);
    if (isOther && router !== undefined && kept?.address === router) this.#connect(kept);
  }

  /**
   * This machine's name, as its settings give it or its host does (with a number when one of its machines has that):
   * its router may call it otherwise.
   */
  get name(): string {
    const { name, router } = this.#config;
    return name ?? (router === undefined ? this.#known().free(this.#ownName) : this.#ownName);
  }

  /** The name that `machines` lists it by: the one that its router gave it, once it has one. */
  get listedAs(): string {
    const kept = this.#config.router === undefined ? undefined : readRouter(this.#p.router);
    return kept?.name ?? this.name;
  }

  /** The labels this machine has: as its settings give them, or as its router says. */
  get labels(): readonly string[] {
    return this.#config.router === undefined ? (this.#config.labels ?? []) : this.#said;
  }

  /**
   * Whether this machine asks its router's standby for jobs too: as its settings say, and when that one is on this machine, which it
   * is until its router tells of another.
   */
  get asksStandby(): boolean {
    const told = this.#link?.router.standby;
    return this.#asksThat(told) || (told === undefined && this.#hearsOfStandby);
  }

  /** Whether it asks that one, which its router told it of: without the setting, only the one that it hosts itself. */
  #asksThat(standby: ToldStandby | undefined): boolean {
    if (this.#config.router === undefined) return false;
    const { cert = "" } = this.#hosting?.said ?? {};
    return this.#config.standby === true || (cert !== "" && standby?.cert === cert);
  }

  /** Whether it has its router say which standby is in use: also while it hosts one, which may be that one. */
  get #hearsOfStandby(): boolean {
    return (this.#config.standby === true || this.#hosting?.said !== undefined) && this.#config.router !== undefined;
  }

  /** Connects to the router, whose jobs run here from now. */
  #connect(router: RouterFile): void {
    const { retryMs } = this.#options;
    const name = () => router.name;
    const worker = this.#worker(routerSide(router), name);
    // Both sides' jobs take of the same slots.
    const free = () => {
      const all = [worker, standby.work];
      const sum = (of: "weight" | "weightOver") => all.reduce((sum, its) => sum + its[of], 0);
      return this.#free({ weight: sum("weight"), weightOver: sum("weightOver") });
    };
    const standby = this.#asking({
      ...{ name, free, labels: () => router.labels ?? [] },
      told: () => (this.#asksThat(router.standby) ? router.standby : undefined),
      isOn: (from) => this.#asksThat(from),
      isLeft: () => {
        const { connected, why, lent, paused } = link.state;
        return paused !== true && (connected ? lent === true : why !== "connecting");
      },
    });
    const link = new Link({
      router,
      about: () => this.#about(),
      say: this.#say,
      work: { ask: () => ({ free: free(), jobs: worker.jobs }), take: (job) => worker.take(job) },
      asksStandby: () => this.#hearsOfStandby,
      ...(this.#hosting === undefined ? {} : { hosting: this.#hosting }),
      kept: ({ name, addresses, mayPush, labels, standby, paused }) => {
        // Not one that was left meanwhile.
        if (this.#link?.link === link) {
          this.#said = labels ?? [];
          this.#onLabels();
        }
        try {
          const kept = readRouter(this.#p.router);
          const { standby: _, paused: before, ...rest } = kept ?? {};
          if (kept?.key === router.key)
            writeSecret(
              this.#p.router,
              routerText({
                ...(rest as RouterFile),
                name,
                ...(addresses === undefined ? {} : { addresses }),
                ...(mayPush === undefined ? {} : { mayPush }),
                ...(labels === undefined ? {} : { labels }),
                ...(standby === undefined ? {} : { standby }),
                ...(paused === undefined ? {} : { paused }),
              }),
            );
        } catch (error) {
          this.#say(`couldn't keep what the router said: ${(error as Error).message}`);
        }
      },
      ...(retryMs === undefined ? {} : { retryMs }),
    });
    this.#link = { link, worker, router, standby };
  }

  /** Leaves the router: it is asked for nothing more, then what runs for it is stopped, and said so. */
  async #unlink(): Promise<void> {
    const joined = this.#link;
    this.#link = undefined;
    if (joined !== undefined) {
      const left = Promise.all([joined.link.stop().then(() => joined.worker.stop()), joined.standby.stop()])
        .then(() => {})
        .finally(() => this.#unlinking.delete(left));
      this.#unlinking.add(left);
    }
    await Promise.all(this.#unlinking);
  }

  /**
   * Has its router run what was pushed here, when this machine may: said within seconds, since the push waits for it.
   * An agent just started is given that time to connect. A `push` that is a text says why it can't be sent.
   */
  async push(push: Push | string, waitMs = PUSH_WAIT_MS): Promise<Pushed> {
    const joined = this.#link;
    if (joined === undefined) return {};
    const { router } = joined;
    const signal = AbortSignal.timeout(waitMs);
    while (joined.link.state.why === "connecting" && !signal.aborted) await Bun.sleep(20);
    const { connected, why, mayPush } = joined.link.state;
    if (mayPush === false) return {};
    const name = joined.link.state.router?.name ?? router.address;
    if (!connected) return { why: `not connected to the router ${name}: ${why}` };
    if (typeof push === "string") return { why: push };
    try {
      await pushTo(router, push, signal);
    } catch (error) {
      return { why: `the router ${name} didn't take it: ${(error as Error).message}` };
    }
    return { router: name };
  }

  /**
   * Asks its router about the jobs pushed from here: its name, with its answer or why it can't be asked. Nothing on a
   * machine that may not push. One that is the router itself asks its standby, while one stands in for it.
   */
  async askPushed(
    path: string,
    body: unknown = {},
    ms = PUSHED_WAIT_MS,
  ): Promise<({ router: string } & ({ res: Response } | { why: string })) | undefined> {
    const joined = this.#link;
    const { connected, why, mayPush = joined?.router.mayPush } = joined?.link.state ?? { connected: false };
    if (joined === undefined) return this.#ofStandby?.(path, body as object, ms);
    if (mayPush !== true) return undefined;
    const router = this.routerName() as string;
    // One that isn't there isn't waited for.
    if (!connected) return { router, why: `not connected: ${why}` };
    try {
      return { router, res: await askPushed(joined.router, path, body, ms) };
    } catch (error) {
      return { router, why: (error as Error).message };
    }
  }

  /** What was pushed from here, as its router says it now or did a moment ago; or why it can't. */
  async pushedThere(now = Date.now()): Promise<PushedThere | undefined> {
    const link = this.#link;
    if (this.#asked === undefined || this.#asked.link !== link || now - this.#asked.at > PUSHED_KEPT_MS) {
      this.#asked = { at: now, nth: (this.#asked?.nth ?? 0) + 1, link, answer: this.#pushedNow() };
    }
    return this.#asked.answer;
  }

  /** The same for a page that is drawn every few seconds: what the router said last, when it takes its time now. */
  async pushedLately(ms = 500): Promise<PushedThere | undefined> {
    const answered = this.pushedThere();
    const { nth, link } = this.#asked ?? { nth: 0, link: undefined };
    const now = answered.then((answer) => {
      // Not over what a later question was answered meanwhile.
      if (nth >= (this.#lately?.nth ?? 0)) this.#lately = { nth, link, answer };
      return answer;
    });
    // What another router said before is nothing of this one's.
    const before = () => (this.#lately?.link === this.#link ? this.#lately?.answer : undefined);
    return Promise.race([now, Bun.sleep(ms).then(before)]);
  }

  /** What was pushed from here of a commit, as its router says it now; or why it can't. */
  async commitThere(commit: string): Promise<CommitThere | undefined> {
    const asked = await this.askPushed("", { commit }, COMMIT_WAIT_MS);
    if (asked === undefined || "why" in asked) return asked;
    const { router, res } = asked;
    if (res.status === 404) return { router, why: OLD_ROUTER };
    const its = readPushedCommit(await saidIn(res));
    return { router, ...(its ?? { why: `it answered ${res.status}` }) };
  }

  async #pushedNow(): Promise<PushedThere | undefined> {
    const asked = await this.askPushed("");
    if (asked === undefined || "why" in asked) return asked;
    const { router, res } = asked;
    // It may ask, so the path is one it doesn't have.
    if (res.status === 404) return { router, why: OLD_ROUTER };
    const list = readPushedList(await saidIn(res));
    if (list === undefined) return { router, why: `it answered ${res.status}` };
    return { router, ...list };
  }

  /** Its router's name, or its address until it said it; nothing on a machine that has none. */
  routerName(): string | undefined {
    return this.#link === undefined ? undefined : (this.#link.link.state.router?.name ?? this.#link.router.address);
  }

  /** The version its router has, while it is connected to it. */
  routerVersion(): string | undefined {
    const { connected, router } = this.#link?.link.state ?? {};
    return connected === true ? router?.about.version : undefined;
  }

  /** What this machine runs changed: its router is told at once, and so is the standby that it asks. */
  changed(): void {
    this.#link?.link.changed();
    this.#link?.standby.changed();
  }

  /** Whether it has a job of its router's or that one's standby, until its end is known there, or is leaving a router. */
  get busy(): boolean {
    const { worker, standby } = this.#link ?? {};
    return this.#unlinking.size > 0 || [worker, standby?.work].some((its) => (its?.jobs.length ?? 0) > 0);
  }

  /** Whether it listens for other machines, and why it can't now. */
  listening(): { on: boolean; why?: string | undefined } {
    return { on: this.#config.listen !== undefined, why: this.#cant() };
  }

  /** Why it can't listen now: nothing while it does at one of its addresses. */
  #cant(): string | undefined {
    if (this.#servers.size > 0 || this.#failed.size === 0) return undefined;
    return [...new Set([...this.#failed.values()].map(({ why }) => why))].join("; ");
  }

  /** The machines this router knows. */
  machines(): MachineView[] {
    return this.#known().views();
  }

  /** What a standby's starter knows one of its machines by (`Machines.standbyId`). */
  standbyId(name: string): string | undefined {
    return this.#known().standbyId(name);
  }

  /** The machine that is known by that, by the name that it has now. */
  nameOf(standbyId: string): string | undefined {
    return this.machines().find(({ name }) => this.standbyId(name) === standbyId)?.name;
  }

  /**
   * Has one of its machines host this router's standby, or not any more, and that one hear so at once. Throws, saying why, when it
   * can't. Whoever has it end sees to it that nothing of what a standby did is there only.
   */
  host(name: string, on: boolean): void {
    const hosted = this.#hosted;
    if (hosted === undefined) throw new Error("this machine can have no standby");
    const its = this.machines().find((m) => m.name.toLowerCase() === name.toLowerCase());
    if (on) {
      if (its === undefined) throw new Error(`no machine is called \`${name}\``);
      const why = whyNotHost(its);
      if (why !== undefined) throw new Error(why);
      hosted.begins(this.standbyId(its.name) as string);
      this.#say(`${its.name} is to host this machine's standby`);
    } else {
      hosted.ends();
      this.#say(`${name} hosts this machine's standby no more`);
    }
    if (its !== undefined) this.#work.told(its.name);
  }

  /** What this router says to all of its machines changed: each hears it at once. */
  tells(): void {
    for (const { name } of this.machines()) this.#work.told(name);
  }

  /** Throws when that machine hosts this router's standby: what it is asked to be would leave it none, unsaid. */
  #isNoHost(name: string, what: string): void {
    const { machine } = this.#hosted?.state ?? {};
    if (machine !== undefined && machine === this.standbyId(name))
      throw new Error(
        `${name} hosts this machine's standby, so it can't be ${what}: \`towerline router remove ${name}\` first`,
      );
  }

  #known(): Machines {
    this.#machines ??= new Machines(this.#p.machines);
    return this.#machines;
  }

  /** `chosen`: it listens there because it was just told to, not again after it couldn't (a retry). */
  #listen(address: string, chosen = false): void {
    const { host, port } = hostPort(address);
    try {
      const machines = this.#known();
      this.#certificate ??= keptCertificate(this.#p.certificate);
      const { holdMs } = this.#options;
      const server = serveRunners({
        hostname: host.replace(/^\[|\]$/g, ""),
        port,
        certificate: this.#certificate,
        machines,
        work: this.#work,
        push: this.#push,
        pushed: this.#pushed,
        own: () => this.name,
        // Of what runs here, a machine hears the jobs it might have run: the names of others are none of its business.
        router: (to) => ({ name: this.name, about: this.#about((repo) => machines.mayRun(to, repo)) }),
        addresses: () => this.#told,
        say: this.#say,
        strangers: this.#strangers,
        byName: this.#byName,
        standby: async (name) => {
          const there = this.#standby();
          const id = machines.standbyId(name);
          if (there === "unknown") return there;
          if (there === undefined || id === undefined) return undefined;
          return { told: await toldTo(there, id, (repo) => machines.mayRun(name, repo)), lent: there.lent };
        },
        ...(this.#hosted === undefined ? {} : { hosted: this.#hosted }),
        codeFor: async (id) => {
          const secret = this.#known().again(id);
          return secret === undefined ? undefined : this.#code(secret, await this.#reachable());
        },
        ...(holdMs === undefined ? {} : { holdMs }),
      });
      this.#servers.set(address, server);
      this.#failed.delete(address);
      this.#say(`listening on ${address} for other machines`);
      void this.#heard(host, chosen);
    } catch (error) {
      // Bun says the port is in use for an address this machine doesn't have, too.
      const others = addressesOf(this.#config.listen as string).map((a) => `${hostPort(a).host}:${port + 1}`);
      this.#couldnt(
        address,
        this.#gone(host)
          ? GONE
          : (error as { code?: unknown }).code === "EADDRINUSE"
            ? `another program has port ${port} here (\`towerline config set listen ${others.join(",")}\` takes another)`
            : (error as Error).message,
      );
    }
  }

  /** It can't listen at `address` now: said once for each reason, tried again, and followed when its home address went. */
  #couldnt(address: string, why: string): void {
    if (this.#failed.get(address)?.why !== why) {
      this.#say(`can't listen on ${address} for other machines: ${why}; trying again`);
    }
    const again = setTimeout(() => this.#listen(address), this.#options.listenAgainMs);
    again.unref?.();
    this.#failed.set(address, { why, again });
    if (why === GONE) void this.#followHome(address);
  }

  /** An address it listens on that this machine doesn't have now (a new one from the Wi-Fi's router) isn't listened on. */
  #look(): void {
    // Its home network not known yet (its gateway wasn't, as it began to listen): perhaps it is now.
    const known = readHome(this.#p.home) !== undefined;
    for (const [address, server] of this.#servers) {
      const { host } = hostPort(address);
      if (!this.#gone(host)) {
        if (!known || this.#unheard === host) void this.#heard(host, this.#unheard === host);
        continue;
      }
      // Gone, perhaps to another network: what it was told counted for this one.
      if (this.#unheard === host) this.#unheard = undefined;
      this.#servers.delete(address);
      void server.stop();
      this.#couldnt(address, GONE);
    }
  }

  /** It listens at `host` now: its runners are told where it is, and its home network is known again by its gateway. */
  async #heard(host: string, chosen: boolean): Promise<void> {
    try {
      const turn = this.#turn;
      const told = await this.#reachable();
      if (turn === this.#turn) this.#told = told;
      if (!isIPv4(host) || inTailscale(host)) return;
      // Only the address it has on its network, as it found it, and not one of another card's.
      if ((await this.#addresses())[0] !== host) return;
      const gateway = await this.#gateway();
      if (gateway === undefined) {
        if (chosen && turn === this.#turn) this.#unheard = host;
        return;
      }
      if (this.#unheard === host) this.#unheard = undefined;
      const home = readHome(this.#p.home);
      if (home?.address === host && home.gateway === gateway) return;
      // Another network that gave it the same address (a café's) isn't its home: only one it chose to listen on.
      if (home !== undefined && home.gateway !== gateway && !chosen) return;
      writeHome(this.#p.home, { address: host, gateway });
    } catch (error) {
      this.#say(`couldn't keep which network is this machine's home: ${(error as Error).message}`);
    }
  }

  /**
   * Its home address is gone: when it has another on the same network, behind the same gateway, it listens there from
   * now, as `config set listen` would have it. Elsewhere (a café's Wi-Fi) it doesn't, and is reached over Tailscale.
   */
  async #followHome(address: string): Promise<void> {
    const { host, port } = hostPort(address);
    const home = readHome(this.#p.home);
    if (home?.address !== host || this.#following || this.#follow === undefined) return;
    this.#following = true;
    try {
      const now = (await this.#addresses()).find((one) => !inTailscale(one));
      const all = addressesOf(this.#config.listen ?? "");
      const there = `${now}:${port}`;
      if (now === undefined || !all.includes(address) || all.includes(there)) return;
      if ((await this.#gateway()) !== home.gateway) return;
      this.#say(
        `this machine's address at home is ${now} now, on the same network: it listens there instead of ${host}`,
      );
      await this.#follow(all.map((one) => (one === address ? there : one)).join(","));
    } catch (error) {
      this.#say(`couldn't listen at this machine's new address at home: ${(error as Error).message}`);
    } finally {
      this.#following = false;
    }
  }

  /** Listens where the settings say now, and nowhere else. `chosen`: as it was just told (`config set listen`). */
  async #relisten(chosen = false): Promise<void> {
    const turn = this.#turn + 1;
    await this.#unlisten();
    // Changed again while the servers ended, or stopped: that one says where, checked in the step that listens.
    if (turn !== this.#turn) return;
    const { listen } = this.#config;
    if (listen === undefined) return;
    // Chosen counts for where it listens right after, not for each time it listens again (on another network).
    for (const address of addressesOf(listen)) this.#listen(address, chosen);
    this.#watch = setInterval(() => this.#look(), this.#options.listenAgainMs);
    this.#watch.unref?.();
    // Its runners that come back find it on its home networks: Tailscale's address doesn't change.
    const home = addressesOf(listen)
      .map(hostPort)
      .filter(({ host }) => !inTailscale(host));
    const first = home[0];
    if (first === undefined) return;
    this.#answers = answerRunners({
      port: first.port,
      hosts: home.map(({ host }) => host),
      keys: () => this.#known().keyHashes(),
    });
  }

  async #unlisten(): Promise<void> {
    this.#turn++;
    this.#byName.close();
    this.#finds?.close();
    this.#answers?.close();
    this.#answers = undefined;
    this.#told = [];
    this.#unheard = undefined;
    clearInterval(this.#watch);
    this.#watch = undefined;
    for (const { again } of this.#failed.values()) clearTimeout(again);
    this.#failed.clear();
    const servers = [...this.#servers.values()];
    this.#servers.clear();
    await Promise.all(servers.map((server) => server.stop()));
  }

  status(): NetworkStatus {
    const { listen, router } = this.#config;
    const link = this.#link?.link.state;
    const at = this.#link?.router.address;
    const why = this.#cant();
    const except = why === undefined ? [...this.#failed].map(([address, { why }]) => ({ address, why })) : [];
    return {
      ...(listen === undefined
        ? {}
        : {
            listen: {
              address: listen,
              ...(why === undefined ? {} : { why }),
              ...(except.length === 0 ? {} : { except }),
            },
          }),
      ...(router === undefined
        ? {}
        : {
            router: {
              address: router,
              connected: link?.connected === true,
              ...(at === undefined || at === router ? {} : { at }),
              ...(link?.router === undefined ? {} : { name: link.router.name }),
              ...(link === undefined
                ? { why: "this machine has no key for it: join it with the code `towerline machines add` makes there" }
                : link.why === undefined
                  ? {}
                  : { why: link.why }),
              ...(this.#link !== undefined && this.asksStandby ? { standby: this.#link.standby.state } : {}),
            },
          }),
    };
  }

  /** Every machine it knows: the router first. A runner knows its router and itself. */
  view(): MachinesView {
    const { router } = this.#config;
    const about = this.#about();
    const kept = router === undefined ? undefined : readRouter(this.#p.router);
    const here = viewOf(
      this.listedAs,
      roleOf(about.slots, router),
      { here: true, connected: true, seenAt: null },
      about,
      router === undefined
        ? { labels: this.#config.labels ?? [] }
        : {
            mayPush: this.#link?.link.state.mayPush ?? null,
            labels: kept?.labels ?? null,
            paused: this.#link?.link.state.paused === true,
          },
    );
    if (router === undefined) {
      // Those it knows are listed even while it listens nowhere.
      return { schema: 1, machines: [here, ...this.machines()] };
    }
    const link = this.#link?.link.state;
    const said = link?.router;
    const its: MachineView = {
      ...viewOf(
        said?.name ?? router,
        { router: true, runner: said === undefined || said.about.slots > 0 },
        { connected: link?.connected === true, seenAt: link?.seenAt ?? null },
        said?.about ?? null,
      ),
      // A router doesn't look, so it never says.
      containers: null,
    };
    return { schema: 1, machines: [its, here] };
  }

  /** Throws, saying why, when no machine can be added here, or none as `name`. */
  check(name?: string): void {
    const { router } = this.#config;
    if (router !== undefined) throw new Error(`this machine runs jobs for ${router}: add the other one there`);
    if (name === undefined) return;
    if (name.toLowerCase() === this.name.toLowerCase()) throw new Error(`\`${name}\` is this machine's own name`);
    this.#known().check(name);
  }

  /** Where another machine may reach this one now. */
  async #reachable(): Promise<string[]> {
    const own = await this.#addresses();
    // Every network's address is no address to reach it by: those this machine has are.
    const all = [...this.#servers.keys()]
      .map(hostPort)
      .flatMap(({ host, port }) => (everyNetwork(host) ? own : [host]).map((h) => `${h}:${port}`));
    return [...new Set(all)].slice(0, MOST_ADDRESSES);
  }

  #code(secret: string, addresses: string[]): string {
    return codeText({ addresses, fingerprint: (this.#certificate as Certificate).fingerprint, secret });
  }

  /**
   * A code for another machine to join this one with, as `name` or as it calls itself: this one listens already.
   * `waits`: the command that asks for it waits at a terminal, so a machine may ask to join by name too. Never one that
   * may push: that takes a code.
   */
  async add(name?: string, mayPush = false, waits = false, projects: string[] | null = null): Promise<Adding> {
    this.check(name);
    const own = await this.#addresses();
    const listens = [...this.#servers.keys()].map(hostPort);
    if (listens.length === 0 || this.#certificate === undefined) {
      throw new Error(`can't listen on ${inWords(this.#config.listen ?? "")} now: ${this.#cant()}`);
    }
    const addresses = await this.#reachable();
    if (addresses.length === 0) throw new Error(NO_ADDRESS);
    const { code: secret, until, id } = this.#known().code(name, mayPush, projects);
    const only = projects === null ? "" : `, to run only ${projects.map(shownRepository).join(", ")}`;
    this.#say(`${name ?? "a machine"} may join within 15 minutes${mayPush ? ", and push here" : ""}${only}`);
    // The last: one before it is this network's own, which may use the same range (`ownAddresses`).
    const tailscale = own.findLast(inTailscale);
    const there = tailscale === undefined || listens.some(({ host }) => everyNetwork(host) || host === tailscale);
    return {
      code: this.#code(secret, addresses),
      until,
      id,
      projects,
      ...(there ? {} : { tailscale }),
      ...(waits && !mayPush && this.#waitByName(id) ? await this.#find(listens, tailscale) : {}),
    };
  }

  /** Waits for a machine that asks by name for this add: the last one asked for, which ends any other's wait. */
  #waitByName(id: string): boolean {
    this.#byName.close();
    return this.#byName.open(id);
  }

  /** Has machines on its network find this router by its name for as long as it waits. Says the names to give there. */
  async #find(
    listens: { host: string; port: number }[],
    tailscale: string | undefined,
  ): Promise<Pick<Adding, "byName" | "overTailscale">> {
    const at = (name: string, port: number) => (port === DEFAULT_PORT ? name : `${name}:${port}`);
    const far =
      tailscale === undefined ? undefined : listens.find(({ host }) => everyNetwork(host) || host === tailscale);
    const its = far === undefined ? undefined : this.#onTailscale(tailscale as string);
    const near = listens.filter(({ host }) => !inTailscale(host));
    const port = (near[0] ?? listens[0])?.port as number;
    this.#finds?.close();
    if (near.length > 0) {
      const finds = answerFinds({ name: this.name, port, hosts: near.map(({ host }) => host) });
      const over = setInterval(() => {
        if (!this.#byName.waiting) this.#finds?.close();
      }, 1000);
      over.unref?.();
      this.#finds = {
        close: () => {
          clearInterval(over);
          finds.close();
        },
      };
      await finds.ready;
    }
    const name = await its;
    const over = name === undefined ? undefined : at(name, (far as { port: number }).port);
    this.#called = {
      ...(near.length === 0 && over !== undefined ? {} : { byName: at(this.name, port) }),
      ...(over === undefined ? {} : { overTailscale: over }),
    };
    return this.#called;
  }

  /** How the `machines add` of this `id` is. Asked again and again by the command that waits, which keeps it open. */
  joining(id: string): Joining {
    const name = this.#known().joined(id) ?? null;
    const by = this.#byName.watch(id);
    // One that joined with the code: none is waited for by name any more.
    if (name !== null && by.open) this.#byName.close();
    if (name !== null) return { name, open: false, ...(by.taken ? { taken: true } : {}) };
    const until = this.#known().until(id);
    // Its code is over: no machine may ask for it any more, however long a page asks.
    if (until === undefined) {
      if (by.open) this.#byName.close();
      return { name, open: false };
    }
    return { name, ...by, until, projects: this.#known().codeMayRun(id), ...(by.open ? this.#called : {}) };
  }

  /** What a person typed for the `n`th machine that asks: whether it is its number, or nothing when it asks no more. */
  typed(id: string, n: number, number: string | null): boolean | undefined {
    if (number !== null) return this.#byName.typed(id, n, number);
    this.#byName.refuse(id, n);
    return undefined;
  }

  /** Forgets a machine: its key opens nothing more, and what it runs is lost. Throws for the one that hosts the standby. */
  remove(name: string): boolean {
    this.#isNoHost(name, "removed");
    const known = this.machines().find((m) => m.name.toLowerCase() === name.toLowerCase());
    const removed = this.#machines?.remove(name) === true;
    if (known !== undefined) this.#work.removed(known.name);
    if (removed) this.#say(`${known?.name ?? name} was removed: its key opens nothing more`);
    return removed;
  }

  /**
   * Changes what its router's user says of another machine, all of it or nothing, while its jobs run too: it is known by its
   * key. A job it ran, or runs, keeps the name it had then. Says the jobs that it has the commit of and may run no more:
   * they go on. Throws, saying why, when it can't.
   */
  change(
    name: string,
    change: MachineChange,
  ): { name: string; labels: string[]; running: Pick<Job, "project" | "name">[] } {
    const { name: to, projects, labels, most, paused } = change;
    if (this.isOwn(name)) throw new Error(`\`${name}\` is this machine itself`);
    if (to !== undefined && this.isOwn(to)) throw new Error(`\`${to}\` is this machine's own name`);
    // A standby hears of every project.
    if (projects != null) this.#isNoHost(name, "limited to some projects");
    const before = this.#known().change(name, change);
    const its = to ?? before.name;
    if (its !== before.name) {
      this.#work.renamed(before.name, its);
      this.#say(`${before.name} is called ${its} now`);
    }
    if (projects !== undefined) {
      const only = projects === null ? "every project" : `only ${projects.map(shownRepository).join(", ")}`;
      this.#say(`${its} may run ${projects?.length === 0 ? "no project" : only} now`);
    }
    if (labels !== undefined) this.#say(`${its} has ${labelsText(labels)} now`);
    if (most !== undefined)
      this.#say(
        `${its} is given ${most === null ? "all of its slots" : `${most} ${most === 1 ? "slot" : "slots"} at most`} now`,
      );
    if (paused !== undefined) this.#say(paused ? `${its} is paused: it gets no new job` : `${its} gets jobs again`);
    const running = this.#work.limited(its);
    if (labels !== undefined || paused !== undefined) this.#work.told(its);
    return { ...before, running };
  }

  /** Whether that is this machine's own name. */
  isOwn(name: string): boolean {
    return name.toLowerCase() === this.name.toLowerCase();
  }

  /** Throws when this machine can't be called so: another is, or may join as it. */
  checkFree(name: string): void {
    this.#known().checkFree(name);
  }

  /** Throws on a runner: what is asked is its router's to do. */
  isRouter(does: string, command: string): void {
    const { router } = this.#config;
    if (router === undefined) return;
    const its = this.#link?.link.state.router?.name ?? router;
    throw new Error(`this machine runs jobs for ${its}, which ${does}: run \`towerline machines ${command}\` there`);
  }

  /**
   * Limits the machine of the add of this `id`: the one that is to join, or the one that did meanwhile. With no
   * repository at all it runs nothing, until one is given.
   */
  limitAdding(id: string, projects: string[] | null): void {
    const joined = this.#known().joined(id);
    if (joined !== undefined) this.change(joined, { projects });
    else if (!this.#known().limitCode(id, projects))
      throw new Error("this code is no longer good: add the machine again");
  }

  /**
   * Forgets every machine, and has a certificate of its own made anew: one that kept the old one, or a copy of this
   * router's files, passes for nothing here. Says which there were, and which of them may not have heard that they host no standby
   * any more (`away`). Throws while one hosts this router's: it would go on with that by itself, and take no other certificate for
   * its router's.
   */
  async removeAll(): Promise<{ removed: string[]; away: string[] }> {
    const { router } = this.#config;
    if (router !== undefined) throw new Error(`this machine runs jobs for ${router}: it has no machines of its own`);
    const host = this.#hosted?.state;
    if (host !== undefined) {
      const name = nameOfHost(host.machine, (id) => this.nameOf(id));
      const on = name.includes(" ") ? `'${name}'` : name;
      throw new Error(
        `${name} hosts this machine's standby, and would go on with it: \`towerline router remove ${on}\` first`,
      );
    }
    // One that went a moment ago is said to be connected still.
    const hears = ({ name, connected }: MachineView) => connected && !this.#hosted?.mayHost(this.standbyId(name));
    const away = this.machines().flatMap((its) => (hears(its) ? [] : [its.name]));
    // The machines first: whatever fails after, their keys open nothing.
    const names = this.#known().removeAll();
    for (const name of names) this.#work.removed(name);
    this.#certificate = newCertificate(this.#p.certificate);
    await this.#relisten();
    this.#say(`every machine was removed (${names.join(", ") || "there was none"}): this one has a new certificate`);
    return { removed: names, away };
  }

  async stop(): Promise<void> {
    await Promise.all([this.#unlisten(), this.#unlink(), this.#hosting?.stop()]);
  }
}

/** How this machine is with the others, a line each. */
export function networkText({ listen, router }: NetworkStatus): string[] {
  return [
    ...(listen === undefined
      ? []
      : [
          listen.why === undefined
            ? `listening on ${inWords(working(listen))} for other machines`
            : `can't listen on ${inWords(listen.address)} now: ${listen.why}`,
          ...(listen.except ?? []).map(({ address, why }) => `can't listen on ${address} now: ${why}`),
        ]),
    ...(router === undefined
      ? []
      : [
          router.connected
            ? `connected to the router ${router.name}, at ${router.at ?? router.address}`
            : `not connected to the router at ${router.address}: ${router.why}`,
          ...(router.standby?.asks === true
            ? [
                router.standby.connected
                  ? "asks its router's standby for jobs meanwhile"
                  : `asks its router's standby for jobs meanwhile: ${router.standby.why ?? "connecting"}`,
              ]
            : []),
        ]),
  ];
}

/** The addresses it listens on now, of those it is set to. */
export function working({ address, except = [] }: NonNullable<NetworkStatus["listen"]>): string {
  return addressesOf(address)
    .filter((one) => !except.some((not) => not.address === one))
    .join(",");
}
