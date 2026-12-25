import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { keepFiles, listFiles, Pack } from "../src/files.ts";
import { BadUpload, findUploads, upload } from "../src/uploads.ts";

/** The workspace, the home and where files are kept. */
let top: string;
let cwd: string;
let home: string;
beforeEach(() => {
  top = realpathSync(mkdtempSync(join(tmpdir(), "tl-uploads-")));
  [cwd, home] = [join(top, "work"), join(top, "home")];
  mkdirSync(cwd);
  mkdirSync(home);
});
afterEach(() => rmSync(top, { recursive: true, force: true }));

function put(...paths: string[]): void {
  for (const path of paths) {
    const at = path.startsWith("/") ? path : join(cwd, path);
    mkdirSync(dirname(at), { recursive: true });
    writeFileSync(at, path);
  }
}

/** What GitHub's own step would upload: each file's path in the artifact. */
const found = async (path: string, hidden = false) =>
  (await findUploads(path, { cwd, home, hidden })).map(({ as }) => as).sort();

// Compared with `@actions/glob` 0.7.0 and `upload-artifact` 7.0.2 themselves over random folders and patterns when it was
// written (TOW-80): these are the shapes that tell them apart.
describe("the files a path names", () => {
  it("are all those of a folder, from it", async () => {
    put("web/report/index.html", "web/report/data/a.png", "web/other");
    for (const path of ["web/report", "web/report/", "./web/report", join(cwd, "web/report"), "web/report/**"]) {
      expect(await found(path)).toEqual(["data/a.png", "index.html"]);
    }
  });

  it("are from the folder that several paths share, there or not", async () => {
    put("web/report/index.html", "web/results/t/trace.zip");
    expect(await found("web/report/\nweb/results/")).toEqual(["report/index.html", "results/t/trace.zip"]);
    // As monoban's browser tests: one of them wrote nothing.
    expect(await found("web/report/\nweb/nothing/")).toEqual(["report/index.html"]);
    expect(await found("web\nweb/report")).toEqual(["report/index.html", "results/t/trace.zip"]);
    expect(await found(`web/report\n${home}`)).toEqual([join(cwd, "web/report/index.html").replace(`${top}/`, "")]);
  });

  it("are from where the first wildcard is", async () => {
    put("path/to/some/dir/foo1.txt", "path/to/other/dir/foo2.txt", "path/to/some/dir/foo10.txt", "path/to/foo1.txt");
    expect(await found("path/to/*/dir/foo?.txt")).toEqual(["other/dir/foo2.txt", "some/dir/foo1.txt"]);
    expect(await found("path/**/foo1.txt")).toEqual(["to/foo1.txt", "to/some/dir/foo1.txt"]);
    expect(await found("path/to/[a-p]*/")).toEqual(["other/dir/foo2.txt"]);
    expect(await found("path/to/[!s]*/")).toEqual(["other/dir/foo2.txt"]);
  });

  it("are one file by its name alone", async () => {
    put("a/b/world.txt");
    expect(await found("a/b/world.txt")).toEqual(["world.txt"]);
    // A path that ends with `/` is a folder's.
    expect(await found("a/b/world.txt/")).toEqual([]);
  });

  it("aren't those a later pattern leaves out, unless one after it takes them back", async () => {
    put("out/a.txt", "out/b.log", "out/sub/c.log");
    expect(await found("out\n!out/**/*.log")).toEqual(["a.txt"]);
    expect(await found("out\n!out/**/*.log\nout/sub")).toEqual(["a.txt", "sub/c.log"]);
    expect(await found("!out/**/*.log\nout")).toEqual(["a.txt", "b.log", "sub/c.log"]);
    expect(await found("out\n!out/sub")).toEqual(["a.txt", "b.log"]);
    expect(await found("!out")).toEqual([]);
    expect(await found("# out\n\n!!out/a.txt")).toEqual(["a.txt"]);
  });

  it("are hidden ones only when asked for", async () => {
    put("out/.env", "out/.cache/x", "out/a", ".coverage");
    expect(await found("out")).toEqual(["a"]);
    expect(await found("out", true)).toEqual([".cache/x", ".env", "a"]);
    expect(await found(".coverage")).toEqual([]);
    expect(await found(".coverage", true)).toEqual([".coverage"]);
  });

  it("are at home, or anywhere", async () => {
    put(join(home, "logs/a"), join(top, "fuzz/b"));
    expect(await found("~/logs")).toEqual(["a"]);
    expect(await found(join(top, "fuzz"))).toEqual(["b"]);
  });

  it("are those a link leads to, once", async () => {
    put("real/a");
    mkdirSync(join(cwd, "out"));
    symlinkSync("../real", join(cwd, "out/linked"));
    symlinkSync("..", join(cwd, "out/round"));
    symlinkSync("nowhere", join(cwd, "out/broken"));
    expect(await found("out")).toEqual(["linked/a", "round/real/a"]);
  });

  it("may have a pattern's own characters in their names", async () => {
    put("a[1]/x", "a*b", "acb", "{a,b}", "a\\b", "[a", "a-b");
    expect(await found("a[[]1]/x")).toEqual(["x"]);
    expect(await found("a\\*b")).toEqual(["a*b"]);
    expect(await found("a[*]b")).toEqual(["a*b"]);
    expect(await found("{a,b}")).toEqual(["{a,b}"]);
    expect(await found("a\\\\b")).toEqual(["a\\b"]);
    expect(await found("[a")).toEqual(["[a"]);
    expect(await found("a[-*]b")).toEqual(["a*b", "a-b"]);
    expect(await found("a[z-a]b")).toEqual([]);
    expect(await found("a[\\]*]b")).toEqual(["a*b"]);
  });

  it("can't be asked for with `..`", async () => {
    for (const path of ["../secret", "a/./b", "a/../b"]) await expect(found(path)).rejects.toThrow("a `.` or a `..`");
    await expect(found("!")).rejects.toThrow("is no path");
  });
});

describe("a step that uploads", () => {
  /** Runs steps one after the other over one pack: the exit code of the last, what they said, and what is kept. */
  async function step(...steps: Record<string, string>[]) {
    const pack = join(top, "pack");
    rmSync(pack, { force: true });
    const said: string[] = [];
    const made = await Pack.create(pack);
    let code = 0;
    try {
      for (const inputs of steps) code = await upload(inputs, { cwd, home }, made, (line) => void said.push(line));
    } finally {
      await made.close();
    }
    const files = join(top, `files-${crypto.randomUUID()}`);
    const kept =
      steps.length > 0 && existsSync(pack) ? await keepFiles(pack, files, "j").catch(() => undefined) : undefined;
    return { code, said, files: kept === undefined ? [] : (await listFiles(files, "j")).map(({ path }) => path) };
  }

  it("keeps its files under its artifact's name, `artifact` without one", async () => {
    put("out/a", "out/b");
    expect(await step({ name: "report", path: "out" }, { path: "out/a" })).toEqual({
      code: 0,
      said: ["2 files, 10 B, to keep as `report`", "1 file, 5 B, to keep as `artifact`"],
      files: ["artifact/a", "report/a", "report/b"],
    });
  });

  it("passes when it finds nothing, unless it says that is an error", async () => {
    const none = "no files were found at `a, b`: it keeps none";
    expect(await step({ path: "a\n  b\n" })).toEqual({ code: 0, said: [none], files: [] });
    expect(await step({ path: "a\nb", "if-no-files-found": "ignore" })).toMatchObject({ code: 0 });
    expect(await step({ path: "a\nb", "if-no-files-found": "error" })).toEqual({ code: 1, said: [none], files: [] });
  });

  it("fails with what GitHub's own fails with", async () => {
    put("out/a", "out/b");
    const wrong: [Record<string, string>[], string][] = [
      [[{}], "it needs a `path`"],
      [[{ path: "out", "if-no-files-found": "fail" }], "`if-no-files-found` is"],
      [[{ path: "out", name: "a/b" }], "`a/b` can't be an artifact's name"],
      [[{ path: "out", name: ".." }], "`..` can't be an artifact's name"],
      [[{ path: "out", name: "" }], "`` can't be an artifact's name"],
      [[{ path: "out", archive: "false" }], "it keeps one file, and 2 were found"],
      [[{ path: "out" }, { path: "out/a" }], "a step before it kept `artifact` already"],
    ];
    for (const [steps, why] of wrong) {
      await expect(step(...steps)).rejects.toThrow(why);
      await expect(step(...steps)).rejects.toBeInstanceOf(BadUpload);
    }
  });

  it("replaces an artifact with `overwrite`, and keeps one file as it is with `archive: false`", async () => {
    put("out/a", "out/b");
    const { files } = await step(
      { path: "out" },
      { path: "out/a", overwrite: "true" },
      { path: "out/b", name: "ignored", archive: "false" },
    );
    expect(files).toEqual(["artifact/a", "b"]);
  });

  it("says what it leaves out", async () => {
    put("out/a", "out/line\nbreak");
    const { said, files } = await step({ path: "out" });
    expect(said[0]).toStartWith(
      "1 file, 5 B, to keep as `artifact`; 1 file, 14 B left out: a job keeps 200 MB and 5000 files at most",
    );
    expect(files).toEqual(["artifact/a"]);
  });

  it.skipIf(process.getuid?.() === 0)("fails on a folder it may not read, as GitHub's own does", async () => {
    put("out/shut/a");
    chmodSync(join(cwd, "out/shut"), 0);
    try {
      await expect(step({ path: "out" })).rejects.toBeInstanceOf(BadUpload);
    } finally {
      chmodSync(join(cwd, "out/shut"), 0o700);
    }
  });

  it("changes nothing of how the job ends when nothing can be kept", async () => {
    put("out/a");
    const said: string[] = [];
    const say = (line: string) => void said.push(line);
    expect(await upload({ path: "out" }, { cwd, home }, "no one takes them", say)).toBe(0);
    const closed = await Pack.create(join(top, "closed"));
    await closed.close();
    expect(await upload({ path: "out" }, { cwd, home }, closed, say)).toBe(0);
    expect(said[0]).toBe("its files aren't kept: no one takes them");
    expect(said[1]).toStartWith("its files can't be kept: ");
    expect(readFileSync(join(cwd, "out/a"), "utf8")).toBe("out/a");
  });

  it("fails for the same reasons when nothing is kept", async () => {
    const none = (inputs: Record<string, string>) => upload(inputs, { cwd, home }, "no one takes them", () => {});
    await expect(none({})).rejects.toBeInstanceOf(BadUpload);
    await expect(none({ path: "out", "if-no-files-found": "maybe" })).rejects.toBeInstanceOf(BadUpload);
    expect(await none({ path: "out", "if-no-files-found": "error" })).toBe(1);
  });

  it("fails once its time is up, as it looks for the files or packs them", async () => {
    put("out/a");
    const made = await Pack.create(join(top, "late"));
    const add = made.add.bind(made);
    const stop = new AbortController();
    made.add = (...given) => {
      stop.abort();
      return add(...given);
    };
    const late = (signal: AbortSignal) => upload({ path: "out" }, { cwd, home }, made, () => {}, signal);
    await expect(late(AbortSignal.abort())).rejects.toThrow("its timeout-minutes passed");
    await expect(late(stop.signal)).rejects.toThrow("its timeout-minutes passed");
    await made.close();
  });
});
