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
  "dtolnay/rust-toolchain": { kind: "tool", tool: "cargo", carry: ["toolchain"] },
  "actions-rust-lang/setup-rust-toolchain": { kind: "tool", tool: "cargo", carry: ["toolchain"] },
};

/** An action's name in the table: `owner/repo[/path]`, lower case, without its ref. */
export function actionName(uses: string): string {
  return uses.replace(/@.*$/, "").toLowerCase();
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
 * Whether the version installed is the one asked for: its numbers start with those asked (`20` is `20.11.0`). One
 * asked for without numbers (`lts/*`, `latest`, `stable`) or as a range (`>=18`) is anything. Java's `1.8.0` is `8`.
 */
export function versionMatches(asked: string, installed: string): boolean {
  const wanted = asked.trim().replace(/^v/, "");
  if (!/^\d+(\.\d+)*(\.x)?$/.test(wanted)) return true;
  const parts = wanted.replace(/\.x$/, "").split(".");
  // Java before 9 says `1.8.0_292` for 8: a `1.` asked for as a later major is left out.
  const legacy = Number(parts[0]) > 1 && /^1\.\d/.test(installed);
  const have = (legacy ? installed.slice(2) : installed).split(".");
  return parts.every((part, i) => part === have[i]);
}

/**
 * The version a file says for `tool`: `package.json`'s `volta`, `engines` or `packageManager`, `go.mod`'s `go`, else
 * the file's first line. Nothing when there is none.
 */
export function versionFromFile(path: string, tool: string): string | undefined {
  if (!existsSync(path)) return undefined;
  const content = readFileSync(path, "utf8");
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
      return pkg.volta?.[tool] ?? pkg.engines?.[tool] ?? manager;
    } catch {
      return undefined;
    }
  }
  if (basename(path) === "go.mod") return /^go\s+(\S+)/m.exec(content)?.[1];
  return content
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "" && !line.startsWith("#"));
}

/** The version a tool step asks for: from its `with` inputs, a file they name, or the workspace's `package.json`. */
export function askedVersion(
  use: Extract<ActionUse, { kind: "tool" }>,
  inputs: Record<string, string>,
  workspace: string,
) {
  for (const key of use.version ?? []) if (inputs[key]) return inputs[key];
  const file = use.versionFile === undefined ? undefined : inputs[use.versionFile];
  if (file) return versionFromFile(join(workspace, file), use.tool);
  // pnpm/action-setup reads `packageManager` when no version is given.
  if (use.tool === "pnpm") return versionFromFile(join(workspace, "package.json"), "pnpm");
  return undefined;
}
