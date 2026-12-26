import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Event } from "../src/api.ts";
import { cloudTargets } from "../src/cli.ts";
import {
  type Answer,
  GITHUB_SYSTEMS,
  type GitHubApi,
  GitHubTarget,
  ghApi,
  githubApi,
  httpApi,
  parseAnswer,
  readable,
} from "../src/github.ts";
import { type Job, type JobRequest, StartRefused, type Status, type Target } from "../src/model.ts";
import { Queue } from "../src/queue.ts";
import { Store } from "../src/store.ts";
import { until } from "./until.ts";

const COMMIT = "a".repeat(40);
const steps = {
  spec: { job: "check" },
  runsOn: ["ubuntu-latest"],
  tools: { node: { version: "24" } },
  pushed: true,
};
const request: JobRequest = {
  project: "web",
  name: "ci/check",
  command: ["towerline", "steps", "spec.json"],
  weight: 1,
  targets: ["github"],
  commit: COMMIT,
  repo: "https://github.com/acme/web.git",
  steps,
};

/** A GitHub API that answers by route (`METHOD path`), in turn when a route has several answers, and keeps what it was asked. */
function fakeApi(routes: Record<string, Answer | Answer[]>, ready: string | undefined = undefined) {
  const asked: { method: string; path: string; body?: Record<string, unknown> }[] = [];
  const api: GitHubApi = {
    async request(method, path, body) {
      asked.push({ method, path, ...(body === undefined ? {} : { body }) });
      const route = routes[`${method} ${path}`];
      if (route === undefined) return { status: 404, body: '{"message":"Not Found"}' };
      return Array.isArray(route) ? (route.length > 1 ? (route.shift() as Answer) : (route[0] as Answer)) : route;
    },
    async ready() {
      return ready;
    },
  };
  return { api, asked };
}

const ok = (body: unknown): Answer => ({ status: 200, body: JSON.stringify(body) });
const RELEASED = { "GET repos/thiagodmont/towerline/releases/tags/v1.2.3": ok({ tag_name: "v1.2.3" }) };
const REPO = { "GET repos/acme/web": ok({ default_branch: "main" }) };
const PUSHED = { [`GET repos/acme/web/commits/${COMMIT}`]: ok({ sha: COMMIT }) };
const DISPATCH = "POST repos/acme/web/actions/workflows/towerline.yml/dispatches";
const STARTED = { [DISPATCH]: ok({ workflow_run_id: 77, html_url: "https://github.com/acme/web/actions/runs/77" }) };

function target(
  routes: Record<string, Answer | Answer[]>,
  extra: Partial<ConstructorParameters<typeof GitHubTarget>[0]> = {},
) {
  const fake = fakeApi(routes);
  let now = 0;
  const github = new GitHubTarget({
    api: fake.api,
    version: "1.2.3",
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    ...extra,
  });
  return { github, ...fake, wait: (ms: number) => (now += ms) };
}

const job = (more: Partial<Job> = {}): Job => ({
  ...request,
  id: "j1",
  state: "running",
  target: "github",
  createdAt: 0,
  startedAt: 0,
  endedAt: null,
  exitCode: null,
  log: null,
  ...more,
});

describe("GitHub's API", () => {
  it("is asked through `gh api`, its answer read whole, whatever its status", async () => {
    const calls: string[][] = [];
    const api = ghApi(async (command) => {
      calls.push([...command]);
      if (command[1] === "auth") return { code: 0, out: "" };
      if (command[2] === "--help") return { code: 0, out: "Flags:\n  --allow-escape-sequences   Allow printing" };
      return { code: 1, out: 'HTTP/2.0 422 Unprocessable Entity\r\nX-A: b\r\n\r\n{"message":"no"}' };
    });
    expect(
      await api.request("POST", "repos/a/b/x", { ref: "main", flag: true, inputs: { a: "1", spec: "@x" } }),
    ).toEqual({ status: 422, body: '{"message":"no"}' });
    // Strings as they are (`-f`, never `@file`), booleans as booleans, inputs one level down; a log's colors allowed.
    expect(calls[0]).toEqual(["gh", "api", "--help"]);
    expect(calls[1]).toEqual([
      "gh",
      "api",
      "--include",
      "--allow-escape-sequences",
      "--method",
      "POST",
      "repos/a/b/x",
      "-f",
      "ref=main",
      "-F",
      "flag=true",
      "-f",
      "inputs[a]=1",
      "-f",
      "inputs[spec]=@x",
    ]);
    expect(await api.ready()).toBeUndefined();
    // Asked once; a `gh` that doesn't know the flag isn't given it.
    await api.request("GET", "x");
    expect(calls.filter((c) => c[2] === "--help")).toHaveLength(1);
    const older: string[][] = [];
    await ghApi(async (command) => {
      older.push([...command]);
      return { code: 0, out: command[2] === "--help" ? "Flags:\n  --cache duration" : "HTTP/2.0 200 OK\r\n\r\n{}" };
    }).request("GET", "x");
    expect(older[1]).toEqual(["gh", "api", "--include", "--method", "GET", "x"]);
    // A `gh` that didn't answer (its time ran out) is asked again.
    const probes: number[] = [];
    const slow = ghApi(async (command) => {
      if (command[2] === "--help") {
        probes.push(probes.length);
        return probes.length === 1 ? { code: 1, out: "" } : { code: 0, out: "--allow-escape-sequences" };
      }
      return { code: 0, out: "HTTP/2.0 200 OK\r\n\r\n{}" };
    });
    await slow.request("GET", "x");
    await slow.request("GET", "x");
    await slow.request("GET", "x");
    expect(probes).toHaveLength(2);
  });

  it("says when `gh` isn't there, isn't logged in, or said nothing", async () => {
    const missing = ghApi(async () => ({ code: 127, out: "" }));
    await expect(missing.request("GET", "x")).rejects.toThrow("`gh` isn't installed");
    expect(await missing.ready()).toBe("`gh` isn't installed (or give the agent a token: `GH_TOKEN`)");
    const out = ghApi(async () => ({ code: 1, out: "" }));
    await expect(out.request("GET", "x")).rejects.toThrow("`gh api` said nothing (exit 1)");
    expect(await out.ready()).toBe("`gh` isn't logged in (`gh auth login`, or `GH_TOKEN` in the agent's environment)");
    expect(parseAnswer("HTTP/1.1 204 No Content")).toEqual({ status: 204, body: "" });
    expect(parseAnswer("not http")).toBeUndefined();
  });

  it("is asked over HTTPS with a token when the environment has one", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(url.endsWith("rate_limit") ? "{}" : '{"ok":1}', {
        status: url.endsWith("rate_limit") && seen.length > 2 ? 401 : 200,
      });
    }) as unknown as typeof fetch;
    const api = httpApi("t0ken", fetcher);
    expect(await api.request("POST", "repos/a/b/x", { ref: "main" })).toEqual({ status: 200, body: '{"ok":1}' });
    expect(seen[0]?.url).toBe("https://api.github.com/repos/a/b/x");
    expect(seen[0]?.init.body).toBe('{"ref":"main"}');
    expect((seen[0]?.init.headers as Record<string, string>).Authorization).toBe("Bearer t0ken");
    expect((seen[0]?.init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(await api.ready()).toBeUndefined();
    expect(await api.ready()).toBe("GitHub refused the token in `GH_TOKEN` (401)");
    // With a token in the environment, over HTTPS; without, through `gh` (neither asked here).
    expect(Object.keys(githubApi({ GH_TOKEN: "x" }))).toEqual(["request", "ready"]);
    expect(Object.keys(githubApi({ PATH: "" }))).toEqual(["request", "ready"]);
  });
});

describe("the GitHub target", () => {
  it("can run jobs once it checked it can, and says why not when it can't", async () => {
    const fake = fakeApi({}, "`gh` isn't logged in");
    const github = new GitHubTarget({ api: fake.api, version: "1.2.3" });
    expect(github.unavailable()).toBe("not checked yet");
    await github.check();
    expect(github.unavailable()).toBe("`gh` isn't logged in");
    const broken = new GitHubTarget({
      api: { ...fake.api, ready: () => Promise.reject(new Error("offline")) },
      version: "1.2.3",
    });
    await broken.check();
    expect(broken.unavailable()).toBe("GitHub couldn't be asked: offline");
    expect(github.systems).toEqual(["linux", "macos"]);
    expect(github.fits()).toBe(true);
    expect(new GitHubTarget({ api: fake.api, version: "1", room: 1 }).hasRoom(job(), [job()])).toBe(false);
  });

  it("takes a commit of a GitHub repository, from a clean tree, pushed or about to be", () => {
    const { github } = target({});
    expect(github.refuses(request)).toBeUndefined();
    const { commit: _, ...noCommit } = request;
    expect(github.refuses(noCommit)).toBe("it has no commit: GitHub runs a commit");
    expect(github.refuses({ ...request, dirty: true })).toBe(
      "its working tree has changes: only a commit runs on GitHub",
    );
    expect(github.refuses({ ...request, repo: "https://gitlab.com/acme/web.git" })).toBe(
      "its repository isn't on github.com",
    );
    // A run in the foreground of a pre-push hook holds its push; one in the background is queued as it goes.
    const unpushed = { ...request, steps: { ...steps, pushed: false } };
    expect(github.refuses(unpushed)).toBe("its commit isn't pushed yet");
    expect(github.refuses({ ...unpushed, background: true })).toBeUndefined();
  });

  it("starts a run of the repository's dispatcher for the job's commit, once its commit is there", async () => {
    const { github, asked } = target({
      ...RELEASED,
      ...REPO,
      [`GET repos/acme/web/commits/${COMMIT}`]: [{ status: 422, body: "{}" }, ok({ sha: COMMIT })],
      ...STARTED,
    });
    const turns: string[] = [];
    const turn = { waits: () => void turns.push("waits"), asks: () => void turns.push("asks") };
    expect(await github.start(job({ background: true }), turn)).toEqual({
      log: null,
      remote: { id: "77", url: "https://github.com/acme/web/actions/runs/77", waits: true },
    });
    // It says that it waits for the commit, then that it asks for the run.
    expect(turns).toEqual(["waits", "asks"]);
    expect(asked.find((a) => a.path.endsWith("/dispatches"))?.body).toEqual({
      ref: "main",
      inputs: {
        name: "ci/check · j1",
        commit: COMMIT,
        "runs-on": '"ubuntu-latest"',
        towerline: "1.2.3",
        spec: '{"job":"check"}',
        tools: '{"node":{"version":"24"}}',
      },
      return_run_details: true,
    });
    // The release is asked once; the commit until it was there, and one that is there isn't waited for.
    await github.start(job({ id: "j2", steps: { ...steps, runsOn: ["self-hosted", "linux"] } }), turn);
    expect(turns).toHaveLength(2);
    expect(asked.filter((a) => a.path.includes("releases")).length).toBe(1);
    expect(asked.filter((a) => a.path.includes("/commits/")).length).toBe(3);
    expect(asked.at(-1)?.body?.inputs).toMatchObject({ "runs-on": '["self-hosted","linux"]' });
    // The project's dispatcher, when its settings name another.
    const ci = target({
      ...RELEASED,
      ...REPO,
      ...PUSHED,
      "POST repos/acme/web/actions/workflows/ci.yml/dispatches": ok({ workflow_run_id: 78 }),
    });
    expect(await ci.github.start(job({ steps: { ...steps, dispatcher: "ci.yml" } }))).toEqual({
      log: null,
      remote: { id: "78", waits: true },
    });
  });

  it("cancels a job whose commit never reaches GitHub: its push didn't happen", async () => {
    const { github } = target({ ...RELEASED, ...REPO }, { pushWaitMs: 20_000, pushPollMs: 5000 });
    const started = github.start(job({ background: true }));
    await expect(started).rejects.toThrow("its commit never reached GitHub: the push didn't happen");
    await started.catch((error: unknown) => expect((error as Error).constructor.name).toBe("StartCanceled"));
    // A run in the foreground was pushed before it ran: not there, it went elsewhere, and fails at once.
    const { github: here, asked } = target({ ...RELEASED, ...REPO }, { pushWaitMs: 20_000 });
    await expect(here.start(job())).rejects.toThrow("its commit isn't on GitHub (acme/web): pushed to another remote?");
    await Bun.sleep(1);
    expect(asked.filter((a) => a.path.includes("/commits/"))).toHaveLength(1);
  });

  it("says why it couldn't start one", async () => {
    const fails = async (routes: Record<string, Answer | Answer[]>, more: Partial<Job> = {}) => {
      const { github } = target(routes);
      return github.start(job(more)).then(
        () => "started",
        (error: Error) => error.message,
      );
    };
    const ready = { ...RELEASED, ...REPO, ...PUSHED };
    expect(await fails({ ...REPO, ...PUSHED })).toBe(
      "Towerline 1.2.3 isn't released: GitHub's machines install a released Towerline, the agent's version",
    );
    // A release GitHub couldn't say is there isn't taken as there.
    expect(
      await fails({
        ...REPO,
        ...PUSHED,
        "GET repos/thiagodmont/towerline/releases/tags/v1.2.3": { status: 503, body: "" },
      }),
    ).toBe("GitHub answered 503: no message");
    expect(await fails(ready)).toBe(
      "acme/web has no .github/workflows/towerline.yml on main, or this login can't start it: copy Towerline's dispatcher there (docs/plan/github.md › GitHub's machines)",
    );
    expect(
      await fails({ ...ready, [DISPATCH]: { status: 422, body: '{"message":"Unexpected inputs provided"}' } }),
    ).toBe(
      "GitHub refused its inputs (Unexpected inputs provided): acme/web's .github/workflows/towerline.yml may be older than this Towerline's",
    );
    expect(await fails({ ...ready, [DISPATCH]: { status: 500, body: "oops\nmore" } })).toBe(
      "GitHub answered 500: oops",
    );
    expect(await fails({ ...ready, [DISPATCH]: ok({}) })).toBe("GitHub didn't say which run it started");
    expect(await fails({ ...RELEASED, ...PUSHED })).toBe(
      "GitHub didn't say acme/web's default branch (404): Not Found",
    );
    expect(
      await fails({ ...RELEASED, ...REPO, [`GET repos/acme/web/commits/${COMMIT}`]: { status: 500, body: "{}" } }),
    ).toBe("GitHub answered 500: no message");
    expect(await fails(ready, { steps: { ...steps, spec: { big: "x".repeat(70_000) } } })).toContain(
      "its spec is too long for GitHub's inputs",
    );
    const { steps: _, ...command } = job();
    await expect(target(ready).github.start(command)).rejects.toThrow("it isn't a workflow job");
  });

  it("is unavailable once GitHub refuses its login, until it checks again", async () => {
    const { github } = target({
      ...RELEASED,
      ...REPO,
      ...PUSHED,
      [DISPATCH]: { status: 401, body: '{"message":"Bad credentials"}' },
    });
    await expect(github.start(job())).rejects.toThrow("GitHub refused the login (401): Bad credentials");
    await Bun.sleep(1);
    expect(github.unavailable()).toBeUndefined();
  });

  it("follows its run, and ends it as the run and its result line say", async () => {
    const run = (status: string, conclusion: string | null = null) => ok({ status, conclusion });
    const log = (line: string) => ({
      status: 200,
      body: `﻿2026-12-16T10:00:00.0Z ##[group]Run x\n2026-12-16T10:00:01.0Z ${line}\n`,
    });
    const { github, wait } = target(
      {
        "GET repos/acme/web/actions/runs/77": [run("queued"), run("in_progress"), run("completed", "success")],
        "GET repos/acme/web/actions/runs/77/jobs": ok({ jobs: [{ id: 8, conclusion: "skipped" }, { id: 9 }] }),
        "GET repos/acme/web/actions/jobs/9/logs": log(
          'towerline-result: {"v":1,"exitCode":0,"result":"success","outputs":{"a":"1"}}',
        ),
      },
      { logWaitMs: 1000 },
    );
    const started = job({ remote: { id: "77" } });
    expect(await github.status(started)).toEqual({ state: "running" });
    expect(await github.status(started)).toEqual({ state: "running" });
    expect(await github.status(started)).toEqual({
      state: "passed",
      exitCode: 0,
      result: { result: "success", outputs: { a: "1" } },
    });
    // Its log, kept once read, as it reads: no timestamps.
    expect(await github.logs(started)).toBe(
      '##[group]Run x\ntowerline-result: {"v":1,"exitCode":0,"result":"success","outputs":{"a":"1"}}\n',
    );
    wait(0);
  });

  it("says that a job waits until GitHub gave it a machine, by the job: its run has others, skipped", async () => {
    const skipped = { id: 8, status: "completed", conclusion: "skipped", runner_id: null, steps: [] };
    const jobs = (...its: object[]) => ok({ jobs: [skipped, ...its] });
    const { github, asked } = target({
      "GET repos/acme/web/actions/runs/77": ok({ status: "in_progress", conclusion: null }),
      "GET repos/acme/web/actions/runs/77/jobs": [
        jobs(),
        jobs({ id: 9, status: "queued", conclusion: null, runner_id: null, steps: [] }),
        jobs({ id: 9, status: "in_progress", conclusion: null, runner_id: 1021, steps: [{ name: "Set up job" }] }),
      ],
    });
    const waits = job({ remote: { id: "77", waits: true } });
    expect(await github.status(waits)).toEqual({ state: "running", waits: true });
    expect(await github.status(waits)).toEqual({ state: "running", waits: true });
    expect(await github.status(waits)).toEqual({ state: "running" });
    // Known to have one, its job isn't asked after until it ended.
    const before = asked.length;
    expect(await github.status(job({ remote: { id: "77" } }))).toEqual({ state: "running" });
    expect(asked).toHaveLength(before + 1);
  });

  describe("a run that GitHub ended without giving it a machine", () => {
    // What it answered on 2026-11-19 for a job of an account whose payments had failed.
    const WORDS =
      "The job was not started because recent account payments have failed or your spending limit needs to be increased. Please check the 'Billing & plans' section in your settings";
    const ITS = { id: 9, conclusion: "failure", runner_id: 0, runner_name: "", steps: [] as object[] };
    const NOTES = "GET repos/acme/web/check-runs/9/annotations";
    const page = "https://github.com/acme/web/actions/runs/77";
    const ended = (its: object, notes: Answer = { status: 404, body: "{}" }, conclusion = "failure") =>
      target(
        {
          "GET repos/acme/web/actions/runs/77": ok({ status: "completed", conclusion }),
          "GET repos/acme/web/actions/runs/77/jobs": ok({ jobs: [its] }),
          [NOTES]: notes,
        },
        { logWaitMs: 1000 },
      );
    const started = job({ remote: { id: "77", url: page, waits: true } });

    it("is refused at once, in GitHub's words when they can be read", async () => {
      const { github, asked } = ended(ITS, ok([{ annotation_level: "failure", title: "", message: WORDS }]));
      const status = await github.status(started);
      expect(status).toEqual({ state: "refused", why: expect.any(StartRefused) });
      const { why } = status as Extract<Status, { state: "refused" }>;
      expect(why.message).toBe(WORDS.replace("The job was not started because ", ""));
      // Nothing says that it ends by itself.
      expect([why.ends, why.afterMs]).toEqual([false, undefined]);
      expect(asked.map((a) => a.path)).not.toContain("repos/acme/web/actions/jobs/9/logs");
      // A runner GitHub says is none, too.
      expect(await ended({ ...ITS, runner_id: null }).github.status(started)).toMatchObject({ state: "refused" });
    });

    it("is refused all the same when they can't, saying where they are", async () => {
      const said = `GitHub gave it no machine: ${page} says why`;
      for (const notes of [{ status: 403, body: "{}" }, { status: 200, body: "not JSON" }, ok([]), ok([null, {}])]) {
        const { why } = (await ended(ITS, notes).github.status(started)) as Extract<Status, { state: "refused" }>;
        expect(why.message).toBe(said);
      }
      const { github, api } = ended(ITS);
      const ask = api.request.bind(api);
      api.request = async (method, path, body) => {
        if (path.endsWith("/annotations")) throw new Error("no network");
        return ask(method, path, body);
      };
      const { why } = (await github.status(job({ remote: { id: "77" } }))) as Extract<Status, { state: "refused" }>;
      expect(why.message).toBe("GitHub gave it no machine: its run's page says why");
    });

    it("isn't one that failed on a machine, whatever its step, nor one that was canceled", async () => {
      const step = { name: "Set up job", conclusion: "failure" };
      for (const its of [
        { ...ITS, runner_id: 1021, steps: [step] },
        { ...ITS, runner_id: 1021 },
        { ...ITS, steps: [step] },
        { id: 9 },
      ]) {
        const { github, wait } = ended(its);
        const had = "runner_id" in its && its.runner_id === 1021;
        expect(await github.status(started)).toEqual({ state: "running", ...(had ? {} : { waits: true }) });
        wait(1000);
        expect(await github.status(started)).toEqual({ state: "failed", exitCode: null });
      }
      // It never had a machine, and isn't said to have had one while its log is waited for.
      const canceled = ended({ ...ITS, conclusion: "cancelled" }, undefined, "cancelled");
      expect(await canceled.github.status(started)).toEqual({ state: "running", waits: true });
      canceled.wait(1000);
      expect(await canceled.github.status(started)).toEqual({ state: "canceled", exitCode: null });
    });
  });

  it("waits a while for an ended run's log, then ends it without", async () => {
    const { github, wait } = target(
      {
        "GET repos/acme/web/actions/runs/77": ok({ status: "completed", conclusion: "failure" }),
        "GET repos/acme/web/actions/runs/77/jobs": ok({ jobs: [] }),
      },
      { logWaitMs: 1000 },
    );
    const started = job({ remote: { id: "77" } });
    expect(await github.status(started)).toEqual({ state: "running" });
    wait(1000);
    expect(await github.status(started)).toEqual({ state: "failed", exitCode: null });
    expect(await github.logs(started)).toBeNull();
  });

  it("fails a run that passed without saying how its steps ended, and asks again when GitHub fails to say", async () => {
    const { github } = target({
      "GET repos/acme/web/actions/runs/77": ok({ status: "completed", conclusion: "success" }),
      "GET repos/acme/web/actions/runs/77/jobs": ok({ jobs: [{ id: 9 }] }),
      "GET repos/acme/web/actions/jobs/9/logs": { status: 200, body: "no result line\n" },
      "GET repos/acme/web/actions/runs/78": ok({ status: "completed", conclusion: "success" }),
      "GET repos/acme/web/actions/runs/78/jobs": ok({ jobs: [{ id: 10 }] }),
      "GET repos/acme/web/actions/jobs/10/logs": { status: 500, body: "" },
      "GET repos/acme/web/actions/runs/79": ok({ status: "completed", conclusion: "success" }),
      "GET repos/acme/web/actions/runs/79/jobs": { status: 502, body: "" },
    });
    expect(await github.status(job({ remote: { id: "77" } }))).toEqual({ state: "failed", exitCode: null });
    await expect(github.status(job({ id: "j2", remote: { id: "78" } }))).rejects.toThrow("GitHub answered 500");
    await expect(github.status(job({ id: "j3", remote: { id: "79" } }))).rejects.toThrow("GitHub answered 502");
  });

  it("says a run GitHub doesn't know is lost, a canceled one canceled, and an answer it can't read", async () => {
    const { github } = target({
      "GET repos/acme/web/actions/runs/78": ok({ status: "completed", conclusion: "cancelled" }),
      "GET repos/acme/web/actions/runs/78/jobs": ok({ jobs: [{ id: 10 }] }),
      "GET repos/acme/web/actions/jobs/10/logs": { status: 200, body: 'towerline-result: {"v":1,"exitCode":143}' },
      "GET repos/acme/web/actions/runs/79": { status: 500, body: "{}" },
    });
    expect(await github.status(job({ remote: { id: "77" } }))).toEqual({ state: "lost", exitCode: null });
    expect(await github.status(job({ remote: { id: "78" } }))).toEqual({ state: "canceled", exitCode: 143 });
    await expect(github.status(job({ remote: { id: "79" } }))).rejects.toThrow("GitHub answered 500: no message");
  });

  it("cancels a run, which may have ended already", async () => {
    const { github, asked } = target({
      "POST repos/acme/web/actions/runs/77/cancel": { status: 202, body: "{}" },
      "POST repos/acme/web/actions/runs/78/cancel": { status: 409, body: "{}" },
      "POST repos/acme/web/actions/runs/79/cancel": { status: 500, body: '{"message":"down"}' },
    });
    await github.cancel(job({ remote: { id: "77" } }));
    await github.cancel(job({ remote: { id: "78" } }));
    await expect(github.cancel(job({ remote: { id: "79" } }))).rejects.toThrow("GitHub answered 500: down");
    expect(asked.map((a) => a.path)).toContain("repos/acme/web/actions/runs/77/cancel");
    expect(readable("﻿2026-01-01T00:00:00.1Z a\nb")).toBe("a\nb");
  });

  it("runs a job through the queue: started there, followed, ended with what it produced", async () => {
    const { github } = target({
      ...RELEASED,
      ...REPO,
      ...PUSHED,
      ...STARTED,
      "GET repos/acme/web/actions/runs/77": ok({ status: "completed", conclusion: "success" }),
      "GET repos/acme/web/actions/runs/77/jobs": ok({ jobs: [{ id: 9 }] }),
      "GET repos/acme/web/actions/jobs/9/logs": {
        status: 200,
        body: 'towerline-result: {"v":1,"exitCode":0,"result":"success","outputs":{}}\n',
      },
    });
    await github.check();
    const q = new Queue(new Store(":memory:"), { targets: [github], followMs: 2 });
    const events: Event[] = [];
    q.submit(request, (e) => events.push(e));
    await until(() => events.some((e) => e.event === "ended"));
    expect(events.map((e) => e.event)).toEqual(["queued", "waiting", "started", "ended"]);
    expect(events.at(-1)).toMatchObject({ job: { state: "passed", target: "github" }, result: { result: "success" } });
    // A job its targets can't run now is refused, saying why.
    const away = new GitHubTarget({ api: fakeApi({}, "`gh` isn't logged in").api, version: "1" });
    await away.check();
    const refused = new Queue(new Store(":memory:"), { targets: [away] });
    expect(() => refused.submit(request, () => {})).toThrow("`github` doesn't take it: `gh` isn't logged in");
    expect(refused.targets().at(-1)).toEqual({
      name: "github",
      systems: ["linux", "macos"],
      unavailable: "`gh` isn't logged in",
      room: 20,
    });
    await q.close();
    await refused.close();
  });

  it("takes no job for a while once GitHub gave one no machine, whatever the check of its login says", async () => {
    const { github, asked } = target({
      ...RELEASED,
      ...REPO,
      ...PUSHED,
      ...STARTED,
      "GET repos/acme/web/actions/runs/77": ok({ status: "completed", conclusion: "failure" }),
      "GET repos/acme/web/actions/runs/77/jobs": ok({
        jobs: [{ id: 9, conclusion: "failure", runner_id: 0, steps: [] }],
      }),
      "GET repos/acme/web/check-runs/9/annotations": ok([
        { message: "The job was not started because recent account payments have failed" },
      ]),
    });
    await github.check();
    const q = new Queue(new Store(":memory:"), { targets: [github], followMs: 2, checkMs: 5 });
    const why = "it couldn't start on `github`: recent account payments have failed";
    for (const _ of [1, 2]) {
      const events: Event[] = [];
      q.submit(request, (e) => events.push(e));
      await until(() => events.some((e) => e.event === "ended"));
      expect(events.at(-1)).toMatchObject({ why, job: { state: "failed", why } });
      await Bun.sleep(20);
    }
    // The second wasn't sent there.
    expect(asked.filter((a) => a.path.endsWith("/dispatches"))).toHaveLength(1);
    const [full, ...more] = q.targets().find((t) => t.name === "github")?.full ?? [];
    expect(full).toMatchObject({ why: "recent account payments have failed", repo: "acme/web" });
    expect((full?.again as number) - Date.now()).toBeGreaterThan(14 * 60_000);
    expect(more).toEqual([]);
    // Another repository's account is another matter: its job is sent there.
    const events: Event[] = [];
    q.submit({ ...request, repo: "git@github.com:acme/open.git" }, (e) => events.push(e));
    await until(() => asked.some((a) => a.path.startsWith("repos/acme/open/")));
    await q.close();
  });

  it("takes the jobs that wait for it once a check says it can run them again", async () => {
    let why: string | undefined;
    let started = 0;
    const cloud: Target = {
      name: "cloud",
      runsJobs: true,
      unavailable: () => why,
      check: async () => {
        why = undefined;
      },
      fits: () => true,
      hasRoom: () => true,
      start: async () => {
        started++;
        return { log: null, remote: { id: "1" } };
      },
      status: async () => ({ state: "running" }),
      logs: async () => null,
      cancel: async () => {},
    };
    const q = new Queue(new Store(":memory:"), { targets: [cloud], followMs: 60_000, checkMs: 5 });
    q.submit({ ...request, targets: ["cloud"] }, () => {});
    // Away before the pass that would have started it.
    why = "logged out";
    await until(() => started > 0);
    expect(started).toBe(1);
    await q.close();
  });
});

describe("the agent's targets", () => {
  it("are GitHub's unless TOWERLINE_TARGETS says others, each checked as it starts", async () => {
    let said = "";
    const io = { out: () => {}, err: (t: string) => (said += t) };
    expect(await cloudTargets({ TOWERLINE_TARGETS: "" }, io, "/nowhere")).toEqual([]);
    expect(await cloudTargets({ TOWERLINE_TARGETS: " nope " }, io, "/nowhere")).toEqual([]);
    expect(said).toBe(
      "towerline agent: no target is called `nope` (TOWERLINE_TARGETS, or config.json's targets): left out\n",
    );
    // The machine's config.json names them when the variable doesn't.
    const dir = mkdtempSync(join(tmpdir(), "tl-targets-"));
    try {
      writeFileSync(join(dir, "config.json"), '{"targets": []}');
      expect(await cloudTargets({}, io, dir)).toEqual([]);
      writeFileSync(join(dir, "config.json"), '{"targets": ["nope"]}');
      said = "";
      expect(await cloudTargets({}, io, dir)).toEqual([]);
      expect(said).toContain("`nope`");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    said = "";
    // One that can't run jobs now is there all the same, and said.
    const kinds = {
      github: {
        systems: GITHUB_SYSTEMS,
        make: () => new GitHubTarget({ api: fakeApi({}, "`gh` isn't installed").api, version: "1" }),
      },
    };
    const [github] = await cloudTargets({}, io, "/nowhere", kinds);
    expect(github?.name).toBe("github");
    expect(said).toContain("towerline agent: `github` can't run jobs now: `gh` isn't installed");
  });
});
