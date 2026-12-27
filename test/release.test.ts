import { describe, expect, it } from "bun:test";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import {
  APART,
  archive,
  checksums,
  download,
  formula,
  notes,
  npmMain,
  npmPackage,
  npmPlatform,
  TARGETS,
  type Target,
} from "../scripts/release.ts";
import { selfCommand } from "../src/client.ts";

const sums = Object.fromEntries(TARGETS.map((t, i) => [t, String(i).repeat(64)])) as Record<Target, string>;

describe("a release", () => {
  it("has an archive for each target, downloaded from this repository's Releases", () => {
    expect(archive("0.1.0", "darwin-arm64")).toBe("towerline-0.1.0-darwin-arm64.tar.gz");
    expect(download("0.1.0", "linux-x64")).toBe(
      "https://github.com/thiagodmont/towerline/releases/download/v0.1.0/towerline-0.1.0-linux-x64.tar.gz",
    );
    expect(checksums("0.1.0", sums).split("\n")[1]).toBe(`${"1".repeat(64)}  towerline-0.1.0-darwin-x64.tar.gz`);
  });

  it("has a Homebrew formula with each target's archive and checksum, under its platform", () => {
    const rb = formula("0.1.0", sums);
    expect(rb).toContain('version "0.1.0"');
    for (const [i, t] of TARGETS.entries()) {
      expect(rb).toContain(`url "${download("0.1.0", t)}"\n      sha256 "${String(i).repeat(64)}"`);
    }
    // Each platform's block holds its own archives: arm first, then intel.
    const macos = rb.slice(rb.indexOf("on_macos"), rb.indexOf("on_linux"));
    expect(macos.indexOf("darwin-arm64")).toBeLessThan(macos.indexOf("on_intel"));
    expect(macos).not.toContain("linux");
    expect(rb).toContain('bin.install "towerline"');
    expect(rb).toContain('libexec.install "towerline-menubar", "towerline-launcher" if OS.mac?');
    expect(rb).toContain("Installed before 0.29.0? Run that again, once");
    expect(() => formula("0.1.0", { ...sums, "linux-arm64": "" })).toThrow("no SHA-256 for linux-arm64");
  });

  it("has notes, from its section of CHANGELOG.md", () => {
    const changelog = "# Changelog\n\n## 0.2.0\n\n- Cloud targets.\n\n## 0.1.0 (2026-12-14)\n\n- The local queue.\n";
    expect(notes(changelog, "0.1.0")).toStartWith("- The local queue.\n\nInstall: `brew install");
    expect(notes(changelog, "0.2.0")).toStartWith("- Cloud targets.\n\nInstall:");
    expect(() => notes(changelog, "0.1")).toThrow("no section for 0.1");
    expect(() => notes("## 0.3.0\n\n## 0.2.0\n", "0.3.0")).toThrow("section for 0.3.0 is empty");
  });

  it("of this version has its notes written", () => {
    const changelog = readFileSync(join(import.meta.dir, "..", "CHANGELOG.md"), "utf8");
    // Written for people: they name a command, not only the install line every release gets.
    expect(notes(changelog, pkg.version).split("\n\nInstall:")[0]).toMatch(/`towerline [a-z]+/);
  });
});

describe("a binary", () => {
  it("runs nothing of the folder it is in, and reads no `.env` there", () => {
    const dir = mkdtempSync(join(tmpdir(), "tl-apart-"));
    try {
      const bun = (...args: string[]) =>
        Bun.spawnSync([process.execPath, "build", "--compile", ...args], { cwd: dir, stdout: "ignore" }).exitCode;
      const theirs = join(dir, "theirs");
      mkdirSync(theirs);
      writeFileSync(join(dir, "own.ts"), 'console.log("own", process.env.TL_THEIRS);');
      writeFileSync(join(theirs, "bunfig.toml"), 'preload = ["./theirs.ts"]\n');
      writeFileSync(join(theirs, "theirs.ts"), 'console.log("theirs");');
      writeFileSync(join(theirs, ".env"), "TL_THEIRS=yes\n");
      expect(bun(...APART, "own.ts", "--outfile", "own")).toBe(0);
      expect(Bun.spawnSync([join(dir, "own")], { cwd: theirs }).stdout.toString()).toBe("own undefined\n");
      // From its source, by the command it starts itself with.
      const self = selfCommand(join(dir, "own.ts"));
      expect(Bun.spawnSync(self, { cwd: theirs }).stdout.toString()).toBe("own undefined\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("on npm", () => {
  it("is `towerline`, whose launcher runs the binary of one optional package per target", () => {
    const main = npmMain("0.8.0", "One queue");
    expect(main).toMatchObject({ name: "towerline", version: "0.8.0", bin: { towerline: "bin/towerline.js" } });
    expect(main.optionalDependencies).toEqual({
      "@towerline/darwin-arm64": "0.8.0",
      "@towerline/darwin-x64": "0.8.0",
      "@towerline/linux-arm64": "0.8.0",
      "@towerline/linux-x64": "0.8.0",
    });
    expect(npmPlatform("0.8.0", "darwin-arm64")).toMatchObject({
      name: npmPackage("darwin-arm64"),
      os: ["darwin"],
      cpu: ["arm64"],
      files: ["towerline", "towerline-menubar", "towerline-launcher", "LICENSE"],
    });
    expect(npmPlatform("0.8.0", "linux-x64")).toMatchObject({
      os: ["linux"],
      cpu: ["x64"],
      files: ["towerline", "LICENSE"],
    });
  });

  const node = Bun.which("node");
  it.skipIf(node === null)(
    "runs the binary as itself: its arguments, exit code and signals; says when there is none",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "tl-npm-"));
      try {
        const bin = join(dir, "node_modules", "towerline", "bin");
        mkdirSync(bin, { recursive: true });
        cpSync(join(import.meta.dir, "..", "npm", "towerline.js"), join(bin, "towerline.js"));
        const launcher = join(bin, "towerline.js");
        const run = (...args: string[]) =>
          Bun.spawn([node as string, launcher, ...args], { stdout: "pipe", stderr: "pipe" });
        // No package for this platform: said, and 125 (Towerline failed).
        const none = run("--version");
        expect(await none.exited).toBe(125);
        expect(await new Response(none.stderr).text()).toContain(`no binary for ${process.platform}-${process.arch}`);
        // A binary that says its arguments, exits with the code it is given, and says the signal it got (its loop ends
        // by itself, so a launcher that left it behind fails the test, and leaves nothing running).
        const pkg = join(dir, "node_modules", "@towerline", `${process.platform}-${process.arch}`);
        mkdirSync(pkg, { recursive: true });
        writeFileSync(
          join(pkg, "towerline"),
          '#!/bin/sh\ntrap \'echo "got TERM"; exit 7\' TERM\n[ "$1" = die ] && trap - TERM\necho "$# args"\nfor a in "$@"; do echo "[$a]"; done\nif [ "$1" = wait ] || [ "$1" = die ]; then for i in $(seq 1 60); do sleep 0.05; done; fi\nexit "$1"\n',
        );
        chmodSync(join(pkg, "towerline"), 0o755);
        const ran = run("3", "two words");
        expect(await ran.exited).toBe(3);
        expect(await new Response(ran.stdout).text()).toBe("2 args\n[3]\n[two words]\n");
        // Stopped once it has said its arguments (its loop runs): all it wrote, when it ended.
        const stopped = async (mode: string, proc = run(mode)) => {
          const reader = proc.stdout.getReader();
          let text = "";
          while (!text.includes(`[${mode}]\n`)) {
            const next = await reader.read();
            if (next.done) throw new Error(`it ended before it said its arguments: ${JSON.stringify(text)}`);
            text += new TextDecoder().decode(next.value);
          }
          proc.kill("SIGTERM");
          for (let next = await reader.read(); !next.done; next = await reader.read())
            text += new TextDecoder().decode(next.value);
          return { code: await proc.exited, signal: proc.signalCode, text };
        };
        // SIGTERM passed on: the binary hears it and says how it ended.
        expect(await stopped("wait")).toMatchObject({ code: 7, text: "1 args\n[wait]\ngot TERM\n" });
        // So is one that comes just as the binary starts: here the launcher is held there for a while.
        const held = join(dir, "held.cjs");
        writeFileSync(
          held,
          'const cp = require("node:child_process");\nconst { spawn } = cp;\ncp.spawn = (...args) => {\n  const child = spawn(...args);\n  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);\n  return child;\n};\n',
        );
        const early = Bun.spawn([node as string, "--require", held, launcher, "wait"], {
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(await stopped("wait", early)).toMatchObject({ code: 7, text: "1 args\n[wait]\ngot TERM\n" });
        // A binary that SIGTERM stops: the launcher ends by it too, as the binary did.
        expect((await stopped("die")).signal).toBe("SIGTERM");
        // One whose own loader isn't there, as glibc's on Alpine.
        writeFileSync(join(pkg, "towerline"), "#!/nowhere/ld-linux.so\n");
        const lost = run("--version");
        expect(await lost.exited).toBe(125);
        expect(await new Response(lost.stderr).text()).toMatch(
          process.platform === "linux" ? /can't run .*: it needs glibc/ : /can't run .*ENOENT/,
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
