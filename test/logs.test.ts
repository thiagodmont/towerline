import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KEEP_LOGS, LOG_MAX_AGE_MS, LogFile, logOf, ownLogs, pruneLogs } from "../src/logs.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-logs-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const bytes = (text: string) => new TextEncoder().encode(text);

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
    ownLogs(logs);
    expect(statSync(logs).mode & 0o777).toBe(0o700);
    ownLogs(logs);
    const link = join(dir, "link");
    mkdirSync(join(dir, "real"));
    symlinkSync(join(dir, "real"), link);
    expect(() => ownLogs(link)).toThrow("isn't a folder of yours");
  });

  it("keeps the newest logs, and never one in use", () => {
    const now = Date.now();
    const at = (name: string, ageMs: number) => {
      const path = join(dir, name);
      writeFileSync(path, "x");
      const t = (now - ageMs) / 1000;
      utimesSync(path, t, t);
      return path;
    };
    const fresh = at("fresh.log", 1000);
    at("old.log", LOG_MAX_AGE_MS + 1000);
    const oldInUse = at("old-running.log", LOG_MAX_AGE_MS + 1000);
    at("other.txt", LOG_MAX_AGE_MS + 1000);
    mkdirSync(join(dir, "folder.log"));
    pruneLogs(dir, new Set([oldInUse]), now);
    expect(readdirSync(dir).sort()).toEqual(["folder.log", "fresh.log", "old-running.log", "other.txt"]);
    expect(existsSync(fresh)).toBe(true);
  });

  it("keeps at most so many", () => {
    const now = Date.now();
    for (let i = 0; i < 5; i++) {
      const path = join(dir, `j${i}.log`);
      writeFileSync(path, "x");
      utimesSync(path, (now - i * 1000) / 1000, (now - i * 1000) / 1000);
    }
    pruneLogs(dir, new Set(), now, { keep: 2 });
    expect(readdirSync(dir).sort()).toEqual(["j0.log", "j1.log"]);
    expect(KEEP_LOGS).toBeGreaterThan(2);
  });

  it("leaves a folder that isn't there alone", () => {
    pruneLogs(join(dir, "none"), new Set());
  });
});
