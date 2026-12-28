import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mirrorCommits } from "../src/boxes.ts";
import { gitWith } from "../src/checkout.ts";
import type { SaidEnd } from "../src/machine.ts";
import { MAX_LOCKS } from "../src/model.ts";
import {
  type AskedJob,
  arePlain,
  bringCommit,
  isPlain,
  type OwnWork,
  ownSide,
  parseAsked,
  recipeOf,
  type ThisMachine,
  type ToldRepository,
} from "../src/ownjob.ts";
import { Queue } from "../src/queue.ts";
import { Store } from "../src/store.ts";
import { Refusal, Worker, type WorkerOptions } from "../src/worker.ts";

/*
 * A machine that is given a job by a standby (docs/plan/standby-machines.md › What the machine checks). `host` is the code host's
 * repository, which only its user can push to; what the standby says is each test's to make up.
 */

const MAIN = join(import.meta.dir, "..", "src", "main.ts");
const REPO = "https://github.com/acme/web.git";

const SETTINGS = `
jobs:
  ci/check: { weight: 2 }
  ci/cloud: { targets: [instabox] }
  ci/here: { targets: [here] }
  ci/boxed: { container: "node:24" }
  ci/labelled: { labels: [gpu, prod-net] }
  ci/stays: { run: "./deploy.sh" }
  ci/has: { run: "./deploy.sh", labels: [gpu] }
  ci/deploys: { on: { here: { skip: [deploy] } } }
  ci/lint: { run: "echo linted", targets: [machine], runs-on: linux }
sets:
  all: [ci/test, ci/cloud, ci/here, ci/boxed, ci/lint, ci/labelled, ci/stays, ci/has, ci/deploys, ci/served]
  deploys: [site/deploy]
watch: { main: all, "release/*": deploys, "wip/*": false }
`;
const CI = `
name: CI
on: { push: {}, workflow_dispatch: { inputs: { level: { default: low } } } }
jobs:
  check:
    runs-on: ubuntu-latest
    outputs: { shards: "\${{ steps.a.outputs.shards }}", said: "\${{ steps.a.outputs.said }}" }
    steps: [{ id: a, run: 'echo "shards=[1,2]" >> "$GITHUB_OUTPUT"' }]
  test:
    needs: check
    if: github.ref_name == 'main' && success()
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix: { shard: "\${{ fromJSON(needs.check.outputs.shards) }}", os: [linux] }
    steps: [{ run: 'echo "shard \${{ matrix.shard }} of \${{ github.sha }}, \${{ inputs.level }}, \${{ needs.check.outputs.said }}"' }]
  cloud: { runs-on: ubuntu-latest, steps: [{ run: "true" }] }
  here: { runs-on: ubuntu-latest, steps: [{ run: "true" }] }
  boxed: { runs-on: ubuntu-latest, steps: [{ run: "true" }] }
  labelled: { runs-on: ubuntu-latest, steps: [{ run: "true" }] }
  deploys:
    runs-on: ubuntu-latest
    steps: [{ run: "true" }, { name: deploy, run: "deploy \${{ secrets.KEY }}" }]
  served: { runs-on: ubuntu-latest, services: { db: { image: postgres } }, steps: [{ run: "true" }] }
  person: { runs-on: ubuntu-latest, steps: [{ run: "true" }] }
`;
const SITE = `
on: workflow_dispatch
jobs:
  deploy: { runs-on: ubuntu-latest, steps: [{ run: "true" }] }
`;

let root: string;
let host: string;
let head: string;
const env = {
  ...process.env,
  GIT_AUTHOR_NAME: "a",
  GIT_AUTHOR_EMAIL: "a@b.c",
  GIT_COMMITTER_NAME: "a",
  GIT_COMMITTER_EMAIL: "a@b.c",
};

const git = (...args: string[]): string => {
  const { exitCode, stdout, stderr } = Bun.spawnSync(["git", ...args], { cwd: host, env });
  if (exitCode !== 0) throw new Error(stderr.toString());
  return stdout.toString().trim();
};
const commit = (files: Record<string, string>, message = "one") => {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(host, file)), { recursive: true });
    writeFileSync(join(host, file), text);
  }
  git("add", "-A");
  git("commit", "-q", "--allow-empty", "-m", message);
  return git("rev-parse", "HEAD");
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tl-ownjob-"));
  host = join(root, "host");
  mkdirSync(host);
  git("init", "-q", "-b", "main");
  head = commit({
    ".towerline/towerline.yml": SETTINGS,
    ".towerline/workflows/ci.yml": CI,
    ".towerline/workflows/site.yml": SITE,
  });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const needs = (outputs: Record<string, string> = { shards: "[1,2]", said: "fine" }) => ({
  check: { result: "success" as const, outputs },
});
const asked = (more: Partial<AskedJob> = {}): AskedJob => ({
  ...{ id: "j1", name: "ci/test (2, linux)", weight: 1, commit: head, branch: "main", repo: REPO, needs: needs() },
  ...more,
});
/** A Linux machine with one label. */
const phone: ThisMachine = { system: "linux", arch: "arm64", labels: ["gpu"] };
const recipe = (more: Partial<AskedJob> = {}, here: Partial<ThisMachine> = {}) =>
  recipeOf(asked(more), host, { env, here: () => ({ ...phone, ...here }) });
/** Why a job isn't run here. */
const refusal = async (what: Promise<unknown>) => {
  const error = await what.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(error).toBeInstanceOf(Refusal);
  return (error as Refusal).message;
};

describe("what a standby says of a job", () => {
  it("is which one it is and how those that it needs ended: all else that it says is left out", () => {
    const said = {
      ...asked(),
      ...{
        project: "evil",
        spec: { file: "../evil.yml", command: "evil" },
        container: { image: "evil" },
        github: { sha: "0" },
      },
      ...{ entry: { shard: "$(evil)" }, inputs: { level: "$(evil)" }, strategy: {} },
    };
    expect(parseAsked(said)).toEqual(asked());
    // Of each that it needs too: a script may have all that is said of them.
    const more = { check: { ...needs().check, x: "$(evil)", outcome: "$(evil)" } };
    expect(parseAsked({ ...asked(), needs: more })).toEqual(asked());
    expect(parseAsked({ ...asked(), locks: ["db", "db", "sim"] })).toEqual(asked({ locks: ["db", "sim"] }));
  });

  it("is refused when it isn't that", () => {
    for (const [wrong, why] of [
      [null, "an object"],
      [[], "an object"],
      [{ id: "../j1" }, "`id`"],
      // On a Mac's disk, the folder of `j1` too.
      [{ id: "J1" }, "`id`"],
      [{ name: "-x" }, "`name`"],
      [{ name: "ci/check\u001b[2J" }, "`name`"],
      [{ weight: 1.5 }, "`weight`"],
      [{ weight: -1 }, "`weight`"],
      [{ commit: "main" }, "`commit`"],
      [{ commit: undefined }, "`commit`"],
      [{ branch: "--upload-pack=evil" }, "`branch`"],
      [{ branch: "a b\n" }, "`branch`"],
      [{ repo: 1 }, "`repo`"],
      [{ needs: undefined }, "`needs`"],
      [{ needs: { check: { result: "fine", outputs: {} } } }, "`needs`"],
      [{ needs: { check: { result: "success", outputs: { a: 1 } } } }, "`needs`"],
      [{ needs: { check: { result: "success" } } }, "`needs`"],
      [{ locks: "db" }, "`locks`"],
      [{ locks: ["a\u001b[2J"] }, "`locks`"],
      [{ locks: [1] }, "`locks`"],
      [{ locks: Array.from({ length: MAX_LOCKS + 1 }, (_, i) => `l${i}`) }, "`locks`"],
    ] as [object | null, string][])
      expect(parseAsked(wrong === null || Array.isArray(wrong) ? wrong : { ...asked(), ...wrong })).toContain(why);
  });

  it("is believed of what another job gave only when that is one word", () => {
    for (const text of [
      ...[
        "",
        "true",
        "10",
        "1.2.3-rc.1+b",
        "src/a.ts",
        "a,b",
        "src/a.ts,.b/c,,d",
        ",",
        "é_ü",
        "0a3f-b",
        ".github/x",
        "a..b",
        "a/-x",
      ],
      ...["[]", '["a","b"]', '["a","b/c",""]', "[1,10.5,true,null]", "[[1,2],[3]]"],
    ])
      expect([text, isPlain(text)]).toEqual([text, true]);
    for (const text of [
      ...[
        "$(evil)",
        "`evil`",
        "a;evil",
        "a|evil",
        "a&evil",
        "a>b",
        "<a",
        "a\nevil",
        "a\revil",
        "a\tb",
        "'a'",
        "a\\",
        "f(x)",
      ],
      // Another word, beside it or beside the next one of the script's: `tool ` and `o x` with a `-` between them are an option.
      ...["a b", " ", " a", "tool ", '["a b"]', ' ["a"]', '["a"] ', '["a" ]', '["a", "b"]', "[1, 2]", "\u00a0"],
      // An option, also as two outputs do together.
      ...["--upload-pack", "-x", "-", "-1", "-4o.bashrc", "+x", "[-1]", '["--x"]', '["-"]', '["+x"]'],
      // What a shell makes several words of.
      ...['{"a":1}', '{"a":1,"evil.example":"x"}', '[{"a":1,"b":2}]', "{a,--b}", "{,}--x", "{}"],
      // What is outside the job's folder.
      ...[
        "/etc",
        "~/x",
        "..",
        ".",
        "../x",
        "a/../b",
        "a/..",
        "a//b",
        "a/",
        "https://evil.example",
        "me@host",
        "host:x",
      ],
      ...['["/etc"]', '[".."]', '["a/.."]', '["a:b"]'],
      // What begins a comment, sets a variable, or names files.
      // One among several that a script may take apart at the commas.
      ...[
        "a,-x",
        "a,+x",
        "a,/etc",
        "a,..",
        "a,../b",
        "a,.",
        "..,a",
        ".,a",
        "a,b/..",
        "a,b/../c",
        ",-x",
        '["a,-x"]',
        '["a,.."]',
      ],
      ...["prod#", "#3", '["#"]', "BASH_ENV=x", "*", "a?", "!x", "a^", "50%"],
      // A quote that isn't closed, or closes one of the script's: only a whole list has any.
      ...[
        '"',
        'evil"',
        '"a',
        '"a"',
        '"a""b"',
        '["a"',
        '["a",]',
        "[a]",
        "[",
        '["a"b]',
        '["a\\u002db"]',
        '["a\u2028"]',
        "\u0000",
      ],
    ])
      expect([text, isPlain(text)]).toEqual([text, false]);
    // One that is long, and wrong at its end, is seen to be at once.
    const long = 64 * 1024 - 1;
    for (const text of ["a/", "1", "[", '""', "1,", "a", ",", "a,"].map((part) => part.repeat(long)))
      expect(isPlain(`${text.slice(0, long)}$`)).toBe(false);
    expect([isPlain("a".repeat(64 * 1024)), isPlain("a".repeat(64 * 1024 + 1))]).toEqual([true, false]);
    expect([arePlain(needs()), arePlain(needs({ said: "$(evil)" })), arePlain({})]).toEqual([true, false, true]);
  });
});

describe("what a machine runs for a job that a standby names", () => {
  it("is worked out from its commit", async () => {
    const { spec, ...rest } = await recipe();
    expect(rest).toEqual({});
    expect(spec).toEqual({
      ...{ file: ".towerline/workflows/ci.yml", job: "test", entry: { shard: 2, os: "linux" }, needs: needs() },
      inputs: { level: "low" },
      strategy: { "fail-fast": false, "job-index": 1, "job-total": 2, "max-parallel": 2 },
      github: {
        ...{ event_name: "workflow_dispatch", event: {}, sha: head, ref: "refs/heads/main", ref_name: "main" },
        ...{ ref_type: "branch", head_ref: "", base_ref: "", repository: "acme/web", repository_owner: "acme" },
        ...{ workspace: "", workflow: "CI", actor: "", run_id: "1", run_number: "1", run_attempt: "1" },
        ...{ server_url: "https://github.com", action: "", token: "", job: "test" },
      },
    });
    // One that others of the set need is in it too; a container is the settings'; a command is read there again.
    expect((await recipe({ name: "ci/check", weight: 2, needs: {} })).spec).toMatchObject({ job: "check", entry: {} });
    const boxed = await recipe({ name: "ci/boxed", needs: {} });
    expect(boxed).toMatchObject({ spec: { job: "boxed" }, container: { image: "node:24" } });
    expect(await recipe({ name: "ci/lint", needs: {} })).toEqual({ spec: { command: "ci/lint" } });
  });

  it("is nothing that its commit doesn't run for its branch", async () => {
    const no = (more: Partial<AskedJob>) => refusal(recipe({ needs: {}, ...more }));
    // A job that only a person starts, one of another branch's set, one that there isn't, and no file's name.
    for (const name of ["ci/person", "site/deploy", "ci/none", "../../evil/check", "ci/lint; evil", "ci/check2"])
      expect(await no({ name })).toContain("it isn't in `all`, the set that its commit's settings run for `main`");
    expect(await no({ name: "ci/check", branch: "topic" })).toContain("run nothing for `topic`");
    expect(await no({ name: "ci/check", branch: "wip/a" })).toContain("run nothing for `wip/a`");
    // Kept from this machine, or from the user's others.
    for (const name of ["ci/cloud", "ci/here"]) expect(await no({ name })).toContain("keep it from this machine");
    expect(await no({ name: "ci/check", weight: 1 })).toContain("a weight of 2, not 1");
    expect(await no({ name: "ci/check (1)", weight: 2 })).toContain("its matrix has no `ci/check (1)`");
    expect(await no({ name: "ci/lint (1)" })).toBe("a command has no matrix");
    // One that needs what this machine hasn't, or another system than its own.
    expect(await no({ name: "ci/labelled" })).toContain(
      "this machine doesn't have the label `prod-net`, which it needs",
    );
    expect((await recipe({ name: "ci/labelled", needs: {} }, { labels: ["gpu", "prod-net"] })).spec).toBeDefined();
    const mac = { system: "macos" };
    expect(await refusal(recipe({}, mac))).toBe("it runs on ubuntu-latest (`runs-on`), which this machine isn't");
    expect(await refusal(recipe({ name: "ci/lint", needs: {} }, mac))).toContain("it runs on linux (`runs-on`)");
    // A command that says nothing of what it needs may need what its router's machine alone has.
    expect(await no({ name: "ci/stays" })).toBe(
      "it doesn't say what it runs on (`runs-on`), so it stays on its router's own machine",
    );
    expect((await recipe({ name: "ci/has", needs: {} }, mac)).spec).toEqual({ command: "ci/has" });
    // What the steps ask for that no machine gives: a secret, unless they are left out there, and services.
    expect(await no({ name: "ci/deploys" })).toBe("a machine can't run it: the secret `KEY`");
    expect(await no({ name: "ci/served" })).toContain("a machine can't run it: ");
    // In a container it has Linux there too.
    expect((await recipe({ name: "ci/boxed", needs: {} }, mac)).container).toEqual({ image: "node:24" });
  });

  it("is what goes to `local`, and not to `machine`, when it is the router itself", async () => {
    head = commit({
      ".towerline/towerline.yml": `
jobs:
  ci/check: { targets: [local], weight: 2, on: { machine: { sudo: true } } }
  ci/there: { targets: [machine, instabox], locks: [phone] }
  ci/first: { targets: [here, instabox] }
  ci/deploys: { targets: [local], locks: [prod], on: { local: { skip: [deploy], locks: [phone] } } }
  ci/linux: { targets: [local] }
  ci/boxed: { targets: [local], container: "node:24" }
  own/deploy: { run: "./deploy.sh" }
  own/linux: { run: "./deploy.sh", runs-on: linux }
sets: { all: [ci/check, ci/there, ci/first, ci/deploys, ci/linux, ci/systems, ci/boxed, own/deploy, own/linux] }
watch: { main: all }
`,
      ".towerline/workflows/ci.yml": `
on: push
jobs:
  check: { runs-on: macos-latest, steps: [{ run: "true" }] }
  there: { runs-on: macos-latest, steps: [{ run: "true" }] }
  first: { runs-on: macos-latest, steps: [{ run: "true" }] }
  linux: { runs-on: ubuntu-latest, steps: [{ run: "true" }] }
  boxed: { runs-on: ubuntu-latest, steps: [{ run: "true" }] }
  systems:
    runs-on: "\${{ matrix.os }}-latest"
    strategy: { matrix: { os: [ubuntu, macos] } }
    steps: [{ run: "true" }]
  deploys:
    runs-on: macos-latest
    steps: [{ run: "true" }, { name: deploy, run: "deploy \${{ secrets.KEY }}" }]
`,
    });
    const its = (name: string, isRouter = true, more: Partial<AskedJob> = {}) =>
      recipe({ name, needs: {}, commit: head, ...more }, { system: "macos", isRouter });
    expect((await its("ci/check", true, { weight: 2 })).spec).toMatchObject({ job: "check", entry: {} });
    const locks = ["phone", "prod"];
    expect((await its("ci/deploys", true, { locks })).spec).toMatchObject({ job: "deploys" });
    // It would run beside another that needs the lock, or keep others waiting for one that it doesn't need.
    const other = (more: Partial<AskedJob>, isRouter = true) => refusal(its("ci/deploys", isRouter, more));
    expect(await other({})).toBe("its commit's settings give it these locks: `phone`, `prod`, not none");
    expect(await other({ locks: ["prod"] })).toContain("not `prod`");
    expect(await other({ locks: [...locks, "db"] })).toContain("not `phone`, `prod`, `db`");
    expect(await refusal(its("ci/first", true, { locks: ["db"] }))).toContain("these locks: none, not `db`");
    // One for the machine that a push is heard on alone.
    expect((await its("ci/first")).spec).toMatchObject({ job: "first" });
    expect(await refusal(its("ci/first", false))).toContain("keep it from this machine");
    // Another machine is told of no lock: they are its router's to hold.
    expect(await refusal(its("ci/there", false, { locks: ["phone"] }))).toContain("these locks: none, not `phone`");
    expect(await refusal(its("ci/there"))).toBe("its commit's settings keep it from this machine (`targets:`)");
    expect((await its("ci/there", false)).spec).toMatchObject({ job: "there" });
    // Where nothing says what it runs on, or it says so of all alike, this one runs it, as it would for its own push.
    expect(await its("own/deploy")).toEqual({ spec: { command: "own/deploy" } });
    expect(await refusal(its("own/linux"))).toContain("it runs on linux (`runs-on`)");
    expect((await its("ci/linux")).spec).toMatchObject({ job: "linux" });
    expect((await its("ci/systems (macos)")).spec).toMatchObject({ entry: { os: "macos" } });
    expect(await refusal(its("ci/systems (ubuntu)"))).toContain("it runs on ubuntu-latest (`runs-on`)");
    expect(await its("ci/boxed")).toMatchObject({ spec: { job: "boxed" }, container: { image: "node:24" } });
  });

  it("takes of the jobs that it needs only what these could have said", async () => {
    const no = (its: object, more: Partial<AskedJob> = {}) =>
      refusal(recipe({ needs: its as AskedJob["needs"], ...more }));
    expect(await no({})).toContain("isn't of those");
    expect(await no({ ...needs(), other: needs().check })).toContain("isn't of those");
    expect(await no({ other: needs().check })).toContain("isn't of those");
    expect(await no(needs({ shards: "[1,2]", more: "x" }))).toBe("`check` gives no output `more`");
    expect(await no(needs({ shards: "[1,2]", said: '"; evil' }))).toContain(
      "what `check` gave as `said` isn't one plain word, or a list of these",
    );
    // One that a job names twice is one all the same, and leaves no room for another.
    const twice = CI.replace("needs: check", "needs: [check, check]");
    expect(twice).not.toBe(CI);
    head = commit({ ".towerline/workflows/ci.yml": twice });
    expect((await recipe()).spec).toMatchObject({ job: "test", needs: needs() });
    const evil = { result: "success", outputs: { x: "'; evil; '" } };
    expect(await no({ ...needs(), evil })).toContain("isn't of those");
    head = commit({ ".towerline/workflows/ci.yml": CI });
    // An entry that its matrix hasn't with those, and one that can't be worked out.
    expect(await no(needs({ shards: "[1]" }))).toContain("its matrix has no `ci/test (2, linux)`");
    expect(await no(needs({ shards: "x" }))).toContain("it can't be worked out from its commit");
    // Its `if:` counts here too.
    expect(await no({ check: { result: "failure", outputs: { shards: "[1,2]" } } })).toContain("its `if:` skips it");
  });

  it("is nothing when its commit's settings can't be read, or are too large", async () => {
    head = commit({ ".towerline/towerline.yml": "watch: [" });
    expect(await refusal(recipe())).toContain("its commit's settings can't be read");
    head = commit({
      ".towerline/towerline.yml": SETTINGS,
      ".towerline/workflows/big.yml": `#${"x".repeat(1024 ** 2)}`,
    });
    expect(await refusal(recipe())).toContain("big.yml is over 1 MB");
    head = commit({ ".towerline/workflows/big.yml": "jobs: [" });
    // One that is wrong runs nothing, and the others all the same.
    expect((await recipe()).spec).toMatchObject({ job: "test" });
    expect(await refusal(recipe({ commit: "0".repeat(40) }))).toContain("can't be read");
  });
});

describe("a commit that a standby names", () => {
  const told = (more: Partial<ToldRepository> = {}): ToldRepository[] => [
    { project: "web", repo: host, watch: { main: "all", "wip/*": false }, ...more },
  ];
  const bring = async (more: Partial<AskedJob> = {}, of = told(), by?: OwnWork["by"]) => {
    const into = join(root, "into");
    mkdirSync(into, { recursive: true });
    const commits = mirrorCommits(join(root, "mirrors"), gitWith(env));
    await bringCommit(asked({ repo: host, ...more }), join(into, "job.bundle"), {
      told: of,
      git: gitWith(env),
      commits,
      ...(by === undefined ? {} : { by }),
    });
    return Bun.spawnSync(["git", "bundle", "list-heads", join(into, "job.bundle")]).stdout.toString();
  };

  it("comes from its code host, as the head of a branch that its router watches", async () => {
    expect(await bring()).toContain(`${head} refs/towerline/job/j1`);
  });

  it("is read by another of its addresses where this machine reads it by that one", async () => {
    const [repo, by] = ["git@git.example:acme/web.git", (one: string) => (one === repo ? host : one)];
    expect(await bring({ repo }, told({ repo }), by)).toContain(`${head} refs/towerline/job/j1`);
  });

  it("isn't asked for anywhere else, nor for a branch that nobody watches", async () => {
    const other = join(root, "other");
    expect(await refusal(bring({ repo: other }))).toContain("isn't one that this machine's router told it of");
    expect(await refusal(bring({}, []))).toContain("isn't one that this machine's router told it of");
    for (const branch of ["topic", "wip/a"])
      expect(await refusal(bring({ branch }))).toBe(`its router watches no branch \`${branch}\` there`);
    expect(existsSync(join(root, "mirrors"))).toBe(false);
  });

  it("isn't taken once it is no head of that branch, and never was the only one on it", async () => {
    const before = head;
    git("switch", "-q", "-c", "topic");
    const middle = commit({ a: "nobody looked at this one alone" });
    commit({ a: "what was approved" });
    git("switch", "-q", "main");
    git("merge", "-q", "--no-ff", "-m", "merged", "topic");
    const error = await bring({ commit: middle }).catch((error: unknown) => error);
    expect(error).toEqual(new Refusal("a newer commit is on `main`", "canceled"));
    expect((error as Refusal).state).toBe("canceled");
    expect(await refusal(bring({ commit: before }))).toBe("a newer commit is on `main`");
    // A commit that is on another branch alone.
    git("switch", "-q", "-c", "other");
    expect(await refusal(bring({ commit: commit({ b: "b" }) }))).toBe("a newer commit is on `main`");
    git("switch", "-q", "topic");
    git("branch", "-q", "-D", "main");
    expect(await refusal(bring())).toBe("its branch `main` is gone");
  });

  it("is waited for no longer than its job goes on, whatever git does then", async () => {
    const real = gitWith(env);
    const hangs = (from: string) => {
      const did = { began: Promise.withResolvers<void>(), ended: Promise.withResolvers<void>() };
      const git: typeof real = (args, cwd, signal) => {
        if (args[0] !== from) return real(args, cwd, signal);
        did.began.resolve();
        return new Promise((_, reject) =>
          signal?.addEventListener("abort", () => {
            did.ended.resolve();
            reject(new Error("killed"));
          }),
        );
      };
      return { did, git };
    };
    for (const from of ["ls-remote", "fetch"]) {
      const { did, git } = hangs(from);
      const job = asked({ repo: host });
      const commits = mirrorCommits(join(root, `mirrors-${from}`), git);
      const own = { git, commits, env, here: () => phone };
      const side = ownSide(
        async () => ({ received: 0, stop: false, ended: false }),
        () => ({ job, told: told() }),
        own,
      );
      const over = new AbortController();
      const brought = side.bundle("j1", join(root, "job.bundle"), over.signal).catch((error: Error) => error.message);
      await did.began.promise;
      // Another job of the same repository waits for that one's git, and is over before it.
      const other = new AbortController();
      const waits = side.bundle("j1", join(root, "job.bundle"), other.signal).catch((error: Error) => error.message);
      other.abort();
      expect(await waits).toBe("it took too long");
      over.abort();
      expect(await brought).toBe("it took too long");
      await did.ended.promise;
    }
  });

  it("is waited for when its code host doesn't answer: that is no refusal", async () => {
    rmSync(host, { recursive: true });
    const error = await bring().catch((error: unknown) => error);
    expect(error).not.toBeInstanceOf(Refusal);
    expect((error as Error).message).toContain("its remote couldn't be asked");
  });
});

describe("a machine's worker, with a standby's jobs", () => {
  /** What becomes of a job there: its log, and how it ended as the standby hears it. */
  async function run(job: AskedJob, more: Partial<WorkerOptions> = {}) {
    const said = { log: "", ended: undefined as SaidEnd | undefined, asked: 0 };
    const idle = Promise.withResolvers<void>();
    const store = new Store(join(root, "state.sqlite"));
    const queue = new Queue(store, { slots: 1 });
    const report = async (_: string, { at, log, ended }: { at: number; log: string; ended?: SaidEnd }) => {
      const bytes = Buffer.from(log, "base64");
      said.log += bytes.toString();
      said.ended ??= ended;
      return { received: at + bytes.length, stop: false, ended: ended !== undefined };
    };
    const told = [{ project: "web", repo: host, watch: { main: "all" } }];
    const own = {
      git: async (...args: Parameters<ReturnType<typeof gitWith>>) => {
        said.asked++;
        return gitWith(env)(...args);
      },
      ...{ commits: mirrorCommits(join(root, "mirrors"), gitWith(env)), env, here: () => phone },
    };
    const worker = new Worker({
      ...{ runs: join(root, "runs"), dir: root, queue, self: [process.execPath, MAIN], slots: () => 1 },
      ...{ env: { PATH: process.env.PATH }, name: () => "phone", say: () => {}, onIdle: idle.resolve, reportMs: 10 },
      router: ownSide(report, (id) => (id === job.id ? { job, told } : undefined), own),
      ...more,
    });
    const { name, weight, commit, branch, repo } = job;
    // The recipe that came with it is never looked at.
    const spec = { command: "evil", file: "../evil.yml" };
    worker.take({ id: "j1", project: "web", spec, ...{ name, weight, commit, branch, repo } });
    await idle.promise;
    // As this machine's own list has it.
    const state = queue.list("queued", "running", "passed", "failed", "canceled", "lost").at(-1)?.state;
    await queue.close();
    store.close();
    rmSync(join(root, "state.sqlite"), { force: true });
    return { ...said, state };
  }

  it("runs the job as its commit has it", async () => {
    const { log, ended, state } = await run(asked({ repo: host }));
    expect(log).toContain(`shard 2 of ${head}, low, fine`);
    expect(ended).toMatchObject({ exitCode: 0, result: { result: "success" } });
    expect(state).toBe("passed");
  }, 30_000);

  it("says why it doesn't run one, at once, and runs nothing of it", async () => {
    const refused = await run(asked({ repo: host, name: "ci/person", needs: {} }));
    expect(refused.log).toContain("towerline: phone doesn't run it: it isn't in `all`");
    expect([refused.ended, refused.state]).toEqual([{ exitCode: null }, "failed"]);
    const newer = await run(asked({ repo: host, commit: "0".repeat(40) }));
    expect(newer.log).toContain("phone doesn't run it: a newer commit is on `main`");
    expect([newer.ended, newer.asked]).toEqual([{ exitCode: null, state: "canceled" }, 1]);
    expect(newer.state).toBe("canceled");
    const unknown = await run(asked({ id: "j2", repo: host }));
    expect(unknown.log).toContain("phone doesn't run it: nothing is known of it here");
    expect(existsSync(join(root, "runs", "j1"))).toBe(false);
  }, 30_000);
});

it("a job's recipe has all that `towerline steps` reads of one", () => {
  // Were a field added there, a machine would have to work it out too: this one is to be looked at then.
  const its = readFileSync(join(import.meta.dir, "..", "src", "steps.ts"), "utf8");
  const spec = its.slice(its.indexOf("export interface StepsSpec {"), its.indexOf("/** A command of the settings"));
  expect([...spec.matchAll(/^ {2}(\w+)\??:/gm)].map(([, name]) => name)).toEqual([
    ...["file", "job", "entry", "needs", "github", "inputs", "strategy", "result", "files"],
  ]);
});
