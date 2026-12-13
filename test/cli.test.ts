import { describe, expect, it } from "bun:test";
import { cli, EXIT } from "../src/cli.ts";
import { VERSION } from "../src/version.ts";

async function call(...args: string[]) {
  let out = "";
  let err = "";
  const code = await cli(args, { out: (t) => (out += t), err: (t) => (err += t) });
  return { code, out, err };
}

describe("the command line", () => {
  it("shows its help with no command, --help, -h or help", async () => {
    for (const args of [[], ["--help"], ["-h"], ["help"]]) {
      const { code, out, err } = await call(...args);
      expect(code).toBe(EXIT.ok);
      expect(out).toContain("Usage:");
      expect(err).toBe("");
    }
  });

  it("says its version, from package.json", async () => {
    const { code, out } = await call("--version");
    expect(code).toBe(EXIT.ok);
    expect(out).toBe(`${VERSION}\n`);
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("says a planned command isn't built yet, on stderr", async () => {
    const { code, out, err } = await call("run", "--", "true");
    expect(code).toBe(EXIT.error);
    expect(out).toBe("");
    expect(err).toContain("isn't built yet");
  });

  it("refuses an unknown command as a usage mistake", async () => {
    const { code, err } = await call("launch");
    expect(code).toBe(EXIT.usage);
    expect(err).toContain("unknown command `launch`");
  });
});

describe("the program", () => {
  it("runs as a process and exits with the command's code", async () => {
    const proc = Bun.spawn([process.execPath, `${import.meta.dir}/../src/main.ts`, "--version"], { stdout: "pipe" });
    expect(await proc.exited).toBe(0);
    expect(await new Response(proc.stdout).text()).toBe(`${VERSION}\n`);
  });
});
