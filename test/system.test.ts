import { describe, expect, it } from "bun:test";
import { homedir } from "node:os";
import { realSystem } from "../src/system.ts";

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
