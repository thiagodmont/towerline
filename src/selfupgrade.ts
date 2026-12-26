import {
  accessSync,
  chmodSync,
  copyFileSync,
  existsSync,
  constants as fs,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { copyFile, open } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isBefore, type Upgrade } from "./machines.ts";
import type { Paths } from "./paths.ts";
import { identity, releaseUrl } from "./program.ts";
import type { System } from "./system.ts";
import { VERSION } from "./version.ts";

/*
 * A runner that upgrades itself to its router's version (docs/plan/machines.md › A runner that upgrades itself): only
 * where its user turned it on. The release is downloaded and checked aside, and takes the place of the agent's program
 * once nothing runs here. The agent then sees that its program changed, and restarts into it as after any upgrade.
 */

/** The kinds of machine a release has a program for (`scripts/release.ts`). */
const KINDS: readonly string[] = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"];

/** A released version: three numbers. What a router says is never more than that: no address, no file. */
const RELEASED = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;

/** An archive is about 80 MB. One that is much more isn't one of ours, and mustn't fill the disk. */
const MOST_BYTES = 400 * 1024 ** 2;
/** `checksums.txt` has a line for each kind of machine. */
const MOST_SUMS_BYTES = 64 * 1024;
/** How long a download may take: a slow network has it in minutes. */
const DOWNLOAD_MS = 30 * 60_000;
/** How long the new program has to answer: macOS checks one on its first start. */
const ANSWER_MS = 60_000;
/** How long after a failure it tries again: twice as long each time, 6 hours at most. */
const RETRY_MS = 10 * 60_000;
const MOST_RETRY_MS = 6 * 60 * 60_000;

/**
 * Why the program at `path` can't be replaced by the agent itself, or nothing when it can: it is an installer's, which
 * would no longer know what it has, or one this user can't write.
 */
export function notReplaceable(path: string, uid = process.getuid?.()): string | undefined {
  let real: string;
  let owner: number;
  try {
    real = realpathSync(path);
    owner = statSync(real).uid;
  } catch (error) {
    return `its program can't be read: ${(error as { code?: string }).code}`;
  }
  if (real.includes("/Cellar/")) return "Homebrew installed it: run `brew upgrade towerline` there";
  if (real.includes("/node_modules/")) return "npm installed it: run `npm install -g towerline` there";
  if (owner !== uid) return "its program is another user's, who has to upgrade it";
  try {
    accessSync(dirname(real), fs.W_OK);
  } catch {
    return "the folder its program is in can't be written to";
  }
  return undefined;
}

export interface UpgraderOptions {
  /** The program the agent is started again with (`selfCommand`), or a link to it. */
  program: string;
  paths: Paths;
  env: Readonly<Record<string, string | undefined>>;
  exec: System["exec"];
  /** Whether nothing runs or waits here: a job's steps start this program again, and must find the same one. */
  idle: () => boolean;
  /** Hears that what it says of itself (`state`) changed. */
  changed: () => void;
  say: (line: string) => void;
  own?: string;
  kind?: string;
  fetch?: (url: string, how: { signal: AbortSignal; tls: { rejectUnauthorized: true } }) => Promise<Response>;
  retryMs?: number;
}

/** Has the agent's program replaced by its router's version. */
export class Upgrader {
  readonly #options: Required<Omit<UpgraderOptions, "retryMs">>;
  readonly #retryMs: number;
  readonly #over = new AbortController();
  #wanted: string | undefined;
  #state: Upgrade | undefined;
  #working: Promise<void> | undefined;
  /** A release that is downloaded and checked, waiting for a moment when nothing runs. */
  #ready: { version: string; dir: string } | undefined;
  /** Its program was replaced: the agent restarts into the new one, and nothing goes over that. */
  #placed = false;
  /** The program as the agent started: one that its user put there since isn't written over. */
  readonly #program: string | undefined;
  /** When it last began to download: another version doesn't have it do so at each look. */
  #began = 0;
  /** What its last tries came to, for one version: kept while the router is away. */
  #failed: { version: string; why: string; times: number; again: number } | undefined;

  constructor({ retryMs = RETRY_MS, ...options }: UpgraderOptions) {
    this.#options = {
      own: VERSION,
      kind: `${process.platform}-${process.arch}`,
      fetch,
      ...options,
    };
    this.#retryMs = retryMs;
    this.#program = identity(options.program);
    this.#clear();
  }

  /** What it does about its version now: nothing while it needn't, or its user didn't turn it on. */
  get state(): Upgrade | undefined {
    return this.#state;
  }

  /**
   * Goes to the version its router has, when that is a release after its own: looked at every now and then, with nothing
   * for a machine that isn't to upgrade itself, or isn't connected. Never back to an older one, whatever it is told.
   */
  look(version: string | undefined): void {
    const to =
      version !== undefined && RELEASED.test(version) && isBefore(this.#options.own, version) ? version : undefined;
    if (to !== undefined && this.#failed?.version !== to) this.#failed = undefined;
    this.#wanted = to;
    this.#set(to === undefined ? undefined : { to, ...(this.#failed === undefined ? {} : { why: this.#failed.why }) });
    if (to === undefined || this.#working !== undefined || this.#placed) return;
    if (Date.now() < (this.#failed?.again ?? 0)) return;
    if (this.#ready?.version !== to && Date.now() < this.#began + this.#retryMs) return;
    this.#working = this.#go(to)
      .catch((error: Error) => this.#couldnt(to, error.message))
      .finally(() => {
        this.#working = undefined;
      });
  }

  /** Leaves what is in the folder there when it isn't its agent's any more (`mine`): another's download may be. */
  async stop(mine: () => boolean = () => true): Promise<void> {
    this.#over.abort();
    await this.#working;
    if (mine()) this.#clear();
  }

  #set(state: Upgrade | undefined): void {
    if (state?.to === this.#state?.to && state?.why === this.#state?.why) return;
    this.#state = state;
    this.#options.changed();
  }

  #couldnt(to: string, why: string): void {
    if (this.#over.signal.aborted) return;
    this.#clear();
    const { times = 0, why: before } = this.#failed ?? {};
    const again = Date.now() + Math.min(this.#retryMs * 2 ** times, MOST_RETRY_MS);
    this.#failed = { version: to, why, times: times + 1, again };
    if (before !== why) this.#options.say(`couldn't upgrade itself to ${to}: ${why}; it tries again`);
    if (this.#wanted === to) this.#set({ to, why });
  }

  async #go(to: string): Promise<void> {
    const { program, idle, say } = this.#options;
    const why = notReplaceable(program) ?? this.#changed();
    if (why !== undefined) throw new Error(why);
    if (this.#ready?.version !== to) {
      this.#clear();
      this.#began = Date.now();
      if (this.#failed === undefined) say(`its router has Towerline ${to}: downloading it`);
      this.#ready = { version: to, dir: await this.#release(to) };
      // Whatever kept it from it before is over: it waits for what runs here, at most.
      this.#failed = undefined;
      if (this.#wanted === to) this.#set({ to });
    }
    if (!idle()) return;
    const real = realpathSync(program);
    const { dir } = this.#ready;
    // What comes with it (on a Mac: the menu bar's helper, the launcher), when it is there beside it; itself last.
    const names = readdirSync(dir).filter(
      (name) => /^towerline-[a-z]+$/.test(name) && existsSync(join(dirname(real), name)),
    );
    const files = [
      ...names.map((name) => ({ from: join(dir, name), to: join(dirname(real), name) })),
      { from: join(dir, "towerline"), to: real },
    ];
    const id = crypto.randomUUID();
    const beside = (path: string) => `${path}.new-${id}`;
    this.#clearBeside(real);
    try {
      // Whole and on the disk, beside those they replace: a full disk or a crash leaves those as they were. A file of
      // its own each, never what a link there leads to.
      for (const file of files) {
        await copyFile(file.from, beside(file.to), fs.COPYFILE_FICLONE | fs.COPYFILE_EXCL);
        chmodSync(beside(file.to), (statSync(file.to).mode & 0o777) | 0o700);
        const written = await open(beside(file.to), "r");
        await written.sync().finally(() => written.close());
      }
      // Something may have started meanwhile: later, then. From here to the end nothing else is heard.
      if (this.#wanted !== to || this.#over.signal.aborted || !idle()) return;
      const changed = this.#changed();
      if (changed !== undefined) throw new Error(changed);
      this.#keepOld(real);
      for (const file of files) renameSync(beside(file.to), file.to);
    } finally {
      for (const file of files) rmSync(beside(file.to), { force: true });
    }
    this.#placed = true;
    this.#clear();
    say(`upgraded itself to ${to}, its router's version`);
  }

  /** Why its program isn't the one the agent runs: its user upgraded it by hand, to a version that may be newer. */
  #changed(): string | undefined {
    if (identity(this.#options.program) === this.#program) return undefined;
    return "its program was replaced since the agent started, which restarts into that one";
  }

  /** Deletes what one that was killed left beside the program. */
  #clearBeside(real: string): void {
    for (const name of readdirSync(dirname(real))) {
      if (name.startsWith("towerline") && /\.new-[0-9a-f-]{36}$/.test(name)) {
        rmSync(join(dirname(real), name), { force: true });
      }
    }
  }

  /** Keeps the program that is replaced, the last one alone, for its user to put back. */
  #keepOld(real: string): void {
    const { paths, own } = this.#options;
    for (const name of readdirSync(paths.upgrades)) {
      if (name.startsWith("towerline-")) rmSync(join(paths.upgrades, name), { force: true });
    }
    copyFileSync(real, join(paths.upgrades, `towerline-${own}`), fs.COPYFILE_FICLONE);
  }

  /** Deletes what was downloaded and isn't used: by an agent that was killed, too. What can't be costs the agent nothing. */
  #clear(): void {
    this.#ready = undefined;
    const { upgrades } = this.#options.paths;
    try {
      if (!existsSync(upgrades)) return;
      for (const name of readdirSync(upgrades)) {
        if (name.startsWith("new-")) rmSync(join(upgrades, name), { recursive: true, force: true });
      }
    } catch (error) {
      this.#options.say(`what it downloaded can't be deleted: ${(error as Error).message}`);
    }
  }

  /** Downloads a release, and checks it: the folder with what is in it. */
  async #release(version: string): Promise<string> {
    const { paths, env, exec, kind } = this.#options;
    if (!KINDS.includes(kind)) throw new Error(`Towerline has no release for ${kind}`);
    const signal = AbortSignal.any([this.#over.signal, AbortSignal.timeout(DOWNLOAD_MS)]);
    const name = `towerline-${version}-${kind}.tar.gz`;
    let sums = "";
    const words = new TextDecoder();
    for await (const part of partsOf(await this.#get(version, "checksums.txt", signal), MOST_SUMS_BYTES))
      sums += words.decode(part, { stream: true });
    const sum = sums.split("\n").flatMap((line) => {
      const [, its, file] = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line) ?? [];
      return file === name ? [its as string] : [];
    })[0];
    if (sum === undefined) throw new Error(`the release ${version} has no checksum for ${kind}`);
    const work = join(paths.upgrades, `new-${crypto.randomUUID()}`);
    const dir = join(work, "files");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const archive = join(work, basename(name));
    const is = await this.#download(await this.#get(version, name, signal), archive);
    if (is !== sum) throw new Error(`what was downloaded isn't the release ${version}: its checksum is another`);
    const run = async (command: string[], ms = ANSWER_MS) => {
      const within = AbortSignal.any([this.#over.signal, AbortSignal.timeout(ms)]);
      return exec(command, { env: { ...env, TOWERLINE_HOME: paths.dir }, cwd: paths.dir, signal: within });
    };
    const opened = await run(["tar", "-xozf", archive, "-C", dir], DOWNLOAD_MS);
    if (opened.code !== 0) throw new Error(`the release ${version} can't be opened: ${lastLine(opened.err)}`);
    rmSync(archive);
    const next = join(dir, "towerline");
    const said = await run([next, "--version"]).catch(() => undefined);
    if (said?.code !== 0 || said.out.trim() !== version) throw new Error(`the release ${version} doesn't run here`);
    // It reads this machine's settings, or it wouldn't start with them.
    const reads = await run([next, "config", "--json"]);
    if (reads.code !== 0)
      throw new Error(`${version} can't start with this machine's settings: ${lastLine(reads.err)}`);
    return dir;
  }

  async #get(version: string, file: string, signal: AbortSignal): Promise<Response> {
    const res = await this.#options.fetch(releaseUrl(version, file), {
      signal,
      // The checksums come from there too: whose answer it is counts, whatever NODE_TLS_REJECT_UNAUTHORIZED says.
      tls: { rejectUnauthorized: true },
    });
    if (res.status === 404) throw new Error(`there is no release ${version} with ${file}`);
    if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${file}`);
    return res;
  }

  /** Writes what an answer brings to `path`, as it comes: its SHA-256. */
  async #download(res: Response, path: string): Promise<string> {
    const hash = new Bun.CryptoHasher("sha256");
    const file = Bun.file(path).writer();
    try {
      for await (const part of partsOf(res, MOST_BYTES)) {
        hash.update(part);
        file.write(part);
        await file.flush();
      }
    } finally {
      await file.end();
    }
    return hash.digest("hex");
  }
}

/** What an answer brings, as it comes: `most` bytes at most. */
async function* partsOf(res: Response, most: number): AsyncGenerator<Uint8Array> {
  let bytes = 0;
  for await (const part of res.body ?? []) {
    bytes += part.byteLength;
    if (bytes > most) throw new Error("what was downloaded is too large to be a release");
    yield part;
  }
}

function lastLine(text: string): string {
  return text.trim().split("\n").at(-1) || "it said nothing";
}
