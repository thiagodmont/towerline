import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { type ActionUse, parseActions } from "./actions.ts";
import { gitWith, withoutGitEnv } from "./checkout.ts";
import { parseRouting, type Routing } from "./routing.ts";

/** The project's Towerline folder, beside its workflows and settings. */
export const TOWERLINE_DIR = ".towerline";
/** The project's settings for its jobs (docs/plan/workflows.md › Workflow jobs), committed with it. */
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
  /** Where its jobs may run and how: `defaults:`, `jobs:`, `sets:` and `targets:`. */
  routing: Routing;
  /**
   * Which pull requests GitHub's machines run the jobs of (`pull_requests:`, when the dispatcher has the trigger):
   * `forks` (from forks and bots, whose pushes no hook here saw: the default) or `all`.
   */
  pullRequests?: "forks" | "all";
  /** The dispatcher's file in `.github/workflows` (`dispatcher:`): what GitHub's machines run a job with. */
  dispatcher?: string;
  /**
   * The branches of the repository's `origin` the agent watches (`watch:`), by name or by pattern (`*`, `release/*`),
   * each with the set it runs for a new commit there that no job here ran: a merge on the code host, a push no hook
   * queued; or `false`, not watched (docs/plan/pushes.md › Watched branches).
   */
  watch?: Record<string, string | false>;
}

/** A project's settings when it has none. */
export const NO_SETTINGS: Settings = { actions: {}, routing: { defaults: {}, jobs: {}, sets: {} } };

/**
 * A branch's name as `watch:` takes it: git's rules (`git check-ref-format --branch`) for names of letters, digits,
 * `_`, `-`, `.` and `/`: no part empty, starting with `.` or ending with `.lock`, no `..`, not ending with `.` or `/`.
 */
export const BRANCH = /^(?!.*\.\.)(?!.*\/\/)(?!.*(^|\/)\.)(?!.*\.lock(\/|$))(?!.*[./]$)[\w.][\w./-]*$/;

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
  const { actions, defaults, jobs, sets, targets, pull_requests, dispatcher, watch, ...rest } = said as Record<
    string,
    unknown
  >;
  const unknown = Object.keys(rest);
  if (unknown.length > 0) {
    return `${SETTINGS_FILE}: unknown key \`${unknown[0]}\` (\`actions\`, \`defaults\`, \`jobs\`, \`sets\`, \`targets\`, \`pull_requests\`, \`dispatcher\`, \`watch\`)`;
  }
  if (dispatcher !== undefined && (typeof dispatcher !== "string" || !DISPATCHER.test(dispatcher))) {
    return `${SETTINGS_FILE}: \`dispatcher\` is a file's name in .github/workflows (\`ci.yml\`)`;
  }
  if (pull_requests !== undefined && pull_requests !== "forks" && pull_requests !== "all") {
    return `${SETTINGS_FILE}: \`pull_requests\` is \`forks\` (from forks and bots) or \`all\``;
  }
  const table = parseActions(actions);
  if (typeof table === "string") return `${SETTINGS_FILE}: ${table}`;
  const routing = parseRouting(defaults, jobs, sets, targets);
  if (typeof routing === "string") return `${SETTINGS_FILE}: ${routing}`;
  const watched = parseWatch(watch, routing.sets);
  if (typeof watched === "string") return `${SETTINGS_FILE}: ${watched}`;
  return {
    actions: table,
    routing,
    ...(Object.keys(watched).length === 0 ? {} : { watch: watched }),
    ...(pull_requests === undefined ? {} : { pullRequests: pull_requests }),
    ...(dispatcher === undefined ? {} : { dispatcher: dispatcher as string }),
  };
}

/**
 * What `watch:` says of a branch: its own name's entry, else the pattern's that has the most characters besides its
 * `*` (the first of equals), which stands for any characters, `/` too, as in git's refspecs. Nothing when none is it.
 */
export function watchedBy(
  watch: Readonly<Record<string, string | false>>,
  branch: string,
): { name: string; set: string | false } | undefined {
  if (Object.hasOwn(watch, branch)) return { name: branch, set: watch[branch] as string | false };
  let best: { name: string; set: string | false } | undefined;
  for (const [name, set] of Object.entries(watch)) {
    if (!isPattern(name) || (best !== undefined && name.length <= best.name.length)) continue;
    const [start, end] = name.split("*") as [string, string];
    if (branch.length >= start.length + end.length && branch.startsWith(start) && branch.endsWith(end))
      best = { name, set };
  }
  return best;
}

/** Whether a name of `watch:` is a pattern: no branch's name has a `*`. */
export function isPattern(name: string): boolean {
  return name.includes("*");
}

/** `watch:` as the settings give it: a branch's name or pattern to a set's of `sets:` or `false`, checked; or what is wrong. */
function parseWatch(
  watch: unknown,
  sets: Readonly<Record<string, readonly string[]>>,
): Record<string, string | false> | string {
  if (watch === undefined || watch === null) return {};
  if (typeof watch !== "object" || Array.isArray(watch)) {
    return "`watch:` maps a branch (`main`) to the set its new commits run (`pre-push`)";
  }
  const watched: [string, string | false][] = [];
  for (const [branch, set] of Object.entries(watch)) {
    if (branch.split("*").length > 2) return `\`watch: ${branch}\`: a pattern has one \`*\``;
    if (!BRANCH.test(branch.replace("*", "x"))) return `\`watch: ${branch}\`: not a branch's name`;
    if (set !== false && (typeof set !== "string" || !Object.hasOwn(sets, set))) {
      return `\`watch: ${branch}\`: names a set of \`sets:\` (${
        Object.keys(sets)
          .map((s) => `\`${s}\``)
          .join(", ") || "none"
      }), or is \`false\` (not watched)`;
    }
    watched.push([branch, set]);
  }
  // As data, whatever the branch is called (`__proto__` too).
  return Object.fromEntries(watched);
}
