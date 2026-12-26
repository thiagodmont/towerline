import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PackCopy } from "../src/boxfiles.ts";
import { keepIts, MOST_PACK } from "../src/files.ts";
import { until } from "./until.ts";

let dir: string;
let files: string;
let folder: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-boxfiles-"));
  files = join(dir, "files");
  folder = join(files, "j1.pack");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A copy that only ends when it is stopped, as a CLI does; `begin` is what it does first. */
function endless(begin: (to: string) => void = () => {}) {
  const stopped = Promise.withResolvers<void>();
  const pull = async (to: string, signal: AbortSignal) => {
    begin(to);
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    // What a CLI may write still as it ends.
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "late"), "");
    stopped.resolve();
    throw new Error("killed");
  };
  return { pull, stopped: stopped.promise };
}

describe("the copy of a job's files from its box", () => {
  it("brings the pack into a folder of its own, its user's alone, until it is let go of", async () => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "from before"), "");
    const copy = new PackCopy(folder, async (to) => {
      expect(readdirSync(folder)).toEqual([]);
      writeFileSync(to, "a pack");
      return true;
    });
    expect(copy.packed).toBeUndefined();
    await copy.ended;
    expect(copy.packed).toEqual({ pack: join(folder, "pack") });
    copy.stop("too late");
    expect(copy.packed).toEqual({ pack: join(folder, "pack") });
    expect(existsSync(folder)).toBe(true);
    copy.remove();
    expect(existsSync(folder)).toBe(false);
  });

  it("says why there is none: its box has it no more, its CLI failed, or its folder isn't the user's", async () => {
    const why = async (pull: (to: string) => Promise<boolean>) => {
      const copy = new PackCopy(folder, pull);
      await copy.ended;
      copy.remove();
      return copy.packed;
    };
    expect(await why(async () => false)).toEqual({ why: "its box has them no more" });
    expect(
      await why(async () => {
        throw new Error("`instabox pull` failed: cut");
      }),
    ).toEqual({ why: "`instabox pull` failed: cut" });
    rmSync(files, { recursive: true });
    symlinkSync(dir, files);
    let asked = false;
    expect(
      await why(async () => {
        asked = true;
        return true;
      }),
    ).toEqual({ why: expect.stringContaining("isn't a folder of yours") });
    expect(asked).toBe(false);
  });

  it("is stopped when it takes too long, and leaves nothing", async () => {
    const { pull, stopped } = endless((to) => writeFileSync(to, "half"));
    const copy = new PackCopy(folder, pull, { ms: 30 });
    await copy.ended;
    expect(copy.packed).toEqual({ why: expect.stringContaining("minutes to come from its box") });
    await stopped;
    await until(() => !existsSync(folder));
  });

  it("is stopped when a box sends more than a pack may be, in one file or in many", async () => {
    const large = endless((to) => {
      // In a folder it made, as a CLI that puts a file's parts together does.
      mkdirSync(`${to}.parts`);
      for (const part of ["1", "2", "3"]) {
        writeFileSync(join(`${to}.parts`, part), "");
        truncateSync(join(`${to}.parts`, part), MOST_PACK);
      }
    });
    const copy = new PackCopy(folder, large.pull, { watchMs: 5 });
    await copy.ended;
    expect(copy.packed).toEqual({ why: "more came than a job's files may be" });
    await large.stopped;
    const many = endless((to) => {
      mkdirSync(to);
      for (let i = 0; i < 1_001; i++) writeFileSync(join(to, String(i)), "");
    });
    const other = new PackCopy(join(files, "j2.pack"), many.pull, { watchMs: 5 });
    await other.ended;
    expect(other.packed).toEqual({ why: "more came than a job's files may be" });
    await many.stopped;
  });

  it.skipIf(process.getuid?.() === 0)("is stopped when what came can't be measured", async () => {
    const hidden = join(folder, "pack");
    const { pull, stopped } = endless((to) => mkdirSync(to, { mode: 0o000 }));
    const copy = new PackCopy(folder, pull, { watchMs: 5 });
    await copy.ended;
    expect(copy.packed).toEqual({ why: "more came than a job's files may be" });
    await stopped;
    if (existsSync(hidden)) chmodSync(hidden, 0o700);
  });

  it("leaves nothing of a folder that can't be written in, sent in the pack's place", async () => {
    for (const mode of [0o500, 0o000]) {
      const copy = new PackCopy(folder, async (to) => {
        mkdirSync(to);
        writeFileSync(join(to, "file"), "x");
        chmodSync(to, mode);
        return true;
      });
      await copy.ended;
      copy.remove();
      expect(existsSync(folder)).toBe(false);
    }
  });

  it("ends as it is stopped, though its CLI doesn't, and goes on while what came is no more than it may be", async () => {
    const copy = new PackCopy(
      folder,
      (to) => {
        writeFileSync(to, "half");
        return new Promise<boolean>(() => {});
      },
      { watchMs: 2 },
    );
    await Bun.sleep(20);
    expect(copy.packed).toBeUndefined();
    copy.stop("it was canceled");
    await copy.ended;
    expect(copy.packed).toEqual({ why: "it was canceled" });
    copy.remove();
    expect(existsSync(folder)).toBe(false);
  });

  it("brings what isn't a pack too: a folder in its place is refused when it is kept", async () => {
    const copy = new PackCopy(folder, async (to) => {
      mkdirSync(join(to, "inside"), { recursive: true });
      return true;
    });
    await copy.ended;
    const said: string[] = [];
    await keepIts((copy.packed as { pack: string }).pack, files, "j1", (line) => said.push(line));
    expect(said).toEqual(["its files couldn't be kept: they aren't in a file"]);
    copy.remove();
    expect(readdirSync(files)).toEqual([]);
  });
});
