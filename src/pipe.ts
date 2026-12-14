import { closeSync, constants, existsSync, mkdtempSync, openSync, readSync, rmSync } from "node:fs";
import { join } from "node:path";

/** The system's `mkfifo`, by its path: not one found on PATH. */
const MKFIFO = ["/usr/bin/mkfifo", "/bin/mkfifo"].find((path) => existsSync(path)) ?? "/usr/bin/mkfifo";

/**
 * How long a pipe with nothing in it waits before it is read again: 10 ms after output, then longer while it stays
 * empty, up to 100 ms, so a quiet command doesn't keep waking the run.
 */
const POLL_MS = 10;
const POLL_MAX_MS = 100;

/**
 * How much a pipe that is finishing is still read once past its deadline: more than any pipe holds, so what the
 * command wrote before it ended is all read, but a process it left writing doesn't keep it going.
 */
const PAST_DEADLINE_BYTES = 1024 ** 2;

/**
 * A pipe a command writes its output to: a real one (a FIFO), so the command finds what a pipe gives it (`/dev/stdout`
 * opens, SIGPIPE once no one reads). Bun's own is a socket, which Linux can't open as `/dev/stdout`. Made in a folder
 * of its own in `dir`, removed at once: only its two ends are left.
 */
export class Pipe {
  /** The end the command writes to. */
  readonly writer: number;
  readonly #reader: number;
  #writerOpen = true;
  #closed = false;
  /** When finishing: the time after which an empty pipe, or one read past `PAST_DEADLINE_BYTES`, is done. */
  #deadline: number | undefined;
  #pastDeadline = 0;

  readonly #read: typeof readSync;

  private constructor(reader: number, writer: number, read: typeof readSync) {
    this.#reader = reader;
    this.writer = writer;
    this.#read = read;
  }

  static open(
    dir: string,
    { mkfifo = MKFIFO, read = readSync }: { mkfifo?: string; read?: typeof readSync } = {},
  ): Pipe {
    const where = mkdtempSync(join(dir, ".pipe-"));
    try {
      const path = join(where, "pipe");
      const made = Bun.spawnSync([mkfifo, "-m", "600", path], { stdout: "ignore", stderr: "pipe" });
      if (made.exitCode !== 0) throw new Error(`\`mkfifo\` failed: ${made.stderr.toString().trim()}`);
      // The reader first, without waiting for a writer; then the writer, which finds it.
      const reader = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      try {
        return new Pipe(reader, openSync(path, constants.O_WRONLY | constants.O_NOFOLLOW), read);
      } catch (error) {
        closeSync(reader);
        throw error;
      }
    } finally {
      rmSync(where, { recursive: true, force: true });
    }
  }

  /** Closes this process's writing end, once the command has its own: the pipe ends when the command's close. */
  closeWriter(): void {
    if (!this.#writerOpen) return;
    this.#writerOpen = false;
    closeSync(this.writer);
  }

  /**
   * The command ended: what it wrote is read to the end, however slowly it is passed on, but a process it left that
   * holds the pipe open is waited for `ms` at most (and read `PAST_DEADLINE_BYTES` more at most).
   */
  finish(ms: number): void {
    this.#deadline = Date.now() + ms;
  }

  /** What the command writes, each piece as it comes, until the pipe ends, finishes or is closed. */
  async *read(): AsyncGenerator<Uint8Array> {
    const buffer = Buffer.alloc(64 * 1024);
    for (let wait = POLL_MS; !this.#closed; ) {
      let read: number;
      try {
        read = this.#read(this.#reader, buffer, 0, buffer.length, null);
      } catch (error) {
        // Anything but an empty pipe is a failure to read, which the caller says.
        if ((error as { code?: unknown }).code !== "EAGAIN") throw error;
        if (this.#late()) return;
        await Bun.sleep(wait);
        wait = Math.min(wait * 2, POLL_MAX_MS);
        continue;
      }
      wait = POLL_MS;
      if (read === 0) return;
      yield new Uint8Array(buffer.subarray(0, read));
      if (this.#late()) {
        this.#pastDeadline += read;
        if (this.#pastDeadline > PAST_DEADLINE_BYTES) return;
      }
    }
  }

  #late(): boolean {
    return this.#deadline !== undefined && Date.now() >= this.#deadline;
  }

  /** Stops reading: a process that writes to it after this gets SIGPIPE, as with any pipe no one reads. */
  close(): void {
    this.closeWriter();
    if (this.#closed) return;
    this.#closed = true;
    closeSync(this.#reader);
  }
}
