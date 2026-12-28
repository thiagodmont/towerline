import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BOAT,
  BOAT_DIR,
  BOAT_LIFETIME,
  BOAT_SYSTEMS,
  BoatTarget,
  boatCli,
  boatPath,
  boatTarget,
  seconds,
} from "../src/boat.ts";
import { type Boxes, JOB_TAG, NoBox } from "../src/boxes.ts";
import { type Job, StartRefused } from "../src/model.ts";

const notFound = { code: "not_found", error: "not found (404)", event: "error", status: 404 };

const unauthorized = { code: "unauthorized", error: "not signed in", event: "error", status: 401 };

/** A CLI that answers by its command's first words, and keeps what it was asked. */
function fake(answers: Record<string, { code: number; out?: unknown }>) {
  const asked: string[][] = [];
  const boxes = boatCli(async (command) => {
    asked.push([...command]);
    const key = Object.keys(answers).find((k) => command.slice(1).join(" ").startsWith(k));
    const answer = key === undefined ? { code: 1 } : (answers[key] as { code: number; out?: unknown });
    const out =
      answer.out === undefined ? "" : typeof answer.out === "string" ? answer.out : JSON.stringify(answer.out);
    return { code: answer.code, out };
  });
  return { boxes, asked };
}

describe("the boat CLI", () => {
  it("says whether boxes can be made: installed, and signed in", async () => {
    expect(await fake({ limits: { code: 0, out: {} } }).boxes.ready()).toBeUndefined();
    expect(await fake({ limits: { code: 127 } }).boxes.ready()).toBe(
      "its CLI, `boat`, isn't installed (https://boat.dev)",
    );
    expect(await fake({ limits: { code: 1, out: unauthorized } }).boxes.ready()).toBe(
      "it isn't signed in: save its API key with `towerline keys set boat`, set `CI_BOAT_KEY` to it where the agent starts, or run `boat login`",
    );
    expect(await fake({ limits: { code: 1 } }).boxes.ready()).toBe("`boat limits` failed: exit 1");
  });

  it("says that its account can't start a box, and why, as `boat limits` does", async () => {
    const ready = (out: unknown) => fake({ limits: { code: 0, out } }).boxes.ready();
    const none = { canStart: false, activeSandboxes: 0, currentLimits: { activeSandboxes: 2 }, startWindowFull: null };
    const subscribe = "its account needs a subscription (https://boat.dev/pricing)";
    const trialOver = { ...none, startBlockedReason: "subscription_required", blockedReason: "subscription_required" };
    expect(await ready(trialOver)).toBe(subscribe);
    // Why no box starts now comes before why the account is blocked, when they differ.
    expect(await ready({ ...none, startBlockedReason: "subscription_required", blockedReason: "other" })).toBe(
      subscribe,
    );
    // An older CLI has only one of them.
    expect(await ready({ canStart: false, blockedReason: "subscription_required" })).toBe(subscribe);
    // Whatever else is full, it is the subscription that is missing.
    expect(await ready({ ...trialOver, activeSandboxes: 2 })).toBe(subscribe);
    // A reason not known here is said as it is.
    expect(await ready({ ...none, startBlockedReason: null, blockedReason: "account_review" })).toBe(
      "Boat starts no box for its account: account_review (`boat limits`)",
    );
    expect(await ready({ ...none, blockedReason: "constructor" })).toContain(": constructor (");
    // An account that may have no box at all isn't one whose boxes are all in use.
    const noBoxes = { ...none, blockedReason: "account_review", currentLimits: { activeSandboxes: 0 } };
    expect(await ready(noBoxes)).toContain("account_review");
    expect(await ready(none)).toBe("Boat starts no box for its account: it doesn't say why (`boat limits`)");
    expect(await ready({ canStart: false, currentLimits: null })).toContain("it doesn't say why");
  });

  it("is ready when its account can start a box, doesn't say, or can't for a limit that ends by itself", async () => {
    const ready = (out: unknown) => fake({ limits: { code: 0, out } }).boxes.ready();
    expect(await ready({ canStart: true, blockedReason: null })).toBeUndefined();
    // An older CLI, or an answer that can't be read.
    expect(await ready({ currentLimits: { activeSandboxes: 2 } })).toBeUndefined();
    expect(await ready("not json")).toBeUndefined();
    const busy = { canStart: false, blockedReason: "limit_reached", currentLimits: { activeSandboxes: 2 } };
    expect(await ready({ ...busy, activeSandboxes: 1 })).toContain("limit_reached");
    expect(await ready({ ...busy, activeSandboxes: 2 })).toBeUndefined();
    const window = { window: "hour", limit: 25, freesAt: "2026-12-25T23:00:00Z" };
    expect(await ready({ ...busy, activeSandboxes: 0, startWindowFull: window })).toBeUndefined();
  });

  it("signs in with a key once, again when it was refused, and says what is wrong with it", async () => {
    const key = { variable: "CI_BOAT_KEY", value: "k3y" };
    const refused = "Boat refused the key in `CI_BOAT_KEY`: it is mistyped, revoked or expired";
    const answers: Record<string, { code: number; out?: unknown }> = { login: { code: 0 }, limits: { code: 0 } };
    const asked: [string, string | undefined][] = [];
    const boxes = boatCli(async (command, input) => {
      asked.push([command.slice(1).join(" "), input]);
      const { code, out } = answers[command[1] as string] as { code: number; out?: unknown };
      return { code, out: out === undefined ? "" : JSON.stringify(out) };
    }, key);
    expect(await boxes.ready()).toBeUndefined();
    expect(await boxes.ready()).toBeUndefined();
    const signIn: [string, string] = ["login --key-stdin --json", "k3y\n"];
    expect(asked).toEqual([signIn, ["limits --json", undefined], ["limits --json", undefined]]);
    // Revoked while the agent runs: said, and signed in with again at the next check.
    answers.limits = { code: 1, out: unauthorized };
    expect(await boxes.ready()).toBe(refused);
    asked.length = 0;
    answers.login = { code: 1, out: unauthorized };
    expect(await boxes.ready()).toBe(refused);
    expect(asked).toEqual([signIn]);
    // Not the key's fault: what `boat` said, without the key.
    answers.login = { code: 1, out: { error: "can't send k3y: offline", event: "error" } };
    expect(await boxes.ready()).toBe("`boat login` failed: can't send …: offline");
    answers.login = { code: 127 };
    expect(await boxes.ready()).toContain("isn't installed");
  });

  it("says how many boxes its plan runs at once", async () => {
    const plan = async (out: unknown, code = 0) => (await fake({ limits: { code, out } }).boxes.plan()).boxes;
    expect(await plan({ currentLimits: { activeSandboxes: 2 } })).toBe(2);
    expect(await plan({ currentLimits: { activeSandboxes: 0 } })).toBeUndefined();
    expect(await plan({})).toBeUndefined();
    expect(await plan("not json")).toBeUndefined();
    await expect(plan({}, 1)).rejects.toThrow("`boat limits` failed");
    await expect(fake({ limits: { code: 127 } }).boxes.plan()).rejects.toThrow("`boat` isn't installed");
  });

  it("makes a box with none of its user's secrets or snapshots, labeled with its job, living as long as it is kept", async () => {
    const said = [
      { event: "created", id: "bx_1" },
      { event: "state", id: "bx_1", state: "ready" },
      { event: "ready", id: "bx_1", state: "ready" },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n");
    const { boxes, asked } = fake({ new: { code: 0, out: said } });
    expect(await boxes.create("tl-j1", "j1", "10m")).toBe("bx_1");
    expect(asked[0]).toEqual([
      "boat",
      "new",
      "--name",
      "tl-j1",
      "--no-env",
      "--no-snapshots",
      "--ttl",
      "600",
      "--label",
      `${JOB_TAG}=j1`,
      "--json",
    ]);
    // Made, but never said ready: the target sweeps it by its label.
    const unready = fake({ new: { code: 0, out: JSON.stringify({ event: "created", id: "bx_2" }) } });
    await expect(unready.boxes.create("a", "j", "1m")).rejects.toThrow("didn't say its box is ready");
    await expect(
      fake({ new: { code: 1, out: { error: "active sandbox limit reached", event: "error" } } }).boxes.create(
        "a",
        "j",
        "1m",
      ),
    ).rejects.toThrow("`boat new` failed: active sandbox limit reached");
    await expect(fake({ new: { code: 1, out: "not json" } }).boxes.create("a", "j", "1m")).rejects.toThrow(
      "failed: exit 1",
    );
    await expect(fake({}).boxes.create("a", "j", "soon")).rejects.toThrow("not a lifetime: soon");
  });

  it("tells a refusal, which made no box, from every other failure", async () => {
    const refusal = async (its: object) => {
      const out = { event: "error", ...its };
      const error = (await fake({ new: { code: 1, out } })
        .boxes.create("a", "j", "1m")
        .catch((e: unknown) => e)) as Error;
      return error instanceof StartRefused ? [error.message, error.ends, error.afterMs] : error.message;
    };
    const why = "`boat new` failed: no";
    expect(await refusal({ code: "rate_limited", error: "no", retryAfterSeconds: 30 })).toEqual([why, true, 30_000]);
    expect(await refusal({ code: "IP_RATE_LIMIT_EXCEEDED", error: "no", retryAfter: 9 })).toEqual([why, true, 9000]);
    expect(await refusal({ code: "limit_reached", error: "no" })).toEqual([why, true, undefined]);
    // As its API has it: the code as the error, the words beside it.
    expect(await refusal({ error: "member_limit_reached", message: "no" })).toEqual([why, true, undefined]);
    expect(await refusal({ code: "billing_required", error: "no" })).toEqual([why, false, undefined]);
    expect(await refusal({ code: "trial_compute_limit_reached" })).toEqual([
      ...["`boat new` failed: trial_compute_limit_reached", false, undefined],
    ]);
    // Its box couldn't start: one may be there. So may one when nothing says what failed.
    expect(await refusal({ code: "service_unavailable", error: "no", retryAfterSeconds: 120 })).toBe(why);
    expect(await refusal({ error: "no" })).toBe(why);
  });

  it("finds a job's boxes by their label, each checked again", async () => {
    const listed = {
      pageInfo: { hasMore: false },
      sandboxes: [
        { id: "bx_1", labels: { [JOB_TAG]: "j1" } },
        { id: "bx_2", labels: { [JOB_TAG]: "j2" } },
        { id: "bx_3", labels: null },
        { id: "bx_4" },
        null,
      ],
    };
    const { boxes, asked } = fake({ list: { code: 0, out: listed } });
    expect(await boxes.tagged("j1")).toEqual(["bx_1"]);
    expect(asked[0]).toEqual(["boat", "list", "--label", `${JOB_TAG}=j1`, "--json"]);
    await expect(fake({ list: { code: 0, out: {} } }).boxes.tagged("j1")).rejects.toThrow("didn't list boxes");
    await expect(fake({ list: { code: 1 } }).boxes.tagged("j1")).rejects.toThrow("`boat list` failed");
  });

  it("says a box's job and state, and when there is no such box", async () => {
    const info = (out: unknown, code = 0) => fake({ info: { code, out } }).boxes.info("bx_1");
    expect(await info({ sandbox: { state: "idle", labels: { [JOB_TAG]: "j1" } } })).toEqual({
      job: "j1",
      state: "idle",
    });
    expect(await info({ sandbox: { labels: {} } })).toEqual({ state: "unknown" });
    expect(await info(notFound, 1)).toBeNull();
    await expect(info({ error: "down", event: "error" }, 1)).rejects.toThrow("`boat info` failed: down");
  });

  describe("sends a folder's files", () => {
    let folder = "";
    afterEach(() => rmSync(folder, { recursive: true, force: true }));

    it("into the box's folder, a file at a time through its API", async () => {
      folder = mkdtempSync(join(tmpdir(), "boat-test-"));
      writeFileSync(join(folder, "job.sh"), "x");
      writeFileSync(join(folder, "version"), "1");
      const { boxes, asked } = fake({ "files mkdir": { code: 0, out: {} }, "files put": { code: 0, out: {} } });
      await boxes.push("bx_1", folder, "/home/user/towerline");
      expect(asked.map((a) => a.slice(1, 3).join(" ")).sort()).toEqual(["files mkdir", "files put", "files put"]);
      expect(asked).toContainEqual([
        "boat",
        "files",
        "put",
        "bx_1",
        join(folder, "job.sh"),
        "/home/user/towerline/job.sh",
        "--json",
      ]);
      const gone = fake({ "files mkdir": { code: 1, out: notFound } });
      await expect(gone.boxes.push("bx_1", folder, "/x")).rejects.toBeInstanceOf(NoBox);
      const refused = fake({ "files mkdir": { code: 1, out: { error: "no", event: "error" } } });
      await expect(refused.boxes.push("bx_1", folder, "/x")).rejects.toThrow("`boat files mkdir` failed: no");
      const lost = fake({ "files mkdir": { code: 0 }, "files put": { code: 1, out: notFound } });
      await expect(lost.boxes.push("bx_1", folder, "/x")).rejects.toBeInstanceOf(NoBox);
      const cut = fake({ "files mkdir": { code: 0 }, "files put": { code: 1, out: { error: "cut", event: "error" } } });
      await expect(cut.boxes.push("bx_1", folder, "/x")).rejects.toThrow("`boat files put` failed: cut");
    });
  });

  it("runs a script there, its own exit code told from the CLI's", async () => {
    const { boxes, asked } = fake({ exec: { code: 3, out: { exitCode: 3, stdout: "done\n" } } });
    expect(await boxes.run("bx_1", "echo done")).toEqual({ code: 3, out: "done\n" });
    expect(asked[0]).toEqual(["boat", "exec", "bx_1", "--timeout", "60", "--json", "--", "echo done"]);
    expect(await fake({ exec: { code: 0, out: { exitCode: 0 } } }).boxes.run("bx_1", "true")).toEqual({
      code: 0,
      out: "",
    });
    await expect(fake({ exec: { code: 1, out: notFound } }).boxes.run("bx_1", "x")).rejects.toBeInstanceOf(NoBox);
    await expect(
      fake({ exec: { code: 1, out: { error: "unreachable", event: "error" } } }).boxes.run("bx_1", "x"),
    ).rejects.toThrow("`boat exec` failed: unreachable");
  });

  it("starts a command in the background", async () => {
    const { boxes, asked } = fake({ exec: { code: 0, out: { pid: 7, success: true } } });
    await boxes.start("bx_1", "bash job.sh");
    expect(asked[0]).toEqual(["boat", "exec", "bx_1", "--detach", "--json", "--", "bash job.sh"]);
    await expect(fake({ exec: { code: 1, out: notFound } }).boxes.start("bx_1", "x")).rejects.toBeInstanceOf(NoBox);
    await expect(fake({ exec: { code: 1 } }).boxes.start("bx_1", "x")).rejects.toThrow(
      "`boat exec --detach` failed: exit 1",
    );
  });

  it("gets a file (false when the box or the file isn't there), and deletes a box (one not there is gone already)", async () => {
    const get = (code: number, out?: unknown) => fake({ "files get": { code, out } }).boxes.pull("bx_1", "/a", "/b");
    expect(await get(0, {})).toBe(true);
    expect(await get(1, notFound)).toBe(false);
    expect(await get(1, { error: 'download failed: HTTP 404 Not Found {"error":"not_found"}', event: "error" })).toBe(
      false,
    );
    await expect(get(1, { error: "cut", event: "error" })).rejects.toThrow("`boat files get` failed: cut");
    const { boxes, asked } = fake({ delete: { code: 0, out: {} } });
    await boxes.remove("bx_1");
    expect(asked[0]).toEqual(["boat", "delete", "bx_1", "--yes", "--json"]);
    await fake({ delete: { code: 1, out: notFound } }).boxes.remove("bx_1");
    await expect(fake({ delete: { code: 1 } }).boxes.remove("bx_1")).rejects.toThrow("`boat delete` failed");
  });

  it("stops getting a file when told to", async () => {
    let given: AbortSignal | undefined;
    const boxes = boatCli(async (_command, _input, signal) => {
      given = signal;
      return { code: 0, out: "{}" };
    });
    const { signal } = new AbortController();
    await boxes.pull("bx_1", "/a", "/b", signal);
    expect(given).toBe(signal);
  });

  it("keeps a box: its lifetime from now", async () => {
    const { boxes, asked } = fake({ extend: { code: 0, out: {} } });
    await boxes.keep?.("bx_1", "10m");
    expect(asked[0]).toEqual(["boat", "extend", "bx_1", "--ttl", "600", "--json"]);
    await expect(fake({ extend: { code: 1, out: notFound } }).boxes.keep?.("bx_1", "1m")).rejects.toBeInstanceOf(NoBox);
    await expect(fake({ extend: { code: 1 } }).boxes.keep?.("bx_1", "1m")).rejects.toThrow("`boat extend` failed");
  });

  it("is looked for where its installer puts it too", () => {
    expect(boatPath({ PATH: "/bin", HOME: "/h" })).toBe("/bin:/h/.local/bin");
    expect(boatPath({ HOME: "" })).toBe("");
  });

  it("reads lifetimes in seconds, minutes or hours", () => {
    expect(seconds("90s")).toBe(90);
    expect(seconds("10m")).toBe(600);
    expect(seconds("2h")).toBe(7200);
    expect(() => seconds("10")).toThrow("not a lifetime");
  });
});

describe("the Boat target", () => {
  it("runs a pushed commit of a workflow job on Linux, in boxes kept ten minutes past the last ask", async () => {
    const lifetimes: string[] = [];
    const boxes: Boxes = {
      ready: async () => undefined,
      plan: async () => ({ boxes: 2 }),
      create: async (_name, _job, lifetime) => {
        lifetimes.push(lifetime);
        return "bx_1";
      },
      tagged: async () => [],
      info: async () => ({ job: "j1", state: "idle" }),
      push: async () => {},
      run: async () => ({ code: 0, out: "running\n" }),
      start: async () => {},
      pull: async () => false,
      remove: async () => {},
      keep: async (_box, lifetime) => {
        lifetimes.push(lifetime);
      },
    };
    const target = new BoatTarget({ boxes, commits: { bundle: async () => true }, version: "1" });
    expect(target.name).toBe(BOAT);
    expect(target.systems).toEqual([...BOAT_SYSTEMS]);
    await target.check();
    expect(target.room).toBe(2);
    const job = {
      id: "j1",
      project: "web",
      name: "ci/check",
      command: [],
      weight: 1,
      targets: [BOAT],
      state: "running",
      target: BOAT,
      createdAt: 0,
      commit: "a".repeat(40),
      repo: "https://example.com/web.git",
      steps: { spec: { file: "ci.yml", job: "check" }, runsOn: ["ubuntu-latest"], pushed: true },
    } as unknown as Job;
    const started = await target.start(job);
    expect(await target.status({ ...job, remote: started.remote } as Job)).toEqual({ state: "running" });
    // Made with its lifetime, kept once its files are there, and not again within the minute.
    expect(lifetimes).toEqual([BOAT_LIFETIME, BOAT_LIFETIME]);
    expect(BOAT_LIFETIME).toBe("10m");
    expect(BOAT_DIR).toBe("/home/user/towerline");
  });

  it("keeps no box past its job's limit: it would live, and cost, as long as it says it runs", async () => {
    let now = 0;
    const asked: string[] = [];
    const boxes: Boxes = {
      ready: async () => undefined,
      plan: async () => ({ boxes: 2 }),
      create: async () => "bx_1",
      tagged: async () => [],
      info: async () => ({ job: "j1", state: "idle" }),
      push: async () => {},
      run: async () => ({ code: 0, out: "running\n" }),
      start: async () => {},
      pull: async () => false,
      remove: async (box) => void asked.push(`remove ${box}`),
      keep: async () => void asked.push("keep"),
    };
    const target = new BoatTarget({
      boxes,
      commits: { bundle: async () => true },
      version: "1",
      now: () => now,
      sleep: () => Bun.sleep(1),
    });
    const job = {
      id: "j1",
      targets: [BOAT],
      startedAt: 0,
      commit: "a".repeat(40),
      repo: "https://example.com/web.git",
      steps: { spec: { file: "ci.yml", job: "check" }, runsOn: ["ubuntu-latest"], pushed: true },
      remote: { id: "bx_1" },
    } as unknown as Job;
    await target.start(job);
    now = 154 * 60_000;
    expect(await target.status(job)).toEqual({ state: "running" });
    asked.length = 0;
    now += 60_000;
    expect(await target.status(job)).toEqual({ state: "failed", exitCode: null });
    // Once its queue noted how it ended.
    expect(asked).toEqual([]);
    await target.clear(job);
    expect(asked).toEqual(["remove bx_1"]);
    expect(await target.logs(job)).toBe(
      "towerline: it ran still 155 minutes after it began, past its limit: its box is deleted\n",
    );
  });

  it("is made for an agent with `boat` that never updates itself", () => {
    const made = boatTarget({
      env: { PATH: "/bin", HOME: "/h" },
      version: "1",
      mirrors: "/nowhere/mirrors",
      files: "/nowhere/files",
      home: "/nowhere/boat",
      key: { variable: "CI_BOAT_KEY" },
    });
    expect(made.name).toBe(BOAT);
    expect(made.unavailable()).toBe("not checked yet");
  });
});
