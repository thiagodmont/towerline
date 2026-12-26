import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

/**
 * What an action is when Towerline runs a job (docs/PLAN.md › Workflow jobs): skipped (with why), the files it uploads
 * kept, or the tool it sets up, used as installed. An action not in the table isn't run: the job says so by name and
 * stops.
 */
export type ActionUse =
  | { kind: "skip"; why: string }
  | { kind: "keep" }
  | {
      kind: "tool";
      /** The program that must be on PATH. */
      tool: string;
      /** The `with` inputs that say the version asked for, and the one naming a file that says it. */
      version?: string[];
      versionFile?: string;
      /** How the program says its version (`--version` by default). */
      versionArgs?: string[];
      /** Other inputs a target that installs it needs, passed along by their names (setup-java's `distribution`). */
      carry?: string[];
      /** The input the action's own ref is, when it says a version (`dtolnay/rust-toolchain@1.90`). */
      ref?: string;
    };

const SKIP_CHECKOUT = "the job runs in this folder, at this commit";
const SKIP_CACHE = "nothing is cached between runs here: the tools' own caches are this machine's";
const SKIP_DOWNLOAD = "Towerline passes no files from one job to another";

/** The actions Towerline knows, by `owner/repo[/path]` in lower case (the ref left out). */
export const ACTIONS: Readonly<Record<string, ActionUse>> = {
  "actions/checkout": { kind: "skip", why: SKIP_CHECKOUT },
  "actions/cache": { kind: "skip", why: SKIP_CACHE },
  "actions/cache/restore": { kind: "skip", why: SKIP_CACHE },
  "actions/cache/save": { kind: "skip", why: SKIP_CACHE },
  "swatinem/rust-cache": { kind: "skip", why: SKIP_CACHE },
  "actions/upload-artifact": { kind: "keep" },
  "actions/download-artifact": { kind: "skip", why: SKIP_DOWNLOAD },
  "actions/setup-node": { kind: "tool", tool: "node", version: ["node-version"], versionFile: "node-version-file" },
  "pnpm/action-setup": { kind: "tool", tool: "pnpm", version: ["version"] },
  "actions/setup-python": {
    kind: "tool",
    tool: "python3",
    version: ["python-version"],
    versionFile: "python-version-file",
  },
  "actions/setup-go": {
    kind: "tool",
    tool: "go",
    version: ["go-version"],
    versionFile: "go-version-file",
    versionArgs: ["version"],
  },
  "actions/setup-java": {
    kind: "tool",
    tool: "java",
    version: ["java-version"],
    versionFile: "java-version-file",
    versionArgs: ["-version"],
    carry: ["distribution"],
  },
  "oven-sh/setup-bun": { kind: "tool", tool: "bun", version: ["bun-version"], versionFile: "bun-version-file" },
  "denoland/setup-deno": { kind: "tool", tool: "deno", version: ["deno-version"] },
  "ruby/setup-ruby": { kind: "tool", tool: "ruby", version: ["ruby-version"] },
  "astral-sh/setup-uv": { kind: "tool", tool: "uv", version: ["version"] },
  "dtolnay/rust-toolchain": {
    kind: "tool",
    tool: "cargo",
    version: ["toolchain"],
    carry: ["toolchain"],
    ref: "toolchain",
  },
  "actions-rust-lang/setup-rust-toolchain": {
    kind: "tool",
    tool: "cargo",
    version: ["toolchain"],
    carry: ["toolchain"],
  },
};

/** An action's name in the table: `owner/repo[/path]`, lower case, without its ref. */
export function actionName(uses: string): string {
  return uses.replace(/@.*$/, "").toLowerCase();
}

/** A step's inputs, with the one its action's ref is (`ActionUse.ref`): none for `master` or a commit's id. */
export function withRef(use: ActionUse, uses: string, inputs: Record<string, string>): Record<string, string> {
  const ref = /@(stable|beta|nightly(?:-[\d-]+)?|\d+(?:\.\d+)+)$/.exec(uses)?.[1];
  return use.kind !== "tool" || use.ref === undefined || ref === undefined ? inputs : { [use.ref]: ref, ...inputs };
}

/** Why a step's `uses` can't run anywhere here, whatever the table: a Docker action, or one in the repository. */
export function unrunnableAction(uses: string): string | undefined {
  if (uses.startsWith("docker://")) return `the Docker action \`${uses}\` (Towerline runs no action)`;
  if (uses.startsWith("./") || uses.startsWith("../")) return `the action \`${uses}\` in the repository (not yet)`;
  return undefined;
}

/**
 * A project's own table, `actions:` in `.towerline/towerline.yml`: an action's name, then `skip` or `tool <program>`.
 * Or what is wrong with it.
 */
export function parseActions(given: unknown): Record<string, ActionUse> | string {
  if (given === undefined || given === null) return {};
  if (typeof given !== "object" || Array.isArray(given))
    return "`actions:` maps an action's name to `skip` or `tool <program>`";
  const table: Record<string, ActionUse> = {};
  for (const [name, said] of Object.entries(given as Record<string, unknown>)) {
    const tool = typeof said === "string" ? /^tool\s+(\S+)$/.exec(said.trim())?.[1] : undefined;
    if (said === "skip") table[actionName(name)] = { kind: "skip", why: "`.towerline/towerline.yml` says to skip it" };
    else if (tool !== undefined) table[actionName(name)] = { kind: "tool", tool };
    else return `\`actions: ${name}\` is \`skip\` or \`tool <program>\``;
  }
  return table;
}

/** The first version in a program's words (`v20.11.0` → `20.11.0`), or nothing. */
export function versionIn(said: string): string | undefined {
  return /\d+(?:\.\d+)*/.exec(said)?.[0];
}

/**
 * A version asked for, as each kind of it: its numbers (`20`, `3.4.1`), a range of them (`>=18`), `any` for a word that
 * names none in particular (`lts/*`, `latest`, `stable`), or other words: a channel (`nightly`), one build (`1.4.0-rc.1`),
 * a line of versions by its name (`lts/iron`, `oldstable`), or several (`stable,nightly`).
 */
export type Wanted = { kind: "numbers" | "range" | "word"; text: string } | { kind: "any" };

export function wantedVersion(asked: string): Wanted {
  // As the files that say it write it (`v20.1.0`, `ruby-3.4.1`), and pnpm's with its checksum (`11.2.0+sha512.…`).
  const text = asked
    .trim()
    .replace(/^(?:v|go|ruby-)(?=\d)/, "")
    .replace(/^(\d[\w.-]*)\+\S+$/, "$1")
    .replace(/^(\d+(?:\.\d+)*)(?:\.[xX*])+$/, "$1");
  if (/^(?:|latest|current|node|stable|default|[xX*]|lts|lts\/\*)$/.test(text)) return { kind: "any" };
  if (/^\d+(?:\.\d+)*$/.test(text)) return { kind: "numbers", text };
  // Several, one a line or between commas: a range may have a comma too (`>=3.9,<3.14`).
  if (/[\n,]/.test(text) && !/[<>=~^]/.test(text)) return { kind: "word", text };
  return { kind: /[<>=~^|\s]|\.[xX*]/.test(text) ? "range" : "word", text };
}

/** Whether a range has a version, by its numbers alone (`1.21` is `1.21.0`). */
export function inRange(range: string, version: string): boolean {
  const [major = "0", minor = "0", patch = "0"] = version.split(".");
  try {
    return Bun.semver.satisfies(`${major}.${minor}.${patch}`, range);
  } catch {
    return false;
  }
}

/** The channels a program names in its version when it is of one: `cargo 1.92.0-nightly`. */
const CHANNEL = /^(?:nightly|beta|canary)$/;

/**
 * Whether what a program says of its version is the one asked for (`wantedVersion`): its numbers start with those asked
 * (`20` is `20.11.0`), are in the range asked for, or it names the word. Java's `1.8.0` is `8`. Nothing when what it says
 * can't tell: Node never says that it is `lts/iron`.
 */
export function versionMatches(asked: string, said: string): boolean | undefined {
  const wanted = wantedVersion(asked);
  if (wanted.kind === "any") return true;
  const installed = versionIn(said) ?? "";
  if (wanted.kind === "word") return said.includes(wanted.text) || (CHANNEL.test(wanted.text) ? false : undefined);
  if (wanted.kind === "range") return inRange(wanted.text, installed);
  const parts = wanted.text.split(".");
  // Java before 9 says `1.8.0_292` for 8: a `1.` asked for as a later major is left out.
  const legacy = Number(parts[0]) > 1 && /^1\.\d/.test(installed);
  const have = (legacy ? installed.slice(2) : installed).split(".");
  return parts.every((part, i) => part === have[i]);
}

/** The names a tool goes by in a `.tool-versions` file, when it isn't its program's. */
const TOOL_VERSIONS: Readonly<Record<string, string>> = {
  node: "(?:nodejs|node)",
  python3: "python",
  go: "(?:golang|go)",
};

/**
 * The version a file says for `tool`: `package.json`'s `packageManager`, `volta` or `engines`, `go.mod`'s `go`,
 * `pyproject.toml`'s `requires-python`, its line of `.tool-versions`, else the file's first line. Nothing when there is
 * none.
 */
export function versionFromFile(path: string, tool: string): string | undefined {
  if (!existsSync(path)) return undefined;
  const content = readFileSync(path, "utf8");
  // Java's may have its vendor before it (`temurin-21.0.5+11`): setup-java takes the numbers alone.
  const only = (said: string | undefined) => (tool === "java" ? /(?:^|[\s-])(\d\S*)/.exec(said ?? "")?.[1] : said);
  if (basename(path) === "package.json") {
    try {
      const pkg = JSON.parse(content) as {
        volta?: Record<string, string>;
        engines?: Record<string, string>;
        packageManager?: string;
      };
      const manager = pkg.packageManager?.startsWith(`${tool}@`)
        ? pkg.packageManager.slice(tool.length + 1)
        : undefined;
      // The one version it names, before what works.
      return manager ?? pkg.volta?.[tool] ?? pkg.engines?.[tool];
    } catch {
      return undefined;
    }
  }
  const name = basename(path);
  if (name === "go.mod" || name === "go.work") return /^go\s+(\S+)/m.exec(content)?.[1];
  if (name === ".tool-versions") {
    return only(new RegExp(`^${TOOL_VERSIONS[tool] ?? tool}\\s+(\\S+)`, "m").exec(content)?.[1]);
  }
  if (name.endsWith(".toml")) return /^requires-python\s*=\s*["']([^"']+)["']/m.exec(content)?.[1];
  const lines = content.split("\n").map((line) => line.trim());
  return only(lines.find((line) => line !== "" && !line.startsWith("#")));
}

/** The version a tool step asks for: from its `with` inputs, a file they name, or the workspace's `package.json`. */
export function askedVersion(
  use: Extract<ActionUse, { kind: "tool" }>,
  inputs: Record<string, string>,
  workspace: string,
) {
  const its = (name: string) => versionFromFile(join(workspace, name), use.tool);
  // setup-ruby takes a file's name as its version, and `default` for those it looks in by itself.
  const ruby = use.tool === "ruby" ? inputs["ruby-version"] || "default" : undefined;
  if (ruby === "default") return its(".ruby-version") ?? its(".tool-versions");
  if (ruby === ".ruby-version" || ruby === ".tool-versions") return its(ruby);
  for (const key of use.version ?? []) if (inputs[key]) return inputs[key];
  const file = use.versionFile === undefined ? undefined : inputs[use.versionFile];
  if (file) return versionFromFile(join(workspace, file), use.tool);
  // Read when no version is given: `packageManager` by pnpm/action-setup, `.python-version` by setup-python.
  if (use.tool === "pnpm") return its("package.json");
  if (use.tool === "python3") return its(".python-version");
  return undefined;
}
