import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { type Git, gitWith, remoteAddress, repositories, withoutGitEnv } from "./checkout.ts";
import { hostOf } from "./codehost.ts";
import { Folders, type FoldersOptions, type Unopened } from "./folders.ts";
import { paths } from "./paths.ts";
import { commitFiles, isPattern, readSettings, watchedBy } from "./settings.ts";

/** How often the agent asks the code host for the watched branches' heads: a push's jobs start within a minute. */
export const WATCH_MS = 30_000;

/** What `watched.json` keeps for a pattern (`<root>\n<pattern>`): the branches it found first are kept, later ones new. */
export const WATCHED = "watched";

/** How long the run that queues a watched branch's set may take to say it queued it. */
const START_MS = 60_000;

/** How long what that run wrote is read once it ended. */
const READ_MS = 1000;

/** What a command said, and how it ended. */
export interface Ran {
  code: number;
  out: string;
  err: string;
}

export interface WatcherOptions {
  /** Towerline's folder: its checkouts say the repositories, `watched.json` the heads seen. */
  dir: string;
  /** How to start Towerline again (`selfCommand`): a watched branch's new commit is a `towerline run --detach`. */
  self: readonly string[];
  /**
   * Whether a job of the repository ran for this commit here (`Store.hasCommit`): a push from here queued its own. `later`
   * while a run of it has no job yet: it has one at a later look, or is over.
   */
  ranCommit: (commit: string, repo: string) => boolean | "later";
  /** The environment git and the run get. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Where it says what it did: the agent's log. */
  say: (line: string) => void;
  /** Runs git in a folder (`gitWith`). */
  git?: Git;
  /** Starts a command in a folder and says how it ended. */
  start?: (command: readonly string[], cwd: string) => Promise<Ran>;
  /** How the projects' folders are opened (`Folders`). */
  folders?: Omit<FoldersOptions, "say">;
  /** The repositories to look at, instead of those of this machine's projects: a standby has none. */
  watched?: () => Promise<Watched[]>;
  /**
   * Whether another Towerline has a new head already: it is kept, not run. `later`, when that can't be told yet: it is
   * asked again with the next look, as what is thrown, which is said.
   */
  elsewhere?: (head: string, repo: string) => Promise<boolean | "later">;
  /** Whether it runs new heads now: asked before each, as a pass takes a while. Always, without it. */
  takes?: () => boolean;
  /** Told that a head was kept. */
  onKept?: () => void;
}

/** The repositories whose branches are watched. */
export interface Listed {
  /** Those whose folder and settings can be read now. */
  now: Watched[];
  /** Those that can't, as they were when they could: a folder may be slow to open, or its settings half written. */
  before: Watched[];
  /** The projects that never could, since this agent started: whether they watch any isn't known. */
  never: string[];
  /** The projects whose settings watch none. */
  none: string[];
}

/** A repository whose branches are watched. */
export interface Watched {
  project: string;
  /** The folder git asks its `origin` from, and what its heads are kept by. */
  root: string;
  /** Its address, as its jobs have it. */
  repo: string | undefined;
  /** Its settings' `watch:`. */
  watch: Readonly<Record<string, string | false>>;
}

/**
 * Watched branches (docs/plan/pushes.md › Watched branches): for each repository that background runs are from,
 * the branches its settings watch (`watch:`) are asked after on its `origin`. A new head no job here ran (a merge on
 * the code host, a push from elsewhere) runs the set the head's own settings name for it, as the pre-push hook's run
 * would: `towerline run --detach --report --replace --set …` for that commit. The first head seen of a branch is only
 * kept: the agent checks what changes once it watches, not what was there before. So it is for the branches a pattern
 * (`*`) finds at first; one that appears later is new, and its first head runs, which is how CI starts for every push
 * with no hook.
 */
export class Watcher {
  readonly #dir: string;
  readonly #self: readonly string[];
  readonly #ranCommit: WatcherOptions["ranCommit"];
  readonly #env: Readonly<Record<string, string | undefined>>;
  readonly #say: (line: string) => void;
  readonly #git: Git;
  readonly #command: (command: readonly string[], cwd: string) => Promise<Ran>;
  readonly #folders: Folders;
  readonly #watched: () => Promise<Listed>;
  readonly #elsewhere: (head: string, repo: string) => Promise<boolean | "later">;
  readonly #takes: () => boolean;
  readonly #onKept: () => void;
  #passing = false;
  /** What is done with the heads seen, one at a time. */
  #going: Promise<void> = Promise.resolve();
  #listing: Promise<Listed> | undefined;
  #listed: Listed | undefined;
  /** The watched repositories as they were read last, by their folder. */
  readonly #known = new Map<string, Watched>();
  /** The settings errors said already, by repository: each is said once, not on every look. */
  readonly #said = new Map<string, string>();

  constructor(options: WatcherOptions) {
    this.#dir = options.dir;
    this.#self = options.self;
    this.#ranCommit = options.ranCommit;
    this.#env = options.env ?? process.env;
    this.#say = options.say;
    this.#git = options.git ?? gitWith(this.#env);
    this.#command = options.start ?? ((command, cwd) => startCommand(command, cwd, this.#env));
    this.#folders = new Folders({ ...options.folders, say: options.say });
    const { watched } = options;
    this.#watched =
      watched === undefined
        ? () => this.#here()
        : async () => ({ now: await watched(), before: [], never: [], none: [] });
    this.#elsewhere = options.elsewhere ?? (async () => false);
    this.#takes = options.takes ?? (() => true);
    this.#onKept = options.onKept ?? (() => {});
  }

  /**
   * The folder of a repository, by its address, whose settings watch this branch: "none" when no folder's do, and nothing when
   * that can't be known now, as one can't be read.
   */
  async watching(repo: string, branch: string): Promise<Watched | "none" | undefined> {
    const { now, before, never } = await this.list();
    const its = now.filter((one) => one.repo === repo);
    const all = never.length === 0 && !before.some((one) => one.repo === repo);
    return its.find(({ watch }) => watchedBy(watch, branch)?.set) ?? (all && its.length > 0 ? "none" : undefined);
  }

  /** The watched repositories, read once for all who ask meanwhile: a folder that is being read opens for no other. */
  list(): Promise<Listed> {
    this.#listing ??= this.#watched()
      .then((listed) => {
        this.#listed = listed;
        return listed;
      })
      .finally(() => {
        this.#listing = undefined;
      });
    return this.#listing;
  }

  /** The same as they were read last, which each look does: for who asks more often than that. */
  async lately(): Promise<Listed> {
    return this.#listed ?? this.list();
  }

  /** Whether a pass goes on: it may be starting a run. */
  get passing(): boolean {
    return this.#passing;
  }

  /** Resolves once the pass that goes on now is over, and the heads it dealt with are kept. */
  settled(): Promise<void> {
    return this.#alone(async () => {});
  }

  /** One look at every watched branch; nothing when the last look hasn't ended. What fails is said, not thrown. */
  async pass(): Promise<void> {
    if (this.#passing) return;
    this.#passing = true;
    try {
      await this.#alone(() => this.#pass());
    } finally {
      this.#passing = false;
    }
  }

  /**
   * Takes on the heads that another Towerline dealt with (`Copy.heads`), once no look goes on, which would keep its own
   * over them: they run nothing here. By the repositories' addresses: a folder may be one that doesn't open now. Until it
   * does, those said last are all there are of it: they are every branch's, however often they are said.
   */
  adopt(heads: Readonly<Record<string, Readonly<Record<string, string>>>>): Promise<void> {
    return this.#alone(async () => {
      const seen = readSeen(this.#file);
      for (const [repo, its] of Object.entries(heads)) {
        const at = `${dealtWith(repo)}\n`;
        for (const key of Object.keys(seen)) if (key.startsWith(at)) delete seen[key];
        for (const [branch, head] of Object.entries(its)) seen[`${at}${branch}`] = head;
      }
      writeSeen(this.#file, seen);
    });
  }

  /** Does something with the heads seen once nothing else does. */
  #alone(work: () => Promise<void>): Promise<void> {
    const mine = this.#going.catch(() => {}).then(work);
    this.#going = mine;
    return mine;
  }

  async #pass(): Promise<void> {
    try {
      const { now, before } = await this.list();
      const seen = readSeen(this.#file);
      if (own(seen, [...now, ...before])) this.#keep(seen);
      for (const its of now) {
        // Told to take no more meanwhile: what waits for this pass to be over waits no longer than it must.
        if (!this.#takes()) return;
        // One repository that fails (its heads not kept) leaves the others looked at.
        await this.#each(its.project, () => this.#look(its, seen));
      }
    } catch (error) {
      this.#say(`couldn't look at the watched branches: ${(error as Error).message}`);
    }
  }

  async #each<T>(project: string, look: () => Promise<T>): Promise<T | undefined> {
    try {
      return await look();
    } catch (error) {
      this.#say(`${project}: couldn't look at its watched branches: ${(error as Error).message}`);
      return undefined;
    }
  }

  /** Those of this machine's projects, whose settings watch branches. */
  async #here(): Promise<Listed> {
    const all: Listed = { now: [], before: [], never: [], none: [] };
    for (const { project, root } of repositories(paths(this.#dir).checkouts)) {
      const its = await this.#each(project, () => this.#ofProject(project, root));
      const before = this.#known.get(root);
      if (its === "none") {
        this.#known.delete(root);
        // A folder that was deleted may have its checkouts here still.
        if (existsSync(root)) all.none.push(project);
      } else if (its !== undefined) {
        this.#known.set(root, its);
        all.now.push(its);
      } else if (before !== undefined) all.before.push(before);
      else all.never.push(project);
    }
    return all;
  }

  /** The watched projects' folders that don't open now. */
  unopened(): Unopened[] {
    return this.#folders.unopened();
  }

  /** Leaves nothing behind that waits for a folder to open. */
  stop(): void {
    this.#folders.stop();
  }

  get #file(): string {
    return paths(this.#dir).watched;
  }

  /** What a project's settings watch, `none` when that is nothing; or `undefined` when they can't be read now. */
  async #ofProject(project: string, root: string): Promise<Watched | "none" | undefined> {
    // Which branches: the working tree's settings. What a new head runs: its own (`#look`).
    const files = await this.#folders.settings({ project, root });
    if (files === undefined) return undefined;
    const settings = readSettings(root, files);
    if (typeof settings === "string") {
      if (this.#said.get(root) !== settings)
        this.#say(`${project}: its watched branches aren't looked at: ${settings}`);
      this.#said.set(root, settings);
      return undefined;
    }
    this.#said.delete(root);
    if (settings.watch === undefined) return "none";
    // The repository as its settings name it (not what `insteadOf` makes of it): its jobs' and statuses'.
    const configured = (await this.#git(["config", "--get", "remote.origin.url"], root)).out;
    const repo = configured === "" ? undefined : await remoteAddress(configured, root, this.#git);
    return { project, root, repo, watch: settings.watch };
  }

  async #look(its: Watched, seen: Record<string, string>): Promise<void> {
    const { project, root, repo, watch } = its;
    const patterns = Object.keys(watch).filter((name) => isPattern(name) && watch[name] !== false);
    const named = Object.keys(watch).filter((name) => !isPattern(name) && watch[name] !== false);
    const heads = await this.#heads(root, patterns.length > 0 ? ["*"] : named);
    if (heads === undefined || heads.size === 0) return;
    if (patterns.length > 0) this.#begin(its, { patterns, heads }, seen);
    // The branches with a name of their own first: a commit both `main` and a new branch are at is `main`'s, whose
    // set may do more.
    const others = [...heads.keys()].filter((b) => !Object.hasOwn(watch, b) && watchedBy(watch, b)?.set);
    for (const branch of [...named, ...others]) {
      if (!this.#takes()) return;
      const key = `${root}\n${branch}`;
      const head = heads.get(branch);
      if (head === undefined || seen[key] === head) continue;
      const keep = () => {
        seen[key] = head;
        this.#keep(seen);
      };
      const at = `${project} ${branch} at ${head.slice(0, 12)}`;
      if (seen[key] === undefined) {
        if (Object.hasOwn(watch, branch)) {
          keep();
          this.#say(`watching ${project} ${branch} from ${head.slice(0, 12)}`);
          continue;
        }
        // A new branch with no commit of its own yet: made where another is.
        if (Object.entries(seen).some(([k, at]) => at === head && k.startsWith(`${root}\n`))) {
          keep();
          continue;
        }
      }
      const itsJobs = repo !== undefined && this.#ranCommit(head, repo);
      if (itsJobs === "later") continue;
      if (itsJobs) {
        keep();
        continue;
      }
      const theirs = repo !== undefined && (await this.#elsewhere(head, repo));
      if (theirs === "later") continue;
      if (theirs) {
        keep();
        this.#say(`${at}: not run: another Towerline has its jobs already`);
        continue;
      }
      // A failure is tried again next look.
      const fetched = await fetchCommit(root, head, this.#git);
      if (fetched.code !== 0) {
        this.#say(`${at}: couldn't fetch it: ${fetched.err || `git ended with ${fetched.code}`}`);
        continue;
      }
      const files = await commitFiles(root, head, this.#env);
      if (typeof files === "string") {
        this.#say(`${at}: couldn't read its settings (tried again next look): ${files}`);
        continue;
      }
      const own = readSettings(root, files);
      const set = typeof own === "string" ? undefined : watchedBy(own.watch ?? {}, branch)?.set;
      if (set === undefined || set === false) {
        keep();
        this.#say(`${at}: not run: ${typeof own === "string" ? own : "its settings don't watch it"}`);
        continue;
      }
      // The last moment: it is another's from here, if not taken now.
      if (!this.#takes()) return;
      const ran = await this.#command(
        [
          ...this.#self,
          "run",
          "--detach",
          // Refused for a code host that isn't known: its statuses would go nowhere.
          ...(repo !== undefined && hostOf(repo) !== undefined ? ["--report"] : []),
          // Fetched by its id, no branch here says so, and another machine is given only what its remote has.
          "--on-remote",
          "--replace",
          "--project",
          project,
          "--set",
          set,
          "--commit",
          head,
          "--branch",
          branch,
          ...(repo === undefined ? [] : ["--repo", repo]),
        ],
        root,
      );
      if (ran.code !== 0) {
        this.#say(
          `${at}: couldn't queue the set ${set} (tried again next look): ${lastLine(ran.err) || `exit ${ran.code}`}`,
        );
        continue;
      }
      keep();
      // Its first job's id, or the router it went to (`handOver`).
      this.#say(`${at}: queued the set ${set} (${ran.out.trim() || lastLine(ran.err)})`);
    }
  }

  /**
   * The patterns' branches: when one is first watched, those it matches now are kept, not run. A branch that is gone is
   * forgotten: made again, it is new.
   */
  #begin(
    { project, root, watch }: Watched,
    { patterns, heads }: { patterns: string[]; heads: Map<string, string> },
    seen: Record<string, string>,
  ): void {
    let changed = false;
    for (const key of Object.keys(seen)) {
      if (!key.startsWith(`${root}\n`)) continue;
      const name = key.slice(root.length + 1);
      if (isPattern(name) || Object.hasOwn(watch, name) || heads.has(name)) continue;
      delete seen[key];
      changed = true;
    }
    for (const pattern of patterns) {
      if (seen[`${root}\n${pattern}`] !== undefined) continue;
      let there = 0;
      for (const [branch, head] of heads) {
        if (watchedBy(watch, branch)?.name !== pattern) continue;
        there++;
        seen[`${root}\n${branch}`] ??= head;
      }
      seen[`${root}\n${pattern}`] = WATCHED;
      changed = true;
      this.#say(`watching ${project} ${pattern}: new commits from now on (${there} there already)`);
    }
    // Where the branches not watched are: once one is, it waits for its next commit too.
    for (const [branch, head] of heads) {
      const key = `${root}\n${branch}`;
      if (watchedBy(watch, branch)?.set || seen[key] === head) continue;
      seen[key] = head;
      changed = true;
    }
    if (changed) this.#keep(seen);
  }

  #keep(seen: Record<string, string>): void {
    writeSeen(this.#file, seen);
    this.#onKept();
  }

  /**
   * The heads on `origin` of these branches (`*`: all of them), or nothing when they can't be known now (no network).
   * Branches only (`refs/heads`): what a fork's pull request brings (`refs/pull`) never runs here.
   */
  async #heads(root: string, branches: readonly string[]): Promise<Map<string, string> | undefined> {
    if (branches.length === 0) return undefined;
    const listed = await this.#git(["ls-remote", "origin", ...branches.map((b) => `${HEADS}${b}`)], root);
    if (listed.code !== 0) return undefined;
    const heads = new Map<string, string>();
    for (const line of listed.out.split("\n")) {
      const [head = "", ref = ""] = line.split("\t");
      // Those refs alone: git lists every ref that ends with one too (a branch `x/refs/heads/main`).
      if (!ref.startsWith(HEADS) || !/^[0-9a-f]{40,64}$/.test(head)) continue;
      const branch = ref.slice(HEADS.length);
      if (branches.includes("*") || branches.includes(branch)) heads.set(branch, head);
    }
    return heads;
  }
}

/**
 * The head of a branch on a remote, or nothing when it has none of that name: that name alone, though git takes one for a
 * pattern (`m[a]in`), and lists every ref that ends with it. Throws when it can't be asked.
 */
export async function headOf(root: string, branch: string, git: Git, remote = "origin"): Promise<string | undefined> {
  const ref = `${HEADS}${branch}`;
  const { code, out, err } = await git(["ls-remote", remote, ref], root);
  if (code !== 0) throw new Error(`its remote couldn't be asked: ${lastLine(err) || `exit ${code}`}`);
  const its = out.split("\n").map((line) => line.split("\t"));
  return its.find(([, name]) => name === ref)?.[0];
}

/** Fetches a commit's objects from `origin`, without moving the user's `origin/<branch>` or `FETCH_HEAD`. */
export const fetchCommit = (root: string, commit: string, git: Git): ReturnType<Git> =>
  git(["fetch", "--quiet", "--no-write-fetch-head", "origin", commit], root);

/**
 * The new heads that lie for a while before they are run: another Towerline may be about to say that it has them. Each is looked
 * at again until then.
 */
export class Lying {
  /** Since when each lies here. */
  readonly #since = new Map<string, number>();

  /** Whether a head lies still, `ms` from when it was first asked for; 0: no other could take it now, so none lies. */
  lies(head: string, repo: string, now: number, ms: number): boolean {
    if (ms === 0) {
      this.clear();
      return false;
    }
    // Two repositories may have the same commit, and not at the same time.
    const its = `${repo} ${head}`;
    const since = this.#since.get(its) ?? now;
    this.#since.set(its, since);
    return now - since < ms;
  }

  /** From here on each lies anew. */
  clear(): void {
    this.#since.clear();
  }
}

/** Under what the heads are kept that another Towerline dealt with, until its repository's folders here are known. */
const dealtWith = (repo: string): string => `> ${repo}`;

/** The heads of a repository's branches as they are kept, what another dealt with over its own. */
export function headsKept(
  seen: Readonly<Record<string, string>>,
  { root, repo }: Pick<Watched, "root" | "repo">,
): Record<string, string> {
  const under = (at: string) =>
    Object.entries(seen).flatMap(([key, head]) =>
      key.startsWith(`${at}\n`) ? [[key.slice(at.length + 1), head] as const] : [],
    );
  return Object.fromEntries([...under(root), ...(repo === undefined ? [] : under(dealtWith(repo)))]);
}

/** Has what another dealt with be these folders' own, for the branches that each knows. Whether there was any. */
function own(seen: Record<string, string>, all: readonly Watched[]): boolean {
  let some = false;
  for (const { repo } of all) {
    if (repo === undefined) continue;
    const at = `${dealtWith(repo)}\n`;
    for (const key of Object.keys(seen)) {
      if (!key.startsWith(at)) continue;
      const branch = key.slice(at.length);
      for (const { root, watch } of all.filter((its) => its.repo === repo)) {
        const own = `${root}\n${branch}`;
        // One that it watches or had a head of. With a pattern, the next look forgets those that aren't on the remote (`#begin`).
        if (seen[own] !== undefined || Object.hasOwn(watch, branch) || Object.keys(watch).some(isPattern))
          seen[own] = seen[key] as string;
      }
      delete seen[key];
      some = true;
    }
  }
  return some;
}

/** Where a repository's branches are among its refs. */
const HEADS = "refs/heads/";

/** The heads seen of each watched branch (`<root>\n<branch>`), and the patterns watched, or none when the file isn't there or can't be read. */
export function readSeen(file: string): Record<string, string> {
  try {
    const said = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (said === null || typeof said !== "object" || Array.isArray(said)) return {};
    return Object.fromEntries(Object.entries(said).filter((e): e is [string, string] => typeof e[1] === "string"));
  } catch {
    return {};
  }
}

/** Keeps the heads seen, replacing the file whole (a crash halfway leaves the one before). */
export function writeSeen(file: string, seen: Record<string, string>): void {
  const next = `${file}.${process.pid}.tmp`;
  writeFileSync(next, `${JSON.stringify(seen)}\n`, { mode: 0o600 });
  renameSync(next, file);
}

export function lastLine(text: string): string {
  return text.trim().split("\n").at(-1) ?? "";
}

/** Runs `command` in `cwd`, without git's variables for one repository, stopped after `START_MS`. */
export async function startCommand(
  command: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<Ran> {
  const proc = Bun.spawn([...command], {
    cwd,
    env: withoutGitEnv(env),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: START_MS,
  });
  // Its end first, then what it wrote, for a moment: the background run it starts may hold its output open.
  const code = await proc.exited;
  const read = (stream: ReadableStream<Uint8Array>) =>
    Promise.race([new Response(stream).text(), Bun.sleep(READ_MS).then(() => "")]);
  const [out, err] = await Promise.all([read(proc.stdout), read(proc.stderr)]);
  return { code, out, err };
}
