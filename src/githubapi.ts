import { type Exec, execWith } from "./exec.ts";

/** An answer of GitHub's REST API: its HTTP status and its body. */
export interface Answer {
  status: number;
  body: string;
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
const REQUEST_MS = 60_000;

/** The API through `gh api`, its answer read whole (`--include`: the status line first, whatever the status). */
export function ghApi(exec: Exec = execWith(undefined, REQUEST_MS)): GitHubApi {
  // A job's log has terminal escape sequences (its colors), which JSON never has: a newer `gh` prints them only when told it
  // may; an older one prints them anyway and doesn't know the flag. Asked until `gh` answers once.
  let escapes: string[] | undefined;
  const allowEscapes = async () => {
    if (escapes !== undefined) return escapes;
    const { code, out } = await exec(["gh", "api", "--help"]);
    const flags = out.includes("--allow-escape-sequences") ? ["--allow-escape-sequences"] : [];
    if (code === 0) escapes = flags;
    return flags;
  };
  return {
    async request(method, path, body = {}) {
      const flags = ["--include", ...(path.endsWith("/logs") ? await allowEscapes() : []), "--method", method];
      const { code, out } = await exec(["gh", "api", ...flags, path, ...fieldArgs(body)]);
      if (code === 127) throw new Error("`gh` isn't installed");
      const answer = parseAnswer(out);
      if (answer === undefined)
        throw new Error(`\`gh api\` said nothing (exit ${code}): \`gh auth status\` may say why`);
      return answer;
    },
    async ready() {
      const { code } = await exec(["gh", "auth", "status"]);
      if (code === 127) return "`gh` isn't installed (or give the agent a token: `GH_TOKEN`)";
      return code === 0
        ? undefined
        : "`gh` isn't logged in (`gh auth login`, or `GH_TOKEN` in the agent's environment)";
    },
  };
}

/** `gh api`'s field flags for a body: `-f` for strings (as they are), `-F` for booleans, `name[key]` one level down. */
function fieldArgs(body: Record<string, unknown>): string[] {
  return Object.entries(body).flatMap(([key, value]) => {
    if (typeof value === "boolean") return ["-F", `${key}=${value}`];
    if (typeof value === "object" && value !== null) {
      return Object.entries(value).flatMap(([inner, v]) => ["-f", `${key}[${inner}]=${String(v)}`]);
    }
    return ["-f", `${key}=${String(value)}`];
  });
}

/** `gh api --include`'s output as an answer: `HTTP/2.0 200 OK`, the headers, a blank line, the body. */
export function parseAnswer(out: string): Answer | undefined {
  const status = /^HTTP\/[\d.]+ (\d{3})/.exec(out);
  if (status === null) return undefined;
  const blank = /\r?\n\r?\n/.exec(out);
  return { status: Number(status[1]), body: blank === null ? "" : out.slice(blank.index + blank[0].length) };
}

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
    return { status: res.status, body: await res.text() };
  };
  return {
    request: ask,
    async ready() {
      const { status } = await ask("GET", "rate_limit");
      return status === 200 ? undefined : `GitHub refused the token in \`GH_TOKEN\` (${status})`;
    },
  };
}

/** The API for this environment: over HTTPS when it has a token (`GH_TOKEN`, `GITHUB_TOKEN`), else through `gh`. */
export function githubApi(env: Record<string, string | undefined> = process.env, ms = REQUEST_MS): GitHubApi {
  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  return token ? httpApi(token, fetch, ms) : ghApi(execWith(env.PATH, ms));
}
