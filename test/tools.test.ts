import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realSystem } from "../src/system.ts";
import { Installer, type InstallerOptions, MISE } from "../src/tools.ts";

let dir: string;
let archive: Uint8Array;
let sum: string;

/**
 * A mise that keeps what it was asked, and with which variables: it installs what it is asked for but `99`, knows a few
 * versions of each tool, and says a folder of its own for each it installed.
 */
const FAKE = `#!/bin/bash
[ "$1" = --no-config ] || { echo "it read the settings of $PWD" >&2; exit 9; }
shift
echo "$*" >> "$MISE_DATA_DIR.asked"
env | grep -E '^(MISE_|GITHUB_|GH_|KEPT)' | sort > "$MISE_DATA_DIR.env"
pwd > "$MISE_DATA_DIR.cwd"
name=\${!#}
case "$1" in
  latest) echo 26.15.1 ;;
  ls-remote)
    case "$name" in
      go) printf '%s\\n' 1.25.9 1.26.6 1.27rc1 1.27.5 ;;
      java) printf '%s\\n' 27.0.1 temurin-17.0.9+9 temurin-21.0.5+11.0.LTS temurin-27.0.0-ea corretto-17.0.17.10.1 temurin-jre-22.0.1+8 ;;
      ruby) ;;
      *) printf '%s\\n' 18.20.1 20.9.0 20.19.4 22.3 24.0.0-rc.1 pypy3.10-7.3.19 27.0.0-alpha.1 9.1.0 ;;
    esac ;;
  install)
    [ "\${name#*@}" = 99 ] && { printf 'mise WARN  a warning\\nmise ERROR bin/x failed\\nmise ERROR Failed to install %s: 404\\nmise ERROR Version: 1\\n' "$name" >&2; exit 1; }
    [ "\${name#*@}" = 95 ] && { printf 'error: no such target\\nnote: what to do\\n' >&2; exit 1; }
    [ "\${name#*@}" = 98 ] && { echo "Killed" >&2; exit 137; }
    [ "\${name#*@}" = 97 ] && exit 3
    [ "\${name#*@}" = 96 ] && exec sleep 30
    mkdir -p "$MISE_DATA_DIR/$name"
    printf '#!/bin/bash\\necho "$*" >> "$RUSTUP_HOME.asked"\\n' > "$MISE_DATA_DIR/$name/rustup"
    chmod +x "$MISE_DATA_DIR/$name/rustup" ;;
  env)
    more=
    case "$name" in
      java@*) more='"JAVA_HOME": "/jdk", ' ;;
      rust@*) more="\\"RUSTUP_HOME\\": \\"$MISE_DATA_DIR.rustup\\", \\"RUSTUP_TOOLCHAIN\\": \\"1.90.0\\", " ;;
    esac
    printf '{%s"PATH": "%s"}\\n' "$more" "$MISE_DATA_DIR/$name:$PATH" ;;
esac
`;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-tools-"));
  mkdirSync(join(dir, "from", "mise", "bin"), { recursive: true });
  writeFileSync(join(dir, "from", "mise", "bin", "mise"), FAKE, { mode: 0o755 });
  Bun.spawnSync(["tar", "-czf", join(dir, "a.tar.gz"), "-C", join(dir, "from"), "mise"]);
  archive = new Uint8Array(readFileSync(join(dir, "a.tar.gz")));
  sum = new Bun.CryptoHasher("sha256").update(archive).digest("hex");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const never = new AbortController().signal;
const data = () => join(dir, "tools", "data");
const lines = (what: string) => readFileSync(`${data()}.${what}`, "utf8").trim().split("\n");

function installer(options: InstallerOptions = {}, env: Record<string, string> = {}) {
  const urls: string[] = [];
  const download = async (url: string) => {
    urls.push(url);
    return archive;
  };
  const sys = { ...realSystem(), env: { PATH: process.env.PATH, ...env } };
  const its = new Installer(join(dir, "tools"), sys, { arch: "x64", sha256: { x64: sum }, download, ...options });
  return { its, urls };
}

describe("the tools of a box", () => {
  it("are installed by one mise, downloaded once and checked, with nothing of the project's or a token", async () => {
    const { its, urls } = installer({}, { KEPT: "1", GITHUB_TOKEN: "no", GH_TOKEN: "no", MISE_ENV: "ci" });
    expect(await its.install("node", "20", {}, never)).toEqual({ paths: [join(data(), "node@20")], env: {} });
    expect(await its.install("java", "21", { distribution: "zulu" }, never)).toEqual({
      paths: [join(data(), "java@zulu-21")],
      env: { JAVA_HOME: "/jdk" },
    });
    expect(urls).toEqual([
      `https://github.com/jdx/mise/releases/download/v${MISE.version}/mise-v${MISE.version}-linux-x64.tar.gz`,
    ]);
    expect(lines("asked")).toEqual([
      "install node@20",
      "env --json node@20",
      "install java@zulu-21",
      "env --json java@zulu-21",
    ]);
    expect(lines("cwd")[0]).toEndWith("/tools");
    const env = lines("env").join("\n");
    expect(env).toContain("KEPT=1");
    expect(env).toContain("MISE_RUBY_COMPILE=false");
    expect(env).not.toMatch(/=no$|MISE_ENV/m);
  });

  it("aren't by one that isn't the release Towerline knows, or for a machine it has none for", async () => {
    const other = installer({ sha256: { x64: "0".repeat(64) } });
    await expect(other.its.install("node", "20", {}, never)).rejects.toThrow("isn't the one Towerline knows");
    expect(existsSync(join(dir, "tools"))).toBe(false);
    await expect(installer({ arch: "riscv64" }).its.install("node", "20", {}, never)).rejects.toThrow("riscv64");
    expect(Object.keys(MISE.sha256)).toEqual(["x64", "arm64"]);
  });

  it("are asked for again when its download fails, twice at most", async () => {
    let tries = 0;
    const slept: number[] = [];
    const flaky = (fails: number) => ({
      sleep: async (ms: number) => void slept.push(ms),
      download: async () => {
        if (++tries <= fails) throw new Error("no network");
        return archive;
      },
    });
    await installer(flaky(2)).its.install("node", "20", {}, never);
    expect([tries, slept]).toEqual([3, [1000, 2000]]);
    tries = 0;
    await expect(installer(flaky(3)).its.install("node", "20", {}, never)).rejects.toThrow("no network");
    tries = 0;
    const stopped = AbortSignal.abort();
    await expect(installer(flaky(3)).its.install("node", "20", {}, stopped)).rejects.toThrow("no network");
    expect(tries).toBe(1);
  });

  it("are the version asked for, as each setup action's inputs say it", async () => {
    const { its } = installer();
    const asked = async (tool: string, version?: string, inputs: Record<string, string> = {}) => {
      rmSync(`${data()}.asked`, { force: true });
      await its.install(tool, version, inputs, never);
      return lines("asked")
        .filter((line) => line.startsWith("install"))
        .map((line) => line.slice("install ".length));
    };
    const table: [string, string | undefined, string][] = [
      ["node", "24", "node@24"],
      ["node", "v24.1.0", "node@24.1.0"],
      ["node", "24.x", "node@24"],
      ["node", "lts/*", "node@lts"],
      ["node", "lts/iron", "node@lts/iron"],
      // The lines of long-term support before the newest one, which is 26 here.
      ["node", "lts/-1", "node@24"],
      ["node", "lts/-2", "node@22"],
      ["node", "latest", "node@latest"],
      ["node", undefined, "node@latest"],
      // The newest in the range, never one before its release.
      ["node", ">=18", "node@22.3"],
      ["node", "^20.1", "node@20.19.4"],
      ["node", "18 || 20", "node@20.19.4"],
      ["pnpm", "11.2.0+sha512.abc", "pnpm@11.2.0"],
      ["python3", "3.13", "python@3.13"],
      ["python3", "pypy-3.10", "python@pypy3.10"],
      ["go", "stable", "go@latest"],
      ["go", "oldstable", "go@1.26"],
      ["ruby", "ruby-3.4.1", "ruby@3.4.1"],
      ["cargo", "nightly", "rust@nightly"],
      ["cargo", "1.90", "rust@1.90"],
      ["java", "1.8", "java@temurin-8"],
      ["java", "21.0.5+11.0.LTS", "java@temurin-21.0.5"],
      // A vendor's own versions, not OpenJDK's.
      ["java", undefined, "java@temurin-21.0.5"],
      ["java", ">=17 <20", "java@temurin-17.0.9"],
      ["uv", "0.9.x", "uv@0.9"],
    ];
    for (const [tool, version, name] of table) expect(await asked(tool, version)).toEqual([name]);
    for (const [distribution, vendor] of [
      ["temurin", "temurin"],
      ["Adopt", "temurin"],
      ["semeru", "semeru-openj9"],
      ["graalvm", "oracle-graalvm"],
      ["corretto", "corretto"],
    ] as const) {
      expect(await asked("java", "21", { distribution })).toEqual([`java@${vendor}-21`]);
    }
    expect(await asked("java", ">=17", { distribution: "corretto" })).toEqual(["java@corretto-17.0.17.10.1"]);
    // Several, one a line: the last is found first.
    expect(await asked("python3", "3.12\n\n3.13\n")).toEqual(["python@3.12", "python@3.13"]);
    const both = await its.install("python3", "3.12\n3.13", {}, never);
    expect(both.paths).toEqual([join(data(), "python@3.13"), join(data(), "python@3.12")]);
    expect(["node", "cargo", "acme", "toString"].map((tool) => its.has(tool))).toEqual([true, true, false, false]);
  });

  it("make Rust's toolchain rustup's default, which a project's own goes before, with what the step adds to it", async () => {
    const { its } = installer();
    const { env } = await its.install("cargo", "1.90", {}, never);
    expect(env).toEqual({ RUSTUP_HOME: `${data()}.rustup` });
    expect(lines("rustup.asked")).toEqual(["default 1.90.0"]);
    // Of several, the first is the default: made so last.
    rmSync(`${data()}.asked`);
    const inputs = { targets: "wasm32-unknown-unknown, x86_64-unknown-linux-musl", components: "rust-src clippy" };
    rmSync(`${data()}.rustup.asked`);
    await its.install("cargo", "1.90, nightly", inputs, never);
    expect(lines("asked").filter((line) => line.startsWith("install"))).toEqual([
      "install rust@nightly",
      "install rust@1.90",
    ]);
    // And only once each has what the step adds: one that fails leaves the default as it was.
    const added = [
      "target add --toolchain 1.90.0 wasm32-unknown-unknown x86_64-unknown-linux-musl",
      "component add --toolchain 1.90.0 rust-src clippy",
    ];
    expect(lines("rustup.asked")).toEqual([...added, ...added, "default 1.90.0"]);
    await expect(its.install("cargo", "1.90", { targets: "--force" }, never)).rejects.toThrow("isn't a name rustup");
    expect(lines("rustup.asked")).toHaveLength(5);
    // Asked again, it is made the default again: another may have been since.
    await its.install("cargo", "1.90, nightly", inputs, never);
    expect(lines("rustup.asked")).toHaveLength(10);
  });

  it("do for a step when their version does, but for what it asks more, or one that another step asked for", async () => {
    const { its } = installer();
    const lacks = (tool: string, asked?: string, inputs: Record<string, string> = {}, said = "1.0") =>
      its.lacks(tool, asked, inputs, said);
    expect(lacks("cargo", "1.90")).toBeUndefined();
    expect(lacks("node", "24", { targets: "x" })).toBeUndefined();
    expect(lacks("cargo", "1.90", { target: "x" })).toBe("maybe without its targets");
    expect(lacks("cargo", "1.90", { targets: "x", components: "y" })).toBe("maybe without its targets and components");
    const temurin = "OpenJDK Runtime Environment Temurin-21.0.5+11 (build 21.0.5+11-LTS)";
    expect(lacks("java", "21", { distribution: "adopt" }, temurin)).toBeUndefined();
    expect(lacks("java", "21", { distribution: "Corretto" }, temurin)).toBe("which doesn't say it is `corretto`");
    // A project's own action names none.
    expect(lacks("java", undefined, {}, "openjdk 21.0.5")).toBeUndefined();
    expect(lacks("node", "lts/*")).toBeUndefined();
    await its.install("node", "18", {}, never);
    expect(["lts/*", "latest", "18", ">=18", undefined].map((asked) => lacks("node", asked))).toEqual([
      "which an earlier step asked for",
      "which an earlier step asked for",
      undefined,
      undefined,
      undefined,
    ]);
    expect(lacks("bun", "latest")).toBeUndefined();
  });

  it("say why one can't be installed", async () => {
    const { its } = installer();
    const fails = (version: string) => expect(its.install("node", version, {}, never)).rejects;
    await fails("99").toThrow(/^Failed to install node@99: 404$/);
    await fails("98").toThrow(/^Killed$/);
    await fails("95").toThrow(/^error: no such target$/);
    await fails("97").toThrow(/mise-program` exited with 3$/);
    await fails(">=90").toThrow("no version of it is in the range `>=90`");
    await expect(its.install("ruby", ">=3", {}, never)).rejects.toThrow("in the range");
    await expect(its.install("java", undefined, { distribution: "none" }, never)).rejects.toThrow(
      "none of its versions",
    );
    // Never one of mise's own ways to say where a tool is from.
    for (const version of ["path:/tmp/x", "ref:main", "-v"]) await fails(version).toThrow("isn't a version");
    await expect(its.install("java", "21", { distribution: "ref:x" }, never)).rejects.toThrow("isn't a version");
  });

  it("stop being installed when their step is stopped", async () => {
    const { its } = installer();
    await its.install("node", "20", {}, never);
    const began = performance.now();
    await expect(its.install("node", "96", {}, AbortSignal.timeout(200))).rejects.toThrow();
    expect(performance.now() - began).toBeLessThan(20_000);
  });
});
