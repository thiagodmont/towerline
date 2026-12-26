import { lstatSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MOST_PACK, removeTree, roomFor } from "./files.ts";
import { endOfLog, ownKept } from "./logs.ts";
import type { Packed } from "./model.ts";

/*
 * Bringing what a job left on its box: the pack its steps wrote there (docs/plan/workflows.md › The files a job keeps),
 * and its log. Each is copied by the provider's own CLI into a folder of its own here. The box ran anyone's commit, and
 * what it sends is its to say: the copy is watched from here, and stopped when it takes too much or too long. A pack
 * that came is checked as any is (`keepFiles`), and of a log only the end is read.
 */

/** How long a copy may take: its box waits for it, and so does its job's end. */
const COPY_MS = 5 * 60_000;
/** How often what came so far is measured. */
const WATCH_MS = 500;
/** How many files a CLI may make for one: a box that sends a folder in its place is stopped at them. */
const MOST_PARTS = 1_000;

/** Copies one of a box's files to a path here, until `signal` stops it: false when it isn't there. */
export type Pull = (to: string, signal: AbortSignal) => Promise<boolean>;

/**
 * How a copy went: where the file is, or why it isn't here: its box has `none`, the CLI `failed` (it may do better the
 * next time), or it was `stopped`, by a limit or by who asked for it.
 */
export type Came = { path: string } | { why: string; how: "none" | "failed" | "stopped" };

/** What is copied: how many bytes of it are taken at most, and what is said of it. */
interface Copied {
  /** The file's name here. */
  name: string;
  most: number;
  none: string;
  tooMuch: string;
  /** What took too long: `they`, or `it`. */
  they: string;
  /** Readies its folder, before the copy begins. */
  ready?: () => void;
}

/** A file on its way here from a box. */
class BoxCopy {
  /** Once it is here, can't be, or was stopped: it never fails. */
  readonly ended: Promise<void>;
  /** How it went, once it ended. */
  came: Came | undefined;
  readonly #folder: string;
  readonly #end: () => void;
  readonly #stop = new AbortController();

  /** `folder`: for this copy alone, and removed with it. */
  constructor(folder: string, copied: Copied, pull: Pull, { ms = COPY_MS, watchMs = WATCH_MS }: CopyLimits) {
    this.#folder = folder;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.ended = promise;
    this.#end = resolve;
    void this.#copy(copied, pull, ms, watchMs);
  }

  async #copy(copied: Copied, pull: Pull, ms: number, watchMs: number): Promise<void> {
    const timers: ReturnType<typeof setTimeout>[] = [];
    // A CLI may put the parts of a file together from as much again.
    const large = () => tooMuch(this.#folder, 2 * copied.most) && this.stop(copied.tooMuch);
    try {
      copied.ready?.();
      timers.push(
        setTimeout(() => this.stop(`${copied.they} took over ${ms / 60_000} minutes to come from its box`), ms),
      );
      timers.push(setInterval(large, watchMs));
      for (const timer of timers) timer.unref?.();
      const path = join(this.#folder, copied.name);
      this.#is((await pull(path, this.#stop.signal)) ? { path } : { why: copied.none, how: "none" });
    } catch (error) {
      this.#is({ why: (error as Error).message, how: "failed" });
    } finally {
      for (const timer of timers) clearTimeout(timer);
      // What a copy that was stopped left as it ended.
      if (this.#stop.signal.aborted) this.#clear();
    }
  }

  /** How it went is said once: a copy that was stopped stays so, whatever comes of it. */
  #is(came: Came): void {
    if (this.came !== undefined) return;
    this.came = came;
    this.#end();
  }

  /** Stops it, unless it ended: it ended then, whether or not its CLI does. */
  stop(why: string): void {
    if (this.came !== undefined) return;
    this.#is({ why, how: "stopped" });
    this.#stop.abort();
  }

  /** Lets go of what it brought, stopping it first. */
  remove(): void {
    this.stop("it isn't wanted any more");
    this.#clear();
  }

  #clear(): void {
    try {
      removeTree(this.#folder);
    } catch {
      // Goes with the old files (`pruneFiles`).
    }
  }
}

/** The limits of a copy: how long it may take, and how often it is measured. */
export interface CopyLimits {
  ms?: number;
  watchMs?: number;
}

/** A job's files on their way here. */
export class PackCopy extends BoxCopy {
  /** `folder`: made here, in the folder of what jobs keep. */
  constructor(folder: string, pull: Pull, limits: CopyLimits = {}) {
    const files = dirname(folder);
    const ready = () => {
      ownKept(files);
      roomFor(files, 2 * MOST_PACK);
      removeTree(folder);
      mkdirSync(folder, { mode: 0o700 });
    };
    const said = { none: "its box has them no more", tooMuch: "more came than a job's files may be", they: "they" };
    super(folder, { name: "pack", most: MOST_PACK, ...said, ready }, pull, limits);
  }

  /** How it went, once it ended. */
  get packed(): Packed | undefined {
    if (this.came === undefined) return undefined;
    return "path" in this.came ? { pack: this.came.path } : { why: this.came.why };
  }
}

/** A job's log on its way here, of which the last `most` bytes are kept. */
export class LogCopy extends BoxCopy {
  readonly #most: number;

  constructor(most: number, pull: Pull, limits: CopyLimits = {}) {
    const said = { none: "its box has none", tooMuch: "more came than a log may be", they: "it" };
    super(mkdtempSync(join(tmpdir(), "towerline-log-")), { name: "log", most, ...said }, pull, limits);
    this.#most = most;
  }

  /** What came, once it ended: its text (null: its box has none), or why it isn't here. Nothing of it stays there. */
  take(): { text: string | null } | { why: string; how: "failed" | "stopped" } {
    const came = this.came ?? { why: "it is still on its way", how: "stopped" };
    try {
      if ("path" in came) return { text: endOfLog(came.path, this.#most) };
      return came.how === "none" ? { text: null } : { why: came.why, how: came.how };
    } catch (error) {
      return { why: (error as Error).message, how: "stopped" };
    } finally {
      this.remove();
    }
  }
}

/** Whether what is in a folder is over `most` bytes, or too many files; or can't be told, as it can't be read. */
function tooMuch(folder: string, most: number): boolean {
  let [bytes, parts] = [0, 0];
  const folders = [folder];
  for (let at = folders.pop(); at !== undefined; at = folders.pop()) {
    try {
      for (const entry of readdirSync(at, { withFileTypes: true })) {
        const path = join(at, entry.name);
        if (entry.isDirectory()) folders.push(path);
        else bytes += lstatSync(path, { throwIfNoEntry: false })?.size ?? 0;
        if (++parts > MOST_PARTS || bytes > most) return true;
      }
    } catch (error) {
      // One that is gone meanwhile takes nothing.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true;
    }
  }
  return false;
}
