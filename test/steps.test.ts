import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACTIONS, type ActionUse } from "../src/actions.ts";
import { keyValues, runSteps, type StepsSpec, shellCommand, steps } from "../src/steps.ts";
import { realSystem, type StopSignal, type System } from "../src/system.ts";
import type { Installer } from "../src/tools.ts";
import { readWorkflows, WORKFLOWS_DIR } from "../src/workflows.ts";
import { until } from "./until.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-steps-"));
  mkdirSync(join(dir, ".git"));
  mkdirSync(join(dir, WORKFLOWS_DIR), { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function said() {
  const out = { out: "", err: "" };
  return { out, io: { out: (t: string) => (out.out += t), err: (t: string) => (out.err += t) } };
}

// The target that runs the tests themselves (GitHub's, through the dispatcher) is never the steps' here.
const sys = (change: Partial<System> = {}): System => ({
  ...realSystem(),
  env: { ...process.env, TOWERLINE_TARGET: "" },
  cwd: dir,
  ...change,
});

function spec(job: string, more: Partial<StepsSpec> = {}): StepsSpec {
  return {
    file: join(WORKFLOWS_DIR, "w.yml"),
    job,
    entry: {},
    needs: {},
    github: { event_name: "push", sha: "abc", ref: "refs/heads/main", ref_name: "main", repository: "me/x" },
    inputs: {},
    strategy: { "fail-fast": true, "job-index": 0, "job-total": 1, "max-parallel": 1 },
    result: join(dir, "result.json"),
    ...more,
  };
}

async function runJob(
  yaml: string,
  job: string,
  more: Partial<StepsSpec> = {},
  system = sys(),
  installer?: Pick<Installer, "has" | "lacks" | "install">,
  own: Readonly<Record<string, ActionUse>> = {},
) {
  writeFileSync(join(dir, WORKFLOWS_DIR, "w.yml"), yaml);
  const found = readWorkflows(dir)[0]?.jobs.find((j) => j.id === job);
  if (found === undefined) throw new Error(`no job ${job}: ${readWorkflows(dir)[0]?.errors}`);
  const { out, io } = said();
  const ended = await runSteps(found, spec(job, more), { ...ACTIONS, ...own }, io, system, undefined, installer);
  return { ...ended, ...out };
}

describe("a job's steps", () => {
  it("run in order, with the env of the workflow, the job, the step and GITHUB_ENV, and GitHub's variables", async () => {
    const ended = await runJob(
      `on: push
env:
  W: workflow
jobs:
  j:
    runs-on: ubuntu-latest
    env:
      J: \${{ matrix.n }}-job
    outputs:
      out: \${{ steps.a.outputs.value }}
      many: \${{ steps.a.outputs.lines }}
    steps:
      - uses: actions/checkout@v4
      - id: a
        run: |
          echo "value=one" >> "$GITHUB_OUTPUT"
          printf 'lines<<END\\nx\\ny\\nEND\\n' >> "$GITHUB_OUTPUT"
          echo "ADDED=yes" >> "$GITHUB_ENV"
          mkdir -p "$GITHUB_WORKSPACE/bin" && echo "$GITHUB_WORKSPACE/bin" >> "$GITHUB_PATH"
          printf '#!/bin/sh\\necho on-path\\n' > bin/tool && chmod +x bin/tool
      - name: Show \${{ env.W }}
        env:
          S: step
        run: echo "$W $J $S $ADDED $TOWERLINE $GITHUB_SHA $GITHUB_EVENT_NAME $RUNNER_OS $(tool) \${{ steps.a.outputs.value }}" > seen
      - run: echo "## Done" >> "$GITHUB_STEP_SUMMARY"
`,
      "j",
      { entry: { n: 7 } },
    );
    expect(ended).toMatchObject({ result: "success", code: 0, outputs: { out: "one", many: "x\ny" } });
    const os = process.platform === "darwin" ? "macOS" : "Linux";
    expect(readFileSync(join(dir, "seen"), "utf8")).toBe(`workflow 7-job step yes 1 abc push ${os} on-path one\n`);
    expect(ended.err).toContain("towerline: w/j (7): runs here");
    expect(ended.err).toContain("step 1 of 4, actions/checkout@v4: skipped: the job runs in this folder");
    expect(ended.err).toContain("step 3 of 4, Show workflow");
    expect(ended.err).toContain("## Done");
  });

  it("run a script as GitHub does when it has expressions: its quotes, its braces, and none of the file's indentation", async () => {
    const yaml = `on: push
env:
  WORD: it's
jobs:
  j:
    runs-on: x
    steps:
      - run: |
          cat > script <<'END'
          '\${{ env.WORD }}' 'a' {} {0} "''"
            deeper
          END
      - run: >-
          printf '%s,'
          '\${{ github.sha }}' 'b'
          > folded
      - run: "printf '%s'
          '\${{ github.sha }}' > quoted"
      - run: test '\${{ github.sha }}' = 'abc' && echo 'one line' > plain
`;
    expect(await runJob(yaml, "j")).toMatchObject({ result: "success" });
    const has = (name: string) => readFileSync(join(dir, name), "utf8");
    expect(["script", "folded", "quoted", "plain"].map(has)).toEqual([
      "'it's' 'a' {} {0} \"''\"\n  deeper\n",
      ...["abc,b,", "abc", "one line\n"],
    ]);
  });

  it("say that the files they would upload stay there, when whoever runs the job takes none", async () => {
    const yaml = `on: push
jobs:
  j:
    runs-on: x
    steps:
      - run: echo x > x
      - uses: actions/upload-artifact@v7
        with: { path: x }
      - uses: actions/download-artifact@v7
`;
    const none = await runJob(yaml, "j", {}, sys({ env: { ...process.env, TOWERLINE_TARGET: "github" } }));
    expect(none.code).toBe(0);
    expect(none.err).toContain("step 2 of 3, actions/upload-artifact@v7: its files aren't kept: Towerline takes none");
    expect(none.err).toContain(
      "step 3 of 3, actions/download-artifact@v7: skipped: Towerline passes no files from one",
    );
    // No room for them is no reason to fail either.
    const full = await runJob(yaml, "j", { files: join(dir, "nowhere", "files") });
    expect(full.code).toBe(0);
    expect(full.err).toContain("step 2 of 3, actions/upload-artifact@v7: its files aren't kept: ENOENT");
  });

  it("go on after a failure only where their if says so, and fail with the first failing step's code", async () => {
    const ended = await runJob(
      `on: push
jobs:
  j:
    runs-on: x
    steps:
      - id: soft
        continue-on-error: true
        run: exit 4
      - run: echo "\${{ steps.soft.outcome }} \${{ steps.soft.conclusion }}" > soft
      - run: exit 3
      - run: echo never > never
      - if: failure()
        run: echo failed > failed
      - if: always()
        run: exit 9
`,
      "j",
    );
    expect(ended).toMatchObject({ result: "failure", code: 3 });
    expect(readFileSync(join(dir, "soft"), "utf8")).toBe("failure success\n");
    expect(existsSync(join(dir, "never"))).toBe(false);
    expect(existsSync(join(dir, "failed"))).toBe(true);
    expect(ended.err).toContain("failed (exit 4), and goes on (continue-on-error)");
    expect(ended.err).toContain("step 3 of 6, Run exit 3: failed (exit 3)");
  });

  it("run with the shell and in the folder they say, and defaults.run", async () => {
    mkdirSync(join(dir, "sub"));
    const ended = await runJob(
      `on: push
defaults:
  run:
    working-directory: sub
jobs:
  j:
    runs-on: x
    defaults:
      run:
        shell: sh
    steps:
      - run: pwd > where
      - shell: sh -e {0}
        run: echo custom > custom
      - shell: bash
        working-directory: .
        run: false | true; echo piped > piped
`,
      "j",
    );
    expect(readFileSync(join(dir, "sub", "where"), "utf8").trim()).toEndWith("sub");
    expect(existsSync(join(dir, "sub", "custom"))).toBe(true);
    // bash with pipefail: the pipe failed, and the step with it.
    expect(existsSync(join(dir, "piped"))).toBe(false);
    expect(ended).toMatchObject({ result: "failure", code: 1 });
  });

  it("stop a step at its timeout-minutes, and run none after the job's", async () => {
    const ended = await runJob(
      `on: push
jobs:
  j:
    runs-on: x
    timeout-minutes: 0.002
    steps:
      - timeout-minutes: 0.001
        run: sleep 300
      - if: always()
        run: sleep 1
      - if: always()
        run: echo late > late
`,
      "j",
    );
    expect(ended.result).toBe("failure");
    expect(ended.err).toContain("stopped: its timeout-minutes passed");
    expect(ended.err).toContain("not run: the job's timeout-minutes passed");
    expect(existsSync(join(dir, "late"))).toBe(false);
  });

  it("stop an upload at its timeout-minutes too, though it is the last", async () => {
    for (let i = 0; i < 300; i++) mkdirSync(join(dir, "many", String(i)), { recursive: true });
    const ended = await runJob(
      `on: push
jobs:
  j:
    runs-on: x
    steps:
      - uses: actions/upload-artifact@v7
        timeout-minutes: 0.0000001
        with: { path: many }
`,
      "j",
      { files: join(dir, "files") },
    );
    expect(ended).toMatchObject({ result: "failure", code: 1 });
    expect(ended.err).toContain("step 1 of 1, actions/upload-artifact@v7: stopped: its timeout-minutes passed");
  });

  it("refuse what can't run here, by name: an action, a secret, sudo, a shell, a missing tool", async () => {
    const job = (step: string) =>
      `on: push\njobs:\n  j:\n    runs-on: x\n    steps:\n${step}\n      - if: always()\n        run: echo after > after\n`;
    const cases: [string, string][] = [
      ["      - uses: acme/unknown@v1", "Towerline doesn't run the action `acme/unknown@v1`"],
      ["      - uses: docker://alpine", "the Docker action"],
      ["      - run: echo ${{ secrets.TOKEN }}", "it uses the secret `TOKEN`"],
      ["      - run: sudo true", "it runs `sudo`"],
      ["      - shell: cmd\n        run: echo", "the shell `cmd`"],
    ];
    for (const [step, why] of cases) {
      const ended = await runJob(job(step), "j");
      expect(ended).toMatchObject({ result: "failure", code: 125 });
      expect(ended.err).toContain(why);
      expect(existsSync(join(dir, "after"))).toBe(true);
      rmSync(join(dir, "after"));
    }
    const missing = await runJob(job("      - uses: actions/setup-go@v5"), "j", {}, sys({ env: { PATH: "/nowhere" } }));
    expect(missing.err).toContain("it sets up `go`, which isn't installed here");
  });

  it("use the installed tool a setup action asks for, and say when its version isn't the one asked", async () => {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "node"), "#!/bin/sh\necho v20.11.0\n", { mode: 0o755 });
    const system = sys({ env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    const yaml = (version: string) =>
      `on: push\njobs:\n  j:\n    runs-on: x\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: ${version}\n`;
    expect((await runJob(yaml("20"), "j", {}, system)).err).toContain("uses the installed node 20.11.0\n");
    expect((await runJob(yaml("18"), "j", {}, system)).err).toContain(
      "uses the installed node 20.11.0, not 18 as asked",
    );
  });

  it("find a tool that an earlier step put in GITHUB_PATH, as the next steps do", async () => {
    const [old, own] = [join(dir, "old"), join(dir, "own")];
    for (const [bin, version] of [
      [old, "22.1.0"],
      [own, "24.2.0"],
    ] as const) {
      mkdirSync(bin);
      // Its version is said by another program of the same folder, as pnpm's is by node.
      writeFileSync(join(bin, "node"), "#!/bin/sh\nexec its-version\n", { mode: 0o755 });
      writeFileSync(join(bin, "its-version"), `#!/bin/sh\necho v${version}\n`, { mode: 0o755 });
    }
    const system = sys({ env: { ...process.env, PATH: `${old}:${process.env.PATH}` } });
    const setup = "      - uses: actions/setup-node@v4\n        with: { node-version: 24 }\n";
    const yaml = `on: push\njobs:\n  j:\n    runs-on: x\n    steps:\n${setup}      - run: echo "${own}" >> "$GITHUB_PATH"\n${setup}      - run: node > version\n`;
    const { err } = await runJob(yaml, "j", {}, system);
    expect(err).toContain("step 1 of 4, actions/setup-node@v4: uses the installed node 22.1.0, not 24 as asked\n");
    expect(err).toContain("step 3 of 4, actions/setup-node@v4: uses the installed node 24.2.0\n");
    expect(readFileSync(join(dir, "version"), "utf8")).toBe("v24.2.0\n");
  });

  it("look at a tool with the variables the next steps have: one may choose its version", async () => {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "go"), '#!/bin/sh\necho "go version go${GOTOOLCHAIN:-1.25.0}"\n', { mode: 0o755 });
    const system = sys({ env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    const setup = (more = "") => `      - uses: actions/setup-go@v7\n        with: { go-version: "1.25" }\n${more}`;
    const yaml = `on: push\njobs:\n  j:\n    runs-on: x\n    env: { GOTOOLCHAIN: 1.24.0 }\n    steps:\n${setup()}      - run: echo GOTOOLCHAIN=1.25.3 >> "$GITHUB_ENV"\n${setup("        env: { GOTOOLCHAIN: 1.20.0 }\n")}`;
    const { err } = await runJob(yaml, "j", {}, system);
    expect(err).toContain("step 1 of 3, actions/setup-go@v7: uses the installed go 1.24.0, not 1.25 as asked\n");
    expect(err).toContain("step 3 of 3, actions/setup-go@v7: uses the installed go 1.25.3\n");
  });

  it("look at what a tool says of its version alone, and only when it runs", async () => {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const program = (name: string, script: string) =>
      writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    program(
      "java",
      '[ "$1" = -version ] || exit 1\necho "Picked up JAVA_TOOL_OPTIONS: $JAVA_TOOL_OPTIONS" >&2; echo "openjdk version \\"21.0.5\\"" >&2',
    );
    program("cargo", 'echo "error: rustup 1.28 could not choose a version of cargo to run" >&2; exit 1');
    program("rustc", "echo rustc 1.92.0-nightly");
    // One that can't even start.
    writeFileSync(join(bin, "uv"), "#!/nowhere/python\n", { mode: 0o755 });
    const yaml = `on: push
jobs:
  j:
    runs-on: x
    env: { JAVA_TOOL_OPTIONS: -Dfile.encoding=UTF-8 }
    steps:
      - uses: actions/setup-java@v5
        with: { distribution: temurin, java-version: 21 }
      - uses: dtolnay/rust-toolchain@1.28
      - uses: astral-sh/setup-uv@v7
      - uses: acme/java@v1
      - uses: acme/rustc@v1
`;
    const system = sys({ env: { PATH: `${bin}:/usr/bin:/bin` } });
    const own = { "acme/java": { kind: "tool", tool: "java" }, "acme/rustc": { kind: "tool", tool: "rustc" } } as const;
    const { err } = await runJob(yaml, "j", {}, system, undefined, own);
    expect(err).toContain("actions/setup-java@v5: uses the installed java 21.0.5\n");
    expect(err).toContain("dtolnay/rust-toolchain@1.28: uses the installed cargo (1.28 is asked for)\n");
    expect(err).toContain("astral-sh/setup-uv@v7: uses the installed uv\n");
    // Whichever action sets it up, it is asked its version its own way.
    expect(err).toContain("acme/java@v1: uses the installed java 21.0.5\n");
    expect(err).toContain("acme/rustc@v1: uses the installed rustc 1.92.0-nightly\n");
    const { its, asked } = fakeInstaller();
    const { err: installs } = await runJob(yaml, "j", {}, system, its, own);
    expect(asked.map(([tool]) => tool)).toEqual(["cargo", "uv"]);
    expect(installs).toContain("installs cargo 1.28: the one here doesn't say its version\n");
  });

  it("say when the file that a step names has no version", async () => {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "node"), "#!/bin/sh\necho v22.1.0\n", { mode: 0o755 });
    writeFileSync(join(dir, "package.json"), "{}");
    const setup = (file: string) =>
      `      - uses: actions/setup-node@v4\n        with: { node-version-file: ${file} }\n`;
    const { err } = await runJob(
      `on: push\njobs:\n  j:\n    runs-on: x\n    steps:\n${setup(".nvmrc")}${setup("package.json")}`,
      "j",
      {},
      sys({ env: { PATH: `${bin}:/usr/bin:/bin` } }),
    );
    expect(err).toContain("step 1 of 2, actions/setup-node@v4: `.nvmrc` isn't here: any will do\n");
    expect(err).toContain("`package.json` says no version of node that Towerline can read: any will do\n");
    expect(err).toContain("uses the installed node 22.1.0\n");
  });

  it("stop a tool that is asked its version for longer than its step has", async () => {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "node"), "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
    const began = performance.now();
    const ended = await runJob(
      "on: push\njobs:\n  j:\n    runs-on: x\n    steps:\n      - uses: actions/setup-node@v4\n        timeout-minutes: 0.005\n",
      "j",
      {},
      sys({ env: { PATH: `${bin}:/usr/bin:/bin` } }),
    );
    expect(ended).toMatchObject({ result: "failure", code: 1 });
    expect(ended.err).toContain("actions/setup-node@v4: stopped: its timeout-minutes passed");
    expect(performance.now() - began).toBeLessThan(25_000);
  });

  it("install tools where the machine's script says, and never in a container", async () => {
    writeFileSync(
      join(dir, WORKFLOWS_DIR, "w.yml"),
      "on: push\njobs:\n  j:\n    runs-on: x\n    steps:\n      - uses: actions/setup-node@v4\n",
    );
    const file = join(dir, "spec.json");
    writeFileSync(file, JSON.stringify(spec("j")));
    const run = async (env: Record<string, string>) => {
      const { out, io } = said();
      const PATH = "/nowhere";
      const fetched = spyOn(globalThis, "fetch").mockResolvedValue(new Response("not mise"));
      try {
        const code = await steps([file], io, sys({ cwd: dir, env: { PATH, ...env } }));
        return { code, err: out.err, fetched: fetched.mock.calls.map(([url]) => String(url)) };
      } finally {
        fetched.mockRestore();
      }
    };
    const box = await run({ TOWERLINE_TOOLS: join(dir, "tools") });
    expect(box.err).toContain("installs node (any version): there is none here\n");
    expect(box.err).toMatch(/couldn't install node \(any version\): mise \S+ isn't the one Towerline knows/);
    expect(box.fetched).toEqual([expect.stringContaining("github.com/jdx/mise/releases/download/")]);
    expect(box.code).toBe(1);
    for (const env of [{}, { TOWERLINE_TOOLS: "" }, { TOWERLINE_TOOLS: "/tools", TOWERLINE_CONTAINER: "1" }]) {
      const none = await run(env);
      expect(none).toMatchObject({ code: 125, fetched: [] });
      expect(none.err).toContain("it sets up `node`, which isn't installed here");
    }
  });

  /** An installer that puts a tool saying the version asked for in a folder of its own, or can't. */
  function fakeInstaller(fails?: (signal: AbortSignal) => Promise<never>) {
    const asked: [string, string | undefined, Record<string, string>][] = [];
    const its: Pick<Installer, "has" | "lacks" | "install"> = {
      has: (tool) => tool !== "acme",
      lacks: (_tool, _asked, inputs) => (inputs.targets === undefined ? undefined : "maybe without its targets"),
      async install(tool, version, inputs, signal) {
        asked.push([tool, version, { ...inputs }]);
        if (fails !== undefined) return fails(signal);
        const bin = join(dir, `${tool}-${version}`);
        mkdirSync(bin);
        writeFileSync(join(bin, tool), `#!/bin/sh\necho ${version}.0.0\n`, { mode: 0o755 });
        return { paths: [bin], env: { ITS_HOME: bin } };
      },
    };
    return { its, asked };
  }

  it("install, on a machine that is theirs, a tool that isn't the version asked for, and only then", async () => {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "node"), "#!/bin/sh\necho v22.1.0\n", { mode: 0o755 });
    const system = sys({ env: { PATH: `${bin}:/usr/bin:/bin`, TOWERLINE_TOOLS: "/tools" } });
    const { its, asked } = fakeInstaller();
    const { err, code } = await runJob(
      `on: push
jobs:
  j:
    runs-on: x
    steps:
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - if: false
        uses: actions/setup-node@v4
        with: { node-version: 18 }
      - uses: actions/setup-node@v4
        with: { node-version: 24 }
      - uses: dtolnay/rust-toolchain@1.90
      - uses: actions/setup-node@v4
        with: { node-version: 24 }
      - run: echo "$(node) $(cargo) $ITS_HOME \${{ env.ITS_HOME }} \${TOWERLINE_TOOLS:-none}" > said
`,
      "j",
      {},
      system,
      its,
    );
    expect(code).toBe(0);
    expect(asked).toEqual([
      ["node", "24", { "node-version": "24" }],
      ["cargo", "1.90", { toolchain: "1.90" }],
    ]);
    expect(err).toContain("step 1 of 6, actions/setup-node@v4: uses the installed node 22.1.0\n");
    expect(err).toContain("step 3 of 6, actions/setup-node@v4: installs node 24: 22.1.0 is here\n");
    expect(err).toMatch(/step 3 of 6, actions\/setup-node@v4: installed node 24\.0\.0, in \d+ s\n/);
    expect(err).toContain("step 4 of 6, dtolnay/rust-toolchain@1.90: installs cargo 1.90: there is none here\n");
    expect(err).toContain("step 5 of 6, actions/setup-node@v4: uses the installed node 24.0.0\n");
    // What only looks like it can't be told, or has more to add, is installed.
    writeFileSync(join(bin, "cargo"), "#!/bin/sh\necho cargo 1.90.0\n", { mode: 0o755 });
    const more = `on: push\njobs:\n  j:\n    runs-on: x\n    steps:\n      - uses: actions/setup-node@v4\n        with: { node-version: lts/iron }\n      - uses: dtolnay/rust-toolchain@1.90\n      - uses: dtolnay/rust-toolchain@1.90\n        with: { targets: wasm32-unknown-unknown }\n`;
    const other = fakeInstaller();
    rmSync(join(dir, "cargo-1.90"), { recursive: true });
    expect((await runJob(more.replace("lts/iron", "iron"), "j", {}, system, other.its)).code).toBe(0);
    expect(other.asked.map(([tool, version]) => [tool, version])).toEqual([
      ["node", "iron"],
      ["cargo", "1.90"],
    ]);
    // Where nothing is installed, it is only said.
    expect((await runJob(more, "j", {}, system)).err).toContain(
      "uses the installed node 22.1.0 (lts/iron is asked for)\n",
    );
    const home = join(dir, "cargo-1.90");
    expect(readFileSync(join(dir, "said"), "utf8")).toBe(`24.0.0 1.90.0.0 ${home} ${home} none\n`);
  });

  it("install the pnpm asked for where the one there only hands over to it, on a machine that is theirs", async () => {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    // As pnpm 12 in a project that names another: it says that one's version, unless it is told not to hand over.
    const pnpm = `[ "$pnpm_config_manage_package_manager_versions" = false ] && echo 12.8.1 || echo 11.25.0`;
    writeFileSync(join(bin, "pnpm"), `#!/bin/sh\n${pnpm}\n`, { mode: 0o755 });
    const system = sys({ env: { PATH: `${bin}:/usr/bin:/bin` } });
    const yaml = `on: push\njobs:\n  j:\n    runs-on: x\n    steps:\n      - uses: pnpm/action-setup@v4\n        with: { version: 11.25.0 }\n`;
    const { its, asked } = fakeInstaller();
    const { err, code } = await runJob(yaml, "j", {}, system, its);
    expect([code, asked.map(([tool, version]) => [tool, version])]).toEqual([0, [["pnpm", "11.25.0"]]]);
    expect(err).toContain("installs pnpm 11.25.0: 12.8.1 is here\n");
    // On the user's own machine, it hands over, and nothing is installed.
    expect((await runJob(yaml, "j", {}, system)).err).toContain("uses the installed pnpm 11.25.0\n");
  });

  it("fail when a tool can't be installed, saying which and why", async () => {
    const system = sys({ env: { PATH: "/usr/bin:/bin" } });
    const yaml = (more = "") =>
      `on: push\njobs:\n  j:\n    runs-on: x\n    steps:\n      - uses: oven-sh/setup-bun@v2\n${more}      - run: echo > after\n`;
    const none = fakeInstaller(() => Promise.reject(new Error("404 (Not Found)")));
    const failed = await runJob(yaml(), "j", {}, system, none.its);
    expect(failed).toMatchObject({ result: "failure", code: 1 });
    expect(failed.err).toContain("couldn't install bun (any version): 404 (Not Found)\n");
    expect(existsSync(join(dir, "after"))).toBe(false);
    // pnpm's version is said without its checksum.
    writeFileSync(join(dir, "package.json"), JSON.stringify({ packageManager: "pnpm@11.2.0+sha512.abc" }));
    const pnpm = await runJob(
      yaml().replace("oven-sh/setup-bun@v2", "pnpm/action-setup@v4"),
      "j",
      {},
      system,
      none.its,
    );
    expect(pnpm.err).toContain("couldn't install pnpm 11.2.0: 404 (Not Found)\n");
    const slow = fakeInstaller(async (signal) => {
      await until(() => signal.aborted);
      throw new Error("killed");
    });
    const late = await runJob(yaml("        timeout-minutes: 0.002\n"), "j", {}, system, slow.its);
    expect(late).toMatchObject({ result: "failure", code: 1 });
    expect(late.err).toContain("oven-sh/setup-bun@v2: stopped: its timeout-minutes passed");
  });

  it("say an if or an expression that can't be read, and skip what its if leaves out", async () => {
    const ended = await runJob(
      `on: push
jobs:
  j:
    runs-on: x
    steps:
      - if: \${{ github.event_name == 'pull_request' }}
        run: echo no > no
      - if: nope.x
        run: echo
      - if: always()
        run: echo \${{ fromJSON('{') }}
`,
      "j",
    );
    expect(existsSync(join(dir, "no"))).toBe(false);
    expect(ended.err).toContain("its `if` can't be read");
    expect(ended.err).toContain("can't run here: `format(");
    expect(ended.code).toBe(1);
  });

  it("stop when canceled: the step running is signaled, none starts after it", async () => {
    let handler: ((signal: StopSignal) => void) | undefined;
    const system = sys({
      onSignal: (h) => {
        handler = h;
        return () => {};
      },
    });
    const running = runJob(
      `on: push
jobs:
  j:
    runs-on: x
    steps:
      - run: echo started > started; sleep 300
      - if: always()
        run: echo after > after
`,
      "j",
      {},
      system,
    );
    await until(() => existsSync(join(dir, "started")));
    handler?.("SIGTERM");
    const ended = await running;
    expect(ended).toMatchObject({ result: "cancelled", code: 143 });
    expect(existsSync(join(dir, "after"))).toBe(false);
    expect(ended.err).toContain("w/j: canceled (SIGTERM)");
  });

  it("say outputs that can't be read, and a job's env that can't", async () => {
    const outputs = await runJob(
      "on: push\njobs:\n  j:\n    runs-on: x\n    outputs:\n      o: ${{ fromJSON('{') }}\n    steps:\n      - run: echo\n",
      "j",
    );
    expect(outputs.err).toContain("its outputs can't be read");
    const env = await runJob(
      "on: push\njobs:\n  j:\n    runs-on: x\n    env:\n      A: ${{ fromJSON('{') }}\n    steps:\n      - run: echo\n",
      "j",
    );
    expect(env).toMatchObject({ result: "failure", code: 1 });
  });
});

describe("a step's files and shells", () => {
  it("reads NAME=value and NAME<<END … END", () => {
    expect(keyValues("a=1\nb=x=y\r\nc<<EOF\nl1\nl2\nEOF\nignored\nd=\n")).toEqual({
      a: "1",
      b: "x=y",
      c: "l1\nl2",
      d: "",
    });
  });

  it("runs a script as GitHub's shells do", () => {
    const file = join(dir, "s");
    expect(shellCommand(undefined, file, "echo", process.env.PATH)).toEqual(["bash", "-e", `${file}.sh`]);
    expect(shellCommand(undefined, file, "echo", "/nowhere")).toEqual(["sh", "-e", `${file}.sh`]);
    expect(shellCommand("bash", file, "x", undefined)).toEqual([
      "bash",
      "--noprofile",
      "--norc",
      "-eo",
      "pipefail",
      `${file}.sh`,
    ]);
    expect(shellCommand("python", file, "x", "/nowhere")).toEqual(["python3", `${file}.py`]);
    expect(shellCommand("pwsh", file, "x", undefined)).toEqual(["pwsh", "-command", `. '${file}.ps1'`]);
    expect(shellCommand("node {0}", file, "x", undefined)).toEqual(["node", `${file}.sh`]);
    expect(readFileSync(`${file}.sh`, "utf8")).toBe("x");
  });
});

describe("towerline steps", () => {
  it("runs the job its spec names, and writes how it ended", async () => {
    writeFileSync(
      join(dir, WORKFLOWS_DIR, "w.yml"),
      'on: push\njobs:\n  j:\n    runs-on: x\n    outputs:\n      o: ${{ steps.a.outputs.v }}\n    steps:\n      - id: a\n        run: echo v=1 >> "$GITHUB_OUTPUT"\n',
    );
    const file = join(dir, "spec.json");
    writeFileSync(file, JSON.stringify(spec("j")));
    const { out, io } = said();
    expect(await steps([file], io, sys())).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "result.json"), "utf8"))).toEqual({
      result: "success",
      outputs: { o: "1" },
    });
    expect(out.err).toContain("w/j: runs here");
  });

  it("runs it with its settings on the target that runs it (TOWERLINE_TARGET), and says that target to its steps", async () => {
    writeFileSync(
      join(dir, WORKFLOWS_DIR, "w.yml"),
      `on: push
jobs:
  t:
    runs-on: x
    steps:
      - name: Here only
        run: echo here >> ran
      - name: Root
        run: sudo true
      - run: echo "$TOWERLINE_TARGET \${{ env.TOWERLINE_TARGET }} $WHERE" >> ran
`,
    );
    writeFileSync(
      join(dir, ".towerline", "towerline.yml"),
      "jobs:\n  w/t:\n    targets: [local, github]\n    env: { WHERE: all }\n    on:\n      local: { skip: [Root] }\n      github: { skip: [Here only], env: { WHERE: github } }\n",
    );
    // A sudo of the test's own first on PATH: never the machine's.
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "sudo"), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
    const file = join(dir, "spec.json");
    writeFileSync(file, JSON.stringify(spec("t")));
    const { io } = said();
    // Here: its local settings (no sudo step), and `local` when no one says.
    expect(await steps([file], io, sys({ env: { ...env, TOWERLINE_TARGET: "" } }))).toBe(0);
    expect(readFileSync(join(dir, "ran"), "utf8")).toBe("here\nlocal local all\n");
    // On GitHub's machines: its settings there, and sudo allowed.
    rmSync(join(dir, "ran"));
    expect(await steps([file], io, sys({ env: { ...env, TOWERLINE_TARGET: "github" } }))).toBe(0);
    expect(readFileSync(join(dir, "ran"), "utf8")).toBe("github github github\n");
  });

  it("says what is wrong: its arguments, its spec, the settings, the job", async () => {
    const { out, io } = said();
    expect(await steps([], io, sys())).toBe(2);
    expect(await steps([join(dir, "missing.json")], io, sys())).toBe(2);
    writeFileSync(
      join(dir, WORKFLOWS_DIR, "w.yml"),
      "on: push\njobs:\n  j:\n    runs-on: x\n    steps: [{run: echo}]\n",
    );
    const file = join(dir, "spec.json");
    writeFileSync(file, JSON.stringify(spec("nope")));
    expect(await steps([file], io, sys())).toBe(2);
    writeFileSync(join(dir, ".towerline", "towerline.yml"), "nope: 1\n");
    expect(await steps([file], io, sys())).toBe(2);
    rmSync(join(dir, ".towerline", "towerline.yml"));
    writeFileSync(file, JSON.stringify(spec("j", { result: join(dir, "no", "such", "folder.json") })));
    expect(await steps([file], io, sys())).toBe(0);
    expect(out.err).toContain("usage: towerline steps");
    expect(out.err).toContain("no job `nope`");
    expect(out.err).toContain("unknown key `nope`");
    expect(out.err).toContain("can't say how it ended");
  });
});

describe("a command of the settings, on another of the user's machines", () => {
  const file = () => join(dir, "spec.json");
  const given = (command: string) => {
    writeFileSync(
      join(dir, ".towerline", "towerline.yml"),
      `jobs:
  checks/ok: { run: 'echo "$WHO $TOWERLINE $TOWERLINE_TARGET" > said', env: { WHO: me }, on: { here: { env: { WHO: no } } } }
  checks/bad: { run: 'exit 7' }
  checks/long: { run: 'echo > began; exec sleep 600' }
`,
    );
    writeFileSync(file(), JSON.stringify({ command, result: join(dir, "result.json") }));
  };
  const result = () => JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
  const there = (change: Partial<System> = {}) =>
    sys({ env: { ...process.env, TOWERLINE_TARGET: "machine" }, ...change });

  it("runs with its env there, and says how it ended", async () => {
    given("checks/ok");
    const { out, io } = said();
    expect(await steps([file()], io, there())).toBe(0);
    expect(readFileSync(join(dir, "said"), "utf8")).toBe("me 1 machine\n");
    expect(result()).toEqual({ result: "success", outputs: {} });
    expect(out.err).toMatch(/^towerline: checks\/ok: runs here, on (macOS|Linux) /);
    given("checks/bad");
    expect(await steps([file()], io, there())).toBe(7);
    expect(result()).toEqual({ result: "failure", outputs: {} });
  });

  it("is stopped when its job is, and is never one the commit's settings don't have", async () => {
    given("checks/long");
    const { out, io } = said();
    let stop: (signal: StopSignal) => void = () => {};
    const ran = steps([file()], io, there({ onSignal: (handler) => ((stop = handler), () => {}) }));
    while (!existsSync(join(dir, "began"))) await Bun.sleep(5);
    stop("SIGTERM");
    expect(await ran).toBe(143);
    expect(result().result).toBe("cancelled");
    given("checks/gone");
    expect(await steps([file()], io, there())).toBe(2);
    expect(out.err).toContain("no command `checks/gone` in the project's settings");
  });
});
