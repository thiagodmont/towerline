import { describe, expect, it } from "bun:test";
import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { descendants, realSystem } from "../src/system.ts";

describe("the real system", () => {
  it("is this process's machine", () => {
    const sys = realSystem();
    expect(sys).toMatchObject({ env: process.env, platform: process.platform, home: homedir() });
    expect(sys.uid).toBe(process.getuid?.() ?? sys.uid);
    expect(sys.self[0]).toBe(process.execPath);
  });

  it("runs a program to its end, with its output and exit code", async () => {
    expect(await realSystem().exec(["sh", "-c", "echo out; echo err >&2; exit 3"])).toEqual({
      code: 3,
      out: "out\n",
      err: "err\n",
    });
  });

  it("says when the process is asked to stop, by SIGTERM or SIGINT, and stops listening then", async () => {
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      const before = process.listenerCount(signal);
      const stopped = realSystem().stopped();
      process.emit(signal);
      await stopped;
      expect(process.listenerCount("SIGINT")).toBe(signal === "SIGINT" ? before : process.listenerCount("SIGINT"));
      expect(process.listenerCount(signal)).toBe(before);
    }
  });
});

describe("the real system, for towerline run", () => {
  it("runs in this folder, and says how much space is free there", () => {
    const sys = realSystem();
    expect(sys.cwd).toBe(process.cwd());
    expect(sys.freeBytes(sys.cwd)).toBeGreaterThan(0);
  });

  it("hears the stop signals instead of stopping, until it stops listening", () => {
    const heard: string[] = [];
    const off = realSystem().onSignal((signal) => heard.push(signal));
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.emit(signal);
    off();
    expect(heard).toEqual(["SIGINT", "SIGTERM", "SIGHUP"]);
    expect(process.listenerCount("SIGHUP")).toBe(0);
  });

  it("starts a program with this terminal and the environment it is given, and says how it ended", async () => {
    const sys = realSystem();
    const ok = sys.spawn(
      ["sh", "-c", '[ "$PWD" = "$WANT" ] && exit "$CODE"'],
      { PATH: process.env.PATH, CODE: "6", WANT: realpathSync(tmpdir()) },
      tmpdir(),
    );
    expect(await ok.exited).toEqual({ code: 6, signal: null });
    const slow = sys.spawn(["sleep", "5"], { PATH: process.env.PATH }, sys.cwd);
    expect(slow.pid).toBeGreaterThan(0);
    slow.kill("SIGTERM");
    expect(await slow.exited).toEqual({ code: null, signal: "SIGTERM" });
  });

  it("stops a shell's commands with it, not only the shell", async () => {
    const sys = realSystem();
    // The shell waits on its sleep (it doesn't exec it): stopping the shell alone would leave the sleep running.
    const shell = sys.spawn(["sh", "-c", "sleep 30; true"], { PATH: process.env.PATH }, sys.cwd);
    let below: number[] = [];
    for (const end = Date.now() + 2000; below.length === 0 && Date.now() < end; ) {
      await Bun.sleep(20);
      below = descendants(shell.pid);
    }
    expect(below.length).toBe(1);
    shell.kill("SIGTERM");
    expect(await shell.exited).toEqual({ code: null, signal: "SIGTERM" });
    // Ended: signaling it again does nothing (its pid may be another process's by now).
    shell.kill("SIGTERM");
    for (const end = Date.now() + 2000; alive(below[0] as number) && Date.now() < end; ) await Bun.sleep(20);
    expect(alive(below[0] as number)).toBe(false);
    expect(descendants(2 ** 22 + 12345)).toEqual([]);
    // Without `ps` (or when it fails), none are known: the command itself is still signaled.
    expect(descendants(process.pid, ["no-such-ps-xyz"])).toEqual([]);
    expect(descendants(process.pid, ["sh", "-c", "exit 1"])).toEqual([]);
  });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
