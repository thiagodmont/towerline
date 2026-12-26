import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inRange, wantedVersion } from "./actions.ts";
import { get } from "./program.ts";
import type { System } from "./system.ts";

/*
 * The tools a job's setup steps ask for, installed on a machine made for that job alone (a provider's box): never on
 * one of the user's own (docs/plan/boxes.md › The tools of a box).
 */

/** Where a box's tools are installed, which its script says (`jobScript`): without it, none are. */
export const TOOLS_VAR = "TOWERLINE_TOOLS";

/**
 * The one installer, mise: its release, and the SHA-256 of its archive for each kind of machine. Nothing tells of a
 * newer one: docs/plan/boxes.md › The tools of a box says how to change it.
 */
export const MISE = {
  version: "2026.12.18",
  sha256: {
    x64: "242c1857896a8784cc23591a21edbd31cfe868e362946e01e5afee5106bb7b23",
    arm64: "b5879cc14029d1841f5ef1123052fb4ab1ac0feb720ed1a7e4fd034553963e63",
  } as Readonly<Record<string, string>>,
};

/** The programs it installs, by the name it has for each. Any other is the box's own. */
const NAMES: Readonly<Record<string, string>> = {
  node: "node",
  pnpm: "pnpm",
  python3: "python",
  go: "go",
  java: "java",
  bun: "bun",
  deno: "deno",
  ruby: "ruby",
  uv: "uv",
  cargo: "rust",
};

/** setup-java's distributions that it has under another name. */
const JAVA: Readonly<Record<string, string>> = {
  adopt: "temurin",
  "adopt-hotspot": "temurin",
  "adopt-openj9": "semeru-openj9",
  semeru: "semeru-openj9",
  graalvm: "oracle-graalvm",
};

/** What Rust's actions add to a toolchain, by the inputs that name it, and rustup's command for it. */
const RUST_PARTS = [
  { inputs: ["targets", "target"], command: "target" },
  { inputs: ["components"], command: "component" },
];

/** What a tool changes for the steps after it: the folders put first in their `PATH`, and their variables. */
export interface Installed {
  paths: string[];
  env: Record<string, string>;
}

export interface InstallerOptions {
  arch?: string;
  sha256?: Readonly<Record<string, string>>;
  download?: (url: string, signal: AbortSignal) => Promise<Uint8Array>;
  sleep?: (ms: number) => Promise<void>;
}

/** Installs tools into a folder of its own, mise with them, at the first that is asked for. */
export class Installer {
  readonly #dir: string;
  readonly #sys: Pick<System, "env" | "exec">;
  readonly #arch: string;
  readonly #sha256: Readonly<Record<string, string>>;
  readonly #download: (url: string, signal: AbortSignal) => Promise<Uint8Array>;
  readonly #sleep: (ms: number) => Promise<void>;
  #mise: string | undefined;
  /** The programs it installed: what is there of them is its own. */
  readonly #did = new Set<string>();

  constructor(
    dir: string,
    sys: Pick<System, "env" | "exec">,
    {
      arch = process.arch,
      sha256 = MISE.sha256,
      download = (url, signal) => get(url, signal, "mise"),
      sleep = Bun.sleep,
    }: InstallerOptions = {},
  ) {
    this.#dir = dir;
    this.#sys = sys;
    this.#arch = arch;
    this.#sha256 = sha256;
    this.#download = download;
    this.#sleep = sleep;
  }

  /** Whether it can install `tool` (a program's name). */
  has(tool: string): boolean {
    return Object.hasOwn(NAMES, tool);
  }

  /**
   * Why the `tool` that is there may not do for a step, though its version does; nothing when it does. `said` is what it
   * says of its version.
   */
  lacks(
    tool: string,
    asked: string | undefined,
    inputs: Readonly<Record<string, string>>,
    said: string,
  ): string | undefined {
    // `latest` or `stable` is the box's own, or the newest: never the one that another step asked for.
    if (this.#did.has(tool) && asked !== undefined && wantedVersion(asked).kind === "any") {
      return "which an earlier step asked for";
    }
    if (tool === "java" && inputs.distribution && !said.toLowerCase().includes(vendorOf(inputs))) {
      return `which doesn't say it is \`${vendorOf(inputs)}\``;
    }
    const parts = tool === "cargo" ? RUST_PARTS.filter(({ inputs: names }) => names.some((name) => inputs[name])) : [];
    if (parts.length > 0) return `maybe without its ${parts.map(({ command }) => `${command}s`).join(" and ")}`;
    return undefined;
  }

  /**
   * Installs the version of `tool` a step asks for (the newest, when it asks for none in particular), as its setup action
   * would. `asked` may be several: one a line, as setup-python takes them, the last the one `PATH` finds first; or, for
   * Rust, between commas, the first the default. Throws why it can't.
   */
  async install(
    tool: string,
    asked: string | undefined,
    inputs: Readonly<Record<string, string>>,
    signal: AbortSignal,
  ): Promise<Installed> {
    const rust = tool === "cargo";
    const versions = (asked ?? "").split(rust ? /[\s,]+/ : "\n").map((line) => line.trim());
    const wanted = versions.some(Boolean) ? versions.filter(Boolean) : [""];
    // The last one is what the next steps find.
    if (rust) wanted.reverse();
    const mise = await this.#installer(signal);
    const all: Installed = { paths: [], env: {} };
    let makeDefault = async () => {};
    for (const version of wanted) {
      const name = `${NAMES[tool]}@${await this.#version(mise, tool, version, inputs, signal)}`;
      await this.#run([mise, "--no-config", "install", name], signal);
      const { paths, env } = await this.#changes(mise, name, signal);
      // The toolchain is made rustup's default, not the only one: a project's `rust-toolchain.toml` goes before it.
      const { RUSTUP_TOOLCHAIN: toolchain, ...rest } = env;
      if (toolchain !== undefined) {
        const rustup = (...args: string[]) => this.#run([join(paths[0] ?? "", "rustup"), ...args], signal, rest);
        for (const { inputs: names, command } of RUST_PARTS) {
          const parts = names.flatMap((name) => (inputs[name] ?? "").split(/[\s,]+/).filter(Boolean));
          const odd = parts.find((part) => !/^\w[\w.-]*$/.test(part));
          if (odd !== undefined) throw new Error(`\`${odd}\` isn't a name rustup knows`);
          if (parts.length > 0) await rustup(command, "add", "--toolchain", toolchain, ...parts);
        }
        // Once all of it is there: a step that fails leaves the one before as it was.
        makeDefault = async () => void (await rustup("default", toolchain));
      }
      all.paths.unshift(...paths);
      Object.assign(all.env, rest);
    }
    await makeDefault();
    this.#did.add(tool);
    return all;
  }

  /** The version asked for, as mise names it. */
  async #version(
    mise: string,
    tool: string,
    asked: string,
    inputs: Readonly<Record<string, string>>,
    signal: AbortSignal,
  ): Promise<string> {
    const wanted = wantedVersion(asked);
    const vendor = tool === "java" ? `${vendorOf(inputs)}-` : "";
    const newest = (range?: string) => this.#newest(mise, tool, vendor, range, signal);
    let version: string;
    if (wanted.kind === "range") version = await newest(wanted.text);
    else if (wanted.kind === "any") {
      // mise's `latest` is a tool's, and no vendor's.
      version = asked.startsWith("lts") ? "lts" : tool === "java" ? await newest() : "latest";
    } else {
      version = wanted.text;
      const older = tool === "node" ? /^lts\/-(\d+)$/.exec(version)?.[1] : undefined;
      if (older !== undefined) {
        // The lines of Node with long-term support are the even ones.
        const { out } = await this.#run([mise, "--no-config", "latest", "node@lts"], signal);
        version = String(Number(out.trim().split(".")[0]) - 2 * Number(older));
      } else if (tool === "go" && version === "oldstable") {
        const [major, minor] = (await newest()).split(".");
        version = `${major}.${Number(minor) - 1}`;
      }
      // Java 8 is `1.8` too; PyPy is `pypy-3.10` or `pypy3.10`.
      if (tool === "java") version = version.replace(/^1\.(?=\d)/, "");
      if (tool === "python3") version = version.replace(/^pypy-/, "pypy");
    }
    // Never one of mise's own ways to say where a tool is from (`path:…`, `ref:…`), nor an option.
    if (!/^\w[\w.+/-]*$/.test(vendor + version)) throw new Error(`\`${asked}\` isn't a version Towerline can install`);
    return vendor + version;
  }

  /**
   * The newest version of a tool, of those in a range (`>=18`) when one is asked for, as the setup actions choose: never
   * one before its release. A vendor's are those with its name before them, without the build after (`21.0.5+11.0.LTS`).
   */
  async #newest(
    mise: string,
    tool: string,
    vendor: string,
    range: string | undefined,
    signal: AbortSignal,
  ): Promise<string> {
    const { out } = await this.#run([mise, "--no-config", "ls-remote", NAMES[tool] as string], signal);
    const found = out
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith(vendor))
      .map((line) => line.slice(vendor.length).replace(vendor === "" ? /$/ : /\+.*$/, ""))
      .filter((version) => /^\d+(\.\d+)*$/.test(version) && (range === undefined || inRange(range, version)))
      .reduce<string | undefined>(
        (most, version) => (most === undefined || after(version, most) ? version : most),
        undefined,
      );
    if (found === undefined) {
      throw new Error(
        range === undefined ? "none of its versions is known" : `no version of it is in the range \`${range}\``,
      );
    }
    return found;
  }

  /** What mise says a tool changes: the folders it puts in front of `PATH`, and its variables. */
  async #changes(mise: string, name: string, signal: AbortSignal): Promise<Installed> {
    const { out } = await this.#run([mise, "--no-config", "env", "--json", name], signal);
    const { PATH = "", ...env } = JSON.parse(out) as Record<string, string>;
    const had = new Set((this.#sys.env.PATH ?? "").split(":"));
    return { paths: PATH.split(":").filter((dir) => dir !== "" && !had.has(dir)), env };
  }

  /** mise's program, downloaded once and checked against the sum above before anything of it runs. */
  async #installer(signal: AbortSignal): Promise<string> {
    if (this.#mise !== undefined) return this.#mise;
    const sum = this.#sha256[this.#arch];
    if (sum === undefined) throw new Error(`there is no installer for ${this.#arch}`);
    const file = `mise-v${MISE.version}-linux-${this.#arch}.tar.gz`;
    const archive = await this.#fetch(`https://github.com/jdx/mise/releases/download/v${MISE.version}/${file}`, signal);
    const is = new Bun.CryptoHasher("sha256").update(archive).digest("hex");
    if (is !== sum) throw new Error(`mise ${MISE.version} isn't the one Towerline knows: its checksum is ${is}`);
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    const kept = join(this.#dir, file);
    writeFileSync(kept, archive);
    await this.#run(["tar", "-xzf", kept, "-C", this.#dir, "mise/bin/mise"], signal);
    rmSync(kept);
    const mise = join(this.#dir, "mise-program");
    renameSync(join(this.#dir, "mise", "bin", "mise"), mise);
    this.#mise = mise;
    return mise;
  }

  /** Downloads it, a few times when the network fails. */
  async #fetch(url: string, signal: AbortSignal): Promise<Uint8Array> {
    for (let tries = 1; ; tries++) {
      try {
        return await this.#download(url, signal);
      } catch (error) {
        if (tries === 3 || signal.aborted) throw error;
        await this.#sleep(tries * 1000);
      }
    }
  }

  /** Runs a program of the installer's to its end; throws what it said when it fails. */
  async #run(
    command: readonly string[],
    signal: AbortSignal,
    env: Record<string, string> = {},
  ): Promise<{ out: string }> {
    const { code, out, err } = await this.#sys.exec(command, {
      env: { ...this.#env(), ...env },
      cwd: this.#dir,
      signal,
    });
    if (code === 0) return { out };
    const lines = err.split("\n").map((line) => line.trim());
    // mise says first that a program failed, then what it said; rustup, its error, then what to do about it.
    const why =
      ["mise ERROR Failed to install", "mise ERROR", "error:"]
        .map((start) => lines.find((line) => line.startsWith(start)))
        .find((line) => line !== undefined) ?? lines.filter(Boolean).at(-1);
    throw new Error(why?.replace(/^mise ERROR\s+/, "") ?? `\`${command[0]}\` exited with ${code}`);
  }

  /**
   * What mise runs with: everything it writes in the installer's own folder, no settings of the project's or the box's
   * (`--no-config` too), and no token. A version with no build ready for the box fails at once: one built from its source
   * would take many minutes, if the box can build it at all.
   */
  #env(): Record<string, string | undefined> {
    const own = Object.entries(this.#sys.env).filter(([name]) => !/^(MISE_|GH_|GITHUB_)/.test(name));
    return {
      ...Object.fromEntries(own),
      MISE_DATA_DIR: join(this.#dir, "data"),
      MISE_CACHE_DIR: join(this.#dir, "cache"),
      MISE_STATE_DIR: join(this.#dir, "state"),
      MISE_CONFIG_DIR: join(this.#dir, "config"),
      MISE_YES: "1",
      MISE_GITHUB_GH_CLI_TOKENS: "false",
      MISE_ALL_COMPILE: "false",
      MISE_NODE_COMPILE: "false",
      MISE_PYTHON_COMPILE: "false",
      MISE_RUBY_COMPILE: "false",
      NO_COLOR: "1",
    };
  }
}

/** The vendor of the Java a step asks for, by mise's name for it. */
function vendorOf(inputs: Readonly<Record<string, string>>): string {
  const given = (inputs.distribution || "temurin").toLowerCase();
  return JAVA[given] ?? given;
}

/** Whether version `a` comes after `b`: both numbers alone. */
function after(a: string, b: string): boolean {
  const [as, bs] = [a, b].map((version) => version.split(".").map(Number)) as [number[], number[]];
  for (let i = 0; i < Math.max(as.length, bs.length); i++) {
    const by = (as[i] ?? 0) - (bs[i] ?? 0);
    if (by !== 0) return by > 0;
  }
  return false;
}
