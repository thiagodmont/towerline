import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pipe } from "../src/pipe.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-pipe-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function all(pipe: Pipe): Promise<string> {
  let text = "";
  for await (const bytes of pipe.read()) text += new TextDecoder().decode(bytes);
  return text;
}

describe("a command's pipe", () => {
  it("is a real pipe, which leaves nothing behind in its folder, and ends when the command's ends close", async () => {
    const pipe = Pipe.open(dir);
    expect(readdirSync(dir)).toEqual([]);
    const child = Bun.spawn(["sh", "-c", "[ -p /dev/stdout ] && echo pipe; sleep 0.05; echo b > /dev/stdout"], {
      stdio: ["ignore", pipe.writer, "inherit"],
    });
    pipe.closeWriter();
    pipe.closeWriter();
    expect(await all(pipe)).toBe("pipe\nb\n");
    expect(await child.exited).toBe(0);
    pipe.close();
    pipe.close();
  });

  it("stops being read once closed, and a command that writes to it then gets SIGPIPE", async () => {
    const pipe = Pipe.open(dir);
    const child = Bun.spawn(["yes"], { stdio: ["ignore", pipe.writer, "ignore"] });
    pipe.closeWriter();
    for await (const bytes of pipe.read()) {
      expect(bytes.length).toBeGreaterThan(0);
      pipe.close();
    }
    expect(await child.exited).toBe(141);
    expect(child.signalCode).toBe("SIGPIPE");
  });

  it("finishes soon after its command, though a process it left holds it open, or writes on", async () => {
    // Neither is waited for: the first would end in 5 minutes, the second never.
    for (const left of ["sleep 300", "yes"]) {
      const [pipe, pid] = [Pipe.open(dir), join(dir, "left")];
      const child = Bun.spawn(["sh", "-c", `echo a; ${left} & echo $! > '${pid}'`], {
        stdio: ["ignore", pipe.writer, "ignore"],
      });
      pipe.closeWriter();
      await child.exited;
      pipe.finish(200);
      let read = 0;
      for await (const bytes of pipe.read()) read += bytes.length;
      expect(read).toBeGreaterThan(0);
      process.kill(Number(readFileSync(pid, "utf8")));
      pipe.close();
    }
  });

  it("says when what is in it can't be read", async () => {
    const pipe = Pipe.open(dir, {
      read: async () => {
        throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      },
    });
    await expect(all(pipe)).rejects.toThrow("EIO");
    pipe.close();
  });

  it("says why it can't be made", () => {
    expect(() => Pipe.open(join(dir, "none"))).toThrow();
    expect(() => Pipe.open(dir, { mkfifo: "/usr/bin/false" })).toThrow("`mkfifo` failed");
    expect(readdirSync(dir)).toEqual([]);
  });
});
