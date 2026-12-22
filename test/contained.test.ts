import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { release, tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, startAgent } from "../src/agent.ts";
import { withoutGitEnv } from "../src/checkout.ts";
import { cli } from "../src/cli.ts";
import { paths } from "../src/paths.ts";
import { LINUX_VAR } from "../src/program.ts";
import { HERE_VAR } from "../src/routing.ts";
import { MIN_FREE_BYTES } from "../src/run.ts";
import { realSystem, type System } from "../src/system.ts";
import { fakeEngines } from "./fixtures/engine.ts";
import { FakeTarget } from "./fixtures/target.ts";

/*
 * `towerline run` with a job that asks for a container, whole: the settings, the queue, and an engine that stands in
 * for the real one.
 */

// Whichever this machine would use, by its name; a Mac that can have none has nothing to try here.
const able = process.platform !== "darwin" || (process.arch === "arm64" && Number(release().split(".")[0]) >= 25);
const main = join(import.meta.dir, "..", "src", "main.ts");
const LINUX = process.arch === "arm64" ? "ubuntu-24.04-arm" : "ubuntu-latest";

let top: string;
let repo: string;
let home: string;
let bin: string;
let agent: Agent | undefined;

beforeEach(() => {
  top = mkdtempSync(join(tmpdir(), "tl-contained-"));
  [repo, home] = [join(top, "web"), join(top, "home")];
  bin = fakeEngines(top);
  mkdirSync(join(repo, ".towerline", "workflows"), { recursive: true });
});
afterEach(async () => {
  await agent?.stop();
  agent = undefined;
  rmSync(top, { recursive: true, force: true });
});

function project(settings: string, workflow = "") {
  writeFileSync(join(repo, ".towerline", "towerline.yml"), settings);
  if (workflow !== "") writeFileSync(join(repo, ".towerline", "workflows", "ci.yml"), workflow);
  const git = (...args: string[]) => {
    const done = Bun.spawnSync(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      env: { ...withoutGitEnv(process.env), GIT_CONFIG_GLOBAL: "/dev/null" },
    });
    if (done.exitCode !== 0) throw new Error(done.stderr.toString());
  };
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "one");
}

async function towerline(args: string[], env: Record<string, string> = {}, change: Partial<System> = {}) {
  const real = realSystem();
  const log = join(top, "log");
  writeFileSync(log, "");
  let [out, err] = ["", ""];
  const sys: System = {
    ...real,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      TOWERLINE_HOME: home,
      TOWERLINE_JOB: "",
      TOWERLINE_NOTIFY: "0",
      [LINUX_VAR]: main,
      ...env,
    },
    cwd: repo,
    self: [process.execPath, main],
    freeBytes: () => MIN_FREE_BYTES * 10,
    spawn: (command, its, cwd, outputs) =>
      real.spawn(["sh", "-c", '"$@" >> "$0" 2>&1', log, ...command], its, cwd, outputs),
    ...change,
  };
  const code = await cli(args, { out: (t) => (out += t), err: (t) => (err += t) }, sys);
  return { code, out, err, log: readFileSync(log, "utf8") };
}
const asked = () => (existsSync(join(top, "asked")) ? readFileSync(join(top, "asked"), "utf8") : "");
const nothingLeft = () => expect(readdirSync(paths(home).containers)).toEqual(["images"]);

const CI = `on: push
jobs:
  look:
    runs-on: ${LINUX}
    outputs: { where: "\${{ steps.a.outputs.where }}" }
    steps:
      - id: a
        run: |
          echo "where=$TOWERLINE_TARGET$TOWERLINE_CONTAINER" >> "$GITHUB_OUTPUT"
          echo "secret [$SECRET] own [$OWN]"
          touch left-behind
  after:
    needs: look
    runs-on: ${LINUX}
    steps: [{ run: 'echo "got \${{ needs.look.outputs.where }}"' }]
  mixed:
    strategy: { matrix: { os: [${LINUX}, macos-latest] } }
    runs-on: \${{ matrix.os }}
    steps: [{ run: 'echo ran' }]
  mac:
    runs-on: macos-latest
    steps: [{ run: 'echo ran' }]
  labels:
    runs-on: { labels: [macos-latest] }
    steps: [{ run: 'echo ran' }]
  chip:
    runs-on: [linux, ${process.arch === "arm64" ? "x64" : "arm64"}]
    steps: [{ run: 'echo ran' }]
  own:
    runs-on: [self-hosted, macOS]
    steps: [{ run: 'echo ran' }]
  branch:
    runs-on: \${{ github.ref_name == 'main' && 'macos-latest' || '${LINUX}' }}
    steps: [{ run: 'echo ran' }]
  other:
    runs-on: \${{ github.ref_name != 'main' && 'macos-latest' || '${LINUX}' }}
    steps: [{ run: 'echo ran' }]
  chips:
    strategy: { matrix: { arch: [x64, arm64] } }
    runs-on: [linux, "\${{ matrix.arch }}"]
    steps: [{ run: 'echo ran' }]
  none:
    strategy: { matrix: { os: [macos-latest], exclude: [{ os: macos-latest }] } }
    runs-on: \${{ matrix.os }}
    steps: [{ run: 'echo ran' }]
  either:
    needs: look
    runs-on: \${{ needs.look.outputs.os || 'macos-latest' }}
    steps: [{ run: 'echo ran' }]
  later:
    needs: look
    strategy: { matrix: { os: "\${{ fromJSON(needs.look.outputs.where) }}" } }
    runs-on: \${{ matrix.os }}
    steps: [{ run: 'echo ran' }]
  root:
    runs-on: ${LINUX}
    steps: [{ run: 'sudo true' }]
`;

describe.if(able)("a job that asks for a container", () => {
  it("runs its steps in one, with its outputs back, and leaves nothing here", async () => {
    project("jobs:\n  ci/look: { container: node:24, env: { OWN: 'yes' } }\n", CI);
    agent = startAgent({ dir: home, slots: 2 });
    const { code, log } = await towerline(["run", "--job", "ci/after"], { SECRET: "hidden" });
    expect(code).toBe(0);
    expect(log).toContain("in a container of node:24 (");
    expect(log).toContain("secret [] own [yes]");
    expect(log).toContain("got local1");
    expect(existsSync(join(repo, "left-behind"))).toBe(false);
    expect(asked().match(/^run /gm)).toHaveLength(1);
    nothingLeft();
    // What the engine's own command used isn't what the job did.
    const ended = JSON.parse((await towerline(["history", "--json"])).out).jobs as Record<string, unknown>[];
    expect(ended.map((j) => [j.name, j.state, j.cpuAvg === null])).toEqual([
      ["ci/after", "passed", false],
      ["ci/look", "passed", true],
    ]);
  });

  it("takes `--container` this once, over the settings' image and with the rest of them", async () => {
    project(
      "jobs:\n  t/a: { container: { image: node:24, network: false }, run: 'echo \"in $TOWERLINE_CONTAINER\"' }\n" +
        "  t/b: { run: 'echo \"in $TOWERLINE_CONTAINER\"' }\nsets:\n  all: [t/a, t/b]\n",
    );
    agent = startAgent({ dir: home });
    expect((await towerline(["run", "--job", "t/b"])).log).toBe("in \n");
    expect(asked()).toBe("");
    const { code, log } = await towerline(["run", "--set", "all", "--container", "debian:13"]);
    expect(code).toBe(0);
    expect(log.match(/^in 1$/gm)).toHaveLength(2);
    const runs = asked()
      .split("\n")
      .filter((line) => line.startsWith("run "));
    expect(runs).toHaveLength(2);
    for (const run of runs) expect(run).toContain(" debian:13 steps ");
    expect(runs[0]).toContain("--network none");
    expect(runs[1]).toContain("--network towerline-");
  });

  it("runs the commit of a background run", async () => {
    project("jobs:\n  t/a: { container: node:24, run: 'cat a.txt 2>&1 || echo no file' }\n");
    writeFileSync(join(repo, "a.txt"), "not committed");
    agent = startAgent({ dir: home });
    const { code, out } = await towerline(["run", "--detach", "--job", "t/a"]);
    expect(code).toBe(0);
    const id = out.trim();
    const job = () => agent?.queue.list().find((j) => j.id === id);
    for (const end = Date.now() + 10_000; job()?.state !== "passed" && Date.now() < end; ) await Bun.sleep(20);
    expect(readFileSync(job()?.log as string, "utf8")).toContain("no file");
  }, 15_000);

  it("never runs without: refused before it is queued when none can be made", async () => {
    project("jobs:\n  t/a: { container: node:24, run: 'touch ran' }\n  ci/look: { container: node:24 }\n", CI);
    agent = startAgent({ dir: home });
    writeFileSync(join(top, "down"), "");
    for (const key of ["t/a", "ci/look"]) {
      const { code, err } = await towerline(["run", "--job", key]);
      expect(code).toBe(2);
      expect(err).toContain(`${key} needs a container, and `);
      expect(err).toContain("it never runs without");
    }
    expect(agent.queue.list()).toEqual([]);
    const listed = await towerline(["jobs"]);
    expect(listed.out).toContain("can't run here: ");
    expect(listed.out).toContain("in a container of node:24");
  });

  it("never runs without: failed when its engine stops as the run goes on", async () => {
    project(
      `jobs:\n  t/a: { container: node:24, run: 'echo no' }\n  ci/look: { container: node:24 }\n  t/stop: { run: 'touch ${join(top, "down")}' }\nsets:\n  s: [t/stop, t/a]\n  w: [t/stop, ci/look]\n`,
      CI,
    );
    agent = startAgent({ dir: home });
    // Both are checked while it runs; the first job then stops it, before the second has its turn.
    for (const set of ["s", "w"]) {
      rmSync(join(top, "down"), { force: true });
      const { code, err, log } = await towerline(["run", "--set", set]);
      expect(code).toBe(125);
      expect(err).toContain("needs a container, and ");
      expect(log).toBe("");
    }
  });

  it("goes to a cloud its settings list when this machine can't make one, and says so", async () => {
    project("jobs:\n  ci/look: { targets: [local, cloud], container: node:24 }\n", CI);
    const cloud = new FakeTarget("cloud", 2, ["linux"]);
    agent = startAgent({ dir: home, targets: [cloud], followMs: 5 });
    writeFileSync(join(top, "down"), "");
    const listed = JSON.parse((await towerline(["jobs", "--json"])).out).jobs as Record<string, unknown>[];
    const look = listed.find((j) => j.key === "ci/look") as Record<string, unknown>;
    expect([look.runsHere, look.blockers, look.uncontained]).toEqual([false, [], undefined]);
    expect(String(look.notes)).toContain("not here, where it would be in a container: ");
    expect((await towerline(["jobs"])).out).toMatch(/ci\/look +runs elsewhere/);
    const run = towerline(["run", "--job", "ci/look"]);
    for (const end = Date.now() + 5000; cloud.started.length === 0 && Date.now() < end; ) await Bun.sleep(5);
    cloud.end(cloud.started[0]?.id as string, { state: "failed", exitCode: 1 });
    const { err } = await run;
    expect(err).toContain("ci/look needs a container, and ");
    expect(err).toContain("it goes to cloud");
  });

  it("isn't given one by `--container` where its targets are the clouds alone", async () => {
    project("jobs:\n  ci/look: { targets: [cloud] }\n", CI);
    agent = startAgent({ dir: home, targets: [new FakeTarget("cloud", 2, ["linux"])] });
    const { code, err } = await towerline(["run", "--job", "ci/look", "--container", "node:24"]);
    expect(code).toBe(2);
    expect(err).toContain("`--container` is for your own machines, and it goes to cloud");
  });

  it("isn't sent to the user's other machines when none can make one", async () => {
    project(
      "jobs:\n  ci/look: { targets: [machine], container: node:24 }\n  t/a: { targets: [machine], container: node:24, run: 'true' }\n",
      CI,
    );
    agent = startAgent({ dir: home });
    for (const key of ["ci/look", "t/a"]) {
      const { code, err } = await towerline(["run", "--job", key]);
      expect(code).toBe(2);
      expect(err).toContain("none of your other machines can make one now: it never runs without");
    }
  });

  it("runs Linux only: its matrix's other entries are left out, and a job for macOS fails", async () => {
    project(
      "jobs:\n  ci/mixed: { container: node:24 }\n  ci/mac: { container: node:24 }\n  ci/labels: { container: node:24 }\n",
      CI,
    );
    agent = startAgent({ dir: home });
    expect((await towerline(["run", "--job", "ci/mixed"])).code).toBe(0);
    expect(agent.queue.list().map((j) => j.name)).toEqual([`ci/mixed (${LINUX})`]);
    for (const job of ["ci/mac", "ci/labels"]) {
      const { code, err } = await towerline(["run", "--job", job]);
      expect(code).toBe(125);
      expect(err).toMatch(new RegExp(`macos-latest.*, in the container it asks for \\(Linux, ${process.arch}\\)`));
    }
  });

  it("is listed as it runs: here only when its container is what it asks to run on", async () => {
    const jobs = [
      "look",
      "mixed",
      "other",
      "later",
      "either",
      "none",
      "mac",
      "labels",
      "own",
      "chip",
      "branch",
      "chips",
    ];
    project(`jobs:\n${jobs.map((id) => `  ci/${id}: { container: node:24 }\n`).join("")}`, CI);
    agent = startAgent({ dir: home });
    const listed = JSON.parse((await towerline(["jobs", "--json"])).out).jobs as Record<string, unknown>[];
    const of = (id: string) => listed.find((j) => j.key === `ci/${id}`) as Record<string, unknown>;
    // Those that go by another job's outputs can't be told yet.
    expect(jobs.filter((id) => of(id).runsHere)).toEqual(["look", "mixed", "other", "later", "either", "none"]);
    expect(of("look")).not.toHaveProperty("job");
    // The last has an entry that runs here, and one for another processor, which would fail it.
    for (const id of ["mac", "labels", "own", "chip", "branch", "chips"]) {
      expect(String(of(id).blockers)).toMatch(
        /none of its targets \(local\) runs .+, in the container it asks for \(Linux/,
      );
      // And so its run says.
      const { code, err } = await towerline(["run", "--job", `ci/${id}`]);
      expect([code, err.includes("in the container it asks for (Linux")]).toEqual([125, true]);
    }
  });

  it("is listed elsewhere when another of its targets runs it", async () => {
    project("jobs:\n  ci/mac: { targets: [local, cloud], container: node:24 }\n", CI);
    agent = startAgent({ dir: home, targets: [new FakeTarget("cloud", 2, ["macos"])] });
    const { out } = await towerline(["jobs"]);
    expect(out).toMatch(
      /ci\/mac +runs elsewhere .*not here, .*: it runs on macos-latest, and this machine's are Linux/,
    );
  });

  it("is listed here when each of its entries has a place, here or elsewhere", async () => {
    project("jobs:\n  ci/chips: { targets: [local, cloud], container: node:24 }\n", CI);
    agent = startAgent({ dir: home, targets: [new FakeTarget("cloud", 2, ["linux"])] });
    expect((await towerline(["jobs"])).out).toMatch(/ci\/chips +runs here · on local, cloud/);
  });

  it("has no `sudo`, and says where what it installs goes", async () => {
    project("jobs:\n  ci/root: { container: node:24 }\n", CI);
    agent = startAgent({ dir: home });
    const { code, log } = await towerline(["run", "--job", "ci/root"]);
    expect(code).toBe(125);
    expect(log).toContain("a container has none: put what it installs in the image");
  });

  it("has its `env` inside, where it changes nothing of how its container is made", async () => {
    const [theirs, elsewhere] = [join(top, "theirs"), join(top, "elsewhere")];
    mkdirSync(theirs);
    for (const name of ["docker", "container"]) {
      writeFileSync(join(theirs, name), `#!/bin/sh\ntouch '${join(top, "ran")}'\nexit 1\n`, { mode: 0o755 });
    }
    const env = JSON.stringify({ PATH: `${theirs}:/usr/bin:/bin`, TOWERLINE_HOME: elsewhere });
    project(`jobs:\n  t/a: { container: node:24, env: ${env}, run: 'echo "[$PATH]"' }\n`);
    agent = startAgent({ dir: home });
    const { code, log } = await towerline(["run", "--job", "t/a"]);
    expect(code, log).toBe(0);
    expect(log).toContain(`[${theirs}:/usr/bin:/bin]`);
    expect(existsSync(join(top, "ran"))).toBe(false);
    expect(existsSync(elsewhere)).toBe(false);
    nothingLeft();
  });

  it("runs in none on a machine that is its own already, unless it is asked for there", async () => {
    const github = { [HERE_VAR]: "github", GITHUB_ACTIONS: "true" };
    project("jobs:\n  t/a: { container: node:24, run: 'echo \"in [$TOWERLINE_CONTAINER]\"' }\n");
    agent = startAgent({ dir: home });
    const { log } = await towerline(["run", "--job", "t/a"], github);
    expect(log).toBe("in []\n");
    expect(asked()).toBe("");
    const said = await towerline(["run", "--job", "t/a", "--container", "node:24"], github);
    expect(said.log).toContain("in [1]");
    // Any other word is no reason to go without, nor is that one on another machine.
    for (const here of ["elsewhere", "github"]) {
      const env = { [HERE_VAR]: here, GITHUB_ACTIONS: "" };
      expect((await towerline(["run", "--job", "t/a"], env)).log).toContain("in [1]");
    }
  });
});
