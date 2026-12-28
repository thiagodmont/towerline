import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

/** A log stops growing here: the rest of the output still goes where it went, but isn't kept. */
export const LOG_CAP = 50 * 1024 ** 2;

/** What is kept of a log's cap for the note that says it stopped. */
const NOTE_ROOM = 256;

/** Logs older than this are removed; and of the others, enough for those of jobs that ended to take `LOGS_CAP` at most. */
export const LOG_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
export const LOGS_CAP = 1024 ** 3;
/**
 * What those of jobs that a standby gave back take of that at most, as they come from elsewhere: the rest is this machine's own
 * always. Within it they are as any other, or a machine that is at its cap would keep none of them.
 */
export const LOGS_BACK_CAP = LOGS_CAP / 4;
/** The same for the files jobs keep (`pruneFiles`), apart from their logs. */
export const FILES_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
export const FILES_CAP = 1024 ** 3;

/** Where the log of job `id` is, in the logs folder `logs`. */
export function logOf(logs: string, id: string): string {
  return join(logs, `${id}.log`);
}

/**
 * Makes the folder of what jobs keep (their logs, their files), or checks the one there: a folder of the user's, not a
 * link (its parent, Towerline's own folder, is checked by `ownFolder`).
 */
export function ownKept(folder: string): void {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const st = lstatSync(folder);
  if (!st.isDirectory() || st.uid !== process.getuid?.()) {
    throw new Error(`\`${folder}\` isn't a folder of yours (a link, or another user's): remove it`);
  }
}

/**
 * A job's log, written as its output comes: private (0600), new (never one that was there, nor a link), and capped at
 * `cap` bytes. Writing to it never fails: once it can't be written, it stops, and `stopped` says why.
 */
export class LogFile {
  readonly #fd: number;
  readonly #cap: number;
  #size = 0;
  /** Whether what was written last doesn't end a line. */
  #midLine = false;
  #stopped: string | undefined;

  private constructor(fd: number, cap: number) {
    this.#fd = fd;
    this.#cap = cap;
  }

  /** Creates the log at `path`; throws when it can't (there already, a link, a folder that isn't there). */
  static create(path: string, cap: number = LOG_CAP): LogFile {
    const fd = openSync(
      path,
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid?.()) {
      closeSync(fd);
      throw new Error(`\`${path}\` isn't a file of yours`);
    }
    return new LogFile(fd, cap);
  }

  /** Why the log stopped before the output ended, when it did. */
  get stopped(): string | undefined {
    return this.#stopped;
  }

  /** Adds `bytes` as they are; past the cap, a line saying so, and nothing after. */
  write(bytes: Uint8Array): void {
    if (this.#stopped !== undefined) return;
    // Room is kept for the note that says where the log stopped: the file is never larger than the cap.
    const room = this.#cap - NOTE_ROOM - this.#size;
    if (bytes.length <= room) return this.#put(bytes);
    this.#put(bytes.subarray(0, room));
    const full = `it reached ${Math.round(this.#cap / 1024 ** 2)} MB`;
    this.note(`the log stops here: ${full}; the rest of the output went only where it was going`);
    this.#stopped ??= full;
  }

  /** A line of Towerline's own, on a line of its own. */
  note(text: string): void {
    this.#put(this.#line(text));
  }

  #line(text: string): Uint8Array {
    return new TextEncoder().encode(`${this.#midLine ? "\n" : ""}[towerline] ${text}\n`);
  }

  close(): void {
    closeSync(this.#fd);
  }

  #put(bytes: Uint8Array): void {
    if (this.#stopped !== undefined) return;
    try {
      for (let at = 0; at < bytes.length; ) at += writeSync(this.#fd, bytes, at, bytes.length - at);
      this.#size += bytes.length;
      if (bytes.length > 0) this.#midLine = bytes[bytes.length - 1] !== 0x0a;
    } catch (error) {
      this.#stopped = (error as Error).message;
    }
  }
}

/** What a log whose start was cut says first, `most` being what is kept of it. */
export function cutText(most: number): string {
  return `towerline: the start of the log is cut: its last ${Math.round(most / 1024 ** 2)} MB are kept`;
}

/** How much of a log's end is kept with what says that its start was cut, so that both take `most` bytes. */
export function keptOf(most: number): number {
  return Math.max(0, most - NOTE_ROOM);
}

/**
 * The text of a log that came from elsewhere, in `most` bytes at most: of a longer one the end, which says how its job
 * ended, after a line that says so. Throws when it isn't a file. Only what is kept is read.
 */
export function endOfLog(path: string, most: number): string {
  if (!lstatSync(path).isFile()) throw new Error("it isn't a file");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const { size } = fstatSync(fd);
    const from = size > most ? size - keptOf(most) : 0;
    const bytes = Buffer.alloc(size - from);
    let read = 0;
    for (let n = -1; n !== 0 && read < bytes.length; read += n)
      n = readSync(fd, bytes, read, bytes.length - read, from + read);
    let text = bytes.toString("utf8", 0, read);
    let cut = from > 0;
    // What isn't text takes more as text: a sign stands for each of its bytes.
    const written = Buffer.from(text);
    if (written.length > most) {
      text = written.toString("utf8", written.length - keptOf(most));
      cut = true;
    }
    return cut ? `${cutText(most)}\n${text}` : text;
  } finally {
    closeSync(fd);
  }
}

/**
 * What jobs keep, in the order it goes: the oldest of jobs that passed or were canceled, and only then the oldest of
 * `failures` (the ids of jobs that failed or were lost: what one looks for days later).
 */
export function goFirst<T extends { id: string; mtime: number }>(kept: readonly T[], failures: Iterable<string>): T[] {
  const last = new Set(failures);
  return [...kept].sort((a, b) => Number(last.has(a.id)) - Number(last.has(b.id)) || a.mtime - b.mtime);
}

/**
 * Removes the logs older than `maxAgeMs`, then, while the others take more than `cap` bytes in all, those that go first
 * (`goFirst`). Never one of `inUse` (a job's that runs still), which isn't counted either. Of those of the jobs that `back` says,
 * so many go first that they take no more than `capBack`. `failures` and `back` are asked only when something may have to go. What
 * can't be read or removed is left.
 */
export function pruneLogs(
  logs: string,
  inUse: ReadonlySet<string>,
  failures: () => Iterable<string>,
  {
    back = (): Iterable<string> => [],
    now = Date.now(),
    maxAgeMs = LOG_MAX_AGE_MS,
    cap = LOGS_CAP,
    capBack = LOGS_BACK_CAP,
  } = {},
): void {
  let names: string[];
  try {
    names = readdirSync(logs).filter((name) => name.endsWith(".log"));
  } catch {
    return;
  }
  const remove = (path: string) => {
    try {
      rmSync(path, { force: true });
      return true;
    } catch {
      // Left for the next time.
      return false;
    }
  };
  const kept: { id: string; path: string; mtime: number; size: number }[] = [];
  let total = 0;
  for (const name of names) {
    const path = join(logs, name);
    if (inUse.has(path)) continue;
    try {
      const st = lstatSync(path);
      if (!st.isFile() || (now - st.mtimeMs > maxAgeMs && remove(path))) continue;
      kept.push({ id: name.slice(0, -".log".length), path, mtime: st.mtimeMs, size: st.size });
      total += st.size;
    } catch {
      // Gone meanwhile.
    }
  }
  if (total <= Math.min(cap, capBack)) return;
  const theirs = new Set(back());
  const first = goFirst(kept, failures());
  let backs = kept.reduce((sum, { id, size }) => (theirs.has(id) ? sum + size : sum), 0);
  const left = first.filter(({ id, path, size }) => {
    if (backs <= capBack || !theirs.has(id) || !remove(path)) return true;
    backs -= size;
    total -= size;
    return false;
  });
  for (const { path, size } of left) {
    if (total <= cap) return;
    if (remove(path)) total -= size;
  }
}
