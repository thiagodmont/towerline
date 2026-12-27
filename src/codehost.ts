/** A pull request: its number, and its page when it is known. */
export interface PullRequest {
  number: number;
  url: string | null;
}

/** A job's status on its commit, as a code host shows it next to the commit and its pull request's checks. */
export interface CommitStatus {
  state: "pending" | "success" | "failure" | "error";
  /** Its name there (`towerline/check`): a later status of the same name replaces it. */
  context: string;
  /** A line of words: "passed in 6 min 12 s". */
  description: string;
  /** Where it runs, when that has a page (a GitHub run): the status links to it. */
  url?: string;
}

/** How a post went: posted, the commit isn't at the code host (yet), or it failed. */
export type Posted = "posted" | "no-commit" | "failed";

/**
 * A repository's code host, as Towerline uses it. Every host answers the same questions, so the core needn't know
 * which one it is (docs/PLAN.md › What stays out of the core).
 */
export interface CodeHost {
  /** The page of pull request `number`. */
  pullUrl(number: number): string;
  /** The open pull request whose head is `branch`, or nothing (none, or the host couldn't be asked). */
  pullRequest(branch: string): Promise<PullRequest | undefined>;
  /** Posts a job's status on `commit`. */
  postStatus(commit: string, status: CommitStatus): Promise<Posted>;
  /** Whether a Towerline posted a job's status on `commit` already, whosever it is; nothing when the host didn't say. */
  hasStatus(commit: string): Promise<boolean | undefined>;
  /** Whether the login it is asked with may push to the repository; nothing when the host didn't say. */
  mayPush(): Promise<boolean | undefined>;
}

/** Runs a program and says how it ended: its exit code, and what it wrote to stdout. */
export type Exec = (
  command: readonly string[],
  input?: string,
  signal?: AbortSignal,
) => Promise<{ code: number; out: string }>;

/**
 * Where programs such as `gh` are looked for besides `PATH`: an agent that launchd started has a short one, without
 * Homebrew's folders.
 */
const MORE_PATH = ["/opt/homebrew/bin", "/usr/local/bin"];

/** A `PATH` with those folders too, after its own. */
export function morePath(path: string | undefined): string {
  return [...new Set([...(path ?? "").split(":").filter((p) => p !== ""), ...MORE_PATH])].join(":");
}

/** How long a code host's program may take to answer. */
const EXEC_MS = 15_000;

/** How long a program told to stop has before it is made to. */
const STOP_MS = 2000;

/** How long what a program that ended wrote is read: a child it left may hold its output open. */
const READ_MS = 1000;

/**
 * Runs programs with `path` and the usual folders as `PATH`, never asking anything (no terminal), and stops one that
 * takes longer than `timeoutMs`, or once its `signal` says so, with `more` in its environment and `input`, when given, on
 * its stdin (a key, never an argument that `ps` shows). A program that isn't there ends with 127, as a shell says. One
 * that writes over `most` bytes is stopped, and throws: what a box says goes through its provider's program, and is kept
 * in memory.
 */
export function execWith(
  path: string | undefined = process.env.PATH,
  timeoutMs = EXEC_MS,
  more: Readonly<Record<string, string>> = {},
  most?: number,
): Exec {
  const PATH = morePath(path);
  return async (command, input, signal) => {
    const program = Bun.which(command[0] as string, { PATH });
    if (program === null) return { code: 127, out: "" };
    const proc = Bun.spawn([program, ...command.slice(1)], {
      env: { ...process.env, PATH, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1", ...more },
      stdin: input === undefined ? "ignore" : new Blob([input]),
      stdout: "pipe",
      stderr: "ignore",
      timeout: timeoutMs,
      ...(most === undefined ? {} : { maxBuffer: most }),
    });
    let killing: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      proc.kill("SIGTERM");
      killing = setTimeout(() => proc.kill("SIGKILL"), STOP_MS);
    };
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
    // Its end first: a program stopped for its time may leave a child holding its output open, so what it wrote is
    // read for a moment more at most.
    const code = await proc.exited;
    signal?.removeEventListener("abort", stop);
    clearTimeout(killing);
    const out = await Promise.race([new Response(proc.stdout).text(), Bun.sleep(READ_MS).then(() => "")]);
    if (most !== undefined && Buffer.byteLength(out) >= most) {
      throw new Error(`\`${command[0]}\` said more than ${Math.round(most / 1024 ** 2)} MB: it was stopped`);
    }
    return { code, out };
  };
}

/**
 * A repository's URL as it can be kept and shown: without the credentials a remote's URL may carry
 * (`https://user:token@host/…`). A URL with no scheme (`git@github.com:owner/repo.git`, a folder) is kept as it is.
 */
export function repoUrl(remote: string): string {
  const url = URL.canParse(remote) ? new URL(remote) : undefined;
  if (url === undefined || !url.host) return remote;
  url.password = "";
  // Over HTTP the user part is a credential too (a token given as the user); over SSH it's the account (`git@`).
  if (url.protocol === "http:" || url.protocol === "https:") url.username = "";
  return url.toString();
}

/** Whether git takes a remote's address for a path from its repository's folder (`~/repo.git` is from the user's). */
export const isRelativePath = (remote: string) => remote !== "" && !/^[/~]/.test(remote) && !/^[^/]*:/.test(remote);

/** `owner/repo` of a repository on github.com, from its URL in any of git's forms, or nothing. */
export function githubRepo(repo: string): string | undefined {
  let path: string | undefined;
  // A URL has `://`: `github.com:owner/repo` parses as one too, with `github.com:` as its scheme.
  if (repo.includes("://") && URL.canParse(repo)) {
    const url = new URL(repo);
    if (url.hostname.toLowerCase() === "github.com") path = url.pathname;
  } else {
    // scp-like: `git@github.com:owner/repo.git`.
    const scp = /^(?:[^@/]+@)?github\.com:(.+)$/i.exec(repo);
    path = scp?.[1];
  }
  const slug = path
    ?.replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  return slug !== undefined && /^[\w.-]+\/[\w.-]+$/.test(slug) ? slug : undefined;
}

/** A repository on GitHub, asked through the GitHub CLI (`gh`) with the user's own login: Towerline holds no token. */
/** How many statuses GitHub says at a time, at most. */
const PER_PAGE = 100;

export class GitHub implements CodeHost {
  readonly #slug: string;
  readonly #exec: Exec;

  constructor(slug: string, exec: Exec = execWith()) {
    this.#slug = slug;
    this.#exec = exec;
  }

  pullUrl(number: number): string {
    return `https://github.com/${this.#slug}/pull/${number}`;
  }

  /**
   * The open pull request from `branch` of this repository: into this repository, or, for a fork, into the one it
   * was forked from.
   */
  async pullRequest(branch: string): Promise<PullRequest | undefined> {
    const owner = this.#slug.split("/")[0] as string;
    const head = encodeURIComponent(`${owner}:${branch}`);
    const into = async (slug: string) => {
      const found = await this.#api(`repos/${slug}/pulls?head=${head}&state=open&per_page=1`);
      const [pr] = Array.isArray(found) ? (found as { number?: unknown; html_url?: unknown }[]) : [];
      if (pr === undefined || !Number.isSafeInteger(pr.number) || (pr.number as number) < 1) return undefined;
      const number = pr.number as number;
      return {
        number,
        url: typeof pr.html_url === "string" ? pr.html_url : `https://github.com/${slug}/pull/${number}`,
      };
    };
    const here = await into(this.#slug);
    if (here !== undefined) return here;
    const parent = ((await this.#api(`repos/${this.#slug}`)) as { parent?: { full_name?: unknown } } | undefined)
      ?.parent?.full_name;
    return typeof parent === "string" && /^[\w.-]+\/[\w.-]+$/.test(parent) ? into(parent) : undefined;
  }

  async postStatus(commit: string, status: CommitStatus): Promise<Posted> {
    try {
      const { code, out } = await this.#exec([
        "gh",
        "api",
        "--method=POST",
        `repos/${this.#slug}/statuses/${commit}`,
        // `-f`: each value as a string, as it is (`-F` would read `@file` and numbers).
        "-f",
        `state=${status.state}`,
        "-f",
        `context=${status.context}`,
        "-f",
        `description=${status.description}`,
        ...(status.url === undefined ? [] : ["-f", `target_url=${status.url}`]),
      ]);
      if (code === 0) return "posted";
      // GitHub has no such commit (422): a push not there yet.
      return /No commit found for SHA/i.test(out) ? "no-commit" : "failed";
    } catch {
      return "failed";
    }
  }

  async hasStatus(commit: string): Promise<boolean | undefined> {
    // One for each name, the latest.
    for (let page = 1; ; page++) {
      const path = `repos/${this.#slug}/commits/${commit}/status?per_page=${PER_PAGE}&page=${page}`;
      const { statuses } = Object(await this.#api(path)) as { statuses?: unknown };
      if (!Array.isArray(statuses)) return undefined;
      if (statuses.some((status) => String((status as { context?: unknown })?.context).startsWith("towerline/")))
        return true;
      if (statuses.length < PER_PAGE) return false;
    }
  }

  async mayPush(): Promise<boolean | undefined> {
    const found = (await this.#api(`repos/${this.#slug}`)) as { permissions?: { push?: unknown } } | undefined;
    // Said to no one that isn't signed in.
    return found === undefined ? undefined : found.permissions?.push === true;
  }

  /** What GitHub's API answers to a GET of `path`, through `gh`; nothing when it can't be asked or doesn't answer. */
  async #api(path: string): Promise<unknown> {
    try {
      const { code, out } = await this.#exec(["gh", "api", "--method=GET", path]);
      return code === 0 ? JSON.parse(out) : undefined;
    } catch {
      return undefined;
    }
  }
}

/** The code host of a repository, from its URL, or nothing when Towerline doesn't know it. */
export function hostOf(repo: string, exec?: Exec): CodeHost | undefined {
  const slug = githubRepo(repo);
  return slug === undefined ? undefined : new GitHub(slug, exec);
}

/**
 * `--pr`'s value: a pull request's number, or its page (`…/pull/12`, `…/merge_requests/12`). Or why it is neither.
 */
export function parsePullRequest(value: string): PullRequest | string {
  if (/^#?\d+$/.test(value)) {
    const number = Number(value.replace("#", ""));
    if (number >= 1 && Number.isSafeInteger(number)) return { number, url: null };
  } else if (URL.canParse(value) && /^https?:$/.test(new URL(value).protocol)) {
    const found = /\/(?:pull|pulls|merge_requests|pull-requests)\/(\d+)(?:[/?#]|$)/.exec(new URL(value).pathname);
    const number = Number(found?.[1]);
    if (number >= 1 && Number.isSafeInteger(number)) return { number, url: repoUrl(value) };
  }
  return "`--pr` is a pull request's number, or its page's URL";
}

/**
 * Finds the open pull request of a repository's branch, asking its code host once a while for each: the jobs of one
 * push come together, and needn't ask each.
 */
export class PullRequests {
  readonly #hostOf: (repo: string) => Pick<CodeHost, "pullRequest"> | undefined;
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #asked = new Map<string, { at: number; answer: Promise<PullRequest | undefined> }>();

  constructor({
    hostOf: hosts = (repo: string) => hostOf(repo),
    ttlMs = 60_000,
    now = Date.now,
  }: {
    hostOf?: (repo: string) => Pick<CodeHost, "pullRequest"> | undefined;
    ttlMs?: number;
    now?: () => number;
  } = {}) {
    this.#hostOf = hosts;
    this.#ttlMs = ttlMs;
    this.#now = now;
  }

  /** The open pull request of `branch` in `repo`, or nothing (none, a host Towerline doesn't know, no answer). */
  find(repo: string, branch: string): Promise<PullRequest | undefined> {
    const host = this.#hostOf(repo);
    if (host === undefined) return Promise.resolve(undefined);
    const key = `${repo}\n${branch}`;
    const now = this.#now();
    for (const [k, { at }] of this.#asked) if (now - at >= this.#ttlMs) this.#asked.delete(k);
    let asked = this.#asked.get(key);
    if (asked === undefined) {
      asked = { at: now, answer: host.pullRequest(branch) };
      this.#asked.set(key, asked);
    }
    return asked.answer;
  }
}
