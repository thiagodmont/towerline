import { constants, existsSync, readFileSync, rmSync, statfsSync } from "node:fs";
import { type FileHandle, lstat, mkdir, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { bytes as sizeText } from "./history.ts";
import { FILES_CAP, FILES_MAX_AGE_MS, goFirst, ownKept } from "./logs.ts";

/*
 * The files a job keeps (docs/PLAN.md › The files a job keeps): those its `upload-artifact` steps name, packed into one
 * file where they run, then kept from it in Towerline's folder, beside the logs.
 *
 * A pack is the files' bytes, an index (JSON: each one's path, where its bytes start and how many), then the index's
 * length and `MARK`. It can say nothing but names and bytes: no link, no owner, no permission. Whoever wrote it ran
 * anyone's commit, so all of it is checked before anything is written (`indexOf`).
 */

/** The most one job keeps: bytes, and files. */
export const JOB_FILES_CAP = 200 * 1024 ** 2;
export const MOST_FILES = 5_000;

/** The longest path of a file in a pack, in bytes, its longest part, and how deep it may be. */
const MOST_PATH = 512;
const MOST_PART = 255;
const MOST_DEEP = 32;
/** The largest index: `MOST_FILES` paths as long as they may be, as JSON. */
const MOST_INDEX = 8 * 1024 ** 2;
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
  if (Buffer.byteLength(path) > MOST_PATH) return `its path is over ${MOST_PATH} bytes`;
  const parts = path.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return "its path leads elsewhere";
  if (parts.length > MOST_DEEP) return `it is over ${MOST_DEEP} folders deep`;
  if (parts.some((part) => Buffer.byteLength(part) > MOST_PART)) return "its name is too long";
  return undefined;
}

/**
 * The names taken in a job's folder: two that are one on a disk which ignores case (a Mac's) are the same, and a file's
 * can't be a folder's too.
 */
class Names {
  readonly #taken = new Map<string, "file" | "folder">();
  #folders = 0;

  /** Takes a file's path: false when it, or a folder on its way, is taken, or there are too many folders. */
  take(path: string): boolean {
    const parts = path.normalize("NFD").toUpperCase().toLowerCase().normalize("NFD").split("/");
    const ways = parts.map((_, i) => parts.slice(0, i + 1).join("/"));
    const file = ways.pop() as string;
    if (this.#taken.has(file) || ways.some((way) => this.#taken.get(way) === "file")) return false;
    const made = ways.filter((way) => !this.#taken.has(way));
    if (this.#folders + made.length > MOST_FILES) return false;
    this.#folders += made.length;
    for (const way of made) this.#taken.set(way, "folder");
    this.#taken.set(file, "file");
    return true;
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
   * leaves out no other of them. Says how many it took, and how many it left out: too many, or too large in all; of a name that can't be
   * kept, or that is another's; or gone, or not to be read.
   */
  async add(artifact: string, found: readonly Found[]): Promise<{ took: Count; left: Count }> {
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
        const copied = fits && badPath(as) === undefined && names.take(as) ? await this.#copy(from) : undefined;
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
    const index = Buffer.from(JSON.stringify({ files: this.#files(), left }));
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

/** A pack's index, once all of it is right: each path one inside the folder, no name twice, and no more than a job may. */
async function indexOf(pack: FileHandle): Promise<{ files: Entry[]; left: number }> {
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
  let said: { files?: unknown; left?: unknown } | null;
  try {
    said = JSON.parse(text.toString("utf8")) as typeof said;
  } catch {
    throw wrong("it isn't JSON");
  }
  if (!Array.isArray(said?.files)) throw wrong("it has no files");
  if (said.files.length > MOST_FILES) throw wrong(`it has over ${MOST_FILES} files`);
  const names = new Names();
  let total = 0;
  const files = said.files.map((given: Partial<Entry> | null): Entry => {
    const { path, at, size: bytes } = given ?? {};
    const why = badPath(path);
    if (why !== undefined) throw wrong(why);
    if (!Number.isSafeInteger(at) || !Number.isSafeInteger(bytes)) throw wrong("a file has no size");
    const entry = { path, at, size: bytes } as Entry;
    if (entry.at < 0 || entry.size < 0 || entry.at + entry.size > data) throw wrong("a file isn't in it");
    total += entry.size;
    if (total > JOB_FILES_CAP) throw wrong(`it has over ${sizeText(JOB_FILES_CAP)}`);
    if (!names.take(entry.path)) throw wrong("two files have one name");
    return entry;
  });
  const { left } = said;
  return { files, left: typeof left === "number" && Number.isSafeInteger(left) && left > 0 ? left : 0 };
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
    if (freeBytes(files) - bytes < MIN_FREE) throw new Error("the disk is nearly full");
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
    await writeFile(markOf(files, id), JSON.stringify(kept), { mode: 0o600 });
    return kept;
  } catch (error) {
    await rm(part, { recursive: true, force: true }).catch(() => {});
    throw error;
  } finally {
    await from.close();
  }
}

/**
 * Keeps what a job's steps packed, when they did, and says so: how it went changes nothing of how the job ended. The pack
 * goes. `on`: the machine they are kept on, when the one who reads it is at another.
 */
export async function keepIts(
  pack: string,
  files: string,
  id: string,
  say: (line: string) => void,
  on?: string,
): Promise<void> {
  if (!existsSync(pack)) return;
  try {
    const kept = await keepFiles(pack, files, id);
    if (kept !== undefined) {
      const where = on === undefined ? "" : ` on ${on}, not here`;
      say(`kept ${countText(kept)}${where}: \`towerline files ${id}\`${on === undefined ? "" : " there"} says where`);
    }
  } catch (error) {
    say(`its files couldn't be kept: ${(error as Error).message}`);
  } finally {
    rmSync(pack, { recursive: true, force: true });
  }
}

/** What is kept of a job, or nothing: it kept none, or they went. */
export function keptOf(files: string, id: string): Kept | undefined {
  try {
    return JSON.parse(readFileSync(markOf(files, id), "utf8")) as Kept;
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

/**
 * Removes the files of jobs older than `maxAgeMs`, then, while the others take more than `cap` bytes in all, those that
 * go first, as logs do (`goFirst`), and what a run that was killed left half kept. Never those of `inUse`, the jobs that
 * run. `failures`, the ids of the jobs that failed or were lost, is asked only when something has to go.
 */
export async function pruneFiles(
  files: string,
  inUse: ReadonlySet<string>,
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
  const remove = async (id: string) => {
    try {
      await rm(filesOf(files, id), { recursive: true, force: true });
      await rm(markOf(files, id), { force: true });
      return true;
    } catch {
      // Left for the next time.
      return false;
    }
  };
  const marked = new Set(names.flatMap((name) => (name.endsWith(".json") ? [name.slice(0, -5)] : [])));
  for (const name of names) {
    const id = name.replace(/\..*$/, "");
    if (!inUse.has(id) && !(marked.has(id) && (name === id || name === `${id}.json`))) {
      await rm(join(files, name), { recursive: true, force: true }).catch(() => {});
    }
  }
  const kept: { id: string; mtime: number; size: number }[] = [];
  for (const id of marked) {
    if (inUse.has(id)) continue;
    try {
      const { mtimeMs } = await lstat(markOf(files, id));
      if (now - mtimeMs > maxAgeMs && (await remove(id))) continue;
      const { bytes } = JSON.parse(await readFile(markOf(files, id), "utf8")) as Kept;
      kept.push({ id, mtime: mtimeMs, size: bytes });
    } catch {
      // Gone meanwhile.
    }
  }
  let total = kept.reduce((sum, { size }) => sum + size, 0);
  if (total <= cap) return;
  for (const { id, size } of goFirst(kept, failures())) {
    if (total <= cap) return;
    if (await remove(id)) total -= size;
  }
}

/** "1 file, 12 KB", and how many weren't kept. */
export function countText({ files, bytes, left = 0 }: Count & { left?: number }): string {
  const some = `${files} ${files === 1 ? "file" : "files"}, ${sizeText(bytes)}`;
  return left === 0 ? some : `${some} (${left} left out)`;
}
