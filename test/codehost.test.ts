import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

describe("GitHub", () => {
  it("asks gh for the open pull request of a branch, the branch kept a value", async () => {
    const asked: (readonly string[])[] = [];
    const exec: Exec = async (command) => {
      asked.push(command);
      return { code: 0, out: '[{"number":12,"url":"https://github.com/acme/web/pull/12"}]' };
    };
    expect(await new GitHub("acme/web", exec).pullRequest("-x")).toEqual({
      number: 12,
      url: "https://github.com/acme/web/pull/12",
    });
    expect(asked).toEqual([
      ["gh", "pr", "list", "--repo=acme/web", "--head=-x", "--state=open", "--json=number,url", "--limit=1"],
    ]);
  });

  it("has none when gh finds none, fails, or says something else", async () => {
    const answering =
      (code: number, out: string): Exec =>
      async () => ({ code, out });
    expect(await new GitHub("acme/web", answering(0, "[]")).pullRequest("b")).toBeUndefined();
    expect(await new GitHub("acme/web", answering(1, "")).pullRequest("b")).toBeUndefined();
    expect(await new GitHub("acme/web", answering(0, "not json")).pullRequest("b")).toBeUndefined();
    expect(await new GitHub("acme/web", answering(0, '[{"number":0}]')).pullRequest("b")).toBeUndefined();
    expect(await new GitHub("acme/web", answering(0, '[{"number":4}]')).pullRequest("b")).toEqual({
      number: 4,
      url: "https://github.com/acme/web/pull/4",
    });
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

  it("stops one that takes too long", async () => {
    const slow = join(dir, "slow");
    writeFileSync(slow, "#!/bin/sh\nexec sleep 5\n");
    chmodSync(slow, 0o755);
    const started = Date.now();
    expect((await execWith(dir, 100)(["slow"])).code).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe("finding a branch's pull request", () => {
  function counting(answer: number | undefined) {
    const asked: string[] = [];
    const host: CodeHost = {
      pullUrl: (n) => `u/${n}`,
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
