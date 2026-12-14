import { closeSync, constants, existsSync, mkdtempSync, openSync, readSync, rmSync } from "node:fs";
import { join } from "node:path";

/** The system's `mkfifo`, by its path: not one found on PATH. */
const MKFIFO = ["/usr/bin/mkfifo", "/bin/mkfifo"].find((path) => existsSync(path)) ?? "/usr/bin/mkfifo";

/** How long a pipe with nothing in it waits before it is read again. */
const POLL_MS = 10;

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

  private constructor(reader: number, writer: number) {
    this.#reader = reader;
    this.writer = writer;
  }

  static open(dir: string, mkfifo: string = MKFIFO): Pipe {
    const where = mkdtempSync(join(dir, ".pipe-"));
    try {
      const path = join(where, "pipe");
      const made = Bun.spawnSync([mkfifo, "-m", "600", path], { stdout: "ignore", stderr: "pipe" });
      if (made.exitCode !== 0) throw new Error(`\`mkfifo\` failed: ${made.stderr.toString().trim()}`);
      // The reader first, without waiting for a writer; then the writer, which finds it.
      const reader = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      try {
        return new Pipe(reader, openSync(path, constants.O_WRONLY | constants.O_NOFOLLOW));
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

  /** What the command writes, each piece as it comes, until the pipe ends or is closed. */
  async *read(): AsyncGenerator<Uint8Array> {
    const buffer = Buffer.alloc(64 * 1024);
    while (!this.#closed) {
      let read: number;
      try {
        read = readSync(this.#reader, buffer, 0, buffer.length, null);
      } catch (error) {
        if ((error as { code?: unknown }).code !== "EAGAIN") return;
        await Bun.sleep(POLL_MS);
        continue;
      }
      if (read === 0) return;
      yield new Uint8Array(buffer.subarray(0, read));
    }
  }

  /** Stops reading: a process that writes to it after this gets SIGPIPE, as with any pipe no one reads. */
  close(): void {
    this.closeWriter();
    if (this.#closed) return;
    this.#closed = true;
    closeSync(this.#reader);
  }
}
