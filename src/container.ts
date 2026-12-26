import type { Database } from "bun:sqlite";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { totalmem } from "node:os";
import { dirname, join, posix } from "node:path";
import { type Git, gitWith, lock, NO_LOG } from "./checkout.ts";
import type { Io } from "./cli.ts";
import { morePath, repoUrl } from "./codehost.ts";
import { type Engine, type EngineSystem, engineHere, type Image } from "./engines.ts";
import { copyPack, removeTree } from "./files.ts";
import { folder, paths } from "./paths.ts";
import { linuxProgram } from "./program.ts";
import { isStepsResult, type StepsResult } from "./remote.ts";
import { CONTAINER_VAR, type Container, isContainer, LOCAL, TARGET_VAR } from "./routing.ts";
import { realSystem, type System } from "./system.ts";

/*
 * A job in a container of its own (docs/plan/containers.md › In a container): made for it, given the job's folder and
 * Towerline's program and nothing else of this machine, and removed with all it had, however the job ended.
 */

/** What `towerline contain` runs, in a file. */
export interface ContainSpec {
  container: Container;
  /** The job's share of this machine: its weight, of the slots there are. */
  share: number;
  /** A folder that has its commit checked out already; without one, it is made from the repository it is run in. */
  folder?: string;
  /** What `towerline steps` runs there, without its result's path. */
  steps: Record<string, unknown>;
  /** Where to write how its steps ended. */
  result: string;
  /** Where to put the files they keep, packed (`Pack`): without it, they keep none. */
  files?: string;
}

/** Towerline's own exit code when it couldn't run a job (`RUN_EXIT.failed`). */
const FAILED = 125;
/** Where a container sees its job, what its run gives it, and Towerline. */
const INSIDE = { job: "/towerline/job", run: "/towerline/run", bin: "/towerline/bin" } as const;
/** The largest result a job may give: its outputs, and what is around them. */
const MOST_RESULT = 2 * 1024 * 1024;
/** How long a job asked to stop has before its container is removed: less than its run has (10 s). */
const GRACE_MS = 5_000;
/** How long a job that ends waits for its image, when another has it. */
const BUSY_MS = 1_000;
/** How long a folder may have no lock: its run is making it. */
const NEW_MS = 60_000;
const IMAGES = "images";

/** What one container's folder says of it, for whoever has to clear it. */
interface Kept {
  image: string;
  /** The folder's own number on the disk: in a copy of Towerline's folder it has another. None from before 0.30.0. */
  inode?: string;
}

export interface ContainOptions {
  engine?: Engine | string;
  memory?: number;
  graceMs?: number;
  program?: typeof linuxProgram;
  tidy?: typeof tidy;
}

/** Why a job can't have a container on this machine now, or nothing when it can. */
export async function noContainers(sys: EngineSystem): Promise<string | undefined> {
  const engine = engineHere(sys);
  return typeof engine === "string" ? engine : engine.unavailable();
}

/**
 * `towerline contain <spec>`: runs a job's steps in a container of its own, for the commit of the repository it is run
 * in (and the changes of its working tree), and exits as they do. Not for people to run.
 */
export async function contain(
  args: readonly string[],
  io: Io,
  sys: System,
  {
    engine = engineHere(sys),
    memory = totalmem(),
    graceMs = GRACE_MS,
    program = linuxProgram,
    tidy: remove = tidy,
  }: ContainOptions = {},
): Promise<number> {
  const say = (line: string) => io.err(`towerline: ${line}\n`);
  let spec: ContainSpec;
  try {
    spec = JSON.parse(readFileSync(args[0] ?? "", "utf8")) as ContainSpec;
  } catch (error) {
    io.err(`towerline contain: usage: towerline contain <spec> (towerline run runs it): ${(error as Error).message}\n`);
    return 2;
  }
  // On a runner it is its router's word: no option may come to the engine as an image's name.
  if (!isContainer(spec.container)) {
    say("it needs a container, and what it asks for is none");
    return FAILED;
  }
  const why = typeof engine === "string" ? engine : await engine.unavailable();
  if (typeof engine === "string" || why !== undefined) {
    say(`it needs a container, and this machine can't make one: ${why}`);
    return FAILED;
  }
  const dir = folder(sys.env, sys.platform, sys.home);
  const { image, network } = spec.container;
  const stopping = new AbortController();
  const off = sys.onSignal(() => stopping.abort());
  let own: Own | undefined;
  try {
    await sweep(dir, engine, say, remove);
    own = Own.make(dir, { image });
    const { name } = own;
    const work = spec.folder ?? join(own.folder, "job");
    if (spec.folder === undefined) await checkOutInto(work, sys, say);
    const run = join(own.folder, "run");
    mkdirSync(join(run, "home"), { recursive: true, mode: 0o700 });
    const steps = {
      ...spec.steps,
      result: `${INSIDE.run}/result.json`,
      ...(spec.files === undefined ? {} : { files: `${INSIDE.run}/files` }),
    };
    writeFileSync(join(run, "steps.json"), JSON.stringify(steps), { mode: 0o600 });
    const bin = join(own.folder, "bin");
    mkdirSync(bin, { mode: 0o700 });
    await program(sys, dir, join(bin, "towerline"), stopping.signal);
    chmodSync(join(bin, "towerline"), 0o755);
    if (!stopping.signal.aborted) {
      const volume = (await own.images.hold(image, engine, sys, say, stopping.signal))?.volumes.find(isOurs);
      // Docker would make its folders in the job's as root, and this user couldn't delete them.
      if (volume !== undefined) throw new Error(`its image has a volume in Towerline's own folder: ${volume}`);
    }
    const size = sized(spec, sys.cores, memory);
    if (network !== false && !stopping.signal.aborted) await engine.addNetwork(name);
    if (stopping.signal.aborted) return stopped();
    say(
      `in a container of ${image} (${engine.called}): ${size.cpus} ${size.cpus === 1 ? "CPU" : "CPUs"}, ${size.memory} MB${network === false ? ", no network" : ""}`,
    );
    const command = await engine.run({
      name,
      image,
      ...(network === false ? {} : { network: name }),
      ...size,
      mounts: [
        { from: work, to: INSIDE.job },
        { from: run, to: INSIDE.run },
        { from: bin, to: INSIDE.bin, readOnly: true },
      ],
      // Nothing of this machine's own environment.
      env: { HOME: `${INSIDE.run}/home`, [CONTAINER_VAR]: "1", [TARGET_VAR]: sys.env[TARGET_VAR] || LOCAL },
      workdir: INSIDE.job,
      command: [`${INSIDE.bin}/towerline`, "steps", `${INSIDE.run}/steps.json`],
    });
    const code = await runToEnd(command, sys, stopping.signal, graceMs, () => engine.remove(name));
    const result = resultOf(join(run, "result.json"));
    if (result !== undefined) writeFileSync(spec.result, JSON.stringify(result), { mode: 0o600 });
    // Those of a job stopped at a limit too: whoever runs it says whether they are kept.
    if (spec.files !== undefined && lstatSync(join(run, "files"), { throwIfNoEntry: false }) !== undefined) {
      await copyPack(join(run, "files"), spec.files).catch((error: Error) => {
        say(`the files its steps named couldn't be kept: ${error.message}`);
      });
    }
    if (stopping.signal.aborted) return stopped();
    if (result !== undefined) return code ?? FAILED;
    say(
      "it didn't say how its steps ended: its image may lack what Towerline needs (glibc, as Debian and Ubuntu have; not Alpine), or it ran out of memory",
    );
    return code || FAILED;
  } catch (error) {
    if (stopping.signal.aborted) return stopped();
    say(`it couldn't run in a container: ${(error as Error).message}`);
    return FAILED;
  } finally {
    // Its signals are heard still: one that comes now stops nothing of this.
    const left = await own?.clear(engine, remove);
    if (left !== undefined) say(left.why);
    off();
  }
}

/** Whether a path in a container is where Towerline puts the job, its run or itself. */
function isOurs(path: string): boolean {
  return `${posix.resolve("/", path)}/`.startsWith("/towerline/");
}

/** The exit code of a job that was stopped, as a command stopped by SIGTERM has. */
function stopped(): number {
  return 128 + 15;
}

/** Runs the engine's command to its end; asked to stop, its container has `graceMs`, then is removed. */
async function runToEnd(
  command: readonly string[],
  sys: System,
  signal: AbortSignal,
  graceMs: number,
  remove: () => Promise<unknown>,
): Promise<number | null> {
  const child = sys.spawn(command, sys.env, sys.cwd);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    child.kill("SIGTERM");
    timer = setTimeout(() => void remove().catch(() => {}), graceMs);
  };
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  try {
    return (await child.exited).code;
  } finally {
    signal.removeEventListener("abort", stop);
    clearTimeout(timer);
  }
}

/** What a job's container may use: what its settings say, else its share of the machine; never more than there is. */
export function sized(
  { container, share }: Pick<ContainSpec, "container" | "share">,
  cores: number,
  memory: number,
): { cpus: number; memory: number } {
  const total = Math.floor(memory / 1024 ** 2);
  const part = Math.min(1, share);
  return {
    cpus: Math.min(cores, container.cpus ?? Math.max(1, Math.floor(cores * part))),
    memory: Math.min(total, container.memory ?? Math.max(512, Math.floor(total * part))),
  };
}

/** How a job's steps ended, from a file the job could write as it liked: a plain one, not too large, or nothing. */
export function resultOf(path: string): StepsResult | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const { size } = fstatSync(fd);
    if (!fstatSync(fd).isFile() || size > MOST_RESULT) return undefined;
    const said: unknown = JSON.parse(readFileSync(fd, "utf8"));
    return isStepsResult(said) ? { result: said.result, outputs: said.outputs } : undefined;
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/**
 * Makes a repository of its own in `into`, with the commit `sys.cwd` is at, its history and the branches of its remote,
 * and the files of its working tree as they are, changes and new files too (but for those git ignores). Nothing is
 * shared with the repository it is from, whose files a container must never reach: no link, and no path to it. A
 * repository in a folder of it (a submodule) is said, and its folder is empty, as in any clone.
 */
async function checkOutInto(into: string, sys: System, say: (line: string) => void): Promise<void> {
  const run = gitWith(sys.env);
  const git: Git = (args, cwd) => run([...NO_LOG, ...args], cwd);
  const from = await said(git, ["rev-parse", "--show-toplevel"], sys.cwd);
  await said(git, ["init", "-q", into], sys.cwd);
  const url = await git(["remote", "get-url", "origin"], from);
  if (url.code === 0) await said(git, ["remote", "add", "origin", repoUrl(url.out)], into);
  const branches = "+refs/remotes/origin/*:refs/remotes/origin/*";
  await said(
    git,
    [
      ...["fetch", "-q", "--no-tags", "--update-shallow", "--end-of-options", from],
      ...["+HEAD:refs/towerline/job", branches],
    ],
    into,
  );
  // The path it came from.
  rmSync(join(into, ".git", "FETCH_HEAD"), { force: true });
  await said(git, ["update-ref", "--no-deref", "HEAD", "refs/towerline/job"], into);
  await said(git, ["update-ref", "-d", "refs/towerline/job"], into);
  await said(git, ["read-tree", "HEAD"], into);
  // What only that repository ignores is ignored here too.
  const exclude = await said(git, ["rev-parse", "--git-path", "info/exclude"], from);
  const ignored = join(exclude.startsWith("/") ? "" : from, exclude);
  if (existsSync(ignored)) {
    mkdirSync(join(into, ".git", "info"), { recursive: true });
    copyFileSync(ignored, join(into, ".git", "info", "exclude"));
  }
  await said(git, [`--git-dir=${join(into, ".git")}`, `--work-tree=${from}`, "add", "--all"], from);
  await said(git, ["checkout-index", "--all", "--force", "-u"], into);
  const inside = (await said(git, ["ls-files", "--stage"], into))
    .split("\n")
    .flatMap((line) => /^160000 .*\t(.*)$/.exec(line)?.[1] ?? []);
  if (inside.length > 0) say(`not in the container: the files of ${inside.join(", ")}, a repository of its own`);
}

/** What git said, or an error with why it failed. */
async function said(git: Git, args: readonly string[], cwd: string): Promise<string> {
  const { code, out, err } = await git(args, cwd);
  if (code !== 0)
    throw new Error(`couldn't check its commit out: ${err.split("\n").at(-1) || `git ended with ${code}`}`);
  return out;
}

/** One container's folder: held by its run's lock, which the system lets go when the run ends, however it ends. */
class Own {
  private constructor(
    readonly name: string,
    readonly folder: string,
    readonly images: Images,
    private readonly held: Database,
  ) {}

  static make(dir: string, kept: Kept): Own {
    const all = paths(dir).containers;
    const id = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
    const at = join(all, id);
    mkdirSync(at, { recursive: true, mode: 0o700 });
    // No one else knows its name yet.
    const held = lock(join(at, "lock")) as Database;
    writeWhole(join(at, "kept.json"), JSON.stringify({ ...kept, inode: inodeOf(at) } satisfies Kept));
    return new Own(`towerline-${id}`, at, new Images(all), held);
  }

  /** The folder of a run that ended without clearing it, or nothing when its run goes on. */
  static left(all: string, id: string): (Own & { kept: Kept | undefined }) | undefined {
    const at = join(all, id);
    try {
      if (!existsSync(join(at, "lock")) && Date.now() - statSync(at).mtimeMs < NEW_MS) return undefined;
      const held = lock(join(at, "lock"));
      if (held === undefined) return undefined;
      return Object.assign(new Own(`towerline-${id}`, at, new Images(all), held), { kept: keptIn(at) });
    } catch {
      // Cleared meanwhile, by another.
      return undefined;
    }
  }

  /**
   * Removes the container and all it had: what is left of it, or nothing. Its folder stays until then, for the next to
   * try, whole while its container may still write in it; but for what another user has in it, which no try would delete:
   * that is set aside, and said once. It never throws: what one job left stops no other. Of a copy, the folder alone:
   * the container is of the one it was copied from, whose job may run in it.
   */
  async clear(engine: Engine, remove: typeof tidy): Promise<Left | undefined> {
    const again = (what: string): Left => ({ why: `${what}: Towerline tries again` });
    try {
      const kept = keptIn(this.folder);
      const copied = kept?.inode !== undefined && kept.inode !== inodeOf(this.folder);
      if (!copied && !(await engine.remove(this.name).catch(() => false))) {
        return again(`its container ${this.name} isn't removed yet`);
      }
      const image = copied ? undefined : kept?.image;
      const mark = join(this.folder, "kept.json");
      const why =
        image && (await this.images.letGo(image, engine, () => rmSync(mark)).catch((error: Error) => error.message));
      const theirs = ["job", "run", "bin"].filter((name) => !remove(join(this.folder, name)));
      if (why) return again(`its image ${image} isn't deleted yet (${why})`);
      if (theirs.length === 0) {
        removeTree(this.folder);
        return undefined;
      }
      const aside = `${this.folder}.left`;
      renameSync(this.folder, aside);
      const quoted = `'${aside.replaceAll("'", "'\\''")}'`;
      return {
        why: `its image made folders here as another user, which Towerline can't delete: \`sudo rm -r ${quoted}\` does`,
        aside: true,
      };
    } catch (error) {
      return again(`what it left in ${this.folder} isn't deleted yet (${(error as Error).message})`);
    } finally {
      this.held.close();
    }
  }
}

/** What is left of a job's container, said to its user; `aside` when no one tries to delete it again. */
interface Left {
  why: string;
  aside?: true;
}

const inodeOf = (path: string): string => String(statSync(path, { bigint: true }).ino);

function keptIn(at: string): Kept | undefined {
  try {
    const { image, inode } = JSON.parse(readFileSync(join(at, "kept.json"), "utf8")) as Partial<Kept>;
    return typeof image === "string" ? { image, ...(typeof inode === "string" ? { inode } : {}) } : undefined;
  } catch {
    return undefined;
  }
}

/** What an image's file says: the id of what was downloaded, once it was. */
interface Mark {
  image: string;
  id?: string;
  /** The number on the disk of the folder it is in, as `Kept.inode`: a copy's says nothing (`markIn`). */
  inode?: string;
}

/**
 * The images Towerline downloaded: each has a file here (`Mark`) until it is deleted, once no job uses it. One that was
 * there already, by this name or another, has none, and stays. So does another the user downloaded by its name since: only
 * the image whose id the file has is deleted. The same one, downloaded by the user as a job uses it, can't be told apart.
 */
class Images {
  readonly #all: string;
  constructor(all: string) {
    this.#all = all;
  }

  #at(image: string): string {
    return join(this.#all, IMAGES, new Bun.CryptoHasher("sha256").update(image).digest("hex").slice(0, 16));
  }

  /** Does `what` alone among the runs of this machine that use an image. */
  async #alone<T>(image: string, what: (mark: string) => Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
    mkdirSync(join(this.#all, IMAGES), { recursive: true, mode: 0o700 });
    const at = this.#at(image);
    let held = lock(`${at}.lock`);
    while (held === undefined) {
      if (signal?.aborted) return undefined;
      await Bun.sleep(100);
      held = lock(`${at}.lock`);
    }
    try {
      return await what(`${at}.json`);
    } finally {
      held.close();
    }
  }

  /** Whether Towerline downloaded an image, by any name: two names of one are deleted one by one. */
  #downloaded(id: string): boolean {
    const at = join(this.#all, IMAGES);
    return readdirSync(at).some((name) => name.endsWith(".json") && markIn(join(at, name)).id === id);
  }

  /** Has an image there for a job, downloaded when it isn't; nothing when the job was stopped as it waited. */
  hold(
    image: string,
    engine: Engine,
    sys: System,
    say: (line: string) => void,
    signal: AbortSignal,
  ): Promise<Image | undefined> {
    return this.#alone(
      image,
      async (mark) => {
        const there = await engine.image(image);
        if (there !== undefined) return there;
        say(`downloading the image ${image}`);
        const before = await engine.imageIds();
        const inode = inodeOf(dirname(mark));
        writeWhole(mark, JSON.stringify({ image, inode } satisfies Mark));
        const quiet = openSync("/dev/null", "w");
        try {
          const child = sys.spawn(engine.pull(image), sys.env, sys.cwd, { stdout: quiet });
          const stop = () => child.kill("SIGTERM");
          if (signal.aborted) stop();
          signal.addEventListener("abort", stop, { once: true });
          const { code } = await child.exited;
          signal.removeEventListener("abort", stop);
          if (code !== 0) throw new Error(`its image ${image} couldn't be downloaded`);
        } finally {
          closeSync(quiet);
        }
        const got = await engine.image(image);
        if (got === undefined) throw new Error(`its image ${image} isn't there once downloaded`);
        if (before.has(got.id) && !this.#downloaded(got.id)) rmSync(mark, { force: true });
        else writeWhole(mark, JSON.stringify({ image, id: got.id, inode } satisfies Mark));
        return got;
      },
      signal,
    );
  }

  /**
   * A job is done with an image: deleted when Towerline downloaded it and no other job uses it. `done` says so in the
   * job's folder, once it is: a job killed before that is found by it. It isn't waited for long: whoever tries again
   * finds it as well.
   */
  async letGo(image: string, engine: Engine, done: () => void): Promise<void> {
    const alone = await this.#alone(
      image,
      async (mark) => {
        const users = idsIn(this.#all).filter((id) => keptIn(join(this.#all, id))?.image === image);
        if (existsSync(mark) && users.length <= 1) {
          const { id } = markIn(mark);
          if (id !== undefined && (await engine.image(image))?.id === id) await engine.removeImage(image);
          rmSync(mark, { force: true });
        }
        done();
        return true;
      },
      AbortSignal.timeout(BUSY_MS),
    );
    if (alone === undefined) throw new Error("another job is downloading it");
  }
}

/** What an image's file says: nothing in a copy of its folder, where the image is of the one it was copied from. */
function markIn(path: string): Partial<Mark> {
  try {
    const mark = JSON.parse(readFileSync(path, "utf8")) as Mark;
    return mark.inode === undefined || mark.inode === inodeOf(dirname(path)) ? mark : {};
  } catch {
    // Deleted meanwhile, with its image.
    return {};
  }
}

function idsIn(all: string): string[] {
  try {
    return readdirSync(all).filter((name) => /^[0-9a-f]{16}$/.test(name));
  } catch {
    return [];
  }
}

/** Whether this machine has containers of jobs, running or left: nothing to sweep without. */
export function hasContainers(dir: string): boolean {
  return idsIn(paths(dir).containers).length > 0;
}

/**
 * Removes the containers of runs that ended without doing it (killed, or a machine switched off), with their folders
 * and images. One whose run goes on is left alone, and so is one the engine can't remove now: it is tried again. Only
 * what is set aside for good is said.
 */
export async function sweep(
  dir: string,
  engine: Engine,
  say?: (line: string) => void,
  remove: typeof tidy = tidy,
): Promise<void> {
  const all = paths(dir).containers;
  for (const id of idsIn(all)) {
    const left = await Own.left(all, id)?.clear(engine, remove);
    if (left?.aside) say?.(`a job that ended before: ${left.why}`);
  }
}

/** How often an agent looks for what killed runs left. */
export const SWEEP_MS = 60_000;

/** What an engine needs of this machine, from an agent, whose `PATH` may be short. */
const fromAgent = (
  env: System["env"],
  { exec, platform, uid }: Pick<EngineSystem, "exec" | "platform" | "uid">,
): EngineSystem => ({ exec, platform, uid, env: { ...env, PATH: morePath(env.PATH) } });

/** `noContainers`, from an agent. */
export function noContainersHere(
  env: System["env"],
  sys: Pick<EngineSystem, "exec" | "platform" | "uid"> = realSystem(),
): Promise<string | undefined> {
  return noContainers(fromAgent(env, sys));
}

/** `sweep` with this machine's own engine, from an agent: when there is something to sweep, and an engine that runs. */
export async function sweepHere(
  dir: string,
  env: System["env"],
  sys: Pick<EngineSystem, "exec" | "platform" | "uid"> = realSystem(),
  say?: (line: string) => void,
): Promise<void> {
  if (!hasContainers(dir)) return;
  const engine = engineHere(fromAgent(env, sys));
  if (typeof engine === "string" || (await engine.unavailable()) !== undefined) return;
  await sweep(dir, engine, say);
}

/** Written whole, or not at all: a run may be killed as it writes. */
function writeWhole(path: string, text: string): void {
  writeFileSync(`${path}.tmp`, text, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

/** Deletes what a job's container had: false when what is left is another user's, an error for any other reason. */
function tidy(path: string): boolean {
  try {
    removeTree(path);
    return true;
  } catch (error) {
    if (notOurs(path)) return false;
    throw error;
  }
}

/** Whether another user has anything in a folder: Docker makes the folders of an image's volumes as root. */
export function notOurs(path: string, uid = process.getuid?.()): boolean {
  const its = lstatSync(path);
  if (its.uid !== uid) return true;
  return its.isDirectory() && readdirSync(path).some((name) => notOurs(join(path, name), uid));
}
