import { afterEach, beforeEach, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitWith } from "../src/checkout.ts";
import { HeardRepositories, LENT_LIE_MS } from "../src/heard.ts";
import { cloneOf } from "../src/pushes.ts";

const web = { project: "web", repo: "https://github.com/acme/web.git", watch: { main: "all" }, heads: {} };
const api = { ...web, project: "api", repo: "https://github.com/acme/api.git" };

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "tl-heard-"));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

it("a repository is watched once its host says that it may be, and is asked no more", async () => {
  let may: boolean | undefined;
  let asked = 0;
  const said: string[] = [];
  const heard = new HeardRepositories({
    ...{ repositories: [web], folder, git: gitWith(process.env), say: (line: string) => void said.push(line) },
    hostOf: () => ({
      hasStatus: async () => undefined,
      mayPush: async () => {
        asked++;
        return may;
      },
    }),
  });
  expect([await heard.watched(), await heard.watched()]).toEqual([[], []]);
  expect(said).toEqual([
    "web: its branches aren't watched yet: its code host didn't say whether this standby may push to it",
  ]);
  may = true;
  const root = cloneOf(folder, web.repo);
  expect(await heard.watched()).toEqual([{ project: "web", root, repo: web.repo, watch: web.watch }]);
  expect(await heard.watched()).toHaveLength(1);
  expect([asked, existsSync(join(root, ".git", "config"))]).toEqual([3, true]);
  // What its host doesn't say is no answer: tried again.
  await expect(heard.elsewhere("a", web.repo)).rejects.toThrow("didn't say whether another Towerline");
  // Asked again for each push: one that may no longer push there has its pushes run no more.
  may = false;
  await expect(heard.elsewhere("a", web.repo)).rejects.toThrow("may not push to it any more");
  may = true;
  expect(await heard.watched()).toEqual([]);
});

it("a clone that can't be made keeps no other repository back", async () => {
  const said: string[] = [];
  const bad = cloneOf(folder, web.repo);
  let fails = "init";
  const git = gitWith(process.env);
  const heard = new HeardRepositories({
    ...{ repositories: [web, api], folder, say: (line: string) => void said.push(line) },
    git: async (args, cwd) =>
      cwd === bad && args[0] === fails && args[1] !== "--get"
        ? { code: 128, out: "", err: "no space\n" }
        : git(args, cwd),
    hostOf: () => ({ hasStatus: async () => true, mayPush: async () => true }),
  });
  expect((await heard.watched()).map(({ project }) => project)).toEqual(["api"]);
  expect(said).toEqual(["web: couldn't make its clone: `git init` failed: no space"]);
  fails = "config";
  expect((await heard.watched()).map(({ project }) => project)).toEqual(["api"]);
  expect(said.at(-1)).toBe("web: couldn't make its clone: `git config` failed: no space");
  fails = "";
  expect(await heard.watched()).toHaveLength(2);
  expect(await heard.elsewhere("a", web.repo)).toBe(true);
});

it("a head that no Towerline has lies while its router may be about to, for each repository alone, and no longer", async () => {
  let now = 0;
  let lies = true;
  let has: boolean | undefined = false;
  const heard = new HeardRepositories({
    ...{ repositories: [web, api], folder, git: gitWith(process.env), say: () => {} },
    ...{ lies: () => lies, now: () => now },
    hostOf: () => ({ hasStatus: async () => has, mayPush: async () => true }),
  });
  const at = async (ms: number, repo = web.repo) => {
    now = ms;
    return heard.elsewhere("a", repo);
  };
  expect([await at(0), await at(LENT_LIE_MS - 1)]).toEqual(["later", "later"]);
  // The same commit elsewhere has only just been seen.
  expect([await at(LENT_LIE_MS), await at(LENT_LIE_MS, api.repo)]).toEqual([false, "later"]);
  has = true;
  expect(await at(LENT_LIE_MS + 1, api.repo)).toBe(true);
  // Its router is away, and then there again: it counts anew.
  has = false;
  lies = false;
  expect(await at(LENT_LIE_MS + 2, api.repo)).toBe(false);
  lies = true;
  expect(await at(LENT_LIE_MS + 3)).toBe("later");
});
