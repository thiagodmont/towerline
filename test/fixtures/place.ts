import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, type AgentOptions, startAgent } from "../../src/agent.ts";
import type { RouterView } from "../../src/beats.ts";
import { checkoutsOf, REPOSITORY_FILE, withoutGitEnv } from "../../src/checkout.ts";
import { AgentClient } from "../../src/client.ts";
import type { CodeHost, CommitStatus } from "../../src/codehost.ts";
import { type Load, load } from "../../src/load.ts";
import type { Looked } from "../../src/look.ts";
import { type Job, systemsOf } from "../../src/model.ts";
import { type Paths, paths } from "../../src/paths.ts";
import type { StandsFor } from "../../src/standby.ts";
import { keepTold } from "../../src/takeback.ts";
import { writeSeen } from "../../src/watch.ts";
import { until } from "../until.ts";
import { LastingTarget } from "./target.ts";

const main = join(import.meta.dir, "..", "..", "src", "main.ts");
/** As a project on a laptop has it: the standby has no key for ssh. */
export const REPO = "git@github.com:acme/web.git";
const OVER_HTTPS = "https://github.com/acme/web.git";

/** Its first job's output says whether the second runs; the third runs on the user's own computer alone. */
export const CI = {
  ".towerline/workflows/ci.yml": `
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    outputs: { word: "\${{ steps.x.outputs.word }}" }
    steps: [{ id: x, run: "true" }]
  test:
    needs: build
    if: needs.build.outputs.word == 'yes'
    runs-on: ubuntu-latest
    steps: [{ run: "true" }]
  mine:
    needs: build
    runs-on: ubuntu-latest
    steps: [{ run: "test '\${{ needs.build.outputs.word }}' = yes" }]
`,
  ".towerline/towerline.yml": `
defaults: { targets: [instabox] }
jobs:
  ci/mine: { targets: [local] }
sets:
  all: [ci/build, ci/test, ci/mine]
watch: { main: all }
`,
};

/** How it watches its branches, in place of what it does here. */
type Watch = Partial<NonNullable<AgentOptions["branches"]>>;

/** What a folder's agent does all by itself, ended at once as a container or a computer that is gone: its runs too. */
export class Computer {
  readonly p: Paths;
  readonly agent: Agent;
  #gone = false;

  constructor(dir: string, env: Record<string, string | undefined>, options: Partial<AgentOptions>, watch: Watch = {}) {
    this.p = paths(dir);
    const its = { ...process.env, ...env, TOWERLINE_NOTIFY: "0", TOWERLINE_HOME: dir, TOWERLINE_JOB: "" };
    const self = [process.execPath, main];
    this.agent = startAgent({
      ...{ dir, followMs: 5, runsMs: 60, lookMs: 100, self, env: its },
      branches: { self, env: its, everyMs: 40, ...watch },
      ...options,
    });
  }

  /** What its agent answers a program of the container (`towerline standby …`). */
  async asks(what: string, ask: unknown): Promise<unknown> {
    const res = await new AgentClient(this.p.socket).request("POST", `/v1/${what}`, ask);
    if (!res.ok) throw new Error(await res.text());
    return res.json();
  }

  look = async (ask: unknown): Promise<Looked> => (await this.asks("standby/look", ask)) as Looked;

  jobs(): Job[] {
    return this.agent.queue.list();
  }

  /** What `towerline router` says of it. */
  async router(): Promise<RouterView> {
    return (await new AgentClient(this.p.socket).request("GET", "/v1/router")).json() as Promise<RouterView>;
  }

  /** Each job's state, by its name: the last one's. */
  states(): Record<string, string> {
    return Object.fromEntries(this.jobs().map((job) => [job.name, job.state]));
  }

  /** Whether a job waits for its router: in the queue at first, and with no program soon after, as its run rests. */
  waits(name: string): boolean {
    return this.jobs().some((job) => job.name === name && (job.state === "queued" || job.cut === true));
  }

  /** It is gone with its processes: nothing of it is heard any more. */
  async crash(): Promise<void> {
    if (this.#gone) return;
    this.#gone = true;
    // A standby takes no push from here on.
    try {
      await this.look({ hand: false });
    } catch {
      // It is none.
    }
    this.#kill();
    await this.agent.stop();
    // Until none is left, as each may start another: a run that finds no agent starts one, which would serve this folder.
    while (this.#kill() > 0) await Bun.sleep(20);
  }

  /**
   * The processes of this folder, found by what they were started with: its agent is the test's own. `what`: those alone that
   * have it among their words, as `main.ts`, Towerline's own; git comes and goes.
   */
  programs(what = ""): number[] {
    const all = Bun.spawnSync(["ps", process.platform === "darwin" ? "-Exww" : "axeww", "-o", "pid=,command="]);
    const its = all.stdout.toString().split("\n");
    return its
      .filter((line) => `${line} `.includes(` TOWERLINE_HOME=${this.p.dir} `) && line.includes(what))
      .map(Number.parseFloat);
  }

  /** Ends them. How many there were. */
  #kill(): number {
    const pids = this.programs();
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Over already.
      }
    }
    return pids.length;
  }
}

/** Everything around a router and its standby: the project's remote, another computer that pushes, a cloud, a code host. */
export class Place {
  readonly root = realpathSync(mkdtempSync(join(tmpdir(), "tl-place-")));
  readonly cloud = new LastingTarget("instabox", 5);
  /** The last status of each job of each commit. */
  readonly statuses = new Map<string, Map<string, CommitStatus>>();
  /** What each status said that was posted, in order. */
  readonly posted: string[] = [];
  /** The commits whose statuses were asked for. */
  readonly asked: string[] = [];
  /** Whether the login of whoever asks may push to the project's repository. */
  mayPush: boolean | undefined = true;
  /** Whether a status that is posted gets there: whoever posts it hears nothing otherwise. */
  posts = true;
  /** What the agents said. */
  readonly said: string[] = [];
  readonly #error = console.error;
  readonly #computers: Computer[] = [];
  /** Git's settings for all of them: where the project's address leads. */
  readonly gitconfig = join(this.root, "gitconfig");
  readonly #web = join(this.root, "web");

  constructor() {
    console.error = (...args: unknown[]) => void this.said.push(args.join(" "));
    this.git("init", "-q", "--bare", "-b", "main", join(this.root, "remote.git"));
    this.git("init", "-q", "-b", "main", join(this.root, "work"));
    this.#work("remote", "add", "origin", join(this.root, "remote.git"));
    // The project's address, over whichever way, is the folder that stands for its remote here.
    const ways = [REPO, OVER_HTTPS].map((way) => `\tinsteadOf = ${way}\n`).join("");
    writeFileSync(this.gitconfig, `[url "${join(this.root, "remote.git")}"]\n${ways}`);
  }

  async close(): Promise<void> {
    for (const computer of this.#computers) await computer.crash();
    console.error = this.#error;
    rmSync(this.root, { recursive: true, force: true });
  }

  git(...args: string[]): string {
    const done = Bun.spawnSync(["git", ...args], { env: withoutGitEnv(process.env) });
    if (done.exitCode !== 0) throw new Error(done.stderr.toString());
    return done.stdout.toString().trim();
  }

  #work(...args: string[]): string {
    return this.git("-C", join(this.root, "work"), ...args);
  }

  /** A push from another computer: a new commit on the branch. The router's own working tree has the first alone. */
  push(files: Record<string, string> = CI, branch = "main"): string {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(this.root, "work", name, ".."), { recursive: true });
      writeFileSync(join(this.root, "work", name), text);
    }
    this.#work("add", "-A");
    this.#work("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "one");
    this.#work("push", "-q", "origin", `HEAD:refs/heads/${branch}`);
    if (!existsSync(this.#web)) {
      this.git("clone", "-q", join(this.root, "remote.git"), this.#web);
      this.git("-C", this.#web, "remote", "set-url", "origin", REPO);
    }
    return this.#work("rev-parse", "HEAD");
  }

  standsFor(heads: Record<string, string>, more: Partial<StandsFor> = {}): StandsFor {
    return {
      router: {
        ...{ name: "mac", system: systemsOf(process.platform)[0] as string, arch: process.arch },
        ...{ slots: 2, containers: false, labels: [] },
      },
      machines: [],
      targets: ["instabox"],
      repositories: [{ project: "web", repo: REPO, watch: { main: "all" }, heads }],
      ...more,
    };
  }

  /** A new container: an empty folder, filled with what the router said and what was kept, and its agent. */
  standby(its: Load, options: Partial<AgentOptions> = {}, watch?: Watch): Computer {
    const dir = mkdtempSync(join(this.root, "container-"));
    load(paths(dir), its);
    return this.#computer(dir, options, watch);
  }

  /** Towerline's folder on the user's computer, which ran the project's jobs before. */
  laptop(): Paths {
    const p = paths(join(this.root, "laptop"));
    if (existsSync(p.dir)) return p;
    const its = checkoutsOf(p.checkouts, "web", this.#web);
    mkdirSync(its, { recursive: true, mode: 0o700 });
    writeFileSync(join(its, REPOSITORY_FILE), JSON.stringify({ project: "web", root: this.#web }));
    writeFileSync(p.config, JSON.stringify({ slots: 2, name: "mac" }), { mode: 0o600 });
    // As it told its standby, were it one of a test that has a starter.
    keepTold(p.told, [{ project: "web", repo: REPO }]);
    return p;
  }

  /** The user's computer, with the project's working tree, and the heads that it dealt with. */
  router(heads?: Record<string, string>, options: Partial<AgentOptions> = {}, watch?: Watch): Computer {
    const p = this.laptop();
    if (heads !== undefined)
      writeSeen(
        p.watched,
        Object.fromEntries(Object.entries(heads).map(([branch, at]) => [`${this.#web}\n${branch}`, at])),
      );
    return this.#computer(p.dir, options, watch);
  }

  /** Another of the user's machines, which has no working tree. */
  machine(name: string, options: Partial<AgentOptions> = {}): Computer {
    return this.#computer(join(this.root, name), { targets: [], ...options });
  }

  #computer(dir: string, options: Partial<AgentOptions>, watch?: Watch): Computer {
    const computer = new Computer(
      dir,
      { GIT_CONFIG_GLOBAL: this.gitconfig },
      { targets: [this.cloud], hostOf: () => this.host, ...options },
      watch,
    );
    this.#computers.push(computer);
    return computer;
  }

  readonly host = {
    mayPush: async () => this.mayPush,
    hasStatus: async (commit: string) => {
      this.asked.push(commit);
      return this.statuses.has(commit);
    },
    postStatus: async (commit: string, status: CommitStatus) => {
      if (!this.posts) await new Promise(() => {});
      const its = this.statuses.get(commit) ?? new Map<string, CommitStatus>();
      this.statuses.set(commit, its.set(status.context.replace("towerline/ci/", ""), status));
      this.posted.push(status.description);
      return "posted";
    },
  } as unknown as CodeHost;

  /** The state of each status of a commit, as it is now. */
  last(commit: string): Record<string, string> {
    return Object.fromEntries([...(this.statuses.get(commit) ?? [])].map(([name, { state }]) => [name, state]));
  }

  /** A job, once it runs on the cloud: the one time. */
  async started(name: string): Promise<Job> {
    const its = () => this.cloud.started.filter((job) => job.name === name);
    await until(`${name} on the cloud`, () => its().length === 1);
    return its()[0] as Job;
  }
}
