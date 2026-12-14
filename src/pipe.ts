import { closeSync, constants, existsSync, mkdtempSync, openSync, read, rmSync } from "node:fs";
import { join } from "node:path";

/** The system's `mkfifo`, by its path: not one found on PATH. */
const MKFIFO = ["/usr/bin/mkfifo", "/bin/mkfifo"].find((path) => existsSync(path)) ?? "/usr/bin/mkfifo";

/**
 * How much a pipe that is finishing is still read: more than any pipe holds, so what the command wrote before it
 * ended is all read, but a process it left writing doesn't keep it going.
 */
const FINISH_BYTES = 1024 ** 2;

/** Reads into `buffer` from `fd`, waiting off the event loop: what was read, 0 at the end. */
export type Read = (fd: number, buffer: Buffer) => Promise<number>;

const readOff: Read = (fd, buffer) =>
  new Promise((resolve, reject) => {
    read(fd, buffer, 0, buffer.length, null, (error, bytes) => (error === null ? resolve(bytes) : reject(error)));
  });

/**
 * A pipe a command writes its output to: a real one (a FIFO), so the command finds what a pipe gives it (`/dev/stdout`
 * opens, SIGPIPE once no one reads). Bun's own is a socket, which Linux can't open as `/dev/stdout`. Made in a folder
 * of its own in `dir`, removed at once: only its two ends are left. It is read as output comes, each read waiting off
 * the event loop, so the run hears a cancel or a signal meanwhile.
 */
export class Pipe {
  /** The end the command writes to. */
  readonly writer: number;
  readonly #reader: number;
  readonly #read: Read;
  #writerOpen = true;
  #closed = false;
  /** A read under way: the reading end is closed only once none is, so its number can't be another file's then. */
  #pending: Promise<unknown> | undefined;
  /** Stops the read that waits: on `close`, or once a finishing pipe has waited long enough. */
  #stop: () => void = () => {};
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** Once finishing: how long reads may still wait, in all, since when the read that waits counts, and how much more has been read. */
  #finish: { waitMs: number; since: number; bytes: number } | undefined;

  private constructor(reader: number, writer: number, read: Read) {
    this.#reader = reader;
    this.writer = writer;
    this.#read = read;
  }

  static open(dir: string, { mkfifo = MKFIFO, read = readOff }: { mkfifo?: string; read?: Read } = {}): Pipe {
    const where = mkdtempSync(join(dir, ".pipe-"));
    try {
      const path = join(where, "pipe");
      const made = Bun.spawnSync([mkfifo, "-m", "600", path], { stdout: "ignore", stderr: "pipe" });
      if (made.exitCode !== 0) throw new Error(`\`mkfifo\` failed: ${made.stderr.toString().trim()}`);
      // The reading end waits for a writer as it opens: one held meanwhile lets it open at once, and blocking (a read
      // then waits for output, instead of being tried again and again).
      const hold = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW);
      const opened: number[] = [];
      try {
        opened.push(openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW));
        opened.push(openSync(path, constants.O_WRONLY | constants.O_NOFOLLOW));
        return new Pipe(opened[0] as number, opened[1] as number, read);
      } catch (error) {
        for (const fd of opened) closeSync(fd);
        throw error;
      } finally {
        closeSync(hold);
      }
    } finally {
      rmSync(where, { recursive: true, force: true });
    }
  }

  /** Closes this process's writing end, once the command has its own: the pipe ends when the command's are closed. */
  closeWriter(): void {
    if (!this.#writerOpen) return;
    this.#writerOpen = false;
    closeSync(this.writer);
  }

  /**
   * The command ended: what it wrote is read to the end, however slowly it is passed on, but a process it left that
   * holds the pipe open is waited for `ms` at most in all (and `FINISH_BYTES` more are read at most).
   */
  finish(ms: number): void {
    if (this.#finish !== undefined) return;
    this.#finish = { waitMs: ms, since: Date.now(), bytes: 0 };
    this.#arm();
  }

  /** A finishing pipe's read waits only as long as is left. */
  #arm(): void {
    clearTimeout(this.#timer);
    if (this.#finish !== undefined) this.#timer = setTimeout(() => this.#stop(), Math.max(0, this.#finish.waitMs));
  }

  /** What the command writes, each piece as it comes, until the pipe ends, finishes or is closed. */
  async *read(): AsyncGenerator<Uint8Array> {
    while (!this.#closed) {
      const buffer = Buffer.alloc(64 * 1024);
      const reading = this.#read(this.#reader, buffer);
      this.#pending = reading.then(
        () => this.#settled(),
        () => this.#settled(),
      );
      if (this.#finish !== undefined) this.#finish.since = Date.now();
      const stopped = new Promise<"stopped">((resolve) => {
        this.#stop = () => resolve("stopped");
      });
      this.#arm();
      // A failure to read (anything but the end, or a stop) is thrown: the caller says it.
      const bytes = await Promise.race([reading, stopped]).finally(() => clearTimeout(this.#timer));
      if (this.#finish !== undefined) this.#finish.waitMs -= Date.now() - this.#finish.since;
      if (bytes === "stopped" || bytes === 0) return;
      yield new Uint8Array(buffer.subarray(0, bytes));
      if (this.#finish !== undefined) {
        this.#finish.bytes += bytes;
        if (this.#finish.bytes > FINISH_BYTES || this.#finish.waitMs <= 0) return;
      }
    }
  }

  /** Stops reading: a process that writes to it after this gets SIGPIPE, as with any pipe no one reads. */
  close(): void {
    this.closeWriter();
    if (this.#closed) return;
    this.#closed = true;
    this.#stop();
    if (this.#pending === undefined) closeSync(this.#reader);
  }

  /** A read ended: the reading end is closed now, if it was asked to be meanwhile. */
  #settled(): void {
    this.#pending = undefined;
    if (this.#closed) closeSync(this.#reader);
  }
}
