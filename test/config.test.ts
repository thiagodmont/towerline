import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BadChange, changeConfig, readConfig } from "../src/config.ts";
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

  it("takes the variables its providers' keys are in", () => {
    write('{"keys": {"boat": "MY_BOAT_KEY"}}');
    expect(readConfig(paths(dir))).toEqual({ slots: 1, slotsFrom: "default", keys: { boat: "MY_BOAT_KEY" } });
  });

  it("takes how many jobs run at once on a cloud at most, and the size of its machines", () => {
    write('{"most": {"boat": 2, "github": 1000}, "size": {"instabox": "8x16"}}');
    expect(readConfig(paths(dir))).toMatchObject({ most: { boat: 2, github: 1000 }, size: { instabox: "8x16" } });
    const why = (config: unknown) => {
      write(JSON.stringify(config));
      try {
        readConfig(paths(dir));
      } catch (error) {
        return (error as Error).message.split("`: ").slice(1).join("`: ");
      }
    };
    expect(why({ most: 5 })).toBe('`most` says how many jobs run at once at most on a cloud, such as {"instabox": 5}');
    expect(why({ most: { mars: 1 } })).toBe("`most: mars`: no cloud is called that (github, instabox, boat, celesto)");
    for (const boat of [0, 1001, 1.5, "2", null]) {
      expect(why({ most: { boat } })).toBe("`most: boat` is a whole number, 1 to 1000");
    }
    expect(why({ size: "8x16" })).toBe('`size` says the size of a cloud\'s machines, such as {"instabox": "8x16"}');
    expect(why({ size: { boat: "8x16" } })).toBe(
      "`size: boat`: Towerline chooses the size of no such cloud's machines (only of: instabox)",
    );
    for (const instabox of ["8", "8x", "0x4", "8x16GB", 8, null]) {
      expect(why({ size: { instabox } })).toBe(
        '`size: instabox` is a number of processors and of GB of memory, such as "8x16"',
      );
    }
  });

  it("refuses keys it can't follow, never repeating what may be a key", () => {
    const why = (keys: unknown) => {
      write(JSON.stringify({ keys }));
      try {
        readConfig(paths(dir));
      } catch (error) {
        return (error as Error).message;
      }
      return "";
    };
    expect(why(["boat"])).toContain('such as {"boat": "CI_BOAT_KEY"}');
    expect(why({ mars: "M" })).toContain(
      "`keys: mars`: no provider with a key is called that (instabox, boat, celesto)",
    );
    expect(why({ github: "G" })).toContain("GitHub's token is in `GH_TOKEN` or `GITHUB_TOKEN`");
    expect(why({ boat: 5 })).toContain("is the name of the variable");
    const pasted = why({ instabox: "ibk_abcdef234567" });
    expect(pasted).toContain("never the key itself");
    expect(pasted).not.toContain("abcdef");
  });

  it("refuses what it can't follow, saying why", () => {
    const cases: [string, string][] = [
      ["{", "isn't JSON"],
      ["[2]", 'is a JSON object, such as {"slots": 2}'],
      ["null", 'is a JSON object, such as {"slots": 2}'],
      ['{"slot": 2}', "has a setting Towerline doesn't know: `slot`"],
      ['{"slots": -1}', "`slots` is a whole number, 0 or more"],
      ['{"slots": 1.5}', "`slots` is a whole number, 0 or more"],
      ['{"slots": "2"}', "`slots` is a whole number, 0 or more"],
      ['{"targets": "github"}', "`targets` is a list of target names"],
      ['{"targets": ["github", "github"]}', "`targets` is a list of target names, each once"],
      ['{"targets": ["Git Hub"]}', "`targets` is a list of target names"],
      ['{"targets": [1]}', "`targets` is a list of target names"],
      ['{"labels": "chrome"}', "`labels` is a list of labels"],
      ['{"labels": ["a b"]}', "not `a b`"],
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

describe("a change to the configuration", () => {
  const change = (asked: unknown) => {
    changeConfig(paths(dir), asked).write();
    return JSON.parse(readFileSync(config(), "utf8"));
  };

  it("changes the settings it names, and keeps the others", () => {
    expect(change({ slots: 3 })).toEqual({ slots: 3 });
    expect(change({ targets: ["github", "boat"], keys: { boat: "MY_BOAT_KEY" } })).toEqual({
      slots: 3,
      targets: ["github", "boat"],
      keys: { boat: "MY_BOAT_KEY" },
    });
    expect(change({ keys: { instabox: "MY_INSTABOX_KEY" } }).keys).toEqual({
      boat: "MY_BOAT_KEY",
      instabox: "MY_INSTABOX_KEY",
    });
    expect(change({ targets: [] })).toMatchObject({ slots: 3, targets: [] });
  });

  it("puts a setting back to its default with null", () => {
    write('{"slots": 3, "targets": [], "keys": {"boat": "B", "instabox": "I"}}');
    expect(change({ slots: null, keys: { boat: null } })).toEqual({ targets: [], keys: { instabox: "I" } });
    expect(change({ keys: { instabox: null }, targets: null })).toEqual({});
    // So are the clouds' limits and sizes, each by its cloud.
    expect(change({ most: { boat: 2, github: 5 }, size: { instabox: "8x16" } })).toEqual({
      most: { boat: 2, github: 5 },
      size: { instabox: "8x16" },
    });
    expect(change({ most: { boat: null }, size: { instabox: null } })).toEqual({ most: { github: 5 } });
    expect(change({ most: null })).toEqual({});
  });

  it("writes a file of the user's alone, and leaves no other behind", () => {
    change({ slots: 2 });
    expect(statSync(config()).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["config.json"]);
  });

  it("refuses what the agent couldn't follow, writing nothing", () => {
    write('{"slots": 2}');
    const cases: [unknown, string][] = [
      [5, "a change is a JSON object"],
      [{ slots: -1 }, "`slots` is a whole number, 0 or more"],
      [{ slot: 2 }, "a setting Towerline doesn't know: `slot`"],
      [{ targets: "github" }, "`targets` is a list of target names"],
      [{ targets: ["mars"] }, "no cloud target is called `mars` (github, instabox, boat, celesto)"],
      [{ targets: ["local"] }, "`local`, this machine, is always on"],
      [{ keys: { mars: "M" } }, "no provider with a key is called that"],
      [{ keys: "B" }, "`keys` names the variable"],
    ];
    for (const [asked, why] of cases) {
      expect(() => changeConfig(paths(dir), asked)).toThrow(why);
      expect(() => changeConfig(paths(dir), asked)).toThrow(BadChange);
    }
    expect(readFileSync(config(), "utf8")).toBe('{"slots": 2}');
  });

  it("doesn't write over a file that is wrong already, nor through a link", () => {
    write('{"slot": 2}');
    expect(() => changeConfig(paths(dir), { slots: 3 })).toThrow("doesn't know: `slot`");
    expect(readFileSync(config(), "utf8")).toBe('{"slot": 2}');
    rmSync(config());
    const elsewhere = join(dir, "elsewhere.json");
    writeFileSync(elsewhere, "{}");
    symlinkSync(elsewhere, config());
    expect(() => change({ slots: 3 })).toThrow("isn't a file of yours");
    expect(readFileSync(elsewhere, "utf8")).toBe("{}");
  });

  it("says when the file can't be put in place, leaving nothing behind", () => {
    const { write: put } = changeConfig(paths(dir), { slots: 2 });
    const over = { ...paths(dir), config: join(dir, "gone", "config.json") };
    expect(() => changeConfig(over, { slots: 2 }).write()).toThrow("can't write");
    put();
    expect(readdirSync(dir)).toEqual(["config.json"]);
  });
});
