import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACTIONS } from "../src/actions.ts";
import type { Scope } from "../src/expressions.ts";
import { NO_SETTINGS } from "../src/settings.ts";
import {
  entriesHere,
  entryKey,
  entryName,
  matrixOf,
  plan,
  readWorkflow,
  readWorkflows,
  repoRoot,
  runsHere,
  runsOnSystems,
  suits,
  systemsNamed,
  toolsOf,
  WORKFLOWS_DIR,
  type WorkflowJob,
} from "../src/workflows.ts";

const FIXTURES = join(import.meta.dir, "fixtures", "workflows");
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-wf-"));
  mkdirSync(join(dir, ".git"));
  mkdirSync(join(dir, WORKFLOWS_DIR), { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const write = (name: string, text: string) => writeFileSync(join(dir, WORKFLOWS_DIR, name), text);
const scope = (contexts: Scope["contexts"] = {}): Scope => ({ contexts, status: "success", workspace: dir });
const jobOf = (key: string): WorkflowJob => {
  const found = readWorkflows(dir)
    .flatMap((w) => w.jobs)
    .find((j) => j.key === key);
  if (found === undefined) throw new Error(`no ${key}`);
  return found;
};

describe("the workflows", () => {
  it("are those of .towerline/workflows, each job named <workflow>/<job>", () => {
    copyFileSync(join(FIXTURES, "towerline-ci.yml"), join(dir, WORKFLOWS_DIR, "ci.yml"));
    copyFileSync(join(FIXTURES, "greeg-ci.yml"), join(dir, WORKFLOWS_DIR, "greeg.yaml"));
    copyFileSync(join(FIXTURES, "sample.yml"), join(dir, WORKFLOWS_DIR, "sample.yml"));
    writeFileSync(join(dir, WORKFLOWS_DIR, "notes.txt"), "not a workflow");
    const workflows = readWorkflows(dir);
    expect(workflows.map((w) => [w.name, w.file, w.errors])).toEqual([
      ["ci", join(WORKFLOWS_DIR, "ci.yml"), []],
      ["greeg", join(WORKFLOWS_DIR, "greeg.yaml"), []],
      ["sample", join(WORKFLOWS_DIR, "sample.yml"), []],
    ]);
    expect(workflows[0]?.jobs.map((j) => j.key)).toEqual(["ci/check"]);
    expect(workflows[1]?.jobs.map((j) => j.key)).toContain("greeg/e2e");
    const sample = workflows[2];
    expect(sample?.title).toBe("Sample");
    expect(sample?.dispatch).toBe(true);
    expect(sample?.jobs.map((j) => [j.key, j.needs, j.blockers, j.notes])).toEqual([
      ["sample/changes", [], [], []],
      ["sample/check", ["changes"], [], ["step 4 runs `sudo`, which Towerline refuses"]],
      ["sample/e2e", ["changes"], [], []],
      ["sample/database", ["changes", "check"], ["services (postgres): Towerline starts none"], []],
      [
        "sample/deploy",
        [],
        [
          "a `container:` of its workflow's: towerline.yml says the one a job runs in here",
          "the Docker action `docker://alpine:3` (Towerline runs no action)",
          "the action `./.github/actions/local` in the repository (not yet)",
          "the action `acme/unknown@v1`",
          "the secrets `TOKEN`, `KEY`",
        ],
        [],
      ],
      ["sample/reuse", [], ["it calls the reusable workflow `acme/flows/.github/workflows/x.yml@v1` (not yet)"], []],
    ]);
    expect(sample?.jobs[1]?.title).toBe("check");
    expect(sample?.jobs[2]?.if).toContain("workflow_dispatch");
  });

  it("say what is wrong in a file, and none when there is no folder", () => {
    write("bad.yml", "on: push\njobs:\n  x:\n    runs-on: y\n    stepz: []\n");
    write("empty.yml", "");
    const [bad, empty] = readWorkflows(dir);
    expect(bad?.errors.length).toBeGreaterThan(0);
    expect(bad?.jobs).toEqual([]);
    expect(empty?.errors.length).toBeGreaterThan(0);
    expect(readWorkflow(dir, join(WORKFLOWS_DIR, "missing.yml")).errors[0]).toContain("no such file");
    rmSync(join(dir, ".towerline"), { recursive: true });
    expect(readWorkflows(dir)).toEqual([]);
  });

  it("read the ways `on:` and `needs:` are written", () => {
    write(
      "a.yml",
      "on: workflow_dispatch\njobs:\n  x:\n    runs-on: y\n    steps: [{run: echo}]\n  z:\n    needs: x\n    runs-on: y\n    steps: [{run: echo}]\n",
    );
    write("b.yml", "on: [push, workflow_dispatch]\njobs:\n  x:\n    runs-on: y\n    steps: [{run: echo}]\n");
    const [a, b] = readWorkflows(dir);
    expect(a?.dispatch).toBe(true);
    expect(a?.jobs[1]?.needs).toEqual(["x"]);
    expect(b?.dispatch).toBe(true);
  });

  it("say when a file can't be read, rather than stopping", () => {
    const files = {
      list: () => ["ci.yml"],
      read: () => {
        throw new Error("EACCES: permission denied");
      },
    };
    expect(readWorkflow(dir, "ci.yml", NO_SETTINGS, files).errors).toEqual([
      "can't be read: EACCES: permission denied",
    ]);
  });

  it("know their repository's root", () => {
    mkdirSync(join(dir, "a", "b"), { recursive: true });
    expect(repoRoot(join(dir, "a", "b"))).toBe(dir);
    expect(repoRoot("/")).toBeUndefined();
  });

  it("count the workflow's env as each job's: a secret there blocks them", () => {
    write("s.yml", "on: push\nenv:\n  T: ${{ secrets.T }}\njobs:\n  x:\n    runs-on: y\n    steps: [{run: echo}]\n");
    expect(readWorkflows(dir)[0]?.jobs[0]?.blockers).toEqual(["the secret `T`"]);
  });

  it("count a secret read by a name worked out as it runs, and note the repository variables, empty here", () => {
    write(
      "s.yml",
      "on: push\nenv:\n  R: ${{ vars.REGION }}\njobs:\n  x:\n    runs-on: y\n    steps:\n" +
        "      - run: echo ${{ secrets[matrix.key] }} ${{ toJSON(secrets) }} ${{ inputs.secrets }} ${{ vars['A'] }}\n" +
        "      - run: echo ${{ 'vars.TEXT' == 'secrets.TEXT' }} ${{ secrets[ 'B' ] }}\n",
    );
    const job = readWorkflows(dir)[0]?.jobs[0];
    expect(job?.blockers).toEqual(["the secrets `<dynamic>`, `B`"]);
    expect(job?.notes).toEqual(["it reads the repository variables `REGION`, `A`, empty here"]);
  });

  it("take a project's actions as known", () => {
    write("x.yml", "on: push\njobs:\n  x:\n    runs-on: y\n    steps:\n      - uses: acme/thing@v1\n");
    expect(readWorkflows(dir)[0]?.jobs[0]?.blockers).toEqual(["the action `acme/thing@v1`"]);
    expect(
      readWorkflows(dir, { ...NO_SETTINGS, actions: { "acme/thing": { kind: "skip", why: "x" } } })[0]?.jobs[0]
        ?.blockers,
    ).toEqual([]);
  });
});

describe("a matrix", () => {
  it("is every combination, less those excluded, with those included added where they fit", () => {
    write(
      "m.yml",
      `on: push
jobs:
  t:
    runs-on: \${{ matrix.os }}
    strategy:
      matrix:
        os: [mac, linux]
        node: [20, 22]
        exclude:
          - os: linux
            node: 20
        include:
          - os: mac
            extra: yes
          - os: windows
            node: 18
    steps: [{run: echo}]
  none:
    runs-on: x
    steps: [{run: echo}]
  only:
    runs-on: x
    strategy:
      matrix:
        include: [{a: 1}, {a: 2}]
    steps: [{run: echo}]
  empty:
    runs-on: x
    strategy:
      matrix: {}
    steps: [{run: echo}]
  excluded:
    runs-on: x
    strategy:
      matrix:
        n: [1]
        exclude: [{n: 1}]
    steps: [{run: echo}]
  fromjson:
    runs-on: x
    strategy:
      matrix: \${{ fromJSON(needs.a.outputs.m) }}
    steps: [{run: echo}]
`,
    );
    expect(matrixOf(jobOf("m/t"), scope())).toEqual([
      { os: "mac", node: 20, extra: "yes" },
      { os: "mac", node: 22, extra: "yes" },
      { os: "linux", node: 22 },
      { os: "windows", node: 18 },
    ]);
    expect(matrixOf(jobOf("m/none"), scope())).toEqual([{}]);
    expect(matrixOf(jobOf("m/only"), scope())).toEqual([{ a: 1 }, { a: 2 }]);
    expect(matrixOf(jobOf("m/empty"), scope())).toEqual([{}]);
    expect(matrixOf(jobOf("m/excluded"), scope())).toEqual([]);
    // One that no computer's memory would hold is said to be wrong, before it is made.
    const m = JSON.stringify({ x: Array(1000).fill(1), y: [1] });
    expect(matrixOf(jobOf("m/fromjson"), scope({ needs: { a: { outputs: { m } } } }))).toHaveLength(1000);
    const more = m.replace('"y":[1]', '"y":[1,2]');
    expect(() => matrixOf(jobOf("m/fromjson"), scope({ needs: { a: { outputs: { m: more } } } }))).toThrow(
      "m/fromjson: its matrix has more than 1000 combinations",
    );
    expect(matrixOf(jobOf("m/fromjson"), scope({ needs: { a: { outputs: { m: '{"x":[1,2]}' } } } }))).toEqual([
      { x: 1 },
      { x: 2 },
    ]);
    expect(entryName({ os: "mac", node: 20 })).toBe(" (mac, 20)");
    expect(entryName({})).toBe("");
    // Its key tells every entry apart, whatever order its values come in: `1` from `"1"` too.
    expect(entryKey({ node: 1 })).not.toBe(entryKey({ node: "1" }));
    expect(entryKey({ os: "mac", node: 20 })).toBe(entryKey({ node: 20, os: "mac" }));
  });

  it("says when it isn't one", () => {
    write(
      "m.yml",
      `on: push
jobs:
  a:
    runs-on: x
    strategy:
      matrix: \${{ fromJSON('[1]') }}
    steps: [{run: echo}]
  b:
    runs-on: x
    strategy:
      matrix: \${{ fromJSON('{"os":"mac"}') }}
    steps: [{run: echo}]
  c:
    runs-on: x
    strategy:
      matrix: \${{ fromJSON('{"include":"x"}') }}
    steps: [{run: echo}]
`,
    );
    expect(() => matrixOf(jobOf("m/a"), scope())).toThrow("isn't a mapping");
    expect(() => matrixOf(jobOf("m/b"), scope())).toThrow("`os` isn't a list");
    expect(() => matrixOf(jobOf("m/c"), scope())).toThrow("are lists");
  });

  it("keeps this machine's entries when runs-on changes with it, or the first's", () => {
    const entries = [{ os: "ubuntu-latest" }, { os: "macos-14" }, { os: "windows-latest" }];
    const by = (e: Record<string, unknown>) => e.os as string;
    expect(entriesHere(entries, by, "darwin")).toEqual([{ os: "macos-14" }]);
    expect(entriesHere(entries, by, "linux")).toEqual([{ os: "ubuntu-latest" }]);
    expect(entriesHere(entries, by, "sunos")).toEqual([{ os: "ubuntu-latest" }]);
    expect(entriesHere([{ n: 1 }, { n: 2 }], () => "ubuntu-latest", "darwin")).toHaveLength(2);
    expect(runsHere(["self-hosted", "macOS"], "darwin")).toBe(true);
    expect(runsHere("ubuntu-24.04", "darwin")).toBe(false);
    // A runner has every label asked for: each that names a system names this one.
    expect(runsHere(["macos-latest", "ubuntu-latest"], "darwin")).toBe(false);
    expect(runsHere(["self-hosted", "linux", "x64"], "linux")).toBe(true);
    expect(runsHere("self-hosted", "darwin")).toBe(false);
  });
});

describe("a job's plan", () => {
  it("runs those it needs first, each once", () => {
    copyFileSync(join(FIXTURES, "sample.yml"), join(dir, WORKFLOWS_DIR, "sample.yml"));
    const planned = plan(readWorkflows(dir), "sample/database");
    expect(typeof planned === "string" ? planned : planned.map((j) => j.id)).toEqual(["changes", "check", "database"]);
  });

  it("says what is wrong: no workflow, no job, a need that isn't there, needs that go round, a broken file", () => {
    write(
      "a.yml",
      "on: push\njobs:\n  x:\n    needs: y\n    runs-on: z\n    steps: [{run: echo}]\n  y:\n    needs: x\n    runs-on: z\n    steps: [{run: echo}]\n  w:\n    needs: nope\n    runs-on: z\n    steps: [{run: echo}]\n",
    );
    write("bad.yml", "on: push\njobs: 3\n");
    const workflows = readWorkflows(dir);
    expect(plan(workflows, "nope/x")).toContain("no workflow `nope`");
    expect(plan(workflows, "x")).toContain("no workflow");
    expect(plan(workflows, "a/q")).toContain("no job `q`");
    expect(plan(workflows, "a/w")).toContain("a/w needs `nope`");
    expect(plan(workflows, "a/x")).toContain("go round");
    expect(plan(workflows, "bad/x")).toContain("bad.yml");
  });
});

describe("what a target needs to know of a job", () => {
  it("is the tools its steps set up, by name, with the versions they ask for as far as they can be read", () => {
    write(
      "ci.yml",
      `on: push
env:
  NODE_VERSION: 20
jobs:
  build:
    runs-on: ubuntu-latest
    env:
      BUN: \${{ matrix.node || 1 }}.1
      EMPTY: \${{ null }}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: \${{ matrix.node || env.NODE_VERSION }}
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-python@v5
        with:
          python-version-file: .python-version
      - uses: actions/setup-go@v5
        with:
          go-version: \${{ fromJSON('nope') }}
      - uses: oven-sh/setup-bun@v2
        env:
          STEP: \${{ env.BUN }}
        with:
          bun-version: \${{ env.STEP }}
      - uses: actions/setup-java@v4
        with:
          distribution: zulu
          java-version-file: .java-version
      - uses: dtolnay/rust-toolchain@master
        with:
          toolchain: nightly
      - uses: denoland/setup-deno@v2
        env:
          FROM_SETTINGS: step
          BROKEN: \${{ fromJSON('nope') }}
          MARK: \${{ env.TOWERLINE }}
        with:
          deno-version: \${{ env.FROM_SETTINGS }}-\${{ env.MARK }}-\${{ env.TOWERLINE }}
      - uses: acme/setup-thing@v1
        with:
          thing-version: \${{ contains(toJSON(env), 'EMPTY') }}
      - run: echo
`,
    );
    const job = jobOf("ci/build");
    const table = {
      ...ACTIONS,
      "acme/setup-thing": { kind: "tool" as const, tool: "thing", version: ["thing-version"] },
    };
    // The env its steps see: the workflow's, the job's, the settings', the step's; a matrix value over it.
    expect(toolsOf(job, table, scope({ matrix: { node: 24 } }), { FROM_SETTINGS: "2.1" })).toEqual({
      node: { version: "24" },
      pnpm: {},
      python3: { file: ".python-version" },
      go: {},
      bun: { version: "24.1" },
      java: { file: ".java-version", distribution: "zulu" },
      cargo: { toolchain: "nightly" },
      // The settings' env over the step's, `TOWERLINE=1` over both; an entry that can't be read drops only itself.
      deno: { version: "2.1-1-1" },
      // An entry that reads null is there, empty, as its steps see it.
      thing: { version: "true" },
    });
    expect(toolsOf(job, table, scope({ matrix: {} })).node).toEqual({ version: "20" });
    expect(toolsOf(job, table, scope({ matrix: {} })).bun).toEqual({ version: "1.1" });
    // A version that is the action's own ref.
    write("ref.yml", "on: push\njobs:\n  j:\n    runs-on: x\n    steps:\n      - uses: dtolnay/rust-toolchain@1.90\n");
    expect(toolsOf(jobOf("ref/j"), ACTIONS, scope())).toEqual({ cargo: { toolchain: "1.90" } });
    write("none.yml", "on: push\njobs:\n  j:\n    runs-on: x\n    steps:\n      - run: echo\n");
    expect(toolsOf(jobOf("none/j"), ACTIONS, scope())).toEqual({});
  });

  it("has the targets and components of all its Rust steps, and the last version of a tool two steps ask for", () => {
    const job = (steps: string) => {
      write("rust.yml", `on: push\njobs:\n  j:\n    runs-on: x\n    steps:\n${steps}`);
      return toolsOf(jobOf("rust/j"), ACTIONS, scope());
    };
    const rust = (uses: string, inputs: string) => `      - uses: ${uses}\n        with: { ${inputs} }\n`;
    expect(
      job(
        rust("dtolnay/rust-toolchain@1.90", 'targets: "wasm32-unknown-unknown, x86_64-unknown-linux-musl"') +
          rust("dtolnay/rust-toolchain@1.90", "target: wasm32-unknown-unknown, components: clippy rustfmt"),
      ),
    ).toEqual({
      cargo: {
        toolchain: "1.90",
        targets: "wasm32-unknown-unknown,x86_64-unknown-linux-musl",
        components: "clippy,rustfmt",
      },
    });
    // Another toolchain is another tool: what the first adds to its own isn't the second's.
    expect(
      job(
        rust("dtolnay/rust-toolchain@stable", "targets: wasm32-unknown-unknown") +
          rust("actions-rust-lang/setup-rust-toolchain@v1", 'toolchain: "stable, nightly", components: miri'),
      ),
    ).toEqual({ cargo: { toolchain: "nightly", components: "miri" } });
    // With none named it is `stable`, as the dispatcher has it; an empty name in a list is none.
    expect(
      job(
        rust("dtolnay/rust-toolchain@stable", "targets: wasm32-unknown-unknown") +
          rust("actions-rust-lang/setup-rust-toolchain@v1", 'toolchain: ",", components: clippy'),
      ),
    ).toEqual({ cargo: { toolchain: "stable", targets: "wasm32-unknown-unknown", components: "clippy" } });
    expect(job(rust("actions-rust-lang/setup-rust-toolchain@v1", 'toolchain: "stable, nightly,"'))).toEqual({
      cargo: { toolchain: "nightly" },
    });
    expect(
      job(rust("actions/setup-node@v6", "node-version: 20") + rust("actions/setup-node@v6", "node-version: 22")),
    ).toEqual({ node: { version: "22" } });
    expect(
      job(
        rust("astral-sh/setup-uv@v7", "version-file: uv.toml") +
          rust("denoland/setup-deno@v2", "deno-version-file: .dvmrc"),
      ),
    ).toEqual({ uv: { file: "uv.toml" }, deno: { file: ".dvmrc" } });
  });

  it("is the systems its runs-on names, and whether a target that runs some runs it", () => {
    expect([...systemsNamed(["self-hosted", "macOS", "ARM64"])]).toEqual(["macos"]);
    expect([...systemsNamed("ubuntu-24.04")]).toEqual(["linux"]);
    expect([...systemsNamed("windows-latest")]).toEqual(["windows"]);
    expect([...systemsNamed("big-runner")]).toEqual([]);
    // By how a label starts: `machine` isn't macOS.
    expect([...systemsNamed(["self-hosted", "linux", "machine-x"])]).toEqual(["linux"]);
    expect(runsOnSystems("ubuntu-latest", ["linux"])).toBe(true);
    expect(runsOnSystems("macos-latest", ["linux"])).toBe(false);
    // A target that doesn't say runs any; labels that name no system run on any target that runs one.
    expect(runsOnSystems("macos-latest", undefined)).toBe(true);
    expect(runsOnSystems("big-runner", ["linux"])).toBe(true);
    expect(runsOnSystems("big-runner", [])).toBe(false);
    // Two systems at once: no runner has both.
    expect(runsOnSystems(["macos-latest", "ubuntu-latest"], undefined)).toBe(false);
  });
});

describe("a machine that a job may run on", () => {
  const mac = { system: "macos", arch: "arm64" };
  const pc = { system: "linux", arch: "x64" };
  it("has every label of a workflow job's `runs-on`", () => {
    const on = (...runsOn: string[]) => [mac, pc].map((machine) => suits({ runsOn }, machine));
    expect(on("ubuntu-latest")).toEqual([false, true]);
    expect(on("self-hosted")).toEqual([true, true]);
    expect(on("self-hosted", "ARM64")).toEqual([true, false]);
    expect(on("ubuntu-24.04-arm")).toEqual([false, false]);
    expect(on("macos-15-intel")).toEqual([false, false]);
    expect(on("linux", "x64")).toEqual([false, true]);
    expect(on("macos-latest", "ubuntu-latest")).toEqual([false, false]);
    expect(on("x64", "arm64")).toEqual([false, false]);
    expect(suits({ runsOn: ["linux", "x64"] }, { system: "linux", arch: null })).toBe(false);
  });

  it("is any of those a command's names, with one of the processors it names", () => {
    const on = (...runsOn: string[]) => [mac, pc].map((machine) => suits({ runsOn, command: true }, machine));
    expect(on("macos", "linux")).toEqual([true, true]);
    expect(on("linux")).toEqual([false, true]);
    expect(on("macos", "linux", "x64")).toEqual([false, true]);
    expect(on("macos", "linux", "x64", "arm64")).toEqual([true, true]);
  });
});
