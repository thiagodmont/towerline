import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeSecret } from "./certificate.ts";
import { agentEnv, type Started, spawnAgent } from "./client.ts";
import { httpApi, type Tried, tryToken } from "./githubtoken.ts";
import { standbySays } from "./load.ts";
import { paths } from "./paths.ts";
import { printable } from "./printable.ts";
import { endPrograms, programsOf } from "./programs.ts";
import { GITHUB } from "./routing.ts";
import { keepsLost } from "./savedkeys.ts";
import type { StandsFor } from "./standby.ts";
import type { Host } from "./starter.ts";

/*
 * A machine of the user's as a standby's host (docs/plan/machine-host.md › What the machine that hosts it has), in that machine's
 * own agent. Its texts are files. Its container is an agent with a folder of its own: gone, with all that it started, before
 * another starts.
 */

/** Longer than this with nothing done here, and the machine slept; and how often it is looked. */
const SLEPT_MS = 30_000;
const LOOKS_MS = 5_000;

/** How long until a step is tried again that couldn't even say that it failed: its folder can't be written. */
const AGAIN_MS = 60_000;

/** How long the end of a program that isn't there any more takes to be heard, at most. */
const ENDS_MS = 200;

/** What a machine signs in with, for the standby that it hosts: its own, and never sent anywhere. */
export interface SignIns {
  /** GitHub's token; nothing when it has none. */
  github: string | undefined;
  /** Each cloud's key, by the variable that a standby looks for it in. */
  clouds: Record<string, string>;
  /** The clouds whose key is saved there and can't be read now: a standby uses none of them, by another sign-in. */
  lost?: readonly string[];
  /** Which key of Celesto's a standby there has (`hashOfKey`): the one above, or its command line's own. */
  celesto?: string;
}

export interface MachineHostOptions {
  /** Where all of it is, in this machine's own Towerline folder. */
  folder: string;
  /** Which hosting this is (`Host.sent`). */
  sent: string;
  /** This machine's version of Towerline, and how that program is started. */
  version: string;
  self: readonly string[];
  signIns: () => Promise<SignIns>;
  /** What to do next (`Starter.tick`). */
  step: () => Promise<void>;
  say: (line: string) => void;
  now?: () => number;
  /** How many of its milliseconds one of the computer's is, for tests. */
  pace?: number;
  /** What GitHub answers, for tests. */
  api?: typeof httpApi;
  /** What more its agent's environment has, and which programs run with its folder, for tests. */
  env?: Record<string, string>;
  programs?: (dir: string) => number[];
}

export class MachineHost implements Host {
  readonly #o: MachineHostOptions;
  readonly #texts: string;
  /** The standby's own folder. */
  readonly home: string;
  /** Its agent, once started: nothing of it is asked once that is over. */
  #agent: Started | undefined;
  #stopping: Promise<void> | undefined;
  /** When the next step is, and what waits for it. */
  #at: number | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** The steps, one after the other. */
  #steps: Promise<void> = Promise.resolve();
  /** Since when it is awake, and when it was so last. */
  #awake: number;
  #seen: number;
  readonly #looks: ReturnType<typeof setInterval>;
  #closed = false;

  constructor(options: MachineHostOptions) {
    this.#o = options;
    this.#texts = join(options.folder, "texts");
    this.home = join(options.folder, "home");
    mkdirSync(this.#texts, { recursive: true, mode: 0o700 });
    this.#awake = this.#seen = this.now();
    this.#looks = setInterval(() => this.#look(), LOOKS_MS / (options.pace ?? 1));
    this.#looks.unref?.();
  }

  get sent(): string {
    return this.#o.sent;
  }

  now(): number {
    return (this.#o.now ?? Date.now)();
  }

  awake(): number {
    const now = this.now();
    if (now - this.#seen > SLEPT_MS) this.#awake = now;
    this.#seen = now;
    return this.#awake;
  }

  /** A timer doesn't count the time that the machine sleeps. */
  #look(): void {
    this.awake();
    if (this.#at !== undefined && this.now() >= this.#at) this.#goes();
  }

  async wake(at: number): Promise<void> {
    if (this.#closed) return;
    this.#at = at;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#goes(), Math.max(0, at - this.now()) / (this.#o.pace ?? 1));
  }

  #goes(): void {
    clearTimeout(this.#timer);
    this.#at = undefined;
    this.#steps = this.#steps.then(async () => {
      if (this.#closed) return;
      try {
        await this.#o.step();
      } catch (error) {
        this.#o.say(`the standby that this machine hosts: ${printable((error as Error).message)}`);
        await this.wake(this.now() + AGAIN_MS);
      }
    });
  }

  async read(name: string): Promise<string | undefined> {
    try {
      return readFileSync(join(this.#texts, name), "utf8");
    } catch (error) {
      if ((error as { code?: unknown }).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async write(name: string, text: string): Promise<void> {
    writeSecret(join(this.#texts, name), text, true);
    // Its name too: a push is started once what is known of it is on the disk.
    const folder = openSync(this.#texts, "r");
    try {
      fsyncSync(folder);
    } finally {
      closeSync(folder);
    }
  }

  async removeBut(names: readonly string[]): Promise<void> {
    for (const name of readdirSync(this.#texts))
      if (!names.includes(name)) rmSync(join(this.#texts, name), { force: true });
  }

  /** One at a time: what another start makes is never taken away by the stop of the one before. */
  stop(): Promise<void> {
    this.#agent = undefined;
    this.#stopping ??= endPrograms(this.home)
      .then(() => rmSync(this.home, { recursive: true, force: true }))
      .finally(() => {
        this.#stopping = undefined;
      });
    return this.#stopping;
  }

  async prepare(version: string): Promise<void> {
    const { version: own } = this.#o;
    if (version !== own)
      throw new Error(`that machine has Towerline ${own}, and its router ${version}: both are to have the same`);
  }

  async tries(repositories: readonly string[]): Promise<Tried> {
    const { github } = await this.#o.signIns();
    if (github === undefined)
      return {
        lacks: Object.fromEntries(repositories.map((repo) => [repo, "that machine isn't signed in to GitHub"])),
      };
    const { targets } = JSON.parse((await this.read("router")) ?? "{}") as Partial<StandsFor>;
    return tryToken((this.#o.api ?? httpApi)(github), repositories, targets?.includes(GITHUB) === true);
  }

  async start(version: string): Promise<void> {
    await this.prepare(version);
    await this.stop();
    mkdirSync(this.home, { mode: 0o700 });
  }

  async run([, what]: readonly string[], input: string, ms: number): Promise<string> {
    if (what !== "load") {
      // As with a container's first program: with it, all is over.
      if (this.#agent?.ended === true) await this.stop();
      if (this.#agent === undefined) throw new Error("its agent ended");
    }
    return standbySays(paths(this.home), what as string, JSON.parse(input), AbortSignal.timeout(ms));
  }

  async serve(): Promise<void> {
    const { github, clouds, lost = [] } = await this.#o.signIns();
    keepsLost(paths(this.home).keys, lost);
    const env = {
      ...{ ...agentEnv(this.home), TOWERLINE_NOTIFY: "0", ...clouds, ...this.#o.env },
      ...(github === undefined ? {} : { GH_TOKEN: github }),
    };
    this.#agent = await spawnAgent(this.home, this.#o.self, env);
    // One that isn't found now would never be ended for sure.
    if ((this.#o.programs ?? programsOf)(this.home).includes(this.#agent.pid)) return;
    // It ended already, perhaps, which this program hears in a moment.
    await Bun.sleep(ENDS_MS);
    if (this.#agent.ended) return;
    process.kill(this.#agent.pid, "SIGKILL");
    throw new Error(
      "that machine doesn't say which programs run there with which folder, so a standby couldn't be ended there",
    );
  }

  /** Does nothing more, and ends the standby: its starter goes on from what is kept. */
  async close(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#timer);
    clearInterval(this.#looks);
    await Promise.all([this.#steps, this.stop()]);
    // A step that went on may have started another.
    await this.stop();
  }
}
