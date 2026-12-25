import { lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { MOST_PACK, roomFor } from "./files.ts";
import { ownKept } from "./logs.ts";
import type { Packed } from "./model.ts";

/*
 * Bringing a job's files from its box (docs/PLAN.md › The files a job keeps): the pack its steps wrote there, copied by
 * the provider's own CLI into a folder of its own here. The box ran anyone's commit, and what it sends is its to say: the
 * copy is watched from here, and stopped when it takes too much or too long. What came is checked as any pack is
 * (`keepFiles`).
 */

/** How long a job's files may take to come: its box waits for them, and so does its end. */
const COPY_MS = 5 * 60_000;
/** How often what came so far is measured. */
const WATCH_MS = 500;
/** What a copy may take here meanwhile: a CLI may put the parts of a file together from as much again. */
const MOST_THERE = 2 * MOST_PACK;
/** How many files a CLI may make for one: a box that sends a folder in its place is stopped at them. */
const MOST_PARTS = 1_000;

/** A pack on its way here. */
export class PackCopy {
  /** Once it is here, can't be, or was stopped: it never fails. */
  readonly ended: Promise<void>;
  /** How it went, once it ended. */
  packed: Packed | undefined;
  readonly #folder: string;
  readonly #end: () => void;
  readonly #stop = new AbortController();

  /** `folder`: made for it alone, and removed with it. `pull` copies the pack to a path; false when it isn't there. */
  constructor(
    folder: string,
    pull: (to: string, signal: AbortSignal) => Promise<boolean>,
    { ms = COPY_MS, watchMs = WATCH_MS } = {},
  ) {
    this.#folder = folder;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.ended = promise;
    this.#end = resolve;
    void this.#copy(pull, ms, watchMs);
  }

  async #copy(pull: (to: string, signal: AbortSignal) => Promise<boolean>, ms: number, watchMs: number): Promise<void> {
    const timers: ReturnType<typeof setTimeout>[] = [];
    try {
      const files = dirname(this.#folder);
      ownKept(files);
      roomFor(files, MOST_PACK);
      rmSync(this.#folder, { recursive: true, force: true });
      mkdirSync(this.#folder, { mode: 0o700 });
      timers.push(setTimeout(() => this.stop(`they took over ${ms / 60_000} minutes to come from its box`), ms));
      timers.push(
        setInterval(() => tooMuch(this.#folder) && this.stop("more came than a job's files may be"), watchMs),
      );
      for (const timer of timers) timer.unref?.();
      const pack = join(this.#folder, "pack");
      const came = await pull(pack, this.#stop.signal);
      this.#is(came ? { pack } : { why: "its box has them no more" });
    } catch (error) {
      this.#is({ why: (error as Error).message });
    } finally {
      for (const timer of timers) clearTimeout(timer);
      // What a copy that was stopped left as it ended.
      if (this.#stop.signal.aborted) this.#clear();
    }
  }

  /** How it went is said once: a copy that was stopped stays so, whatever comes of it. */
  #is(packed: Packed): void {
    if (this.packed !== undefined) return;
    this.packed = packed;
    this.#end();
  }

  /** Stops it, unless it ended: it ended then, whether or not its CLI does. */
  stop(why: string): void {
    if (this.packed !== undefined) return;
    this.#is({ why });
    this.#stop.abort();
  }

  /** Lets go of what it brought, stopping it first. */
  remove(): void {
    this.stop("they aren't wanted any more");
    this.#clear();
  }

  #clear(): void {
    try {
      rmSync(this.#folder, { recursive: true, force: true });
    } catch {
      // Goes with the old files (`pruneFiles`).
    }
  }
}

/** Whether what is in a folder is more than a copy may take, in bytes or in files; or can't be told, as it can't be read. */
function tooMuch(folder: string): boolean {
  let [bytes, parts] = [0, 0];
  const folders = [folder];
  for (let at = folders.pop(); at !== undefined; at = folders.pop()) {
    try {
      for (const entry of readdirSync(at, { withFileTypes: true })) {
        const path = join(at, entry.name);
        if (entry.isDirectory()) folders.push(path);
        else bytes += lstatSync(path, { throwIfNoEntry: false })?.size ?? 0;
        if (++parts > MOST_PARTS || bytes > MOST_THERE) return true;
      }
    } catch (error) {
      // One that is gone meanwhile takes nothing.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true;
    }
  }
  return false;
}
