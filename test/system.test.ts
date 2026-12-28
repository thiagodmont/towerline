import { describe, expect, it } from "bun:test";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { ownAddresses } from "../src/address.ts";
import { descendants, inputOf, lineOf, notify, realSystem, secretOf, unseenOf, writeAll } from "../src/system.ts";
import { until } from "./until.ts";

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

  it("waits no longer for a program that is stopped, though one that it started goes on", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tl-exec-"));
    const [on, began] = [join(dir, "on"), performance.now()];
    writeFileSync(on, "");
    try {
      // The one it starts holds its output open, for as long as this folder is there.
      const script = `(while [ -e "${on}" ]; do sleep 0.1; done) & wait`;
      const running = realSystem().exec(["sh", "-c", script], { signal: AbortSignal.timeout(200) });
      await expect(running).rejects.toThrow("timed out");
      expect(existsSync(on)).toBe(true);
      expect(performance.now() - began).toBeLessThan(30_000);
      await expect(realSystem().exec(["true"], { signal: AbortSignal.abort() })).rejects.toThrow("aborted");
    } finally {
      rmSync(dir, { recursive: true });
    }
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

  it("reads the machine's processes and cores", async () => {
    const sys = realSystem();
    expect((await sys.processes()).some((p) => p.pid === process.pid)).toBe(true);
    expect(sys.cores).toBeGreaterThanOrEqual(1);
  });

  it("starts a program with this terminal and the environment it is given, and says how it ended", async () => {
    const sys = realSystem();
    const ok = sys.spawn(
      ["sh", "-c", '[ "$PWD" = "$WANT" ] && exit "$CODE"'],
      { PATH: process.env.PATH, CODE: "6", WANT: realpathSync(tmpdir()) },
      tmpdir(),
    );
    expect(await ok.exited).toEqual({ code: 6, signal: null });
    expect(ok.cpuMs()).toBeGreaterThanOrEqual(0);
    const slow = sys.spawn(["sleep", "5"], { PATH: process.env.PATH }, sys.cwd);
    expect(slow.pid).toBeGreaterThan(0);
    slow.kill("SIGTERM");
    expect(await slow.exited).toEqual({ code: null, signal: "SIGTERM" });
  });

  it("gives the outputs asked for to the files given, and says whether its own are terminals or one place", async () => {
    const sys = realSystem();
    const path = join(tmpdir(), `tl-sys-${process.pid}`);
    const fd = openSync(path, "w");
    try {
      const child = sys.spawn(["sh", "-c", "echo out; echo err >&2"], { PATH: process.env.PATH }, sys.cwd, {
        stdout: fd,
        stderr: fd,
      });
      expect(await child.exited).toEqual({ code: 0, signal: null });
      expect(readFileSync(path, "utf8")).toBe("out\nerr\n");
    } finally {
      closeSync(fd);
      rmSync(path, { force: true });
    }
    await sys.write("stdout", new Uint8Array());
    expect(sys.terminal("stdout")).toBe(process.stdout.isTTY === true);
    expect([true, false]).toContain(sys.sameOutputs());
    // Asked of a process whose outputs this test sets: one pipe for both (`2>&1`), a pipe each, one file for both.
    const script = join(tmpdir(), `tl-sys-${process.pid}.ts`);
    writeFileSync(
      script,
      `import { realSystem } from "${join(import.meta.dir, "..", "src", "system.ts")}";
       const sys = realSystem();
       console.log(JSON.stringify([sys.terminal("stdout"), sys.terminal("stderr"), sys.sameOutputs()]));`,
    );
    const asked = async (how: string) => {
      const proc = Bun.spawn(["sh", "-c", `"${process.execPath}" "${script}" ${how}`], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const out = await new Response(proc.stdout).text();
      await proc.exited;
      return JSON.parse(out.trim().split("\n")[0] as string);
    };
    const file = join(tmpdir(), `tl-sys-out-${process.pid}`);
    try {
      expect(await asked("2>&1")).toEqual([false, false, true]);
      expect(await asked("")).toEqual([false, false, false]);
      expect(await asked(`>"${file}" 2>&1; cat "${file}"`)).toEqual([false, false, false]);
    } finally {
      rmSync(script, { force: true });
      rmSync(file, { force: true });
    }
  });

  it("writes all the bytes, however few a write takes, and waits for an output that is full for now", async () => {
    const calls: [number, number][] = [];
    let busy = true;
    await writeAll(9, new Uint8Array(5), async (_fd, _bytes, at, length) => {
      if (busy) {
        busy = false;
        throw Object.assign(new Error("busy"), { code: "EAGAIN" });
      }
      calls.push([at, length]);
      return Math.min(2, length);
    });
    expect(calls).toEqual([
      [0, 5],
      [2, 3],
      [4, 1],
    ]);
    const gone = Object.assign(new Error("gone"), { code: "EPIPE" });
    await expect(
      writeAll(9, new Uint8Array(1), async () => {
        throw gone;
      }),
    ).rejects.toBe(gone);
  });

  it("writes to its outputs, and says when no one reads them", async () => {
    const script = `
      import { realSystem } from "${join(import.meta.dir, "..", "src", "system.ts")}";
      const sys = realSystem();
      await sys.write("stdout", new TextEncoder().encode("to out\\n"));
      await sys.write("stderr", new TextEncoder().encode("to err\\n"));
      await Bun.sleep(300);
      try { await sys.write("stdout", new TextEncoder().encode("x".repeat(1 << 20))); } catch (e) { await sys.write("stderr", new TextEncoder().encode(e.code + "\\n")); }
    `;
    const proc = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("to out\n");
    await reader.cancel();
    await proc.exited;
    expect(await new Response(proc.stderr).text()).toBe("to err\nEPIPE\n");
  });

  it("stops a shell's commands with it, not only the shell", async () => {
    const sys = realSystem();
    // The shell waits on its sleep (it doesn't exec it): stopping the shell alone would leave the sleep running.
    const shell = sys.spawn(["sh", "-c", "sleep 300; true"], { PATH: process.env.PATH }, sys.cwd);
    const below = await until(() => {
      const found = descendants(shell.pid);
      return found.length > 0 && found;
    });
    expect(below.length).toBe(1);
    shell.kill("SIGTERM");
    expect(await shell.exited).toEqual({ code: null, signal: "SIGTERM" });
    // Ended: signaling it again does nothing (its pid may be another process's by now).
    shell.kill("SIGTERM");
    await until(() => !alive(below[0] as number));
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

describe("a notification", () => {
  it("is shown through osascript on macOS, its words as arguments; not elsewhere, nor when turned off", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tl-notify-"));
    try {
      const fake = join(dir, "osascript");
      const said = join(dir, "said");
      writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > '${said}'\n`);
      chmodSync(fake, 0o755);
      await notify("Towerline", 'a "quoted" end', "darwin", {}, fake);
      expect(readFileSync(said, "utf8")).toBe(
        [
          "-e",
          "on run argv",
          "-e",
          "display notification (item 2 of argv) with title (item 1 of argv)",
          "-e",
          "end run",
          "Towerline",
          'a "quoted" end',
          "",
        ].join("\n"),
      );
      rmSync(said);
      await notify("Towerline", "x", "linux", {}, fake);
      await notify("Towerline", "x", "darwin", { TOWERLINE_NOTIFY: "0" }, fake);
      expect(existsSync(said)).toBe(false);
      await notify("Towerline", "x", "darwin", {}, join(dir, "missing"));
      // The real one, turned off: a test shows nothing on the desktop.
      const before = process.env.TOWERLINE_NOTIFY;
      process.env.TOWERLINE_NOTIFY = "0";
      try {
        await realSystem().notify("Towerline", "x");
      } finally {
        if (before === undefined) delete process.env.TOWERLINE_NOTIFY;
        else process.env.TOWERLINE_NOTIFY = before;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("what is typed", () => {
  it("is read to its end", async () => {
    const given = new PassThrough();
    given.write("one\n");
    given.end("two");
    expect(await inputOf(given)).toBe("one\ntwo");
  });

  it("is read a line at a time, and is nothing once it ends", async () => {
    const typed = new PassThrough();
    typed.write("tl_one\nmore\n");
    expect(await lineOf(0, typed)).toBe("tl_one");
    // What was there before the question, and what came too soon after it, is no answer to it.
    const ahead = new PassThrough();
    ahead.write("y\n");
    const answer = lineOf(1000, ahead);
    await Bun.sleep(20);
    ahead.write("y\n");
    await Bun.sleep(1500);
    ahead.write("n\n");
    expect(await answer).toBe("n");
    const ended = new PassThrough();
    ended.end();
    expect(await lineOf(0, ended)).toBeUndefined();
    expect(ended.readableEnded).toBe(true);
    expect(await lineOf(0, ended)).toBeUndefined();
  });

  it("is hidden when it is a key: read a key at a time, until Enter", async () => {
    const raw: boolean[] = [];
    const typed = Object.assign(new PassThrough(), { setRawMode: (is: boolean) => raw.push(is) });
    const ends = typed.listenerCount("end");
    const types = async (...keys: string[]) => {
      const line = secretOf(undefined, typed);
      expect(raw.splice(0)).toEqual([true]);
      for (const key of keys) typed.write(key);
      const said = await line;
      expect([raw.splice(0), typed.isPaused(), typed.listenerCount("data")]).toEqual([[false], true, 0]);
      return said;
    };
    expect(await types("abX\u007f", "c\td", "\r")).toBe("abcd");
    // An arrow, Delete and Alt with a letter are of no key, also when they come in pieces.
    expect(await types("a\u001b[Db\u001b[3~c", "\u001b", "[1;5", "Cd\u001bOPe\u001bxf", "\r")).toBe("abcdef");
    expect(await types("ab\u001b[", "\r")).toBe("ab");
    expect(await types("\n")).toBe("");
    // Given up with Ctrl-C or Ctrl-D, or by who closes the terminal.
    expect([await types("ab\u0003"), await types("\u0004")]).toEqual([undefined, undefined]);
    // Or by what the command is told, before or as it asks.
    const stopped = new AbortController();
    const given = secretOf(stopped.signal, typed);
    typed.write("ab");
    stopped.abort();
    expect([await given, await secretOf(stopped.signal, typed)]).toEqual([undefined, undefined]);
    expect([raw.splice(0), typed.isPaused(), typed.listenerCount("data"), typed.listenerCount("end")]).toEqual([
      ...[[true, false, true, false], true, 0, ends],
    ]);
    const closed = secretOf(undefined, typed);
    typed.end("ab");
    expect(await closed).toBeUndefined();
  });
});

describe("what is typed from a command's first question for a key to its last", () => {
  /** A terminal, and each change of whether it shows what is typed. */
  const terminal = () => {
    const raw: boolean[] = [];
    const typed = Object.assign(new PassThrough(), {
      isRaw: false,
      setRawMode(is: boolean) {
        if (is !== typed.isRaw) raw.push(is);
        typed.isRaw = is;
      },
    });
    const left = () => [typed.isRaw, typed.isPaused(), typed.listenerCount("data"), typed.listenerCount("end")];
    return { raw, typed, left, before: typed.listenerCount("end") };
  };

  it("is shown nowhere, and between two questions it is kept by nobody", async () => {
    const { raw, typed, left, before } = terminal();
    const given = await unseenOf(async () => {
      expect(raw).toEqual([true]);
      const first = secretOf(undefined, typed);
      typed.write("one\r");
      const keys = [await first];
      for (const soon of ["too-soon\r", "again\r", "ha"]) typed.write(soon);
      await Bun.sleep(20);
      const second = secretOf(undefined, typed);
      typed.write("two\r");
      return [...keys, await second];
    }, typed);
    expect(given).toEqual(["one", "two"]);
    expect([raw, left()]).toEqual([
      [true, false],
      [false, true, 0, before],
    ]);
  });

  it("ends with what asks, with Ctrl-C between two questions, or with the terminal", async () => {
    const { typed, left, before } = terminal();
    await expect(unseenOf(() => Promise.reject(new Error("no answer")), typed)).rejects.toThrow("no answer");
    expect(left()).toEqual([false, true, 0, before]);
    const never = () => unseenOf(() => new Promise(() => {}), typed);
    const stopped = never();
    typed.write("ab\u0003");
    expect(await stopped).toBeUndefined();
    expect(left()).toEqual([false, true, 0, before]);
    // Ctrl-C to a question is that one's to say.
    const said = unseenOf(async () => {
      const key = secretOf(undefined, typed);
      typed.write("ab\u0003");
      return ["said", await key];
    }, typed);
    expect(await said).toEqual(["said", undefined]);
    const closed = never();
    typed.end();
    expect(await closed).toBeUndefined();
  });
});

describe("this machine's address", () => {
  it("is the one it reaches its network by", async () => {
    expect(await realSystem().addresses()).toEqual(await ownAddresses());
  });
});
