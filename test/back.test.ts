import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepBack, readBack } from "../src/back.ts";

const HOUR = 3600_000;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-back-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("what came back from a standby", () => {
  it("is shown for an hour, all of the same time away together, and no more once there was another", () => {
    const file = join(dir, "back.json");
    expect(readBack(file, 0)).toBeUndefined();
    const at = 100 * HOUR;
    keepBack(file, { since: at - 5 * HOUR, at, jobs: ["a", "b"] });
    expect(readBack(file, at + HOUR - 1)).toEqual({ since: at - 5 * HOUR, at, jobs: ["a", "b"] });
    expect(readBack(file, at + HOUR)).toBeUndefined();
    // Its last jobs may come a little later, once they ended there.
    keepBack(file, { since: at - HOUR, at: at + 60_000, jobs: ["b", "c"] });
    expect(readBack(file, at + 60_000)).toEqual({ since: at - 5 * HOUR, at: at + 60_000, jobs: ["a", "b", "c"] });
    // Away again since: only what that time had.
    keepBack(file, { since: at + 10 * 60_000, at: at + 30 * 60_000, jobs: ["d"] });
    expect(readBack(file, at + 30 * 60_000)?.jobs).toEqual(["d"]);
    keepBack(file, { since: at + 40 * 60_000, at: at + 45 * 60_000, jobs: [] });
    expect(readBack(file, at + 45 * 60_000)?.jobs).toEqual([]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("is nothing when the file says something else", () => {
    const file = join(dir, "back.json");
    for (const text of ["{", "[]", "{}", '{"since":1,"at":"now","jobs":[]}', '{"since":1,"at":1,"jobs":"a"}']) {
      writeFileSync(file, text);
      expect(readBack(file, 1)).toBeUndefined();
    }
  });
});
