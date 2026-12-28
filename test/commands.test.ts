import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, startAgent } from "../src/agent.ts";
import type { Event } from "../src/api.ts";
import { cli } from "../src/cli.ts";
import { events } from "../src/client.ts";
import { command, parseReport } from "../src/commands.ts";
import type { Job, Target } from "../src/model.ts";
import { paths } from "../src/paths.ts";
import { Store } from "../src/store.ts";
import { realSystem, type System } from "../src/system.ts";
import { VERSION } from "../src/version.ts";
import { FILES_GONE } from "../src/views.ts";

let dir: string;
let agent: Agent | undefined;
let sys: System;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-"));
  sys = { ...realSystem(), env: { ...process.env, TOWERLINE_HOME: dir } };
});
afterEach(async () => {
  await agent?.stop();
  agent = undefined;
  rmSync(dir, { recursive: true, force: true });
});

/** Runs `towerline <args>`, with what it said. */
async function towerline(...args: string[]) {
  const said = { out: "", err: "" };
  const code = await cli(args, { out: (t) => (said.out += t), err: (t) => (said.err += t) }, sys);
  return { code, ...said };
}

/** A run of a job on the agent: its job, its events still to come, and how to report its end. */
async function submit(name = "e2e", locks?: string[], commit?: string, more: object = {}) {
  const res = await fetch("http://towerline/v1/jobs", {
    unix: paths(dir).socket,
    method: "POST",
    body: JSON.stringify({
      project: "web",
      name,
      command: ["pnpm", name],
      ...(locks === undefined ? {} : { locks }),
      ...(commit === undefined ? {} : { commit }),
      ...more,
    }),
  });
  const stream = events(res);
  const queued = (await stream.next()).value as Extract<Event, { event: "queued" }>;
  return {
    job: queued.job,
    next: async () => {
      for (;;) {
        const { value } = await stream.next();
        if (value?.event !== "heartbeat") return value;
      }
    },
    end: (exitCode: number) =>
      fetch(`http://towerline/v1/jobs/${queued.job.id}/end`, {
        unix: paths(dir).socket,
        method: "POST",
        body: JSON.stringify({ exitCode, token: queued.token }),
      }),
  };
}

/** A job of another target, written to the agent's store as one would be: with its log. */
function remote(log: string, state: "running" | "passed" = "running", target = "mac-mini"): Job {
  const store = new Store(paths(dir).state);
  try {
    const job = store.add({ project: "api", name: "unit", command: ["pytest"], weight: 1, targets: [target] });
    store.start(job.id, target, log);
    return state === "passed" ? store.end(job.id, "passed", 0) : (store.get(job.id) as Job);
  } finally {
    store.close();
  }
}

/** A made-up agent on the socket, answering as `answer` says (an older one, or one that fails). */
function fakeAgent(answer: (path: string, method: string) => Response | Promise<Response>) {
  const server = Bun.serve({ unix: paths(dir).socket, fetch: (req) => answer(new URL(req.url).pathname, req.method) });
  return { stop: () => server.stop(true) };
}

const info = { api: 1, version: "0.0.1", pid: 1, startedAt: 0, slots: 1, running: 0, queued: 0 };

describe("towerline ls", () => {
  it("says nothing runs when no agent does, without starting one", async () => {
    expect(await towerline("ls")).toEqual({ code: 0, out: "no agent runs: nothing runs or waits\n", err: "" });
    // One that doesn't answer may have jobs.
    const mute = Bun.serve({ unix: paths(dir).socket, fetch: () => new Promise<Response>(() => {}) });
    try {
      const [words, json, job, dashboard] = await Promise.all([
        towerline("ls"),
        towerline("ls", "--json"),
        towerline("status", "x"),
        towerline("dashboard", "--no-start"),
      ]);
      expect(dashboard.code).toBe(1);
      expect(dashboard.err).toBe("towerline dashboard: the agent is there but doesn't answer\n");
      expect(words.out).toContain("the agent is there but doesn't answer, so what runs and waits isn't known");
      expect(JSON.parse(json.out)).toMatchObject({ agent: null, unanswered: true });
      expect(job).toEqual({ code: 1, out: "", err: "towerline: the agent doesn't answer: can't look for `x`\n" });
    } finally {
      mute.stop(true);
      rmSync(paths(dir).socket, { force: true });
    }
    const json = await towerline("ls", "--json");
    // With its own version, for the menu bar's icon to see an upgrade, even with no agent.
    expect(JSON.parse(json.out)).toMatchObject({
      schema: 1,
      agent: null,
      targets: [],
      towerline: { version: VERSION },
    });
    expect((await towerline("ls")).out).toContain("no agent runs");
  });

  it("shows what runs and waits, in words or JSON", async () => {
    agent = startAgent({ dir });
    const first = await submit();
    await first.next();
    const second = await submit("unit");
    const text = await towerline("ls");
    expect(text.code).toBe(0);
    expect(text.out).toMatch(
      /^local: 1 of 1 slot in use\n {2}running {2}web › e2e {3}\S+ {2}for .+\n {2}waiting {2}web › unit/,
    );
    const view = JSON.parse((await towerline("ls", "--json")).out);
    expect(view).toMatchObject({
      schema: 1,
      agent: { pid: process.pid, api: 1 },
      running: 1,
      queued: 1,
      targets: [
        {
          name: "local",
          slots: 1,
          used: 1,
          running: [{ id: first.job.id, state: "running" }],
          queued: [{ id: second.job.id, position: 1 }],
        },
      ],
    });
  });

  it("says why it can't ask the agent", async () => {
    const fake = fakeAgent((path) =>
      path === "/v1/agent" ? Response.json(info) : Response.json({ error: "the store is gone" }, { status: 500 }),
    );
    try {
      expect(await towerline("ls")).toEqual({ code: 1, out: "", err: "towerline ls: the store is gone\n" });
    } finally {
      fake.stop();
    }
  });
});

describe("towerline status", () => {
  it("shows a job, named by its id or the start of it, in words or JSON", async () => {
    agent = startAgent({ dir });
    const run = await submit();
    await run.next();
    await run.end(0);
    const text = await towerline("status", run.job.id.slice(0, 12));
    expect(text.code).toBe(0);
    expect(text.out).toStartWith(`${run.job.id}  web › e2e\nstate      passed\ncommand    pnpm e2e\n`);
    const json = JSON.parse((await towerline("status", run.job.id, "--json")).out);
    expect(json).toMatchObject({ schema: 1, job: { id: run.job.id, state: "passed", exitCode: 0, commit: null } });
  });

  it("says which lock a waiting job waits for, and which job holds it", async () => {
    agent = startAgent({ dir, slots: 2 });
    const holder = await submit("database", ["web:db"]);
    await holder.next();
    const waiting = await submit("e2e", ["web:db"]);
    await agent.queue.idle();
    const text = (await towerline("status", waiting.job.id)).out;
    expect(text).toContain(`\nwaits      for the lock web:db, held by web › database (${holder.job.id})\n`);
    expect(text).toContain("\nlocks      web:db\n");
    const json = JSON.parse((await towerline("status", waiting.job.id, "--json")).out);
    expect(json.job).toMatchObject({
      locks: ["web:db"],
      waitsFor: { lock: "web:db", job: { id: holder.job.id, state: "running" } },
    });
    const ls = JSON.parse((await towerline("ls", "--json")).out);
    expect(ls.targets[0].queued[0].waitsFor).toMatchObject({ lock: "web:db", job: { id: holder.job.id } });
    expect((await towerline("ls")).out).toContain(", for the lock web:db, held by web › database");
  });

  it("says the lock the queue has a job wait for: that of a target it can run on, not the first it lists", async () => {
    // A cloud that takes no job of this weight, so what waits for it waits for this machine.
    const cloud: Target = {
      name: "cloud",
      fits: () => false,
      hasRoom: () => false,
      start: async () => ({ log: null }),
      status: async () => ({ state: "running" }),
      logs: async () => null,
      cancel: async () => {},
    };
    agent = startAgent({ dir, slots: 2, targets: [cloud] });
    const onlyHere = { targets: ["cloud", "local"], locksOn: { local: ["web:db"] } };
    const holder = await submit("database", undefined, undefined, onlyHere);
    await holder.next();
    const waiting = await submit("e2e", undefined, undefined, onlyHere);
    await agent.queue.idle();
    const wait = { lock: "web:db", on: "local", job: { id: holder.job.id } };
    const status = JSON.parse((await towerline("status", waiting.job.id, "--json")).out);
    expect(status.job.waitsFor).toMatchObject(wait);
    const ls = JSON.parse((await towerline("ls", "--json")).out);
    const listed = ls.targets.flatMap((t: { queued: unknown[] }) => t.queued);
    expect(listed).toMatchObject([{ id: waiting.job.id, waitsFor: wait }]);
  });

  it("says a running job's usual time and about when it ends, and about when a waiting one starts", async () => {
    agent = startAgent({ dir });
    for (let i = 0; i < 3; i++) {
      const run = await submit();
      await run.next();
      await run.end(0);
    }
    const running = await submit();
    await running.next();
    const waiting = await submit();
    await agent.queue.idle();
    const text = (await towerline("status", running.job.id)).out;
    expect(text).toMatch(
      /\nstate {6}running, for \d+ s, (about \d+ s left|longer than usual \(\d+ s\))\nusually {4}\d+ s\n/,
    );
    const json = JSON.parse((await towerline("status", running.job.id, "--json")).out).job;
    expect(json.usualMs).toBeGreaterThanOrEqual(0);
    expect(json.endsAt).toBe(json.startedAt + json.usualMs);
    const queued = JSON.parse((await towerline("status", waiting.job.id, "--json")).out).job;
    // It starts when the running one ends: one slot.
    expect(queued.startsAt).toBeGreaterThanOrEqual(Math.min(json.endsAt, Date.now() - 60_000));
    expect(queued.startsAt).toBeLessThanOrEqual(Math.max(json.endsAt, Date.now()));
    expect((await towerline("status", waiting.job.id)).out).toMatch(
      /\nstate {6}waiting, for \d+ s, starts (in about \d+ s|about now)\n/,
    );
    const ls = JSON.parse((await towerline("ls", "--json")).out);
    expect(ls.recent).toHaveLength(3);
    expect(ls.targets[0].running[0].usualMs).toBe(json.usualMs);
  });

  it("says when no job, or several, are named so", async () => {
    expect(await towerline("status", "nope")).toEqual({
      code: 1,
      out: "",
      err: "towerline: no agent runs, so there is no job `nope`\n",
    });
    agent = startAgent({ dir });
    const [a, b] = [await submit(), await submit()];
    expect(await towerline("status", "nope")).toMatchObject({ code: 1, err: "towerline: no job `nope`\n" });
    // Two ids made the same millisecond share all but their last characters.
    let common = 0;
    while (a.job.id[common] === b.job.id[common]) common++;
    expect(await towerline("status", a.job.id.slice(0, common))).toMatchObject({
      code: 2,
      err: `towerline: \`${a.job.id.slice(0, common)}\` starts 2 jobs' ids: give more of it\n`,
    });
  });
});

describe("towerline logs", () => {
  it("says a local job keeps no log", async () => {
    agent = startAgent({ dir });
    const run = await submit();
    expect(await towerline("logs", run.job.id)).toEqual({
      code: 1,
      out: "",
      err: `towerline logs: job \`${run.job.id}\` keeps no log: its output went only where it was going (\`towerline run --log\` keeps it)\n`,
    });
  });

  it("shows where a log is kept elsewhere, and a log file's contents, or that it is gone", async () => {
    agent = startAgent({ dir });
    const url = remote("https://ci.example/runs/42", "passed");
    expect(await towerline("logs", url.id)).toEqual({ code: 0, out: "https://ci.example/runs/42\n", err: "" });
    const log = join(dir, "unit.log");
    writeFileSync(log, "collected 3 items\n3 passed\n");
    const file = remote(log, "passed");
    expect(await towerline("logs", file.id)).toEqual({ code: 0, out: "collected 3 items\n3 passed\n", err: "" });
    const gone = remote(join(dir, "gone.log"), "passed");
    expect(await towerline("logs", gone.id)).toEqual({
      code: 1,
      out: "",
      err: `towerline logs: job \`${gone.id}\`'s log \`${join(dir, "gone.log")}\` isn't there: logs are kept 7 days, up to 1 GB in all, and those of jobs that failed go last\n`,
    });
  });

  it("follows a running job's log until the job ends", async () => {
    agent = startAgent({ dir });
    const log = join(dir, "unit.log");
    writeFileSync(log, "start\n");
    const job = remote(log);
    const following = towerline("logs", job.id, "--follow");
    await Bun.sleep(300);
    // A character written in two parts, read in between: it comes out whole.
    const check = Buffer.from("✓ more\n");
    await appendFile(log, check.subarray(0, 1));
    await Bun.sleep(300);
    await appendFile(log, check.subarray(1));
    await Bun.sleep(300);
    // The log ends with half a character: it is shown as one that can't be read, not dropped.
    await appendFile(log, Buffer.from("done ✓").subarray(0, 6));
    const store = new Store(paths(dir).state);
    store.end(job.id, "passed", 0);
    store.close();
    expect(await following).toEqual({ code: 0, out: "start\n✓ more\ndone \ufffd", err: "" });
  });
});

describe("towerline files", () => {
  it("says a job that runs has none yet, and how many of one that ended were left out", async () => {
    agent = startAgent({ dir });
    const run = await submit();
    expect(await towerline("files", run.job.id)).toEqual({
      code: 1,
      out: "",
      err: `towerline files: job \`${run.job.id}\` has none yet: they are kept as it ends\n`,
    });
    const { id } = remote(join(dir, "unit.log"), "passed");
    expect((await towerline("files", id)).err).toBe(`towerline files: job \`${id}\` ${FILES_GONE}\n`);
    const there = remote(join(dir, "check.log"), "passed", "github").id;
    expect((await towerline("files", there)).err).toBe(
      `towerline files: job \`${there}\` has none: Towerline takes none from \`github\` yet\n`,
    );
    const store = new Store(paths(dir).state);
    const canceled = store.add({ project: "api", name: "unit", command: ["pytest"], weight: 1, targets: ["local"] }).id;
    store.start(canceled, "local", null);
    store.end(canceled, "canceled", null);
    store.close();
    expect((await towerline("files", canceled)).err).toBe(
      `towerline files: job \`${canceled}\` has none: a job that was canceled keeps none\n`,
    );
    const { files } = paths(dir);
    mkdirSync(join(files, id, "a"), { recursive: true });
    writeFileSync(join(files, id, "a", "b\u001b[2J"), "x".repeat(2048));
    writeFileSync(join(files, `${id}.json`), JSON.stringify({ files: 1, bytes: 2048, left: 3 }));
    expect(await towerline("files", id)).toEqual({
      code: 0,
      out: `${join(files, id)}\n  2 KB  a/b?[2J\n`,
      err: "towerline files: 3 more were left out: its log says why\n",
    });
    // As docs/samples shows: scripts read it.
    const sample = JSON.parse(readFileSync(join(import.meta.dir, "..", "docs", "samples", "files.json"), "utf8"));
    const said = JSON.parse((await towerline("files", id, "--json")).out);
    expect(Object.keys(said)).toEqual(Object.keys(sample));
    expect(Object.keys(said.files[0])).toEqual(Object.keys(sample.files[0]));
  });
});

describe("towerline logs --follow, before the log is there", () => {
  it("waits for a waiting job to start, and for its log to be made, then follows it", async () => {
    agent = startAgent({ dir });
    const log = join(dir, "later.log");
    const store = new Store(paths(dir).state);
    try {
      const job = store.add({ project: "api", name: "unit", command: ["pytest"], weight: 1, targets: ["mac-mini"] });
      const following = towerline("logs", job.id, "--follow");
      await Bun.sleep(300);
      store.start(job.id, "mac-mini", log);
      await Bun.sleep(300);
      writeFileSync(log, "made\n");
      await Bun.sleep(300);
      store.end(job.id, "passed", 0);
      expect(await following).toEqual({ code: 0, out: "made\n", err: "" });
      // One that ended without its log made says so.
      const none = store.add({ project: "api", name: "unit", command: ["pytest"], weight: 1, targets: ["mac-mini"] });
      store.start(none.id, "mac-mini", join(dir, "never.log"));
      store.end(none.id, "failed", 1);
      expect(await towerline("logs", none.id, "--follow")).toMatchObject({
        code: 1,
        err: expect.stringContaining("isn't there"),
      });
    } finally {
      store.close();
    }
  });
});

describe("towerline cancel", () => {
  it("cancels a waiting job at once: its run hears it", async () => {
    agent = startAgent({ dir });
    const first = await submit();
    await first.next();
    const second = await submit("unit");
    expect(await towerline("cancel", second.job.id)).toEqual({
      code: 0,
      out: `canceled ${second.job.id} (it was waiting)\n`,
      err: "",
    });
    expect(await second.next()).toMatchObject({ event: "canceled", job: { state: "canceled" } });
  });

  it("asks a running job's run to stop it, and says how it ended", async () => {
    agent = startAgent({ dir });
    const run = await submit();
    await run.next();
    const canceling = towerline("cancel", run.job.id);
    expect(await run.next()).toEqual({ event: "cancel" });
    await run.end(143);
    expect(await canceling).toEqual({
      code: 0,
      out: `canceled ${run.job.id}\n`,
      err: `towerline cancel: asked ${run.job.id} to stop\n`,
    });
  });

  it("says when a running job is still stopping, and refuses one that ended", async () => {
    agent = startAgent({ dir });
    const run = await submit();
    await run.next();
    const io = { out: "", err: "" };
    const code = await command(
      "cancel",
      [run.job.id],
      { out: (t) => (io.out += t), err: (t) => (io.err += t) },
      sys,
      200,
    );
    expect({ code, out: io.out }).toEqual({ code: 1, out: `${run.job.id} is still stopping\n` });
    await run.end(0);
    expect(await towerline("cancel", run.job.id)).toEqual({
      code: 1,
      out: "",
      err: `towerline cancel: job \`${run.job.id}\` has ended already: it is canceled\n`,
    });
  });

  it("says a job asked to stop whose run went away is lost, not canceled", async () => {
    agent = startAgent({ dir });
    const abort = new AbortController();
    const res = await fetch("http://towerline/v1/jobs", {
      unix: paths(dir).socket,
      method: "POST",
      body: JSON.stringify({ project: "web", name: "e2e", command: ["pnpm", "e2e"] }),
      signal: abort.signal,
    });
    const stream = events(res);
    const id = ((await stream.next()).value as Extract<Event, { event: "queued" }>).job.id;
    await stream.next();
    const canceling = towerline("cancel", id);
    for (let next = await stream.next(); next.value?.event !== "cancel"; next = await stream.next()) {}
    abort.abort();
    expect(await canceling).toMatchObject({ code: 1, out: `lost ${id}\n` });
  });

  it("keeps to its wait, even when the agent stops answering", async () => {
    const running = { id: "j1", state: "running" };
    let hangOn = "";
    const fake = fakeAgent((path, method) => {
      if (path === "/v1/agent") return Response.json(info);
      if (path === "/v1/jobs") return Response.json({ jobs: [running] });
      if (`${method} ${path}` === hangOn) return new Promise<Response>(() => {});
      return Response.json({ job: running });
    });
    const io = { out: "", err: "" };
    // Kept to 300 ms, and not to the 5 seconds a question may take.
    const cancel = () => command("cancel", ["j1"], { out: (t) => (io.out += t), err: (t) => (io.err += t) }, sys, 300);
    try {
      hangOn = "GET /v1/jobs/j1";
      let started = Date.now();
      expect(await cancel()).toBe(1);
      expect(io.out).toBe("j1 is still stopping\n");
      expect(Date.now() - started).toBeLessThan(4500);
      hangOn = "POST /v1/jobs/j1/cancel";
      started = Date.now();
      expect(await cancel()).toBe(1);
      expect(io.err).toContain("the agent didn't answer in time: job `j1` may be stopping or not");
      expect(Date.now() - started).toBeLessThan(4500);
    } finally {
      fake.stop();
    }
  });

  it("says when the agent is too old to cancel a job", async () => {
    const job = { id: "j1", state: "running" };
    const fake = fakeAgent((path) => {
      if (path === "/v1/agent") return Response.json(info);
      if (path === "/v1/jobs") return Response.json({ jobs: [job] });
      return Response.json(
        { error: "no such endpoint: POST /v1/jobs/j1/cancel (this agent serves API v1)" },
        { status: 404 },
      );
    });
    try {
      expect(await towerline("cancel", "j1")).toEqual({
        code: 1,
        out: "",
        err: "towerline cancel: this agent can't cancel a job: it is from an older Towerline (restart it)\n",
      });
    } finally {
      fake.stop();
    }
  });
});

describe("the job commands", () => {
  it("refuses a mistaken call as a usage mistake", async () => {
    for (const [args, usage] of [
      [["ls", "x"], "towerline ls: usage: towerline ls [--json]"],
      [["ls", "--all"], "towerline ls: unknown option `--all`; usage: towerline ls [--json]"],
      [["status"], "usage: towerline status <job> [--json]"],
      [["logs", "j", "--json"], "unknown option `--json`; usage: towerline logs <job> [--follow]"],
      [["cancel", "j", "k"], "usage: towerline cancel <job>"],
    ] as const) {
      const said = await towerline(...args);
      expect(said.code).toBe(2);
      expect(said.err).toContain(usage);
    }
  });
});

describe("towerline history, stats and signals", () => {
  it("refuse a mistaken call, saying why", () => {
    expect(parseReport("history", ["--since", "1w"])).toMatch(/minutes, hours or days/);
    expect(parseReport("history", ["-n", "0"])).toBe("`-n` is a whole number, at least 1");
    expect(parseReport("history", ["--state", "passed,done"])).toBe(
      "`--state` is one of passed, failed, canceled, replaced, lost: not `done`",
    );
    expect(parseReport("stats", ["--name", "e2e"])).toBe("unknown option `--name`");
    expect(parseReport("stats", ["--project"])).toBe("`--project` needs a value");
    expect(parseReport("signals", ["-n", "3"])).toBe("unknown option `-n`");
    expect(parseReport("signals", ["--project", "web", "--since", "24h"])).toMatchObject({
      project: "web",
      stretch: 24 * 3600_000,
    });
    expect(
      parseReport("history", ["--project", "web", "--name", "e2e", "--state", "failed", "-n", "3", "--json"]),
    ).toEqual({ stretch: 7 * 24 * 3600_000, limit: 3, project: "web", name: "e2e", states: ["failed"], json: true });
  });

  it("say what the jobs the agent keeps say, in words or JSON", async () => {
    agent = startAgent({ dir });
    for (const name of ["e2e", "e2e", "unit"]) {
      const run = await submit(name, undefined, name === "e2e" ? "c0ffee" : undefined);
      await run.next();
      await run.end(name === "unit" ? 1 : 0);
    }
    const text = await towerline("history", "--project", "web");
    expect(text.code).toBe(0);
    expect(text.out).toStartWith("2 passed runs in the last 7 days: p50 ");
    expect(text.out).toMatch(/ web › unit {2}- +failed \(exit 1\) {2}\d+ s ago: waited \d+ s, ran \d+ s\n/);
    const json = JSON.parse((await towerline("history", "--json", "-n", "1")).out);
    expect(json).toMatchObject({
      schema: 1,
      passed: { runs: 2 },
      trend: null,
      jobs: [{ name: "unit", state: "failed" }],
    });
    const stats = JSON.parse((await towerline("stats", "--json")).out);
    expect(stats.rows.map((r: { name: string; passed: number }) => [r.name, r.passed])).toEqual([
      ["e2e", 2],
      ["unit", 0],
    ]);
    expect((await towerline("stats")).out).toMatch(/^job +runs +passed/);
    const signals = JSON.parse((await towerline("signals", "--json", "--project", "web")).out);
    expect(signals).toMatchObject({ schema: 1, ended: 3, minMs: 600_000 });
    // e2e passed twice on its commit: a rerun, too short to show.
    expect(signals.signals.find((s: { kind: string }) => s.kind === "rerun")).toMatchObject({
      runs: 1,
      shown: false,
      rows: [{ project: "web", name: "e2e", runs: 1 }],
    });
    expect(signals.signals.map((s: { kind: string }) => s.kind).sort()).toEqual([
      "canceled-late",
      "flaky",
      "lock-wait",
      "rerun",
      "slot-wait",
    ]);
    expect((await towerline("signals")).out).toMatch(
      /^in the last 7 days: \d+ s run; a signal shows from 10 min\n\nno sign of: .*waiting for a slot; /,
    );
    expect(await towerline("history", "--since", "2w")).toMatchObject({
      code: 2,
      err: expect.stringContaining("usage: towerline history"),
    });
  });

  it("say an agent from before history must restart, and why the agent couldn't answer", async () => {
    const socket = paths(dir).socket;
    let history = 404;
    const server = Bun.serve({
      unix: socket,
      fetch: (req) =>
        new URL(req.url).pathname === "/v1/agent"
          ? Response.json({ api: 1, version: "0.4.0", pid: 1, startedAt: 0, slots: 1, running: 0, queued: 0 })
          : Response.json({ error: "no" }, { status: history }),
    });
    try {
      expect(await towerline("history")).toEqual({
        code: 1,
        out: "",
        err: "towerline history: the agent (Towerline 0.4.0) is from before history: restart it into this version once nothing runs or waits (`towerline agent restart`)\n",
      });
      history = 500;
      expect(await towerline("stats")).toEqual({ code: 1, out: "", err: "towerline stats: no\n" });
    } finally {
      await server.stop(true);
    }
  });
});

describe("towerline dashboard", () => {
  it("prints its address, with its key, and opens it in the browser", async () => {
    agent = startAgent({ dir });
    const opened: string[][] = [];
    let code = 0;
    sys = {
      ...sys,
      platform: "darwin",
      exec: async (command) => (opened.push([...command]), { code, out: "", err: "" }),
    };
    const first = await towerline("dashboard");
    expect(first.code).toBe(0);
    expect(first.out).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#key=[0-9a-f]{64}\n$/);
    // Opened with a ticket, not with the key.
    expect(opened).toHaveLength(1);
    expect(opened[0]?.[0]).toBe("open");
    expect(opened[0]?.[1]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#ticket=[0-9a-f]{64}$/);
    // Only printed; and the same address while the agent runs.
    expect(await towerline("dashboard", "--no-open", "--no-start")).toEqual({ code: 0, out: first.out, err: "" });
    expect(opened).toHaveLength(1);
    // At one of its pages.
    // `machines` is what the router's was called until 0.33.0: the menu bar opens it so.
    for (const page of ["router", "machines"]) {
      const at = await towerline("dashboard", page, "--no-start");
      expect([at.out, opened.pop()?.[1]]).toEqual([
        `${first.out.trim()}&page=router\n`,
        expect.stringMatching(/#ticket=[0-9a-f]{64}&page=router$/),
      ]);
    }
    // Elsewhere with xdg-open, and it says when that fails.
    sys = { ...sys, platform: "linux" };
    code = 3;
    const failed = await towerline("dashboard");
    // In the background, its outputs elsewhere: a browser it runs holds nothing up.
    expect(opened[1]?.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(opened[1]?.[2]).toContain('xdg-open "$1" >/dev/null 2>&1 </dev/null &');
    expect(opened[1]?.[4]).toMatch(/#ticket=[0-9a-f]{64}$/);
    expect(failed).toMatchObject({
      code: 0,
      err: expect.stringContaining("couldn't open it in the browser (`xdg-open`)"),
    });
    // One that can't even start says so too.
    sys = { ...sys, exec: async () => Promise.reject(new Error("no such file")) };
    expect(await towerline("dashboard")).toMatchObject({ code: 0, err: expect.stringContaining("couldn't open it") });
  });

  it("refuses an option it doesn't know, and says an older agent must restart", async () => {
    const usage = "towerline dashboard [runs|queue|performance|signals|router|settings] [--no-open] [--no-start]\n";
    for (const [args, unknown] of [
      [["--port", "1"], "option `--port`"],
      [["nope"], "page `nope`"],
      [["machines", "queue"], "page `queue`"],
    ] as const)
      expect(await towerline("dashboard", ...args)).toMatchObject({
        code: 2,
        err: `towerline dashboard: unknown ${unknown}; usage: ${usage}`,
      });
    // The menu bar's: no agent, none started.
    expect(await towerline("dashboard", "--no-start")).toEqual({
      code: 1,
      out: "",
      err: "towerline dashboard: no agent runs: the dashboard is the agent's (`towerline agent` starts one)\n",
    });
    let status = 404;
    const asked: unknown[] = [];
    const server = Bun.serve({
      unix: paths(dir).socket,
      fetch: async (req) => {
        if (new URL(req.url).pathname === "/v1/agent")
          return Response.json({ api: 1, version: "0.6.0", pid: 1, startedAt: 0, slots: 1, running: 0, queued: 0 });
        asked.push(await req.json());
        return Response.json(status === 200 ? { url: "http://127.0.0.1:1/#key=k" } : { error: "no" }, { status });
      },
    });
    try {
      expect(await towerline("dashboard", "--no-open")).toEqual({
        code: 1,
        out: "",
        err: "towerline dashboard: the agent (Towerline 0.6.0) is from before the dashboard: restart it into this version once nothing runs or waits (`towerline agent restart`)\n",
      });
      status = 500;
      expect(await towerline("dashboard", "--no-open")).toEqual({ code: 1, out: "", err: "towerline dashboard: no\n" });
      // An agent that gives no ticket: its address is printed, and not opened with its key.
      status = 200;
      const opened: string[][] = [];
      sys = { ...sys, exec: async (command) => (opened.push([...command]), { code: 0, out: "", err: "" }) };
      expect(await towerline("dashboard")).toEqual({
        code: 0,
        out: "http://127.0.0.1:1/#key=k\n",
        err: "towerline dashboard: the agent gave no address to open it at: open the address above\n",
      });
      expect(opened).toEqual([]);
      // The Router page by the name that it has for it.
      await towerline("dashboard", "router", "--no-open");
      expect(asked.at(-1)).toEqual({ page: "machines" });
    } finally {
      await server.stop(true);
    }
  });
});
