import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readConfig } from "../src/config.ts";
import { paths } from "../src/paths.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const config = () => paths(dir).config;
const write = (text: string) => writeFileSync(config(), text);

describe("the configuration", () => {
  it("is the default with no file, or no setting in it", () => {
    expect(readConfig(paths(dir))).toEqual({ slots: 1, slotsFrom: "default" });
    write("{}");
    expect(readConfig(paths(dir))).toEqual({ slots: 1, slotsFrom: "default" });
  });

  it("takes the local slots from config.json, saying so", () => {
    write('{"slots": 4}');
    expect(readConfig(paths(dir))).toEqual({ slots: 4, slotsFrom: config() });
  });

  it("takes the cloud targets from config.json, when it names them", () => {
    write('{"targets": ["github", "instabox"]}');
    expect(readConfig(paths(dir))).toEqual({ slots: 1, slotsFrom: "default", targets: ["github", "instabox"] });
    write('{"slots": 2, "targets": []}');
    expect(readConfig(paths(dir))).toEqual({ slots: 2, slotsFrom: config(), targets: [] });
  });

  it("refuses what it can't follow, saying why", () => {
    const cases: [string, string][] = [
      ["{", "isn't JSON"],
      ["[2]", 'is a JSON object, such as {"slots": 2}'],
      ["null", 'is a JSON object, such as {"slots": 2}'],
      ['{"slot": 2}', "has a setting Towerline doesn't know: `slot`"],
      ['{"slots": 0}', "`slots` is a whole number, at least 1"],
      ['{"slots": 1.5}', "`slots` is a whole number, at least 1"],
      ['{"slots": "2"}', "`slots` is a whole number, at least 1"],
      ['{"targets": "github"}', "`targets` is a list of target names"],
      ['{"targets": ["github", "github"]}', "`targets` is a list of target names, each once"],
      ['{"targets": ["Git Hub"]}', "`targets` is a list of target names"],
      ['{"targets": [1]}', "`targets` is a list of target names"],
    ];
    for (const [text, why] of cases) {
      write(text);
      expect(() => readConfig(paths(dir))).toThrow(why);
    }
  });

  it("says when the file can't be read", () => {
    mkdirSync(config());
    expect(() => readConfig(paths(dir))).toThrow(`can't read \`${config()}\``);
  });
});
