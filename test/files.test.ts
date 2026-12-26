import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  badPath,
  copyPack,
  countText,
  type Found,
  JOB_FILES_CAP,
  keepFiles,
  keepIts,
  keptOf,
  listFiles,
  MOST_FILES,
  MOST_PACK,
  Pack,
  pruneFiles,
} from "../src/files.ts";
import { FILES_MAX_AGE_MS } from "../src/logs.ts";

let dir: string;
let files: string;
let pack: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-files-"));
  [files, pack] = [join(dir, "files"), join(dir, "pack")];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A file to keep, with this text (or this size, all of it a hole). */
function file(name: string, holds: string | number, as = `a/${name}`): Found {
  const from = join(dir, `from-${name.replaceAll("/", "-")}`);
  writeFileSync(from, typeof holds === "string" ? holds : "");
  if (typeof holds === "number") truncateSync(from, holds);
  return { from, as, size: statSync(from).size };
}

/** A pack made by hand, as a hostile job could: its files and how many were left out, or its index as it is. */
function forged(
  index: string | { files: unknown[]; [more: string]: unknown },
  data = "",
  { mark = "TLF1", length }: { mark?: string; length?: number } = {},
): void {
  const lines = (given: { files: unknown[] }) => {
    const { files: its, ...head } = given;
    return [head, ...its].map((line) => `${JSON.stringify(line)}\n`).join("");
  };
  const text = Buffer.from(typeof index === "string" ? index : lines(index));
  const end = Buffer.alloc(8);
  end.writeUInt32BE(length ?? text.length);
  end.write(mark, 4, "latin1");
  writeFileSync(pack, Buffer.concat([Buffer.from(data), text, end]));
}

const one = (path: string, more: object = {}) => ({ files: [{ path, at: 0, size: 1, ...more }], left: 0 });
const keep = () => keepFiles(pack, files, "job1");

describe("a job's files", () => {
  it("are kept as they were packed, each its user's alone and nothing that runs", async () => {
    const made = await Pack.create(pack);
    const script = file("deep/run.sh", "#!/bin/sh\n");
    chmodSync(script.from, 0o755);
    expect(await made.add("a", [script, file("é.txt", "text"), file("empty", "")])).toEqual({
      took: { files: 3, bytes: 14 },
      left: { files: 0, bytes: 0 },
    });
    await made.add("b", [file("one", "1", "b")]);
    await made.close();
    expect(await keep()).toEqual({ files: 4, bytes: 15, left: 0 });
    expect(keptOf(files, "job1")).toEqual({ files: 4, bytes: 15, left: 0 });
    expect(await listFiles(files, "job1")).toEqual([
      { path: "a/deep/run.sh", size: 10 },
      { path: "a/empty", size: 0 },
      { path: "a/é.txt", size: 4 },
      { path: "b", size: 1 },
    ]);
    expect(readFileSync(join(files, "job1/a/deep/run.sh"), "utf8")).toBe("#!/bin/sh\n");
    const mode = (path: string) => lstatSync(join(files, path)).mode & 0o777;
    expect([".", "job1", "job1/a/deep"].map(mode)).toEqual([0o700, 0o700, 0o700]);
    expect(["job1/a/deep/run.sh", "job1.json"].map(mode)).toEqual([0o600, 0o600]);
    expect(readdirSync(files).sort()).toEqual(["job1", "job1.json"]);
  });

  it("are none when no step had any, which is no mistake", async () => {
    await (await Pack.create(pack)).close();
    expect(await keep()).toBeUndefined();
    expect(existsSync(files)).toBe(false);
  });

  it("are those of the last with an artifact's name", async () => {
    const made = await Pack.create(pack);
    await made.add("a", [file("old", "old"), file("same", "before")]);
    await made.add("b", [file("other", "other", "b/other")]);
    expect([made.has("a"), made.has("c")]).toEqual([true, false]);
    await made.add("a", [file("same", "after")]);
    await made.close();
    await keep();
    expect((await listFiles(files, "job1")).map(({ path }) => path)).toEqual(["a/same", "b/other"]);
    expect(readFileSync(join(files, "job1/a/same"), "utf8")).toBe("after");
  });

  it("are the smallest first when they are too large in all, and the rest are counted", async () => {
    const made = await Pack.create(pack);
    const half = JOB_FILES_CAP / 2;
    const { took, left } = await made.add("a", [file("big", half + 1), file("small", "x"), file("half", half - 1)]);
    expect([took, left]).toEqual([
      { files: 2, bytes: half },
      { files: 1, bytes: half + 1 },
    ]);
    // It fills what is left, to the byte.
    expect((await made.add("b", [file("more", half, "b/more"), file("over", 1, "b/over")])).left.files).toBe(1);
    await made.close();
    expect(statSync(pack).size).toBeLessThanOrEqual(MOST_PACK);
    expect(await keep()).toEqual({ files: 3, bytes: half + 1, left: 2 });
  });

  it("leave out what can't be kept or read, and keep the others", async () => {
    const made = await Pack.create(pack);
    const gone = { from: join(dir, "nowhere"), as: "a/gone", size: 3 };
    const pipe = join(dir, "pipe");
    Bun.spawnSync(["mkfifo", pipe]);
    // One that grew since it was found, past what a job may keep.
    const grew = { ...file("grew", JOB_FILES_CAP + 1), size: 2 };
    const { took, left } = await made.add("a", [
      gone,
      { from: pipe, as: "a/pipe", size: 0 },
      grew,
      file("line\nbreak", "x"),
      file("up", "x", "a/../../up"),
      file("ok", "1"),
      // The same name, on a disk that ignores case.
      file("ok2", "22", "a/OK"),
      // A file where a folder is.
      file("ok3", "333", "a/ok/in"),
    ]);
    await made.close();
    expect([took.files, left.files]).toEqual([1, 7]);
    expect(await keep()).toEqual({ files: 1, bytes: 1, left: 7 });
  });

  it("aren't a repository's own: git would do what its settings say, run beside them", async () => {
    const made = await Pack.create(pack);
    const { took, left } = await made.add("a", [
      file("HEAD", "1", "a/bare/HEAD"),
      file("objects", "22", "a/bare/objects/x"),
      file("config", "333", "a/bare/config"),
      file("hidden", "4444", "a/.git/config"),
      file("other", "55555", "a/objects/x"),
    ]);
    await made.close();
    expect([took.files, left.files]).toEqual([3, 2]);
    await keep();
    expect((await listFiles(files, "job1")).map(({ path }) => path)).toEqual([
      "a/bare/HEAD",
      "a/bare/config",
      "a/objects/x",
    ]);
  });

  it("are at most so many", async () => {
    const made = await Pack.create(pack);
    const { from, size } = file("x", "x");
    const many = Array.from({ length: MOST_FILES + 2 }, (_, i) => ({ from, as: `a/${i}`, size }));
    expect(await made.add("a", many)).toMatchObject({ took: { files: MOST_FILES }, left: { files: 2 } });
    await made.close();
    expect(await keep()).toMatchObject({ files: MOST_FILES, left: 2 });
    // It makes 5,000 files, one by one: a second, or over a minute on a Mac whose disk is busy.
  }, 300_000);

  it("stop being packed when their time is up, and those that were there stay", async () => {
    const made = await Pack.create(pack);
    await made.add("a", [file("ok", "ok")]);
    const late = await made.add("b", [file("more", "more", "b/more")], AbortSignal.abort());
    expect([late.took.files, late.left.files]).toEqual([0, 1]);
    await made.close();
    expect(await keep()).toEqual({ files: 1, bytes: 2, left: 1 });
  });

  it("aren't packed any more once the pack can't be written", async () => {
    const made = await Pack.create(pack);
    await made.add("a", [file("ok", "ok")]);
    await made.close();
    await expect(made.add("b", [file("more", "more", "b/more")])).rejects.toThrow();
    await expect(made.add("c", [])).rejects.toThrow();
    expect(existsSync(pack)).toBe(false);
  });
});

describe("a pack a job could have forged", () => {
  const refused: [string, () => void, string][] = [
    ["a path out of its folder", () => forged(one("../up"), "x"), "its path leads elsewhere"],
    ["one further in", () => forged(one("a/../../up"), "x"), "its path leads elsewhere"],
    ["an absolute path", () => forged(one("/tmp/up"), "x"), "its path leads elsewhere"],
    ["a path with an empty part", () => forged(one("a//b"), "x"), "its path leads elsewhere"],
    ["a folder's path", () => forged(one("a/"), "x"), "its path leads elsewhere"],
    ["a path to where it is", () => forged(one("."), "x"), "its path leads elsewhere"],
    ["no path", () => forged(one(""), "x"), "it has no name"],
    ["a path that isn't text", () => forged({ files: [{ path: ["a"], at: 0, size: 1 }] }, "x"), "it has no name"],
    ["half a character", () => forged('{}\n{"path":"\\ud800","at":0,"size":1}\n', "x"), "isn't text"],
    ["a terminal's escape", () => forged(one("a\u001b[2J"), "x"), "a control character"],
    ["a name that ends early", () => forged(one("a\u0000.txt"), "x"), "a control character"],
    ["a path too long", () => forged(one("a/".repeat(300).concat("b")), "x"), "over 512 bytes"],
    ["a name too long", () => forged(one("a".repeat(300)), "x"), "its name is too long"],
    ["a path too deep", () => forged(one("a/".repeat(40).concat("b")), "x"), "over 32 folders deep"],
    ["bytes it hasn't", () => forged(one("a", { size: 9 }), "x"), "a file isn't in it"],
    ["bytes before it", () => forged(one("a", { at: -1 }), "x"), "a file isn't in it"],
    ["a size below none", () => forged(one("a", { size: -1 }), "x"), "a file isn't in it"],
    ["a size that is no number", () => forged(one("a", { size: "1" }), "x"), "a file has no size"],
    ["a file that is none", () => forged({ files: [null] }, "x"), "it has no name"],
    ["one name twice", () => forged({ files: [one("a").files[0], one("a").files[0]] }, "x"), "two files have one name"],
    [
      "names a Mac takes for one",
      () => forged({ files: [one("Report/é").files[0], one("report/e\u0301").files[0]] }, "x"),
      "two files have one name",
    ],
    [
      "names a Mac takes for one by a letter it has twice",
      () => forged({ files: [one("stra\u00dfe").files[0], one("STRA\u1e9eE").files[0]] }, "x"),
      "two files have one name",
    ],
    [
      "a file that is a folder too",
      () => forged({ files: [one("a").files[0], one("a/b").files[0]] }, "x"),
      "two files have one name",
    ],
    [
      "the same bytes many times over",
      () => {
        const at = { at: 0, size: 1024 ** 2 };
        forged({ files: Array.from({ length: 201 }, (_, i) => ({ path: `f${i}`, ...at })) }, "x".repeat(1024 ** 2));
      },
      "it has over 200 MB",
    ],
    [
      "too many files",
      () => forged({ files: Array.from({ length: MOST_FILES + 1 }, (_, i) => ({ path: `f${i}`, at: 0, size: 0 })) }),
      "over 5000 files",
    ],
    [
      "too many folders",
      () => {
        const deep = (i: number) => `${i}/${"d/".repeat(29)}f`;
        forged({ files: Array.from({ length: 200 }, (_, i) => ({ path: deep(i), at: 0, size: 0 })) });
      },
      "they are in over 5000 folders",
    ],
    ["what isn't JSON", () => forged("{\n"), "it isn't JSON"],
    ["a line without its end", () => forged("{}"), "a line of it is too long"],
    ["a line longer than any file's", () => forged(`${"[".repeat(2000)}\n`), "a line of it is too long"],
    ["a repository", () => forged(one("a/.git/config"), "x"), "a repository's own files aren't kept"],
    ["one as another disk names it", () => forged(one("a/.G\u200cit/config"), "x"), "a repository's own files"],
    ["Mercurial's", () => forged(one(".hg/hgrc"), "x"), "a repository's own files"],
    ["Sapling's", () => forged(one("a/.sl/config"), "x"), "a repository's own files"],
    [
      "one by another name",
      () => forged({ files: ["b/HEAD", "b/config", "b/objects/x"].map((path) => one(path).files[0]) }, "x"),
      "a repository's own files",
    ],
    [
      "one whose files are elsewhere",
      () => forged({ files: ["commondir", "head"].map((path) => one(path).files[0]) }, "x"),
      "a repository's own files",
    ],
    ["a name that reads as another", () => forged(one("report\u202elmth.sh"), "x"), "turns text around"],
    ["no mark", () => forged(one("a"), "x", { mark: "NOPE" }), "it isn't whole"],
    ["a list longer than it", () => forged(one("a"), "x", { length: 4000 }), "it isn't whole"],
    ["a list too long to read", () => forged(one("a"), "x", { length: 2 ** 31 }), "it isn't whole"],
    ["no end", () => writeFileSync(pack, "x"), "it isn't whole"],
    [
      "more than a pack may be",
      () => {
        writeFileSync(pack, "");
        truncateSync(pack, MOST_PACK + 1);
      },
      "they are too large",
    ],
    ["a folder", () => mkdirSync(pack), "they aren't in a file"],
    ["a pipe, which never ends", () => void Bun.spawnSync(["mkfifo", pack]), "they aren't in a file"],
    [
      "a link",
      () => {
        writeFileSync(join(dir, "secret"), "x");
        symlinkSync(join(dir, "secret"), pack);
      },
      "ELOOP",
    ],
  ];
  for (const [what, make, why] of refused) {
    it(`with ${what} is refused, and nothing of it is written`, async () => {
      make();
      await expect(keep()).rejects.toThrow(why);
      expect(existsSync(files) ? readdirSync(files) : []).toEqual([]);
      expect(readdirSync(dir).filter((name) => name.startsWith("up"))).toEqual([]);
    });
  }

  it("is copied out of a folder the job had only as a file of a pack's size", async () => {
    const out = join(dir, "out");
    writeFileSync(join(dir, "secret"), "x");
    symlinkSync(join(dir, "secret"), pack);
    await expect(copyPack(pack, out)).rejects.toThrow("ELOOP");
    rmSync(pack);
    writeFileSync(pack, "");
    truncateSync(pack, MOST_PACK + 1);
    await expect(copyPack(pack, out)).rejects.toThrow("too large");
    expect(existsSync(out)).toBe(false);
    forged(one("a"), "x");
    await copyPack(pack, out);
    expect(readFileSync(out)).toEqual(readFileSync(pack));
    // Never over one that is there.
    await expect(copyPack(pack, out)).rejects.toThrow("EEXIST");
  });

  it("gives back the room of an artifact that is replaced, and forgets what it left out", async () => {
    const most = 8 * 1024 ** 2;
    const large = Math.floor(JOB_FILES_CAP / 2) + most;
    const made = await Pack.create(pack);
    await made.add("first", [file("one", "first", "first/one")]);
    await made.add("report", [file("old", large), file("over", large)]);
    await made.add("last", [file("two", "last", "last/two")]);
    expect(await made.add("report", [file("new", large)])).toEqual({
      took: { files: 1, bytes: large },
      left: { files: 0, bytes: 0 },
    });
    await made.close();
    expect(readdirSync(dir)).not.toContain("pack.new");
    expect(await keep()).toEqual({ files: 3, bytes: large + 9, left: 0 });
    expect((await listFiles(files, "job1")).map(({ path }) => path)).toEqual(["a/new", "first/one", "last/two"]);
    expect(readFileSync(join(files, "job1", "first/one"), "utf8")).toBe("first");
    expect(readFileSync(join(files, "job1", "last/two"), "utf8")).toBe("last");
  });

  it("says no more than its files and how many were left", async () => {
    forged({ ...one("a"), left: "many", folder: "/etc" }, "x");
    expect(await keep()).toEqual({ files: 1, bytes: 1, left: 0 });
  });
});

describe("keeping a job's files", () => {
  const said: string[] = [];
  const say = (line: string) => void said.push(line);
  beforeEach(() => void said.splice(0));

  it("says how it went, and leaves no pack", async () => {
    await keepIts(pack, files, "none", say);
    forged({ files: [], left: 2 });
    await keepIts(pack, files, "empty", say);
    expect(said).toEqual([]);
    forged({ ...one("a"), left: 2 }, "x");
    await keepIts(pack, files, "job1", say);
    forged(one("a"), "x");
    await keepIts(pack, files, "job2", say, { on: "phone" });
    forged(one("../a"), "x");
    await keepIts(pack, files, "job3", say);
    expect(said).toEqual([
      "kept 1 file, 1 B (2 left out): `towerline files job1` says where",
      "kept 1 file, 1 B on phone, not here: `towerline files job2` there says where",
      "its files couldn't be kept: what lists them isn't right: its path leads elsewhere",
    ]);
    expect(existsSync(pack)).toBe(false);
    expect(readdirSync(files).sort()).toEqual(["job1", "job1.json", "job2", "job2.json"]);
  });

  it("keeps none that aren't wanted any more once they are: their job was canceled meanwhile", async () => {
    forged(one("a"), "x");
    await keepIts(pack, files, "job1", say, { wanted: () => false });
    expect([said, readdirSync(files), existsSync(pack)]).toEqual([[], [], false]);
  });

  it("keeps all of them or none: nothing stays when it can't say that they are whole", async () => {
    forged(one("a"), "x");
    // What says so has a folder in its place.
    mkdirSync(join(files, "job1.json", "in"), { recursive: true });
    await expect(keep()).rejects.toThrow("EISDIR");
    expect(existsSync(join(files, "job1"))).toBe(false);
  });

  it("keeps none on a disk that is nearly full, nor in a folder that isn't its user's", async () => {
    forged(one("a"), "x");
    await expect(keepFiles(pack, files, "job1", () => 1024 ** 3)).rejects.toThrow("the disk is nearly full");
    rmSync(files, { recursive: true });
    mkdirSync(join(dir, "other"));
    symlinkSync(join(dir, "other"), files);
    await expect(keep()).rejects.toThrow("isn't a folder of yours");
    expect(readdirSync(join(dir, "other"))).toEqual([]);
  });

  it("counts what small files and their folders take on the disk", async () => {
    const small = Array.from({ length: 10 }, (_, i) => ({ path: `${i}/f`, at: 0, size: i === 0 ? 0 : 1 }));
    forged({ files: small }, "x");
    // 10 files, 10 folders and the job's own.
    const takes = 21 * 4096;
    await expect(keepFiles(pack, files, "job1", () => 1024 ** 3 + takes - 1)).rejects.toThrow("nearly full");
    expect(await keepFiles(pack, files, "job1", () => 1024 ** 3 + takes)).toEqual({ files: 10, bytes: 9, left: 0 });
    expect(JSON.parse(readFileSync(join(files, "job1.json"), "utf8"))).toMatchObject({ bytes: 9, disk: takes });
  });

  it.skipIf(process.getuid?.() === 0)("goes on when what is in the pack's place can't be removed", async () => {
    mkdirSync(join(pack, "in"), { recursive: true });
    chmodSync(pack, 0o500);
    await keepIts(pack, files, "job1", say);
    chmodSync(pack, 0o700);
    expect(said).toEqual(["its files couldn't be kept: they aren't in a file"]);
  });

  it("says what a path can't be", () => {
    expect([badPath("a/b c/é.html"), badPath("...")]).toEqual([undefined, undefined]);
    expect(countText({ files: 12, bytes: 3.4 * 1024 ** 2 })).toBe("12 files, 3.4 MB");
  });
});

describe("old files", () => {
  /** The id of a job, from a word: as long as Towerline's are. */
  const idOf = (word: string) => `j${word.replace(/[^a-z]/g, "").padEnd(16, "0")}`;
  const ids = (...words: string[]) => words.map(idOf);
  /** A job's files, `ago` ms old and of `size` bytes by what is said of them. */
  function kept(word: string, ago: number, size = 1): void {
    const id = idOf(word);
    mkdirSync(join(files, id, "a"), { recursive: true });
    writeFileSync(join(files, id, "a", "f"), "x");
    writeFileSync(join(files, `${id}.json`), JSON.stringify({ files: 1, bytes: size, left: 0 }));
    const at = new Date(Date.now() - ago);
    utimesSync(join(files, `${id}.json`), at, at);
  }
  const left = () =>
    readdirSync(files)
      .filter((name) => !name.endsWith(".json"))
      .sort();

  it("go after 7 days, but never those of a job that runs", async () => {
    await pruneFiles(
      files,
      () => new Set(),
      () => [],
    );
    kept("new", FILES_MAX_AGE_MS - 60_000);
    kept("old", FILES_MAX_AGE_MS + 1000);
    kept("running", FILES_MAX_AGE_MS + 1000);
    // What a run that was killed left half kept; one that runs may be keeping its own now.
    mkdirSync(join(files, `${idOf("killed")}.part`));
    mkdirSync(join(files, idOf("unsaid")));
    mkdirSync(join(files, `${idOf("running")}.part`));
    // What isn't Towerline's stays.
    mkdirSync(join(files, "my documents"));
    writeFileSync(join(files, ".DS_Store"), "");
    let asked = 0;
    await pruneFiles(
      files,
      () => new Set(ids("running")),
      () => {
        asked++;
        return [];
      },
    );
    expect(left()).toEqual([".DS_Store", ...ids("new", "running"), `${idOf("running")}.part`, "my documents"]);
    expect(existsSync(join(files, `${idOf("old")}.json`))).toBe(false);
    expect(asked).toBe(0);
  });

  it("go though they can't be written in, when nothing says they were kept", async () => {
    const left = join(files, `${idOf("left")}.pack`, "pack");
    mkdirSync(left, { recursive: true });
    writeFileSync(join(left, "file"), "x");
    chmodSync(left, 0o500);
    await pruneFiles(
      files,
      () => new Set(),
      () => [],
    );
    expect(readdirSync(files)).toEqual([]);
  });

  it("aren't Towerline's in a folder that is a link: nothing there goes", async () => {
    const other = join(dir, "other");
    mkdirSync(join(other, "photos"), { recursive: true });
    symlinkSync(other, files);
    await pruneFiles(
      files,
      () => new Set(),
      () => [],
    );
    expect(readdirSync(other)).toEqual(["photos"]);
  });

  it("go past the limit in all, those of jobs that failed last", async () => {
    kept("failed", 9000, 40);
    kept("passed-old", 8000, 40);
    kept("passed-new", 1000, 40);
    kept("running", 9500, 500);
    const prune = async (cap: number) => {
      await pruneFiles(
        files,
        () => new Set(ids("running")),
        () => ids("failed"),
        { cap },
      );
      return left();
    };
    expect(await prune(120)).toHaveLength(4);
    expect(await prune(119)).toEqual(ids("failed", "passed-new", "running"));
    expect(await prune(40)).toEqual(ids("failed", "running"));
    expect(await prune(39)).toEqual(ids("running"));
  });

  it.skipIf(process.getuid?.() === 0)("stay when they can't be removed", async () => {
    kept("old", FILES_MAX_AGE_MS + 1000);
    chmodSync(files, 0o500);
    try {
      await pruneFiles(
        files,
        () => new Set(),
        () => [],
      );
    } finally {
      chmodSync(files, 0o700);
    }
    expect(readdirSync(files)).toContain(`${idOf("old")}.json`);
  });
});
