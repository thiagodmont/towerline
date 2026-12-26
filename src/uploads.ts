import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { countText, type Found, JOB_FILES_CAP, MOST_FILES, type Pack } from "./files.ts";
import { bytes } from "./size.ts";

/*
 * An `actions/upload-artifact` step, as Towerline does it (docs/plan/workflows.md › The files a job keeps): what
 * GitHub's own would upload is packed for whoever runs the job. Its `path` is read as `@actions/glob` reads it, so a
 * workflow keeps the same files here and there: that package itself would bring an HTTP client with it.
 */

/** Its inputs aren't right: the step fails, as on GitHub. */
export class BadUpload extends Error {}

/** What can't be in an artifact's name on GitHub. */
const NOT_IN_NAME = /["<>:|*?\r\n\\/]/;

/** Any number of folders (`**`). */
const ANY = "**";
/** A part of a pattern: a name as it is, what a name must match, or `ANY`. */
type Part = { name: string } | { like: RegExp } | typeof ANY;
const ONE: Part = { like: /^[^/]+$/ };

interface Pattern {
  /** It leaves out what it matches (`!`). */
  not: boolean;
  parts: Part[];
  /** It matches folders alone (it ends with `/`). */
  folder: boolean;
}

/**
 * Packs the files a step's `path` names: its exit code. What it says is a line of the job's log. Without a `pack`, the
 * files stay where they are, and `why` says so.
 */
export async function upload(
  inputs: Readonly<Record<string, string>>,
  where: { cwd: string; home: string },
  pack: Pack | string,
  say: (line: string) => void,
  signal?: AbortSignal,
): Promise<number> {
  const yes = (name: string) => /^true$/i.test(inputs[name] ?? "");
  const missing = inputs["if-no-files-found"] ?? "warn";
  if (!["warn", "error", "ignore"].includes(missing)) {
    throw new BadUpload(`its \`if-no-files-found\` is \`warn\`, \`error\` or \`ignore\`, not \`${missing}\``);
  }
  const given = (inputs.path ?? "").trim();
  if (given === "") throw new BadUpload("it needs a `path`");
  const alone = /^false$/i.test(inputs.archive ?? "");
  const named = inputs.name ?? "artifact";
  if (!alone && (named === "" || named === "." || named === ".." || NOT_IN_NAME.test(named))) {
    throw new BadUpload(`\`${named}\` can't be an artifact's name`);
  }
  const inTime = () => {
    if (signal?.aborted) throw new BadUpload("stopped: its timeout-minutes passed, or its job was stopped");
  };
  const hidden = yes("include-hidden-files");
  const found = await findUploads(given, { ...where, hidden, ...(signal && { signal }) }).catch((error: Error) => {
    inTime();
    // A folder it may not read, for one.
    throw error instanceof BadUpload ? error : new BadUpload(error.message);
  });
  if (found.length === 0) {
    say(`no files were found at \`${given.replaceAll(/\s*\n\s*/g, ", ")}\`: it keeps none`);
    return missing === "error" ? 1 : 0;
  }
  if (alone && found.length > 1) {
    throw new BadUpload(`with \`archive: false\` it keeps one file, and ${found.length} were found`);
  }
  // Said last: a step that would fail with its files kept fails without.
  if (typeof pack === "string") {
    say(`its files aren't kept: ${pack}`);
    return 0;
  }
  // A file alone is named as it is, whatever the step calls it.
  const artifact = alone ? basename((found[0] as Found).from) : named;
  if (pack.has(artifact) && !yes("overwrite")) {
    throw new BadUpload(`a step before it kept \`${artifact}\` already (\`overwrite: true\` replaces it)`);
  }
  let added: Awaited<ReturnType<Pack["add"]>>;
  try {
    added = await pack.add(
      artifact,
      found.map((file) => ({ ...file, as: alone ? artifact : `${artifact}/${file.as}` })),
      signal,
    );
  } catch (error) {
    // Its disk is full, for one: how the job ends is its commands' to say.
    say(`its files can't be kept: ${(error as Error).message}`);
    return 0;
  }
  inTime();
  const { took, left } = added;
  say(
    left.files === 0
      ? `${countText(took)}, to keep as \`${artifact}\``
      : `${countText(took)}, to keep as \`${artifact}\`; ${countText(left)} left out: a job keeps ${bytes(JOB_FILES_CAP)} and ${MOST_FILES} files at most, each one it can read, of a name of its own, and none of a repository's own`,
  );
  return 0;
}

/**
 * The files `path` names, a pattern on each line, as `@actions/glob` finds them for `upload-artifact`: `*`, `?`, `[…]`
 * and `**`; a folder is all that is in it; `!` leaves out, and the last pattern that matches a file decides; `#` begins a
 * comment. Links are followed. Hidden files, and what is in hidden folders, only with `hidden`. Each has its path from
 * the folder all the patterns share.
 */
export async function findUploads(
  path: string,
  { cwd, home, hidden, signal }: { cwd: string; home: string; hidden: boolean; signal?: AbortSignal },
): Promise<Found[]> {
  const lines = path
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
  const given = lines.map((line) => patternOf(line, cwd, home));
  // A folder is all that is in it: what is matched is, and so is what is under it.
  const patterns = given.flatMap((pattern) =>
    !pattern.folder && pattern.parts.at(-1) === ANY
      ? [pattern]
      : [pattern, { not: pattern.not, folder: false, parts: [...pattern.parts, ONE, ANY] } satisfies Pattern],
  );
  const from = searched(given);
  const found: string[] = [];
  const look = async (at: string, above: readonly string[]): Promise<void> => {
    signal?.throwIfAborted();
    const parts = partsOf(at);
    if (!patterns.some((pattern) => !pattern.not && matches(pattern.parts, parts, true))) return;
    let st: Awaited<ReturnType<typeof stat>>;
    try {
      st = await stat(at);
    } catch (error) {
      // A link to nothing, or gone meanwhile.
      if ((error as { code?: unknown }).code === "ENOENT") return;
      throw error;
    }
    if (!hidden && basename(at).startsWith(".")) return;
    if (!st.isDirectory()) {
      let keep = false;
      for (const pattern of patterns) {
        if (!pattern.folder && matches(pattern.parts, parts, false)) keep = !pattern.not;
      }
      if (keep) found.push(at);
      return;
    }
    // A link to a folder it is in would go round for ever.
    const real = await realpath(at);
    if (above.includes(real)) return;
    for (const name of (await readdir(at)).sort()) await look(join(at, name), [...above, real]);
  };
  for (const start of from) {
    if (await isThere(start)) await look(start, []);
  }
  const [first] = from;
  if (first === undefined || found.length === 0) return [];
  const root = from.length > 1 ? shared(from) : found.length === 1 && found[0] === first ? dirname(first) : first;
  // One gone since is left out as it is packed.
  const sizeOf = (at: string) =>
    stat(at).then(
      ({ size }) => size,
      () => 0,
    );
  return Promise.all(found.map(async (at) => ({ from: at, as: relative(root, at), size: await sizeOf(at) })));
}

async function isThere(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

function partsOf(path: string): string[] {
  return path.split("/").filter((part) => part !== "");
}

/** A line of `path` as a pattern, from the root. */
function patternOf(line: string, cwd: string, home: string): Pattern {
  let text = line;
  let not = false;
  for (; text.startsWith("!"); text = text.slice(1).trim()) not = !not;
  if (text === "") throw new BadUpload(`\`${line}\` is no path`);
  const words = partsOf(text);
  let before: string[] = [];
  if (!isAbsolute(text)) {
    before = partsOf(words[0] === "~" ? home : cwd);
    if (words[0] === "~" || words[0] === ".") words.shift();
  }
  const parts = words.map(partOf);
  if (parts.some((part) => typeof part === "object" && "name" in part && (part.name === "." || part.name === ".."))) {
    throw new BadUpload(`\`${line}\` has a \`.\` or a \`..\` in it, which a path here can't`);
  }
  return { not, folder: text.endsWith("/"), parts: [...before.map((name) => ({ name })), ...parts] };
}

/** One part of a pattern: a name when nothing in it stands for more than itself. */
function partOf(word: string): Part {
  if (word === ANY) return ANY;
  const literal = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");
  let [name, like, wild] = ["", "", false];
  for (let i = 0; i < word.length; i++) {
    const c = word[i] as string;
    if (c === "\\" && i + 1 < word.length) {
      const next = word[++i] as string;
      name += next;
      like += literal(next);
    } else if (c === "*" || c === "?") {
      like += c === "*" ? "[^/]*" : "[^/]";
      wild = true;
    } else {
      const set = c === "[" ? setAt(word, i) : undefined;
      if (set === undefined) {
        name += c;
        like += literal(c);
      } else {
        i = set.end;
        like += set.like;
        // `[a]` is `a`: how one writes a `*` or a `[` that is only itself.
        if (set.only === undefined) wild = true;
        else name += set.only;
      }
    }
  }
  if (!wild) return { name };
  try {
    return { like: new RegExp(`^${like}$`, "s") };
  } catch {
    // A range the wrong way round (`[z-a]`): nothing is in it.
    return { like: /^(?!)/ };
  }
}

/** The set (`[a-z]`, `[!a]`) that begins at `from`, or nothing when it never ends: a `[` is then itself. */
function setAt(word: string, from: number): { end: number; like: string; only?: string } | undefined {
  let at = from + 1;
  const out = word[at] === "!" || word[at] === "^";
  if (out) at++;
  const first = at;
  let like = "";
  const chars: string[] = [];
  for (; at < word.length; at++) {
    let c = word[at] as string;
    if (c === "]" && at > first) break;
    const escaped = c === "\\" && at + 1 < word.length;
    if (escaped) c = word[++at] as string;
    chars.push(c);
    like += c === "-" && !escaped ? "-" : c.replace(/[\\\]^[-]/g, "\\$&");
  }
  if (at >= word.length) return undefined;
  const set = { end: at, like: `[${out ? "^/" : ""}${like}]` };
  return !out && chars.length === 1 ? { ...set, only: chars[0] as string } : set;
}

/**
 * Whether a path is one a pattern matches; or, for a `start` of one, whether what is under it may be. A `**` at the end
 * matches the folder itself too.
 */
function matches(pattern: readonly Part[], path: readonly string[], start: boolean): boolean {
  let at = new Set<number>();
  const reach = (into: Set<number>, i: number) => {
    into.add(i);
    if (pattern[i] === ANY) reach(into, i + 1);
  };
  reach(at, 0);
  for (const name of path) {
    const next = new Set<number>();
    for (const i of at) {
      const part = pattern[i];
      if (part === ANY) reach(next, i);
      else if (part !== undefined && ("name" in part ? part.name === name : part.like.test(name))) reach(next, i + 1);
    }
    at = next;
  }
  return start ? at.size > 0 : at.has(pattern.length);
}

/** Where to look: each pattern's path up to its first wildcard, but for those inside another's. */
function searched(patterns: readonly Pattern[]): string[] {
  const all = patterns.flatMap(({ not, parts }) => {
    const wild = parts.findIndex((part) => part === ANY || "like" in part);
    const names = (wild === -1 ? parts : parts.slice(0, wild)) as { name: string }[];
    return not ? [] : [`/${names.map(({ name }) => name).join("/")}`];
  });
  const inside = (path: string, folder: string) =>
    path !== folder && path.startsWith(folder === "/" ? "/" : `${folder}/`);
  return [...new Set(all)].filter((path) => !all.some((other) => inside(path, other)));
}

/** The folder several paths share. */
function shared(paths: readonly string[]): string {
  const [first, ...others] = paths.map(partsOf) as [string[], ...string[][]];
  const end = first.findIndex((part, i) => others.some((other) => other[i] !== part));
  return `/${(end === -1 ? first : first.slice(0, end)).join("/")}`;
}
