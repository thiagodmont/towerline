import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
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
  endOfLog,
  LOG_CAP,
  LOG_MAX_AGE_MS,
  LOGS_BACK_CAP,
  LOGS_CAP,
  LogFile,
  logOf,
  ownKept,
  pruneLogs,
} from "../src/logs.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-logs-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const bytes = (text: string) => new TextEncoder().encode(text);

describe("the end of a log from elsewhere", () => {
  const cut = "towerline: the start of the log is cut: its last 0 MB are kept\n";
  const of = (content: string | Uint8Array, most: number) => {
    writeFileSync(join(dir, "log"), content);
    return endOfLog(join(dir, "log"), most);
  };

  it("is all of one that fits, and of a longer one its last bytes, after a line that says so", () => {
    expect(of("", 1_000)).toBe("");
    expect(of("é".repeat(500), 1_000)).toBe("é".repeat(500));
    expect(of(`${"a".repeat(1_000)}b`, 1_000)).toBe(`${cut}${"a".repeat(743)}b`);
  });

  it("takes no more as text than it may, though its bytes aren't text", () => {
    const text = of(new Uint8Array(900).fill(0xff), 1_000);
    expect(text).toStartWith(cut);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1_000);
  });

  it("is only a file's", () => {
    mkdirSync(join(dir, "folder"));
    expect(() => endOfLog(join(dir, "folder"), 1_000)).toThrow("it isn't a file");
    writeFileSync(join(dir, "other"), "someone's");
    symlinkSync(join(dir, "other"), join(dir, "link"));
    expect(() => endOfLog(join(dir, "link"), 1_000)).toThrow("it isn't a file");
  });
});

describe("a job's log", () => {
  it("is a new file of the user's alone, with the output as it came, bytes and all", () => {
    const path = logOf(dir, "j1");
    expect(path).toBe(join(dir, "j1.log"));
    const log = LogFile.create(path);
    log.write(bytes("out\n"));
    // Half a character, then its other half: kept as they came.
    log.write(new Uint8Array([0xc3]));
    log.write(new Uint8Array([0xa9, 0x0a]));
    log.note("a note");
    log.close();
    expect(readFileSync(path, "utf8")).toBe("out\né\n[towerline] a note\n");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(log.stopped).toBeUndefined();
  });

  it("is never one that was there, nor a link", () => {
    writeFileSync(join(dir, "there.log"), "old");
    expect(() => LogFile.create(join(dir, "there.log"))).toThrow();
    symlinkSync(join(dir, "elsewhere"), join(dir, "link.log"));
    expect(() => LogFile.create(join(dir, "link.log"))).toThrow();
    expect(existsSync(join(dir, "elsewhere"))).toBe(false);
    expect(() => LogFile.create(join(dir, "no-folder", "j.log"))).toThrow();
  });

  it("stops at its cap, saying so once, and keeps nothing after", () => {
    const path = logOf(dir, "j2");
    const log = LogFile.create(path, 2 * 1024 ** 2);
    log.write(new Uint8Array(2 * 1024 ** 2 - 2).fill(0x61));
    log.write(bytes("bcd"));
    log.write(bytes("more"));
    log.close();
    const kept = readFileSync(path, "utf8");
    expect(kept).toEndWith(
      "a\n[towerline] the log stops here: it reached 2 MB; the rest of the output went only where it was going\n",
    );
    expect(statSync(path).size).toBeLessThanOrEqual(2 * 1024 ** 2);
    expect(log.stopped).toBe("it reached 2 MB");
  });

  it("stops when it can't be written, and says why, without failing", () => {
    const log = LogFile.create(logOf(dir, "j3"));
    log.close();
    log.write(bytes("after"));
    expect(log.stopped).toContain("EBADF");
    log.write(bytes("more"));
    log.note("no more");
  });
});

describe("the logs folder", () => {
  it("is made the user's alone, and one there is checked", () => {
    const logs = join(dir, "logs");
    ownKept(logs);
    expect(statSync(logs).mode & 0o777).toBe(0o700);
    ownKept(logs);
    const link = join(dir, "link");
    mkdirSync(join(dir, "real"));
    symlinkSync(join(dir, "real"), link);
    expect(() => ownKept(link)).toThrow("isn't a folder of yours");
  });

  /** A log of `size` bytes last written `ageMs` ago. */
  const logAt = (name: string, ageMs: number, size = 1) => {
    const path = join(dir, name);
    writeFileSync(path, "");
    truncateSync(path, size);
    const t = (Date.now() - ageMs) / 1000;
    utimesSync(path, t, t);
    return path;
  };
  const left = () => readdirSync(dir).sort();
  const none = new Set<string>();

  it("keeps those of 7 days, however many, and never removes one in use", () => {
    const failed = logAt("a-failed.log", LOG_MAX_AGE_MS - 60_000);
    for (let i = 0; i < 500; i++) logAt(`passed-${i}.log`, 1000 + i);
    logAt("old.log", LOG_MAX_AGE_MS + 1000);
    const oldInUse = logAt("old-running.log", LOG_MAX_AGE_MS + 1000);
    logAt("other.txt", LOG_MAX_AGE_MS + 1000);
    mkdirSync(join(dir, "folder.log"));
    let asked = 0;
    pruneLogs(dir, new Set([oldInUse]), () => {
      asked++;
      return [];
    });
    expect(left().filter((name) => !name.startsWith("passed-"))).toEqual([
      "a-failed.log",
      "folder.log",
      "old-running.log",
      "other.txt",
    ]);
    expect(left().length).toBe(504);
    expect(existsSync(failed)).toBe(true);
    // Which jobs failed matters only once something has to go.
    expect(asked).toBe(0);
  });

  it("keeps at most so much, those of jobs that failed the longest", () => {
    for (const [name, age] of [
      ["failed-old", 5000],
      ["failed-new", 1500],
    ] as const)
      logAt(`${name}.log`, age, 40);
    logAt("passed-old.log", 4000, 40);
    logAt("passed-new.log", 1000, 40);
    // One in use is neither counted nor removed.
    const inUse = new Set([logAt("running.log", 6000, 500)]);
    const prune = (cap: number) => {
      pruneLogs(dir, inUse, () => ["failed-old", "failed-new"], { cap });
      return left();
    };
    expect(prune(160)).toHaveLength(5);
    expect(prune(159)).toEqual(["failed-new.log", "failed-old.log", "passed-new.log", "running.log"]);
    expect(prune(80)).toEqual(["failed-new.log", "failed-old.log", "running.log"]);
    expect(prune(79)).toEqual(["failed-new.log", "running.log"]);
    expect(prune(0)).toEqual(["running.log"]);
  });

  it("keeps no more than a part of it for what a standby gave back, and this machine's own whatever comes", () => {
    logAt("own-old.log", 9000, 40);
    logAt("own-failed.log", 8000, 40);
    for (const [i, name] of ["back-a", "back-b", "back-c", "back-failed"].entries()) logAt(`${name}.log`, 700 - i, 40);
    const theirs = ["back-a", "back-b", "back-c", "back-failed"];
    let asked = 0;
    const back = () => {
      asked++;
      return theirs;
    };
    const prune = (capBack: number, cap = 1000) => {
      pruneLogs(dir, none, () => ["own-failed", "back-failed"], { cap, capBack, back });
      return left();
    };
    // Together they are no more than that: it isn't asked which those are.
    expect([prune(240).length, asked]).toEqual([6, 0]);
    expect([prune(160).length, asked]).toEqual([6, 1]);
    // What went for that is gone from the sum of all, too.
    expect(prune(159, 200)).toHaveLength(5);
    expect(left()).toEqual(["back-b.log", "back-c.log", "back-failed.log", "own-failed.log", "own-old.log"]);
    expect(prune(40)).toEqual(["back-failed.log", "own-failed.log", "own-old.log"]);
    // Past what all may take, all go by the same rule.
    expect(prune(40, 80)).toEqual(["back-failed.log", "own-failed.log"]);
    expect(LOGS_BACK_CAP).toBeLessThan(LOGS_CAP);
  });

  it("holds 1 GB of logs of 50 MB", () => {
    for (let i = 0; i < 30; i++) logAt(`big-${i}.log`, 1000 * (i + 1), LOG_CAP);
    pruneLogs(dir, none, () => ["big-29"]);
    const sizes = left().map((name) => statSync(join(dir, name)).size);
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBeLessThanOrEqual(LOGS_CAP);
    expect(sizes).toHaveLength(20);
    // The oldest of all, its job failed.
    expect(left()).toContain("big-29.log");
  });

  it.skipIf(process.getuid?.() === 0)("goes on past one it can't remove", () => {
    logAt("old.log", LOG_MAX_AGE_MS + 1000);
    logAt("big.log", 1000, 100);
    chmodSync(dir, 0o500);
    try {
      pruneLogs(dir, none, () => [], { cap: 10 });
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(left()).toEqual(["big.log", "old.log"]);
  });

  it("leaves a folder that isn't there alone", () => {
    pruneLogs(join(dir, "none"), none, () => []);
  });
});
