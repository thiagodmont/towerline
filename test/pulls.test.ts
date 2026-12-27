import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, startAgent } from "../src/agent.ts";
import { cli } from "../src/cli.ts";
import { fromOutside, planPull, summaryOf } from "../src/pulls.ts";
import { MIN_FREE_BYTES } from "../src/run.ts";
import { realSystem, type System } from "../src/system.ts";
import { WORKFLOWS_DIR } from "../src/workflows.ts";

const main = join(import.meta.dir, "..", "src", "main.ts");
let home: string;
let repo: string;
let agent: Agent | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "tl-home-"));
  repo = mkdtempSync(join(tmpdir(), "tl-repo-"));
  mkdirSync(join(repo, ".git"));
  mkdirSync(join(repo, WORKFLOWS_DIR), { recursive: true });
});
afterEach(async () => {
  await agent?.stop();
  agent = undefined;
  rmSync(home, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

/** This process's environment, without what a run on GitHub (CI) gives its steps: each test says its own. */
const outsideGitHub = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^GITHUB_(EVENT_PATH|OUTPUT|STEP_SUMMARY|ACTIONS)$/.test(name)),
);

function machine(change: Partial<System> = {}, env: Record<string, string> = {}): System {
  return {
    ...realSystem(),
    env: { ...outsideGitHub, TOWERLINE_HOME: home, TOWERLINE_JOB: "", TOWERLINE_NOTIFY: "0", ...env },
    cwd: repo,
    self: [process.execPath, main],
    freeBytes: () => MIN_FREE_BYTES * 10,
    onSignal: () => () => {},
    ...change,
  };
}

async function towerline(sys: System, ...args: string[]) {
  const said = { out: "", err: "" };
  const code = await cli(args, { out: (t) => (said.out += t), err: (t) => (said.err += t) }, sys);
  return { code, ...said };
}

const fork = {
  pull_request: {
    user: { type: "User" },
    head: { repo: { full_name: "someone/web" } },
    base: { repo: { full_name: "acme/web" } },
  },
};
const own = {
  pull_request: {
    user: { type: "User" },
    head: { repo: { full_name: "acme/web" } },
    base: { repo: { full_name: "acme/web" } },
  },
};

/** Writes GitHub's event, and says where it is. */
function event(said: unknown): string {
  const path = join(repo, "event.json");
  writeFileSync(path, JSON.stringify(said));
  return path;
}

const CI = `on: push
jobs:
  changes:
    runs-on: ubuntu-latest
    outputs:
      code: \${{ steps.c.outputs.code }}
    steps:
      - id: c
        run: echo "code=yes" >> "$GITHUB_OUTPUT"
  test:
    needs: changes
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: echo "$TOWERLINE_TARGET \${TOWERLINE_HERE-unset} \${{ needs.changes.outputs.code }} $WHERE" > ran-test
  mac:
    runs-on: macos-latest
    steps:
      - uses: oven-sh/setup-bun@v2
      - run: echo mac > ran-mac
  local-only:
    runs-on: ubuntu-latest
    steps:
      - run: echo
  after-local:
    needs: local-only
    runs-on: ubuntu-latest
    steps:
      - run: echo
  win:
    strategy:
      matrix:
        os: [ubuntu-latest, windows-latest]
    runs-on: \${{ matrix.os }}
    steps:
      - run: echo "\${{ matrix.os }}" > ran-win
  windows-only:
    runs-on: windows-latest
    steps:
      - run: echo
  db:
    runs-on: ubuntu-latest
    services:
      pg:
        image: postgres
    steps:
      - run: echo
`;

const SETTINGS = `defaults: { targets: [local, github] }
jobs:
  ci/local-only: { targets: [local] }
  ci/test: { on: { github: { env: { WHERE: there } } } }
  checks/lint: { run: "true" }
`;

function project(settings = SETTINGS, ci = CI): void {
  writeFileSync(join(repo, WORKFLOWS_DIR, "ci.yml"), ci);
  writeFileSync(join(repo, ".towerline", "towerline.yml"), settings);
}

describe("a pull request's origin", () => {
  it("is outside for a fork's or a bot's, inside for the repository's own", () => {
    expect(fromOutside(fork)).toEqual({ outside: true, who: "a fork's" });
    expect(fromOutside(own)).toEqual({ outside: false, who: "the repository's own" });
    expect(
      fromOutside({ pull_request: { ...own.pull_request, user: { type: "Bot", login: "dependabot[bot]" } } }),
    ).toEqual({ outside: true, who: "a bot's (dependabot[bot])" });
    // A fork deleted since: no head repository.
    expect(fromOutside({ pull_request: { ...fork.pull_request, head: { repo: null } } })).toMatchObject({
      outside: true,
    });
    expect(fromOutside({ push: {} })).toBe("the event isn't a pull request's");
    expect(fromOutside(null)).toBe("the event isn't a pull request's");
  });
});

describe("a pull request's plan", () => {
  it("runs the jobs that have github, on each system's machine, with their tools; says the rest as not run", async () => {
    project();
    const plan = await planPull(repo, machine(), fork);
    if (typeof plan === "string") throw new Error(plan);
    expect(plan.runs).toBe(true);
    expect(plan.jobs).toEqual({ linux: ["ci/changes", "ci/test", "ci/win"], macos: ["ci/mac"] });
    expect(plan.cells).toEqual([
      { id: "linux", system: "linux", "runs-on": "ubuntu-latest", tools: { node: { version: "22" } } },
      { id: "macos", system: "macos", "runs-on": "macos-latest", tools: { bun: {} } },
    ]);
    // Only its system's entries run on a machine.
    expect(plan.entries.linux?.["ci/win"]).toEqual(['[["os","ubuntu-latest"]]']);
    expect(plan.notRun).toEqual([
      { job: "ci/local-only", why: "its targets (local) don't have `github`, and it doesn't say `outside: true`" },
      { job: "ci/after-local", why: "it needs ci/local-only, which isn't run" },
      { job: "ci/win (its Windows entries)", why: "Towerline has no Windows build" },
      { job: "ci/windows-only (its Windows entries)", why: "Towerline has no Windows build" },
      { job: "ci/db", why: expect.stringContaining("services") },
      { job: "checks/lint", why: "a one-command job runs only where its run is" },
    ]);
    const summary = summaryOf(plan);
    expect(summary).toContain("- **linux** (ubuntu-latest): `ci/changes`, `ci/test`, `ci/win (ubuntu-latest)`");
    expect(plan.names.linux?.["ci/win"]).toEqual([" (ubuntu-latest)"]);
    expect(summary).toContain("Not run here (never passed for it):");
    expect(summary).toContain("- `ci/local-only`: its targets (local) don't have `github`");
  });

  it("plans the same whatever labels its jobs have: no one labels GitHub's machines", async () => {
    project();
    const plain = await planPull(repo, machine(), fork);
    const labelled = SETTINGS.replace("[local, github] }", "[local, github], labels: [db] }").replace(
      "{ on:",
      "{ labels: [chrome], on:",
    );
    expect(labelled.match(/labels/g)).toHaveLength(2);
    project(labelled);
    expect(await planPull(repo, machine(), fork)).toEqual(plain);
  });

  it("gives each version of a tool its jobs ask a machine of its own: never one version for all", async () => {
    project(
      "defaults: { targets: [github] }\n",
      `on: push
jobs:
  base:
    runs-on: ubuntu-latest
    steps:
      - run: echo
  test:
    needs: base
    strategy:
      matrix:
        zeta: [x]
        node: [20, 22]
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: \${{ matrix.node }}
      - uses: pnpm/action-setup@v4
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: 22
`,
    );
    const plan = await planPull(repo, machine(), fork);
    if (typeof plan === "string") throw new Error(plan);
    expect(plan.cells).toEqual([
      { id: "linux", system: "linux", "runs-on": "ubuntu-latest", tools: { node: { version: "20" }, pnpm: {} } },
      { id: "linux-2", system: "linux", "runs-on": "ubuntu-latest", tools: { node: { version: "22" }, pnpm: {} } },
    ]);
    expect(plan.jobs).toEqual({ linux: ["ci/base", "ci/test"], "linux-2": ["ci/test", "ci/lint"] });
    expect(plan.entries).toEqual({
      linux: { "ci/base": ["[]"], "ci/test": ['[["node",20],["zeta","x"]]'] },
      "linux-2": { "ci/test": ['[["node",22],["zeta","x"]]'], "ci/lint": ["[]"] },
    });
    // Named as GitHub names them: the matrix's own order.
    expect(summaryOf(plan)).toContain("- **linux-2** (ubuntu-latest): `ci/test (x, 22)`, `ci/lint`");
  });

  it("gives a machine the Rust targets and components of all its jobs, and those of the jobs they need", async () => {
    const rust = (id: string, toolchain: string, inputs: string, needs = "") => `  ${id}:
    runs-on: ubuntu-latest${needs === "" ? "" : `\n    needs: ${needs}`}
    steps:
      - uses: dtolnay/rust-toolchain@${toolchain}
        with: { ${inputs} }
`;
    project(
      "defaults: { targets: [github] }\n",
      `on: push\njobs:\n${
        rust("lint", "stable", "components: clippy") +
        rust("wasm", "stable", "targets: wasm32-unknown-unknown") +
        rust("miri", "nightly", "components: miri") +
        rust("after", "nightly", "components: rust-src", "miri")
      }`,
    );
    const plan = await planPull(repo, machine(), fork);
    if (typeof plan === "string") throw new Error(plan);
    expect(plan.jobs).toEqual({ linux: ["ci/lint", "ci/wasm"], "linux-2": ["ci/miri", "ci/after"] });
    expect(plan.cells.map((c) => c.tools)).toEqual([
      { cargo: { toolchain: "stable", targets: "wasm32-unknown-unknown", components: "clippy" } },
      { cargo: { toolchain: "nightly", components: "miri,rust-src" } },
    ]);
  });

  it("doesn't run a job that needs one whose entries run on several machines: it can't wait for them all", async () => {
    project(
      "defaults: { targets: [github] }\n",
      `on: push
jobs:
  build:
    strategy:
      matrix:
        node: [20, 22]
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: \${{ matrix.node }}
  test:
    needs: build
    runs-on: ubuntu-latest
    steps:
      - run: echo
  report:
    needs: test
    runs-on: ubuntu-latest
    steps:
      - run: echo
  docs:
    needs: build
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: 18
`,
    );
    const plan = await planPull(repo, machine(), fork);
    if (typeof plan === "string") throw new Error(plan);
    expect(plan.jobs).toEqual({ linux: ["ci/build"], "linux-2": ["ci/build"] });
    expect(plan.notRun).toEqual([
      { job: "ci/test", why: "it needs every entry of ci/build, which run on several machines" },
      { job: "ci/report", why: "it needs every entry of ci/build, which run on several machines" },
      { job: "ci/docs", why: "it needs every entry of ci/build, which run on several machines" },
    ]);
    // The machine it alone had goes too.
    expect(plan.cells.map((c) => c.id)).toEqual(["linux", "linux-2"]);
  });

  it("leaves the repository's own pull requests to their pushes, unless the settings say all", async () => {
    project();
    const plan = await planPull(repo, machine(), own);
    if (typeof plan === "string") throw new Error(plan);
    expect([plan.runs, plan.cells]).toEqual([false, []]);
    expect(plan.why).toContain("its pushes run its jobs");
    expect(summaryOf(plan)).toContain("Its jobs don't run here: the repository's own");
    project(`pull_requests: all\n${SETTINGS}`);
    expect(await planPull(repo, machine(), own)).toMatchObject({
      runs: true,
      why: "the repository's own pull request",
    });
  });

  it("runs what the settings say of outside pull requests, whatever the targets; the repository's own go by those", async () => {
    const jobs = `jobs:
  a: { runs-on: ubuntu-latest, steps: [{ run: echo }] }
  b: { runs-on: ubuntu-latest, steps: [{ run: echo }] }
  c: { runs-on: ubuntu-latest, needs: b, steps: [{ run: echo }] }
  d: { runs-on: ubuntu-latest, steps: [{ run: echo }] }
`;
    const settings = `pull_requests: all
defaults: { targets: [local], outside: true }
jobs:
  ci/b: { outside: false }
  ci/d: { targets: [github, local], outside: false }
  checks/lint: { run: "true" }
`;
    project(settings, `on: push\n${jobs}`);
    const outside = await planPull(repo, machine(), fork);
    if (typeof outside === "string") throw new Error(outside);
    expect(outside.jobs).toEqual({ linux: ["ci/a"] });
    expect(outside.notRun).toEqual([
      { job: "ci/b", why: "its settings leave outside pull requests out (`outside: false`)" },
      { job: "ci/c", why: "it needs ci/b, which isn't run" },
      { job: "ci/d", why: "its settings leave outside pull requests out (`outside: false`)" },
      { job: "checks/lint", why: "a one-command job runs only where its run is" },
    ]);
    const inside = await planPull(repo, machine(), own);
    if (typeof inside === "string") throw new Error(inside);
    expect(inside.jobs).toEqual({ linux: ["ci/d"] });
    expect(inside.notRun[0]).toEqual({ job: "ci/a", why: "its targets (local) don't have `github`" });
  });

  it("says what is wrong instead: its settings, its workflows, the event", async () => {
    project("dispatcher: ../x.yml\n");
    expect(await planPull(repo, machine(), fork)).toContain("`dispatcher` is a file's name in .github/workflows");
    project("pull_requests: some\n");
    expect(await planPull(repo, machine(), fork)).toContain(
      "`pull_requests` is `forks` (from forks and bots) or `all`",
    );
    project("jobs: { ci/nope: {} }\n");
    expect(await planPull(repo, machine(), fork)).toContain("ci/nope");
    project();
    expect(await planPull(repo, machine(), { push: {} })).toBe("the event isn't a pull request's");
    // A matrix read from a job it needs: known there only, so its runs-on names no system here, Linux's.
    project(
      "defaults: { targets: [local, github] }\n",
      `on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    outputs:\n      list: x\n    steps:\n      - run: echo\n  b:\n    needs: a\n    strategy:\n      matrix:\n        n: \${{ fromJSON(needs.a.outputs.list) }}\n    runs-on: \${{ matrix.n }}\n    steps:\n      - run: echo\n  c:\n    runs-on: \${{ fromJSON('nope') }}\n    steps:\n      - run: echo\n`,
    );
    const plan = await planPull(repo, machine(), fork);
    expect(typeof plan === "string" ? plan : plan.jobs).toEqual({ linux: ["ci/a", "ci/b", "ci/c"] });
  });
});

describe("towerline pull-request", () => {
  it("plans: the cells in GITHUB_OUTPUT, the rest in the run's summary", async () => {
    project();
    const output = join(repo, "output");
    const summary = join(repo, "summary");
    const sys = machine({}, { GITHUB_EVENT_PATH: event(fork), GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary });
    const planned = await towerline(sys, "pull-request", "plan", "--json");
    expect(planned.code).toBe(0);
    expect(JSON.parse(planned.out).jobs.macos).toEqual(["ci/mac"]);
    const cells = JSON.parse(readFileSync(output, "utf8").replace(/^cells=/, ""));
    expect(cells.map((c: { "runs-on": string }) => c["runs-on"])).toEqual(["ubuntu-latest", "macos-latest"]);
    expect(readFileSync(summary, "utf8")).toContain("## Towerline");
    // As text, and without GitHub's files.
    const text = await towerline(machine({}, { GITHUB_EVENT_PATH: event(fork) }), "pull-request", "plan");
    expect(text.out).toContain("**macos** (macos-latest): `ci/mac`");
    expect(text.out).not.toContain("::warning::");
    // On GitHub, each job not run is a warning on the pull request.
    const there = machine({}, { GITHUB_EVENT_PATH: event(fork), GITHUB_ACTIONS: "true" });
    expect((await towerline(there, "pull-request", "plan")).out).toContain(
      "::warning::ci/local-only: not run on this pull request: its targets (local) don't have `github`",
    );
  });

  it("says how it's used, and what it can't read", async () => {
    project();
    expect((await towerline(machine(), "pull-request")).err).toContain("usage: towerline pull-request plan [--json]");
    expect((await towerline(machine(), "pull-request", "run", "--json")).code).toBe(2);
    expect((await towerline(machine(), "pull-request", "run", "--cell")).code).toBe(2);
    expect((await towerline(machine(), "pull-request", "plan", "--json", "x")).code).toBe(2);
    expect((await towerline(machine(), "pull-request", "plan")).err).toContain("no GITHUB_EVENT_PATH");
    const missing = machine({}, { GITHUB_EVENT_PATH: join(repo, "none.json") });
    expect((await towerline(missing, "pull-request", "plan")).err).toContain("can't be read");
    const outside = mkdtempSync(join(tmpdir(), "tl-no-repo-"));
    try {
      expect((await towerline(machine({ cwd: outside }), "pull-request", "plan")).err).toContain("no git repository");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
    const wrong = machine({}, { GITHUB_EVENT_PATH: event({ push: {} }) });
    expect(await towerline(wrong, "pull-request", "plan")).toMatchObject({
      code: 2,
      err: expect.stringContaining("isn't a pull request's"),
    });
  });

  it("runs this system's jobs, after those they need, as GitHub's machine to them", async () => {
    const upload = "      - uses: actions/upload-artifact@v7\n        with: { path: ran-test }\n";
    // No one labels GitHub's machine: what a job needs of its project's own machines is nothing to it.
    const labelled = SETTINGS.replace("[local, github] }", "[local, github], labels: [db] }");
    project(labelled, CI.replace("> ran-test\n", `> ran-test\n${upload}`));
    agent = startAgent({ dir: home });
    const sys = machine({ platform: "linux" }, { GITHUB_EVENT_PATH: event(fork) });
    const ran = await towerline(sys, "pull-request", "run");
    expect(ran.code).toBe(0);
    // Kept there, its files would be gone with that machine: none are, and none are said to be.
    expect(existsSync(join(home, "files"))).toBe(false);
    expect(ran.err).toContain("ci/local-only: not run here: its targets (local) don't have `github`");
    // Told it runs on GitHub's machine, with the settings there.
    // The target, never what this machine is to Towerline: a Towerline the job runs (its own tests) is local.
    expect(readFileSync(join(repo, "ran-test"), "utf8")).toBe("github unset yes there\n");
    expect(readFileSync(join(repo, "ran-win"), "utf8")).toBe("ubuntu-latest\n");
    expect(
      agent.queue
        .list()
        .map((j) => j.name)
        .sort(),
    ).toEqual(["ci/changes", "ci/test", "ci/win (ubuntu-latest)"]);
  });

  it("runs a job of the user's machines that says `outside`, with its settings for GitHub's; their own runs stay here", async () => {
    project(
      `defaults: { targets: [local], outside: true }
jobs:
  ci/test: { on: { github: { env: { WHERE: there } } } }
`,
    );
    agent = startAgent({ dir: home });
    const sys = machine({ platform: "linux" }, { GITHUB_EVENT_PATH: event(fork) });
    expect((await towerline(sys, "pull-request", "run")).code).toBe(0);
    expect(readFileSync(join(repo, "ran-test"), "utf8")).toBe("github unset yes there\n");
    // A run of the project's own: `github` isn't one of its targets, wherever outside pull requests run it.
    expect((await towerline(machine(), "run", "--job", "ci/test")).code).toBe(0);
    expect(readFileSync(join(repo, "ran-test"), "utf8")).toBe("local unset yes \n");
    expect([...new Set(agent.queue.list().flatMap((j) => j.targets))]).toEqual(["local"]);
  });

  it("goes by the steps that run there: one left out on the user's machines keeps a job from it, or the other way", async () => {
    const job = (id: string) => `  ${id}:
    runs-on: ubuntu-latest
    steps:
      - run: echo ran > ran-${id}
      - name: upload
        run: echo "\${{ secrets.KEY }}" > upload-${id}
`;
    project(
      `defaults: { targets: [local], outside: true }
jobs:
  ci/here: { on: { local: { skip: [upload] } } }
  ci/there: { on: { github: { skip: [upload] } } }
`,
      `on: push\njobs:\n${job("here")}${job("there")}`,
    );
    const plan = await planPull(repo, machine(), fork);
    if (typeof plan === "string") throw new Error(plan);
    expect(plan.jobs).toEqual({ linux: ["ci/there"] });
    expect(plan.notRun).toEqual([{ job: "ci/here", why: "the secret `KEY`" }]);
    agent = startAgent({ dir: home });
    const sys = machine({ platform: "linux" }, { GITHUB_EVENT_PATH: event(fork) });
    expect((await towerline(sys, "pull-request", "run")).code).toBe(0);
    expect(["ran-there", "upload-there", "ran-here"].map((file) => existsSync(join(repo, file)))).toEqual([
      true,
      false,
      false,
    ]);
  });

  it("runs nothing for the repository's own pull request, or on a system none of its jobs is for", async () => {
    project();
    const own_ = await towerline(machine({}, { GITHUB_EVENT_PATH: event(own) }), "pull-request", "run");
    expect(own_).toMatchObject({ code: 0, err: expect.stringContaining("its jobs don't run here") });
    project(SETTINGS, CI.replace(/ubuntu-latest/g, "macos-latest"));
    const none = await towerline(
      machine({ platform: "linux" }, { GITHUB_EVENT_PATH: event(fork) }),
      "pull-request",
      "run",
    );
    expect(none).toMatchObject({ code: 0, err: expect.stringContaining("no job of it runs on linux") });
    const other = await towerline(
      machine({ platform: "win32" }, { GITHUB_EVENT_PATH: event(fork) }),
      "pull-request",
      "run",
    );
    expect(other).toMatchObject({ code: 0, err: expect.stringContaining("no job of it runs on win32") });
  });

  it("runs only its machine's entries, sees the pull request's event, and takes any weight", async () => {
    project(
      // A target GitHub's machine doesn't have (`instabox`) beside `github` changes nothing there.
      "defaults: { targets: [github, instabox] }\njobs:\n  ci/test: { weight: 2 }\n",
      `on: push
jobs:
  test:
    strategy:
      matrix:
        node: [20, 22]
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: \${{ matrix.node }}
      - run: echo "\${{ github.event_name }} \${{ github.head_ref }} \${{ github.event.pull_request.number }}" > "ran-\${{ matrix.node }}"
`,
    );
    agent = startAgent({ dir: home });
    const pr = {
      pull_request: { ...fork.pull_request, number: 7, head: { ...fork.pull_request.head, ref: "feature" } },
    };
    const sys = machine({ platform: "linux" }, { GITHUB_EVENT_PATH: event(pr) });
    const ran = await towerline(sys, "pull-request", "run", "--cell", "linux-2");
    expect(ran.code).toBe(0);
    expect(readFileSync(join(repo, "ran-22"), "utf8")).toBe("pull_request feature 7\n");
    expect(ran.err).not.toContain("ci/test (20)");
    expect(existsSync(join(repo, "ran-20"))).toBe(false);
    // A machine the plan has none of runs nothing.
    const none = await towerline(sys, "pull-request", "run", "--cell", "linux-9");
    expect(none).toMatchObject({ code: 0, err: expect.stringContaining("no job of it runs on linux-9 (linux)") });
  });

  it("exits with the first failure's code", async () => {
    project(SETTINGS, CI.replace('echo "code=yes" >> "$GITHUB_OUTPUT"', "exit 3"));
    agent = startAgent({ dir: home });
    const ran = await towerline(
      machine({ platform: "linux" }, { GITHUB_EVENT_PATH: event(fork) }),
      "pull-request",
      "run",
    );
    expect(ran.code).toBe(3);
  });
});
