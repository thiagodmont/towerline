import { existsSync, fstatSync, statfsSync, write } from "node:fs";
import { cpus, homedir, userInfo } from "node:os";
import { createInterface } from "node:readline";
import { text as readAll } from "node:stream/consumers";
import { isatty } from "node:tty";
import { ownAddresses } from "./address.ts";
import { selfCommand } from "./client.ts";
import { type Proc, readProcs } from "./usage.ts";

/** How `exec` runs a program, when not as this process runs. */
export interface ExecOptions {
  env?: Readonly<Record<string, string | undefined>>;
  cwd?: string;
  signal?: AbortSignal;
}

/** What a command needs from the machine it runs on: real by default, made up in tests. */
export interface System {
  env: Readonly<Record<string, string | undefined>>;
  platform: string;
  /** Its processor: this process's, unless said. */
  arch?: string;
  home: string;
  uid: number;
  /** How to start this program again (`selfCommand`). */
  self: readonly string[];
  /** Runs a program to its end and says how it went: with another environment or folder, until `signal` stops it. */
  exec(command: readonly string[], options?: ExecOptions): Promise<{ code: number; out: string; err: string }>;
  /** Resolves when this process is asked to stop (SIGINT, SIGTERM). */
  stopped(): Promise<void>;
  /** The folder this process runs in. */
  cwd: string;
  /** Makes `dir` this process's own folder: the agent's, which outlives the one it was started from. */
  enter(dir: string): void;
  /** The space free for this user on the filesystem of `path`, in bytes. */
  freeBytes(path: string): number;
  /**
   * Hears the signals that ask this process to stop, instead of stopping it, until the returned function is called.
   */
  onSignal(handler: (signal: StopSignal) => void): () => void;
  /**
   * Starts a program in the folder `cwd`, with this process's terminal (its input and output) and environment `env`.
   * The outputs in `outputs` go to those file descriptors instead.
   */
  spawn(
    command: readonly string[],
    env: Readonly<Record<string, string | undefined>>,
    cwd: string,
    outputs?: Partial<Record<Output, number>>,
  ): Child;
  /** Whether this process's `output`, or its input, is a terminal. */
  terminal(stream: Output | "stdin"): boolean;
  /** All of this process's input, to its end. */
  input(): Promise<string>;
  /** The next line of this process's input, but for those there within `aheadMs`; nothing when it ends without one. */
  line(aheadMs?: number): Promise<string | undefined>;
  /** A line that is typed at the terminal and isn't shown (a key), or nothing when whoever types gives it up, or on `signal`. */
  secret(signal?: AbortSignal): Promise<string | undefined>;
  /**
   * What `work` gives, with nothing shown of what is typed at the terminal from its first question for a key to its last: what
   * is typed between two of them is kept by nobody. Nothing when whoever types gives it up there.
   */
  unseen<T>(work: () => Promise<T>): Promise<T | undefined>;
  /** Where others may reach this machine (`ownAddresses`). */
  addresses(): Promise<string[]>;
  /** Every process now, for measuring a command (`Sampler`): none when the system can't say. */
  processes(): Promise<Proc[]>;
  /** How many cores the machine has. */
  cores: number;
  /** Whether this process's two outputs go into one pipe. */
  sameOutputs(): boolean;
  /**
   * Writes `bytes` to this process's `output`, all of them, without holding up the rest of the process meanwhile;
   * fails when it can't (`EPIPE`: no one reads it).
   */
  write(output: Output, bytes: Uint8Array): Promise<void>;
  /**
   * Shows a notification on the desktop, where Towerline knows how (macOS); nothing elsewhere, or with
   * `TOWERLINE_NOTIFY=0`. Never fails.
   */
  notify(title: string, text: string): Promise<void>;
}

/** A process's two outputs. */
export type Output = "stdout" | "stderr";

/** The signals that ask a process to stop. */
export const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
export type StopSignal = (typeof STOP_SIGNALS)[number];

/** A program started by `System.spawn`. */
export interface Child {
  pid: number;
  /** How it ended: its exit code, or the signal that stopped it. */
  exited: Promise<{ code: number | null; signal: string | null }>;
  /** Signals it and every process it started: a shell's children would go on without their shell otherwise. */
  kill(signal: StopSignal): void;
  /** Once it ended: its CPU time, and that of the processes it waited for; nothing when the system doesn't say. */
  cpuMs(): number | undefined;
}

const FD: Record<Output, number> = { stdout: 1, stderr: 2 };

/**
 * Writes all of `bytes` to `fd`, however few each write takes; fails as a write fails (`EPIPE`), but an output
 * another process made non-blocking, full for now (`EAGAIN`), is waited for as a blocking one would be. A write waits
 * off the event loop: a reader that is slow to read holds up only this.
 */
export async function writeAll(
  fd: number,
  bytes: Uint8Array,
  write: (fd: number, bytes: Uint8Array, at: number, length: number) => Promise<number> = writeOff,
): Promise<void> {
  for (let at = 0; at < bytes.length; ) {
    try {
      at += await write(fd, bytes, at, bytes.length - at);
    } catch (error) {
      if ((error as { code?: unknown }).code !== "EAGAIN") throw error;
      await Bun.sleep(1);
    }
  }
}

function writeOff(fd: number, bytes: Uint8Array, at: number, length: number): Promise<number> {
  return new Promise((resolve, reject) => {
    write(fd, bytes, at, length, null, (error, written) => (error === null ? resolve(written) : reject(error)));
  });
}

/** The system's `ps`, by its path: not one found on PATH, which may hold a program someone else put there. */
export const PS = ["/bin/ps", "/usr/bin/ps"].find((path) => existsSync(path)) ?? "/bin/ps";

/**
 * The processes below `pid` (its children, theirs, and so on), from `ps`, as they are now; none when `ps` can't say
 * (a machine without it): then only `pid` itself is signaled.
 */
export function descendants(pid: number, ps: readonly string[] = [PS, "-A", "-o", "pid=", "-o", "ppid="]): number[] {
  let listed: string;
  try {
    const result = Bun.spawnSync([...ps], { stderr: "ignore" });
    if (result.exitCode !== 0) return [];
    listed = result.stdout.toString();
  } catch {
    return [];
  }
  const children = new Map<number, number[]>();
  for (const line of listed.split("\n")) {
    const [child, parent] = line.trim().split(/\s+/).map(Number);
    if (child === undefined || parent === undefined || Number.isNaN(parent)) continue;
    children.set(parent, [...(children.get(parent) ?? []), child]);
  }
  const found: number[] = [];
  for (let queue = [pid]; queue.length > 0; ) {
    const next = children.get(queue.shift() as number) ?? [];
    found.push(...next);
    queue.push(...next);
  }
  return found;
}

/**
 * Shows a notification through AppleScript on macOS, its words given as arguments (never as part of the script). One
 * that doesn't show in 5 s is let go.
 */
export async function notify(
  title: string,
  text: string,
  platform: string = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
  osascript = "/usr/bin/osascript",
): Promise<void> {
  if (platform !== "darwin" || env.TOWERLINE_NOTIFY === "0") return;
  try {
    const script = ["on run argv", "display notification (item 2 of argv) with title (item 1 of argv)", "end run"];
    const proc = Bun.spawn([osascript, ...script.flatMap((line) => ["-e", line]), title, text], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      timeout: 5000,
    });
    await proc.exited;
  } catch {
    // No osascript: no notification.
  }
}

/** All of `input`, to its end. */
export const inputOf = (input: NodeJS.ReadableStream = process.stdin): Promise<string> => readAll(input);

/** The next line of `input` that comes after `aheadMs`; nothing when it ends without one. */
export function lineOf(aheadMs = 0, input: NodeJS.ReadableStream = process.stdin): Promise<string | undefined> {
  // Ended before: it says so no more.
  if ("readableEnded" in input && input.readableEnded) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const lines = createInterface({ input, terminal: false });
    const since = Date.now();
    lines.on("line", (line) => {
      if (Date.now() - since < aheadMs) return;
      resolve(line);
      lines.close();
    });
    lines.once("close", () => resolve(undefined));
  });
}

/** A terminal's input, as far as `secretOf` uses it. */
type Typed = NodeJS.ReadableStream & { isRaw?: boolean; setRawMode(raw: boolean): unknown };

/**
 * What is typed until Enter, shown nowhere: the terminal says each key as it is, so those that edit a line are read here. One that
 * is said in several characters (an arrow, Delete) begins with Escape, and isn't of the line.
 */
export function secretOf(signal?: AbortSignal, input: Typed = process.stdin): Promise<string | undefined> {
  return new Promise((resolve) => {
    let line = "";
    let within: "escape" | "key" | undefined;
    // Within `unseenOf`, the terminal stays as it is.
    const was = input.isRaw === true;
    const end = (said?: string) => {
      signal?.removeEventListener("abort", gaveUp);
      input.off("data", typed);
      input.off("end", gaveUp);
      input.setRawMode(was);
      if (!was) input.pause();
      resolve(said);
    };
    const typed = (keys: Uint8Array | string) => {
      for (const key of String(keys)) {
        if (key === "\r" || key === "\n") return end(line);
        // Ctrl-C and Ctrl-D: no signal comes of them now.
        if (key === "\u0003" || key === "\u0004") return end();
        if (key === "\u001b") within = "escape";
        else if (within === "escape") within = key === "[" || key === "O" ? "key" : undefined;
        else if (within === "key") within = key >= "@" && key <= "~" ? undefined : within;
        else if (key === "\u007f" || key === "\b") line = line.slice(0, -1);
        else if (key >= " ") line += key;
      }
    };
    const gaveUp = () => end();
    input.setRawMode(true);
    input.on("data", typed);
    input.on("end", gaveUp);
    input.resume();
    signal?.addEventListener("abort", gaveUp);
    if (signal?.aborted) end();
  });
}

/** `System.unseen`: the terminal is as `secretOf` has it, all along. */
export async function unseenOf<T>(work: () => Promise<T>, input: Typed = process.stdin): Promise<T | undefined> {
  const gaveUp = Promise.withResolvers<undefined>();
  const stop = () => gaveUp.resolve(undefined);
  // While a question is asked, what is typed is its answer.
  const typed = (keys: Uint8Array | string) => {
    if (input.listenerCount("data") === 1 && /[\u0003\u0004]/.test(String(keys))) stop();
  };
  input.setRawMode(true);
  input.on("data", typed);
  input.on("end", stop);
  input.resume();
  try {
    return await Promise.race([work(), gaveUp.promise]);
  } finally {
    input.off("data", typed);
    input.off("end", stop);
    input.setRawMode(false);
    input.pause();
  }
}

export function realSystem(): System {
  return {
    env: process.env,
    platform: process.platform,
    home: homedir(),
    uid: userInfo().uid,
    self: selfCommand(),
    async exec(command, { env, cwd, signal } = {}) {
      signal?.throwIfAborted();
      const proc = Bun.spawn([...command], {
        stdout: "pipe",
        stderr: "pipe",
        ...(env && { env: { ...env } }),
        ...(cwd !== undefined && { cwd }),
        ...(signal && { signal }),
      });
      const ended = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      // One that is stopped may leave another, which it started, with its pipes open: that one isn't waited for.
      const stopped = Promise.withResolvers<never>();
      const stop = () => stopped.reject(signal?.reason);
      signal?.addEventListener("abort", stop);
      try {
        const [out, err, code] = await Promise.race([ended, stopped.promise]);
        return { code, out, err };
      } finally {
        signal?.removeEventListener("abort", stop);
      }
    },
    cwd: process.cwd(),
    enter: (dir) => process.chdir(dir),
    freeBytes(path) {
      const { bavail, bsize } = statfsSync(path);
      return Number(bavail) * Number(bsize);
    },
    onSignal(handler) {
      const listeners = STOP_SIGNALS.map((signal) => [signal, () => handler(signal)] as const);
      for (const [signal, listener] of listeners) process.on(signal, listener);
      return () => {
        for (const [signal, listener] of listeners) process.off(signal, listener);
      };
    },
    spawn(command, env, cwd, outputs = {}) {
      const proc = Bun.spawn([...command], {
        stdio: ["inherit", outputs.stdout ?? "inherit", outputs.stderr ?? "inherit"],
        env: { ...env },
        cwd,
      });
      return {
        pid: proc.pid,
        exited: proc.exited.then(() => ({
          code: proc.exitCode,
          signal: proc.signalCode === null ? null : String(proc.signalCode),
        })),
        cpuMs: () => {
          const total = proc.resourceUsage()?.cpuTime?.total;
          return total === undefined ? undefined : Number(total) / 1000;
        },
        kill: (signal) => {
          // Ended already: its pid may be another process's now, and so may the processes below that.
          if (proc.exitCode !== null || proc.signalCode !== null) return;
          // Found before any is signaled: a shell that ends leaves its children to another parent.
          const below = descendants(proc.pid);
          proc.kill(signal);
          for (const pid of below) {
            try {
              process.kill(pid, signal);
            } catch {
              // Ended already.
            }
          }
        },
      };
    },
    terminal: (stream) => isatty(stream === "stdin" ? 0 : FD[stream]),
    input: inputOf,
    line: lineOf,
    secret: secretOf,
    unseen: unseenOf,
    addresses: () => ownAddresses(),
    processes: () => readProcs(),
    cores: cpus().length,
    sameOutputs() {
      const [out, err] = [fstatSync(FD.stdout), fstatSync(FD.stderr)];
      // One pipe (`2>&1` into it, a git hook's): a file opened twice (`1<f 2>>f`) may be two ways in, not one.
      return (out.isFIFO() || out.isSocket()) && out.dev === err.dev && out.ino === err.ino;
    },
    write: (output, bytes) => writeAll(FD[output], bytes),
    notify: (title, text) => notify(title, text),
    stopped: () =>
      new Promise((resolve) => {
        const stop = () => {
          process.off("SIGINT", stop);
          process.off("SIGTERM", stop);
          resolve();
        };
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
      }),
  };
}
