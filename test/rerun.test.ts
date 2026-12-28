import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, startAgent } from "../src/agent.ts";
import type { CommitHere } from "../src/api.ts";
import { withoutGitEnv } from "../src/checkout.ts";
import { cli } from "../src/cli.ts";
import { AgentClient } from "../src/client.ts";
import type { Job } from "../src/model.ts";
import { paths } from "../src/paths.ts";
import { MIN_FREE_BYTES } from "../src/run.ts";
import { realSystem, type System } from "../src/system.ts";
import { FakeTarget } from "./fixtures/target.ts";
import { until } from "./until.ts";

const main = join(import.meta.dir, "..", "src", "main.ts");
const passed = { state: "passed" as const, exitCode: 0, result: { result: "success" as const, outputs: {} } };
const failed = { state: "failed" as const, exitCode: 4, result: { result: "failure" as const, outputs: {} } };
const REMOTE = "https://example.com/acme/web.git";

let home: string;
let repo: string;
let agent: Agent;
let cloud: FakeTarget;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "tl-home-"));
  repo = realpathSync(mkdtempSync(join(tmpdir(), "tl-repo-")));
  cloud = new FakeTarget("cloud", 9);
  agent = startAgent({ dir: home, targets: [cloud], followMs: 5, slots: 4 });
});
afterEach(async () => {
  await agent.stop();
  rmSync(home, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

const system = (cwd = repo): System => ({
  ...realSystem(),
  env: { ...process.env, TOWERLINE_HOME: home, TOWERLINE_JOB: "", TOWERLINE_NOTIFY: "0" },
  cwd,
  self: [process.execPath, main],
  freeBytes: () => MIN_FREE_BYTES * 10,
  onSignal: () => () => {},
});

async function towerline(args: readonly string[], cwd?: string) {
  const said = { out: "", err: "" };
  const code = await cli(args, { out: (t) => (said.out += t), err: (t) => (said.err += t) }, system(cwd));
  return { code, ...said };
}

const git = (...args: string[]) => {
  const done = Bun.spawnSync(["git", "-C", repo, ...args], { env: withoutGitEnv(process.env) });
  if (done.exitCode !== 0) throw new Error(done.stderr.toString());
  return done.stdout.toString().trim();
};

/** The repository, committed, with these files; its commit. */
function committed(files: Record<string, string>): string {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(repo, name, ".."), { recursive: true });
    writeFileSync(join(repo, name), text);
  }
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", REMOTE);
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "one");
  return git("rev-parse", "HEAD");
}
const jobs = () => agent.queue.list();
const over = (job: Job) => !["queued", "running"].includes(job.state);
/** Waits until every job of the queue ended and every run of the commit is over. */
const settled = (commit: string, count: number) =>
  until(`${count} jobs to end, and their runs`, async () => {
    if (jobs().length < count || !jobs().every(over)) return false;
    const res = await new AgentClient(paths(home).socket).request("GET", `/v1/commits/${commit}`);
    return ((await res.json()) as CommitHere).runs.every((run) => !run.going);
  });

describe("towerline rerun", () => {
  it("runs a background command again: the same folder, commit, branch, repository, locks and weight", async () => {
    const commit = committed({ "sub/check.sh": 'pwd; echo "$(cat ok 2>/dev/null)"; [ -e "$TL_OK" ]\n' });
    const pr = "https://example.com/acme/web/pull/7";
    const flags = ["--name", "it's checked", "--project", "web", "--lock", "db", "--weight", "2", "--pr", pr];
    const first = await towerline(["run", "--detach", ...flags, "--", "sh", "check.sh"], join(repo, "sub"));
    expect(first.code).toBe(0);
    await settled(commit, 1);
    expect(jobs()[0]).toMatchObject({ state: "failed", again: { folder: "sub/" } });
    // From a folder that is no repository, by the start of its id.
    const id = jobs()[0]?.id as string;
    const { code, out, err } = await towerline(["rerun", id.slice(0, -3)], home);
    expect([code, err]).toEqual([0, expect.stringContaining("queued web › it's checked at ")]);
    await settled(commit, 2);
    const [before, after] = jobs() as [Job, Job];
    expect(after.id).toBe(out.trim());
    const of = ({
      project,
      name,
      commit,
      branch,
      repo,
      pr,
      command,
      weight,
      locks,
      targets,
      background,
      again,
    }: Job) => ({
      ...{ project, name, commit, branch, repo, pr, command, weight, locks, targets, background, again },
    });
    expect(of(after)).toEqual(of(before));
    expect(of(after)).toMatchObject({
      commit,
      branch: "main",
      repo: REMOTE,
      pr: { number: 7 },
      locks: ["db"],
      weight: 2,
    });
    expect(readFileSync(after.log as string, "utf8")).toMatch(/\/checkouts\/web-[0-9a-f]+\/1\/sub\n/);
    // Its log says how.
    const logs = await towerline(["logs", after.id]);
    expect(logs.err).toBe(`towerline logs: it failed: \`towerline rerun ${after.id}\` runs it again\n`);
  });

  it("finds the folder of a job whose repository's remote is a relative path, kept whole or as it is written", async () => {
    const commit = committed({ "check.sh": "exit 1\n" });
    git("remote", "set-url", "origin", "../web.git");
    const whole = join(repo, "..", "web.git");
    // As a hook gives it, too.
    for (const flags of [[], ["--repo", "../web.git"]]) {
      expect((await towerline(["run", "--detach", ...flags, "--", "sh", "check.sh"])).code).toBe(0);
    }
    await settled(commit, 2);
    expect(jobs().map((job) => job.repo)).toEqual([whole, whole]);
    const [one, old] = jobs() as [Job, Job];
    // One queued before Towerline kept whole paths.
    const db = new Database(paths(home).state);
    db.run("UPDATE jobs SET repo = ? WHERE id = ?", ["../web.git", old.id]);
    db.close();
    for (const [i, { id }] of [one, old].entries()) {
      expect(await towerline(["rerun", id], home)).toMatchObject({ code: 0 });
      await settled(commit, 3 + i);
    }
    expect(jobs().map((job) => job.repo)).toEqual([whole, "../web.git", whole, whole]);
  });

  it("runs a project's job again, with what the ones it needs gave, on the target it was sent to", async () => {
    const yml = `on: push
jobs:
  a:
    runs-on: ubuntu-latest
    outputs: { word: "\${{ steps.s.outputs.word }}" }
    steps: [{ id: s, run: 'echo "word=hello" >> "$GITHUB_OUTPUT"' }]
  no: { if: "false", runs-on: ubuntu-latest, steps: [{ run: "true" }] }
  b: { needs: [a, no], if: "!failure()", runs-on: ubuntu-latest, steps: [{ run: 'echo "\${{ needs.a.outputs.word }} \${{ needs.no.result }}"; exit 3' }] }
`;
    const commit = committed({ ".towerline/workflows/ci.yml": yml, ".towerline/towerline.yml": "" });
    expect((await towerline(["run", "--detach", "--project", "web", "--job", "ci/b"])).code).toBe(0);
    await settled(commit, 2);
    expect(jobs().map((j) => [j.name, j.state, j.again])).toEqual([
      ["ci/a", "passed", { job: "ci/a" }],
      ["ci/b", "failed", { job: "ci/b" }],
    ]);
    const again = await towerline(["rerun", jobs()[1]?.id as string], home);
    expect(again.code).toBe(0);
    // `ci/a` isn't run again: nothing is said to come with it.
    expect(again.err).not.toContain("the rest of");
    await settled(commit, 3);
    expect(jobs().map((j) => j.name)).toEqual(["ci/a", "ci/b", "ci/b"]);
    expect(readFileSync(jobs()[2]?.log as string, "utf8")).toContain("hello skipped\n");
    // Elsewhere this once, which is kept: so does the next.
    expect((await towerline(["rerun", jobs()[2]?.id as string, "--on", "cloud"], home)).code).toBe(0);
    await until(() => cloud.started.length === 1);
    cloud.end(cloud.started[0]?.id as string, failed);
    await settled(commit, 4);
    expect(jobs()[3]).toMatchObject({ name: "ci/b", target: "cloud", again: { job: "ci/b", on: "cloud" } });
    expect((await towerline(["rerun", jobs()[3]?.id as string], home)).code).toBe(0);
    await until(() => cloud.started.length === 2);
    // Not twice at once.
    const twice = await towerline(["rerun", jobs()[3]?.id as string], home);
    expect(twice).toMatchObject({
      code: 1,
      err: expect.stringContaining(`is there again already: ${jobs()[4]?.id} is running`),
    });
    const running = await towerline(["rerun", jobs()[4]?.id as string], home);
    expect(running).toMatchObject({ code: 1, err: expect.stringContaining("is running still: `towerline cancel") });
    cloud.end(cloud.started[1]?.id as string, passed);
    await settled(commit, 5);
  });

  it("runs a job again for a click on the dashboard, and says there why it doesn't", async () => {
    await agent.stop();
    agent = startAgent({ dir: home, targets: [cloud], followMs: 5, slots: 4, self: system().self });
    const yml = `on: push
jobs:
  a: { runs-on: ubuntu-latest, steps: [{ run: "exit 3" }] }
`;
    const commit = committed({ ".towerline/workflows/ci.yml": yml, ".towerline/towerline.yml": "" });
    expect((await towerline(["run", "--detach", "--project", "web", "--job", "ci/a"])).code).toBe(0);
    await settled(commit, 1);
    const [first] = jobs() as [Job];
    const { url } = (await (await new AgentClient(paths(home).socket).request("POST", "/v1/dashboard")).json()) as {
      url: string;
    };
    const { origin, hash } = new URL(url);
    const authorization = `Bearer ${hash.slice("#key=".length)}`;
    const click = async () => {
      const at = `${origin}/api/runs/${first.id}/again`;
      const res = await fetch(at, { method: "POST", headers: { authorization, origin } });
      return [res.status, await res.text()] as const;
    };
    const [status, page] = await click();
    expect([status, page.includes("It runs again: ") || page.includes("It ran again: ")]).toEqual([200, true]);
    await settled(commit, 2);
    expect(jobs()[1]).toMatchObject({ name: "ci/a", commit, state: "failed", again: { job: "ci/a" } });
    // Its repository is gone: the command's own words.
    rmSync(repo, { recursive: true, force: true });
    const [refused, why] = await click();
    expect(refused).toBe(409);
    expect(why).toStartWith("can't run web › ci/a again: no repository known here has ");
  });

  it("runs the failed jobs of a commit again, together: their entries alone, and what then never ran", async () => {
    const step = 'runs-on: ubuntu-latest, steps: [{ run: "true" }]';
    const yml = `on: push
jobs:
  ok: { ${step} }
  m: { needs: ok, strategy: { fail-fast: false, matrix: { n: [1, 2] } }, ${step} }
  after: { needs: m, ${step} }
  all: { needs: [ok, m], if: always(), ${step} }
`;
    const settings =
      "defaults: { targets: [cloud] }\nsets: { all: [ci/after, ci/all, checks/x] }\njobs:\n  checks/x: { run: 'exit 1', targets: [local] }\n";
    const commit = committed({ ".towerline/workflows/ci.yml": yml, ".towerline/towerline.yml": settings });
    const ends = async (name: string, nth: number, how: Parameters<FakeTarget["end"]>[1]) => {
      const its = await until(`${name} to run`, () => cloud.started.filter((j) => j.name === name)[nth]);
      cloud.end(its.id, how);
    };
    expect((await towerline(["rerun", "--failed"])).err).toContain(`no job of ${commit.slice(0, 12)} is known here`);
    expect((await towerline(["run", "--detach", "--project", "web", "--set", "all"])).code).toBe(0);
    await ends("ci/ok", 0, passed);
    await ends("ci/m (1)", 0, passed);
    await ends("ci/m (2)", 0, failed);
    await ends("ci/all", 0, failed);
    await settled(commit, 5);
    const waited = await towerline(["wait"]);
    expect(waited).toMatchObject({
      code: 1,
      err: expect.stringContaining("`towerline rerun --failed` runs those that didn't pass again"),
    });
    expect(waited.out).toContain("never ran");
    const { code, err } = await towerline(["rerun", "--failed"]);
    expect([code, err]).toEqual([0, expect.stringContaining("the rest of ")]);
    // Neither `ci/ok` nor `ci/m (1)`, which passed.
    await ends("ci/m (2)", 1, passed);
    await ends("ci/after", 0, passed);
    await ends("ci/all", 1, passed);
    await settled(commit, 9);
    expect(
      jobs()
        .slice(5)
        .map((j) => [j.name, j.state])
        .sort(),
    ).toEqual([
      ["checks/x", "failed"],
      ["ci/after", "passed"],
      ["ci/all", "passed"],
      ["ci/m (2)", "passed"],
    ]);
    const { out } = await towerline(["wait"]);
    expect(out).toContain("checks/x");
    expect(out).toEndWith("didn't pass: 1 of its 6 jobs didn't pass\n");
  });

  describe("of a matrix whose entries each give their own output", () => {
    const yml = `on: push
jobs:
  m:
    runs-on: ubuntu-latest
    strategy: { fail-fast: false, matrix: { n: [1, 2] } }
    outputs: { one: "\${{ steps.s.outputs.one }}", two: "\${{ steps.s.outputs.two }}" }
    steps: [{ run: "true" }]
  after: { needs: m, runs-on: ubuntu-latest, steps: [{ run: "true" }] }
`;
    /** An entry that passed, with an empty output for what it didn't set, as \`towerline steps\` says it. */
    const gave = (outputs: Record<string, string>) => ({ ...passed, result: { result: "success" as const, outputs } });
    const names = () => cloud.started.map((job) => job.name);
    const ends = async (name: string, nth: number, how: Parameters<FakeTarget["end"]>[1]) => {
      const its = await until(`${name} to run`, () => cloud.started.filter((j) => j.name === name)[nth]);
      cloud.end(its.id, how);
      return its;
    };
    /** What the jobs that need the matrix saw of it. */
    const seen = (job: Job | undefined) => (job?.steps?.spec as { needs?: Record<string, unknown> }).needs?.m;
    /** A run of all of it, whose second entry fails: its commit. */
    const oneFails = async (one: string, ...flags: string[]) => {
      const settings = "defaults: { targets: [cloud] }\n";
      const commit = committed({ ".towerline/workflows/ci.yml": yml, ".towerline/towerline.yml": settings });
      const run = ["run", "--detach", "--project", "web", ...flags, "--job", "ci/after"];
      expect((await towerline(run)).code).toBe(0);
      await ends("ci/m (1)", 0, gave({ one, two: "" }));
      await ends("ci/m (2)", 0, failed);
      await settled(commit, 2);
      return commit;
    };

    it("gives what the entries that passed gave too, to those that need it", async () => {
      const commit = await oneFails("1");
      expect((await towerline(["rerun", "--failed"])).code).toBe(0);
      await ends("ci/m (2)", 1, gave({ one: "", two: "2" }));
      await ends("ci/after", 0, passed);
      await settled(commit, 4);
      expect(names()).toEqual(["ci/m (1)", "ci/m (2)", "ci/m (2)", "ci/after"]);
      expect(seen(cloud.started[3])).toEqual({ result: "success", outputs: { one: "1", two: "2" } });
    });

    it("runs none of its entries for a job that needs it, once each passed; and what never ran as its run was", async () => {
      const commit = await oneFails("1", "--lock", "db", "--on", "cloud");
      const [, second] = jobs();
      expect((await towerline(["rerun", second?.id as string])).code).toBe(0);
      await ends("ci/m (2)", 1, gave({ one: "", two: "2" }));
      await settled(commit, 3);
      expect((await towerline(["rerun", "--failed"])).code).toBe(0);
      await ends("ci/after", 0, passed);
      await settled(commit, 4);
      expect(names()).toEqual(["ci/m (1)", "ci/m (2)", "ci/m (2)", "ci/after"]);
      expect(seen(cloud.started[3])).toEqual({ result: "success", outputs: { one: "1", two: "2" } });
      expect(cloud.started[3]).toMatchObject({ locks: ["db"], again: { job: "ci/after", on: "cloud" } });
      expect((await towerline(["wait"])).code).toBe(0);
    });

    it("runs an entry again whose outputs were too large to keep, when another job needs them", async () => {
      const commit = await oneFails("1".repeat(70_000));
      expect((await towerline(["rerun", "--failed"])).code).toBe(0);
      await ends("ci/m (1)", 1, gave({ one: "1", two: "" }));
      await ends("ci/m (2)", 1, gave({ one: "", two: "2" }));
      await ends("ci/after", 0, passed);
      await settled(commit, 5);
      expect(seen(cloud.started[4])).toEqual({ result: "success", outputs: { one: "1", two: "2" } });
    });

    it("doesn't run one that a run that goes on is still to queue, by its id or as one of the failed", async () => {
      const commit = await oneFails("1", "--lock", "db", "--weight", "2");
      const [, second] = jobs();
      expect(second?.again).toEqual({ job: "ci/m", entry: "ci/m (2)", weight: 2, locks: ["db"] });
      expect((await towerline(["rerun", "--failed"])).code).toBe(0);
      expect(await ends("ci/m (2)", 1, passed)).toMatchObject({ weight: 2, locks: ["db"] });
      const after = await ends("ci/after", 0, failed);
      await settled(commit, 4);
      // All of it anew: what needs the matrix comes once that ended.
      expect((await towerline(["run", "--detach", "--project", "web", "--job", "ci/after"])).code).toBe(0);
      await until("its entries to run", () => cloud.started.length === 6);
      expect(await towerline(["rerun", after.id])).toMatchObject({
        code: 1,
        err: expect.stringContaining("is there again already: a run that goes on is to queue it"),
      });
      expect(await towerline(["rerun", "--failed"])).toMatchObject({
        code: 0,
        err: expect.stringContaining("3 of its jobs run, wait or are to come still: those aren't run again"),
      });
      await ends("ci/m (1)", 1, passed);
      await ends("ci/m (2)", 2, passed);
      await ends("ci/after", 1, passed);
      await settled(commit, 7);
    });

    it("runs jobs that were run in different ways together, each lock kept, and says so", async () => {
      const commit = await oneFails("1", "--lock", "db");
      const [, second] = jobs();
      expect((await towerline(["rerun", second?.id as string, "--on", "cloud"])).code).toBe(0);
      await ends("ci/m (2)", 1, passed);
      await settled(commit, 3);
      expect((await towerline(["run", "--detach", "--project", "web", "--reuse", "--job", "ci/after"])).code).toBe(0);
      await ends("ci/after", 0, failed);
      await settled(commit, 4);
      expect((await towerline(["rerun", second?.id as string, "--on", "cloud"])).code).toBe(0);
      await ends("ci/m (2)", 2, failed);
      await settled(commit, 5);
      const { code, err } = await towerline(["rerun", "--failed"]);
      expect(code).toBe(0);
      expect(err).toContain("were run with different --on: now as the settings say");
      await ends("ci/m (2)", 3, passed);
      const last = await ends("ci/after", 1, passed);
      expect(last).toMatchObject({ locks: ["db"], again: { job: "ci/after", locks: ["db"] } });
      await settled(commit, 7);
    });
  });

  it("doesn't run one that a run left when another that goes on is to queue it", async () => {
    const step = 'runs-on: ubuntu-latest, steps: [{ run: "true" }]';
    const yml = `on: push\njobs:\n  a: { ${step} }\n  b: { needs: a, ${step} }\n`;
    const settings = "defaults: { targets: [cloud] }\n";
    const commit = committed({ ".towerline/workflows/ci.yml": yml, ".towerline/towerline.yml": settings });
    const run = ["run", "--detach", "--project", "web", "--job", "ci/b"];
    expect((await towerline(run)).code).toBe(0);
    expect((await towerline(run)).code).toBe(0);
    await until("both to run", () => cloud.started.length === 2);
    cloud.end(cloud.started[1]?.id as string, failed);
    await until("the second run to be over", async () => {
      const res = await new AgentClient(paths(home).socket).request("GET", `/v1/commits/${commit}`);
      return ((await res.json()) as CommitHere).runs.some((one) => !one.going);
    });
    const { code, err } = await towerline(["rerun", "--failed"]);
    expect([code, err]).toEqual([0, expect.stringContaining("1 of its jobs run, wait or are to come still")]);
    await until("the failed one to run again", () => cloud.started.length === 3);
    for (const job of [cloud.started[0], cloud.started[2]]) cloud.end(job?.id as string, passed);
    await until("what needs it", () => cloud.started.length === 4);
    cloud.end(cloud.started[3]?.id as string, passed);
    await settled(commit, 4);
    expect(jobs().map((job) => job.name)).toEqual(["ci/a", "ci/a", "ci/a", "ci/b"]);
  });

  it("gives what an entry for another system gave, wherever the others run again", async () => {
    const [other, mine] =
      process.platform === "darwin" ? ["ubuntu-latest", "macos-latest"] : ["macos-latest", "ubuntu-latest"];
    const yml = `on: push
jobs:
  m:
    runs-on: "\${{ matrix.os }}"
    strategy: { fail-fast: false, matrix: { os: [${other}, ${mine}] } }
    outputs: { word: "\${{ steps.s.outputs.word }}" }
    steps: [{ run: "true" }]
  b: { needs: m, runs-on: ${mine}, steps: [{ run: 'echo "word: \${{ needs.m.outputs.word }}"' }] }
`;
    const settings = "defaults: { targets: [cloud] }\n";
    const commit = committed({ ".towerline/workflows/ci.yml": yml, ".towerline/towerline.yml": settings });
    expect((await towerline(["run", "--detach", "--project", "web", "--job", "ci/b"])).code).toBe(0);
    await until("both to run", () => cloud.started.length === 2);
    const [first, second] = cloud.started;
    cloud.end(first?.id as string, { ...passed, result: { result: "success", outputs: { word: "there" } } });
    cloud.end(second?.id as string, failed);
    await settled(commit, 2);
    expect((await towerline(["rerun", "--failed", "--on", "local"])).code).toBe(0);
    await settled(commit, 4);
    expect(jobs().map((job) => [job.name, job.target])).toEqual([
      [`ci/m (${other})`, "cloud"],
      [`ci/m (${mine})`, "cloud"],
      [`ci/m (${mine})`, "local"],
      ["ci/b", "local"],
    ]);
    expect(readFileSync(jobs()[3]?.log as string, "utf8")).toContain("word: there\n");
  });

  it("runs an entry for another system where it is sent, or says that it can't: never that it was skipped", async () => {
    const other = process.platform === "darwin" ? "ubuntu-latest" : "macos-latest";
    const mine = process.platform === "darwin" ? "macos-latest" : "ubuntu-latest";
    const yml = `on: push\njobs:\n  m: { runs-on: "\${{ matrix.os }}", strategy: { matrix: { os: [${other}, ${mine}] } }, steps: [{ run: "true" }] }\n`;
    const settings = "defaults: { targets: [cloud] }\n";
    committed({ ".towerline/workflows/ci.yml": yml, ".towerline/towerline.yml": settings });
    const run = await towerline(["run", "--on", "local", "--job", "ci/m", "--entry", `ci/m (${other})`]);
    expect(run.code).not.toBe(0);
    expect(run.err).toContain(`ci/m (${other}): can't run: none of its targets (local) runs ${other}`);
    expect(jobs()).toEqual([]);
  });

  it("runs a job of no branch again as one of none, though its repository has one checked out", async () => {
    const yml = `on: push\njobs:\n  a: { runs-on: ubuntu-latest, steps: [{ run: "exit 3" }] }\n`;
    const commit = committed({ ".towerline/workflows/ci.yml": yml, ".towerline/towerline.yml": "" });
    git("checkout", "-q", "--detach");
    expect((await towerline(["run", "--detach", "--project", "web", "--job", "ci/a"])).code).toBe(0);
    await settled(commit, 1);
    git("checkout", "-q", "main");
    expect((await towerline(["rerun", jobs()[0]?.id as string])).code).toBe(0);
    await settled(commit, 2);
    expect(jobs().map((job) => job.branch)).toEqual([undefined, undefined]);
  });

  it("minds where a job it needs would go only when that runs", async () => {
    const step = 'runs-on: ubuntu-latest, steps: [{ run: "true" }]';
    const yml = `on: push\njobs:\n  a: { ${step} }\n  b: { needs: a, runs-on: ubuntu-latest, steps: [{ run: "exit 3" }] }\n`;
    // More than this machine's slots: on the cloud only.
    const settings = "jobs:\n  ci/a: { weight: 8, targets: [cloud] }\n";
    const commit = committed({ ".towerline/workflows/ci.yml": yml, ".towerline/towerline.yml": settings });
    expect((await towerline(["run", "--detach", "--project", "web", "--job", "ci/b"])).code).toBe(0);
    await until("ci/a to run", () => cloud.started.length === 1);
    cloud.end(cloud.started[0]?.id as string, passed);
    await settled(commit, 2);
    const { code, err } = await towerline(["rerun", jobs()[1]?.id as string, "--on", "local"]);
    expect([code, err]).toEqual([0, expect.stringContaining("queued web › ci/b")]);
    await settled(commit, 3);
    expect(await towerline(["run", "--detach", "--job", "ci/b", "--on", "local"])).toMatchObject({ code: 2 });
  });

  it("refuses what it can't run again, saying what to type instead", async () => {
    const commit = committed({ ".towerline/towerline.yml": "jobs:\n  checks/x: { run: 'exit 1' }\n" });
    const refused = async (job: Job, cwd?: string) => {
      const { code, out, err } = await towerline(["rerun", job.id], cwd);
      expect([code, out]).toEqual([1, ""]);
      return err;
    };
    await towerline(["run", "--name", "a b", "--", "sh", "-c", "exit 2"]);
    expect(await refused(jobs()[0] as Job)).toContain(
      "again: it ran in a terminal, whose folder and environment aren't kept: run it there, with `towerline run --name 'a b' -- sh -c 'exit 2'`\n",
    );
    writeFileSync(join(repo, ".towerline/towerline.yml"), "jobs:\n  checks/x: { run: 'exit 3' }\n");
    await towerline(["run", "--job", "checks/x"]);
    expect(await refused(jobs()[1] as Job)).toContain(
      "it ran changes of a working tree, which aren't kept: run it there, with `towerline run --job checks/x`\n",
    );
    // One that was given to it: by its router, as a runner, or by its own standby.
    for (const [by, why] of [
      ["mac", "the router mac gave it to this machine: run it again there"],
      [
        "its standby",
        `the copy of it here: \`towerline rerun --failed --commit ${"d".repeat(40)}\` runs it again once its work is back here, as after \`towerline router take-back\``,
      ],
    ] as const) {
      const given = agent.queue.submit(
        {
          project: "web",
          name: "x",
          command: ["x"],
          weight: 1,
          targets: ["local"],
          commit: "d".repeat(40),
          given: by,
        },
        () => {},
      );
      await agent.queue.cancel(given.id);
      await until(() => over(agent.queue.get(given.id) as Job));
      expect(await refused(given)).toContain(why);
    }
    // One of a Towerline from before this, and one of no commit.
    const old = { project: "web", name: "x", command: ["false"], weight: 1, targets: ["local"] };
    const add = async (more: object) => {
      const res = await new AgentClient(paths(home).socket).request("POST", "/v1/jobs", { ...old, ...more });
      await res.body?.cancel();
      const job = jobs().at(-1) as Job;
      await until(() => over(agent.queue.get(job.id) as Job));
      return job;
    };
    expect(await refused(await add({ background: true, commit }))).toContain("a Towerline from before `rerun`");
    const steps = ["towerline", "steps", "/tmp/towerline-run-1/ci%2Ftest-0.json"];
    expect(await refused(await add({ name: "ci/test (1)", command: steps, commit }))).toContain(
      "a Towerline from before `rerun`, which kept too little of it: run it with `towerline run --job ci/test`\n",
    );
    expect(await refused(await add({ background: true, again: { folder: "" } }))).toContain("it was run for no commit");
    // A commit no repository known here has, or of another remote, or a folder that isn't there any more.
    const gone = await add({ background: true, commit: "a".repeat(40), again: { folder: "" } });
    expect(await refused(gone)).toContain("no repository known here has aaaaaaaaaaaa (its folder is gone");
    const other = await add({ background: true, commit, repo: "https://example.com/other.git", again: { folder: "" } });
    expect(await refused(other)).toContain(`has ${commit.slice(0, 12)} of https://example.com/other.git`);
    const moved = await add({ background: true, commit, repo: REMOTE, again: { folder: "sub/" } });
    expect(await refused(moved)).toContain(`\`${repo}\` has no folder \`sub/\` now`);
    // All of them at once: what can't be is said, and what can is run.
    const { code, err } = await towerline(["rerun", "--failed", "--commit", commit]);
    expect(code).toBe(1);
    expect(err).toContain("can't run web › x");
  });

  it("runs the others when one of them can't be, and exits 0 then: what comes after it in a script goes on", async () => {
    const commit = committed({ a: "" });
    await towerline(["run", "--project", "web", "--name", "typed", "--", "false"]);
    expect((await towerline(["run", "--detach", "--project", "web", "--name", "pushed", "--", "false"])).code).toBe(0);
    await settled(commit, 2);
    const { code, err } = await towerline(["rerun", "--failed"]);
    expect([code, err]).toEqual([0, expect.stringContaining("can't run web › typed")]);
    await settled(commit, 3);
    expect(jobs().map((job) => job.name)).toEqual(["typed", "pushed", "pushed"]);
  });

  it("says what an agent from before it, and one whose router has the jobs, can't say", async () => {
    const commit = committed({ a: "" });
    await agent.stop();
    let answer = Response.json({ error: "no such endpoint" }, { status: 404 });
    const fake = Bun.serve({ unix: paths(home).socket, fetch: () => answer });
    const said = async () => {
      const { code, err } = await towerline(["rerun", "--failed"]);
      expect(code).toBe(1);
      return err;
    };
    try {
      expect(await said()).toContain("the agent is from before `rerun`: `towerline agent restart`");
      answer = Response.json({ error: "no" }, { status: 500 });
      expect(await said()).toContain("the agent answered 500");
      answer = Response.json({ startedAt: 1, jobs: [], runs: [], fetching: false, router: "mac" });
      expect(await said()).toContain(`run \`towerline rerun --failed --commit ${commit}\` on mac`);
    } finally {
      await fake.stop(true);
    }
  });

  it("says how it is used, and why it can't look", async () => {
    const usage = async (...args: string[]) => {
      const { code, err } = await towerline(["rerun", ...args]);
      expect(code).toBe(2);
      return err;
    };
    expect(await usage()).toStartWith("towerline rerun: usage: towerline rerun <job>");
    expect(await usage("a", "b")).toContain("usage: ");
    expect(await usage("a", "--failed")).toContain("usage: ");
    expect(await usage("a", "--on")).toContain("`--on` needs a value");
    expect(await usage("a", "--nope")).toContain("unknown option `--nope`");
    expect(await usage("a", "--commit=b")).toContain("`--commit` goes with `--failed`");
    expect(await usage("--failed")).toContain("no repository with a commit is here");
    expect(await towerline(["rerun", "j0"])).toMatchObject({ code: 1, err: "towerline: no job `j0`\n" });
    // On a runner, one of its router's isn't known here.
    writeFileSync(paths(home).config, JSON.stringify({ router: "https://mac:7433" }));
    expect((await towerline(["rerun", "j0"])).err).toEndWith(
      "this machine's router has queued jobs too: run it there for one of its own\n",
    );
    rmSync(paths(home).config);
    committed({ a: "" });
    await agent.stop();
    expect(await towerline(["rerun", "--failed"])).toMatchObject({
      code: 1,
      err: "towerline rerun: no agent runs, or it doesn't answer: what ran for the commit isn't known\n",
    });
  });
});

describe("a run of several jobs, of some entries, or with what passed", () => {
  it("is refused when it isn't one, and fails when its matrix has no such entry", async () => {
    const step = 'runs-on: ubuntu-latest, steps: [{ run: "true" }]';
    const yml = `on: push\njobs:\n  m: { strategy: { matrix: { n: [1, 2] } }, ${step} }\n  a: { ${step} }\n`;
    const commit = committed({ ".towerline/workflows/ci.yml": yml, ".towerline/towerline.yml": "" });
    const usage = async (...args: string[]) => {
      const { code, err } = await towerline(["run", ...args]);
      expect(code).toBe(2);
      return err;
    };
    const entry = "`--entry` is one of a `--job`'s matrix, by its name in `towerline ls`: `ci/test (1)`";
    expect(await usage("--job", "ci/a", "--entry", "ci/m (1)")).toContain(entry);
    expect(await usage("--entry", "ci/m (1)", "--", "true")).toContain(entry);
    expect(await usage("--reuse", "--", "true")).toContain("`--reuse` is for a job of the project's");
    expect(await usage("--reuse", "--job", "ci/a")).toContain(
      "`--reuse` is for a run of a commit: give it `--detach` too",
    );
    // In the foreground too, each job once.
    const both = ["--job", "ci/a", "--job", "ci/m", "--job", "ci/a", "--entry", "ci/m (2)"];
    expect((await towerline(["run", ...both])).code).toBe(0);
    expect(jobs().map((j) => j.name)).toEqual(["ci/a", "ci/m (2)"]);
    expect(await towerline(["rerun", "--failed"])).toEqual({
      ...{ code: 0, out: "" },
      err: `towerline rerun: no job of ${commit.slice(0, 12)} failed\n`,
    });
    const none = await towerline(["run", "--job", "ci/m", "--entry", "ci/m (3)"]);
    expect(none).toMatchObject({
      code: 1,
      err: expect.stringContaining("ci/m: can't run: its matrix has no `ci/m (3)`"),
    });
    // What a run of some entries did says nothing of the job as a whole: neither that it passed, nor that it didn't.
    const res = await new AgentClient(paths(home).socket).request("GET", `/v1/commits/${commit}?results=1`);
    expect(
      ((await res.json()) as CommitHere).runs.map(({ planned, left, results }) => [planned, left, results]),
    ).toEqual([
      [
        ["ci/a", "ci/m (2)"],
        [],
        { "ci/a": { result: "success", outputs: {} }, "ci/m (2)": { result: "success", outputs: {} } },
      ],
      // Nor is an entry that isn't there one that never ran.
      [["ci/m (3)"], [], {}],
    ]);
  });
});
