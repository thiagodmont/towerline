import { describe, expect, it, spyOn } from "bun:test";
import {
  type CodeHost,
  type CommitStatus,
  GitHub,
  hostOf,
  PullRequests,
  parsePullRequest,
  repoUrl,
} from "../src/codehost.ts";
import { type Answer, type GitHubApi, githubRepo } from "../src/githubtoken.ts";

describe("a repository's URL", () => {
  it("is kept without credentials, in whichever form git has it", () => {
    expect(repoUrl("https://me:secret@github.com/acme/web.git")).toBe("https://github.com/acme/web.git");
    expect(repoUrl("https://ghp_token@github.com/acme/web")).toBe("https://github.com/acme/web");
    expect(repoUrl("ssh://git:pw@github.com/acme/web.git")).toBe("ssh://git@github.com/acme/web.git");
    expect(repoUrl("git@github.com:acme/web.git")).toBe("git@github.com:acme/web.git");
    expect(repoUrl("/Users/me/src/web")).toBe("/Users/me/src/web");
    expect(repoUrl("file:///Users/me/src/web")).toBe("file:///Users/me/src/web");
  });

  it("names its GitHub repository, when it is one", () => {
    for (const url of [
      "https://github.com/acme/web.git",
      "https://GitHub.com/acme/web/",
      "git@github.com:acme/web.git",
      "github.com:acme/web",
      "ssh://git@github.com/acme/web.git",
    ]) {
      expect(githubRepo(url)).toBe("acme/web");
    }
    for (const url of [
      "https://gitlab.com/acme/web.git",
      "git@gitlab.com:acme/web.git",
      "https://github.com/acme",
      "https://github.com/acme/web/tree/main",
      "/Users/me/src/web",
    ]) {
      expect(githubRepo(url)).toBeUndefined();
    }
    expect(hostOf("https://gitlab.com/acme/web.git")).toBeUndefined();
    expect(hostOf("git@github.com:acme/web.git")?.pullUrl(3)).toBe("https://github.com/acme/web/pull/3");
  });
});

describe("--pr", () => {
  it("is a number, or a pull request's page", () => {
    expect(parsePullRequest("12")).toEqual({ number: 12, url: null });
    expect(parsePullRequest("#12")).toEqual({ number: 12, url: null });
    expect(parsePullRequest("https://github.com/acme/web/pull/7")).toEqual({
      number: 7,
      url: "https://github.com/acme/web/pull/7",
    });
    expect(parsePullRequest("https://gitlab.com/acme/web/-/merge_requests/8?x=1")).toMatchObject({ number: 8 });
    expect(parsePullRequest("https://tok@github.com/acme/web/pull/9")).toEqual({
      number: 9,
      url: "https://github.com/acme/web/pull/9",
    });
  });

  it("refuses anything else", () => {
    for (const value of ["0", "-1", "1.5", "x", "https://github.com/acme/web", "ftp://h/pull/3", "99999999999999999"]) {
      expect(parsePullRequest(value)).toBe("`--pr` is a pull request's number, or its page's URL");
    }
  });
});

/** GitHub's API, answering each path as `answers` says (nothing: it fails), and what it was asked. */
function hub(answers: Record<string, unknown>) {
  const asked: string[] = [];
  const api = apiOf(async (method, path) => {
    asked.push(`${method} ${path}`);
    return path in answers ? { status: 200, body: JSON.stringify(answers[path]) } : { status: 404, body: "{}" };
  });
  return { asked, api };
}
const apiOf = (request: GitHubApi["request"]): GitHubApi => ({ request, ready: async () => undefined });

describe("GitHub", () => {
  const pulls = (slug: string, head: string) =>
    `repos/${slug}/pulls?head=${encodeURIComponent(head)}&state=open&per_page=1`;

  it("asks for the open pull request from the branch into this repository", async () => {
    const { asked, api } = hub({
      [pulls("acme/web", "acme:fix/login")]: [{ number: 12, html_url: "https://github.com/acme/web/pull/12" }],
    });
    expect(await new GitHub("acme/web", api).pullRequest("fix/login")).toEqual({
      number: 12,
      url: "https://github.com/acme/web/pull/12",
    });
    expect(asked).toEqual([`GET ${pulls("acme/web", "acme:fix/login")}`]);
  });

  it("and for a fork, into the repository it was forked from", async () => {
    const { api } = hub({
      [pulls("me/web", "me:fix")]: [],
      "repos/me/web": { parent: { full_name: "acme/web" } },
      [pulls("acme/web", "me:fix")]: [{ number: 7 }],
    });
    expect(await new GitHub("me/web", api).pullRequest("fix")).toEqual({
      number: 7,
      url: "https://github.com/acme/web/pull/7",
    });
  });

  it("has none when there is none, GitHub can't be asked, or says something else", async () => {
    const none = (answers: Record<string, unknown>) => new GitHub("me/web", hub(answers).api).pullRequest("b");
    expect(await none({})).toBeUndefined();
    expect(await none({ [pulls("me/web", "me:b")]: [], "repos/me/web": {} })).toBeUndefined();
    expect(
      await none({ [pulls("me/web", "me:b")]: [{ number: 0 }], "repos/me/web": { parent: { full_name: "x" } } }),
    ).toBeUndefined();
    expect(await none({ [pulls("me/web", "me:b")]: { message: "Not Found" } })).toBeUndefined();
    const garbled = apiOf(async () => ({ status: 200, body: "not json" }));
    expect(await new GitHub("me/web", garbled).pullRequest("b")).toBeUndefined();
    const throwing = apiOf(async () => {
      throw new Error("`gh` isn't installed");
    });
    expect(await new GitHub("me/web", throwing).pullRequest("b")).toBeUndefined();
  });
});

describe("what a standby asks GitHub", () => {
  it("is whether a Towerline has a commit's jobs already", async () => {
    const page = (n: number) => `repos/acme/web/commits/abc/status?per_page=100&page=${n}`;
    const of = (...pages: unknown[]) =>
      new GitHub("acme/web", hub(Object.fromEntries(pages.map((said, i) => [page(i + 1), said]))).api).hasStatus("abc");
    expect(await of({ statuses: [{ context: "other/ci" }, { context: "towerline/ci/a" }] })).toBe(true);
    expect(await of({ statuses: [{ context: "not/towerline/ci" }, null] })).toBe(false);
    expect(await of({ statuses: [] })).toBe(false);
    const full = { statuses: new Array(100).fill({ context: "other/ci" }) };
    expect(await of(full, { statuses: [{ context: "towerline/ci/a" }] })).toBe(true);
    expect(await of(full, { statuses: [] })).toBe(false);
    // The next page isn't said: nothing is known.
    expect(await of(full)).toBeUndefined();
    expect(await of({ message: "Not Found" })).toBeUndefined();
    expect(await new GitHub("acme/web", hub({}).api).hasStatus("abc")).toBeUndefined();
  });

  it("is whether its login may push there", async () => {
    const of = (answer: unknown) => new GitHub("acme/web", hub({ "repos/acme/web": answer }).api).mayPush();
    expect(await of({ permissions: { push: true } })).toBe(true);
    expect(await of({ permissions: { push: false, pull: true } })).toBe(false);
    expect(await of({})).toBe(false);
    expect(await new GitHub("acme/web", hub({}).api).mayPush()).toBeUndefined();
  });
});

describe("a commit status on GitHub", () => {
  const status = { state: "success", context: "towerline/check", description: "@passed in 6 min" } as const;

  /** What was asked to post `more`, answered with this. */
  const posting = async (more: Partial<CommitStatus>, answer: Answer = { status: 201, body: "{}" }) => {
    const asked: unknown[] = [];
    const api = apiOf(async (...its) => {
      asked.push(its);
      return answer;
    });
    return { said: await new GitHub("acme/web", api).postStatus("abc", { ...status, ...more }), asked };
  };

  it("is asked for by what its commit is called, which leads nowhere else", async () => {
    const asked: string[] = [];
    const api = apiOf(async (_, path) => {
      asked.push(path);
      return { status: 200, body: "{}" };
    });
    await new GitHub("acme/web", api).postStatus("../x", status);
    await new GitHub("acme/web", api).hasStatus("../x");
    expect(asked).toEqual([
      "repos/acme/web/statuses/..%2Fx",
      "repos/acme/web/commits/..%2Fx/status?per_page=100&page=1",
    ]);
  });

  it("is posted as it is, with where the job runs when that has a page", async () => {
    expect(await posting({})).toEqual({ said: "posted", asked: [["POST", "repos/acme/web/statuses/abc", status]] });
    const page = "https://github.com/acme/web/actions/runs/7";
    expect((await posting({ url: page })).asked).toEqual([
      ["POST", "repos/acme/web/statuses/abc", { ...status, target_url: page }],
    ]);
  });

  it("says when GitHub has no such commit yet, or the post failed", async () => {
    const saying = async (code: number, message: string) =>
      (await posting({}, { status: code, body: JSON.stringify({ message }) })).said;
    expect(await saying(422, "No commit found for SHA: abc")).toBe("no-commit");
    expect(await saying(401, "Bad credentials")).toEqual({ failed: "GitHub answers 401: Bad credentials" });
    // A proxy's page, and an answer with no words.
    for (const body of ["<html>", "{}"])
      expect((await posting({}, { status: 502, body })).said).toEqual({ failed: "GitHub answers 502" });
    const throwing = apiOf(async () => {
      throw new Error("`gh` isn't installed");
    });
    expect(await new GitHub("acme/web", throwing).postStatus("abc", status)).toEqual({
      failed: "`gh` isn't installed",
    });
  });

  it("is posted with the token of this process, when it has one, and waited for no longer than 15 s", async () => {
    const { GH_TOKEN } = process.env;
    process.env.GH_TOKEN = "t0ken";
    const limit = spyOn(AbortSignal, "timeout");
    const asked: unknown[] = [];
    const web = spyOn(globalThis, "fetch").mockImplementation((async (url: string, { headers }: RequestInit) => {
      asked.push([url, (headers as Record<string, string>).Authorization]);
      return new Response("{}", { status: 201 });
    }) as unknown as typeof fetch);
    try {
      expect(await hostOf("https://github.com/acme/web.git")?.postStatus("abc", status)).toBe("posted");
      expect(asked).toEqual([["https://api.github.com/repos/acme/web/statuses/abc", "Bearer t0ken"]]);
      expect(limit.mock.calls).toEqual([[15_000]]);
    } finally {
      web.mockRestore();
      limit.mockRestore();
      if (GH_TOKEN === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = GH_TOKEN;
    }
  });
});

describe("finding a branch's pull request", () => {
  function counting(answer: number | undefined) {
    const asked: string[] = [];
    const host: Pick<CodeHost, "pullRequest"> = {
      pullRequest: async (branch) => {
        asked.push(branch);
        return answer === undefined ? undefined : { number: answer, url: `u/${answer}` };
      },
    };
    return { asked, host };
  }

  it("asks the code host once a while for each branch", async () => {
    let now = 0;
    const { asked, host } = counting(12);
    const prs = new PullRequests({ hostOf: () => host, ttlMs: 1000, now: () => now });
    expect(await prs.find("r", "a")).toEqual({ number: 12, url: "u/12" });
    expect(await prs.find("r", "a")).toEqual({ number: 12, url: "u/12" });
    await prs.find("r", "b");
    expect(asked).toEqual(["a", "b"]);
    now = 1000;
    await prs.find("r", "a");
    expect(asked).toEqual(["a", "b", "a"]);
  });

  it("finds none in a repository whose code host Towerline doesn't know", async () => {
    expect(await new PullRequests({ hostOf: () => undefined }).find("r", "a")).toBeUndefined();
    expect(await new PullRequests().find("/Users/me/src/web", "a")).toBeUndefined();
  });
});
