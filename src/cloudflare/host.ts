import { githubRepo, httpApi, type Tried, tryToken } from "../githubtoken.ts";
import type { Host } from "../starter.ts";

/*
 * Cloudflare as a standby's host (docs/plan/cloudflare.md › What runs there): one Durable Object, which has one
 * container, a database and an alarm. It runs there, with neither Bun nor Node: nothing of theirs is imported, and what of
 * Cloudflare's is used is said here, as its documentation says it, so that tests can stand in for it.
 */

/** What a program in the container ended with. */
export interface Ended {
  exitCode: number;
  stdout: ArrayBuffer;
  stderr: ArrayBuffer;
}

/** Cloudflare's `ctx.container`, as far as it is used. */
export interface Container {
  readonly running: boolean;
  start(options: {
    image?: string;
    containerSnapshot?: { id: string };
    instance: string;
    entrypoint: string[];
    env?: Record<string, string>;
    enableInternet: boolean;
  }): void;
  exec(
    command: string[],
    options: { stdin?: ReadableStream; env: Record<string, string>; signal: AbortSignal },
  ): Promise<{ output(): Promise<Ended> }>;
  destroy(): Promise<void>;
  setInactivityTimeout(ms: number): Promise<void>;
  snapshotContainer(options: { name: string }): Promise<{ id: string }>;
}

/** Cloudflare's `DurableObjectState`, as far as it is used. */
export interface State {
  container?: Container;
  storage: {
    sql: { exec(query: string, ...values: unknown[]): { toArray(): Record<string, unknown>[] } };
    transactionSync<T>(work: () => T): T;
    /** Done once all that was written is on the disk. */
    sync(): Promise<void>;
    setAlarm(at: number): Promise<void>;
    deleteAlarm(): Promise<void>;
  };
}

/** The variables that hold the keys, each a secret of the Worker's: what the agent there finds them in. */
export const KEYS = ["GH_TOKEN", "CI_INSTABOX_KEY", "CI_BOAT_KEY", "CI_CELESTO_KEY"] as const;

/**
 * What the Worker is given: the hash of its router's key (`hashOf`), which sending of it this is (`Host.sent`), and the keys that
 * its user gave. `PACKAGES`: what npm is to install in place of the released Towerline, for one that isn't released yet.
 * `STARTS`: said when its GitHub token is to start workflows, for jobs on GitHub's machines.
 */
export type Env = { KEY_HASH: string; SENT: string; PACKAGES?: string; STARTS?: string } & Partial<
  Record<(typeof KEYS)[number], string>
>;

/** Cloudflare's own Debian, with Node: nothing of ours is built or published. */
const IMAGE = "cloudflare/debian-trixie";

/** The size a standby runs on (a quarter of a processor, 1 GB), and the one that it is installed on, which takes more. */
const SIZE = "basic";
const INSTALL_SIZE = "standard-1";

/** How long a container lives with nobody asking: only for a starter that fails, as it ends its containers itself. */
const IDLE_MS = 10 * 60_000;

const READY_MS = 60_000;
const INSTALL_MS = 5 * 60_000;
const ASK_MS = 10_000;

/** A snapshot is deleted 30 days after a container last started from it: none starts from one that comes near that. */
const SNAPSHOT_MS = 25 * 24 * 3600_000;

/** How old one gets while the router is there, before it is made again: with what was fixed since of all that is in it. */
const RENEW_MS = 7 * 24 * 3600_000;

/** How much of a text is in one row: Cloudflare takes 2 MB at most. */
const PART = 1024 * 1024;

/** When a step that was cut short, and that no one called again, is. */
const CUT_MS = 20 * 60_000;

/** What says to the program that waits as the container's first that its folder is filled. */
const FILLED = "/tmp/towerline-filled";

/** The agent, once its folder is filled. `tini` is the first program, and buries the runs that end after their parent. */
const ENTRYPOINT = ["tini", "--", "sh", "-c", `until [ -e ${FILLED} ]; do sleep 0.2; done; exec towerline agent`];

/**
 * What is installed on that Debian: this version of Towerline, git, and the command lines of the providers that have a key
 * (Celesto and GitHub need none). `version` is as `parseBeat` lets it be.
 */
export function installScript(version: string, env: Env): string {
  // The packages of an address can be others the next time.
  const which = env.PACKAGES === undefined ? [] : [`# as sent: ${env.SENT}`];
  const packages = ["ca-certificates", "git", "tini", ...(env.CI_BOAT_KEY === undefined ? [] : ["curl"])];
  const programs = [env.PACKAGES ?? `towerline@${version}`, ...(env.CI_INSTABOX_KEY === undefined ? [] : ["instabox"])];
  return [
    ...which,
    "set -eu",
    "export DEBIAN_FRONTEND=noninteractive",
    "apt-get update -qq",
    `apt-get install -y -qq --no-install-recommends ${packages.join(" ")}`,
    `npm install --global --no-audit --no-fund --loglevel=error ${programs.join(" ")}`,
    ...(env.CI_BOAT_KEY === undefined
      ? []
      : [
          "curl -fsSL https://boat.dev/install -o /tmp/boat.sh",
          // It needs a shell's name, and ends with an error where nobody can sign in: the key does that.
          "SHELL=/bin/sh sh /tmp/boat.sh </dev/null || true",
          "BOAT_NO_UPDATE=1 boat --version",
        ]),
    `[ "$(towerline --version)" = "${version}" ]`,
    'rm -rf /tmp/* /var/lib/apt/lists/* /var/cache/apt/archives "$HOME/.npm"',
  ].join("\n");
}

export class CloudflareHost implements Host {
  readonly #state: State;
  readonly #env: Env;
  /** Whether a wake was asked for since the step that goes on began. */
  #woken = false;

  constructor(state: State, env: Env) {
    this.#state = state;
    this.#env = env;
    const { sql } = state.storage;
    sql.exec(
      "create table if not exists texts (name text not null, part integer not null, bytes blob not null, primary key (name, part))",
    );
    // What a container starts from: the snapshot of one where this script was run. A starter from before `made` was kept
    // has a table `snapshot`: with none here, another is made.
    sql.exec(
      "create table if not exists snapshots (id text not null, script text not null, made integer not null, used integer not null)",
    );
    // Known only to the object before this one, which was put away.
    if (state.container?.running) void state.container.setInactivityTimeout(IDLE_MS).catch(() => {});
  }

  get #container(): Container {
    const { container } = this.#state;
    if (container === undefined) throw new Error("the starter was given no container");
    return container;
  }

  get sent(): string {
    return this.#env.SENT;
  }

  now(): number {
    return Date.now();
  }

  async wake(at: number): Promise<void> {
    this.#woken = true;
    await this.#state.storage.setAlarm(Math.max(at, this.now()));
  }

  /** The alarm rang: one step (`Starter.tick`). Cloudflare calls it again when it is cut short, six times at most. */
  async rang(step: () => Promise<void>): Promise<void> {
    const { storage } = this.#state;
    await storage.setAlarm(this.now() + CUT_MS);
    this.#woken = false;
    await step();
    if (!this.#woken) await storage.deleteAlarm();
  }

  async read(name: string): Promise<string | undefined> {
    const rows = this.#state.storage.sql.exec("select bytes from texts where name = ? order by part", name).toArray();
    if (rows.length === 0) return undefined;
    const text = new TextDecoder();
    return rows.map(({ bytes }) => text.decode(bytes as ArrayBuffer, { stream: true })).join("") + text.decode();
  }

  async write(name: string, text: string): Promise<void> {
    const bytes = new TextEncoder().encode(text);
    const { sql } = this.#state.storage;
    this.#state.storage.transactionSync(() => {
      sql.exec("delete from texts where name = ?", name);
      for (let part = 0; part === 0 || part * PART < bytes.length; part++)
        sql.exec("insert into texts values (?, ?, ?)", name, part, bytes.slice(part * PART, (part + 1) * PART).buffer);
    });
    await this.#state.storage.sync();
  }

  async removeBut(names: readonly string[]): Promise<void> {
    const { sql } = this.#state.storage;
    sql.exec("delete from texts where name not in (select value from json_each(?))", JSON.stringify(names));
  }

  async stop(): Promise<void> {
    if (this.#container.running) await this.#container.destroy();
  }

  async prepare(version: string): Promise<void> {
    const script = installScript(version, this.#env);
    // One that was cut short may have left its container, also once its snapshot was kept.
    await this.stop();
    const last = this.#snapshot(script);
    if (last !== undefined && this.now() - last.made < RENEW_MS) return;
    try {
      await this.#install(version, script);
    } catch (error) {
      // A standby can start from the one there is all the same: tried again the next time that this is asked.
      if (last === undefined) throw error;
    }
  }

  /** Makes a snapshot of a container where this script was run: the one that is started from, from now on. */
  async #install(version: string, script: string): Promise<void> {
    try {
      // With no key in it: what is installed is others' code, and a snapshot is kept.
      await this.#begin({ image: IMAGE }, INSTALL_SIZE, ["sleep", "infinity"], {});
      await this.#ask(["sh", "-c", script], "", INSTALL_MS);
      const { id } = await this.#container.snapshotContainer({ name: `towerline-${version}` });
      this.#state.storage.transactionSync(() => {
        this.#forget();
        const now = this.now();
        this.#state.storage.sql.exec("insert into snapshots values (?, ?, ?, ?)", id, script, now, now);
      });
    } catch (error) {
      throw new Error(`Towerline ${version} couldn't be installed in a container: ${(error as Error).message}`);
    } finally {
      await this.stop();
    }
  }

  /** GitHub's token alone: a provider's key is tried by the first job that needs it. */
  tries(repositories: readonly string[]): Promise<Tried> {
    const its = repositories.filter((repo) => githubRepo(repo) !== undefined);
    return tryToken(httpApi(this.#env.GH_TOKEN ?? ""), its, this.#env.STARTS !== undefined);
  }

  async start(version: string): Promise<void> {
    const script = installScript(version, this.#env);
    await this.stop();
    // However old: a standby that is needed doesn't wait for a newer one.
    if (this.#snapshot(script) === undefined) await this.#install(version, script);
    const { id } = this.#snapshot(script) as { id: string };
    const keys = KEYS.flatMap((name) => (this.#env[name] === undefined ? [] : [[name, this.#env[name] as string]]));
    try {
      await this.#begin({ containerSnapshot: { id } }, SIZE, ENTRYPOINT, Object.fromEntries(keys));
    } catch (error) {
      // It may be gone, which nothing else says: the next one is made anew.
      this.#forget();
      throw error;
    }
    this.#state.storage.sql.exec("update snapshots set used = ?", this.now());
  }

  async run(args: readonly string[], input: string, ms: number): Promise<string> {
    return this.#ask(["towerline", ...args], input, ms);
  }

  async serve(): Promise<void> {
    await this.#ask(["touch", FILLED], "", ASK_MS);
  }

  /** The snapshot of a container where this script was run, when there is one that lives for a while still. */
  #snapshot(script: string): { id: string; made: number } | undefined {
    const [last] = this.#state.storage.sql.exec("select id, script, made, used from snapshots").toArray();
    const isGood = last?.script === script && this.now() - (last.used as number) < SNAPSHOT_MS;
    return isGood ? { id: last.id as string, made: last.made as number } : undefined;
  }

  #forget(): void {
    this.#state.storage.sql.exec("delete from snapshots");
  }

  /** Starts a container, and waits until it takes a command. */
  async #begin(
    from: { image: string } | { containerSnapshot: { id: string } },
    instance: string,
    entrypoint: string[],
    keys: Record<string, string>,
  ): Promise<void> {
    const container = this.#container;
    container.start({ ...from, instance, entrypoint, env: { ...HOME, ...keys }, enableInternet: true });
    await container.setInactivityTimeout(IDLE_MS);
    for (const until = this.now() + READY_MS; ; ) {
      try {
        await this.#ask(["true"], "", ASK_MS);
        return;
      } catch (error) {
        if (!container.running || this.now() > until)
          throw new Error(`the container didn't start: ${(error as Error).message}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  /** Runs a program in the container: what it wrote. */
  async #ask(command: string[], input: string, ms: number): Promise<string> {
    const what = command.slice(0, 3).join(" ").split("\n")[0];
    const stopping = new AbortController();
    const late = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      late.reject(new Error(`\`${what}\` took more than ${ms / 1000} s`));
      stopping.abort();
    }, ms);
    const its = { env: HOME, signal: stopping.signal };
    const stdin = input === "" ? {} : { stdin: new Response(input).body as ReadableStream };
    const program = this.#container.exec(command, { ...its, ...stdin }).then((one) => one.output());
    const { exitCode, stdout, stderr } = await Promise.race([program, late.promise]).finally(() => clearTimeout(timer));
    const text = (bytes: ArrayBuffer) => new TextDecoder().decode(bytes);
    if (exitCode === 0) return text(stdout);
    throw new Error(whyOf(text(stderr)) || `\`${what}\` ended with ${exitCode}`);
  }
}

/** Why a program failed, of all that it wrote: the last line, but for npm, whose last is where its log is. */
function whyOf(wrote: string): string | undefined {
  const lines = wrote.trim().split("\n");
  const npm = "npm error ";
  // Its first are codes, of a word or two.
  const its = lines.find((line) => line.startsWith(npm) && line.split(" ").length > 6);
  return its?.slice(npm.length) ?? lines.at(-1);
}

/** What each program there is given: Cloudflare gives one that is run in a container only `PATH`. */
const HOME = { HOME: "/root", TOWERLINE_NOTIFY: "0" };
