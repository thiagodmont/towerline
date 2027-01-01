import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mirrorCommits } from "../src/boxes.ts";
import { gitWith } from "../src/checkout.ts";
import type { Answer, GitHubApi } from "../src/githubtoken.ts";
import { githubArchives, LARGE, LARGE_LIST, largeFiles, WORTH } from "../src/large.ts";

const git = gitWith(process.env);
const COMMIT = "a".repeat(40);

describe("the large files of a commit", () => {
  let dir: string;
  let work: string;
  const run = async (at: string, ...args: string[]) => {
    const done = await git(["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], at);
    if (done.code !== 0) throw new Error(done.err);
    return done.out;
  };
  /** Commits files, by their size or their text, and says which commit it is. */
  const commit = async (files: Record<string, number | string>) => {
    for (const [path, its] of Object.entries(files)) {
      mkdirSync(dirname(join(work, path)), { recursive: true });
      writeFileSync(join(work, path), typeof its === "number" ? Buffer.alloc(its, path) : its);
    }
    await run(work, "add", "-A");
    await run(work, "commit", "-q", "-m", "files");
    return run(work, "rev-parse", "HEAD");
  };
  const listed = async (files: Record<string, number | string>) => largeFiles(git, work, await commit(files));

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "tl-large-"));
    work = join(dir, "work");
    await run(dir, "init", "-q", "-b", "main", work);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("are listed by their id and path, when they are worth it together", async () => {
    expect(await listed({ "films/a b.mp4": WORTH - LARGE, "small.txt": LARGE - 1 })).toBeUndefined();
    const list = await listed({ "cover.jpg": LARGE });
    expect(list).toBe(
      [
        `${await run(work, "rev-parse", "HEAD:cover.jpg")}\tcover.jpg\n`,
        `${await run(work, "rev-parse", "HEAD:films/a b.mp4")}\tfilms/a b.mp4\n`,
      ].join(""),
    );
    expect(await largeFiles(git, work, COMMIT)).toBeUndefined();
  });

  it("keep a space at the end of their names", async () => {
    expect(await listed({ "z.mp4 ": WORTH })).toEndWith("\tz.mp4 \n");
  });

  it("are sent from here where an archive has them otherwise, or the box could misread their names", async () => {
    await commit({ "films/a.mp4": WORTH });
    for (const attributes of [
      ...["*.mp4 export-ignore", "films/ export-ignore", "a.mp4 export-subst", "*.mp4 ident", "*.mp4 text eol=crlf"],
      "*.mp4 working-tree-encoding=UTF-16LE",
    ])
      expect([attributes, await listed({ ".gitattributes": attributes })]).toEqual([attributes, undefined]);
    // What says nothing of an archive, or not of them, or that they are as they are.
    for (const attributes of [
      "* text=auto\n*.mp4 -text eol=lf filter=lfs",
      "*.md export-ignore",
      "*.mp4 -export-ignore",
    ])
      expect([attributes, await listed({ ".gitattributes": attributes })]).toEqual([
        attributes,
        expect.stringContaining("\tfilms/a.mp4\n"),
      ]);
    for (const name of ["films/é.mp4", "two\nlines.mp4", '"quoted".mp4']) {
      expect([name, await listed({ [name]: LARGE })]).toEqual([name, undefined]);
      rmSync(join(work, name));
      expect(await listed({ "a.md": name })).toBeDefined();
    }
  });

  it("are sent from here when git is too old to say so", async () => {
    const old: typeof git = async (args, at, signal) =>
      args[0] === "check-attr" ? { code: 129, out: "", err: "unknown option `source'" } : git(args, at, signal);
    expect(await largeFiles(old, work, await commit({ "a.mp4": WORTH }))).toBeUndefined();
  });

  it("aren't in what a box is sent, when there is an archive", async () => {
    const origin = join(dir, "origin.git");
    await run(dir, "init", "-q", "--bare", "-b", "main", origin);
    const commits = mirrorCommits(join(dir, "mirrors"), git);
    let asked = 0;
    const sent = async (id: string, hasArchive?: () => Promise<boolean>) => {
      await run(work, "push", "-q", origin, "HEAD:main");
      const into = mkdtempSync(join(dir, "into-"));
      expect(await commits.bundle(origin, id, "job/j1", into, undefined, hasArchive)).toBe(true);
      const list = join(into, LARGE_LIST);
      return { bytes: statSync(join(into, "job.bundle")).size, list: existsSync(list) && readFileSync(list, "utf8") };
    };
    const has = (is: boolean) => async () => {
      asked += 1;
      return is;
    };
    // Nothing large: whether there is an archive isn't even asked.
    expect((await sent(await commit({ "a.txt": "a" }), has(true))).list).toBe(false);
    expect(asked).toBe(0);
    writeFileSync(join(work, "a.mp4"), randomBytes(WORTH));
    const id = await commit({ "b.txt": "b" });
    const split = await sent(id, has(true));
    expect(split.bytes).toBeLessThan(10_000);
    expect(split.list).toBe(`${await run(work, "rev-parse", "HEAD:a.mp4")}\ta.mp4\n`);
    expect(asked).toBe(1);
    for (const whole of [await sent(id, has(false)), await sent(id)]) {
      expect(whole.list).toBe(false);
      expect(whole.bytes).toBeGreaterThan(WORTH);
    }
  });

  it("leave old versions of them whole, also once git has tidied the mirror", async () => {
    const origin = join(dir, "origin.git");
    const mirrors = join(dir, "mirrors");
    await run(dir, "init", "-q", "--bare", "-b", "main", origin);
    writeFileSync(join(work, "a.mp4"), randomBytes(WORTH));
    // A lockfile, in which one line changes: git keeps one of the two as what differs from the other.
    const lines = Array.from({ length: 2_000 }, () => randomBytes(40).toString("hex"));
    await commit({ lock: lines.join("\n") });
    const id = await commit({ lock: [...lines, "one more", ...lines.slice(0, 50)].join("\n") });
    await run(work, "push", "-q", origin, "HEAD:main");
    const commits = mirrorCommits(mirrors, git);
    const send = async (into: string) => {
      mkdirSync(into);
      expect(await commits.bundle(origin, id, "job/j1", into, undefined, async () => true)).toBe(true);
      expect(readFileSync(join(into, LARGE_LIST), "utf8")).toContain("\tlock\n");
      const box = join(into, "box");
      await run(dir, "init", "-q", box);
      await run(box, "bundle", "unbundle", join(into, "job.bundle"));
      const old = await run(work, "rev-parse", `${id}~1:lock`);
      expect(await run(box, "cat-file", "-p", old)).toBe(lines.join("\n"));
    };
    await send(join(dir, "fresh"));
    const [mirror = ""] = readdirSync(mirrors);
    await run(join(mirrors, mirror), "repack", "-a", "-d", "-f", "-b", "-q");
    await send(join(dir, "tidied"));
  });
});

describe("an archive at GitHub", () => {
  const ADDRESS = `https://codeload.github.com/acme/web/legacy.tar.gz/${COMMIT}?token=ABC`;
  const answering = (answer: () => Partial<Answer>) => {
    const asked: unknown[][] = [];
    const api: GitHubApi = {
      async request(...args) {
        asked.push(args);
        return { status: 200, body: "", ...answer() };
      },
      ready: async () => undefined,
    };
    return { archives: githubArchives(api), asked };
  };
  const said = (tarballUrl: unknown) => ({
    body: JSON.stringify({ data: { repository: { object: { tarballUrl } } } }),
  });

  it("has an address for a commit, asked for in one question", async () => {
    const { archives, asked } = answering(() => said(ADDRESS));
    expect(await archives("git@github.com:acme/web.git", COMMIT)).toBe(ADDRESS);
    expect(asked).toEqual([
      [
        "POST",
        "graphql",
        { query: `{repository(owner:"acme",name:"web"){object(oid:"${COMMIT}"){... on Commit{tarballUrl}}}}` },
      ],
    ]);
  });

  it("isn't asked for elsewhere, or for what is no commit", async () => {
    const { archives, asked } = answering(() => said(ADDRESS));
    for (const [repo, commit] of [
      ["https://gitlab.com/acme/web.git", COMMIT],
      ["/home/me/web", COMMIT],
      ["git@github.com:acme/web.git", 'a"'],
    ] as const)
      expect(await archives(repo, commit)).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it("has none when GitHub gives none, or anything but its own address", async () => {
    for (const answer of [
      () => said(null),
      () => said(ADDRESS.replace("codeload.github.com", "example.com")),
      () => said(`${ADDRESS}"\noutput = "/etc/passwd`),
      // Only what it says it did counts, whatever is in it.
      () => ({ ...said(ADDRESS), status: 401 }),
      () => ({ ...said(ADDRESS), status: 502 }),
      () => ({ status: 200, body: "<html>" }),
      () => {
        throw new Error("no network");
      },
    ])
      expect(await answering(answer).archives("git@github.com:acme/web.git", COMMIT)).toBeUndefined();
  });
});
