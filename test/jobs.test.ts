import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, startAgent } from "../src/agent.ts";
import type { Event } from "../src/api.ts";
import { withoutGitEnv } from "../src/checkout.ts";
import { cli } from "../src/cli.ts";
import { AgentClient, events } from "../src/client.ts";
import { PullRequests } from "../src/codehost.ts";
import { type ProjectJob, queuesMore } from "../src/jobs.ts";
import { StartRefused } from "../src/model.ts";
import { paths } from "../src/paths.ts";
import { DETACHED_ENV, MIN_FREE_BYTES, parseRun, RUN_EXIT, runHere } from "../src/run.ts";
import { commitFiles, readSettings } from "../src/settings.ts";
import { realSystem, type StopSignal, type System } from "../src/system.ts";
import { plan, readWorkflows, WORKFLOWS_DIR, type WorkflowJob } from "../src/workflows.ts";
import { FakeTarget, LastingTarget } from "./fixtures/target.ts";
import { until } from "./until.ts";

const main = join(import.meta.dir, "..", "src", "main.ts");
let home: string;
let repo: string;
let agent: Agent | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "tl-home-"));
  repo = mkdtempSync(join(tmpdir(), "tl-repo-"));
  mkdirSync(join(repo, ".git"));
  mkdirSync(join(repo, WORKFLOWS_DIR), { recursive: true });
  mkdirSync(join(repo, "sub"));
});
afterEach(async () => {
  await agent?.stop();
  agent = undefined;
  rmSync(home, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

function machine(change: Partial<System> = {}) {
  const handlers = new Set<(signal: StopSignal) => void>();
  const sys: System = {
    ...realSystem(),
    // A background run in this process: it leaves the tests where they are.
    enter: () => {},
    env: { ...process.env, TOWERLINE_HOME: home, TOWERLINE_JOB: "", TOWERLINE_NOTIFY: "0" },
    cwd: join(repo, "sub"),
    self: [process.execPath, main],
    freeBytes: () => MIN_FREE_BYTES * 10,
    onSignal(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    ...change,
  };
  return { sys, signal: (s: StopSignal) => [...handlers].forEach((h) => h(s)) };
}

async function towerline(sys: System, ...args: string[]) {
  const said = { out: "", err: "" };
  const code = await cli(args, { out: (t) => (said.out += t), err: (t) => (said.err += t) }, sys);
  return { code, ...said };
}

const workflow = (text: string, name = "ci.yml") => writeFileSync(join(repo, WORKFLOWS_DIR, name), text);

const CI = `name: CI
on:
  pull_request:
  workflow_dispatch:
jobs:
  changes:
    runs-on: ubuntu-latest
    outputs:
      code: \${{ steps.p.outputs.code }}
    steps:
      - uses: actions/checkout@v4
      - id: p
        run: echo "code=yes" >> "$GITHUB_OUTPUT"
  test:
    needs: changes
    if: \${{ !cancelled() && needs.changes.outputs.code == 'yes' }}
    runs-on: ubuntu-latest
    strategy:
      matrix:
        n: [1, 2]
    steps:
      - run: echo "\${{ github.event_name }} \${{ needs.changes.outputs.code }} \${{ strategy.job-index }}/\${{ strategy.job-total }}" > "ran-\${{ matrix.n }}"
  broken:
    runs-on: ubuntu-latest
    steps:
      - run: exit 4
  after:
    needs: broken
    runs-on: ubuntu-latest
    steps:
      - run: echo never > never
  cleanup:
    needs: broken
    if: always()
    runs-on: ubuntu-latest
    steps:
      - run: echo "\${{ needs.broken.result }}" > cleanup
  flaky:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        n: [1, 2]
    steps:
      - run: exit 5
  pr-only:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    steps:
      - run: echo never > never
  bad-matrix:
    needs: changes
    if: always()
    runs-on: ubuntu-latest
    strategy:
      matrix: \${{ fromJSON(needs.changes.outputs.missing) }}
    steps:
      - run: echo never > never
  services:
    runs-on: ubuntu-latest
    services:
      db:
        image: postgres
    steps:
      - run: echo
`;

const MORE = `on: push
jobs:
  lenient:
    runs-on: ubuntu-latest
    continue-on-error: true
    strategy:
      matrix:
        n: [1, 2]
    steps:
      - run: exit 3
  after-lenient:
    needs: lenient
    runs-on: ubuntu-latest
    steps:
      - run: echo "\${{ needs.lenient.result }}" > after-lenient
  none:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        n: [1]
        exclude:
          - n: 1
    steps:
      - run: echo "\${{ vars.REGION }}" > never
  where:
    runs-on: ubuntu-latest
    steps:
      - run: echo "\${{ github.workspace }}" > where
  hashy:
    if: hashFiles('*.md') != ''
    runs-on: ubuntu-latest
    steps:
      - run: echo never > never
  split:
    runs-on: \${{ matrix.os }}
    strategy:
      matrix:
        os: [ubuntu-latest, macos-latest]
    steps:
      - run: echo "\${{ strategy.job-index }}/\${{ strategy.job-total }}" > "index-\${{ matrix.os }}"
`;

/** The repository as a git repository, its workflow committed. */
function committed(text: string) {
  const git = (...args: string[]) => {
    const done = Bun.spawnSync(["git", "-C", repo, ...args], { env: withoutGitEnv(process.env) });
    if (done.exitCode !== 0) throw new Error(done.stderr.toString());
    return done.stdout.toString().trim();
  };
  rmSync(join(repo, ".git"), { recursive: true });
  git("init", "-q", "-b", "main");
  workflow(text);
  writeFileSync(join(repo, "sub", ".keep"), "");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "one");
  return { git, sha: git("rev-parse", "HEAD") };
}

describe("towerline jobs", () => {
  it("lists each job of the project's workflows, whether it runs here and why not", async () => {
    workflow(CI);
    const { sys } = machine();
    const text = await towerline(sys, "jobs");
    expect(text.code).toBe(0);
    // Keys padded to the longest (`ci/bad-matrix`, 13) and two spaces.
    expect(text.out).toContain("ci/changes     runs here\n");
    expect(text.out).toContain("ci/test        runs here · needs changes\n");
    expect(text.out).toContain("ci/services    can't run here: services (db): Towerline starts none\n");
    const json = JSON.parse((await towerline(sys, "jobs", "--json")).out);
    expect(json).toMatchObject({ schema: 1, root: repo, problems: [] });
    expect(json.jobs[1]).toEqual({
      key: "ci/test",
      file: join(WORKFLOWS_DIR, "ci.yml"),
      needs: ["changes"],
      blockers: [],
      notes: [],
      targets: ["local"],
      weight: 1,
      locks: [],
      labels: [],
      outside: false,
      runsHere: true,
    });
  });

  it("says whether outside pull requests run a job on GitHub's machines, when its settings do", async () => {
    workflow(
      "on: push\njobs:\n  a: { runs-on: x, steps: [{ run: echo }] }\n  b: { runs-on: x, steps: [{ run: echo }] }\n",
    );
    const settings = join(repo, ".towerline", "towerline.yml");
    const { sys } = machine();
    const said = async (yaml: string) => {
      writeFileSync(settings, yaml);
      const { jobs } = JSON.parse((await towerline(sys, "jobs", "--json")).out);
      return { text: (await towerline(sys, "jobs")).out, json: jobs.map((j: { outside: boolean }) => j.outside) };
    };
    const some = await said(
      'defaults: { outside: true }\njobs:\n  ci/b: { outside: false }\n  checks/lint: { run: "true" }\n',
    );
    expect(some.text).toContain("ci/a         runs here · outside pull requests: on GitHub's machines\n");
    expect(some.text).toContain("ci/b         runs here · outside pull requests: not run\n");
    expect(some.text).toContain("checks/lint  runs here · runs `true`\n");
    expect(some.json).toEqual([true, false, false]);
    // Its settings say yes, and something else no: said with why, by its steps on GitHub's machines.
    workflow(
      "on: push\njobs:\n  a: { runs-on: x, services: { pg: { image: postgres } }, steps: [{ run: echo }] }\n  b: { runs-on: x, needs: a, steps: [{ run: echo }] }\n",
    );
    const none = await said("defaults: { outside: true }\n");
    expect(none.text).toContain("outside pull requests: not run (services (pg): Towerline starts none)\n");
    expect(none.text).toContain("outside pull requests: not run (it needs ci/a, which isn't run)\n");
    expect(none.json).toEqual([false, false]);
    // As the plan has them: Windows, a matrix on several machines, and the steps there are on GitHub's machines.
    workflow(`on: push
jobs:
  win: { runs-on: windows-latest, steps: [{ run: echo }] }
  both:
    strategy: { matrix: { os: [ubuntu-latest, macos-latest] } }
    runs-on: \${{ matrix.os }}
    steps: [{ run: echo }]
  after: { runs-on: ubuntu-latest, needs: both, steps: [{ run: echo }] }
  here: { runs-on: ubuntu-latest, steps: [{ name: upload, run: 'echo \${{ secrets.KEY }}' }] }
`);
    const plan = await said("defaults: { outside: true }\njobs:\n  ci/here: { on: { local: { skip: [upload] } } }\n");
    expect(plan.json).toEqual([false, true, false, false]);
    expect(plan.text).toContain("outside pull requests: not run (Towerline has no Windows build)\n");
    expect(plan.text).toContain("not run (it needs every entry of ci/both, which run on several machines)\n");
    expect(plan.text).toMatch(/ci\/here +runs here · outside pull requests: not run \(the secret `KEY`\)\n/);
    workflow(
      "on: push\njobs:\n  a: { runs-on: x, steps: [{ run: echo }] }\n  b: { runs-on: x, steps: [{ run: echo }] }\n",
    );
    // By its targets alone: in the JSON only, as the targets are said already.
    const targets = await said("jobs:\n  ci/a: { targets: [local, github] }\n");
    expect(targets.text).not.toContain("outside pull requests");
    expect(targets.json).toEqual([true, false]);
  });

  it("says what is wrong, and when there are none", async () => {
    const { sys } = machine();
    expect((await towerline(sys, "jobs")).err).toContain("no jobs: a project's are the jobs of its workflows");
    expect((await towerline(sys, "jobs", "--all")).code).toBe(2);
    workflow("on: push\njobs: 3\n", "bad.yml");
    const bad = await towerline(sys, "jobs");
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("bad.yml");
    writeFileSync(join(repo, ".towerline", "towerline.yml"), "nope: 1\n");
    expect((await towerline(sys, "jobs", "--json")).out).toContain("unknown key `nope`");
    const outside = machine({ cwd: tmpdir() }).sys;
    expect(await towerline(outside, "jobs")).toMatchObject({
      code: 1,
      err: expect.stringContaining("not in a git repository"),
    });
  });
});

describe("towerline run --job", () => {
  it("is parsed: a workflow's job, no command, no name", () => {
    expect(parseRun(["--job", "ci/test", "--log"])).toEqual({ job: "ci/test", log: true, command: [] });
    expect(parseRun(["--job", "ci"])).toContain("`--job` is `<workflow>/<job>`");
    expect(parseRun(["--job", "ci/test", "--", "x"])).toContain("give it no command");
    expect(parseRun(["--job", "ci/test", "--name", "x"])).toContain("names its jobs");
    expect(parseRun(["--job", "ci/test", "--container", "node:24"])).toMatchObject({ container: "node:24" });
    expect(parseRun(["--job", "ci/test", "--container", "--privileged"])).toContain("`--container` is an image");
    expect(parseRun(["--container", "node:24", "--", "x"])).toContain("for a job of the project's");
  });

  it("runs the job and those it needs, each matrix entry a job of the queue, with outputs and the github context", async () => {
    agent = startAgent({ dir: home });
    workflow(CI);
    const { sys } = machine();
    const ran = await towerline(sys, "run", "--job", "ci/test");
    expect(ran.code).toBe(0);
    expect(readFileSync(join(repo, "ran-1"), "utf8")).toBe("workflow_dispatch yes 0/2\n");
    expect(readFileSync(join(repo, "ran-2"), "utf8")).toBe("workflow_dispatch yes 1/2\n");
    const project = repo.split("/").at(-1) as string;
    expect(agent.queue.list().map((j) => [j.name, j.state, j.project])).toEqual([
      ["ci/changes", "passed", project],
      ["ci/test (1)", "passed", project],
      ["ci/test (2)", "passed", project],
    ]);
  });

  it("gives a dispatch's inputs their defaults", async () => {
    agent = startAgent({ dir: home });
    workflow(
      'on:\n  workflow_dispatch:\n    inputs:\n      suite:\n        default: all\n      bare:\n        description: x\njobs:\n  j:\n    runs-on: x\n    steps:\n      - run: echo "${{ inputs.suite }}-${{ inputs.bare }}" > inputs\n',
      "d.yml",
    );
    const { sys } = machine();
    expect((await towerline(sys, "run", "--job", "d/j")).code).toBe(0);
    expect(readFileSync(join(repo, "inputs"), "utf8")).toBe("all-\n");
  });

  it("skips a job whose needs failed unless its if says always, and exits with the failure's code", async () => {
    agent = startAgent({ dir: home });
    workflow(CI);
    const { sys } = machine();
    const after = await towerline(sys, "run", "--job", "ci/after");
    expect(after.code).toBe(4);
    expect(after.err).toContain("ci/after: skipped (a job it needs didn't pass)");
    expect(existsSync(join(repo, "never"))).toBe(false);
    expect((await towerline(sys, "run", "--job", "ci/cleanup")).code).toBe(4);
    expect(readFileSync(join(repo, "cleanup"), "utf8")).toBe("failure\n");
  });

  it("stops a matrix at its first failure (fail-fast), and says a job its if skipped", async () => {
    agent = startAgent({ dir: home });
    workflow(CI);
    const { sys } = machine();
    const flaky = await towerline(sys, "run", "--job", "ci/flaky");
    expect(flaky.code).toBe(5);
    expect(flaky.err).toContain("ci/flaky (2): not run (fail-fast: ci/flaky (1) failed)");
    const skipped = await towerline(sys, "run", "--job", "ci/pr-only");
    expect(skipped.code).toBe(0);
    expect(skipped.err).toContain("ci/pr-only: skipped (its if: github.event_name == 'pull_request')");
    expect(skipped.err).toContain("ci/pr-only was skipped: nothing ran");
  });

  it("fails a job whose matrix can't be read, saying why, rather than stopping in the middle", async () => {
    agent = startAgent({ dir: home });
    workflow(CI);
    const { sys } = machine();
    const ended = await towerline(sys, "run", "--job", "ci/bad-matrix");
    expect(ended.code).toBe(1);
    expect(ended.err).toContain("towerline run: ci/bad-matrix: can't run:");
    expect(existsSync(join(repo, "never"))).toBe(false);
  });

  it("lets a job that continues on error fail, skips one whose matrix is all excluded, and says its notes", async () => {
    agent = startAgent({ dir: home });
    workflow(MORE, "more.yml");
    const { sys } = machine({ platform: "darwin" });
    const lenient = await towerline(sys, "run", "--job", "more/after-lenient");
    expect(lenient.code).toBe(0);
    expect(lenient.err).toContain("more/lenient (1) failed; the job goes on (continue-on-error)");
    expect(lenient.err).toContain("more/lenient (2) failed; the job goes on (continue-on-error)");
    expect(readFileSync(join(repo, "after-lenient"), "utf8")).toBe("success\n");
    const none = await towerline(sys, "run", "--job", "more/none");
    expect(none.code).toBe(0);
    expect(none.err).toContain("more/none: skipped (its matrix's `exclude` leaves no entry)");
    expect(none.err).toContain("more/none: note: it reads the repository variable `REGION`, empty here");
  });

  it("gives its steps their workspace, and a job's if no hashFiles, as GitHub does", async () => {
    agent = startAgent({ dir: home });
    workflow(MORE, "more.yml");
    const { sys } = machine();
    expect((await towerline(sys, "run", "--job", "more/where")).code).toBe(0);
    expect(readFileSync(join(repo, "where"), "utf8")).toBe(`${realpathSync(repo)}\n`);
    const hashy = await towerline(sys, "run", "--job", "more/hashy");
    expect(hashy.code).toBe(1);
    expect(hashy.err).toContain("more/hashy: can't run:");
    expect(hashy.err).toContain("`hashFiles` is a step's");
  });

  it("numbers the entries it runs here among all the job's, as GitHub does", async () => {
    agent = startAgent({ dir: home });
    workflow(MORE, "more.yml");
    expect((await towerline(machine({ platform: "darwin" }).sys, "run", "--job", "more/split")).code).toBe(0);
    expect(readFileSync(join(repo, "index-macos-latest"), "utf8")).toBe("1/2\n");
    expect(existsSync(join(repo, "index-ubuntu-latest"))).toBe(false);
  });

  it("says what keeps it from running: no repository, its settings, no such job, what it needs, --detach without a commit", async () => {
    workflow(CI);
    const { sys } = machine();
    expect(await towerline(sys, "run", "--job", "ci/services")).toMatchObject({
      code: 125,
      err: expect.stringContaining("ci/services can't run here: services (db)"),
    });
    expect(await towerline(sys, "run", "--job", "ci/nope")).toMatchObject({
      code: 2,
      err: expect.stringContaining("no job `nope`"),
    });
    expect(await towerline(sys, "run", "--job", "ci/test", "--detach")).toMatchObject({
      code: 2,
      err: expect.stringContaining("`--detach` runs a commit"),
    });
    expect((await towerline(machine({ cwd: tmpdir() }).sys, "run", "--job", "ci/test")).err).toContain(
      "run it in a git repository",
    );
    writeFileSync(join(repo, ".towerline", "towerline.yml"), "nope: 1\n");
    expect(await towerline(sys, "run", "--job", "ci/test")).toMatchObject({
      code: 2,
      err: expect.stringContaining("unknown key"),
    });
  });

  it("stops when it leaves the queue: nothing after it runs", async () => {
    agent = startAgent({ dir: home });
    workflow(CI);
    // The only slot, held: the first job waits, and is asked to leave.
    const abort = new AbortController();
    const res = await fetch("http://towerline/v1/jobs", {
      unix: paths(home).socket,
      method: "POST",
      body: JSON.stringify({ project: "x", name: "hold", command: ["x"] }),
      signal: abort.signal,
    });
    const stream = events(res);
    const queued = (await stream.next()).value as Extract<Event, { event: "queued" }>;
    await stream.next();
    const { sys, signal } = machine();
    const running = towerline(sys, "run", "--job", "ci/test");
    await until(() => (agent as Agent).queue.list("queued").length > 0);
    expect(agent.queue.list("queued").length).toBeGreaterThan(0);
    signal("SIGINT");
    const ended = await running;
    expect(ended.code).toBe(130);
    expect(existsSync(join(repo, "ran-1"))).toBe(false);
    await new AgentClient(paths(home).socket).request("POST", `/v1/jobs/${queued.job.id}/end`, {
      exitCode: 0,
      token: queued.token,
    });
  });
});

describe("routing: .towerline/towerline.yml", () => {
  const settings = (text: string) => writeFileSync(join(repo, ".towerline", "towerline.yml"), text);
  const ROUTED = `defaults:
  env: { WHERE: defaults }
jobs:
  more/where: { weight: 2, env: { WHERE: here } }
  more/split: { targets: [cloud] }
  more/lenient: { targets: [local, cloud] }
  checks/lint: { run: 'echo "linted $WHERE $TOWERLINE" > linted', env: { WHERE: lint } }
`;

  it("lists where each job may run, its weight, and the jobs it runs with a command", async () => {
    workflow(MORE, "more.yml");
    settings(ROUTED);
    const { sys } = machine();
    const text = await towerline(sys, "jobs");
    expect(text.code).toBe(0);
    // Keys padded to the longest, `more/after-lenient`.
    const line = (key: string, said: string) => `${key.padEnd(18)}  ${said}\n`;
    expect(text.out).toContain(
      line("more/split", "can't run here: no target is called `cloud` (there are: local) · on cloud"),
    );
    // With no agent, this machine's targets: `local`, with the slots its config.json says (1).
    expect(text.out).toContain(
      line("more/lenient", "can't run here: no target is called `cloud` (there are: local) · on local, cloud"),
    );
    // And the cloud targets an agent started here would have (`TOWERLINE_TARGETS`; `github` when it is unset).
    const { TOWERLINE_TARGETS: _, ...env } = sys.env;
    const withGitHub = await towerline({ ...sys, env }, "jobs");
    expect(withGitHub.out).toContain(
      line("more/split", "can't run here: no target is called `cloud` (there are: local, github) · on cloud"),
    );
    // Or those this machine's config.json names.
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config.json"), '{"targets": ["instabox", "nope"]}');
    expect((await towerline({ ...sys, env }, "jobs")).out).toContain(
      line("more/split", "can't run here: no target is called `cloud` (there are: local, instabox) · on cloud"),
    );
    rmSync(join(home, "config.json"));
    expect(text.out).toContain(
      line(
        "more/where",
        "can't run here: its weight, 2, is more than any of its targets takes (local: 1 slots) · weight 2",
      ),
    );
    expect(text.out).toContain(line("more/none", "runs here · it reads the repository variable `REGION`, empty here"));
    expect(text.out).toContain(line("checks/lint", 'runs here · runs `echo "linted $WHERE $TOWERLINE" > linted`'));
    const json = JSON.parse((await towerline(sys, "jobs", "--json")).out);
    expect(json.jobs.find((j: { key: string }) => j.key === "more/split")).toMatchObject({
      targets: ["cloud"],
      weight: 1,
      runsHere: false,
    });
    expect(json.jobs.at(-1)).toMatchObject({ key: "checks/lint", file: ".towerline/towerline.yml", runsHere: true });
    // This machine's config.json unreadable: its slots unknown, any weight may do.
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config.json"), "{ not json");
    expect((await towerline(sys, "jobs")).out).toContain(line("more/where", "runs here · weight 2"));
    // A name that names no job is an error, so renaming one can't drop its settings silently.
    settings(`${ROUTED}  more/gone: { weight: 2 }\n`);
    const wrong = await towerline(sys, "jobs");
    expect(wrong.code).toBe(1);
    expect(wrong.err).toContain("`jobs: more/gone` names no job of .towerline/workflows");
    expect(await towerline(sys, "run", "--job", "more/where")).toMatchObject({
      code: 2,
      err: expect.stringContaining("`jobs: more/gone` names no job"),
    });
  });

  it("queues each job with its locks: the defaults', its own and the run's", async () => {
    agent = startAgent({ dir: home, slots: 2 });
    workflow(MORE, "more.yml");
    settings(`defaults:
  locks: [db]
jobs:
  more/where: { locks: ["port:3100"] }
  checks/lint: { run: "true", locks: [db, cache] }
`);
    const { sys } = machine();
    const listed = await towerline(sys, "jobs");
    expect(listed.out).toContain("runs here · locks db, port:3100\n");
    expect(listed.out).toContain("runs here · locks cache, db · runs `true`\n");
    const json = JSON.parse((await towerline(sys, "jobs", "--json")).out);
    expect(json.jobs.find((j: { key: string }) => j.key === "checks/lint").locks).toEqual(["cache", "db"]);
    expect((await towerline(sys, "run", "--job", "more/where")).code).toBe(0);
    expect((await towerline(sys, "run", "--lock", "gpu", "--job", "checks/lint")).code).toBe(0);
    expect(agent.queue.list().map((j) => [j.name, j.locks])).toEqual([
      ["more/where", ["db", "port:3100"]],
      ["checks/lint", ["cache", "db", "gpu"]],
    ]);
    // Too many with the run's, before anything is queued.
    const many = Array.from({ length: 15 }, (_, i) => ["--lock", `l${i}`]).flat();
    const refused = await towerline(sys, "run", ...many, "--job", "more/where");
    expect(refused.code).toBe(2);
    expect(refused.err).toContain(
      "`more/where` would name more than 16 locks: its own (.towerline/towerline.yml) and the run's `--lock`",
    );
    expect(agent.queue.list()).toHaveLength(2);
  });

  it("says that a job waits for a target that refused it, wherever one looks, and runs it once that has room", async () => {
    const instabox = new FakeTarget("instabox", 2);
    instabox.startError = new StartRefused("one box at a time");
    const refusals = { waits: [500], most: 500, giveUp: 60_000 };
    agent = startAgent({ dir: home, targets: [instabox], followMs: 5, refusals });
    workflow(MORE, "more.yml");
    // This machine has fewer slots than it needs, so it isn't what the job waits for.
    settings("jobs:\n  more/where: { targets: [local, instabox], weight: 2 }\n");
    const { sys } = machine();
    const run = towerline(sys, "run", "--job", "more/where");
    const { queue } = agent;
    await until("it to be refused", () => queue.targets().some((t) => t.full !== undefined));
    const [job] = queue.list();
    const now = "takes no job now: one box at a time; asked again (in 1 s|now)";
    const [ls, json, status, all] = await Promise.all([
      towerline(sys, "ls"),
      towerline(sys, "ls", "--json"),
      towerline(sys, "status", job?.id as string),
      towerline(sys, "agent", "status"),
    ]);
    expect(ls.out).toMatch(new RegExp(`\ninstabox: 0 of 2 in use\n  ${now}\n`));
    const view = JSON.parse(json.out) as { targets: { name: string; full?: object }[] };
    expect(view.targets.find((t) => t.name === "instabox")?.full).toEqual([
      { why: "one box at a time", again: expect.any(Number) },
    ]);
    expect(status.out).toMatch(new RegExp(`\nwaits      for \`instabox\`, which ${now}\n`));
    expect(all.out).toMatch(new RegExp(`target instabox: ${now}, at most 2 at a time\n`));
    instabox.startError = undefined;
    const started = await until("it to run", () => instabox.started[0]);
    instabox.end(started.id, { state: "passed", exitCode: 0, result: { result: "success", outputs: {} } }, "");
    const { code, err } = await run;
    expect(code).toBe(0);
    expect(err.match(/waiting for room: `instabox` takes no job now: one box at a time; asked again in/g)).toHaveLength(
      1,
    );
    expect((await towerline(sys, "ls")).out).not.toContain("takes no job now");
  });

  it("says that a job waits for a machine there, and where, until its provider gives it one", async () => {
    const instabox = new FakeTarget("instabox", 1);
    instabox.waits = true;
    agent = startAgent({ dir: home, targets: [instabox], followMs: 5 });
    workflow(MORE, "more.yml");
    settings("jobs:\n  more/where: { targets: [instabox] }\n");
    const { sys } = machine();
    const run = towerline(sys, "run", "--job", "more/where");
    const { id } = await until("it to start", () => instabox.started[0]);
    await until("it to wait", () => agent?.queue.get(id)?.remote !== undefined);
    expect((await towerline(sys, "status", id)).out).toContain("\nwaits      for a machine on `instabox`\n");
    instabox.machine(id);
    await until("it to run", () => agent?.queue.get(id)?.remote?.waits === undefined);
    instabox.end(id, { state: "passed", exitCode: 0, result: { result: "success", outputs: {} } }, "");
    const { code, err } = await run;
    expect(code).toBe(0);
    const url = `https://cloud.example/runs/${id}`;
    expect(err).toMatch(
      new RegExp(
        `towerline run: waiting for a machine on \`instabox\`: ${url}\ntowerline run: got a machine after .*\ntowerline run: it runs on \`instabox\`: ${url}\n`,
      ),
    );
  });

  it("runs a job here that its first target took and gave no machine, and says that it got a slot", async () => {
    const instabox = new FakeTarget("instabox", 1);
    instabox.waits = true;
    agent = startAgent({ dir: home, targets: [instabox], followMs: 5 });
    workflow(MORE, "more.yml");
    settings("jobs:\n  more/where: { targets: [instabox, local] }\n");
    const run = towerline(machine().sys, "run", "--job", "more/where");
    const { id } = await until("it to start", () => instabox.started[0]);
    await until("it to wait", () => agent?.queue.get(id)?.remote !== undefined);
    instabox.refuse(id, new StartRefused("payments have failed", { ends: false }));
    const { code, err } = await run;
    expect(code).toBe(0);
    expect(agent.queue.get(id)).toMatchObject({ state: "passed", target: "local" });
    expect(err).toContain("towerline run: waiting for a machine on `instabox`: ");
    expect(err).toMatch(/towerline run: got a slot after /);
  });

  it("stops a job that waits for a machine there, by a cancel or its run's own stop signal", async () => {
    for (const how of ["cancel", "signal"] as const) {
      const instabox = new FakeTarget("instabox", 1);
      instabox.waits = true;
      agent = startAgent({ dir: home, targets: [instabox], followMs: 5 });
      workflow(MORE, "more.yml");
      settings("jobs:\n  more/where: { targets: [instabox] }\n");
      const { sys, signal } = machine();
      const run = towerline(sys, "run", "--job", "more/where");
      const { id } = await until("it to start", () => instabox.started[0]);
      await until("it to wait", () => agent?.queue.get(id)?.remote !== undefined);
      if (how === "cancel") expect((await towerline(sys, "cancel", id)).code).toBe(0);
      else signal("SIGINT");
      const { code, err } = await run;
      expect([how, code]).toEqual([how, how === "cancel" ? 143 : 130]);
      if (how === "cancel") expect(err).toContain("canceled (`towerline cancel`): stopping it on `instabox`\n");
      expect(err).not.toMatch(/got a machine|it runs on/);
      await until("it to end", () => agent?.queue.get(id)?.state === "canceled");
      expect(instabox.canceled).toEqual([id]);
      await agent.stop();
      agent = undefined;
    }
  });

  it("queues each job with the locks of each target it may go to, and takes this machine's with --on here", async () => {
    const instabox = new FakeTarget("instabox", 1);
    agent = startAgent({ dir: home, slots: 2, targets: [instabox], followMs: 5 });
    workflow(MORE, "more.yml");
    settings(`jobs:
  more/where: { targets: [instabox], locks: [staging], on: { local: { locks: ["web:db"] }, here: { locks: ["port:1"] } } }
  checks/lint: { run: "true", on: { local: { locks: [cache] } } }
`);
    const { sys } = machine();
    const listed = await towerline(sys, "jobs");
    expect(listed.out).toContain(" · locks staging · locks web:db on local · locks port:1 on here\n");
    const json = JSON.parse((await towerline(sys, "jobs", "--json")).out);
    expect(json.jobs.find((j: { key: string }) => j.key === "more/where")).toMatchObject({
      locks: ["staging"],
      locksOn: { local: ["port:1", "web:db"], machine: ["web:db"] },
    });
    expect((await towerline(sys, "run", "--on", "here", "--job", "more/where")).code).toBe(0);
    expect((await towerline(sys, "run", "--job", "checks/lint")).code).toBe(0);
    expect(agent.queue.list().map((j) => [j.name, j.targets, j.locks, j.locksOn])).toEqual([
      ["more/where", ["local"], ["staging"], { local: ["port:1", "web:db"] }],
      ["checks/lint", ["local"], undefined, { local: ["cache"] }],
    ]);
    // Nested, it needs those of where its job runs.
    const holder = await new AgentClient(paths(home).socket).request("POST", "/v1/jobs", {
      project: "web",
      name: "holder",
      command: ["x"],
      locksOn: { local: ["cache"] },
    });
    const stream = events(holder);
    const first = (await stream.next()).value as { job: { id: string } };
    await stream.next();
    const nested = { ...sys, env: { ...sys.env, TOWERLINE_JOB: first.job.id } };
    expect((await towerline(nested, "run", "--job", "checks/lint")).code).toBe(0);
    expect(await towerline(nested, "run", "--on", "here", "--job", "more/where")).toMatchObject({
      code: 2,
      err: expect.stringContaining("doesn't hold `staging`, `port:1`, `web:db`"),
    });
    await holder.body?.cancel().catch(() => {});
  });

  it("queues each job with its weight and targets, its env over the workflow's; --on this once", async () => {
    agent = startAgent({ dir: home, slots: 2 });
    workflow(
      `${MORE}  envy:
    runs-on: x
    env: { WHERE: job }
    steps:
      - run: echo "WHERE=file" >> "$GITHUB_ENV"
      - run: echo "$WHERE \${{ env.WHERE }}" > envy
        env: { WHERE: step }
`,
      "more.yml",
    );
    settings(`${ROUTED}  more/envy: {}\n`);
    const { sys } = machine();
    expect((await towerline(sys, "run", "--job", "more/where")).code).toBe(0);
    expect((await towerline(sys, "run", "--job", "more/envy")).code).toBe(0);
    // The settings' env over the workflow's, the job's, the step's and GITHUB_ENV, in the shell and in expressions.
    expect(readFileSync(join(repo, "envy"), "utf8")).toBe("defaults defaults\n");
    expect((await towerline(sys, "run", "--weight", "1", "--job", "more/where")).code).toBe(0);
    expect(agent.queue.list().map((j) => [j.name, j.weight, j.targets])).toEqual([
      ["more/where", 2, ["local"]],
      ["more/envy", 1, ["local"]],
      ["more/where", 1, ["local"]],
    ]);
    const away = await towerline(sys, "run", "--job", "more/split");
    expect(away.code).toBe(2);
    // A workflow job goes to any target the agent has: this one has none called so.
    expect(away.err).toContain("more/split: no target is called `cloud` (there are: local)");
    expect((await towerline(sys, "run", "--job", "more/where", "--on", "cloud")).err).toContain(
      "no target and no machine is called `cloud` (targets: here, local, machine, ",
    );
    expect((await towerline(sys, "run", "--on", "local", "--job", "more/split")).code).toBe(0);
    expect(agent.queue.list().at(-1)).toMatchObject({
      name: expect.stringMatching(/^more\/split \(/),
      targets: ["local"],
    });
    // A target the agent doesn't have, or a weight none of its targets takes: said before anything is queued.
    const queued = agent.queue.list().length;
    settings("jobs:\n  more/after-lenient: { targets: [local, cloud] }\n  more/where: { weight: 3 }\n");
    const unknown = await towerline(sys, "run", "--job", "more/after-lenient");
    expect(unknown).toMatchObject({ code: 2, err: expect.stringContaining("no target is called `cloud`") });
    expect(await towerline(sys, "run", "--job", "more/where")).toMatchObject({
      code: 2,
      err: expect.stringContaining("more/where: its weight, 3, is more than any of its targets takes (local: 2 slots)"),
    });
    expect(agent.queue.list()).toHaveLength(queued);
  });

  it("sends a job to those of its targets whose settings let it run there, and refuses one that none can run", async () => {
    const boat = new FakeTarget("boat", 4);
    agent = startAgent({ dir: home, targets: [boat], followMs: 5 });
    const steps = `[{id: sign, run: 'echo \${{ secrets.KEY }}'}, {id: act, uses: acme/deploy@v1}, {run: 'true'}]`;
    const one = (id: string) => `  ${id}:\n    runs-on: ubuntu-latest\n    steps: ${steps}\n`;
    workflow(`on: push\njobs:\n${["there", "here", "none", "same", "only"].map(one).join("")}`, "w.yml");
    settings(`defaults: { targets: [local, boat] }
jobs:
  w/there: { on: { boat: { skip: [sign, act] } } }
  w/here: { on: { local: { skip: [sign, act] } } }
  w/none: { on: { local: { skip: [sign] }, boat: { skip: [act] } } }
  w/same: { skip: [act] }
  w/only: { targets: [boat], on: { local: { skip: [sign, act] } } }
`);
    const { sys } = machine();
    const key = "the secret `KEY`";
    const both = `the action \`acme/deploy@v1\`; ${key}`;
    const { out } = await towerline(sys, "jobs");
    expect(out.split("\n").map((line) => line.replace(/ +/g, " "))).toEqual([
      `w/there runs elsewhere · on local, boat · not here (${both})`,
      `w/here runs here · on local, boat · not on \`boat\` (${both})`,
      `w/none can't run here: the action \`acme/deploy@v1\` · on local, boat · nor on \`boat\` (${key})`,
      `w/same can't run here: ${key} · on local, boat`,
      `w/only can't run here: it can't run on \`boat\` (${both}) · on boat`,
      "",
    ]);
    const { jobs } = JSON.parse((await towerline(sys, "jobs", "--json")).out);
    const said = jobs.map((job: ProjectJob & { runsHere: boolean }) => [job.runsHere, job.blockers.length > 0]);
    expect(said).toEqual([[false, true], [true, false], ...Array(3).fill([false, true])]);
    expect(jobs[0]).not.toHaveProperty("barred");
    expect(jobs[0]).not.toHaveProperty("elsewhere");

    const run = (...args: string[]) => towerline(sys, "run", ...args);
    // Each by what keeps it from each target; for one target, or the same everywhere, plainly.
    const no = "towerline run: w/";
    expect((await run("--job", "w/none")).err).toBe(
      `${no}none can't run here (the action \`acme/deploy@v1\`), nor on \`boat\` (${key})\n`,
    );
    expect((await run("--job", "w/same")).err).toBe(`${no}same can't run here: ${key}\n`);
    expect((await run("--job", "w/only")).err).toBe(`${no}only can't run on \`boat\` (${both})\n`);
    expect((await run("--job", "w/there", "--on", "local")).err).toBe(`${no}there can't run here: ${both}\n`);
    expect((await run("--job", "w/here", "--on", "boat")).err).toBe(`${no}here can't run on \`boat\` (${both})\n`);
    expect(agent.queue.list()).toEqual([]);

    const here = await run("--job", "w/here");
    expect(here).toMatchObject({
      code: 0,
      err: expect.stringContaining(`w/here can't run on \`boat\` (${both}): it goes to local`),
    });
    const there = run("--job", "w/there");
    await until(() => boat.started.length === 1);
    boat.end(boat.started[0]?.id as string, {
      state: "passed",
      exitCode: 0,
      result: { result: "success", outputs: {} },
    });
    expect(await there).toMatchObject({
      code: 0,
      err: expect.stringContaining(`w/there can't run here (${both}): it goes to boat`),
    });
    expect(agent.queue.list().map((j) => [j.name, j.targets])).toEqual([
      ["w/here", ["local"]],
      ["w/there", ["boat"]],
    ]);
    // In the slot of another job it runs here, wherever it may go: refused.
    const nested = await run("--name", "outer", "--", ...sys.self, "run", "--job", "w/there");
    expect(nested.code).toBe(125);
    // Not in that of one that ended.
    const leftover = towerline({ ...sys, env: { ...sys.env, TOWERLINE_JOB: "gone" } }, "run", "--job", "w/there");
    await until(() => boat.started.length === 2);
    boat.end(boat.started[1]?.id as string, {
      state: "passed",
      exitCode: 0,
      result: { result: "success", outputs: {} },
    });
    expect((await leftover).code).toBe(0);
    // A target there isn't is a typo, not one that can't run it.
    settings("jobs:\n  w/here: { targets: [local, baot], on: { local: { skip: [sign, act] } } }\n");
    expect((await run("--job", "w/here")).err).toContain("w/here: no target is called `baot`");
    expect((await towerline(sys, "jobs")).out).toMatch(/w\/here +can't run here: no target is called `baot`/);
    settings("jobs:\n  w/there: { targets: [local, boat], on: { boat: { skip: [sign, act] } } }\n");
    // Its one able target not turned on: it says both.
    await agent.stop();
    agent = startAgent({ dir: home });
    expect((await run("--job", "w/there")).err).toMatch(/w\/there.*boat.*; it can't run here \(the action/);
    expect((await towerline(sys, "jobs")).out).toMatch(/w\/there +can't run here: the action/);
  });

  it("asks for a job's own size of machine, and sends it elsewhere when the plan there doesn't have it", async () => {
    const instabox = new FakeTarget("instabox", 4);
    instabox.sizes = ["4x8", "8x16"];
    agent = startAgent({ dir: home, targets: [instabox], followMs: 5 });
    const one = (id: string) => `  ${id}:\n    runs-on: ubuntu-latest\n    steps: [{run: 'true'}]\n`;
    workflow(`on: push\njobs:\n${["big", "only", "plain", "here"].map(one).join("")}`, "w.yml");
    settings(`defaults: { targets: [instabox, local], on: { instabox: { size: 4x8 } } }
jobs:
  w/big: { on: { instabox: { size: 8x16 } } }
  w/only: { targets: [instabox], on: { instabox: { size: 8x16 } } }
  w/here: { targets: [local] }
  do/lint: { run: 'true' }
`);
    const { sys } = machine();
    const listed = async () => (await towerline(sys, "jobs")).out.split("\n").map((line) => line.replace(/ +/g, " "));
    expect(await listed()).toEqual([
      "w/big runs here · on instabox, local · size 8x16 on instabox",
      "w/only runs elsewhere · on instabox · size 8x16 on instabox",
      "w/plain runs here · on instabox, local · size 4x8 on instabox",
      "w/here runs here",
      "do/lint runs here · on instabox, local · runs `true`",
      "",
    ]);
    const { jobs } = JSON.parse((await towerline(sys, "jobs", "--json")).out);
    expect(jobs.map((job: ProjectJob) => job.sizes)).toEqual([
      ...[{ instabox: "8x16" }, { instabox: "8x16" }, { instabox: "4x8" }, undefined, undefined],
    ]);
    const passed = { state: "passed", exitCode: 0, result: { result: "success", outputs: {} } } as const;
    const big = towerline(sys, "run", "--job", "w/big");
    await until(() => instabox.started.length === 1);
    expect(instabox.started[0]?.steps?.sizes).toEqual({ instabox: "8x16" });
    instabox.end(instabox.started[0]?.id as string, passed);
    expect((await big).code).toBe(0);

    instabox.sizes = ["4x8", "2x4"];
    const why = "on `instabox` (its plan has no box of 8 processors, 16 GB: it has 4x8, 2x4)";
    expect((await listed()).slice(0, 3)).toEqual([
      `w/big runs here · on instabox, local · size 8x16 on instabox · not ${why}`,
      `w/only can't run here: it can't run ${why} · on instabox · size 8x16 on instabox`,
      "w/plain runs here · on instabox, local · size 4x8 on instabox",
    ]);
    expect(await towerline(sys, "run", "--job", "w/only")).toMatchObject({
      code: 2,
      err: `towerline run: w/only can't run ${why}\n`,
    });
    const moved = await towerline(sys, "run", "--job", "w/big");
    expect(moved).toMatchObject({
      code: 0,
      err: expect.stringContaining(`w/big can't run ${why}: it goes to local`),
    });
    expect(agent.queue.list().map((j) => [j.name, j.target])).toEqual([
      ["w/big", "instabox"],
      ["w/big", "local"],
    ]);
  });

  it("runs a one-command job through the queue, with its env and TOWERLINE=1", async () => {
    agent = startAgent({ dir: home });
    workflow(MORE, "more.yml");
    settings(ROUTED);
    const { sys } = machine();
    const said = await towerline(sys, "run", "--job", "checks/lint");
    expect(said.code).toBe(0);
    expect(readFileSync(join(repo, "linted"), "utf8")).toBe("linted lint 1\n");
    expect(agent.queue.list()).toMatchObject([
      { name: "checks/lint", state: "passed", command: ["sh", "-c", expect.any(String)] },
    ]);
    settings(`jobs:\n  checks/fail: { run: 'exit 3', targets: [cloud] }\n`);
    expect((await towerline(sys, "run", "--job", "checks/fail")).err).toContain(
      "checks/fail doesn't run on this machine",
    );
    expect((await towerline(sys, "run", "--on", "local", "--job", "checks/fail")).code).toBe(3);
  });

  it("skips the steps it names, and lets those it allows run sudo", async () => {
    agent = startAgent({ dir: home });
    workflow(
      `on: push
jobs:
  s:
    runs-on: x
    steps:
      - id: secret
        if: \${{ fromJSON('not json') }}
        run: echo \${{ secrets.TOKEN }}
      - name: Root
        run: sudo sh -c 'echo "as root" > sudo'
      - if: \${{ env.TOWERLINE }}
        run: echo done > done
`,
      "s.yml",
    );
    // A sudo of the test's own first on PATH: never the machine's.
    const bin = join(home, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "sudo"), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
    const { sys } = machine({ env: { ...machine().sys.env, PATH: `${bin}:${process.env.PATH}` } });
    const listed = await towerline(sys, "jobs");
    expect(listed.out).toContain("s/s  can't run here: the secret `TOKEN`");
    expect(listed.out).toContain("step 2 runs `sudo`, which Towerline refuses");
    // Left out before its `if` is read: one that can't be read fails nothing. TOWERLINE stays Towerline's.
    settings("jobs:\n  s/s: { skip: [secret], sudo: true, env: { TOWERLINE: '' } }\n");
    const allowed = await towerline(sys, "jobs");
    expect(allowed.out).toBe("s/s  runs here · step 2 runs `sudo` (towerline.yml allows it)\n");
    const ran = await towerline(sys, "run", "--job", "s/s");
    expect(ran.code).toBe(0);
    expect(readFileSync(join(repo, "sudo"), "utf8")).toBe("as root\n");
    expect(readFileSync(join(repo, "done"), "utf8")).toBe("done\n");
    settings("jobs:\n  s/s: { skip: [secret] }\n");
    expect((await towerline(sys, "run", "--job", "s/s")).code).toBe(125);
    settings("jobs:\n  s/s: { skip: [nope] }\n");
    expect((await towerline(sys, "jobs")).err).toContain(
      "`jobs: s/s: skip`: .towerline/workflows/s.yml's `s/s` has no step `nope`",
    );
  });
});

describe("the files a job's steps keep", () => {
  /** As monoban's browser tests upload theirs: two folders, only when the job failed. */
  const e2e = (run: string, more = "") => `on: push
jobs:
  e2e:
    runs-on: ubuntu-latest
    steps:
      - run: ${JSON.stringify(run)}
      - name: Upload report
        if: failure()
        uses: actions/upload-artifact@v7
        with:
          name: report
          path: |
            web/report/
            web/results/
          retention-days: 7
${more}`;
  const fails =
    "mkdir -p web/report/data web/results; echo '<h1>red</h1>' > web/report/index.html; echo png > web/report/data/a.png; exit 3";
  const ran = () => (agent as Agent).queue.recent(1)[0]?.id as string;

  it("are there once it failed, wherever it says they are, and its end is its steps'", async () => {
    agent = startAgent({ dir: home });
    workflow(e2e(fails));
    const { sys } = machine();
    const failed = await towerline(sys, "run", "--job", "ci/e2e", "--log");
    const id = ran();
    expect(failed.code).toBe(3);
    const kept = `kept 2 files, 17 B: \`towerline files ${id}\` says where\n`;
    expect(failed.err).toContain(`towerline run: ${kept}`);
    const log = (await towerline(sys, "logs", id)).out;
    expect(log).toContain("towerline: step 2 of 2, Upload report: 2 files, 17 B, to keep as `report`\n");
    expect(log).toContain(`[towerline] ${kept}`);
    const top = join(paths(home).files, id);
    expect(await towerline(sys, "files", id)).toEqual({
      code: 0,
      out: `${top}\n   4 B  report/report/data/a.png\n  13 B  report/report/index.html\n`,
      err: "",
    });
    expect(readFileSync(join(top, "report/report/index.html"), "utf8")).toBe("<h1>red</h1>\n");
    expect(JSON.parse((await towerline(sys, "files", id, "--json")).out)).toEqual({
      schema: 1,
      job: id,
      folder: top,
      files: [
        { path: "report/report/data/a.png", size: 4 },
        { path: "report/report/index.html", size: 13 },
      ],
      left: 0,
    });
    // Its recipe for another machine never has this one's paths.
    expect(JSON.stringify((agent as Agent).queue.get(id))).not.toContain(".files");
  });

  it("are none when that step doesn't run, or the settings skip it", async () => {
    agent = startAgent({ dir: home });
    workflow(e2e("mkdir -p web/report; echo x > web/report/x"));
    const { sys } = machine();
    expect((await towerline(sys, "run", "--job", "ci/e2e")).code).toBe(0);
    const none = `towerline files: job \`${ran()}\` has none: its steps kept none (an \`actions/upload-artifact\` step does), or they are gone: files are kept 7 days, up to 1 GB in all, and those of jobs that failed go last\n`;
    expect(await towerline(sys, "files", ran())).toEqual({ code: 1, out: "", err: none });
    writeFileSync(join(repo, ".towerline", "towerline.yml"), "actions:\n  actions/upload-artifact: skip\n");
    workflow(e2e(fails));
    expect((await towerline(sys, "run", "--job", "ci/e2e", "--log")).code).toBe(3);
    const log = (await towerline(sys, "logs", ran())).out;
    expect(log).toContain("Upload report: skipped: `.towerline/towerline.yml` says to skip it");
    expect(existsSync(paths(home).files)).toBe(false);
  });

  it("fail their step as GitHub's would, and the job with it", async () => {
    agent = startAgent({ dir: home });
    workflow(e2e("exit 0", "      - uses: actions/upload-artifact@v7\n        with: { path: ../secrets }\n"));
    const { sys } = machine();
    const wrong = await towerline(sys, "run", "--job", "ci/e2e", "--log");
    expect(wrong.code).toBe(1);
    const log = (await towerline(sys, "logs", ran())).out;
    expect(log).toContain("step 3 of 3, actions/upload-artifact@v7: `../secrets` has a `.` or a `..` in it");
    // It packed nothing: there is nothing to say of it.
    expect(wrong.err).not.toContain("kept");
  });

  it("aren't kept, which is said, when it runs in another job's slot", async () => {
    agent = startAgent({ dir: home });
    workflow(e2e(fails));
    const { sys } = machine();
    const nested = [...sys.self, "run", "--job", "ci/e2e"];
    const outer = await towerline(sys, "run", "--name", "outer", "--log", "--", ...nested);
    expect(outer.code).toBe(3);
    expect((await towerline(sys, "logs", ran())).out).toContain(
      "the files its steps named aren't kept: it ran in its job's slot, not as a job of its own",
    );
    expect((await towerline(sys, "files", ran())).code).toBe(1);
  });

  it("aren't kept when they can't be, which costs the job nothing", async () => {
    agent = startAgent({ dir: home });
    workflow(e2e(fails));
    const { sys } = machine();
    writeFileSync(paths(home).files, "a file where the folder goes");
    const failed = await towerline(sys, "run", "--job", "ci/e2e");
    expect(failed.code).toBe(3);
    expect(failed.err).toContain("towerline run: its files couldn't be kept: ");
    expect((agent as Agent).queue.get(ran())).toMatchObject({ state: "failed", exitCode: 3 });
  });
});

describe("towerline run --set", () => {
  const settings = (text: string) => writeFileSync(join(repo, ".towerline", "towerline.yml"), text);
  const SETS = `jobs:
  checks/lint: { run: 'echo linted >> linted' }
sets:
  pre-push: [ci/changes, ci/test, checks/lint]
  mixed: [ci/broken, checks/lint, ci/test]
`;

  it("is parsed: a set's name, no job, no command, no name", () => {
    expect(parseRun(["--set", "pre-push"])).toEqual({ set: "pre-push", command: [] });
    expect(parseRun(["--set", "a b"])).toContain("`--set` is a set's name");
    expect(parseRun(["--set", "p", "--job", "ci/x"])).toContain("give it no `--job`");
    expect(parseRun(["--set", "p", "--", "x"])).toContain("give it no command");
    expect(parseRun(["--set", "p", "--name", "x"])).toContain("give it no `--name`");
  });

  it("lists the most of its jobs at once on a target, and says when the target runs fewer", async () => {
    agent = startAgent({ dir: home, targets: [new FakeTarget("instabox", 1)] });
    workflow(CI);
    settings(`${SETS}targets:\n  instabox: { max_jobs: 5 }\n`);
    const { sys } = machine();
    const listed = await towerline(sys, "jobs");
    expect(listed.out).toContain("target instabox: at most 5 of its jobs at once\n");
    const note = "`targets: instabox: max_jobs` is 5, but `instabox` runs 1 at a time here: 1 it is";
    expect(listed.err).toContain(`towerline jobs: ${note}\n`);
    expect(JSON.parse((await towerline(sys, "jobs", "--json")).out).maxJobs).toEqual({ instabox: 5 });
    // A run says it once, and goes on.
    const ran = await towerline(sys, "run", "--set", "pre-push");
    expect(ran.code).toBe(0);
    expect(ran.err.split(note).length - 1).toBe(1);
    const one = await towerline(sys, "run", "--job", "ci/test");
    expect(one.err).toContain(`towerline run: ${note}\n`);
  });

  it("warns once of `here` in the settings, whichever of its jobs run, and runs them as before", async () => {
    agent = startAgent({ dir: home });
    mkdirSync(join(repo, ".towerline"), { recursive: true });
    settings(`defaults: { targets: [here] }\n${SETS.replace("}", ", on: { here: { locks: [cache] } } }")}`);
    committed(CI);
    const { sys } = machine();
    const warned = (err: string) =>
      err
        .split("\n")
        .filter((line) => line.includes("a later version"))
        .map((line) => line.replace(/ stops working.*: write /, " > "));
    const both = (command: string) => [
      `towerline ${command}: warning: .towerline/towerline.yml: \`here\` in \`targets\` > \`local\`, and \`labels\` when not every machine of yours can run it (\`towerline machines label\` gives a machine its labels)`,
      `towerline ${command}: warning: .towerline/towerline.yml: \`on: here\` > \`on: local\`, which holds on each of your machines`,
    ];
    // No problem, which would refuse every run.
    const listed = await towerline(sys, "jobs");
    expect([listed.code, warned(listed.err)]).toEqual([0, both("jobs")]);
    expect(await towerline(sys, "jobs", "--json")).toMatchObject({
      code: 0,
      out: expect.stringContaining('"problems":[]'),
    });
    for (const args of [
      ["--set", "pre-push"],
      ["--job", "ci/changes"],
      ["--on", "here", "--job", "ci/changes"],
    ]) {
      const ran = await towerline(sys, "run", ...args);
      expect([args, ran.code, warned(ran.err)]).toEqual([args, 0, both("run")]);
    }
    const lint = agent.queue.list().find((job) => job.name === "checks/lint");
    expect(lint).toMatchObject({ targets: ["local"], locksOn: { local: ["cache"] } });
    // In the background, where it is queued: not again by its run.
    const queued = agent.queue.list().length;
    const back = await towerline(sys, "run", "--detach", "--job", "checks/lint");
    expect([back.code, warned(back.err)]).toEqual([0, both("run")]);
    await until(() => (agent as Agent).queue.list().filter((job) => job.state === "passed").length > queued);
    expect(warned(readFileSync(paths(home).detachedLog, "utf8"))).toEqual([]);
  });

  it("warns of nothing for `--on here`, which takes what `on: local` says", async () => {
    const instabox = new FakeTarget("instabox", 1);
    agent = startAgent({ dir: home, targets: [instabox], followMs: 5 });
    workflow(CI);
    settings(`jobs:
  ci/changes: { targets: [instabox], locks: [staging], on: { local: { locks: ["web:db"] } } }
`);
    const { sys } = machine();
    const ran = await towerline(sys, "run", "--on", "here", "--job", "ci/changes");
    expect(ran.code).toBe(0);
    expect(ran.err).not.toContain("warning");
    expect(agent.queue.list().map((job) => [job.name, job.targets, job.locks, job.locksOn])).toEqual([
      ["ci/changes", ["local"], ["staging"], { local: ["web:db"] }],
    ]);
    expect(instabox.started).toEqual([]);
  });

  it("warns once of a target that can't run jobs, which its jobs pass over, and gives no job a key", async () => {
    const boat = new FakeTarget("boat", 1);
    boat.away = "it isn't signed in";
    boat.key = { variable: "CI_BOAT_KEY", set: false };
    agent = startAgent({ dir: home, targets: [boat] });
    workflow(CI);
    settings(`jobs:
  ci/changes: { targets: [boat, local] }
  ci/test: { targets: [boat, local] }
  checks/keys: { run: 'echo "key \${CI_BOAT_KEY-none}"' }
sets:
  all: [ci/changes, ci/test, checks/keys]
`);
    const { sys } = machine({ env: { ...machine().sys.env, CI_BOAT_KEY: "k3y" } });
    const warning =
      "warning: `boat` is passed over: it can't run jobs now: it isn't signed in (`CI_BOAT_KEY` is set here, but the agent started without it: `towerline agent restart` gives it)";
    expect((await towerline(sys, "jobs")).out).toContain(warning);
    const ran = await towerline(sys, "run", "--set", "all", "--log");
    expect(ran.code).toBe(0);
    expect(ran.err.split(warning).length - 1).toBe(1);
    // One job that needs another, both listing it: once too.
    const one = await towerline(sys, "run", "--job", "ci/test");
    expect(one.err.split(warning).length - 1).toBe(1);
    const keys = agent.queue.list().find((j) => j.name === "checks/keys");
    expect((await towerline(sys, "logs", keys?.id as string)).out).toContain("key none\n");
    // Only there: refused, with the same words.
    const only = await towerline(sys, "run", "--on", "boat", "--job", "ci/changes");
    expect(only.code).toBe(2);
    expect(only.err).toContain("`boat` can't run jobs now: it isn't signed in (`CI_BOAT_KEY` is set here");
  });

  it("runs none of them here on a machine with 0 slots: elsewhere when it can, else refused before any is queued", async () => {
    const boat = new FakeTarget("boat", 2);
    workflow(CI);
    settings(`jobs:
  ci/changes: { targets: [local, boat] }
  checks/lint: { run: 'true', targets: [local, boat] }
sets:
  both: [ci/changes, checks/lint]
`);
    const { TOWERLINE_TARGETS: _, ...env } = machine().sys.env;
    const { sys } = machine({ env });
    const why = "`local` can't run jobs now: this machine runs no jobs itself: it has 0 slots";
    const listed = async () => (await towerline(sys, "jobs")).out;
    // The same with no agent, from config.json, and with one.
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config.json"), '{"slots": 0, "targets": ["boat"]}');
    expect(await listed()).toMatch(/ci\/changes +runs elsewhere · on local, boat\n/);
    expect(await listed()).toContain(`can't run here: ${why}`);
    agent = startAgent({ dir: home, targets: [boat], followMs: 5 });
    expect(await listed()).toMatch(/ci\/changes +runs elsewhere · on local, boat\n/);
    expect(await listed()).toContain(`can't run here: ${why}`);
    const json = JSON.parse((await towerline(sys, "jobs", "--json")).out);
    expect(json.jobs.find((j: { key: string }) => j.key === "ci/changes").runsHere).toBe(false);
    expect(await towerline(sys, "run", "--set", "both")).toMatchObject({ code: 2, err: expect.stringContaining(why) });
    expect(await towerline(sys, "run", "--", "true")).toMatchObject({
      code: 2,
      err: expect.stringContaining("`local` doesn't take it: this machine runs no jobs itself"),
    });
    // With its other target unable too, that one says why.
    boat.unavailable = () => "it isn't signed in";
    const neither = await towerline(sys, "run", "--job", "ci/changes");
    expect(neither).toMatchObject({ code: 2, err: expect.stringContaining("`boat` can't run jobs now: it isn't") });
    boat.unavailable = () => undefined;
    expect(agent.queue.list()).toEqual([]);
    const ran = towerline(sys, "run", "--job", "ci/changes");
    await until(() => boat.started.length >= 1);
    boat.end(boat.started[0]?.id as string, {
      state: "passed",
      exitCode: 0,
      result: { result: "success", outputs: {} },
    });
    const { code, err } = await ran;
    expect(code).toBe(0);
    // Its own settings say so: no warning at each run.
    expect(err).not.toContain("passed over");
  });

  it("says each target in the agent's status: ready and with what sign-in, or why not, and those not turned on", async () => {
    const boat = new FakeTarget("boat", 2);
    boat.key = { variable: "CI_BOAT_KEY", set: true };
    const instabox = new FakeTarget("instabox", 1);
    instabox.key = { variable: "CI_INSTABOX_KEY", set: false };
    const cloud = new FakeTarget("cloud", 3);
    const celesto = new FakeTarget("celesto", 10);
    celesto.key = { variable: "CI_CELESTO_KEY", set: true, saved: { at: 1, ends: "7f3a" } };
    agent = startAgent({ dir: home, targets: [boat, instabox, cloud, celesto] });
    const { sys } = machine();
    const said = (await towerline(sys, "agent", "status")).out;
    expect(said).toContain("target boat: ready, with the key in `CI_BOAT_KEY`, at most 2 at a time\n");
    expect(said).toContain("target instabox: ready, with its CLI's own sign-in, at most 1 at a time\n");
    expect(said).toContain("target cloud: ready, at most 3 at a time\n");
    expect(said).toContain(
      "target celesto: ready, with the key saved here, which ends in 7f3a, at most 10 at a time\n",
    );
    expect(said).toContain("not turned on: github (`towerline config add targets github` turns it on)\n");
    boat.away = "Boat refused the key in `CI_BOAT_KEY`";
    expect((await towerline(sys, "agent", "status")).out).toContain(
      "target boat: can't run jobs now: Boat refused the key in `CI_BOAT_KEY`\n",
    );
  });

  it("runs each of its jobs in order, those several need once, and lists the sets", async () => {
    agent = startAgent({ dir: home });
    workflow(CI);
    settings(`${SETS}watch:\n  main: pre-push\n  "*": pre-push\n  "bot/*": false\n`);
    const { sys } = machine();
    const listed = await towerline(sys, "jobs");
    expect(listed.out).toContain("set pre-push: ci/changes, ci/test, checks/lint\n");
    expect(listed.out).toContain("watch main: its new commits run the set pre-push (while the agent runs)\n");
    expect(listed.out).toContain(
      "watch *: new commits of the branches it matches run the set pre-push (while the agent runs)\n",
    );
    expect(listed.out).toContain("watch bot/*: not watched\n");
    expect(JSON.parse((await towerline(sys, "jobs", "--json")).out).watch).toEqual({
      main: "pre-push",
      "*": "pre-push",
      "bot/*": false,
    });
    expect(JSON.parse((await towerline(sys, "jobs", "--json")).out).sets).toEqual({
      "pre-push": ["ci/changes", "ci/test", "checks/lint"],
      mixed: ["ci/broken", "checks/lint", "ci/test"],
    });
    expect((await towerline(sys, "run", "--set", "pre-push")).code).toBe(0);
    expect(agent.queue.list().map((j) => [j.name, j.state])).toEqual([
      ["ci/changes", "passed"],
      ["ci/test (1)", "passed"],
      ["ci/test (2)", "passed"],
      ["checks/lint", "passed"],
    ]);
  });

  it("runs them all when one fails, and exits with the first failure's code", async () => {
    agent = startAgent({ dir: home });
    workflow(CI);
    settings(SETS);
    const { sys } = machine();
    expect((await towerline(sys, "run", "--set", "mixed")).code).toBe(4);
    expect(agent.queue.list().map((j) => [j.name, j.state])).toEqual([
      ["ci/broken", "failed"],
      ["checks/lint", "passed"],
      ["ci/changes", "passed"],
      ["ci/test (1)", "passed"],
      ["ci/test (2)", "passed"],
    ]);
    // A command's 143 is its failure, not a stop: the rest still run.
    settings(
      `${SETS}  odd: [checks/odd, checks/lint]\n`.replace("jobs:\n", "jobs:\n  checks/odd: { run: 'exit 143' }\n"),
    );
    expect((await towerline(sys, "run", "--set", "odd")).code).toBe(143);
    expect(
      agent.queue
        .list()
        .slice(-2)
        .map((j) => [j.name, j.state]),
    ).toEqual([
      ["checks/odd", "failed"],
      ["checks/lint", "passed"],
    ]);
  });

  it("goes on when one of its jobs is canceled, however its command exits, without those that need it", async () => {
    agent = startAgent({ dir: home });
    workflow(CI);
    settings(
      `${SETS}  stop: [checks/trap, checks/lint]\n`.replace(
        "jobs:\n",
        "jobs:\n  checks/trap: { run: \"trap 'exit 1' TERM; touch trapped; while :; do sleep 0.05; done\" }\n",
      ),
    );
    const { sys } = machine();
    const running = towerline(sys, "run", "--set", "stop");
    // Canceled once its trap is set (it says so with a file).
    await until(() => existsSync(join(repo, "trapped")));
    const id = agent.queue.list("running").find((j) => j.name === "checks/trap")?.id as string;
    expect(id).toBeDefined();
    await new AgentClient(paths(home).socket).request("POST", `/v1/jobs/${id}/cancel`);
    expect((await running).code).toBe(1);
    expect(agent.queue.list().map((j) => [j.name, j.state])).toEqual([
      ["checks/trap", "canceled"],
      ["checks/lint", "passed"],
    ]);
    // A workflow's job that needs it is skipped, and its command's 0 doesn't make a canceled job pass.
    rmSync(join(repo, "trapped"));
    workflow(
      "on: push\njobs:\n  first:\n    runs-on: x\n    steps: [{run: \"trap 'exit 0' TERM; touch trapped; while :; do sleep 0.05; done\"}]\n  then:\n    needs: first\n    runs-on: x\n    steps: [{run: touch never}]\n  last:\n    runs-on: x\n    steps: [{run: touch last}]\n",
      "c.yml",
    );
    settings("sets:\n  c: [c/then, c/last]\n");
    const again = towerline(sys, "run", "--set", "c");
    await until(() => existsSync(join(repo, "trapped")));
    const first = agent.queue.list("running").find((j) => j.name === "c/first")?.id as string;
    await new AgentClient(paths(home).socket).request("POST", `/v1/jobs/${first}/cancel`);
    const ended = await again;
    expect(ended.code).toBe(143);
    expect(ended.err).toContain("c/then: skipped (a job it needs didn't pass)");
    expect(existsSync(join(repo, "never"))).toBe(false);
    expect(existsSync(join(repo, "last"))).toBe(true);
  });

  it("stops when it is stopped itself, however the job's command exits", async () => {
    agent = startAgent({ dir: home });
    workflow(CI);
    settings(
      `${SETS}  stop: [checks/calm, checks/lint]\n`.replace(
        "jobs:\n",
        "jobs:\n  checks/calm: { run: \"trap 'exit 0' TERM; touch calm; while :; do sleep 0.05; done\" }\n",
      ),
    );
    const { sys, signal } = machine();
    const running = towerline(sys, "run", "--set", "stop");
    // Signalled once its command runs (it says so with a file).
    const started = async () => {
      await until(() => existsSync(join(repo, "calm")));
      expect(existsSync(join(repo, "calm"))).toBe(true);
      rmSync(join(repo, "calm"));
    };
    await started();
    signal("SIGTERM");
    expect((await running).code).toBe(143);
    expect(agent.queue.list().map((j) => j.name)).toEqual(["checks/calm"]);
    // One job, not a set: its command's own code, as a run's.
    const alone = towerline(sys, "run", "--job", "checks/calm");
    await started();
    signal("SIGTERM");
    expect((await alone).code).toBe(0);
  });

  it("queues no job once it is stopped, as if it had left the queue", async () => {
    agent = startAgent({ dir: home });
    const { sys } = machine();
    let err = "";
    const io = { out: () => {}, err: (t: string) => (err += t) };
    const stopped = { yes: true, signal: "SIGTERM" as const };
    expect(await runHere({ command: ["true"], stopped }, io, sys, home)).toBe(143);
    expect(err).toBe("towerline run: stopped (SIGTERM): not queued\n");
    expect(agent.queue.list()).toEqual([]);
  });

  it("says what is wrong: no repository, no such set, a set naming no job", async () => {
    workflow(CI);
    const { sys } = machine();
    expect(await towerline(sys, "run", "--set", "pre-push")).toMatchObject({
      code: 2,
      err: expect.stringContaining("no set `pre-push` in .towerline/towerline.yml (it has no `sets:`)"),
    });
    settings(SETS);
    expect((await towerline(sys, "run", "--set", "nope")).err).toContain("its sets: pre-push, mixed");
    // Only its own: a name every object has is no set.
    expect(await towerline(sys, "run", "--set", "toString")).toMatchObject({
      code: 2,
      err: expect.stringContaining("no set `toString`"),
    });
    expect((await towerline(machine({ cwd: tmpdir() }).sys, "run", "--set", "p")).err).toContain(
      "run it in a git repository",
    );
    // Each of its jobs checked before the first is queued: one the agent can't take stops it whole, at once.
    agent = startAgent({ dir: home });
    settings(
      `${SETS}  heavy: [ci/changes, checks/heavy]\n`.replace(
        "jobs:\n",
        "jobs:\n  checks/heavy: { run: 'true', weight: 9 }\n",
      ),
    );
    expect(await towerline(sys, "run", "--set", "heavy")).toMatchObject({
      code: 2,
      err: expect.stringContaining("checks/heavy: its weight, 9, is more than any of its targets takes"),
    });
    expect(agent.queue.list()).toEqual([]);
    settings(`${SETS}  bad: [ci/gone]\n`);
    expect(await towerline(sys, "run", "--set", "bad")).toMatchObject({
      code: 2,
      err: expect.stringContaining("`sets: bad`: `ci/gone` names no job"),
    });
  });

  it("queues a set for a commit and returns; the background run runs them all", async () => {
    agent = startAgent({ dir: home });
    mkdirSync(join(repo, ".towerline"), { recursive: true });
    settings(SETS);
    const { sha } = committed(CI);
    const { sys } = machine();
    const { code, err } = await towerline(sys, "run", "--detach", "--set", "pre-push");
    expect(code).toBe(0);
    expect(err).toContain(`ci/changes at ${sha.slice(0, 12)}`);
    expect(err).toContain("the rest of pre-push is queued with it, each job once those it needs ended");
    await until(() => (agent as Agent).queue.list().filter((j) => j.state === "passed").length >= 4);
    // The lint needs nothing: it is queued with the first, before the tests, which wait for what they need.
    expect(agent.queue.list().map((j) => [j.name, j.state, j.commit])).toEqual([
      ["ci/changes", "passed", sha],
      ["checks/lint", "passed", sha],
      ["ci/test (1)", "passed", sha],
      ["ci/test (2)", "passed", sha],
    ]);
    // It waited behind its run's own jobs only: nothing to say.
    expect(readFileSync(paths(home).detachedLog, "utf8")).not.toContain("waiting for a slot");
    expect(await towerline(sys, "run", "--detach", "--set", "nope")).toMatchObject({ code: 2 });
  });
});

describe("a run's jobs, together", () => {
  const settings = (text: string) => writeFileSync(join(repo, ".towerline", "towerline.yml"), text);
  const passed = { state: "passed" as const, exitCode: 0, result: { result: "success" as const, outputs: {} } };
  const failed = (exitCode: number) => ({
    state: "failed" as const,
    exitCode,
    result: { result: "failure" as const, outputs: {} },
  });
  const states = () => agent?.queue.list().map((j) => [j.name, j.state, j.target]);
  const named = (name: string) => agent?.queue.list().find((j) => j.name === name);

  /** The background run of `--detach`, in this process: its jobs run in checkouts of the commit. */
  function background(...args: string[]) {
    const { sys, signal } = machine();
    const ready = join(home, `ready-${crypto.randomUUID()}`);
    const there = { ...sys, env: { ...sys.env, [DETACHED_ENV]: ready } };
    return { done: towerline(there, "run", ...args), signal, ready };
  }

  it("go to every target with room at once, here and elsewhere, and wait where there is none", async () => {
    // This machine with 2 slots, and three clouds of 1, which have no room for the last.
    const github = new FakeTarget("github", 1);
    const [instabox, boat] = [new FakeTarget("instabox", 1), new FakeTarget("boat", 1)];
    agent = startAgent({ dir: home, slots: 2, targets: [github, instabox, boat], followMs: 5 });
    const go = join(home, "go");
    const step = `touch "${home}/ran-$GITHUB_JOB"; until [ -e "${go}" ]; do sleep 0.02; done`;
    const job = (id: string) => `  ${id}:\n    runs-on: ubuntu-latest\n    steps: [{run: '${step}'}]\n`;
    // Two workflows with a job of the same id: each its own recipe and result.
    workflow(`on: push\njobs:\n${job("same")}${job("d")}`, "cloud.yml");
    settings(`defaults: { targets: [local, github] }
jobs:
  cloud/same: { targets: [instabox, boat] }
  cloud/d: { targets: [instabox, boat] }
  cloud2/e: { targets: [instabox, boat] }
sets:
  all: [ci/a, ci/b, ci/same, cloud/same, cloud/d, cloud2/e]
`);
    workflow(`on: push\njobs:\n${job("e")}`, "cloud2.yml");
    const { sha } = committed(`on: push\njobs:\n${job("a")}${job("b")}${job("same")}`);
    const { done } = background("--set", "all", "--commit", sha);
    const { queue } = agent;
    await until(() => queue.list().length === 6 && queue.list("running").length === 5);
    expect(states()).toEqual([
      ["ci/a", "running", "local"],
      ["ci/b", "running", "local"],
      ["ci/same", "running", "github"],
      ["cloud/same", "running", "instabox"],
      ["cloud/d", "running", "boat"],
      // No room for it anywhere it may go.
      ["cloud2/e", "queued", null],
    ]);
    await until(() => github.started.length === 1 && instabox.started.length === 1 && boat.started.length === 1);
    expect((github.started[0]?.steps?.spec as { file: string }).file).toBe(join(WORKFLOWS_DIR, "ci.yml"));
    expect((instabox.started[0]?.steps?.spec as { file: string }).file).toBe(join(WORKFLOWS_DIR, "cloud.yml"));
    // The first with room takes it.
    boat.end(boat.started[0]?.id as string, passed);
    await until(() => boat.started.length === 2);
    expect(boat.started[1]?.name).toBe("cloud2/e");
    github.end(github.started[0]?.id as string, passed);
    instabox.end(instabox.started[0]?.id as string, passed);
    boat.end(boat.started[1]?.id as string, passed);
    writeFileSync(go, "");
    expect((await done).code).toBe(0);
    expect(agent.queue.list().every((j) => j.state === "passed")).toBe(true);
  });

  const toCome = async () =>
    (await towerline(machine().sys, "ls")).out.split("\n").filter((l) => l.includes("to come"));
  /** Waits until `ls` lists these jobs to come, by what it says of each. */
  async function comes(...lines: RegExp[]) {
    await until(`the jobs to come to be ${lines.join(", ")}`, async () => {
      const said = await toCome();
      return said.length === lines.length && lines.every((line, i) => line.test(said[i] as string));
    });
  }

  it("are said by ls before they are queued, with the jobs they wait for, until they are queued or skipped", async () => {
    const [instabox] = [new FakeTarget("instabox", 1)];
    agent = startAgent({ dir: home, targets: [instabox], followMs: 5 });
    settings("jobs:\n  ci/e2e: { targets: [boat, instabox, local] }\n  ci/last: { targets: [instabox] }\n");
    const go = join(home, "go");
    const { sha } = committed(`on: push
jobs:
  changes: { runs-on: ubuntu-latest, steps: [{ run: 'until [ -e "${go}" ]; do sleep 0.02; done' }] }
  e2e: { needs: changes, runs-on: ubuntu-latest, steps: [{ run: "true" }] }
  never: { needs: changes, if: "false", runs-on: ubuntu-latest, steps: [{ run: "true" }] }
  last: { needs: [e2e, never], if: always(), runs-on: ubuntu-latest, steps: [{ run: "true" }] }
`);
    const { done } = background("--job", "ci/last", "--commit", sha, "--branch", "b");
    // Under the first target there is here: `boat` isn't.
    await comes(
      /ci\/never +after ci\/changes \(running\) {2}b$/,
      /ci\/e2e +after ci\/changes/,
      /ci\/last +after ci\/e2e, ci\/never/,
    );
    const { targets } = JSON.parse((await towerline(machine().sys, "ls", "--json")).out);
    expect(targets).toMatchObject([
      { name: "local", toCome: [{ name: "ci/never" }] },
      { name: "instabox", room: 1, toCome: [{ name: "ci/e2e", targets: ["instabox", "local"], commit: sha }, {}] },
    ]);
    writeFileSync(go, "");
    await until(() => instabox.started.length === 1);
    await comes(/ci\/last +after ci\/e2e \(running\)/);
    instabox.end(instabox.started[0]?.id as string, passed);
    await until(() => instabox.started.length === 2);
    await comes();
    instabox.end(instabox.started[1]?.id as string, passed);
    expect((await done).code).toBe(0);
  });

  it("aren't queued once their run is stopped while the agent doesn't answer, and it ends at once", async () => {
    settings("sets: { all: [ci/a] }\n");
    workflow("on: push\njobs:\n  a: { runs-on: ubuntu-latest, steps: [{ run: echo }] }\n");
    const { sys, signal } = machine();
    const asked: string[] = [];
    const heard = Promise.withResolvers<void>();
    // It answers as the run looks at where its jobs go, and never again: the run is stopped as it asks then.
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const mute = Bun.serve({
      unix: paths(home).socket,
      ...({ idleTimeout: 0 } as object),
      fetch: (req) => {
        asked.push(new URL(req.url).pathname);
        if (asked.length === 1) {
          return Response.json({ api: 1, version: "1", pid: 1, startedAt: 0, slots: 1, running: 0, queued: 0 });
        }
        signal("SIGINT");
        heard.resolve();
        return new Promise<Response>(() => {});
      },
    });
    try {
      const running = towerline(sys, "run", "--set", "all");
      await heard.promise;
      const from = performance.now();
      expect((await running).code).toBe(130);
      // Not after the 5 seconds an agent has to answer.
      expect(performance.now() - from).toBeLessThan(4500);
      expect(asked).toEqual(["/v1/agent", "/v1/agent"]);
    } finally {
      mute.stop(true);
    }
  });

  it("wait for their turn in the foreground, and are no longer to come once their run is stopped, or is gone", async () => {
    agent = startAgent({ dir: home });
    settings("sets: { all: [ci/a, ci/b] }\n");
    const wait = "{ runs-on: ubuntu-latest, steps: [{ run: sleep 300 }] }";
    workflow(`on: push\njobs:\n  a: ${wait}\n  b: ${wait}\n`);
    const { sys, signal } = machine();
    const stopped = towerline(sys, "run", "--set", "all");
    await comes(/ci\/b +after ci\/a \(running\)/);
    signal("SIGTERM");
    expect((await stopped).code).toBe(143);
    await comes();
    // Killed, it says nothing: its connection closes.
    const env = { ...process.env, TOWERLINE_HOME: home, TOWERLINE_JOB: "", TOWERLINE_NOTIFY: "0" };
    const killed = Bun.spawn([...sys.self, "run", "--set", "all"], { cwd: sys.cwd, env, stderr: "ignore" });
    await comes(/ci\/b +after ci\/a \(running\)/);
    const child = agent.queue.list("running")[0]?.command as string[];
    killed.kill("SIGKILL");
    await comes();
    Bun.spawnSync(["pkill", "-f", child.at(-1) as string]);
  });

  it("queue a job that two of them need once, and each with its outputs", async () => {
    const target = new FakeTarget("cloud", 3);
    agent = startAgent({ dir: home, targets: [target], followMs: 5 });
    workflow(
      "on: push\njobs:\n  first:\n    runs-on: x\n    outputs: { v: '${{ steps.s.outputs.v }}' }\n    steps: [{id: s, run: echo}]\n  one:\n    needs: first\n    runs-on: x\n    steps: [{run: echo}]\n  two:\n    needs: first\n    runs-on: x\n    steps: [{run: echo}]\n",
      "n.yml",
    );
    settings("defaults: { targets: [cloud] }\nsets:\n  both: [n/one, n/two]\n");
    const ran = towerline(machine().sys, "run", "--set", "both");
    await until(() => target.started.length === 1);
    target.end(target.started[0]?.id as string, {
      ...passed,
      result: { result: "success", outputs: { v: "7" } },
    });
    // Both at once then, in the set's order.
    await until(() => target.started.length === 3);
    expect(target.started.map((j) => j.name)).toEqual(["n/first", "n/one", "n/two"]);
    for (const job of target.started.slice(1)) {
      expect((job.steps?.spec as { needs: unknown }).needs).toEqual({
        first: { result: "success", outputs: { v: "7" } },
      });
      target.end(job.id, passed);
    }
    expect((await ran).code).toBe(0);
  });

  it("exit with the code of the first that failed in the set's order, whichever ended first", async () => {
    const target = new FakeTarget("cloud", 2);
    agent = startAgent({ dir: home, targets: [target], followMs: 5 });
    workflow(
      "on: push\njobs:\n  one:\n    runs-on: x\n    steps: [{run: echo}]\n  two:\n    runs-on: x\n    steps: [{run: echo}]\n",
      "n.yml",
    );
    settings("defaults: { targets: [cloud] }\nsets:\n  both: [n/one, n/two]\n");
    const ran = towerline(machine().sys, "run", "--set", "both");
    await until(() => target.started.length === 2);
    target.end(named("n/two")?.id as string, failed(7));
    await until(() => named("n/two")?.state === "failed");
    target.end(named("n/one")?.id as string, failed(4));
    expect((await ran).code).toBe(4);
  });

  it("take turns on this machine in the foreground, whatever its slots, beside those elsewhere, whose logs wait", async () => {
    const target = new FakeTarget("cloud", 1);
    agent = startAgent({ dir: home, slots: 4, targets: [target], followMs: 5 });
    workflow("on: push\njobs:\n  away:\n    runs-on: x\n    steps: [{run: echo}]\n", "n.yml");
    // Each would fail if another ran in the working tree with it.
    const alone = "mkdir alone && touch ran-$0 && until [ -e go ]; do sleep 0.02; done; rmdir alone";
    settings(`jobs:
  n/away: { targets: [cloud] }
  checks/one: { run: '${alone.replace("$0", "one")}' }
  checks/two: { run: '${alone.replace("$0", "two")}' }
sets:
  all: [checks/one, checks/two, n/away]
`);
    const { sys } = machine();
    const out: string[] = [];
    const ran = cli(["run", "--set", "all"], { out: (t) => void out.push(t), err: () => {} }, sys);
    await until(() => target.started.length === 1 && existsSync(join(repo, "ran-one")));
    expect(states()).toEqual([
      ["checks/one", "running", "local"],
      ["n/away", "running", "cloud"],
    ]);
    target.end(target.started[0]?.id as string, passed, "the log there\n");
    await until(() => named("n/away")?.state === "passed");
    expect(out).toEqual([]);
    writeFileSync(join(repo, "go"), "");
    expect(await ran).toBe(0);
    expect(existsSync(join(repo, "ran-two"))).toBe(true);
    expect(out.join("")).toEndWith("the log there\n");
  });

  it("take turns in the slot of the job that started them", async () => {
    agent = startAgent({ dir: home, targets: [new FakeTarget("cloud", 4)] });
    const step = "mkdir alone; sleep 0.05; rmdir alone";
    workflow(
      `on: push\njobs:\n  one:\n    runs-on: x\n    steps: [{run: ${step}}]\n  two:\n    runs-on: x\n    steps: [{run: ${step}}]\n`,
      "n.yml",
    );
    settings("defaults: { targets: [cloud] }\nsets:\n  both: [n/one, n/two]\n");
    const { sys } = machine();
    const nested = [...sys.self, "run", "--set", "both"];
    expect((await towerline(sys, "run", "--name", "outer", "--", ...nested)).code).toBe(0);
    expect(states()).toEqual([["outer", "passed", "local"]]);
  });

  const matrix = (strategy: string, step = "echo") =>
    workflow(
      `on: push\njobs:\n  m:\n    runs-on: x\n    strategy: ${strategy}\n    steps: [{run: ${JSON.stringify(step)}}]\n  other:\n    runs-on: x\n    steps: [{run: echo}]\n`,
      "n.yml",
    );

  it("run a matrix's entries together, as many as its max-parallel says", async () => {
    const target = new FakeTarget("cloud", 4);
    agent = startAgent({ dir: home, targets: [target], followMs: 5 });
    matrix("{ max-parallel: 2, matrix: { n: [1, 2, 3] } }");
    settings("defaults: { targets: [cloud] }\n");
    const ran = towerline(machine().sys, "run", "--job", "n/m");
    await until(() => target.started.length === 2);
    // The target has room for the third: its job doesn't let it come yet.
    expect(agent.queue.list().map((j) => j.name)).toEqual(["n/m (1)", "n/m (2)"]);
    target.end(target.started[1]?.id as string, passed);
    await until(() => target.started.length === 3);
    for (const { id } of target.started) if (agent.queue.get(id)?.state === "running") target.end(id, passed);
    expect((await ran).code).toBe(0);
  });

  it("cancel a matrix's other entries when one fails, wherever they run or wait, and go on with the rest", async () => {
    const [mine, other] = process.platform === "darwin" ? ["macos", "ubuntu"] : ["ubuntu", "macos"];
    const box = new FakeTarget("box", 2, [other === "macos" ? "macos" : "linux"]);
    const cloud = new FakeTarget("cloud", 1);
    agent = startAgent({ dir: home, targets: [box, cloud], followMs: 5 });
    workflow(
      `on: push\njobs:\n  m:\n    runs-on: "\${{ matrix.os }}-latest"\n    strategy:\n      matrix:\n        include: [{os: ${mine}, n: 1}, {os: ${other}, n: 2}, {os: ${other}, n: 3}, {os: ${other}, n: 4}]\n    steps: [{run: "touch here; while :; do sleep 0.02; done"}]\n  other:\n    runs-on: x\n    steps: [{run: echo}]\n`,
      "n.yml",
    );
    settings(
      "defaults: { targets: [box, local] }\njobs:\n  n/other: { targets: [cloud] }\nsets:\n  all: [n/m, n/other]\n",
    );
    const ran = towerline(machine().sys, "run", "--set", "all");
    await until(
      () =>
        agent?.queue.list().length === 5 &&
        box.started.length === 2 &&
        cloud.started.length === 1 &&
        existsSync(join(repo, "here")),
    );
    const entry = (n: number) => named(`n/m (${n === 1 ? mine : other}, ${n})`);
    expect([1, 2, 3, 4].map((n) => entry(n)?.state)).toEqual(["running", "running", "running", "queued"]);
    box.end(entry(3)?.id as string, failed(6));
    await until(() => [1, 2, 4].every((n) => entry(n)?.state === "canceled"));
    // The set's other job goes on.
    expect(named("n/other")?.state).toBe("running");
    cloud.end(named("n/other")?.id as string, passed);
    const said = await ran;
    expect(said.code).toBe(6);
    expect(said.err).toContain(`n/m (${mine}, 1): canceled (fail-fast: n/m (${other}, 3) failed)`);
    expect(entry(3)?.state).toBe("failed");
    expect(named("n/other")?.state).toBe("passed");
  });

  it("run all of a matrix's entries with fail-fast off, and exit with the first's code in their order", async () => {
    const target = new FakeTarget("cloud", 3);
    agent = startAgent({ dir: home, targets: [target], followMs: 5 });
    matrix("{ fail-fast: false, matrix: { n: [1, 2, 3] } }");
    settings("defaults: { targets: [cloud] }\n");
    const ran = towerline(machine().sys, "run", "--job", "n/m");
    await until(() => target.started.length === 3);
    target.end(named("n/m (3)")?.id as string, failed(7));
    await until(() => named("n/m (3)")?.state === "failed");
    target.end(named("n/m (2)")?.id as string, failed(5));
    await until(() => named("n/m (2)")?.state === "failed");
    expect(named("n/m (1)")?.state).toBe("running");
    target.end(named("n/m (1)")?.id as string, passed);
    expect((await ran).code).toBe(5);
  });

  it("say which entry of a matrix each message and log is of: names each entry of a single job", async () => {
    const target = new FakeTarget("cloud", 2);
    agent = startAgent({ dir: home, targets: [target], followMs: 5 });
    matrix("{ matrix: { n: [1, 2] } }");
    settings("defaults: { targets: [cloud] }\n");
    const ran = towerline(machine().sys, "run", "--job", "n/m");
    await until(() => target.started.length === 2);
    for (const { id, name } of target.started) target.end(id, passed, `the log of ${name}\n`);
    const { code, out, err } = await ran;
    expect(code).toBe(0);
    for (const n of [1, 2]) {
      expect(err).toContain(`towerline run: n/m (${n}): it runs on \`cloud\``);
      expect(err).toContain(`towerline run: n/m (${n}): its log:\n`);
      expect(out).toContain(`the log of n/m (${n})\n`);
    }
  });

  it("go on with a matrix's others when its user cancels one, which the job doesn't pass", async () => {
    const target = new FakeTarget("cloud", 2);
    agent = startAgent({ dir: home, targets: [target], followMs: 5 });
    matrix("{ matrix: { n: [1, 2] } }");
    settings("defaults: { targets: [cloud] }\n");
    const ran = towerline(machine().sys, "run", "--job", "n/m");
    await until(() => target.started.length === 2);
    await agent.queue.cancel(named("n/m (1)")?.id as string);
    await until(() => named("n/m (1)")?.state === "canceled");
    expect(named("n/m (2)")?.state).toBe("running");
    target.end(named("n/m (2)")?.id as string, passed);
    expect((await ran).code).toBe(143);
  });

  it("run a matrix's entries in turn in the working tree, and together in checkouts", async () => {
    agent = startAgent({ dir: home, slots: 2 });
    matrix("{ matrix: { n: [1, 2] } }", "mkdir alone; sleep 0.05; rmdir alone");
    expect((await towerline(machine().sys, "run", "--job", "n/m")).code).toBe(0);
    // Each waits for the other: they pass only together.
    const meet = `touch "${home}/met-\${{ matrix.n }}"; until [ -e "${home}/met-1" ] && [ -e "${home}/met-2" ]; do sleep 0.02; done`;
    matrix("{ matrix: { n: [1, 2] } }", meet);
    const { sha } = committed(CI);
    expect((await background("--job", "n/m", "--commit", sha).done).code).toBe(0);
  });

  it("go on past an entry that no target runs, the first of its matrix too", async () => {
    const target = new FakeTarget("cloud", 2, ["linux"]);
    agent = startAgent({ dir: home, targets: [target], followMs: 5 });
    workflow(
      "on: push\njobs:\n  m:\n    runs-on: '${{ matrix.os }}'\n    strategy: { fail-fast: false, matrix: { os: [windows-latest, ubuntu-latest] } }\n    steps: [{run: echo}]\n",
      "n.yml",
    );
    settings("defaults: { targets: [cloud] }\n");
    const ran = towerline(machine().sys, "run", "--job", "n/m");
    await until(() => target.started.length === 1);
    expect(target.started[0]?.name).toBe("n/m (ubuntu-latest)");
    target.end(target.started[0]?.id as string, passed);
    expect((await ran).code).toBe(RUN_EXIT.failed);
  });

  it("don't wait for one whose run broke before it was queued: the run ends, saying why", async () => {
    const target = new FakeTarget("cloud", 2);
    agent = startAgent({ dir: home, targets: [target], followMs: 5 });
    const job = (id: string) =>
      `  ${id}:\n    runs-on: x\n    strategy: { max-parallel: 1, matrix: { n: [1, 2] } }\n    steps: [{run: echo}]\n`;
    workflow(`on: push\njobs:\n${job("a")}${job("b")}`, "n.yml");
    settings("defaults: { targets: [cloud] }\nsets:\n  both: [n/a, n/b]\n");
    // Its own program is read as each entry's command is made: the third one's can't be.
    const self = [process.execPath, main];
    const entries = self[Symbol.iterator].bind(self);
    let made = 0;
    self[Symbol.iterator] = () => {
      if (++made === 3) throw new Error("the third broke");
      return entries();
    };
    const ran = towerline(machine({ self }).sys, "run", "--set", "both").then(
      ({ err }) => err,
      (error) => (error as Error).message,
    );
    await until(() => target.started.length === 2);
    target.end(named("n/a (1)")?.id as string, passed);
    await until(() => made === 3);
    target.end(named("n/b (1)")?.id as string, passed);
    // The other job's second entry isn't kept waiting behind it.
    await until(() => target.started.length === 3);
    expect(target.started[2]?.name).toBe("n/b (2)");
    target.end(target.started[2]?.id as string, passed);
    expect(await ran).toContain("the third broke");
  });

  it("are no longer queued once a newer run replaced one of them", async () => {
    agent = startAgent({ dir: home });
    workflow(
      "on: push\njobs:\n  first:\n    runs-on: x\n    steps: [{run: echo}]\n  always:\n    needs: first\n    if: always()\n    runs-on: x\n    steps: [{run: echo}]\n",
      "n.yml",
    );
    const of = ["--replace", "--branch", "topic", "--repo", "https://github.com/o/r.git"];
    // The only slot is held: the first job waits.
    const hold = towerline(
      machine().sys,
      "run",
      "--name",
      "hold",
      "--",
      "sh",
      "-c",
      `until [ -e ${home}/go ]; do sleep 0.02; done`,
    );
    await until(() => named("hold")?.state === "running");
    const old = towerline(machine().sys, "run", ...of, "--job", "n/always");
    await until(() => (agent as Agent).queue.list().length === 2);
    const newer = towerline(machine().sys, "run", ...of, "--job", "n/first");
    const said = await old;
    expect(said.code).toBe(143);
    expect(said.err).toContain("replaced while it waited by a newer run of this job");
    expect(named("n/always")).toBeUndefined();
    writeFileSync(join(home, "go"), "");
    expect((await newer).code).toBe(0);
    expect((await hold).code).toBe(0);
  });

  it("all stop when their run is stopped, and no other is queued", async () => {
    const target = new FakeTarget("cloud", 1);
    agent = startAgent({ dir: home, targets: [target], followMs: 5 });
    settings(`jobs:
  ci/changes: { targets: [cloud] }
  checks/wait: { run: 'touch ${home}/waits; while :; do sleep 0.02; done' }
sets:
  all: [ci/test, checks/wait]
`);
    const { sha } = committed(CI);
    const { done, signal, ready } = background("--set", "all", "--commit", sha);
    await until(() => target.started.length === 1 && existsSync(join(home, "waits")));
    expect(JSON.parse(readFileSync(ready, "utf8")).id).toBe(named("ci/changes")?.id);
    signal("SIGTERM");
    expect((await done).code).toBe(143);
    await until(() => (agent as Agent).queue.list("running").length === 0);
    expect(target.canceled).toEqual([named("ci/changes")?.id as string]);
    expect(agent.queue.list().map((j) => j.name)).toEqual(["ci/changes", "checks/wait"]);
  });
});

describe("towerline run --detach --job", () => {
  it("queues the commit's first job and returns; the background run queues the rest, each in a checkout", async () => {
    agent = startAgent({ dir: home });
    const { sha } = committed(CI);
    // Changed since, not committed: the commit's workflow is the one run.
    workflow(CI.replace('echo "code=yes"', 'echo "code=no"'));
    const { sys } = machine();
    const { code, out, err } = await towerline(sys, "run", "--detach", "--job", "ci/test");
    expect(code).toBe(0);
    const id = out.trim();
    expect(err).toContain(`queued ${repo.split("/").at(-1)} › ci/changes at ${sha.slice(0, 12)}`);
    expect(err).toContain("the rest of ci/test is queued with it, each job once those it needs ended");
    await until(() => (agent as Agent).queue.list().filter((j) => j.state === "passed").length >= 3);
    expect(agent.queue.list().map((j) => [j.name, j.state, j.commit])).toEqual([
      ["ci/changes", "passed", sha],
      ["ci/test (1)", "passed", sha],
      ["ci/test (2)", "passed", sha],
    ]);
    expect(agent.queue.list()[0]?.id).toBe(id);
    // In checkouts, not here.
    expect(existsSync(join(repo, "ran-1"))).toBe(false);
    const detached = readFileSync(paths(home).detachedLog, "utf8");
    expect(detached).toContain("queued");
    expect(detached).not.toContain("queued again");
  });

  it("reads the commit's files as they are, and says when one can't be read", async () => {
    const { git, sha } = committed(`${CI}# ends with blank lines\n\n\n`);
    const files = await commitFiles(repo, sha, process.env);
    if (typeof files === "string") throw new Error(files);
    expect(files.list(WORKFLOWS_DIR)).toEqual(["ci.yml"]);
    expect(files.read(join(WORKFLOWS_DIR, "ci.yml"))).toBe(`${CI}# ends with blank lines\n\n\n`);
    expect(await commitFiles(repo, "0".repeat(40), process.env)).toContain("can't read .towerline at 000000000000");
    // A listed file git can't show (its object gone): an error, not a file left out.
    const blob = git("rev-parse", `${sha}:${WORKFLOWS_DIR}/ci.yml`);
    rmSync(join(repo, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
    expect(await commitFiles(repo, sha, process.env)).toContain(
      `can't read ${WORKFLOWS_DIR}/ci.yml at ${sha.slice(0, 12)}`,
    );
  });

  it("reads a commit's settings and workflows alone, and no more of them than a project has", async () => {
    const put = (name: string, text: string) => {
      mkdirSync(join(repo, name, ".."), { recursive: true });
      writeFileSync(join(repo, name), text);
    };
    const large = (mb: number) => `# ${"x".repeat(mb * 1024 ** 2)}`;
    const { git, sha } = committed(CI);
    // Whatever is beside them isn't read.
    put(".towerline/data.bin", large(5));
    put(join(WORKFLOWS_DIR, "notes.md"), large(5));
    put(join(WORKFLOWS_DIR, "more", "x.yml"), large(5));
    const commit = () => {
      git("add", "-A");
      git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "x");
      return git("rev-parse", "HEAD");
    };
    const read = async (at: string) => {
      const files = await commitFiles(repo, at, process.env);
      return typeof files === "string" ? files : [files.refused, files.list(WORKFLOWS_DIR), readSettings(repo, files)];
    };
    const [, , settings] = await read(sha);
    expect(typeof settings).toBe("object");
    expect(await read(commit())).toEqual([undefined, ["ci.yml"], settings]);
    const over = (at: string) => `.towerline/workflows has over 500 files or 4 MB at ${at.slice(0, 12)}`;
    for (let i = 0; i < 5; i++) put(join(WORKFLOWS_DIR, `${i}.yml`), large(0.9));
    let at = commit();
    expect(await read(at)).toEqual([over(at), [], over(at)]);
    for (let i = 0; i < 5; i++) rmSync(join(repo, WORKFLOWS_DIR, `${i}.yml`));
    for (let i = 0; i < 501; i++) put(join(WORKFLOWS_DIR, `${i}.yaml`), "");
    at = commit();
    expect(await read(at)).toEqual([over(at), [], over(at)]);
    for (let i = 0; i < 501; i++) rmSync(join(repo, WORKFLOWS_DIR, `${i}.yaml`));
    put(".towerline/towerline.yml", large(1));
    at = commit();
    const why = `.towerline/towerline.yml is over 1 MB at ${at.slice(0, 12)}`;
    expect(await read(at)).toEqual([why, [], why]);
  });

  it("says the rest is queued after the first only when more entries come here", () => {
    workflow(CI);
    workflow(MORE, "more.yml");
    writeFileSync(
      join(repo, WORKFLOWS_DIR, "late.yml"),
      "on: push\njobs:\n  l:\n    runs-on: x\n    strategy:\n      matrix: ${{ fromJSON(needs.a.outputs.m) }}\n    steps: [{run: echo}]\n",
    );
    const planned = (key: string) => plan(readWorkflows(repo), key) as WorkflowJob[];
    expect(queuesMore(planned("ci/test"), "darwin")).toBe(true);
    expect(queuesMore(planned("more/lenient"), "darwin")).toBe(true);
    expect(queuesMore(planned("more/where"), "darwin")).toBe(false);
    expect(queuesMore(planned("more/split"), "darwin")).toBe(false);
    expect(queuesMore(planned("late/l"), "darwin")).toBe(true);
    // With the github context the run has: a matrix made from it is worked out as the run will.
    writeFileSync(
      join(repo, WORKFLOWS_DIR, "branchy.yml"),
      "on: push\njobs:\n  b:\n    runs-on: x\n    strategy:\n      matrix:\n        n: ${{ github.ref_name == 'main' && fromJSON('[1, 2]') || fromJSON('[1]') }}\n    steps: [{run: echo}]\n",
    );
    expect(queuesMore(planned("branchy/b"), "darwin")).toBe(false);
    expect(queuesMore(planned("branchy/b"), "darwin", { ref_name: "main" })).toBe(true);
  });

  it("passes --report, --replace and the run's branch and repository to each entry it queues", async () => {
    const posted: string[] = [];
    agent = startAgent({
      dir: home,
      pullRequests: new PullRequests({ hostOf: () => undefined }),
      hostOf: () => ({
        pullUrl: (n) => `u/${n}`,
        pullRequest: async () => undefined,
        hasStatus: async () => undefined,
        mayPush: async () => undefined,
        postStatus: async (_commit, status) => {
          posted.push(`${status.context} ${status.state}`);
          return "posted";
        },
      }),
    });
    committed(CI);
    const { sys } = machine();
    const repoUrl = "https://github.com/o/r.git";
    const said = await towerline(
      sys,
      ...["run", "--report", "--replace", "--branch", "topic", "--repo", repoUrl, "--job", "ci/test"],
    );
    expect(said.code).toBe(0);
    expect(agent.queue.list().map((j) => [j.name, j.state, j.branch, j.repo, j.report])).toEqual([
      ["ci/changes", "passed", "topic", repoUrl, true],
      ["ci/test (1)", "passed", "topic", repoUrl, true],
      ["ci/test (2)", "passed", "topic", repoUrl, true],
    ]);
    await until(() => posted.includes("towerline/ci/test (2) success"));
    expect(posted).toContain("towerline/ci/changes success");
    expect(posted).toContain("towerline/ci/test (1) success");
    expect(posted).toContain("towerline/ci/test (2) success");
    // Detached: the background run queues each entry with them too, each run in a checkout. The only slot is held,
    // and an older run of the first entry waits: the new one replaces it.
    posted.length = 0;
    const project = agent.queue.list()[0]?.project as string;
    const post = async (body: Record<string, unknown>) => {
      const stream = events(
        await fetch("http://towerline/v1/jobs", {
          unix: paths(home).socket,
          method: "POST",
          body: JSON.stringify({ command: ["x"], ...body }),
        }),
      );
      return (await stream.next()).value as Extract<Event, { event: "queued" }>;
    };
    const hold = await post({ project: "x", name: "hold" });
    const older = await post({ project, name: "ci/changes", branch: "topic", repo: repoUrl });
    const detached = await towerline(
      sys,
      ...["run", "--detach", "--report", "--replace", "--branch", "topic", "--repo", repoUrl, "--job", "ci/test"],
    );
    expect(detached.code).toBe(0);
    const id = detached.out.trim();
    const olderNow = () => agent?.queue.list().find((j) => j.id === older.job.id);
    await until(() => olderNow()?.state === "canceled");
    expect(olderNow()).toMatchObject({ state: "canceled", replacedBy: id });
    await new AgentClient(paths(home).socket).request("POST", `/v1/jobs/${hold.job.id}/end`, {
      exitCode: 0,
      token: hold.token,
    });
    const later = () =>
      agent?.queue
        .list()
        .filter((j) => j.project === project && j.state !== "canceled")
        .slice(3) ?? [];
    await until(() => later().filter((j) => j.state === "passed").length >= 3);
    expect(later().map((j) => [j.name, j.state, j.branch, j.repo, j.report])).toEqual([
      ["ci/changes", "passed", "topic", repoUrl, true],
      ["ci/test (1)", "passed", "topic", repoUrl, true],
      ["ci/test (2)", "passed", "topic", repoUrl, true],
    ]);
    expect(later()[0]?.id).toBe(id);
    await until(() => posted.includes("towerline/ci/test (2) success"));
    expect(posted).toContain("towerline/ci/test (2) success");
  });

  it("queues a one-command job of the commit's settings, and runs it in a checkout", async () => {
    agent = startAgent({ dir: home });
    mkdirSync(join(repo, ".towerline"), { recursive: true });
    writeFileSync(join(repo, ".towerline", "towerline.yml"), "jobs:\n  checks/lint: { run: 'pwd > linted' }\n");
    const { sha } = committed(CI);
    const { sys } = machine();
    const { code, out, err } = await towerline(sys, "run", "--detach", "--job", "checks/lint");
    expect(code).toBe(0);
    expect(err).toContain(`checks/lint at ${sha.slice(0, 12)}: it runs in the background`);
    expect(err).not.toContain("the rest of");
    const id = out.trim();
    await until(() => agent?.queue.list()[0]?.state === "passed");
    expect(agent.queue.list()).toMatchObject([{ id, name: "checks/lint", state: "passed", commit: sha }]);
    expect(existsSync(join(repo, "linted"))).toBe(false);
  });

  it("checks the commit's job before queueing anything", async () => {
    agent = startAgent({ dir: home });
    committed(CI);
    workflow(`${CI}  later:\n    runs-on: x\n    steps: [{run: echo}]\n`);
    const { sys } = machine();
    expect(await towerline(sys, "run", "--detach", "--job", "ci/later")).toMatchObject({
      code: 2,
      err: expect.stringContaining("no job `later`"),
    });
    expect(await towerline(sys, "run", "--detach", "--job", "ci/services")).toMatchObject({ code: 125 });
    expect(await towerline(sys, "run", "--detach", "--report", "--job", "ci/test")).toMatchObject({
      code: 2,
      err: expect.stringContaining("`--report` needs the commit and its repository"),
    });
    expect(agent.queue.list()).toEqual([]);
  });
});

describe("a workflow job on a target that runs it itself", () => {
  const settings = (text: string) => writeFileSync(join(repo, ".towerline", "towerline.yml"), text);
  const ON_CLOUD = "jobs:\n  ci/changes: { targets: [cloud] }\n  ci/broken: { targets: [cloud] }\n";

  /** A run whose stderr can be waited on as it says it (`said`), and its end (`done`). */
  function live(sys: System, ...args: string[]) {
    const out = { out: "", err: "" };
    const code = cli(args, { out: (t) => (out.out += t), err: (t) => (out.err += t) }, sys);
    return {
      done: code.then((c) => ({ code: c, ...out })),
      /** Waits until it said this, that many times. */
      async said(text: string, times = 1) {
        const count = () => out.err.split(text).length - 1;
        await until(() => count() >= times);
        expect(count()).toBeGreaterThanOrEqual(times);
      },
    };
  }

  /** Waits until the target has started `n` jobs. */
  async function started(target: FakeTarget, n = 1) {
    await until(() => target.started.length >= n);
    return target.started[n - 1] as NonNullable<(typeof target.started)[number]>;
  }

  it("is started there with its recipe, and its run shows its log and hands its outputs on", async () => {
    const target = new FakeTarget();
    agent = startAgent({ dir: home, targets: [target], followMs: 5 });
    workflow(CI);
    settings(ON_CLOUD);
    const { sys } = machine();
    const ran = towerline(sys, "run", "--job", "ci/test");
    const there = await started(target);
    expect(there.name).toBe("ci/changes");
    const spec = there.steps?.spec as { job: string; github: Record<string, unknown>; result?: string };
    expect(spec.job).toBe("changes");
    // Nothing of this machine's goes there: not its folder, its user, nor where the result goes here.
    expect(spec.github).toMatchObject({ workspace: "", actor: "", event_name: "workflow_dispatch" });
    expect(spec.result).toBeUndefined();
    expect(there.steps?.runsOn).toEqual(["ubuntu-latest"]);
    target.end(
      there.id,
      { state: "passed", exitCode: 0, result: { result: "success", outputs: { code: "yes" } } },
      "the log there\n",
    );
    const done = await ran;
    expect(done.code).toBe(0);
    expect(done.out).toContain("the log there\n");
    // Named, since the run has several jobs.
    expect(done.err).toContain(
      `towerline run: ci/changes: it runs on \`cloud\`: https://cloud.example/runs/${there.id}\n`,
    );
    // The entries it was needed by ran here, with its outputs.
    expect(readFileSync(join(repo, "ran-1"), "utf8")).toBe("workflow_dispatch yes 0/2\n");
    expect(agent.queue.list().map((j) => [j.name, j.state, j.target])).toEqual([
      ["ci/changes", "passed", "cloud"],
      ["ci/test (1)", "passed", "local"],
      ["ci/test (2)", "passed", "local"],
    ]);
  });

  it("runs no more of its project's jobs at once there than its settings say, through the agent", async () => {
    const target = new FakeTarget("instabox", 2);
    agent = startAgent({ dir: home, targets: [target], followMs: 5 });
    workflow(CI);
    settings("jobs:\n  ci/changes: { targets: [instabox] }\ntargets:\n  instabox: { max_jobs: 1 }\n");
    const { sys } = machine();
    const first = live(sys, "run", "--job", "ci/changes");
    const there = await started(target);
    const second = live(sys, "run", "--job", "ci/changes");
    await until(() => (agent as Agent).queue.list().length >= 2);
    await Bun.sleep(50);
    // The target has room for two: its project's settings let one run.
    expect(target.started).toHaveLength(1);
    expect(agent.queue.list().map((j) => [j.state, j.maxJobs])).toEqual([
      ["running", { instabox: 1 }],
      ["queued", { instabox: 1 }],
    ]);
    const passed = { state: "passed" as const, exitCode: 0, result: { result: "success" as const, outputs: {} } };
    target.end(there.id, passed, "one\n");
    const next = await started(target, 2);
    target.end(next.id, passed, "two\n");
    expect((await first.done).code).toBe(0);
    expect((await second.done).code).toBe(0);
  });

  it("fails as it failed there, and with what Towerline says when it couldn't start", async () => {
    const target = new FakeTarget();
    agent = startAgent({ dir: home, targets: [target], followMs: 5 });
    workflow(CI);
    settings(ON_CLOUD);
    const { sys } = machine();
    const ran = towerline(sys, "run", "--job", "ci/broken");
    const there = await started(target);
    target.end(there.id, { state: "failed", exitCode: 4, result: { result: "failure", outputs: {} } });
    expect((await ran).code).toBe(4);
    target.startError = new Error("HTTP 401: Bad credentials");
    const refused = await towerline(sys, "run", "--job", "ci/broken");
    expect(refused.code).toBe(RUN_EXIT.failed);
    expect(refused.err).toContain("towerline run: it couldn't start on `cloud`: HTTP 401: Bad credentials\n");
    expect(agent.queue.list().map((j) => j.state)).toEqual(["failed", "failed"]);
  });

  it("is stopped there when its run is, and when it is canceled", async () => {
    const target = new FakeTarget();
    agent = startAgent({ dir: home, targets: [target], followMs: 5 });
    workflow(CI);
    settings(ON_CLOUD);
    const { sys, signal } = machine();
    const ran = live(sys, "run", "--job", "ci/broken");
    const there = await started(target);
    // Once its run says where it runs, it waits for its end.
    await ran.said("it runs on `cloud`");
    signal("SIGINT");
    const left = await ran.done;
    expect(left.code).toBe(130);
    expect(left.err).toContain("towerline run: stopped (SIGINT): the agent stops it on `cloud`\n");
    await until(() => agent?.queue.get(there.id)?.state !== "running");
    expect(target.canceled).toEqual([there.id]);
    expect(agent.queue.get(there.id)?.state).toBe("canceled");
    const again = live(sys, "run", "--job", "ci/broken");
    const next = await started(target, 2);
    await again.said("it runs on `cloud`");
    await agent.queue.cancel(next.id);
    const canceled = await again.done;
    expect(canceled.code).toBe(143);
    expect(canceled.err).toContain("towerline run: canceled (`towerline cancel`): stopping it on `cloud`\n");
    expect(canceled.err).toContain("towerline run: canceled on `cloud`\n");
  });

  it("is listed as running elsewhere, with its runs-on as labels", async () => {
    const target = new FakeTarget();
    agent = startAgent({ dir: home, targets: [target], followMs: 5 });
    workflow(
      "on: push\njobs:\n  grouped:\n    runs-on: { group: big, labels: [linux, x64] }\n    steps:\n      - run: echo\n  odd:\n    runs-on: ${{ fromJSON('nope') }}\n    steps:\n      - run: echo\n",
      "w.yml",
    );
    settings("defaults: { targets: [cloud] }\n");
    const { sys } = machine();
    const listed = await towerline(sys, "jobs");
    expect(listed.out).toContain("w/grouped  runs elsewhere · on cloud\n");
    const ran = towerline(sys, "run", "--job", "w/grouped");
    expect((await started(target)).steps?.runsOn).toEqual(["linux", "x64"]);
    target.end((target.started[0] as { id: string }).id, {
      state: "passed",
      exitCode: 0,
      result: { result: "success", outputs: {} },
    });
    expect((await ran).code).toBe(0);
    // One that can't be read fails before it is queued.
    const odd = await towerline(sys, "run", "--job", "w/odd");
    expect(odd.code).toBe(1);
    expect(target.started).toHaveLength(1);
  });

  it("goes there while it has room, and runs here once it hasn't", async () => {
    const target = new FakeTarget("cloud", 1);
    agent = startAgent({ dir: home, targets: [target], followMs: 5 });
    workflow(CI);
    settings("jobs:\n  ci/broken: { targets: [cloud] }\n  ci/test: { targets: [cloud, local] }\n");
    const { sys } = machine();
    const full = towerline(sys, "run", "--job", "ci/broken");
    const there = await started(target);
    // The target is full: its entries run here, through their run, which writes their result.
    const ran = await towerline(sys, "run", "--job", "ci/test");
    expect(ran.code).toBe(0);
    expect(readFileSync(join(repo, "ran-2"), "utf8")).toBe("workflow_dispatch yes 1/2\n");
    target.end(there.id, { state: "failed", exitCode: 4, result: { result: "failure", outputs: {} } });
    expect((await full).code).toBe(4);
    expect(agent.queue.list().map((j) => [j.name, j.target])).toEqual([
      ["ci/broken", "cloud"],
      ["ci/changes", "local"],
      ["ci/test (1)", "local"],
      ["ci/test (2)", "local"],
    ]);
    // With room, it goes there first.
    const again = towerline(sys, "run", "--job", "ci/test");
    const first = await started(target, 2);
    expect(first.name).toBe("ci/test (1)");
    target.end(first.id, { state: "passed", exitCode: 0, result: { result: "success", outputs: {} } });
    const second = await started(target, 3);
    target.end(second.id, { state: "passed", exitCode: 0, result: { result: "success", outputs: {} } });
    expect((await again).code).toBe(0);
  });

  it("fails when it passed there without saying how its steps ended", async () => {
    const target = new FakeTarget();
    agent = startAgent({ dir: home, targets: [target], followMs: 5 });
    workflow(CI);
    settings(ON_CLOUD);
    const { sys } = machine();
    const ran = towerline(sys, "run", "--job", "ci/broken");
    const there = await started(target);
    target.end(there.id, { state: "passed", exitCode: 0, result: { result: "success", outputs: { n: 1 } } });
    const done = await ran;
    expect(done.code).toBe(RUN_EXIT.failed);
    expect(done.err).toContain("towerline run: `cloud` didn't say how its steps ended: it counts as failed\n");
  });

  it("runs every matrix entry there, whatever system each asks for", async () => {
    const target = new FakeTarget();
    agent = startAgent({ dir: home, targets: [target], followMs: 5 });
    workflow(
      "on: push\njobs:\n  os:\n    strategy:\n      matrix:\n        os: [ubuntu-latest, windows-latest]\n    runs-on: ${{ matrix.os }}\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 24\n      - run: echo\n",
      "m.yml",
    );
    settings("defaults: { targets: [cloud] }\ndispatcher: ci.yml\n");
    const { sys } = machine();
    const ran = towerline(sys, "run", "--job", "m/os");
    const success = { state: "passed" as const, exitCode: 0, result: { result: "success", outputs: {} } };
    const first = await started(target);
    target.end(first.id, success);
    const second = await started(target, 2);
    target.end(second.id, success);
    expect((await ran).code).toBe(0);
    expect(target.started.map((j) => [j.name, j.steps?.runsOn])).toEqual([
      ["m/os (ubuntu-latest)", ["ubuntu-latest"]],
      ["m/os (windows-latest)", ["windows-latest"]],
    ]);
    // With the tools its steps set up, by name: each target installs them its own way.
    expect(target.started[0]?.steps?.tools).toEqual({ node: { version: "24" } });
    // And the project's dispatcher, which its settings name.
    expect(target.started[0]?.steps?.dispatcher).toBe("ci.yml");
  });

  it("needs no room on this machine's disk when it runs only elsewhere", async () => {
    const target = new FakeTarget();
    agent = startAgent({ dir: home, targets: [target], followMs: 5 });
    workflow(CI);
    settings(ON_CLOUD);
    const { sys } = machine({ freeBytes: () => 0 });
    const ran = towerline(sys, "run", "--job", "ci/broken");
    const there = await started(target);
    target.end(there.id, { state: "failed", exitCode: 4, result: { result: "failure", outputs: {} } });
    expect((await ran).code).toBe(4);
  });

  it("sends each matrix entry where its system is run, and fails one no target runs", async () => {
    const mine = process.platform === "darwin" ? "macos-latest" : "ubuntu-latest";
    const other = mine === "macos-latest" ? "ubuntu-latest" : "macos-latest";
    const target = new FakeTarget("box", 2, [other === "macos-latest" ? "macos" : "linux"]);
    agent = startAgent({ dir: home, targets: [target], followMs: 5 });
    workflow(
      `on: push\njobs:\n  os:\n    strategy:\n      fail-fast: false\n      matrix:\n        os: [${mine}, ${other}, windows-latest]\n    runs-on: \${{ matrix.os }}\n    steps:\n      - run: echo "\${{ matrix.os }}" > "ran-\${{ matrix.os }}"\n`,
      "m.yml",
    );
    settings("defaults: { targets: [box, local] }\n");
    const { sys } = machine();
    const ran = towerline(sys, "run", "--job", "m/os");
    const there = await started(target);
    target.end(there.id, { state: "passed", exitCode: 0, result: { result: "success", outputs: {} } });
    const done = await ran;
    expect(done.code).toBe(RUN_EXIT.failed);
    expect(done.err).toContain(
      "m/os (windows-latest): can't run: none of its targets (box, local) runs windows-latest",
    );
    expect(there.name).toBe(`m/os (${other})`);
    expect(readFileSync(join(repo, `ran-${mine}`), "utf8")).toBe(`${mine}\n`);
    expect(agent.queue.list().map((j) => [j.name, j.target, j.targets])).toEqual([
      [`m/os (${mine})`, "local", ["local"]],
      [`m/os (${other})`, "box", ["box"]],
    ]);
  });

  it("is stopped there when the agent stops", async () => {
    const target = new FakeTarget();
    agent = startAgent({ dir: home, targets: [target], followMs: 5 });
    workflow(CI);
    settings(ON_CLOUD);
    const { sys } = machine();
    const ran = towerline(sys, "run", "--job", "ci/broken");
    const there = await started(target);
    await until(() => agent?.queue.get(there.id)?.remote);
    await agent.stop();
    expect(target.canceled).toEqual([there.id]);
    // Its stream ended without an end: the agent went away.
    expect((await ran).code).toBe(RUN_EXIT.failed);
    agent = undefined;
  });

  it("goes on when the agent goes away: the set waits for the next agent, and goes on with what it gave", async () => {
    const target = new LastingTarget();
    const start = () => startAgent({ dir: home, targets: [target], followMs: 5 });
    agent = start();
    workflow(CI);
    settings("jobs:\n  ci/changes: { targets: [cloud] }\n  ci/test: { targets: [cloud] }\n");
    // The test starts the next agent, not the run.
    const { sys } = machine({ self: ["true"] });
    const its = live(sys, "run", "--job", "ci/test");
    const changes = await started(target);
    await until(() => agent?.queue.get(changes.id)?.remote);
    await agent.stop();
    agent = start();
    await its.said("the agent went away: its job on `cloud` goes on, asking the next one for it");
    const success = (outputs: object) => ({
      state: "passed" as const,
      exitCode: 0,
      result: { result: "success", outputs },
    });
    target.end(changes.id, success({ code: "yes" }), "hi\n");
    // The jobs that need it get what it gave: this one ends while no agent is there.
    const first = await started(target, 2);
    await until(() => agent?.queue.get(first.id)?.remote);
    await agent.stop();
    target.end(first.id, success({}));
    agent = start();
    const second = await started(target, 3);
    target.end(second.id, success({}));
    const { code, out } = await its.done;
    expect(code).toBe(0);
    expect(out).toContain("hi\n");
    expect(target.canceled).toEqual([]);
    expect(agent.queue.list().map((j) => [j.name, j.state])).toEqual([
      ["ci/changes", "passed"],
      ["ci/test (1)", "passed"],
      ["ci/test (2)", "passed"],
    ]);
  });

  it("isn't queued twice when the agent goes away as it waits for a machine there", async () => {
    const target = new LastingTarget();
    target.waits = true;
    agent = startAgent({ dir: home, targets: [target], followMs: 5 });
    workflow(CI);
    settings(ON_CLOUD);
    const { sys } = machine({ self: ["true"] });
    const its = live(sys, "run", "--job", "ci/broken");
    const there = await started(target);
    await its.said("waiting for a machine on `cloud`");
    // However many agents go away meanwhile.
    for (const times of [1, 2, 3]) {
      await agent.stop();
      agent = startAgent({ dir: home, targets: [target], followMs: 5 });
      await its.said("asking again", times);
      await its.said("waiting for a machine on `cloud`", times + 1);
    }
    target.machine(there.id);
    await its.said("it runs on `cloud`");
    target.end(there.id, { state: "failed", exitCode: 4, result: { result: "failure", outputs: {} } });
    expect((await its.done).code).toBe(4);
    expect(target.started).toHaveLength(1);
  });

  it("is lost to its run when no agent comes, or one from before it could be asked for", async () => {
    const target = new LastingTarget();
    agent = startAgent({ dir: home, targets: [target], followMs: 5 });
    workflow(CI);
    settings(ON_CLOUD);
    const { sys } = machine({ self: ["true"] });
    const its = live(sys, "run", "--job", "ci/broken");
    const there = await started(target);
    await until(() => agent?.queue.get(there.id)?.remote);
    await agent.stop();
    agent = undefined;
    const old = Bun.serve({
      unix: paths(home).socket,
      fetch: (req) =>
        new URL(req.url).pathname === "/v1/agent"
          ? Response.json({ api: 1, version: "0.31.0", pid: 1, startedAt: 1 })
          : Response.json({ error: "no such endpoint" }, { status: 404 }),
    });
    try {
      const { code, err } = await its.done;
      expect(code).toBe(RUN_EXIT.failed);
      expect(err).toContain("towerline run: the agent went away: its job on `cloud` is lost\n");
    } finally {
      old.stop(true);
    }
  });

  it("isn't for a command: those run here", async () => {
    agent = startAgent({ dir: home, targets: [new FakeTarget()] });
    const { sys } = machine();
    const ran = await towerline(sys, "run", "--on", "cloud", "--", "true");
    expect(ran.code).toBe(2);
    expect(ran.err).toContain(
      "`cloud` doesn't take it: it runs workflow jobs only (`towerline run --job`), not a command",
    );
  });
});
