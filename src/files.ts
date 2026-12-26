import { constants, existsSync, readFileSync, rmSync, statfsSync } from "node:fs";
import { type FileHandle, lstat, mkdir, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { FILES_CAP, FILES_MAX_AGE_MS, goFirst, ownKept } from "./logs.ts";
import { bytes as sizeText } from "./size.ts";

/*
 * The files a job keeps (docs/plan/workflows.md › The files a job keeps): those its `upload-artifact` steps name,
 * packed into one file where they run, then kept from it in Towerline's folder, beside the logs.
 *
 * A pack is the files' bytes, an index, then the index's length and `MARK`. The index is JSON, a line for each value: how
 * many files were left out, then each file's path, where its bytes start and how many. It can say nothing but names and
 * bytes: no link, no owner, no permission. Whoever wrote it ran anyone's commit, so all of it is checked before anything
 * is written (`indexOf`).
 */

/** The most one job keeps: bytes, and files. */
export const JOB_FILES_CAP = 200 * 1024 ** 2;
export const MOST_FILES = 5_000;

/** The longest path of a file in a pack, in bytes, its longest part, and how deep it may be. */
const MOST_PATH = 512;
const MOST_PART = 255;
const MOST_DEEP = 32;
/** The longest line of an index: a path as long as it may be, each of its characters escaped, and its numbers. */
const MOST_LINE = 2 * MOST_PATH + 128;
/** The largest index. */
const MOST_INDEX = (MOST_FILES + 1) * (MOST_LINE + 1);
/** What a file or a folder takes on a disk is counted in these, whatever its bytes: many small ones take room too. */
const BLOCK = 4096;
/** The disk keeps at least this much free, as when a job starts (`MIN_FREE_BYTES`). */
const MIN_FREE = 1024 ** 3;
const MARK = "TLF1";
/** The index's length (4 bytes), then `MARK`. */
const END = 8;
const CHUNK = 1024 ** 2;

/** The largest file a pack may be. */
export const MOST_PACK = JOB_FILES_CAP + MOST_INDEX + END;

/** A file to keep: where it is, and its path among those kept. */
export interface Found {
  from: string;
  as: string;
  size: number;
}

/** How many files, and their bytes. */
export interface Count {
  files: number;
  bytes: number;
}

/** What is kept of a job, and how many of the files it named weren't. */
export interface Kept extends Count {
  left: number;
}

interface Entry {
  path: string;
  at: number;
  size: number;
}

/** Why a path can't be a kept file's, or nothing when it can: it is one inside its folder, on any disk. */
export function badPath(path: unknown): string | undefined {
  if (typeof path !== "string" || path === "") return "it has no name";
  if (!path.isWellFormed()) return "its name isn't text";
  if (/[\u0000-\u001f\u007f-\u009f]/.test(path)) return "its name has a control character";
  // They show a name as another: `report<U+202E>lmth.sh` reads as `reporths.html`.
  if (/[\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/.test(path))
    return "its name has a character that turns text around";
  if (Buffer.byteLength(path) > MOST_PATH) return `its path is over ${MOST_PATH} bytes`;
  const parts = path.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return "its path leads elsewhere";
  if (parts.length > MOST_DEEP) return `it is over ${MOST_DEEP} folders deep`;
  if (parts.some((part) => Buffer.byteLength(part) > MOST_PART)) return "its name is too long";
  return undefined;
}

/** The folders where version control programs keep a repository's own settings: run beside one, they do what it says. */
const REPOSITORIES = new Set([".git", ".hg", ".sl", ".jj", ".svn", ".bzr", ".pijul", "_darcs"]);

/** A path as the disk that tells the fewest apart sees it: a Mac's ignores case, and its older kind some characters. */
function folded(path: string): string {
  const seen = path.replace(/[\u200c\u200d\u206a-\u206f\ufeff]/g, "");
  return seen.normalize("NFD").toLowerCase().toUpperCase().toLowerCase().normalize("NFD");
}

/**
 * The names taken in a job's folder: two that are one on some disk are the same (`folded`), and a file's can't be a
 * folder's too. No repository is among them: its settings name commands, which `git status` in the folder, or a prompt
 * that asks git, would run as the user.
 */
class Names {
  readonly #taken = new Map<string, "file" | "folder">();
  folders = 0;

  /** Takes a file's path, or says why it can't be. */
  take(path: string): string | undefined {
    const parts = folded(path).split("/");
    const ways = parts.map((_, i) => parts.slice(0, i + 1).join("/"));
    if (parts.some((part) => REPOSITORIES.has(part)) || ways.some((way) => this.#isGit(way))) {
      return "a repository's own files aren't kept";
    }
    const file = ways.pop() as string;
    if (this.#taken.has(file) || ways.some((way) => this.#taken.get(way) === "file")) return "two files have one name";
    const made = ways.filter((way) => !this.#taken.has(way));
    if (this.folders + made.length > MOST_FILES) return `they are in over ${MOST_FILES} folders`;
    this.folders += made.length;
    for (const way of made) this.#taken.set(way, "folder");
    this.#taken.set(file, "file");
    return undefined;
  }

  /** Whether a name makes its folder one git takes for a repository, whatever it is called: a `HEAD` beside `objects`. */
  #isGit(way: string): boolean {
    const [, folder, name] = /^(.*\/)?([^/]*)$/.exec(way) as unknown as [string, string | undefined, string];
    const has = (other: string) => this.#taken.has(`${folder ?? ""}${other}`);
    if (name === "head") return has("objects") || has("commondir");
    return (name === "objects" || name === "commondir") && has("head");
  }
}

/** A job's pack as its steps write it: whole from the first, so a job stopped later still has the files of those before. */
export class Pack {
  #file: FileHandle;
  readonly #path: string;
  /** Each artifact's files, and how many of those it named were left out. */
  readonly #artifacts = new Map<string, { files: Entry[]; left: number }>();
  #end = 0;
  #broken: string | undefined;

  private constructor(file: FileHandle, path: string) {
    this.#file = file;
    this.#path = path;
  }

  static async create(path: string): Promise<Pack> {
    const pack = new Pack(await open(path, "wx+", 0o600), path);
    await pack.#finish();
    return pack;
  }

  has(artifact: string): boolean {
    return this.#artifacts.has(artifact);
  }

  /**
   * Adds an artifact's files, in place of those it had: the smallest first, so that one too large for the room there is
   * leaves out no other of them. Says how many it took, and how many it left out: too many, or too large in all; of a name
   * that can't be kept, or that is another's; a repository's own; or gone, or not to be read; or still to come when `signal` stopped it.
   */
  async add(artifact: string, found: readonly Found[], signal?: AbortSignal): Promise<{ took: Count; left: Count }> {
    if (this.#broken !== undefined) throw new Error(this.#broken);
    try {
      if (this.has(artifact)) await this.#drop(artifact);
      const others = this.#files();
      const names = new Names();
      for (const { path } of others) names.take(path);
      const entries: Entry[] = [];
      const [took, left]: [Count, Count] = [
        { files: 0, bytes: 0 },
        { files: 0, bytes: 0 },
      ];
      for (const { from, as, size } of [...found].sort((a, b) => a.size - b.size || (a.as < b.as ? -1 : 1))) {
        const fits = others.length + entries.length < MOST_FILES && this.#end + size <= JOB_FILES_CAP;
        const bad = signal?.aborted || !fits ? "no room, or no time" : (badPath(as) ?? names.take(as));
        const copied = bad === undefined ? await this.#copy(from) : undefined;
        if (copied === undefined) {
          left.files++;
          left.bytes += size;
          continue;
        }
        entries.push({ path: as, at: this.#end, size: copied });
        this.#end += copied;
        took.files++;
        took.bytes += copied;
      }
      this.#artifacts.set(artifact, { files: entries, left: left.files });
      await this.#finish();
      return { took, left };
    } catch (error) {
      this.#broken = (error as Error).message;
      rmSync(this.#path, { force: true });
      throw error;
    }
  }

  #files(): Entry[] {
    return [...this.#artifacts.values()].flatMap(({ files }) => files);
  }

  /**
   * Lets go of an artifact, and of the room it took: the others are written to a new pack, which takes this one's place
   * once whole.
   */
  async #drop(artifact: string): Promise<void> {
    this.#artifacts.delete(artifact);
    const path = `${this.#path}.new`;
    const [old, into] = [this.#file, await open(path, "wx+", 0o600)];
    this.#file = into;
    try {
      this.#end = 0;
      for (const entry of this.#files()) {
        await copyPart(old, entry.at, entry.size, into, this.#end);
        entry.at = this.#end;
        this.#end += entry.size;
      }
      await this.#finish();
      await rename(path, this.#path);
    } finally {
      await old.close();
      rmSync(path, { force: true });
    }
  }

  /** Copies a file to the pack's end: its bytes, or nothing when it can't be read or grew past what is left. */
  async #copy(from: string): Promise<number | undefined> {
    let file: FileHandle;
    try {
      // Never waits for one that isn't a file (a pipe).
      file = await open(from, constants.O_RDONLY | constants.O_NONBLOCK);
    } catch {
      return undefined;
    }
    try {
      if (!(await file.stat()).isFile()) return undefined;
      return await copyBytes(file, this.#file, 0, this.#end, JOB_FILES_CAP - this.#end);
    } finally {
      await file.close();
    }
  }

  async #finish(): Promise<void> {
    const left = [...this.#artifacts.values()].reduce((sum, its) => sum + its.left, 0);
    const index = Buffer.from([{ left }, ...this.#files()].map((line) => `${JSON.stringify(line)}\n`).join(""));
    const end = Buffer.alloc(END);
    end.writeUInt32BE(index.length);
    end.write(MARK, 4, "latin1");
    await writeAll(this.#file, Buffer.concat([index, end]), this.#end);
    await this.#file.truncate(this.#end + index.length + END);
  }

  async close(): Promise<void> {
    await this.#file.close();
  }
}

/** Copies a file's bytes to its end: how many, or nothing when it has more than `most`, or can't be read on. */
async function copyBytes(
  from: FileHandle,
  to: FileHandle,
  start: number,
  at: number,
  most: number,
): Promise<number | undefined> {
  const buffer = Buffer.allocUnsafe(CHUNK);
  for (let copied = 0; ; ) {
    let read: number;
    try {
      ({ bytesRead: read } = await from.read(buffer, 0, CHUNK, start + copied));
    } catch {
      return undefined;
    }
    if (read === 0) return copied;
    if (copied + read > most) return undefined;
    await writeAll(to, buffer.subarray(0, read), at + copied);
    copied += read;
  }
}

/** Copies `size` bytes of a file, from `start` on, to `at` in another. */
async function copyPart(from: FileHandle, start: number, size: number, to: FileHandle, at: number): Promise<void> {
  const buffer = Buffer.allocUnsafe(Math.min(CHUNK, size));
  for (let done = 0; done < size; ) {
    const { bytesRead } = await from.read(buffer, 0, Math.min(CHUNK, size - done), start + done);
    if (bytesRead === 0) throw new Error("they ended before their end");
    await writeAll(to, buffer.subarray(0, bytesRead), at + done);
    done += bytesRead;
  }
}

async function writeAll(file: FileHandle, bytes: Uint8Array, at: number): Promise<void> {
  for (let done = 0; done < bytes.length; ) {
    done += (await file.write(bytes, done, bytes.length - done, at + done)).bytesWritten;
  }
}

/** Opens a file a job may have put there: never through a link, never waiting, and only one of a pack's size. */
async function openPack(path: string): Promise<FileHandle> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const st = await file.stat();
  const why = !st.isFile() ? "they aren't in a file" : st.size > MOST_PACK ? "they are too large" : undefined;
  if (why === undefined) return file;
  await file.close();
  throw new Error(why);
}

/** Copies a pack out of a folder its job could write in, as it is: it is checked when it is kept. */
export async function copyPack(from: string, to: string): Promise<void> {
  const file = await openPack(from);
  try {
    const into = await open(to, "wx", 0o600);
    try {
      if ((await copyBytes(file, into, 0, 0, MOST_PACK)) === undefined) throw new Error("they couldn't be read");
    } finally {
      await into.close();
    }
  } finally {
    await file.close();
  }
}

/** An index's values: each line is measured, and they are counted, before it is read. */
function* linesOf(text: Buffer): Generator<unknown> {
  let count = 0;
  for (let start = 0; start < text.length; ) {
    const end = text.indexOf("\n", start);
    if (end === -1 || end - start > MOST_LINE) throw new Error("a line of it is too long");
    if (++count > MOST_FILES + 1) throw new Error(`it has over ${MOST_FILES} files`);
    let line: unknown;
    try {
      line = JSON.parse(text.toString("utf8", start, end));
    } catch {
      throw new Error("it isn't JSON");
    }
    yield line;
    start = end + 1;
  }
}

/**
 * A pack's index, once all of it is right: each path one inside the folder, no name twice, and no more than a job may. And
 * what its files take on a disk, folders and all.
 */
async function indexOf(pack: FileHandle): Promise<{ files: Entry[]; left: number; disk: number }> {
  const wrong = (why: string) => new Error(`what lists them isn't right: ${why}`);
  const { size } = await pack.stat();
  const end = Buffer.alloc(END);
  if (size < END) throw wrong("it isn't whole");
  await pack.read(end, 0, END, size - END);
  const length = end.readUInt32BE(0);
  if (end.toString("latin1", 4) !== MARK || length > MOST_INDEX || length > size - END) throw wrong("it isn't whole");
  const data = size - END - length;
  const text = Buffer.alloc(length);
  await pack.read(text, 0, length, data);
  const names = new Names();
  let [total, blocks] = [0, 0];
  const entryOf = (given: Partial<Entry> | null): Entry => {
    const { path, at, size: bytes } = given ?? {};
    const why = badPath(path);
    if (why !== undefined) throw new Error(why);
    if (!Number.isSafeInteger(at) || !Number.isSafeInteger(bytes)) throw new Error("a file has no size");
    const entry = { path, at, size: bytes } as Entry;
    if (entry.at < 0 || entry.size < 0 || entry.at + entry.size > data) throw new Error("a file isn't in it");
    total += entry.size;
    blocks += Math.max(1, Math.ceil(entry.size / BLOCK));
    if (total > JOB_FILES_CAP) throw new Error(`it has over ${sizeText(JOB_FILES_CAP)}`);
    const taken = names.take(entry.path);
    if (taken !== undefined) throw new Error(taken);
    return entry;
  };
  try {
    const [head, ...files] = linesOf(text).map((line, i) => (i === 0 ? line : entryOf(line as Partial<Entry> | null)));
    const left = (head as { left?: unknown } | null | undefined)?.left;
    return {
      files: files as Entry[],
      left: typeof left === "number" && Number.isSafeInteger(left) && left > 0 ? left : 0,
      disk: (blocks + names.folders + 1) * BLOCK,
    };
  } catch (error) {
    throw wrong((error as Error).message);
  }
}

/** Where the files of job `id` are, in the files folder `files`. */
export function filesOf(files: string, id: string): string {
  return join(files, id);
}

/** What says that all of a job's files are there, and what they take: written last. */
const markOf = (files: string, id: string) => `${filesOf(files, id)}.json`;

/** How much space is free on the disk of a folder. */
function freeOn(folder: string): number {
  const { bavail, bsize } = statfsSync(folder);
  return Number(bavail) * Number(bsize);
}

/** Throws when `bytes` more on a folder's disk would leave it nearly full. */
export function roomFor(folder: string, bytes: number, freeBytes: (folder: string) => number = freeOn): void {
  if (freeBytes(folder) - bytes < MIN_FREE) throw new Error("the disk is nearly full");
}

/**
 * Keeps the files of a pack as job `id`'s, in a new folder: all of them, or none. Each is a new file, its user's alone,
 * that nothing runs. What is kept, or nothing when the pack has none.
 */
export async function keepFiles(
  pack: string,
  files: string,
  id: string,
  freeBytes: (folder: string) => number = freeOn,
): Promise<Kept | undefined> {
  const from = await openPack(pack);
  const into = filesOf(files, id);
  const part = `${into}.part`;
  try {
    const index = await indexOf(from);
    if (index.files.length === 0) return undefined;
    ownKept(files);
    const bytes = index.files.reduce((sum, { size }) => sum + size, 0);
    roomFor(files, index.disk, freeBytes);
    await rm(part, { recursive: true, force: true });
    await mkdir(part, { mode: 0o700 });
    const made = new Set([part]);
    for (const { path, at, size } of index.files) {
      const to = join(part, path);
      const folder = dirname(to);
      if (!made.has(folder)) await mkdir(folder, { recursive: true, mode: 0o700 });
      made.add(folder);
      const file = await open(to, "wx", 0o600);
      try {
        await copyPart(from, at, size, file, 0);
      } finally {
        await file.close();
      }
    }
    await rename(part, into);
    const kept: Kept = { files: index.files.length, bytes, left: index.left };
    await writeFile(markOf(files, id), JSON.stringify({ ...kept, disk: index.disk }), { mode: 0o600 });
    return kept;
  } catch (error) {
    await rm(part, { recursive: true, force: true }).catch(() => {});
    // All of them or none: not a folder that nothing says is whole.
    await dropFiles(files, id);
    throw error;
  } finally {
    await from.close();
  }
}

/** Lets go of a job's files: false when some couldn't be removed, left for the next time. */
export async function dropFiles(files: string, id: string): Promise<boolean> {
  try {
    await rm(filesOf(files, id), { recursive: true, force: true });
    await rm(markOf(files, id), { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Keeps what a job's steps packed, when they did, and says so: how it went changes nothing of how the job ended. The pack
 * goes. `on`: the machine they are kept on, when the one who reads it is at another. `wanted`: asked once they are kept, as
 * the job may be canceled meanwhile; when they aren't, they go.
 */
export async function keepIts(
  pack: string,
  files: string,
  id: string,
  say: (line: string) => void,
  { on, wanted = () => true }: { on?: string; wanted?: () => boolean } = {},
): Promise<void> {
  if (!existsSync(pack)) return;
  try {
    const kept = await keepFiles(pack, files, id);
    if (!wanted()) await dropFiles(files, id);
    else if (kept !== undefined) {
      const where = on === undefined ? "" : ` on ${on}, not here`;
      say(`kept ${countText(kept)}${where}: \`towerline files ${id}\`${on === undefined ? "" : " there"} says where`);
    }
  } catch (error) {
    say(`its files couldn't be kept: ${(error as Error).message}`);
  } finally {
    try {
      rmSync(pack, { recursive: true, force: true });
    } catch {
      // What is in its place can't be removed: it goes, or stays, with the folder it is in.
    }
  }
}

/** Deletes a job's folder, though the job made some of it read-only (Go's modules are). */
export function removeTree(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // Never through a link the job made: `chmod -R` follows none.
    Bun.spawnSync(["chmod", "-R", "u+rwX", path], { stdout: "ignore", stderr: "ignore" });
    // It goes on past what it can't delete.
    Bun.spawnSync(["rm", "-rf", path], { stdout: "ignore", stderr: "ignore" });
    rmSync(path, { recursive: true, force: true });
  }
}

/** What is kept of a job, or nothing: it kept none, or they went. */
export function keptOf(files: string, id: string): Kept | undefined {
  try {
    const { files: count, bytes, left } = JSON.parse(readFileSync(markOf(files, id), "utf8")) as Kept;
    return { files: count, bytes, left };
  } catch {
    return undefined;
  }
}

/** A job's files, by path. */
export async function listFiles(files: string, id: string): Promise<{ path: string; size: number }[]> {
  const top = filesOf(files, id);
  const found: { path: string; size: number }[] = [];
  const look = async (inside: string): Promise<void> => {
    for (const entry of await readdir(join(top, inside), { withFileTypes: true })) {
      const path = inside === "" ? entry.name : `${inside}/${entry.name}`;
      if (entry.isDirectory()) await look(path);
      else if (entry.isFile()) found.push({ path, size: (await lstat(join(top, path))).size });
    }
  };
  await look("");
  return found.sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** The names Towerline gives in the files folder: a job's id (`store.ts`), and what it adds to one. */
const OURS = /^(j[0-9a-z]{12,32})(?:\.(?:json|part|pack))?$/;

/**
 * Removes the files of jobs older than `maxAgeMs`, then, while the others take more than `cap` bytes in all, those that
 * go first, as logs do (`goFirst`), and what a run that was killed left half kept. Never those of the jobs that
 * run (`running`, asked once the folder is read: what is there of a job that starts meanwhile isn't seen), nor what has a name Towerline doesn't give (`OURS`). `failures`, the ids of the jobs that failed or were lost, is asked only when something has to go.
 */
export async function pruneFiles(
  files: string,
  running: () => ReadonlySet<string>,
  failures: () => Iterable<string>,
  { now = Date.now(), maxAgeMs = FILES_MAX_AGE_MS, cap = FILES_CAP } = {},
): Promise<void> {
  let names: string[];
  try {
    // A link's folder isn't Towerline's, nor is another user's: nothing in it is to be removed (`ownKept`).
    const st = await lstat(files);
    if (!st.isDirectory() || st.uid !== process.getuid?.()) return;
    names = await readdir(files);
  } catch {
    // None kept any yet.
    return;
  }
  const inUse = running();
  const ours = names.flatMap((name) => {
    const id = OURS.exec(name)?.[1];
    return id === undefined ? [] : [{ name, id }];
  });
  const marked = new Set(ours.flatMap(({ name, id }) => (name === `${id}.json` ? [id] : [])));
  for (const { name, id } of ours) {
    if (!inUse.has(id) && !(marked.has(id) && (name === id || name === `${id}.json`))) {
      await rm(join(files, name), { recursive: true, force: true }).catch(() => {
        try {
          removeTree(join(files, name));
        } catch {
          // Left for the next time.
        }
      });
    }
  }
  const kept: { id: string; mtime: number; size: number }[] = [];
  for (const id of marked) {
    if (inUse.has(id)) continue;
    try {
      const { mtimeMs } = await lstat(markOf(files, id));
      if (now - mtimeMs > maxAgeMs && (await dropFiles(files, id))) continue;
      const { bytes, disk = bytes } = JSON.parse(await readFile(markOf(files, id), "utf8")) as Kept & { disk?: number };
      kept.push({ id, mtime: mtimeMs, size: disk });
    } catch {
      // Gone meanwhile.
    }
  }
  let total = kept.reduce((sum, { size }) => sum + size, 0);
  if (total <= cap) return;
  for (const { id, size } of goFirst(kept, failures())) {
    if (total <= cap) return;
    if (await dropFiles(files, id)) total -= size;
  }
}

/** "1 file, 12 KB", and how many weren't kept. */
export function countText({ files, bytes, left = 0 }: Count & { left?: number }): string {
  const some = `${files} ${files === 1 ? "file" : "files"}, ${sizeText(bytes)}`;
  return left === 0 ? some : `${some} (${left} left out)`;
}
