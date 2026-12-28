import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, AlreadyRunning, KEEP_MS, type Left, programVersion, startAgent } from "../src/agent.ts";
import type { Event } from "../src/api.ts";
import { AgentClient } from "../src/client.ts";
import { alone } from "../src/cloudflare/setup.ts";
import type { CodeHost, CommitStatus } from "../src/codehost.ts";
import { PullRequests } from "../src/codehost.ts";
import { FILES_CAP, LOGS_CAP, logOf } from "../src/logs.ts";
import { Made } from "../src/made.ts";
import { paths } from "../src/paths.ts";
import { identity } from "../src/program.ts";
import { Store } from "../src/store.ts";
import { VERSION } from "../src/version.ts";
import { FakeTarget, LastingTarget } from "./fixtures/target.ts";
import { until } from "./until.ts";

const job = { project: "web", name: "e2e", command: ["pnpm", "e2e"] };

/** A run connected to the agent: the events of its job, one at a time, and a way to hang up. */
class Run {
  readonly #reader: { read(): Promise<{ value?: Uint8Array | undefined; done: boolean }> };
  readonly #abort: AbortController;
  #buffer = "";
  constructor(res: Response, abort: AbortController) {
    this.#reader = (res.body as ReadableStream<Uint8Array>).getReader();
    this.#abort = abort;
  }

  /** The next event that isn't a heartbeat, or nothing once the stream ends. */
  async next(heartbeats = false): Promise<Event | undefined> {
    for (;;) {
      while (!this.#buffer.includes("\n")) {
        const { value, done } = await this.#reader.read();
        if (done) return undefined;
        this.#buffer += new TextDecoder().decode(value);
      }
      const at = this.#buffer.indexOf("\n");
      const event = JSON.parse(this.#buffer.slice(0, at)) as Event;
      this.#buffer = this.#buffer.slice(at + 1);
      if (heartbeats || event.event !== "heartbeat") return event;
    }
  }

  hangUp(): void {
    this.#abort.abort();
  }
}

let dir: string;
let agent: Agent | undefined;
let client: AgentClient;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-"));
  client = new AgentClient(paths(dir).socket);
});
afterEach(async () => {
  await agent?.stop();
  agent = undefined;
  rmSync(dir, { recursive: true, force: true });
});

async function submit(body: unknown = job): Promise<Run> {
  const abort = new AbortController();
  const res = await fetch("http://towerline/v1/jobs", {
    unix: paths(dir).socket,
    method: "POST",
    body: JSON.stringify(body),
    signal: abort.signal,
  });
  expect(res.status).toBe(200);
  return new Run(res, abort);
}

describe("the agent", () => {
  it("starts its dashboard when first asked, on 127.0.0.1, serves logs on its socket too, and stops both", async () => {
    agent = startAgent({ dir });
    const open = async () =>
      (await (await client.request("POST", "/v1/dashboard")).json()) as { url: string; open: string };
    const { url, open: first } = await open();
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#key=[0-9a-f]{64}$/);
    expect(first).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#ticket=[0-9a-f]{64}$/);
    // The same address while it runs; a new ticket each time.
    const second = await open();
    expect(second.url).toBe(url);
    expect(second.open).not.toBe(first);
    const [base, key] = url.split("/#key=") as [string, string];
    const run = await submit({ ...job, keepLog: true });
    const { job: queued } = (await run.next()) as Extract<Event, { event: "queued" }>;
    const started = (await run.next()) as Extract<Event, { event: "started" }>;
    writeFileSync(started.job.log as string, "hello\n");
    const page = await fetch(`${base}/api/runs/${queued.id}`, { headers: { authorization: `Bearer ${key}` } });
    expect(await page.text()).toContain(">web › e2e</h1>");
    const runs = await fetch(`${base}/api/runs`, { headers: { authorization: `Bearer ${key}` } });
    expect(await runs.text()).toContain('<div class="branch t-local">');
    const log = await client.request("GET", `/v1/jobs/${queued.id}/log?from=0`);
    expect([log.status, await log.text(), log.headers.get("x-log-next")]).toEqual([200, "hello\n", "6"]);
    expect((await client.request("POST", `/v1/jobs/${queued.id}/log`)).status).toBe(405);
    expect((await client.request("GET", "/v1/dashboard")).status).toBe(405);
    run.hangUp();
    await agent.stop();
    agent = undefined;
    await expect(fetch(`${base}/`)).rejects.toThrow();
  });

  it("says why it couldn't start its dashboard", async () => {
    const taken = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
    try {
      agent = startAgent({ dir, dashboardPort: taken.port as number });
      const res = await client.request("POST", "/v1/dashboard");
      expect(res.status).toBe(500);
      expect(((await res.json()) as { error: string }).error).toStartWith("couldn't start the dashboard: ");
    } finally {
      await taken.stop(true);
    }
  });

  it("keeps the pull request a lookup finds while the agent stops", async () => {
    const pullRequests = new PullRequests({
      hostOf: () => ({
        pullRequest: async () => {
          await Bun.sleep(300);
          return { number: 9, url: "u/9" };
        },
      }),
    });
    agent = startAgent({ dir, pullRequests });
    const run = await submit({ ...job, repo: "r", branch: "b" });
    const id = ((await run.next()) as Extract<Event, { event: "queued" }>).job.id;
    run.hangUp();
    await agent.stop();
    agent = undefined;
    const store = new Store(paths(dir).state);
    expect(store.get(id)?.pr).toEqual({ number: 9, url: "u/9" });
    store.close();
  });

  it("finds the pull request of a job's branch after queueing it, when its run said none", async () => {
    const asked: string[] = [];
    let fail = false;
    const pullRequests = new PullRequests({
      ttlMs: 0,
      hostOf: (repo) =>
        repo === "elsewhere"
          ? undefined
          : {
              pullRequest: async (branch) => {
                asked.push(branch);
                if (fail) throw new Error("no gh");
                return { number: 12, url: "u/12" };
              },
            },
    });
    agent = startAgent({ dir, slots: 3, pullRequests });
    const found = await submit({ ...job, repo: "r", branch: "fix/login" });
    const id = ((await found.next()) as Extract<Event, { event: "queued" }>).job.id;
    await until(() => agent?.queue.get(id)?.pr !== undefined);
    expect(agent.queue.get(id)?.pr).toEqual({ number: 12, url: "u/12" });
    // Said by its run, without a branch, or in a repository whose host isn't known: nothing is asked.
    await submit({ ...job, repo: "r", branch: "b", pr: { number: 3, url: null } });
    await submit({ ...job, repo: "r" });
    await submit({ ...job, repo: "elsewhere", branch: "b" });
    expect(asked).toEqual(["fix/login"]);
    // A host that fails leaves the job without one, and says so in the agent's log.
    fail = true;
    const said: string[] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => said.push(args.join(" "));
    try {
      const failing = await submit({ ...job, repo: "r", branch: "x" });
      const other = ((await failing.next()) as Extract<Event, { event: "queued" }>).job.id;
      await until(() => said.length > 0);
      expect(said[0]).toContain(`couldn't keep the pull request of job \`${other}\``);
      expect(agent.queue.get(other)?.pr).toBeUndefined();
    } finally {
      console.error = error;
    }
  });

  it("cancels a background job whose commit never came, and says when it ended by itself meanwhile", async () => {
    // The code host has no such commit, and answers over ten minutes after the push (the clock is moved on).
    let meanwhile: (() => Promise<void>) | undefined;
    const postStatus = async () => {
      await meanwhile?.();
      setSystemTime(new Date(Date.now() + 11 * 60_000));
      return "no-commit";
    };
    const said: string[] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => said.push(args.join(" "));
    try {
      agent = startAgent({ dir, slots: 2, hostOf: () => ({ postStatus }) as unknown as CodeHost });
      const pushed = { ...job, repo: "r", report: true, background: true };
      const heard: string[] = [];
      const run = await submit({ ...pushed, commit: "a".repeat(40) });
      const listening = (async () => {
        for (let event = await run.next(); event !== undefined; event = await run.next()) heard.push(event.event);
      })().catch(() => {});
      await until(() => heard.some((event) => event.startsWith("cancel")));
      run.hangUp();
      await listening;
      setSystemTime();
      // This one's run goes away as its commit is asked for: it ended, so there is nothing to cancel.
      let id = "";
      const { promise, resolve } = Promise.withResolvers<void>();
      meanwhile = async () => {
        await promise;
        await until(() => agent?.queue.get(id)?.state === "lost");
      };
      const other = await submit({ ...pushed, commit: "b".repeat(40) });
      id = ((await other.next()) as Extract<Event, { event: "queued" }>).job.id;
      other.hangUp();
      resolve();
      await until(() => said.some((line) => line.includes(`couldn't cancel job \`${id}\``)));
    } finally {
      setSystemTime();
      console.error = error;
    }
  });

  it("says who it is, on a socket only its user can open, in a folder it makes for its user alone", async () => {
    const home = join(dir, "home");
    agent = startAgent({ dir: home, slots: 2 });
    const info = await new AgentClient(paths(home).socket).info();
    expect(info).toMatchObject({ api: 1, version: VERSION, pid: process.pid, slots: 2, running: 0 });
    expect(statSync(paths(home).socket).mode & 0o777).toBe(0o600);
    expect(statSync(home).mode & 0o777).toBe(0o700);
  });

  it("queues a job, starts it, and ends it as its run reports, then closes the stream", async () => {
    agent = startAgent({ dir });
    const run = await submit();
    const queued = await run.next();
    expect(queued).toMatchObject({ event: "queued", job: { ...job, state: "queued", weight: 1 }, ahead: [] });
    const {
      job: { id },
      token,
    } = queued as { job: { id: string }; token: string };
    expect(await run.next()).toMatchObject({ event: "started", job: { id, state: "running", target: "local" } });
    expect((await client.info())?.running).toBe(1);
    const res = await client.request("POST", `/v1/jobs/${id}/end`, { exitCode: 0, token });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ job: { id, state: "passed", exitCode: 0 } });
    expect(await run.next()).toMatchObject({ event: "ended", job: { id, state: "passed" } });
    expect(await run.next()).toBeUndefined();
    expect(await (await client.request("GET", `/v1/jobs/${id}`)).json()).toMatchObject({ job: { state: "passed" } });
    expect(await (await client.request("GET", "/v1/jobs")).json()).toMatchObject({ jobs: [{ id, state: "passed" }] });
  });

  it("keeps a second run waiting, behind the first, and cancels it when it hangs up", async () => {
    agent = startAgent({ dir });
    const first = await submit();
    await first.next();
    await first.next();
    const second = await submit({ ...job, name: "unit" });
    const queued = await second.next();
    expect(queued).toMatchObject({ event: "queued", ahead: [{ name: "e2e", state: "running" }] });
    second.hangUp();
    const id = (queued as { job: { id: string } }).job.id;
    await until(() => agent?.queue.get(id)?.state === "canceled");
  });

  it("gives the jobs that ended since a time and those that run, and deletes those that ended 60 days ago", async () => {
    const now = Date.now();
    const clock = { at: now - KEEP_MS - 1000, now: () => clock.at, id: () => crypto.randomUUID() };
    const store = new Store(paths(dir).state, clock);
    const ended = (at: number) => {
      clock.at = at;
      const added = store.add({ ...job, command: ["x"], weight: 1, targets: ["local"] });
      store.start(added.id, "local");
      return store.end(added.id, "passed", 0).id;
    };
    const tooOld = ended(now - KEEP_MS - 1000);
    const old = ended(now - 10 * 24 * 3600_000);
    const recent = ended(now - 1000);
    store.close();
    agent = startAgent({ dir });
    expect(agent.queue.get(tooOld)).toBeUndefined();
    const first = await submit();
    const { job: running } = (await first.next()) as { job: { id: string } };
    await first.next();
    const history = async (since: number) =>
      (
        (await (await client.request("GET", `/v1/history?since=${since}`)).json()) as { jobs: { id: string }[] }
      ).jobs.map((j) => j.id);
    expect(await history(now - 5000)).toEqual([recent, running.id]);
    expect(await history(0)).toEqual([old, recent, running.id]);
  });

  it("says each listed job's usual time, once its name has 3 passed runs, and the last jobs that ended", async () => {
    agent = startAgent({ dir });
    const runs: string[] = [];
    for (let i = 0; i < 3; i++) {
      const run = await submit();
      const { job: queued, token } = (await run.next()) as { job: { id: string }; token: string };
      await run.next();
      await client.request("POST", `/v1/jobs/${queued.id}/end`, { exitCode: 0, token });
      runs.push(queued.id);
    }
    const now = await submit();
    const { job: running } = (await now.next()) as { job: { id: string } };
    await now.next();
    const other = await submit({ ...job, name: "unit" });
    const { job: unit } = (await other.next()) as { job: { id: string } };
    const body = (await (await client.request("GET", "/v1/jobs?state=queued,running&usual=1&recent=2")).json()) as {
      jobs: { id: string }[];
      usual: Record<string, number>;
      recent: { id: string }[];
    };
    expect(body.jobs.map((j) => j.id)).toEqual([running.id, unit.id]);
    expect(Object.keys(body.usual)).toEqual([running.id]);
    // The median of the three runs, as they were kept.
    const times = runs.map((id) => {
      const ran = agent?.queue.get(id) as { startedAt: number; endedAt: number };
      return ran.endedAt - ran.startedAt;
    });
    expect(body.usual[running.id]).toBe([...times].sort((a, b) => a - b)[1] as number);
    expect(body.recent.map((j) => j.id)).toEqual(runs.slice(1).reverse());
    // Those that came back from a standby are said apart: as many of the others are, whichever ended last.
    const apart = async (jobs: string[]) => {
      writeFileSync(paths(dir).back, JSON.stringify({ since: 1, at: Date.now(), jobs }));
      const res = await client.request("GET", "/v1/jobs?back=1&recent=1");
      return ((await res.json()) as typeof body).recent.map((j) => j.id);
    };
    expect(await apart(runs.slice(1))).toEqual(runs.slice(0, 1));
    expect(await apart(runs.slice(0, 1))).toEqual(runs.slice(2));
    // Asked for neither, it says neither, as an agent from before them.
    const plain = (await (await client.request("GET", "/v1/jobs?state=running")).json()) as object;
    expect(Object.keys(plain)).toEqual(["jobs"]);
  });

  it("cancels a waiting job at once and a running one through its run, and lists jobs by state", async () => {
    agent = startAgent({ dir });
    const first = await submit();
    const { job: running, token } = (await first.next()) as { job: { id: string }; token: string };
    await first.next();
    const second = await submit({ ...job, name: "unit" });
    const waiting = ((await second.next()) as { job: { id: string } }).job;
    const list = async (query: string) =>
      ((await (await client.request("GET", `/v1/jobs${query}`)).json()) as { jobs: { id: string }[] }).jobs.map(
        (j) => j.id,
      );
    expect(await list("?state=queued")).toEqual([waiting.id]);
    expect(await list("?state=queued,running")).toEqual([running.id, waiting.id]);

    const canceled = await client.request("POST", `/v1/jobs/${waiting.id}/cancel`);
    expect(canceled.status).toBe(200);
    expect(await canceled.json()).toMatchObject({ job: { id: waiting.id, state: "canceled" } });
    expect(await second.next()).toMatchObject({ event: "canceled", job: { id: waiting.id, state: "canceled" } });
    expect(await second.next()).toBeUndefined();

    const asked = await client.request("POST", `/v1/jobs/${running.id}/cancel`);
    expect(await asked.json()).toMatchObject({ job: { id: running.id, state: "running" } });
    expect(await first.next()).toEqual({ event: "cancel" });
    await client.request("POST", `/v1/jobs/${running.id}/end`, { exitCode: 143, token });
    expect(await first.next()).toMatchObject({ event: "ended", job: { state: "canceled", exitCode: 143 } });
    expect(await list("?state=queued,running")).toEqual([]);
    expect(await list("?state=canceled")).toEqual([running.id, waiting.id]);
  });

  it("counts a run that hangs up without reporting as lost, and gives its slot to the next", async () => {
    agent = startAgent({ dir });
    const first = await submit();
    const id = ((await first.next()) as { job: { id: string } }).job.id;
    await first.next();
    const second = await submit();
    await second.next();
    first.hangUp();
    expect(await second.next()).toMatchObject({ event: "started" });
    expect(agent.queue.get(id)).toMatchObject({ state: "lost", exitCode: null });
  });

  it("counts a run whose process is killed as lost", async () => {
    agent = startAgent({ dir });
    const script = join(dir, "hold.ts");
    writeFileSync(
      script,
      `const res = await fetch("http://towerline/v1/jobs", { unix: ${JSON.stringify(paths(dir).socket)}, method: "POST", body: ${JSON.stringify(JSON.stringify(job))} });
       const reader = res.body.getReader();
       await reader.read();
       console.log("held");
       await Bun.sleep(60_000);`,
    );
    const proc = Bun.spawn([process.execPath, script], { stdout: "pipe" });
    const reader = proc.stdout.getReader();
    await reader.read();
    await until(() => agent?.queue.list()[0]?.state === "running");
    proc.kill("SIGKILL");
    await proc.exited;
    await until(() => agent?.queue.list()[0]?.state === "lost");
  });

  it("sends a heartbeat while a job waits", async () => {
    agent = startAgent({ dir, heartbeatMs: 20 });
    const run = await submit();
    await run.next();
    await run.next();
    expect(await run.next(true)).toEqual({ event: "heartbeat" });
  });

  it("keeps a silent stream open past Bun's idle timeout (10 s)", async () => {
    agent = startAgent({ dir, heartbeatMs: 60_000 });
    const first = await submit();
    const {
      job: { id },
      token,
    } = (await first.next()) as { job: { id: string }; token: string };
    await first.next();
    await Bun.sleep(11_000);
    expect(agent.queue.get(id)?.state).toBe("running");
    await client.request("POST", `/v1/jobs/${id}/end`, { exitCode: 1, token });
    expect(await first.next()).toMatchObject({ event: "ended", job: { state: "failed" } });
  });

  it("answers a mistaken request with what was wrong", async () => {
    agent = startAgent({ dir });
    const res = (method: string, path: string, body?: unknown) => client.request(method, path, body);
    const expectError = async (r: Promise<Response>, status: number, error: string) => {
      const got = await r;
      expect(got.status).toBe(status);
      expect(((await got.json()) as { error: string }).error).toContain(error);
    };
    await expectError(res("POST", "/v1/jobs", { name: "n" }), 400, "`project` is a string");
    await expectError(res("POST", "/v1/jobs", { ...job, targets: ["mars"] }), 400, "no target is called `mars`");
    await expectError(res("POST", "/v1/jobs", { ...job, weight: 2 }), 400, "no target it lists has room");
    await expectError(res("GET", "/v1/jobs/nope"), 404, "no such job");
    await expectError(res("POST", "/v1/jobs/nope/end", { exitCode: 0, token: "t" }), 404, "no such job");
    await expectError(res("GET", "/v2/agent"), 404, "this agent serves API v1");
    await expectError(res("POST", "/v1/agent"), 405, "use GET");
    await expectError(res("DELETE", "/v1/jobs"), 405, "use GET, POST");
    await expectError(res("POST", "/v1/jobs/x"), 405, "use GET");
    await expectError(res("GET", "/v1/jobs/x/end"), 405, "use POST");
    await expectError(res("GET", "/v1/jobs/x/cancel"), 405, "use POST");
    await expectError(res("POST", "/v1/jobs/nope/cancel"), 404, "no such job");
    await expectError(res("GET", "/v1/jobs?state=running,done"), 400, "no state is called `done`");
    await expectError(res("GET", "/v1/history"), 400, "`since` is a time");
    await expectError(res("GET", "/v1/history?since=soon"), 400, "`since` is a time");
    await expectError(res("GET", "/v1/history?since="), 400, "`since` is a time");
    await expectError(res("GET", "/v1/jobs?recent=x"), 400, "`recent` is a whole number, 100 at most");
    await expectError(res("GET", "/v1/jobs?recent=101"), 400, "`recent` is a whole number, 100 at most");
    await expectError(res("GET", "/v1/history?since=-1"), 400, "`since` is a time");
    await expectError(res("POST", "/v1/history?since=0"), 405, "use GET");
    const run = await submit();
    const {
      job: { id },
      token,
    } = (await run.next()) as { job: { id: string }; token: string };
    await run.next();
    await expectError(res("POST", `/v1/jobs/${id}/end`, { exitCode: "0", token }), 400, "`exitCode` is a whole number");
    await expectError(res("POST", `/v1/jobs/${id}/end`, { exitCode: 0 }), 400, "the `token` its run was given");
    await expectError(res("POST", `/v1/jobs/${id}/end`, { exitCode: 0, token: "guess" }), 403, "only the run of job");
    await res("POST", `/v1/jobs/${id}/end`, { exitCode: 0, token });
    await expectError(res("POST", `/v1/jobs/${id}/end`, { exitCode: 0, token }), 409, "only a running job ends");
    await expectError(res("POST", `/v1/jobs/${id}/cancel`), 409, "has ended already");
    const bad = await fetch("http://towerline/v1/jobs", { unix: paths(dir).socket, method: "POST", body: "{" });
    expect(bad.status).toBe(400);
  });

  it("is the only agent on its folder: a second one is refused, and the first keeps its runs", async () => {
    agent = startAgent({ dir });
    const run = await submit();
    await run.next();
    expect(() => startAgent({ dir })).toThrow(AlreadyRunning);
    expect(existsSync(paths(dir).socket)).toBe(true);
    expect(await run.next()).toMatchObject({ event: "started" });
    expect((await client.info())?.running).toBe(1);
  });

  it("serves the folder when another that started at the same moment leaves it", async () => {
    const other = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const { Database } = require("bun:sqlite");
        const db = new Database(process.argv[1], { create: true });
        db.run("begin exclusive");
        console.log("taken");
        setTimeout(() => db.run("rollback"), 300);`,
        paths(dir).lock,
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "inherit" },
    );
    await other.stdout.getReader().read();
    expect(() => startAgent({ dir, lockMs: 0 })).toThrow(AlreadyRunning);
    agent = startAgent({ dir, lockMs: 10_000 });
    expect((await client.info())?.pid).toBe(process.pid);
    expect(await other.exited).toBe(0);
  });

  it("removes the logs past their limit as it starts, those of jobs that failed last, and none a run may write", async () => {
    const p = paths(dir);
    mkdirSync(p.logs, { mode: 0o700 });
    const store = new Store(p.state);
    // Sparse files: nothing is written.
    const logged = (state?: "passed" | "failed") => {
      const { id } = store.add({ ...job, weight: 1, targets: ["local"] });
      const log = logOf(p.logs, id);
      store.start(id, "local", log);
      if (state !== undefined) store.end(id, state);
      writeFileSync(log, "");
      truncateSync(log, Math.floor(LOGS_CAP * 0.6));
      return log;
    };
    const [failed, passed, running] = [logged("failed"), logged("passed"), logged()];
    store.close();
    agent = startAgent({ dir });
    expect([failed, passed, running].map((log) => existsSync(log))).toEqual([true, false, true]);
  });

  it("removes the files past their limit as it starts and as a job does, but none of a job that runs", async () => {
    const { files, state } = paths(dir);
    mkdirSync(files, { mode: 0o700 });
    const keep = (id: string, bytes: number) => {
      mkdirSync(join(files, id));
      writeFileSync(join(files, `${id}.json`), JSON.stringify({ files: 1, bytes, left: 0 }));
    };
    const store = new Store(state);
    const kept = (state?: "passed" | "failed") => {
      const { id } = store.add({ ...job, weight: 1, targets: ["local"] });
      store.start(id, "local", null);
      if (state !== undefined) store.end(id, state);
      keep(id, FILES_CAP * 0.6);
      return id;
    };
    const [failed, passed, running] = [kept("failed"), kept("passed"), kept()];
    store.close();
    const there = () => [failed, passed, running].map((id) => existsSync(join(files, id)));
    agent = startAgent({ dir });
    await until(() => !there()[1]);
    expect(there()).toEqual([true, false, true]);
    const newer = "jnewer0000000000";
    keep(newer, FILES_CAP * 0.6);
    await (await submit()).next();
    // The one that ran is lost by now: the older of the two that failed goes.
    await until(() => !existsSync(join(files, newer)) && !there()[0]);
    expect(there()).toEqual([false, false, true]);
  });

  /** What setting up a standby left, as it was killed two hours ago. */
  const leftBySetUp = () => {
    const its = join(dir, "cloudflare-aB3xY9");
    mkdirSync(its, { recursive: true });
    writeFileSync(join(its, "secrets.json"), "{}");
    utimesSync(its, new Date(), new Date(Date.now() - 2 * 3600_000));
    return its;
  };

  it("deletes what setting up a standby left, which may have its keys", () => {
    const its = leftBySetUp();
    agent = startAgent({ dir });
    expect(existsSync(its)).toBe(false);
  });

  it("deletes that also when it was killed a moment ago, but not while a terminal sets one up", async () => {
    const now = () => utimesSync(leftBySetUp(), new Date(), new Date());
    now();
    agent = startAgent({ dir });
    expect(existsSync(join(dir, "cloudflare-aB3xY9"))).toBe(false);
    await agent.stop();
    now();
    await alone(paths(dir), async () => {
      agent = startAgent({ dir });
    });
    expect(existsSync(join(dir, "cloudflare-aB3xY9"))).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)("starts all the same when it can't delete that, and says so", async () => {
    const kept = leftBySetUp();
    const said: string[] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => void said.push(args.join(" "));
    chmodSync(kept, 0o500);
    try {
      agent = startAgent({ dir });
    } finally {
      console.error = error;
      chmodSync(kept, 0o700);
    }
    expect(said).toEqual([expect.stringContaining("towerline agent: what setting up a standby left wasn't deleted: ")]);
    expect(await client.info()).toMatchObject({ running: 0, queued: 0 });
  });

  it("starts all the same when it can't tell which logs are those of jobs that failed, and removes none", async () => {
    const p = paths(dir);
    mkdirSync(p.logs, { mode: 0o700 });
    const log = logOf(p.logs, "1");
    writeFileSync(log, "");
    truncateSync(log, LOGS_CAP + 1);
    const said: string[] = [];
    const error = console.error;
    const failures = Store.prototype.failures;
    console.error = (...args: unknown[]) => void said.push(args.join(" "));
    Store.prototype.failures = () => {
      throw new Error("disk I/O error");
    };
    try {
      agent = startAgent({ dir });
    } finally {
      console.error = error;
      Store.prototype.failures = failures;
    }
    expect(said).toEqual(["towerline agent: old logs weren't pruned: disk I/O error"]);
    expect(existsSync(log)).toBe(true);
    expect(await client.info()).toMatchObject({ running: 0, queued: 0 });
  });

  it("ends, when it starts again, what was left from before (a crash), and removes a stale socket", async () => {
    mkdirSync(dir, { recursive: true });
    const store = new Store(paths(dir).state);
    const running = store.add({ ...job, weight: 1, targets: ["local"] });
    store.start(running.id, "local");
    store.add({ ...job, weight: 1, targets: ["local"] });
    store.close();
    writeFileSync(paths(dir).socket, "");
    agent = startAgent({ dir });
    expect(agent.abandoned.map((j) => j.state)).toEqual(["lost", "canceled"]);
    expect(await client.info()).toMatchObject({ running: 0, queued: 0 });
  });

  it("follows on the jobs that a cloud runs, which their runs take back by their token", async () => {
    const target = new LastingTarget();
    const steps = { spec: {}, runsOn: ["ubuntu-latest"] };
    const started = () => startAgent({ dir, targets: [target], followMs: 5, runsMs: 200 });
    agent = started();
    const its = { ...job, targets: ["cloud"], steps };
    const [background, terminal] = [await submit({ ...its, background: true }), await submit(its)];
    const { job: a, token } = (await background.next()) as Extract<Event, { event: "queued" }>;
    const { job: b } = (await terminal.next()) as Extract<Event, { event: "queued" }>;
    await until(() => [a.id, b.id].every((id) => agent?.queue.get(id)?.remote !== undefined));
    await agent.stop();
    expect(target.canceled).toEqual([]);
    const said: string[] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => void said.push(args.join(" "));
    try {
      agent = started();
    } finally {
      console.error = error;
    }
    expect(agent.abandoned).toEqual([]);
    expect(said).toEqual([`towerline agent: follows on 2 jobs that run on a cloud: ${a.id}, ${b.id}`]);
    const take = (id: string, body: unknown, method = "POST") => client.request(method, `/v1/jobs/${id}/take`, body);
    expect((await client.request("GET", `/v1/jobs/${a.id}/take`)).status).toBe(405);
    expect((await take(a.id, {})).status).toBe(400);
    expect((await take("nope", { token })).status).toBe(404);
    expect((await take(a.id, { token: "another" })).status).toBe(403);
    const res = await take(a.id, { token });
    expect(res.status).toBe(200);
    const again = new Run(res, new AbortController());
    expect(await again.next()).toMatchObject({ event: "started", remote: true, job: { id: a.id } });
    // The other was a terminal's, and no one came for it.
    await until(() => agent?.queue.get(b.id)?.state === "canceled");
    expect(target.canceled).toEqual([b.id]);
    const result = { result: "success", outputs: {} };
    target.end(a.id, { state: "passed", exitCode: 0, result }, "hi\n");
    expect(await again.next()).toMatchObject({ event: "ended", job: { state: "passed" }, result });
    expect(await again.next()).toBeUndefined();
    // Asked for once it ended, it is said whole, and its stream ends.
    const late = new Run(await take(a.id, { token }), new AbortController());
    expect([(await late.next())?.event, (await late.next())?.event, await late.next()]).toEqual([
      "started",
      "ended",
      undefined,
    ]);
    const local = await submit();
    const { job: c, token: its2 } = (await local.next()) as Extract<Event, { event: "queued" }>;
    expect((await take(c.id, { token: its2 })).status).toBe(409);
    local.hangUp();
  });

  describe("on a folder with jobs that hadn't ended", () => {
    const repo = "https://github.com/acme/web.git";
    const reported = { ...job, weight: 1, repo, commit: "a".repeat(40), report: true, background: true };
    let posted: string[];
    let said: string[];
    let target: FakeTarget;
    let ids: { running: string; queued: string; passed: string };

    /** An agent there, with what it posts, stops and says kept. */
    const startOn = (folder: string) => {
      posted = [];
      said = [];
      target = new FakeTarget();
      const error = console.error;
      console.error = (...args: unknown[]) => void said.push(args.join(" "));
      try {
        agent = startAgent({
          dir: folder,
          targets: [target],
          followMs: 5,
          hostOf: () =>
            ({
              postStatus: async (_: string, { context, state }: CommitStatus) => {
                posted.push(`${context} ${state}`);
                return "posted";
              },
            }) as unknown as CodeHost,
        });
      } finally {
        console.error = error;
      }
      return agent;
    };
    const stop = async () => {
      await agent?.stop();
      agent = undefined;
    };
    const states = (folder: string) => {
      const store = new Store(paths(folder).state);
      const its = [ids.running, ids.queued, ids.passed].map((id) => store.get(id)?.state);
      store.close();
      return its;
    };

    beforeEach(async () => {
      // An agent had it once; it holds what a crash would leave now, one with an end that wasn't posted.
      startOn(join(dir, "mac"));
      await stop();
      const store = new Store(paths(join(dir, "mac")).state);
      const add = (name: string) => store.add({ ...reported, name, targets: ["cloud"] }).id;
      ids = { running: add("e2e"), queued: add("lint"), passed: add("unit") };
      store.start(ids.running, "cloud");
      store.setRemote(ids.running, { id: "run-1" });
      store.start(ids.passed, "cloud");
      store.end(ids.passed, "passed", 0);
      store.close();
    });

    const itsOwn = ["towerline/e2e error", "towerline/lint error", "towerline/unit success"];

    it("ends them, posts it, and stops them where they run", async () => {
      startOn(join(dir, "mac"));
      await until(() => posted.length === 3 && target.canceled.length === 1);
      expect(posted.toSorted()).toEqual(itsOwn);
      expect(target.canceled).toEqual([ids.running]);
      expect(said).toEqual([]);
      expect(states(join(dir, "mac"))).toEqual(["lost", "canceled", "passed"]);
    });

    it("does so in a folder that was moved, and in one from before it was kept whose it is", async () => {
      renameSync(join(dir, "mac"), join(dir, "moved"));
      const db = new Database(paths(join(dir, "moved")).state);
      db.run("delete from kept_in");
      db.close();
      startOn(join(dir, "moved"));
      await until(() => posted.length === 3 && target.canceled.length === 1);
      expect(posted.toSorted()).toEqual(itsOwn);
      await stop();
      renameSync(join(dir, "moved"), join(dir, "again"));
      startOn(join(dir, "again"));
      expect(said).toEqual([]);
    });

    it("ends them there alone in a copy: nothing is posted or stopped, for the agent it is from may run", async () => {
      const copy = join(dir, "copy");
      cpSync(join(dir, "mac"), copy, { recursive: true });
      const its = startOn(copy);
      expect(its.abandoned.map((j) => j.state)).toEqual(["lost", "canceled"]);
      expect(said).toEqual([
        `towerline agent: \`${paths(copy).state}\` is a copy: the jobs that hadn't ended in it (2) are ended here only. Their statuses on their commits, and what runs them on other machines, are left to the agent it is from`,
      ]);
      // A job of its own, on the same commit, is posted as any: by then the others would have been.
      const its2 = its.queue.submit(
        { ...reported, name: "lint", targets: ["cloud"], steps: { spec: {}, runsOn: ["ubuntu-latest"] } },
        () => {},
      );
      await until(() => target.started.length === 1);
      target.end(its2.id, { state: "passed", exitCode: 0 }, "");
      await until(() => posted.includes("towerline/lint success"));
      expect(new Set(posted)).toEqual(new Set(["towerline/lint pending", "towerline/lint success"]));
      expect(target.canceled).toEqual([]);
      expect(states(copy)).toEqual(["lost", "canceled", "passed"]);
      // It is its own from then on.
      await stop();
      startOn(copy);
      expect(said).toEqual([]);
      expect(posted).toEqual([]);
      await stop();
      // The one it is from does with its jobs what it would have.
      startOn(join(dir, "mac"));
      await until(() => posted.length === 3 && target.canceled.length === 1);
      expect(posted.toSorted()).toEqual(itsOwn);
    });

    it.skipIf(process.getuid?.() === 0)(
      "leaves the machines that the other agent made to it, or doesn't start",
      async () => {
        const copy = join(dir, "copy");
        new Made(paths(join(dir, "mac")).celesto).ask("j1", {});
        cpSync(join(dir, "mac"), copy, { recursive: true });
        chmodSync(paths(copy).celesto, 0o500);
        try {
          expect(() => startOn(copy)).toThrow(
            "is a copy of another agent's, whose machines it says, and can't be removed",
          );
          // Nor the next time: it is a copy still.
          expect(() => startOn(copy)).toThrow("is a copy of another agent's");
        } finally {
          chmodSync(paths(copy).celesto, 0o700);
        }
        startOn(copy);
        expect(existsSync(paths(copy).celesto)).toBe(false);
        expect(existsSync(paths(join(dir, "mac")).celesto)).toBe(true);
      },
    );

    it("takes a backup of the state put back over it for a copy, though the file is the same one", async () => {
      const mac = join(dir, "mac");
      const { state, mark } = paths(mac);
      const backup = readFileSync(state);
      startOn(mac);
      // One made while the agent runs is older than its stop.
      const its = new Store(state);
      const during = its.keptIn()?.mark;
      its.close();
      await until(() => posted.length === 3 && target.canceled.length === 1);
      await stop();
      expect(readFileSync(mark, "utf8")).not.toContain(during as string);
      const { ino } = statSync(state);
      writeFileSync(state, backup);
      expect(statSync(state).ino).toBe(ino);
      startOn(mac);
      expect(said).toEqual([expect.stringContaining("is a copy: the jobs that hadn't ended in it (2)")]);
      await stop();
      expect([posted, target.canceled]).toEqual([[], []]);
      // Nor is what was beside it there, when the state alone was taken elsewhere.
      rmSync(mark);
      startOn(mac);
      expect(said).toEqual([expect.stringContaining("is a copy: the jobs that hadn't ended in it (0)")]);
    });

    it("starts when it can't keep which file it is in, and is no copy after", async () => {
      const mac = join(dir, "mac");
      const { mark } = paths(mac);
      const couldnt = (why: string) => [
        expect.stringContaining(`couldn't keep which file the queue's state is in: ${why}`),
      ];
      const { keepIn, abandon } = Store.prototype;
      // The mark is beside the state, and the state can't take it.
      Store.prototype.keepIn = () => {
        throw new Error("disk full");
      };
      try {
        startOn(mac);
        expect(said).toEqual(couldnt("disk full"));
        await stop();
      } finally {
        Store.prototype.keepIn = keepIn;
      }
      startOn(mac);
      expect(said).toEqual([]);
      await stop();
      // It can't even be beside it: a folder is there by then.
      const before = readFileSync(mark);
      Store.prototype.abandon = function (this: Store) {
        rmSync(mark, { recursive: true, force: true });
        mkdirSync(join(mark, "full"), { recursive: true });
        return abandon.call(this);
      };
      try {
        startOn(mac);
        expect(said).toEqual(couldnt("E"));
        await stop();
      } finally {
        Store.prototype.abandon = abandon;
      }
      rmSync(mark, { recursive: true });
      writeFileSync(mark, before);
      startOn(mac);
      expect(said).toEqual([]);
    });
  });

  it("ends the jobs and streams of the runs still connected when it stops", async () => {
    agent = startAgent({ dir });
    const run = await submit();
    await run.next();
    await run.next();
    const waiting = await submit();
    await waiting.next();
    await agent.stop();
    agent = undefined;
    expect(await run.next()).toBeUndefined();
    expect(await waiting.next()).toBeUndefined();
    expect(existsSync(paths(dir).socket)).toBe(false);
    // Kept as their leaving would have: not left for a next start that may never come.
    const store = new Store(paths(dir).state);
    expect(store.list().map((j) => j.state)).toEqual(["lost", "canceled"]);
    store.close();
  });

  it("stops all the same when it can't end the jobs still connected", async () => {
    agent = startAgent({ dir });
    const said: string[] = [];
    const error = console.error;
    const abandon = Store.prototype.abandon;
    console.error = (...args: unknown[]) => void said.push(args.join(" "));
    Store.prototype.abandon = () => {
      throw new Error("disk full");
    };
    try {
      await agent.stop();
    } finally {
      console.error = error;
      Store.prototype.abandon = abandon;
    }
    agent = undefined;
    expect(said).toEqual(["towerline agent: couldn't end the jobs still connected: disk full"]);
    expect(existsSync(paths(dir).socket)).toBe(false);
    // The folder is let go: another agent can take it.
    agent = startAgent({ dir });
  });

  it("leaves once its folder was deleted or moved, and not while it is there", async () => {
    const mac = join(dir, "mac");
    agent = startAgent({ dir: mac, folderMs: 10 });
    let left: Left | undefined;
    void agent.left.then((how) => (left = how));
    await Bun.sleep(100);
    expect(left).toBeUndefined();
    agent.queue.submit({ ...job, weight: 1, targets: ["local"] }, () => {});
    renameSync(mac, join(dir, "moved"));
    await until(() => left !== undefined);
    expect(left).toEqual({ restart: false, gone: true });
    await agent.stop();
    agent = undefined;
    expect(existsSync(mac)).toBe(false);
  });

  it("leaves a folder that another agent has by then as it is", async () => {
    const mac = join(dir, "mac");
    const first = startAgent({ dir: mac, folderMs: 10 });
    rmSync(mac, { recursive: true });
    agent = startAgent({ dir: mac });
    expect(await first.left).toEqual({ restart: false, gone: true });
    const files = () => [readFileSync(paths(mac).mark, "utf8"), readFileSync(paths(mac).pid, "utf8")];
    const its = files();
    await first.stop();
    expect(files()).toEqual(its);
    // It is found there still.
    expect(await new AgentClient(paths(mac).socket).info()).toMatchObject({ running: 0, queued: 0 });
  });

  it("leaves it so when that one came while it stopped", async () => {
    const mac = join(dir, "mac");
    let posting = false;
    const postStatus = () => {
      posting = true;
      return new Promise(() => {});
    };
    const first = startAgent({ dir: mac, hostOf: () => ({ postStatus }) as unknown as CodeHost });
    const reported = { ...job, repo: "https://github.com/acme/web.git", commit: "a".repeat(40), report: true };
    first.queue.submit({ ...reported, weight: 1, targets: ["local"] }, () => {});
    await until(() => posting);
    const stopping = first.stop();
    // Its server is closed; it waits for the status still.
    await until(() => !existsSync(paths(mac).socket));
    rmSync(mac, { recursive: true });
    agent = startAgent({ dir: mac });
    const mark = readFileSync(paths(mac).mark, "utf8");
    await stopping;
    expect(readFileSync(paths(mac).mark, "utf8")).toBe(mark);
    expect(await new AgentClient(paths(mac).socket).info()).toMatchObject({ running: 0, queued: 0 });
  });

  it("doesn't take a lock file that isn't one for an agent that runs", () => {
    new Store(paths(dir).state).close();
    writeFileSync(paths(dir).lock, "x".repeat(200));
    expect(() => startAgent({ dir })).toThrow(/can't take the agent's lock .* \(remove it if no agent runs\)/);
    rmSync(paths(dir).lock);
    agent = startAgent({ dir });
  });

  it("refuses a folder others can write to, and a file of its own there that is a link", () => {
    chmodSync(dir, 0o777);
    expect(() => startAgent({ dir })).toThrow("can be written by other users, so what is in it can't be trusted");
    chmodSync(dir, 0o700);
    symlinkSync(join(dir, "elsewhere.db"), paths(dir).state);
    expect(() => startAgent({ dir })).toThrow(`\`${paths(dir).state}\` isn't a file of yours`);
    rmSync(paths(dir).state);
    // The heads of the watched branches, too.
    symlinkSync(join(dir, "elsewhere.json"), paths(dir).watched);
    expect(() => startAgent({ dir })).toThrow(`\`${paths(dir).watched}\` isn't a file of yours`);
    rmSync(paths(dir).watched);
    agent = startAgent({ dir });
  });

  it("closes its folder to other users when it is open to them", () => {
    chmodSync(dir, 0o755);
    agent = startAgent({ dir });
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("stops even while a request's body never comes, and lets go of its folder", async () => {
    agent = startAgent({ dir });
    const never = new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"project":')) });
    const hanging = fetch("http://towerline/v1/jobs", {
      unix: paths(dir).socket,
      method: "POST",
      body: never,
      duplex: "half",
    } as RequestInit).catch(() => undefined);
    await Bun.sleep(50);
    // Waited for, it would never end.
    await agent.stop();
    agent = undefined;
    await hanging;
    agent = startAgent({ dir });
  });

  it("takes its slots from config.json, and doesn't start on one it can't follow", async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(paths(dir).config, '{"slots": 3}');
    agent = startAgent({ dir });
    expect(await client.info()).toMatchObject({ slots: 3, slotsFrom: paths(dir).config });
    await agent.stop();
    agent = undefined;
    writeFileSync(paths(dir).config, '{"slot": 3}');
    expect(() => startAgent({ dir })).toThrow("has a setting Towerline doesn't know: `slot`");
    // It let go of the folder: the next one, with a good file, starts.
    rmSync(paths(dir).config);
    agent = startAgent({ dir });
    expect(await client.info()).toMatchObject({ slots: 1, slotsFrom: "default" });
    // While it serves, a second agent is told so, whatever the file says now.
    writeFileSync(paths(dir).config, '{"slot": 3}');
    expect(() => startAgent({ dir })).toThrow(AlreadyRunning);
  });

  it("refuses a folder whose socket path would be too long, and one it can't open, letting go of its lock", () => {
    expect(() => startAgent({ dir: join(dir, "x".repeat(120)) })).toThrow("past the 103 a socket allows");
    new Store(paths(dir).state).close();
    writeFileSync(paths(dir).state, "not a database");
    expect(() => startAgent({ dir })).toThrow();
    writeFileSync(paths(dir).state, "");
    agent = startAgent({ dir });
  });
});

describe("an agent leaving", () => {
  /** Whether `agent.left` has resolved, and how. */
  function watchLeft(a: Agent) {
    const seen: { left?: { restart: boolean } } = {};
    void a.left.then((l) => {
      seen.left = l;
    });
    return seen;
  }

  async function started(run: Run) {
    const queued = (await run.next()) as { job: { id: string }; token: string };
    await run.next();
    return queued;
  }

  it("when asked, takes no new job, and leaves once the ones it has end", async () => {
    agent = startAgent({ dir, checkMs: 5 });
    const seen = watchLeft(agent);
    const run = await submit();
    const { job: held, token } = await started(run);
    const res = await client.request("POST", "/v1/agent/stop", { restart: true });
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ running: 1, leaving: { why: "asked" } });
    // A new run is told to try again (with the next agent); the one it has goes on.
    const refused = await client.request("POST", "/v1/jobs", job);
    expect(refused.status).toBe(503);
    expect(await refused.json()).toEqual({ error: "the agent is stopping: try again" });
    await Bun.sleep(30);
    expect(seen.left).toBeUndefined();
    await client.request("POST", `/v1/jobs/${held.id}/end`, { exitCode: 0, token });
    await until(() => seen.left !== undefined);
    expect(seen.left).toEqual({ restart: true });
  });

  it("leaves at once when nothing runs or waits, without a restart unless asked for one", async () => {
    agent = startAgent({ dir });
    const seen = watchLeft(agent);
    expect((await client.info())?.leaving).toBeNull();
    expect((await client.request("POST", "/v1/agent/stop")).status).toBe(202);
    await until(() => seen.left !== undefined);
    expect(seen.left).toEqual({ restart: false });
  });

  it("refuses a stop request it can't read", async () => {
    agent = startAgent({ dir });
    const bad = async (body: string) =>
      (await fetch("http://towerline/v1/agent/stop", { unix: paths(dir).socket, method: "POST", body })).json();
    expect(await bad("{")).toEqual({ error: "a stop request is a JSON object" });
    expect(await bad("[]")).toEqual({ error: "a stop request is a JSON object" });
    expect(await bad('{"restart": "yes"}')).toEqual({ error: "`restart` is true or false" });
    expect((await client.request("GET", "/v1/agent/stop")).status).toBe(405);
    expect((await client.info())?.leaving).toBeNull();
  });

  it("restarts into an upgrade once nothing runs or waits, taking jobs meanwhile", async () => {
    const program = join(dir, "towerline");
    writeFileSync(program, "old");
    let says: string | undefined = "9.9.9";
    agent = startAgent({
      dir: join(dir, "home"),
      checkMs: 5,
      watch: { program, everyMs: 5, version: async () => says },
    });
    client = new AgentClient(paths(join(dir, "home")).socket);
    const seen = watchLeft(agent);
    const socket = paths(join(dir, "home")).socket;
    const res = await fetch("http://towerline/v1/jobs", { unix: socket, method: "POST", body: JSON.stringify(job) });
    const run = new Run(res, new AbortController());
    const { job: held, token } = await started(run);
    // Changed, but it doesn't say a version (half copied): it stays.
    says = undefined;
    writeFileSync(program, "half");
    await Bun.sleep(40);
    expect((await client.info())?.leaving).toBeNull();
    says = VERSION;
    writeFileSync(program, "same version");
    await Bun.sleep(40);
    expect((await client.info())?.leaving).toBeNull();
    says = "9.9.9";
    writeFileSync(program, "upgraded");
    await until(async () => (await client.info())?.leaving);
    expect((await client.info())?.leaving).toEqual({ why: "upgrade", version: "9.9.9" });
    // It takes jobs meanwhile.
    const second = await fetch("http://towerline/v1/jobs", { unix: socket, method: "POST", body: JSON.stringify(job) });
    expect(second.status).toBe(200);
    const waiting = new Run(second, new AbortController());
    const { job: next, token: nextToken } = (await waiting.next()) as { job: { id: string }; token: string };
    await client.request("POST", `/v1/jobs/${held.id}/end`, { exitCode: 0, token });
    expect(await waiting.next()).toMatchObject({ event: "started" });
    expect(seen.left).toBeUndefined();
    await client.request("POST", `/v1/jobs/${next.id}/end`, { exitCode: 0, token: nextToken });
    await until(() => seen.left !== undefined);
    expect(seen.left).toEqual({ restart: true });
  });

  it("stays when, before it left, the upgrade was replaced by a program that doesn't run, or by its own version", async () => {
    const program = join(dir, "towerline");
    writeFileSync(program, "old");
    let says: string | undefined = "9.9.9";
    const home = join(dir, "home");
    agent = startAgent({ dir: home, checkMs: 5, watch: { program, everyMs: 5, version: async () => says } });
    client = new AgentClient(paths(home).socket);
    const seen = watchLeft(agent);
    const res = await fetch("http://towerline/v1/jobs", {
      unix: paths(home).socket,
      method: "POST",
      body: JSON.stringify(job),
    });
    const run = new Run(res, new AbortController());
    const { job: held, token } = await started(run);
    writeFileSync(program, "upgraded");
    await until(async () => (await client.info())?.leaving);
    expect((await client.info())?.leaving).toEqual({ why: "upgrade", version: "9.9.9" });
    // Replaced again, by one that doesn't run: it stays, as it would for its own version, or none there.
    says = undefined;
    writeFileSync(program, "broken");
    await until(async () => (await client.info())?.leaving === null);
    expect((await client.info())?.leaving).toBeNull();
    await client.request("POST", `/v1/jobs/${held.id}/end`, { exitCode: 0, token });
    await Bun.sleep(40);
    expect(seen.left).toBeUndefined();
    says = "9.9.9";
    writeFileSync(program, "upgraded again");
    await until(() => seen.left !== undefined);
    expect(seen.left).toEqual({ restart: true });
  });

  it("doesn't leave into a program that changed again since the upgrade was seen, until it has looked at it", async () => {
    const program = join(dir, "towerline");
    writeFileSync(program, "old");
    let answer: (version: string | undefined) => void = () => {};
    let version = async (): Promise<string | undefined> => "9.9.9";
    const home = join(dir, "home");
    agent = startAgent({ dir: home, checkMs: 5, watch: { program, everyMs: 5, version: () => version() } });
    client = new AgentClient(paths(home).socket);
    const seen = watchLeft(agent);
    const res = await fetch("http://towerline/v1/jobs", {
      unix: paths(home).socket,
      method: "POST",
      body: JSON.stringify(job),
    });
    const { job: held, token } = await started(new Run(res, new AbortController()));
    writeFileSync(program, "upgraded");
    await until(async () => (await client.info())?.leaving);
    // A later upgrade replaces the earlier one.
    version = async () => "9.9.10";
    writeFileSync(program, "upgraded again");
    await until(async () => (await client.info())?.leaving?.version === "9.9.10");
    expect((await client.info())?.leaving).toEqual({ why: "upgrade", version: "9.9.10" });
    // Changed again, and the watcher is still asking it its version when the job ends: the agent waits for that.
    let asked = false;
    version = () => {
      asked = true;
      return new Promise((resolve) => {
        answer = resolve;
      });
    };
    writeFileSync(program, "half copied");
    await until(() => asked);
    await client.request("POST", `/v1/jobs/${held.id}/end`, { exitCode: 0, token });
    await Bun.sleep(40);
    expect(seen.left).toBeUndefined();
    // It doesn't run: the agent stays.
    answer(undefined);
    await until(async () => (await client.info())?.leaving === null);
    expect((await client.info())?.leaving).toBeNull();
    expect(seen.left).toBeUndefined();
  });

  it("asks a new program that didn't run again, and restarts into it once it does", async () => {
    const program = join(dir, "towerline");
    writeFileSync(program, "old");
    // Still being installed, or checked by macOS on its first start: it doesn't run the first two times.
    let asked = 0;
    const version = async () => (++asked <= 2 ? undefined : "9.9.9");
    agent = startAgent({ dir: join(dir, "home"), checkMs: 5, watch: { program, everyMs: 5, version } });
    const seen = watchLeft(agent);
    writeFileSync(program, "upgraded");
    await until(() => seen.left !== undefined);
    expect(seen.left).toEqual({ restart: true });
    expect(asked).toBe(3);
  });

  it("leaves a new program that doesn't run alone after asking it a few times, and says what to run", async () => {
    const program = join(dir, "towerline");
    writeFileSync(program, "old");
    let asked = 0;
    let says: string | undefined;
    const version = async () => {
      asked++;
      return says;
    };
    const said: string[] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => void said.push(args.join(" "));
    try {
      agent = startAgent({ dir: join(dir, "home"), checkMs: 5, watch: { program, everyMs: 5, version, tries: 3 } });
      client = new AgentClient(paths(join(dir, "home")).socket);
      const seen = watchLeft(agent);
      writeFileSync(program, "not for this machine");
      await until(() => said.some((line) => line.includes("didn't run")));
      await Bun.sleep(40);
      expect(asked).toBe(3);
      expect(said.filter((line) => line.includes("didn't run"))).toEqual([
        `towerline agent: \`${program}\` changed, but didn't run when asked 3 times: staying as I am (once it runs, \`towerline agent restart\` starts it)`,
      ]);
      expect((await client.info())?.leaving).toBeNull();
      // Changed again: asked again.
      says = "9.9.9";
      writeFileSync(program, "upgraded");
      await until(() => seen.left !== undefined);
      expect(asked).toBe(4);
    } finally {
      console.error = error;
    }
  });

  it("counts the asks of each new program on its own", async () => {
    const program = join(dir, "towerline");
    writeFileSync(program, "old");
    const asked = new Map<string, number>();
    const version = async () => {
      const there = readFileSync(program, "utf8");
      asked.set(there, (asked.get(there) ?? 0) + 1);
      return undefined;
    };
    const error = console.error;
    console.error = () => {};
    try {
      agent = startAgent({ dir: join(dir, "home"), checkMs: 5, watch: { program, everyMs: 5, version, tries: 3 } });
      writeFileSync(program, "first");
      await until(() => (asked.get("first") ?? 0) >= 1);
      // Changed while the first is asked again: the second has its own 3 asks.
      writeFileSync(program, "the second");
      await until(() => asked.get("the second") === 3);
      await Bun.sleep(40);
      expect(asked.get("the second")).toBe(3);
    } finally {
      console.error = error;
    }
  });

  it("goes back to an upgrade once its program is put back, after one that didn't run replaced it", async () => {
    // The program is a link: to the upgrade, then to one that doesn't run, then to the upgrade again, as it was.
    const [old, upgraded, broken] = ["old", "upgraded", "broken"].map((name) => join(dir, name)) as [
      string,
      string,
      string,
    ];
    for (const file of [old, upgraded, broken]) writeFileSync(file, file);
    const program = join(dir, "towerline");
    symlinkSync(old, program);
    const relink = (to: string) => {
      rmSync(program);
      symlinkSync(to, program);
    };
    const version = async (): Promise<string | undefined> =>
      realpathSync(program) === realpathSync(broken) ? undefined : "9.9.9";
    const home = join(dir, "home");
    agent = startAgent({ dir: home, checkMs: 5, watch: { program, everyMs: 5, version, tries: 1000 } });
    client = new AgentClient(paths(home).socket);
    const seen = watchLeft(agent);
    const res = await fetch("http://towerline/v1/jobs", {
      unix: paths(home).socket,
      method: "POST",
      body: JSON.stringify(job),
    });
    const { job: held, token } = await started(new Run(res, new AbortController()));
    relink(upgraded);
    await until(async () => (await client.info())?.leaving);
    expect((await client.info())?.leaving).toEqual({ why: "upgrade", version: "9.9.9" });
    relink(broken);
    await until(async () => (await client.info())?.leaving === null);
    expect((await client.info())?.leaving).toBeNull();
    relink(upgraded);
    await until(async () => (await client.info())?.leaving);
    expect((await client.info())?.leaving).toEqual({ why: "upgrade", version: "9.9.9" });
    await client.request("POST", `/v1/jobs/${held.id}/end`, { exitCode: 0, token });
    await until(() => seen.left !== undefined);
    expect(seen.left).toEqual({ restart: true });
  });

  it("stays when its program goes away, or says its own version again", async () => {
    const program = join(dir, "towerline");
    writeFileSync(program, "old");
    let says = "9.9.9";
    const home = join(dir, "home");
    agent = startAgent({ dir: home, checkMs: 5, watch: { program, everyMs: 5, version: async () => says } });
    client = new AgentClient(paths(home).socket);
    const seen = watchLeft(agent);
    await fetch("http://towerline/v1/jobs", { unix: paths(home).socket, method: "POST", body: JSON.stringify(job) });
    writeFileSync(program, "upgraded");
    await until(async () => (await client.info())?.leaving);
    rmSync(program);
    await until(async () => (await client.info())?.leaving === null);
    expect((await client.info())?.leaving).toBeNull();
    says = VERSION;
    writeFileSync(program, "this version");
    await Bun.sleep(40);
    expect((await client.info())?.leaving).toBeNull();
    expect(seen.left).toBeUndefined();
  });

  it("knows a program by the file it leads to, and asks it its version", async () => {
    const program = join(dir, "towerline");
    expect(identity(program)).toBeUndefined();
    writeFileSync(program, "#!/bin/sh\necho 1.2.3\n");
    chmodSync(program, 0o755);
    const link = join(dir, "opt");
    symlinkSync(program, link);
    expect(identity(link)).toBe(identity(program));
    expect(await programVersion(link)).toBe("1.2.3");
    writeFileSync(program, "#!/bin/sh\necho not a version\n");
    expect(await programVersion(program)).toBeUndefined();
    writeFileSync(program, "#!/bin/sh\nexit 1\n");
    expect(await programVersion(program)).toBeUndefined();
    expect(await programVersion(join(dir, "missing"))).toBeUndefined();
    writeFileSync(program, "#!/bin/sh\nexec sleep 300\n");
    expect(await programVersion(program, 50)).toBeUndefined();
  });
});

describe("the agent and old checkouts", () => {
  it("deletes those of a folder that is gone, on a timer, and says what the others take", async () => {
    const { checkouts } = paths(dir);
    const [old, kept] = [join(checkouts, "web-0123456789"), join(checkouts, "web-abcdef0123")];
    for (const base of [old, kept]) mkdirSync(join(base, "1"), { recursive: true });
    writeFileSync(join(kept, "repository.json"), JSON.stringify({ project: "web", root: dir }));
    const said: string[] = [];
    const { error } = console;
    console.error = (line: string) => said.push(line);
    try {
      agent = startAgent({ dir, tidyMs: 5 });
      const client = new AgentClient(agent.socket);
      expect((await client.info())?.checkouts?.count).toBe(2);
      const past = new Date(Date.now() - 8 * 24 * 60 * 60_000);
      for (const base of [old, kept]) for (const at of [join(base, "1"), base]) utimesSync(at, past, past);
      await until(() => !existsSync(old));
      expect(existsSync(old)).toBe(false);
      expect(existsSync(join(kept, "1"))).toBe(true);
      await until(async () => (await client.info())?.checkouts?.bytes !== undefined);
      expect((await client.info())?.checkouts).toEqual({ count: 1, bytes: expect.any(Number) });
      expect(said.join()).toContain("deleted a checkout of `web-0123456789`: unused");
    } finally {
      console.error = error;
    }
  });
});

describe("the agent and jobs' containers", () => {
  it("removes what killed runs left, at its start and then on a timer, one look at a time", async () => {
    const looks: string[] = [];
    let free = () => {};
    const said: string[] = [];
    const { error } = console;
    console.error = (line: string) => said.push(line);
    try {
      agent = startAgent({
        dir,
        sweepMs: 5,
        sweepContainers: (at) => {
          looks.push(at);
          if (looks.length === 2) return Promise.reject(new Error("no engine"));
          return new Promise((resolve) => {
            free = resolve;
          });
        },
      });
      await until(() => looks.length > 0);
      await Bun.sleep(40);
      expect(looks).toEqual([dir]);
      free();
      await until(() => looks.length >= 3);
      expect(looks).toEqual([dir, dir, dir]);
      expect(said.join()).toContain("couldn't remove what a job's container left: no engine");
      free();
      await agent.stop();
      agent = undefined;
      const { length } = looks;
      await Bun.sleep(30);
      expect(looks).toHaveLength(length);
    } finally {
      console.error = error;
    }
  });
});
