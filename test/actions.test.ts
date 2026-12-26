import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACTIONS,
  type ActionUse,
  actionName,
  askedVersion,
  parseActions,
  rustToolchain,
  unrunnableAction,
  versionFromFile,
  versionIn,
  versionMatches,
  withRef,
} from "../src/actions.ts";
import { readSettings, SETTINGS_FILE } from "../src/settings.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-actions-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const tool = (name: string) => ACTIONS[name] as Extract<ActionUse, { kind: "tool" }>;

describe("the action table", () => {
  it("names an action without its ref, in lower case", () => {
    expect(actionName("actions/checkout@v4")).toBe("actions/checkout");
    expect(actionName("Swatinem/rust-cache@v2")).toBe("swatinem/rust-cache");
    expect(actionName("actions/cache/save@v4")).toBe("actions/cache/save");
    expect(ACTIONS["actions/checkout"]).toMatchObject({ kind: "skip" });
    expect(ACTIONS["actions/setup-node"]).toMatchObject({ kind: "tool", tool: "node" });
  });

  it("can't run a Docker action or one in the repository, whatever the table", () => {
    expect(unrunnableAction("docker://alpine:3")).toContain("Docker");
    expect(unrunnableAction("./.github/actions/x")).toContain("in the repository");
    expect(unrunnableAction("actions/checkout@v4")).toBeUndefined();
  });

  it("takes a project's own: skip, or tool <program>", () => {
    expect(parseActions(undefined)).toEqual({});
    expect(parseActions({ "Acme/Setup@v1": "skip", "acme/tool": "tool  acme " })).toEqual({
      "acme/setup": { kind: "skip", why: "`.towerline/towerline.yml` says to skip it" },
      "acme/tool": { kind: "tool", tool: "acme" },
    });
    expect(parseActions(["x"])).toContain("maps an action");
    expect(parseActions({ x: "run it" })).toContain("`actions: x` is `skip` or `tool <program>`");
  });
});

describe("a tool's version", () => {
  it("is the first version a program says", () => {
    expect(versionIn("v20.11.0")).toBe("20.11.0");
    expect(versionIn("go version go1.22.3 darwin/arm64")).toBe("1.22.3");
    expect(versionIn("nothing")).toBeUndefined();
  });

  it("matches when its numbers start with those asked, or are in the range; anything for no version in particular", () => {
    expect(versionMatches("20", "20.11.0")).toBe(true);
    expect(versionMatches("v20.11", "20.11.0")).toBe(true);
    expect(versionMatches("20.x", "20.1.0")).toBe(true);
    expect(versionMatches("18", "20.11.0")).toBe(false);
    expect(versionMatches("lts/*", "20.11.0")).toBe(true);
    expect(versionMatches("20.x.x", "20.1.0")).toBe(true);
    // A range, by the version's numbers alone.
    expect(versionMatches(">=18", "16.0.0")).toBe(false);
    expect(versionMatches(">=18", "18.0.0")).toBe(true);
    expect(versionMatches("^3.9 || 3.13.x", "3.13")).toBe(true);
    expect(versionMatches("~1.40", "nothing")).toBe(false);
    // As the files that say it write it.
    expect(versionMatches("ruby-3.4.1", "ruby 3.4.1 (2025-12-25)")).toBe(true);
    expect(versionMatches("11.2.0+sha512.abc", "11.2.0")).toBe(true);
    expect(versionMatches("11.2.0+sha512.abc", "11.3.0")).toBe(false);
    // One that isn't released is no version, range or `stable` asked for.
    for (const asked of ["stable", "latest", "1.92", ">=1.90"]) {
      expect([asked, versionMatches(asked, "cargo 1.92.0-nightly (abc 2026-10-01)")]).toEqual([asked, false]);
      expect([asked, versionMatches(asked, "cargo 1.92.0 (abc 2026-10-01)")]).toEqual([asked, true]);
    }
    // Python's ranges may leave versions out.
    const python = [">=3.11,<3.14,!=3.12.*", ">=3.11, != 3.12.4", "!=3.12.*"].map((range) =>
      ["3.11.9", "3.12.1", "3.12.4", "3.13.2"].map((version) => versionMatches(range, version)),
    );
    expect(python).toEqual([
      [true, false, false, true],
      [true, true, false, true],
      [true, false, false, true],
    ]);
    // A channel, or one build: said by its name.
    expect(versionMatches("nightly", "cargo 1.92.0-nightly (abc 2025-10-01)")).toBe(true);
    expect(versionMatches("nightly", "cargo 1.90.0 (abc 2025-10-01)")).toBe(false);
    // What a program never says of itself can't be told.
    for (const word of [
      "1.4.0-rc.1",
      "lts/iron",
      "lts/-1",
      "oldstable",
      "nightly-2026-12-01",
      "stable, nightly",
      "3.12\n3.13",
    ]) {
      expect([word, versionMatches(word, "1.4.0")]).toEqual([word, undefined]);
    }
    expect(versionMatches(">=3.9,<3.14", "3.13.1")).toBe(true);
    // Java 8 says 1.8.0; a 1.x asked for is still compared as written.
    expect(versionMatches("8", "1.8.0")).toBe(true);
    expect(versionMatches("11", "1.8.0")).toBe(false);
    expect(versionMatches("1", "1.4.2")).toBe(true);
    expect(versionMatches("1.8", "1.8.0")).toBe(true);
  });

  it("is read from the file a step names: package.json, go.mod, or the first line", () => {
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ volta: { node: "22.1.0" }, engines: { bun: ">=1" }, packageManager: "pnpm@11.2.0" }),
    );
    writeFileSync(join(dir, "go.mod"), "module x\n\ngo 1.22\n");
    writeFileSync(join(dir, ".nvmrc"), "# comment\n\n20\n");
    expect(versionFromFile(join(dir, "package.json"), "node")).toBe("22.1.0");
    expect(versionFromFile(join(dir, "package.json"), "bun")).toBe(">=1");
    expect(versionFromFile(join(dir, "package.json"), "pnpm")).toBe("11.2.0");
    expect(versionFromFile(join(dir, "package.json"), "deno")).toBeUndefined();
    expect(versionFromFile(join(dir, "go.mod"), "go")).toBe("1.22");
    expect(versionFromFile(join(dir, ".nvmrc"), "node")).toBe("20");
    // The one version it names, before a range of those that work.
    mkdirSync(join(dir, "both"));
    const both = { engines: { pnpm: ">=9" }, packageManager: "pnpm@11.2.0+sha512.abc" };
    writeFileSync(join(dir, "both", "package.json"), JSON.stringify(both));
    expect(versionFromFile(join(dir, "both", "package.json"), "pnpm")).toBe("11.2.0+sha512.abc");
    writeFileSync(
      join(dir, ".tool-versions"),
      "ruby 3.4.1\nnodejs 24.1.0\npython 3.13\ngolang 1.25\njava temurin-21.0.5+11.0.LTS\n",
    );
    const listed = ["node", "python3", "go", "ruby", "java", "bun"].map((name) =>
      versionFromFile(join(dir, ".tool-versions"), name),
    );
    expect(listed).toEqual(["24.1.0", "3.13", "1.25", "3.4.1", "21.0.5+11.0.LTS", undefined]);
    const toml = (name: string, content: string, tool: string) => {
      writeFileSync(join(dir, name), content);
      return versionFromFile(join(dir, name), tool);
    };
    const project = `[tool.other]\nrequires-python = "2"\n[project]\n  requires-python = '>=3.11' # why\n`;
    const poetry = `[tool.poetry.dependencies]\npython = "~3.11"\n`;
    expect(toml("pyproject.toml", project, "python3")).toBe(">=3.11");
    expect(toml("pyproject.toml", poetry, "python3")).toBe("~3.11");
    // As setup-python: Poetry's own only when the project doesn't say it the standard way.
    expect(toml("pyproject.toml", `[project]\nname = "x"\n${poetry}`, "python3")).toBeUndefined();
    expect(toml("pyproject.toml", `[tool.uv]\nrequired-version = "==0.8.0"\n`, "uv")).toBe("==0.8.0");
    expect(toml("uv.toml", `required-version = "0.9.1"\n`, "uv")).toBe("0.9.1");
    const locked = `version = 1\nrequires-python = ">=3.11"\n[[package]]\nname = "ruff"\nversion = "0.5"\n`;
    expect(toml("uv.lock", locked, "uv")).toBeUndefined();
    expect(toml("uv.lock", `${locked}[[package]]\nname = "uv"\nversion = "0.8.1"\n`, "uv")).toBe("0.8.1");
    expect(toml("requirements.txt", "ruff==0.5\nuvicorn==1\nuv\n", "uv")).toBeUndefined();
    expect(toml("requirements.txt", "ruff==0.5\nuv >=0.8, <0.10 ; python_version > '3' # why\n", "uv")).toBe(
      ">=0.8, <0.10",
    );
    for (const odd of ["[project\n", "", "[project]\nrequires-python = 3\n"]) {
      expect(toml("pyproject.toml", odd, "python3")).toBeUndefined();
    }
    expect(toml("mise.toml", `[tools]\nnode = "24"\n`, "node")).toBeUndefined();
    expect(versionFromFile(join(dir, "missing"), "node")).toBeUndefined();
    mkdirSync(join(dir, "broken"));
    writeFileSync(join(dir, "broken", "package.json"), "{");
    expect(versionFromFile(join(dir, "broken", "package.json"), "node")).toBeUndefined();
  });

  it("is what the step asks: an input, a file it names, or package.json's packageManager for pnpm", () => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ volta: { node: "22" }, packageManager: "pnpm@11.2.0" }));
    const node = tool("actions/setup-node");
    expect(askedVersion(node, { "node-version": "20" }, dir)).toBe("20");
    expect(askedVersion(node, { "node-version-file": "package.json" }, dir)).toBe("22");
    expect(askedVersion(node, {}, dir)).toBeUndefined();
    expect(askedVersion(tool("pnpm/action-setup"), {}, dir)).toBe("11.2.0");
    expect(askedVersion(tool("ruby/setup-ruby"), {}, dir)).toBeUndefined();
    writeFileSync(join(dir, ".tool-versions"), "ruby 3.3.0\n");
    const ruby = (version?: string) =>
      askedVersion(tool("ruby/setup-ruby"), version === undefined ? {} : { "ruby-version": version }, dir);
    expect([ruby(), ruby("default"), ruby(".tool-versions"), ruby("3.2")]).toEqual(["3.3.0", "3.3.0", "3.3.0", "3.2"]);
    writeFileSync(join(dir, ".ruby-version"), "ruby-3.4.1\n");
    expect([ruby(), ruby("default"), ruby(".ruby-version")]).toEqual(["ruby-3.4.1", "ruby-3.4.1", "ruby-3.4.1"]);
    expect(askedVersion(tool("actions/setup-python"), {}, dir)).toBeUndefined();
    writeFileSync(join(dir, ".python-version"), "3.12\n");
    expect(askedVersion(tool("actions/setup-python"), {}, dir)).toBe("3.12");
    const uv = (inputs = {}) => askedVersion(tool("astral-sh/setup-uv"), inputs, dir);
    expect(uv()).toBeUndefined();
    writeFileSync(join(dir, "pyproject.toml"), `[tool.uv]\nrequired-version = ">=0.8"\n`);
    expect(uv()).toBe(">=0.8");
    writeFileSync(join(dir, "uv.toml"), `required-version = "==0.8.0"\n`);
    expect([uv(), uv({ "version-file": "pyproject.toml" }), uv({ version: "0.9" })]).toEqual([
      "==0.8.0",
      ">=0.8",
      "0.9",
    ]);
  });

  it("is a number for a Rust toolchain said from today, as its action counts them", () => {
    const now = new Date("2026-12-26T12:00:00Z");
    const table = [
      // 1.0 came out on 2015-05-15, and one every six weeks since.
      ["stable minus 0 releases", "1.101"],
      ["stable minus 1 release", "1.100"],
      ["stable minus 8 releases", "1.93"],
      ["stable 18 months ago", "1.88"],
      ["stable 1 year ago", "1.92"],
      ["stable 6 weeks ago", "1.100"],
      ["stable 1 day ago", "1.101"],
      ["stable", "stable"],
      ["stable,nightly", "stable,nightly"],
      ["beta 6 weeks ago", "beta 6 weeks ago"],
    ];
    expect(table.map(([asked]) => [asked, rustToolchain(asked as string, now)])).toEqual(table);
    const rust = askedVersion(tool("dtolnay/rust-toolchain"), { toolchain: "stable minus 8 releases" }, dir);
    expect(rust).toMatch(/^1\.\d+$/);
  });

  it("is an action's own ref, when that says one", () => {
    const rust = tool("dtolnay/rust-toolchain");
    const asked = (uses: string, inputs = {}) => withRef(rust, uses, inputs);
    expect(asked("dtolnay/rust-toolchain@1.90.0")).toEqual({ toolchain: "1.90.0" });
    expect(asked("dtolnay/rust-toolchain@nightly-2026-12-01")).toEqual({ toolchain: "nightly-2026-12-01" });
    expect(asked("dtolnay/rust-toolchain@stable", { toolchain: "1.89" })).toEqual({ toolchain: "1.89" });
    for (const ref of ["master", "v1", "d915a31d3cb64096b97269d1c7dd6373c82e7d31"]) {
      expect(asked(`dtolnay/rust-toolchain@${ref}`)).toEqual({});
    }
    expect(withRef(tool("actions/setup-node"), "actions/setup-node@4.1", {})).toEqual({});
  });
});

describe("a project's settings", () => {
  it("are none without a file, else what .towerline/towerline.yml says", () => {
    const none = { actions: {}, routing: { defaults: {}, jobs: {}, sets: {} } };
    expect(readSettings(dir)).toEqual(none);
    mkdirSync(join(dir, ".towerline"));
    const write = (text: string) => writeFileSync(join(dir, SETTINGS_FILE), text);
    write("");
    expect(readSettings(dir)).toEqual(none);
    write("actions:\n  acme/x: skip\n");
    expect(readSettings(dir)).toEqual({
      actions: { "acme/x": { kind: "skip", why: "`.towerline/towerline.yml` says to skip it" } },
      routing: { defaults: {}, jobs: {}, sets: {} },
    });
  });

  it("say what is wrong in them", () => {
    mkdirSync(join(dir, ".towerline"));
    const write = (text: string) => writeFileSync(join(dir, SETTINGS_FILE), text);
    write("[1, 2]");
    expect(readSettings(dir)).toContain("a mapping of keys");
    write("jobz: {}");
    expect(readSettings(dir)).toContain("unknown key `jobz`");
    write("actions: [1]");
    expect(readSettings(dir)).toContain("`actions:` maps");
    write("jobs: {ci/x: {weight: -1}}");
    expect(readSettings(dir)).toContain("`jobs: ci/x: weight` is a whole number");
    write("a: [\n");
    expect(readSettings(dir)).toContain(`${SETTINGS_FILE}:`);
  });
});
