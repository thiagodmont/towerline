/*
 * GitHub, asked over HTTPS with a token, and what one is good for. A standby's starter asks it too (docs/plan/cloudflare.md ›
 * What runs there), which runs where neither Bun nor Node is: nothing of theirs is used here.
 */

/** An answer of GitHub's REST API: its HTTP status and its body. */
export interface Answer {
  status: number;
  body: string;
  /** Until when the token is good that it was asked with (ms since 1970), when it says so. */
  ends?: number;
}

/**
 * GitHub's REST API, as the GitHub target and the code host ask it: over HTTPS with the token of the environment, when it
 * has one (a router or a standby may have no `gh`), else through `gh`, with its user's login. Never with a token from a
 * repository.
 */
export interface GitHubApi {
  /** Asks it. A body's values are strings, booleans or one level of strings (`inputs`). Throws when it can't ask. */
  request(method: "GET" | "POST", path: string, body?: Record<string, unknown>): Promise<Answer>;
  /** Why it can't ask now (no `gh`, not logged in, a token refused), or nothing when it can. */
  ready(): Promise<string | undefined>;
}

/** How long one request to GitHub may take. */
export const REQUEST_MS = 60_000;

/** The API over HTTPS with a token, given as a bearer: what a machine with no `gh` uses. */
export function httpApi(token: string, fetcher: typeof fetch = fetch, ms = REQUEST_MS): GitHubApi {
  const ask = async (method: "GET" | "POST", path: string, body?: Record<string, unknown>) => {
    const res = await fetcher(`https://api.github.com/${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "towerline",
        ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
      },
      ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
      signal: AbortSignal.timeout(ms),
    });
    // `2027-01-03 05:00:00 UTC`
    const ends = Date.parse((res.headers.get("github-authentication-token-expiration") ?? "").replace(" UTC", "Z"));
    return { status: res.status, body: await res.text(), ...(Number.isNaN(ends) ? {} : { ends }) };
  };
  return {
    request: ask,
    async ready() {
      const { status } = await ask("GET", "rate_limit");
      return status === 200 ? undefined : `GitHub refused the token in \`GH_TOKEN\` (${status})`;
    },
  };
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

/** What a standby's token is good for. */
export interface Tried {
  /** Why it isn't enough for each repository where it isn't, by the address that was asked for. */
  lacks: Record<string, string>;
  /** Until when it is good (ms since 1970), when GitHub says so. */
  ends?: number;
}

/** Said of a token that is good for nothing. */
export const REFUSED = "GitHub refuses it: it is mistyped, revoked or expired";

/** A commit that no repository has: a status for it is refused for that, once the token may post any. */
const NO_COMMIT = "0".repeat(40);

/**
 * Tries a token with all that a standby does with it, for each of these repositories, by their addresses: nothing comes of it
 * there. `starts`: it is to start workflows, for jobs on GitHub's machines. Throws when GitHub doesn't say.
 */
export async function tryToken(api: GitHubApi, repos: readonly string[], starts: boolean): Promise<Tried> {
  /** The status of an answer that says whether it may: any other says nothing of the token. */
  const asks = async (says: readonly number[], ...request: Parameters<GitHubApi["request"]>): Promise<Answer> => {
    const answer = await api.request(...request);
    // Only a refusal says that it is for the limit: any other answer may have those words in what it is asked for.
    if (!says.includes(answer.status) || (answer.status === 403 && /rate limit/i.test(answer.body)))
      throw new Error(`GitHub answers ${answer.status} to what the token may do`);
    return answer;
  };
  const { status, ends } = await asks([200, 401], "GET", "rate_limit");
  const whyNot = async (repo: string): Promise<string | undefined> => {
    if (status === 401) return REFUSED;
    const slug = githubRepo(repo);
    if (slug === undefined) return "it is for GitHub's repositories alone";
    const its = `repos/${slug}`;
    const found = await asks([200, 403, 404], "GET", its);
    // What its user may do, also when the token doesn't have a repository that anyone can read.
    const { permissions } = found.status === 200 ? JSON.parse(found.body) : {};
    if (permissions?.push !== true) return "it doesn't have it, or its user may not push to it";
    const read = await asks([200, 403, 404], "GET", `${its}/branches?per_page=1`);
    if (read.status !== 200) return "it may not read its code (Contents: read)";
    const posted = { context: "towerline/standby", state: "success", description: "" };
    // 422: there is no such commit.
    if ((await asks([422, 403, 404], "POST", `${its}/statuses/${NO_COMMIT}`, posted)).status !== 422)
      return "it doesn't have it, or may not post its statuses (Commit statuses: read and write)";
    // One that isn't there, at a name that git allows no branch: who may start it is told so, and nothing starts.
    const none = `${its}/actions/workflows/towerline-has-no-such.yml/dispatches`;
    if (starts && (await asks([404, 422, 403], "POST", none, { ref: "no..such" })).status === 403)
      return "it may not start its workflows (Actions: read and write)";
    return undefined;
  };
  const lacks: Record<string, string> = {};
  for (const repo of repos) {
    const why = await whyNot(repo);
    if (why !== undefined) lacks[repo] = why;
  }
  return { lacks, ...(ends === undefined ? {} : { ends }) };
}
