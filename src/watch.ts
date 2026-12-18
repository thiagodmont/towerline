import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { type Git, gitWith, type Repository, repositories, withoutGitEnv } from "./checkout.ts";
import { repoUrl } from "./codehost.ts";
import { paths } from "./paths.ts";
import { commitFiles, readSettings } from "./settings.ts";

/** How often the agent asks the code host for the watched branches' heads: a merge is checked within a few minutes. */
export const WATCH_MS = 120_000;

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
  /** Whether a job of the repository ran for this commit here (`Store.hasCommit`): a push from here queued its own. */
  ranCommit: (commit: string, repo: string) => boolean;
  /** The environment git and the run get. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Where it says what it did: the agent's log. */
  say: (line: string) => void;
  /** Runs git in a folder (`gitWith`). */
  git?: Git;
  /** Starts a command in a folder and says how it ended. */
  start?: (command: readonly string[], cwd: string) => Promise<Ran>;
}

/**
 * Watched branches (docs/PLAN.md › Watched branches): for each repository the background runs have checkouts of, the
 * branches its settings watch (`watch:`) are asked after on its `origin`. A new head no job here ran (a merge on the
 * code host, a push from elsewhere) runs the set the head's own settings name for it, as the pre-push hook's run
 * would: `towerline run --detach --report --replace --set …` for that commit. The first head seen of a branch is only
 * kept: the agent checks what changes once it watches, not what was there before.
 */
export class Watcher {
  readonly #dir: string;
  readonly #self: readonly string[];
  readonly #ranCommit: (commit: string, repo: string) => boolean;
  readonly #env: Readonly<Record<string, string | undefined>>;
  readonly #say: (line: string) => void;
  readonly #git: Git;
  readonly #start: (command: readonly string[], cwd: string) => Promise<Ran>;
  #passing = false;
  /** The settings errors said already, by repository: each is said once, not on every look. */
  readonly #said = new Map<string, string>();

  constructor(options: WatcherOptions) {
    this.#dir = options.dir;
    this.#self = options.self;
    this.#ranCommit = options.ranCommit;
    this.#env = options.env ?? process.env;
    this.#say = options.say;
    this.#git = options.git ?? gitWith(this.#env);
    this.#start = options.start ?? ((command, cwd) => startCommand(command, cwd, this.#env));
  }

  /** One look at every watched branch; nothing when the last look hasn't ended. What fails is said, not thrown. */
  async pass(): Promise<void> {
    if (this.#passing) return;
    this.#passing = true;
    try {
      const seen = readSeen(this.#file);
      for (const repository of repositories(paths(this.#dir).checkouts)) {
        // One repository that fails (a checkout it can't read, its heads not kept) leaves the others looked at.
        try {
          await this.#look(repository, seen);
        } catch (error) {
          this.#say(`${repository.project}: couldn't look at its watched branches: ${(error as Error).message}`);
        }
      }
    } catch (error) {
      this.#say(`couldn't look at the watched branches: ${(error as Error).message}`);
    } finally {
      this.#passing = false;
    }
  }

  get #file(): string {
    return paths(this.#dir).watched;
  }

  async #look(repository: Repository, seen: Record<string, string>): Promise<void> {
    const { project, root } = repository;
    if (!existsSync(root)) return;
    // Which branches: the working tree's settings. What a new head runs: its own (below).
    const settings = readSettings(root);
    if (typeof settings === "string") {
      if (this.#said.get(root) !== settings)
        this.#say(`${project}: its watched branches aren't looked at: ${settings}`);
      this.#said.set(root, settings);
      return;
    }
    this.#said.delete(root);
    if (settings.watch === undefined) return;
    // The repository as its settings name it (not what `insteadOf` makes of it): its jobs' and statuses'.
    const configured = (await this.#git(["config", "--get", "remote.origin.url"], root)).out;
    const repo = configured === "" ? undefined : repoUrl(configured);
    for (const branch of Object.keys(settings.watch)) {
      const key = `${root}\n${branch}`;
      const head = await this.#head(root, branch);
      if (head === undefined || seen[key] === head) continue;
      const keep = () => {
        seen[key] = head;
        writeSeen(this.#file, seen);
      };
      const at = `${project} ${branch} at ${head.slice(0, 12)}`;
      if (seen[key] === undefined) {
        keep();
        this.#say(`watching ${project} ${branch} from ${head.slice(0, 12)}`);
        continue;
      }
      if (repo !== undefined && this.#ranCommit(head, repo)) {
        keep();
        continue;
      }
      // Its objects, without moving the user's `origin/<branch>` or `FETCH_HEAD`: a failure is tried again next look.
      const fetched = await this.#git(["fetch", "--quiet", "--no-write-fetch-head", "origin", head], root);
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
      const set = typeof own === "string" || !Object.hasOwn(own.watch ?? {}, branch) ? undefined : own.watch?.[branch];
      if (set === undefined) {
        keep();
        this.#say(`${at}: not run: ${typeof own === "string" ? own : "its settings don't watch it"}`);
        continue;
      }
      const ran = await this.#start(
        [
          ...this.#self,
          "run",
          "--detach",
          "--report",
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

  /** The branch's head on `origin`, or nothing when it can't be known now (no such branch, no network). */
  async #head(root: string, branch: string): Promise<string | undefined> {
    const ref = `refs/heads/${branch}`;
    const listed = await this.#git(["ls-remote", "origin", ref], root);
    if (listed.code !== 0) return undefined;
    // That ref alone: git lists every ref that ends with it too (a branch `x/refs/heads/main`), and one may come first.
    const head = listed.out
      .split("\n")
      .map((line) => line.split("\t"))
      .find(([, name]) => name === ref)?.[0];
    return head !== undefined && /^[0-9a-f]{40,64}$/.test(head) ? head : undefined;
  }
}

/** The heads seen of each watched branch (`<root>\n<branch>`), or none when the file isn't there or can't be read. */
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
function writeSeen(file: string, seen: Record<string, string>): void {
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
