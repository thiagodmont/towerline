import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

/** A log stops growing here: the rest of the output still goes where it went, but isn't kept. */
export const LOG_CAP = 50 * 1024 ** 2;

/** What is kept of a log's cap for the note that says it stopped. */
const NOTE_ROOM = 256;

/** Logs older than this are removed, and so are those past the newest `KEEP_LOGS`. */
export const LOG_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
export const KEEP_LOGS = 100;

/** Where the log of job `id` is, in the logs folder `logs`. */
export function logOf(logs: string, id: string): string {
  return join(logs, `${id}.log`);
}

/**
 * Makes the logs folder, or checks the one there: a folder of the user's, not a link (its parent, Towerline's own
 * folder, is checked by `ownFolder`).
 */
export function ownLogs(logs: string): void {
  mkdirSync(logs, { recursive: true, mode: 0o700 });
  const st = lstatSync(logs);
  if (!st.isDirectory() || st.uid !== process.getuid?.()) {
    throw new Error(`\`${logs}\` isn't a folder of yours (a link, or another user's): remove it`);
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

/**
 * Removes the logs older than `maxAgeMs`, then those past the newest `keep`, but never one of `inUse` (a job's that
 * runs still). What can't be read or removed is left.
 */
export function pruneLogs(
  logs: string,
  inUse: ReadonlySet<string>,
  now: number = Date.now(),
  { maxAgeMs = LOG_MAX_AGE_MS, keep = KEEP_LOGS }: { maxAgeMs?: number; keep?: number } = {},
): void {
  let names: string[];
  try {
    names = readdirSync(logs).filter((name) => name.endsWith(".log"));
  } catch {
    return;
  }
  const found: { path: string; mtime: number }[] = [];
  for (const name of names) {
    const path = join(logs, name);
    try {
      const st = lstatSync(path);
      if (st.isFile()) found.push({ path, mtime: st.mtimeMs });
    } catch {
      // Gone meanwhile.
    }
  }
  found.sort((a, b) => b.mtime - a.mtime);
  found.forEach(({ path, mtime }, i) => {
    if (inUse.has(path) || (i < keep && now - mtime <= maxAgeMs)) return;
    try {
      rmSync(path, { force: true });
    } catch {
      // Left for the next time.
    }
  });
}
