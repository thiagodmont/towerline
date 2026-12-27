import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CodeHost,
  type Exec,
  execWith,
  GitHub,
  githubRepo,
  hostOf,
  PullRequests,
  parsePullRequest,
  repoUrl,
} from "../src/codehost.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-host-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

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

/** gh, answering each API path as `answers` says (nothing: it fails), and the paths it was asked. */
function gh(answers: Record<string, unknown>) {
  const asked: string[] = [];
  const exec: Exec = async (command) => {
    const path = command.at(-1) as string;
    asked.push(command.join(" "));
    return path in answers ? { code: 0, out: JSON.stringify(answers[path]) } : { code: 1, out: "" };
  };
  return { asked, exec };
}

describe("GitHub", () => {
  const pulls = (slug: string, head: string) =>
    `repos/${slug}/pulls?head=${encodeURIComponent(head)}&state=open&per_page=1`;

  it("asks for the open pull request from the branch into this repository", async () => {
    const { asked, exec } = gh({
      [pulls("acme/web", "acme:fix/login")]: [{ number: 12, html_url: "https://github.com/acme/web/pull/12" }],
    });
    expect(await new GitHub("acme/web", exec).pullRequest("fix/login")).toEqual({
      number: 12,
      url: "https://github.com/acme/web/pull/12",
    });
    expect(asked).toEqual([`gh api --method=GET ${pulls("acme/web", "acme:fix/login")}`]);
  });

  it("and for a fork, into the repository it was forked from", async () => {
    const { exec } = gh({
      [pulls("me/web", "me:fix")]: [],
      "repos/me/web": { parent: { full_name: "acme/web" } },
      [pulls("acme/web", "me:fix")]: [{ number: 7 }],
    });
    expect(await new GitHub("me/web", exec).pullRequest("fix")).toEqual({
      number: 7,
      url: "https://github.com/acme/web/pull/7",
    });
  });

  it("has none when there is none, gh fails, or says something else", async () => {
    const none = (answers: Record<string, unknown>) => new GitHub("me/web", gh(answers).exec).pullRequest("b");
    expect(await none({})).toBeUndefined();
    expect(await none({ [pulls("me/web", "me:b")]: [], "repos/me/web": {} })).toBeUndefined();
    expect(
      await none({ [pulls("me/web", "me:b")]: [{ number: 0 }], "repos/me/web": { parent: { full_name: "x" } } }),
    ).toBeUndefined();
    expect(await none({ [pulls("me/web", "me:b")]: { message: "Not Found" } })).toBeUndefined();
    const garbled: Exec = async () => ({ code: 0, out: "not json" });
    expect(await new GitHub("me/web", garbled).pullRequest("b")).toBeUndefined();
  });
});

describe("what a standby asks GitHub", () => {
  it("is whether a Towerline has a commit's jobs already", async () => {
    const page = (n: number) => `repos/acme/web/commits/abc/status?per_page=100&page=${n}`;
    const of = (...pages: unknown[]) =>
      new GitHub("acme/web", gh(Object.fromEntries(pages.map((said, i) => [page(i + 1), said]))).exec).hasStatus("abc");
    expect(await of({ statuses: [{ context: "other/ci" }, { context: "towerline/ci/a" }] })).toBe(true);
    expect(await of({ statuses: [{ context: "not/towerline/ci" }, null] })).toBe(false);
    expect(await of({ statuses: [] })).toBe(false);
    const full = { statuses: new Array(100).fill({ context: "other/ci" }) };
    expect(await of(full, { statuses: [{ context: "towerline/ci/a" }] })).toBe(true);
    expect(await of(full, { statuses: [] })).toBe(false);
    // The next page isn't said: nothing is known.
    expect(await of(full)).toBeUndefined();
    expect(await of({ message: "Not Found" })).toBeUndefined();
    expect(await new GitHub("acme/web", gh({}).exec).hasStatus("abc")).toBeUndefined();
  });

  it("is whether its login may push there", async () => {
    const of = (answer: unknown) => new GitHub("acme/web", gh({ "repos/acme/web": answer }).exec).mayPush();
    expect(await of({ permissions: { push: true } })).toBe(true);
    expect(await of({ permissions: { push: false, pull: true } })).toBe(false);
    expect(await of({})).toBe(false);
    expect(await new GitHub("acme/web", gh({}).exec).mayPush()).toBeUndefined();
  });
});

describe("a commit status on GitHub", () => {
  const status = { state: "success", context: "towerline/check", description: "@passed in 6 min" } as const;

  it("is posted through gh, its words as they are", async () => {
    const asked: (readonly string[])[] = [];
    const exec: Exec = async (command) => {
      asked.push(command);
      return { code: 0, out: "{}" };
    };
    expect(await new GitHub("acme/web", exec).postStatus("abc", status)).toBe("posted");
    expect(asked).toEqual([
      [
        "gh",
        "api",
        "--method=POST",
        "repos/acme/web/statuses/abc",
        "-f",
        "state=success",
        "-f",
        "context=towerline/check",
        "-f",
        "description=@passed in 6 min",
      ],
    ]);
  });

  it("links to where the job runs, when it says", async () => {
    const asked: (readonly string[])[] = [];
    const exec: Exec = async (command) => {
      asked.push(command);
      return { code: 0, out: "{}" };
    };
    await new GitHub("acme/web", exec).postStatus("abc", {
      ...status,
      url: "https://github.com/acme/web/actions/runs/7",
    });
    expect(asked[0]?.slice(-2)).toEqual(["-f", "target_url=https://github.com/acme/web/actions/runs/7"]);
  });

  it("says when GitHub has no such commit yet, or the post failed", async () => {
    const answering =
      (code: number, out: string): Exec =>
      async () => ({ code, out });
    const noCommit = '{"message":"No commit found for SHA: abc","status":"422"}';
    expect(await new GitHub("acme/web", answering(1, noCommit)).postStatus("abc", status)).toBe("no-commit");
    expect(await new GitHub("acme/web", answering(1, '{"message":"Bad credentials"}')).postStatus("abc", status)).toBe(
      "failed",
    );
    const throwing: Exec = async () => {
      throw new Error("no");
    };
    expect(await new GitHub("acme/web", throwing).postStatus("abc", status)).toBe("failed");
  });
});

describe("running a code host's program", () => {
  it("finds it on PATH, says what it wrote, and never lets it ask anything", async () => {
    const gh = join(dir, "gh");
    writeFileSync(gh, '#!/bin/sh\nprintf "%s %s" "$1" "$GH_PROMPT_DISABLED"\nexit 3\n');
    chmodSync(gh, 0o755);
    expect(await execWith(dir)(["gh", "pr"])).toEqual({ code: 3, out: "pr 1" });
  });

  it("ends with 127 for a program that isn't there", async () => {
    expect(await execWith(dir)(["towerline-no-such-program"])).toEqual({ code: 127, out: "" });
    expect(await execWith(undefined)(["towerline-no-such-program"])).toEqual({ code: 127, out: "" });
  });

  it("doesn't wait on a child it left holding its output", async () => {
    const leaves = join(dir, "leaves");
    writeFileSync(leaves, `#!/bin/sh\n/bin/sleep 300 &\necho $! > '${join(dir, "left")}'\nexit 0\n`);
    chmodSync(leaves, 0o755);
    expect(await execWith(dir)(["leaves"])).toEqual({ code: 0, out: "" });
    // The child still runs.
    process.kill(Number(readFileSync(join(dir, "left"), "utf8")));
  });

  it("stops one that takes too long", async () => {
    const slow = join(dir, "slow");
    // `sleep` by its path: the PATH given here is the test's folder and Homebrew's, which may not have it.
    writeFileSync(slow, "#!/bin/sh\nexec /bin/sleep 300\n");
    chmodSync(slow, 0o755);
    const started = Date.now();
    const { code } = await execWith(dir, 100)(["slow"]);
    expect([0, 127]).not.toContain(code);
    expect(Date.now() - started).toBeGreaterThanOrEqual(90);
  });

  it("stops one that says more than it may, and keeps all that another says", async () => {
    const talks = join(dir, "talks");
    writeFileSync(talks, "#!/bin/sh\nif [ $# = 1 ]; then printf %1000s; exit 3; fi\nwhile :; do printf %1000s; done\n");
    chmodSync(talks, 0o755);
    const most = execWith(dir, 600_000, {}, 100_000);
    expect(await most(["talks", "little"])).toEqual({ code: 3, out: " ".repeat(1_000) });
    await expect(most(["talks"])).rejects.toThrow("`talks` said more than 0 MB: it was stopped");
  });

  it("stops one when it is told to", async () => {
    const slow = join(dir, "slow");
    writeFileSync(slow, "#!/bin/sh\nexec /bin/sleep 300\n");
    chmodSync(slow, 0o755);
    const stop = new AbortController();
    // Its own limit is longer than a test may take: only the signal can stop it.
    const running = execWith(dir, 600_000)(["slow"], undefined, stop.signal);
    setTimeout(() => stop.abort(), 50);
    expect([0, 127]).not.toContain((await running).code);
    // One told before it began, and one that doesn't listen.
    const deaf = join(dir, "deaf");
    writeFileSync(deaf, "#!/bin/sh\ntrap '' TERM\nwhile :; do /bin/sleep 0.1; done\n");
    chmodSync(deaf, 0o755);
    expect([0, 127]).not.toContain((await execWith(dir)(["deaf"], undefined, AbortSignal.abort())).code);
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
