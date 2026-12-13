import { existsSync, statfsSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { selfCommand } from "./client.ts";

/** What a command needs from the machine it runs on: real by default, made up in tests. */
export interface System {
  env: Readonly<Record<string, string | undefined>>;
  platform: string;
  home: string;
  uid: number;
  /** How to start this program again (`selfCommand`). */
  self: readonly string[];
  /** Runs a program to its end and says how it went. */
  exec(command: readonly string[]): Promise<{ code: number; out: string; err: string }>;
  /** Resolves when this process is asked to stop (SIGINT, SIGTERM). */
  stopped(): Promise<void>;
  /** The folder this process runs in. */
  cwd: string;
  /** The space free for this user on the filesystem of `path`, in bytes. */
  freeBytes(path: string): number;
  /**
   * Hears the signals that ask this process to stop, instead of stopping it, until the returned function is called.
   */
  onSignal(handler: (signal: StopSignal) => void): () => void;
  /** Starts a program in the folder `cwd`, with this process's terminal (its input and output) and environment `env`. */
  spawn(command: readonly string[], env: Readonly<Record<string, string | undefined>>, cwd: string): Child;
}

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
}

/** The system's `ps`, by its path: not one found on PATH, which may hold a program someone else put there. */
const PS = ["/bin/ps", "/usr/bin/ps"].find((path) => existsSync(path)) ?? "/bin/ps";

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

export function realSystem(): System {
  return {
    env: process.env,
    platform: process.platform,
    home: homedir(),
    uid: userInfo().uid,
    self: selfCommand(),
    async exec(command) {
      const proc = Bun.spawn([...command], { stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { code, out, err };
    },
    cwd: process.cwd(),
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
    spawn(command, env, cwd) {
      const proc = Bun.spawn([...command], { stdio: ["inherit", "inherit", "inherit"], env: { ...env }, cwd });
      return {
        pid: proc.pid,
        exited: proc.exited.then(() => ({
          code: proc.exitCode,
          signal: proc.signalCode === null ? null : String(proc.signalCode),
        })),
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
