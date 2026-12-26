import { describe, expect, it } from "bun:test";
import {
  eachOnce,
  isLimit,
  MOST_PROJECTS,
  mayRun,
  repositoriesOf,
  repositoryNames,
  sameRepository,
  shownRepository,
} from "../src/repositories.ts";

const WEB = "https://github.com/acme/web.git";

describe("a repository's address", () => {
  it("is one with another only when both are surely the same: GitHub's forms, or as written", () => {
    for (const same of [
      "https://github.com/acme/web",
      "https://github.com/acme/web/",
      "https://GitHub.com/Acme/Web.git",
      "git@github.com:acme/web.git",
      "ssh://git@github.com/acme/web.git",
    ]) {
      expect([same, sameRepository(WEB, same)]).toEqual([same, true]);
    }
    // Each of these is, or may be, another place for git, however near it looks.
    for (const other of [
      "https://github.com/acme/web2",
      "https://github.com/acme/web/../secret",
      "https://github.com/acme/secret/../web",
      "https://github.com/acme/%77eb",
      "https://github.com/acme/web%2fsecret",
      "https://github.com/acme/web?x=/acme/web",
      "https://github.com/acme/web#x",
      "https://github.com:8443/acme/web",
      "https://github.com@example.com/acme/web",
      "https://example.com/github.com/acme/web",
      "https://github.com.example.com/acme/web",
      "http://github.com/acme/web",
      "file://github.com/acme/web",
      "ssh://git@github.com:2222/acme/web",
      "ssh://ana@github.com/acme/web",
      "ana@github.com:acme/web",
      "git@github.com:/acme/web",
      "ext::sh -c x https://github.com/acme/web",
      "github.com/acme/web",
      "/srv/github.com/acme/web",
      `${WEB}\n`,
      "",
    ]) {
      expect([other, sameRepository(WEB, other)]).toEqual([other, false]);
    }
    // No other host's forms are known: a user's own folder may be meant by one, and not by the other.
    expect(sameRepository("ana@git.example.com:web", "bo@git.example.com:web")).toBe(false);
    expect(sameRepository("https://git.example.com/web", "https://git.example.com/Web")).toBe(false);
    expect(sameRepository("https://git.example.com/web", "https://git.example.com/web")).toBe(true);
    expect(sameRepository("https://github.com/../web", "git@github.com:../web")).toBe(false);
  });

  it("lets a machine with a limit run only what it names, and one with none anything", () => {
    expect(mayRun(null, WEB)).toBe(true);
    expect(mayRun(null, undefined)).toBe(true);
    expect(mayRun([WEB], "git@github.com:acme/web.git")).toBe(true);
    expect(mayRun([WEB], "https://github.com/acme/api")).toBe(false);
    expect(mayRun([WEB], undefined)).toBe(false);
    expect(mayRun([], WEB)).toBe(false);
  });

  it("is kept in a limit only as an address", () => {
    expect(isLimit([WEB, "/srv/web.git"])).toBe(true);
    expect(isLimit([])).toBe(true);
    for (const wrong of [null, "web", {}, [""], [7], ["a b"], ["a\u001b[2J"], ["x".repeat(2001)]]) {
      expect(isLimit(wrong)).toBe(false);
    }
    expect(isLimit(Array(MOST_PROJECTS + 1).fill(WEB))).toBe(false);
  });

  it("is shown short, and whole where two would be called the same", () => {
    expect(shownRepository("git@github.com:acme/web.git")).toBe("acme/web");
    expect(shownRepository("https://git.example.com/ana/notes.git")).toBe("git.example.com/ana/notes");
    expect(shownRepository("ana@git.example.com:notes")).toBe("git.example.com:notes");
    expect(shownRepository("/srv/notes.git")).toBe("/srv/notes");
    expect(shownRepository("/")).toBe("/");
    expect(repositoryNames([WEB, "/srv/notes.git"])).toEqual(["web", "notes"]);
    expect(repositoryNames([WEB, "https://github.com/bo/Web", "/srv/notes"])).toEqual(["acme/web", "bo/Web", "notes"]);
  });

  it("is listed once, in the form first given", () => {
    expect(eachOnce([WEB, "/a", "git@github.com:acme/web", "/a", "/b"])).toEqual([WEB, "/a", "/b"]);
  });
});

describe("the projects a limit is given", () => {
  const ran = [
    { project: "web-fix", repo: WEB },
    { project: "web", repo: "git@github.com:acme/web.git" },
    { project: "site", repo: "https://github.com/acme/website" },
    { project: "api", repo: "https://github.com/acme/api" },
    { project: "api", repo: "https://git.example.com/bo/api.git" },
  ];

  it("are found by the names their jobs had here, their owner's and theirs, or their address", () => {
    expect(repositoriesOf(["web"], ran)).toEqual([WEB]);
    expect(repositoriesOf(["Web-Fix", "acme/web", "WEB"], ran)).toEqual([WEB]);
    expect(repositoriesOf(["site", "website"], ran)).toEqual(["https://github.com/acme/website"]);
    expect(repositoriesOf(["git.example.com/bo/api"], ran)).toEqual(["https://git.example.com/bo/api.git"]);
    // One no job ran of yet, without what signs in to it.
    expect(
      repositoriesOf(
        ["https://ana:t0ken@example.com/new.git", "git@example.com:new", "example.com:a/new", "/srv/new"],
        [],
      ),
    ).toEqual(["https://example.com/new.git", "git@example.com:new", "example.com:a/new", "/srv/new"]);
  });

  it("are not those of old jobs whose address was a path from their repository's folder", () => {
    const old = { project: "web", repo: "../web.git" };
    expect(repositoriesOf(["web"], [old, { project: "web", repo: "/src/web.git" }])).toEqual(["/src/web.git"]);
    expect(() => repositoriesOf(["web"], [old])).toThrow("no repository whose jobs ran here is called `web`");
  });

  it("are never guessed", () => {
    expect(() => repositoriesOf(["api"], ran)).toThrow(
      "`api` is several repositories: say which (acme/api, https://git.example.com/bo/api.git)",
    );
    // One that only looks like GitHub's is shown as what it is.
    const like = "https://github.com:444/acme/web";
    expect(shownRepository(like)).toBe("github.com:444/acme/web");
    expect(() => repositoriesOf(["web"], [...ran, { project: "web", repo: like }])).toThrow(`(acme/web, ${like})`);
    expect(() => repositoriesOf(["web", "wbe"], ran)).toThrow("no repository whose jobs ran here is called `wbe`");
    // Not taken for GitHub's: no job says so.
    expect(() => repositoriesOf(["acme/new"], ran)).toThrow("no repository whose jobs ran here is called `acme/new`");
    expect(() => repositoriesOf([], ran)).toThrow("names one project at least");
    expect(() => repositoriesOf(["https://example.com/a b"], ran)).not.toThrow();
    expect(() => repositoriesOf(["/srv/a b"], ran)).toThrow("has no spaces");
    const many = Array.from({ length: MOST_PROJECTS + 1 }, (_, i) => `/srv/${i}`);
    expect(() => repositoriesOf(many, ran)).toThrow("100 projects at most");
  });
});
