import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { archive, checksums, download, formula, notes, TARGETS, type Target } from "../scripts/release.ts";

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
    expect(rb).toContain('libexec.install "towerline-menubar" if OS.mac?');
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
