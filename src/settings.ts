import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { type ActionUse, parseActions } from "./actions.ts";
import { gitWith, withoutGitEnv } from "./checkout.ts";
import { parseRouting, type Routing } from "./routing.ts";

/** The project's Towerline folder, beside its workflows and settings. */
export const TOWERLINE_DIR = ".towerline";
/** The project's settings for its jobs (docs/PLAN.md › Workflow jobs), committed with it. */
export const SETTINGS_FILE = join(TOWERLINE_DIR, "towerline.yml");

/** Where a project's `.towerline` files are read: its working tree (`treeFiles`), or a commit (`commitFiles`). */
export interface Files {
  /** The files in a folder (from the repository's root), by name. */
  list(dir: string): string[];
  /** A file's content (from the repository's root), or nothing when there is none. */
  read(file: string): string | undefined;
}

/** The working tree's files, under `root`. */
export function treeFiles(root: string): Files {
  return {
    list: (dir) => {
      const full = join(root, dir);
      return existsSync(full) && statSync(full).isDirectory() ? readdirSync(full) : [];
    },
    read: (file) => {
      const full = join(root, file);
      return existsSync(full) && statSync(full).isFile() ? readFileSync(full, "utf8") : undefined;
    },
  };
}

/**
 * The `.towerline` files of a commit of the repository at `root`, read once: what a job run for that commit (in its
 * checkout) reads, whatever the working tree has now. Or why they can't be read.
 */
export async function commitFiles(
  root: string,
  commit: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<Files | string> {
  const git = gitWith(env);
  const listed = await git(["ls-tree", "-r", "--name-only", "-z", commit, "--", TOWERLINE_DIR], root);
  if (listed.code !== 0) return `can't read ${TOWERLINE_DIR} at ${commit.slice(0, 12)}: ${listed.err}`;
  const contents = new Map<string, string>();
  for (const file of listed.out.split("\0").filter(Boolean)) {
    // As the checkout has it, byte for byte: not trimmed, as git's other answers are.
    const shown = await blob(root, `${commit}:${file}`, env);
    if (typeof shown !== "string") return `can't read ${file} at ${commit.slice(0, 12)}: ${shown.err}`;
    contents.set(file, shown);
  }
  return {
    list: (dir) =>
      [...contents.keys()]
        .filter((file) => file.startsWith(`${dir}/`) && !file.slice(dir.length + 1).includes("/"))
        .map((file) => file.slice(dir.length + 1)),
    read: (file) => contents.get(file),
  };
}

/** A file of a commit (`<commit>:<path>`), as it is; or git's word when it can't be read. */
async function blob(
  root: string,
  spec: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | { err: string }> {
  const proc = Bun.spawn(["git", "cat-file", "blob", spec], {
    cwd: root,
    env: withoutGitEnv(env),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return code === 0 ? out : { err: err.trim() || `git exited ${code}` };
}

/** A workflow file's name, as `.github/workflows` has it. */
export const DISPATCHER = /^[\w.-]+\.ya?ml$/;

/** What `.towerline/towerline.yml` says. */
export interface Settings {
  /** The project's own action table, over Towerline's (`ACTIONS`). */
  actions: Record<string, ActionUse>;
  /** Where its jobs may run and how: `defaults:` and `jobs:`. */
  routing: Routing;
  /**
   * Which pull requests GitHub's machines run the jobs of (`pull_requests:`, when the dispatcher has the trigger):
   * `forks` (from forks and bots, whose pushes no hook here saw: the default) or `all`.
   */
  pullRequests?: "forks" | "all";
  /** The dispatcher's file in `.github/workflows` (`dispatcher:`): what GitHub's machines run a job with. */
  dispatcher?: string;
}

/** A project's settings when it has none. */
export const NO_SETTINGS: Settings = { actions: {}, routing: { defaults: {}, jobs: {}, sets: {} } };

/** The settings of the project at `root`: none when it has no file; what is wrong with them, by key. */
export function readSettings(root: string, files: Files = treeFiles(root)): Settings | string {
  const content = files.read(SETTINGS_FILE);
  if (content === undefined) return NO_SETTINGS;
  let said: unknown;
  try {
    said = parse(content);
  } catch (error) {
    return `${SETTINGS_FILE}: ${(error as Error).message.split("\n")[0]}`;
  }
  if (said === null || said === undefined) return NO_SETTINGS;
  if (typeof said !== "object" || Array.isArray(said)) return `${SETTINGS_FILE}: settings are a mapping of keys`;
  const { actions, defaults, jobs, sets, pull_requests, dispatcher, ...rest } = said as Record<string, unknown>;
  const unknown = Object.keys(rest);
  if (unknown.length > 0) {
    return `${SETTINGS_FILE}: unknown key \`${unknown[0]}\` (\`actions\`, \`defaults\`, \`jobs\`, \`sets\`, \`pull_requests\`, \`dispatcher\`)`;
  }
  if (dispatcher !== undefined && (typeof dispatcher !== "string" || !DISPATCHER.test(dispatcher))) {
    return `${SETTINGS_FILE}: \`dispatcher\` is a file's name in .github/workflows (\`ci.yml\`)`;
  }
  if (pull_requests !== undefined && pull_requests !== "forks" && pull_requests !== "all") {
    return `${SETTINGS_FILE}: \`pull_requests\` is \`forks\` (from forks and bots) or \`all\``;
  }
  const table = parseActions(actions);
  if (typeof table === "string") return `${SETTINGS_FILE}: ${table}`;
  const routing = parseRouting(defaults, jobs, sets);
  if (typeof routing === "string") return `${SETTINGS_FILE}: ${routing}`;
  return {
    actions: table,
    routing,
    ...(pull_requests === undefined ? {} : { pullRequests: pull_requests }),
    ...(dispatcher === undefined ? {} : { dispatcher: dispatcher as string }),
  };
}
