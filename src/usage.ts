import { readdir, readFile } from "node:fs/promises";
import { cpus } from "node:os";
import { percentile } from "./history.ts";
import type { Usage } from "./model.ts";

/*
 * How heavy a job is: its command's CPU and memory, read from its process tree while it runs, and how busy the machine
 * was while jobs waited (docs/plan/running.md › CPU and memory).
 */

/** A process, as a reading sees it: never its command line. */
export interface Proc {
  pid: number;
  ppid: number;
  /** Its cumulative CPU time, user and system. */
  cpuMs: number;
  rssBytes: number;
}

/** How often the run reads its command's process tree. */
export const SAMPLE_MS = 2000;
/** The readings a job needs for a CPU p95. */
export const MIN_SAMPLES = 3;

/** A `ps` time, `[[dd-]hh:]mm:ss[.ss]`, in ms; nothing when it isn't one. */
export function psTime(text: string): number | undefined {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(text.trim());
  if (match === null) return undefined;
  const [, days = "0", hours = "0", minutes = "0", seconds = "0"] = match;
  return Math.round(((Number(days) * 24 + Number(hours)) * 3600 + Number(minutes) * 60 + Number(seconds)) * 1000);
}

/** `ps -A -o pid= -o ppid= -o rss= -o time=` (macOS: rss in KiB, time to the hundredth), as processes. */
export function parsePs(text: string): Proc[] {
  const procs: Proc[] = [];
  for (const line of text.split("\n")) {
    const [pid, ppid, rss, time] = line.trim().split(/\s+/);
    const cpuMs = time === undefined ? undefined : psTime(time);
    if (cpuMs === undefined || !/^\d+$/.test(`${pid}${ppid}${rss}`)) continue;
    procs.push({ pid: Number(pid), ppid: Number(ppid), cpuMs, rssBytes: Number(rss) * 1024 });
  }
  return procs;
}

/** Linux's clock ticks a second in `/proc` (`USER_HZ`: 100 on every Linux). */
const TICKS = 100;

/**
 * A process from Linux's `/proc/<pid>/stat` and the `VmRSS` of its `status`: nothing when they aren't a process's (it
 * ended while read). The command's name in `stat` may hold anything, `)` too: the fields are read after the last one.
 */
export function parseProc(pid: number, stat: string, status: string): Proc | undefined {
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  // After the name: state, ppid, … utime and stime are the 14th and 15th of the line, the 12th and 13th here.
  const [ppid, utime, stime] = [fields[1], fields[11], fields[12]].map(Number);
  const rss = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
  if (ppid === undefined || utime === undefined || stime === undefined || [ppid, utime, stime].some(Number.isNaN)) {
    return undefined;
  }
  return { pid, ppid, cpuMs: ((utime + stime) * 1000) / TICKS, rssBytes: rss === null ? 0 : Number(rss[1]) * 1024 };
}

/** Where processes are read: Linux's `/proc`, and the system's `ps` elsewhere, by its path (the first there). */
export interface ProcSource {
  proc?: string;
  ps?: readonly string[];
  /** How long `ps` may take before it is stopped and read as none: a hung one would hold up every later reading. */
  timeoutMs?: number;
}

/** Every process now, as `platform` says them; none when it can't (another system, `ps` missing). */
export async function readProcs(
  platform: NodeJS.Platform = process.platform,
  { proc = "/proc", ps: paths = ["/bin/ps", "/usr/bin/ps"], timeoutMs = 5000 }: ProcSource = {},
): Promise<Proc[]> {
  try {
    if (platform === "linux") return await readProc(proc);
    const ps = (
      await Promise.all(paths.map(async (path) => ((await Bun.file(path).exists()) ? path : undefined)))
    ).find((path) => path !== undefined);
    if (ps === undefined) return [];
    const child = Bun.spawn([ps, "-A", "-o", "pid=", "-o", "ppid=", "-o", "rss=", "-o", "time="], {
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
    });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    try {
      const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      return code === 0 ? parsePs(text) : [];
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return [];
  }
}

async function readProc(root: string): Promise<Proc[]> {
  const pids = (await readdir(root)).filter((name) => /^\d+$/.test(name));
  const read = await Promise.all(
    pids.map(async (pid) => {
      try {
        const [stat, status] = await Promise.all([
          readFile(`${root}/${pid}/stat`, "utf8"),
          readFile(`${root}/${pid}/status`, "utf8"),
        ]);
        return parseProc(Number(pid), stat, status);
      } catch {
        // It ended while it was read.
        return undefined;
      }
    }),
  );
  return read.filter((proc): proc is Proc => proc !== undefined);
}

/** `root` and the processes below it. */
export function treeOf(root: number, procs: readonly Proc[]): Proc[] {
  const children = new Map<number, Proc[]>();
  for (const proc of procs) {
    const siblings = children.get(proc.ppid);
    if (siblings === undefined) children.set(proc.ppid, [proc]);
    else siblings.push(proc);
  }
  const tree = procs.filter((proc) => proc.pid === root);
  for (let i = 0; i < tree.length; i++) tree.push(...(children.get((tree[i] as Proc).pid) ?? []));
  return tree;
}

/**
 * Reads a command's process tree every `everyMs` while it runs: the CPU its processes gained between readings, as a
 * share of the machine, and the memory they held. A reading that isn't done when the next is due is let be; one that
 * fails counts for nothing.
 */
export class Sampler {
  readonly #pid: number;
  readonly #read: () => Promise<Proc[]>;
  readonly #cores: number;
  readonly #now: () => number;
  readonly #shares: number[] = [];
  /** The CPU time the readings saw the tree gain: all of it, but what lived and ended between two. */
  #seenMs = 0;
  /** Whether a reading found the tree: then what it saw is known, though it be no CPU at all. */
  #found = false;
  #peak = 0;
  /** Each process's CPU time at the last reading that found it, which reading that was, and when. */
  #last = new Map<number, { cpuMs: number; reading: number; at: number }>();
  #readings = 0;
  #lastAt: number;
  #reading = false;
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    pid: number,
    {
      read = () => readProcs(),
      cores = cpus().length,
      now = () => performance.now(),
    }: { read?: () => Promise<Proc[]>; cores?: number; now?: () => number } = {},
  ) {
    this.#pid = pid;
    this.#read = read;
    this.#cores = Math.max(1, cores);
    this.#now = now;
    this.#lastAt = now();
  }

  /** Reads now and then, every `everyMs`, until `stop`. */
  start(everyMs = SAMPLE_MS): void {
    this.#timer = setInterval(() => void this.sample(), everyMs);
    this.#timer.unref?.();
  }

  /** Takes one reading, unless one is still going. */
  async sample(): Promise<void> {
    if (this.#reading) return;
    this.#reading = true;
    try {
      const tree = treeOf(this.#pid, await this.#read());
      if (tree.length === 0) return;
      this.#found = true;
      const at = this.#now();
      // A process no recent reading found started since: all its CPU time is new.
      // Each process's gain is over the time since the reading that last found it: a missed one's spans two.
      let rate = 0;
      for (const p of tree) {
        const last = this.#last.get(p.pid);
        const gained = Math.max(0, p.cpuMs - (last?.cpuMs ?? 0));
        const since = last?.at ?? this.#lastAt;
        this.#seenMs += gained;
        if (at > since) rate += gained / (at - since);
      }
      if (at > this.#lastAt) this.#shares.push(share(rate / this.#cores));
      this.#peak = Math.max(
        this.#peak,
        tree.reduce((sum, p) => sum + p.rssBytes, 0),
      );
      // A process this reading missed (its /proc read failed) keeps its last time for one reading: back in the next,
      // only its gain counts. Missed twice, it ended: its pid may be another process's later, whose time is all new.
      const reading = ++this.#readings;
      const kept = [...this.#last].filter(([, last]) => last.reading === reading - 1);
      this.#last = new Map([...kept, ...tree.map((p) => [p.pid, { cpuMs: p.cpuMs, reading, at }] as const)]);
      this.#lastAt = at;
    } catch {
      // A reading that fails is let go: measuring never fails the run.
    } finally {
      this.#reading = false;
    }
  }

  /**
   * Stops reading, and says what it found. The average is the command's CPU time over `ranMs`: the more of `cpuMs`,
   * from the system once it ended (it counts the processes the command waited for, not one it left running or
   * killed), and what the readings saw (not a process that lived between two).
   */
  stop(ranMs: number, cpuMs?: number): Usage {
    clearInterval(this.#timer);
    const shares = this.#shares;
    const known = cpuMs !== undefined || this.#found;
    const average = known && ranMs > 0 ? share(Math.max(cpuMs ?? 0, this.#seenMs) / ranMs / this.#cores) : null;
    return {
      cpuP95: shares.length >= MIN_SAMPLES ? percentile(shares, 0.95) : null,
      cpuAvg: average,
      peakRss: this.#peak > 0 ? this.#peak : null,
    };
  }
}

/** A share of the machine, from 0 to 1: times read a moment apart can say a little more than all of it. */
function share(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/** The machine's cores' times so far: how long they were busy, and in all. */
export function coreTimes(read: () => ReturnType<typeof cpus> = cpus): { busy: number; total: number } {
  let [busy, total] = [0, 0];
  for (const { times } of read()) {
    const all = times.user + times.nice + times.sys + times.idle + times.irq;
    busy += all - times.idle;
    total += all;
  }
  return { busy, total };
}

/** How long the agent keeps the machine's readings. */
export const LOAD_KEEP_MS = 24 * 3600_000;
/** How often it reads the machine. */
export const LOAD_EVERY_MS = 5000;

/**
 * How busy the machine was, read every `LOAD_EVERY_MS` and kept for a day: the mean over a stretch (a job's wait).
 * It keeps nothing of the jobs: asked for a stretch, it says the mean of its readings in it.
 */
export class MachineLoad {
  readonly #read: () => { busy: number; total: number };
  readonly #now: () => number;
  readonly #readings: { at: number; busy: number }[] = [];
  #last: { busy: number; total: number };
  #timer: ReturnType<typeof setInterval> | undefined;
  #everyMs = LOAD_EVERY_MS;

  constructor({
    read = () => coreTimes(),
    now = Date.now,
  }: { read?: () => { busy: number; total: number }; now?: () => number } = {}) {
    this.#read = read;
    this.#now = now;
    this.#last = read();
  }

  start(everyMs = LOAD_EVERY_MS): void {
    // From now: the first reading is of its first stretch, not of the time since it was made.
    this.#last = this.#read();
    this.#everyMs = everyMs;
    this.#timer = setInterval(() => this.sample(), everyMs);
    this.#timer.unref?.();
  }

  stop(): void {
    clearInterval(this.#timer);
  }

  /** Reads how busy the cores were since the last reading. */
  sample(): void {
    const times = this.#read();
    const total = times.total - this.#last.total;
    if (total > 0) {
      const at = this.#now();
      this.#readings.push({ at, busy: share((times.busy - this.#last.busy) / total) });
      while ((this.#readings[0]?.at ?? at) < at - LOAD_KEEP_MS) this.#readings.shift();
    }
    this.#last = times;
  }

  /**
   * The mean of the readings from `from` to `to`. A stretch shorter than a reading may have none: then the last one
   * before it, when that is of the moments just before; nothing otherwise.
   */
  mean(from: number, to: number): number | null {
    const inside = this.#readings.filter((r) => r.at >= from && r.at <= to);
    if (inside.length > 0) return inside.reduce((sum, r) => sum + r.busy, 0) / inside.length;
    const before = this.#readings.findLast((r) => r.at < from);
    return before !== undefined && before.at >= from - this.#everyMs ? before.busy : null;
  }
}
