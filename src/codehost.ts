/** A pull request: its number, and its page when it is known. */
export interface PullRequest {
  number: number;
  url: string | null;
}

/**
 * A repository's code host, as Towerline uses it. Every host answers the same questions, so the core needn't know
 * which one it is (docs/PLAN.md › What stays out of the core).
 */
export interface CodeHost {
  /** The page of pull request `number`. */
  pullUrl(number: number): string;
  /** The open pull request whose head is `branch`, or nothing (none, or the host couldn't be asked). */
  pullRequest(branch: string): Promise<PullRequest | undefined>;
}

/** Runs a program and says how it ended: its exit code, and what it wrote to stdout. */
export type Exec = (command: readonly string[]) => Promise<{ code: number; out: string }>;

/**
 * Where programs such as `gh` are looked for besides `PATH`: an agent that launchd started has a short one, without
 * Homebrew's folders.
 */
const MORE_PATH = ["/opt/homebrew/bin", "/usr/local/bin"];

/** How long a code host's program may take to answer. */
const EXEC_MS = 15_000;

/**
 * Runs programs with `path` and the usual folders as `PATH`, never asking anything (no terminal), and stops one that
 * takes longer than `timeoutMs`. A program that isn't there ends with 127, as a shell says.
 */
export function execWith(path: string | undefined = process.env.PATH, timeoutMs = EXEC_MS): Exec {
  const PATH = [...(path ?? "").split(":").filter((p) => p !== ""), ...MORE_PATH].join(":");
  return async (command) => {
    const program = Bun.which(command[0] as string, { PATH });
    if (program === null) return { code: 127, out: "" };
    const proc = Bun.spawn([program, ...command.slice(1)], {
      env: { ...process.env, PATH, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: timeoutMs,
    });
    // Its end first: a program stopped for its time may leave a child holding its output open.
    const code = await proc.exited;
    return { code, out: await new Response(proc.stdout).text() };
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

  async pullRequest(branch: string): Promise<PullRequest | undefined> {
    try {
      const { code, out } = await this.#exec([
        "gh",
        "pr",
        "list",
        // Joined to their flags: a branch that starts with `-` stays a value.
        `--repo=${this.#slug}`,
        `--head=${branch}`,
        "--state=open",
        "--json=number,url",
        "--limit=1",
      ]);
      if (code !== 0) return undefined;
      const [found] = JSON.parse(out) as { number?: unknown; url?: unknown }[];
      if (found === undefined || !Number.isInteger(found.number) || (found.number as number) < 1) return undefined;
      return {
        number: found.number as number,
        url: typeof found.url === "string" ? found.url : this.pullUrl(found.number as number),
      };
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
  readonly #hostOf: (repo: string) => CodeHost | undefined;
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #asked = new Map<string, { at: number; answer: Promise<PullRequest | undefined> }>();

  constructor({
    hostOf: hosts = (repo: string) => hostOf(repo),
    ttlMs = 60_000,
    now = Date.now,
  }: { hostOf?: (repo: string) => CodeHost | undefined; ttlMs?: number; now?: () => number } = {}) {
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
