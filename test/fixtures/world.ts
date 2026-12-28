import { LET_LIE_MS } from "../../src/beats.ts";
import { Breaks } from "../../src/breaks.ts";
import type { Tried } from "../../src/githubtoken.ts";
import { LENT_LIE_MS } from "../../src/heard.ts";
import { Holding } from "../../src/holding.ts";
import type { Look, Looked } from "../../src/look.ts";
import type { StandsFor } from "../../src/standby.ts";
import { type Answer, BEAT_MS, type Beat, type Host, type KeptCopy, Starter } from "../../src/starter.ts";
import { Lying, WATCH_MS } from "../../src/watch.ts";

/*
 * A router, a starter and its host, and a standby, in a time of their own: what decides between them (`Starter`,
 * `Holding`) is the real thing, and what they do is as little as says whether a push ran, where, and how often. Whether
 * the other has a push already, which each asks the code host, is only answered where nothing else can say it (`World.
 * unsaid`): it would hide a rule that is wrong.
 */

export const REPO = "https://github.com/acme/web.git";

/** Numbers that look random, the same again for the same seed. */
export function chance(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A time that goes on only as what waits for it is done. */
export class Time {
  now = 1_000_000;
  #next = 0;
  readonly #waiting: { at: number; order: number; go: () => void }[] = [];

  at(at: number, go: () => void): void {
    this.#waiting.push({ at: Math.max(at, this.now), order: this.#next++, go });
  }

  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => this.at(this.now + ms, resolve));
  }

  /** Goes on for so long. */
  async pass(ms: number): Promise<void> {
    const until = this.now + ms;
    for (;;) {
      // Whatever follows from what was done last, first.
      await new Promise((resolve) => setImmediate(resolve));
      let first = -1;
      for (const [i, { at, order }] of this.#waiting.entries()) {
        const best = this.#waiting[first];
        if (best === undefined || at < best.at || (at === best.at && order < best.order)) first = i;
      }
      const next = this.#waiting[first];
      if (next === undefined || next.at > until) break;
      this.#waiting.splice(first, 1);
      this.now = next.at;
      next.go();
    }
    this.now = until;
  }

  /** It is that time, and nothing was done meanwhile: what waits does so for as long as before. Weeks pass at once. */
  leap(to: number): void {
    for (const waiting of this.#waiting) waiting.at += to - this.now;
    this.now = to;
  }
}

/** How a push's one job is: it is `starting` until that is kept, as the standby does nothing outside before. */
type State = "starting" | "running" | "lost" | "passed";
type Jobs = Record<string, State>;

/** The clouds, which outlive everyone, and what was pushed. */
class Outside {
  readonly heads: Record<string, string> = {};
  /** Who started each push's job, each time. */
  readonly started = new Map<string, string[]>();
  readonly ends = new Map<string, number>();
  readonly #time: Time;

  constructor(time: Time) {
    this.#time = time;
  }

  start(commit: string, by: string, ms: number): void {
    this.started.set(commit, [...(this.started.get(commit) ?? []), by]);
    this.ends.set(commit, this.#time.now + ms);
  }

  /** The jobs as they are now, of those that ran. */
  follow(jobs: Jobs): Jobs {
    const now = (commit: string, state: State): State =>
      state === "running" && (this.ends.get(commit) ?? 0) <= this.#time.now ? "passed" : state;
    return Object.fromEntries(Object.entries(jobs).map(([commit, state]) => [commit, now(commit, state)]));
  }
}

/** A container with a standby in it. */
class Container {
  jobs: Jobs = {};
  heads: Record<string, string> = {};
  takes = false;
  /** Whether a new head is to lie first (`Look.lies`). */
  lies = false;
  #took: number | undefined;
  readonly boot: string;
  readonly #world: World;
  /** The changes, and those that a kept copy has. */
  #at = 0;
  #kept = 0;
  readonly #since = new Map<string, number>();
  readonly #lying = new Lying();
  /** When it looks at the branches next while a new head lies first: every half minute then, and any second otherwise. */
  #looks: number | undefined;
  #handed = false;
  #told = 0;
  gone = false;

  constructor(world: World, boot: string) {
    this.#world = world;
    this.boot = boot;
  }

  /** The repositories that it was told of, and what of each is watched. */
  hears: Record<string, StandsFor["repositories"][number]["watch"]> = {};

  load({ standsFor, copy }: { standsFor: StandsFor; copy?: KeptCopy }): void {
    this.hears = Object.fromEntries(standsFor.repositories.map(({ repo, watch }) => [repo, watch]));
    this.#told = this.#world.host.told;
    this.heads = { ...standsFor.repositories.find(({ repo }) => repo === REPO)?.heads };
    this.jobs = copy === undefined ? {} : (JSON.parse(copy.state) as Jobs);
    // It may have been started, or not: no one knows, and it is never started again.
    for (const [commit, state] of Object.entries(this.jobs)) if (state === "starting") this.jobs[commit] = "lost";
  }

  /** What it does by itself: hears pushes, sees jobs end. */
  goOn(): void {
    if (this.gone || this.#handed || this.#world.host.asleep) return;
    const { now } = this.#world.time;
    if (this.lies) this.#looks ??= now + this.#world.random() * WATCH_MS;
    else this.#looks = undefined;
    if (this.takes && now >= (this.#looks ?? now)) {
      if (this.#looks !== undefined) this.#looks = now + WATCH_MS;
      for (const [branch, head] of Object.entries(this.#world.outside.heads)) {
        if (this.heads[branch] === head) continue;
        // Its status is asked for first: one that has one lies no longer.
        const theirs = this.jobs[head] !== undefined || this.#world.unsaid(head, this.#told);
        if (!theirs && this.#lying.lies(head, REPO, now, this.lies ? LENT_LIE_MS : 0)) continue;
        this.heads[branch] = head;
        this.#at++;
        if (theirs) continue;
        this.#world.takes("standby", head);
        this.jobs[head] = "starting";
        this.#since.set(head, this.#at);
      }
    }
    const before = JSON.stringify(this.jobs);
    this.jobs = this.#world.outside.follow(this.jobs);
    if (JSON.stringify(this.jobs) !== before) this.#at++;
  }

  async look({ has, take, lies, hand, goesOn }: Look): Promise<Looked> {
    const { time, outside, random } = this.#world;
    const known = has?.boot === this.boot;
    if (has !== undefined && known) {
      this.#kept = Math.max(this.#kept, has.at);
      for (const [commit, state] of Object.entries(this.jobs)) {
        if (state !== "starting" || (this.#since.get(commit) ?? 0) > this.#kept || this.#handed) continue;
        outside.start(commit, "standby", 1000 + random() * 15 * 60_000);
        this.jobs[commit] = "running";
        this.#at++;
      }
    }
    this.takes = take !== undefined;
    this.lies = lies === true;
    if (this.takes && !this.#handed) this.#took = take;
    this.goOn();
    const isQuiet = () => !Object.values(this.jobs).some((state) => state === "starting" || state === "running");
    const isDone = () => isQuiet() || (goesOn === true && !Object.values(this.jobs).includes("starting"));
    for (let waited = 0; known && this.#at <= this.#kept && !(hand && isDone()) && waited < 20_000; waited += 1000) {
      await time.sleep(1000);
      if (this.gone) throw new Error("the container is gone");
      this.goOn();
    }
    const quiet = isQuiet();
    if (hand && isDone()) this.#handed = true;
    const state = JSON.stringify(this.jobs);
    const ended = Object.entries(this.jobs).filter(([, how]) => how === "passed");
    const lost = Object.values(this.jobs).filter((how) => how === "lost").length;
    return {
      ...{ schema: 1, boot: this.boot, at: this.#at, takes: this.takes && !this.#handed, quiet },
      jobs: { running: Object.keys(this.jobs).length - ended.length - lost, waiting: 0, ended: ended.length + lost },
      ...(this.#took === undefined ? {} : { took: this.#took }),
      ...(this.#handed ? { handed: true as const } : {}),
      ...(known && this.#at <= this.#kept ? {} : { copy: { state, heads: { [REPO]: { ...this.heads } }, asked: [] } }),
      logs: Object.fromEntries(ended.map(([commit]) => [commit, `log of ${commit}`])),
    };
  }
}

/** The host: a container at most, and texts. */
class WorldHost implements Host {
  sent = "s1";
  readonly texts = new Map<string, string>();
  container: Container | undefined;
  /** How many containers were started. */
  started = 0;
  readonly #world: World;
  #wakes = 0;
  #starts = 0;
  /** The version each container was started with. */
  readonly versions: string[] = [];
  /** When what a container is filled with was said by the router: it knows of nothing that one did since. */
  told = 0;

  constructor(world: World) {
    this.#world = world;
  }

  now(): number {
    return this.#world.time.now;
  }

  /** It sleeps, with its container, when it is a machine of the user's: since when it is awake, and how often it slept. */
  asleep = false;
  slept = 0;
  #awake = 0;

  awake(): number {
    return this.#awake;
  }

  /** Fails as it falls asleep: whoever asked something waits for no answer. */
  falls = Promise.withResolvers<never>();

  sleeps(): void {
    this.asleep = true;
    this.slept++;
    const { falls } = this;
    this.falls = Promise.withResolvers();
    this.falls.promise.catch(() => {});
    falls.reject(new Error("the host fell asleep"));
  }

  wakes(): void {
    if (!this.asleep) return;
    this.asleep = false;
    this.#awake = this.now();
  }

  /** Nothing goes on there until it is awake. */
  async there(): Promise<void> {
    while (this.asleep) await this.#world.time.sleep(1000);
  }

  async wake(at: number): Promise<void> {
    const mine = ++this.#wakes;
    this.#world.time.at(at, async () => {
      if (this.asleep) await this.there();
      if (mine === this.#wakes) void this.#world.tick();
    });
  }

  async read(name: string): Promise<string | undefined> {
    const text = this.texts.get(name);
    if (name === "router") this.told = this.#world.said.get(text ?? "") ?? 0;
    return text;
  }

  /** It takes a moment, in which another may be heard; and the starter may be put away before it, or right after. */
  async write(name: string, text: string): Promise<void> {
    if (this.#world.mayGo()) return;
    await this.#world.time.sleep(5);
    this.texts.set(name, text);
    this.#world.mayGo();
  }

  async removeBut(names: readonly string[]): Promise<void> {
    if (this.#world.mayGo()) return;
    const missing = names.filter((name) => !this.texts.has(name));
    if (missing.length > 0) throw new Error(`no text is called ${missing}`);
    for (const name of this.texts.keys()) if (!names.includes(name)) this.texts.delete(name);
  }

  async stop(): Promise<void> {
    await this.#world.time.sleep(500);
    this.#world.fails("stop");
    this.crash();
  }

  crash(): void {
    this.#starts++;
    if (this.container !== undefined) this.container.gone = true;
    this.container = undefined;
  }

  /** The versions it was prepared for, in order: it takes a minute. */
  readonly prepared: string[] = [];

  async prepare(version: string): Promise<void> {
    if (this.container !== undefined) throw new Error("prepared beside a container");
    await this.#world.time.sleep(60_000);
    this.#world.fails("prepare");
    this.prepared.push(version);
  }

  /** What its keys are good for, and for which repositories that was asked each time. */
  keys: Tried = { lacks: {} };
  readonly tried: string[][] = [];

  async tries(repositories: readonly string[]): Promise<Tried> {
    this.tried.push([...repositories]);
    this.#world.fails("tries");
    return this.keys;
  }

  async start(version: string): Promise<void> {
    if (this.container !== undefined) throw new Error("two containers");
    const mine = ++this.#starts;
    await this.#world.time.sleep(1000);
    if (mine !== this.#starts) throw new Error("it was stopped");
    this.#world.fails("start");
    this.versions.push(version);
    this.container = new Container(this.#world, `boot${this.started++}`);
  }

  async run(args: readonly string[], input: string, ms: number): Promise<string> {
    const { container } = this;
    if (container === undefined) throw new Error("there is no container");
    const asked = JSON.parse(input);
    this.#world.fails("run");
    if (args.join(" ") === "standby load") {
      container.load(asked);
      return "";
    }
    const began = this.now();
    const looked = await container.look(asked as Look);
    if (this.now() - began > ms) throw new Error("it took too long");
    if (container.gone) throw new Error("the container is gone");
    // Said there, and never heard here.
    this.#world.fails("answer");
    return JSON.stringify(looked);
  }

  async serve(): Promise<void> {
    if (this.container === undefined) throw new Error("there is no container");
  }
}

/** The user's computer. */
class Router {
  awake = true;
  /** Whether it hears the starter, and that one it. */
  connected = true;
  readonly heads: Record<string, string> = {};
  jobs: Jobs = {};
  holding = new Holding();
  stand = true;
  /** Whether its user lent its pushes to the standby: kept, so another agent of it knows it too. */
  lent = false;
  /** How often it took them back by itself. */
  overs = 0;
  /** Whether they are lent for good, since when, and how often what the standby did began to come here for that. */
  works = false;
  lentAt = 0;
  breaks = new Breaks();
  brought = 0;
  version = "1.0.0";
  /** What it watches, in the order it says it: nothing happens in another repository than the first. */
  readonly watched: Omit<StandsFor["repositories"][number], "heads">[] = [{ project: "web", repo: REPO, watch: {} }];
  /** How many jobs a cloud of its runs at most. */
  most: number | undefined;
  /** Whether it makes containers just now. */
  containers = false;

  /** Watches that repository from now on, too. */
  also(repo: string): void {
    this.watched.push({ project: "also", repo, watch: { main: "all" } });
  }
  took: string | undefined;
  last: Answer | undefined;
  /** What it took as no starter answered. */
  readonly alone = new Set<string>();
  /** When it took each push, or heard that a standby had. */
  readonly since: Record<string, number> = {};
  readonly logs: Record<string, string> = {};
  readonly #lying = new Lying();
  readonly #world: World;
  /** Which of its wakes this is: what it began before it slept is over. */
  #wake = 0;

  constructor(world: World) {
    this.#world = world;
  }

  sleeps(): void {
    this.awake = false;
    this.#wake++;
  }

  /** Its user lends its pushes to the standby, or takes them back: said with its next beat. */
  lends(on: boolean): void {
    if (on && !this.lent) this.lentAt = this.#world.time.now;
    this.lent = on;
    this.#says();
  }

  #says(): void {
    if (!this.lent || !this.works) this.breaks.end();
    this.holding.lends(this.lent && !this.breaks.on);
  }

  /** Its agent is another from here on, which knows only what was kept. */
  restarts(): void {
    const { awake } = this;
    this.sleeps();
    this.holding = new Holding();
    this.breaks = new Breaks();
    this.#says();
    if (awake) this.wakes();
  }

  wakes(): void {
    if (this.awake) return;
    this.awake = true;
    void this.beats(++this.#wake);
    void this.watches(this.#wake);
  }

  async beats(mine = this.#wake): Promise<void> {
    const { time, asks } = this.#world;
    while (mine === this.#wake) {
      const asked = time.now;
      this.#says();
      this.holding.asks(asked);
      if (!this.holding.shared(asked)) this.#lying.clear();
      const { round } = this.holding;
      const took = this.took;
      const repositories = this.watched.map((one) => ({ ...one, heads: one.repo === REPO ? { ...this.heads } : {} }));
      const router = { name: "mac", containers: this.containers };
      const standsFor = { router, repositories, ...(this.most === undefined ? {} : { most: { boat: this.most } }) };
      const beat = {
        ...{ schema: 1, version: this.version, standsFor, stand: this.stand, lend: this.holding.lend(true) },
        ...(round === undefined ? {} : { holds: round }),
        ...(took === undefined ? {} : { took }),
      } as unknown as Beat;
      let wait = BEAT_MS;
      try {
        await time.sleep(100);
        if (mine !== this.#wake) return;
        if (!this.connected) throw new Error("no answer");
        this.#world.fails("beat");
        this.#world.late(beat, asked);
        const answer = await this.#world.hears(beat, asked);
        await time.sleep(100);
        if (mine !== this.#wake) return;
        this.#world.fails("beat answered");
        this.last = answer;
        if (this.took === took) this.took = undefined;
        const { holding } = this;
        if (this.holding.answered(asked, answer)) {
          Object.assign(this.heads, answer.heads?.[REPO]);
          for (const head of Object.values(this.heads)) this.since[head] ??= time.now;
          this.holding.took(asked, answer);
        }
        if (holding.over !== undefined) {
          this.lends(false);
          this.overs++;
        }
        const said = {
          since: this.lentAt,
          version: beat.version,
          repositories: repositories.map(({ repo }) => repo),
          took,
        };
        const isNews = this.lent && this.works && this.breaks.hears(asked, said, answer);
        if (isNews) {
          this.#says();
          if (this.breaks.on) this.brought++;
        }
        if (holding.isMisheard || isNews) wait = 1000;
        if (answer.parcel !== undefined) {
          await this.#takes(answer.parcel);
          wait = 0;
        }
      } catch {
        wait = this.holding.unanswered();
      }
      await time.sleep(wait);
    }
  }

  /** What a standby gave back: each job as it is there, once. */
  async #takes({ id, logs }: { id: string; logs: string[] }): Promise<void> {
    const { asks } = this.#world;
    const copy = JSON.parse((await asks((starter) => starter.parcel(id))) as string) as KeptCopy;
    this.#world.fails("parcel");
    for (const job of logs) this.logs[job] = (await asks((starter) => starter.log(id, job))) as string;
    for (const [commit, state] of Object.entries(JSON.parse(copy.state) as Jobs))
      this.jobs[commit] ??= state === "starting" ? "lost" : state;
    this.took = id;
  }

  async watches(mine = this.#wake): Promise<void> {
    const { time, outside, random } = this.#world;
    while (mine === this.#wake) {
      this.jobs = outside.follow(this.jobs);
      for (const [branch, head] of Object.entries(outside.heads)) {
        if (!this.holding.holds(time.now) || this.heads[branch] === head) continue;
        const alone = this.holding.alone(time.now);
        // Alone it lets one lie for a while first: the standby's status is there by then.
        const theirs = alone && (this.#world.statusFrom.get(head) ?? Number.POSITIVE_INFINITY) <= time.now;
        if (this.#lying.lies(head, REPO, time.now, alone ? LET_LIE_MS : 0) && !theirs) continue;
        this.heads[branch] = head;
        if (this.jobs[head] !== undefined || theirs) continue;
        if (alone) this.alone.add(head);
        this.#world.takes("router", head);
        this.since[head] = time.now;
        this.jobs[head] = "running";
        outside.start(head, "router", 1000 + random() * 15 * 60_000);
      }
      await time.sleep(WATCH_MS);
    }
  }
}

export class World {
  readonly time = new Time();
  readonly random: () => number;
  readonly outside = new Outside(this.time);
  readonly host = new WorldHost(this);
  readonly router: Router;
  /** How likely each thing is to fail, by what it is. */
  readonly failing: Record<string, number> = {};
  /** Who took each push, in order. */
  readonly taken: [by: string, commit: string][] = [];
  /** From when on each push that was taken has a status: it takes a moment to be there. */
  readonly statusFrom = new Map<string, number>();
  /** When both could have taken a push, though the router was answered. */
  readonly both: number[] = [];
  #starter: Starter;
  /** Fails once the starter there is now is put away. */
  #away = Promise.withResolvers<never>();
  #ticking = false;
  #commits = 0;

  constructor(seed = 1) {
    this.random = chance(seed);
    this.#starter = this.#another();
    this.router = new Router(this);
  }

  /** Begins: the router says that it is there, and watches. */
  begin(): void {
    void this.router.beats();
    void this.router.watches();
    const goesOn = () => {
      this.host.container?.goOn();
      const { awake, holding } = this.router;
      const takes = this.host.container?.takes === true && !this.host.asleep;
      if (awake && holding.holds(this.time.now) && !holding.alone(this.time.now) && takes)
        this.both.push(this.time.now);
      this.time.at(this.time.now + 1000, goesOn);
    };
    goesOn();
  }

  starter = (): Starter => this.#starter;

  /** What is asked of the starter fails when that one is put away meanwhile. */
  asks = async <T>(ask: (starter: Starter) => Promise<T>): Promise<T> => {
    if (this.host.asleep) throw new Error("the host sleeps");
    return Promise.race([ask(this.#starter), this.#away.promise, this.host.falls.promise]);
  };

  /** A starter on the host, whose every step there is its last once it is put away. */
  #another(): Starter {
    const away = Promise.withResolvers<never>();
    away.promise.catch(() => {});
    this.#away = away;
    const host = new Proxy(this.host, {
      get: (of, name) => {
        const what = Reflect.get(of, name);
        if (typeof what !== "function") return what;
        return (...args: unknown[]) => {
          if (name === "now" || name === "awake") return what.apply(of);
          // What the host does is done, and no one hears of it.
          const unheard = new Promise(() => {});
          if (away !== this.#away) return unheard;
          const does = async () => {
            if (of.asleep) await of.there();
            try {
              return await what.apply(of, args);
            } finally {
              if (of.asleep) await of.there();
            }
          };
          return does().then(
            (value) => (away === this.#away ? value : unheard),
            (error) => (away === this.#away ? Promise.reject(error) : unheard),
          );
        };
      },
    });
    return new Starter(host);
  }

  /** Puts the starter away: another goes on from what is kept. What it was doing goes no further. */
  putAway(): void {
    const { reject } = this.#away;
    this.#starter = this.#another();
    this.aways++;
    reject(new Error("the starter was put away"));
  }

  /** How often it was. */
  aways = 0;

  /** Puts it away in the middle of something, now and then: whether it did. */
  mayGo(): boolean {
    const { away = 0 } = this.failing;
    const goes = away > 0 && this.random() < away;
    if (goes) this.putAway();
    return goes;
  }

  async tick(): Promise<void> {
    if (this.#ticking) return void this.host.wake(this.time.now + 100);
    this.#ticking = true;
    try {
      await Promise.race([this.#starter.tick(), this.#away.promise]);
    } catch {
      await this.host.wake(this.time.now);
    } finally {
      this.#ticking = false;
    }
  }

  /** A beat may be heard only a while after its router gave it up, and said others. */
  late(beat: Beat, asked: number): void {
    const { late = 0 } = this.failing;
    if (late === 0 || this.random() >= late) return;
    this.time.at(this.time.now + this.random() * 90_000, () => void this.hears(beat, asked).catch(() => {}));
    throw new Error("it came late");
  }

  push(branch = "main"): string {
    const commit = `c${this.#commits++}`;
    this.outside.heads[branch] = commit;
    return commit;
  }

  /** When each thing that the router says a standby would need was said last, of those that the starter heard to the end. */
  readonly said = new Map<string, number>();

  async hears(beat: Beat, asked: number): Promise<Answer> {
    const answer = await this.asks((starter) => starter.hear(beat));
    const text = JSON.stringify(beat.standsFor);
    this.said.set(text, Math.max(this.said.get(text) ?? 0, asked));
    return answer;
  }

  /**
   * Whether the router took a push, or heard of it, after what a standby was filled with was said (`told`), or as it was alone:
   * only the commit's status says so.
   */
  unsaid(commit: string, told: number): boolean {
    const { since, alone } = this.router;
    return alone.has(commit) || (since[commit] ?? Number.NEGATIVE_INFINITY) >= told;
  }

  takes(by: string, commit: string): void {
    this.taken.push([by, commit]);
    if (!this.statusFrom.has(commit)) this.statusFrom.set(commit, this.time.now + 8000);
  }

  fails(what: string): void {
    const { [what]: likely = 0 } = this.failing;
    if (likely > 0 && this.random() < likely) throw new Error(`${what} failed`);
  }
}
