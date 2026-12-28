import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NoBox } from "../src/boxes.ts";
import {
  type Answer,
  CELESTO,
  CELESTO_DIR,
  CELESTO_SYSTEMS,
  CelestoTarget,
  celestoApi,
  celestoBoxes,
  celestoSignIn,
  celestoTarget,
  hashOfKey,
  isAskedWith,
} from "../src/celesto.ts";
import type { ProviderKey } from "../src/keys.ts";
import { type Asked, Made } from "../src/made.ts";
import { type Job, StartRefused } from "../src/model.ts";
import { Unsaved } from "../src/saving.ts";

const KEY: ProviderKey = { variable: "CI_CELESTO_KEY", value: "k3y" };

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "towerline-celesto-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** What was asked of Celesto: its method and path, its body, and its `Idempotency-Key`. */
interface Ask {
  what: string;
  body?: unknown;
  key?: string;
}

/**
 * Celesto, as its API was seen to answer: a computer per `Idempotency-Key`, whose scripts run nowhere and say nothing.
 * `says` answers in its place, by method and path.
 */
function celesto(says: Record<string, Answer | (() => Answer | Promise<Answer>)> = {}, key = KEY) {
  const asked: Ask[] = [];
  const computers = new Map<string, { id: string; status: string }>();
  let now = 0;
  let signedIn = key.value;
  const folder = mkdtempSync(join(dir, "made-"));
  const made = new Made(folder);
  const boxes = celestoBoxes({
    signIn: () => (signedIn === undefined ? undefined : { value: signedIn, variable: key.variable }),
    key,
    made,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
      for (const one of computers.values()) if (one.status === "creating") one.status = "running";
    },
    async api(method, path, { body, key: its } = {}) {
      asked.push({
        what: `${method} ${path}`,
        ...(body === undefined ? {} : { body }),
        ...(its === undefined ? {} : { key: its }),
      });
      const said = says[`${method} ${path}`];
      if (said !== undefined) return typeof said === "function" ? said() : said;
      if (method === "POST" && path === "/computers") {
        const one = computers.get(its as string) ?? { id: `cmp_${computers.size + 1}`, status: "creating" };
        computers.set(its as string, one);
        return { status: 201, body: one };
      }
      const [, id, rest] = /^\/computers\/([^/]+)(\/.*)?$/.exec(path) ?? [];
      const one = [...computers.values()].find((c) => c.id === id);
      if (one === undefined) return { status: 404, body: { detail: "Computer not found" } };
      if (rest === "/exec") return { status: 200, body: { exit_code: 0, stdout: "", stderr: "" } };
      // One that is gone is still told of, and may be deleted again.
      if (method === "DELETE" && one.status !== "deleted") one.status = "deleting";
      return { status: 200, body: { ...one } };
    },
  });
  /** Those being deleted are, and so are gone. */
  const later = () => {
    for (const one of computers.values()) if (one.status === "deleting") one.status = "deleted";
  };
  /** Signs in with another key: another account's, unless it is told of these computers too. */
  const as = (value: string) => {
    signedIn = value;
  };
  const whats = () => asked.map((a) => a.what);
  return { boxes, asked, computers, later, made, folder, as, whats, left: () => made.all() };
}

const no = (status: number, detail?: unknown, retryAfter?: number): Answer => ({
  status,
  body: detail === undefined ? undefined : { detail },
  ...(retryAfter === undefined ? {} : { retryAfter }),
});

describe("Celesto's sign-in", () => {
  const kept = (its: unknown) => {
    mkdirSync(join(dir, ".celesto"), { recursive: true });
    writeFileSync(join(dir, ".celesto", "credentials"), typeof its === "string" ? its : JSON.stringify(its));
  };

  it("is the key in the agent's environment, else its CLI's own, read at each ask", () => {
    expect(celestoSignIn(KEY, dir)()).toEqual({ value: "k3y", variable: "CI_CELESTO_KEY" });
    const own = celestoSignIn({ variable: "CI_CELESTO_KEY" }, dir);
    expect(own()).toBeUndefined();
    kept({ api_key: "its" });
    expect(own()).toEqual({ value: "its" });
    kept({ api_key: "its", base_url: "https://api.celesto.ai" });
    expect(own()).toEqual({ value: "its" });
    expect(celestoSignIn({ variable: "CI_CELESTO_KEY" }, undefined)()).toBeUndefined();
  });

  it("isn't a key kept for another address, nor what can't be read", () => {
    const own = celestoSignIn({ variable: "CI_CELESTO_KEY" }, dir);
    for (const its of [{ api_key: "its", base_url: "https://example.com" }, { api_key: 5 }, {}, "not json", "null"]) {
      kept(its);
      expect(own()).toBeUndefined();
    }
  });
});

describe("Celesto's API", () => {
  const signIn = () => ({ value: "k3y", variable: "CI_CELESTO_KEY" });

  it("is asked over https with the key, and follows no redirect with it", async () => {
    let given: [string, RequestInit] | undefined;
    const api = celestoApi(signIn, (async (url: string, init: RequestInit) => {
      given = [url, init];
      return Response.json({ id: "cmp_1" }, { status: 201, headers: { "retry-after": "7" } });
    }) as unknown as typeof fetch);
    expect(await api("POST", "/computers", { body: { a: 1 }, key: "towerline-1" })).toEqual({
      status: 201,
      body: { id: "cmp_1" },
      retryAfter: 7,
    });
    const [url, init] = given as [string, RequestInit];
    expect(url).toBe("https://api.celesto.ai/v1/computers");
    expect(init).toMatchObject({ method: "POST", body: '{"a":1}', redirect: "error" });
    expect(init.headers).toEqual({
      authorization: "Bearer k3y",
      "content-type": "application/json",
      "idempotency-key": "towerline-1",
    });
    await api("GET", "/computers");
    expect(given?.[1].headers).toEqual({ authorization: "Bearer k3y" });
    expect(given?.[1].body).toBeUndefined();
  });

  it("isn't asked signed out, and never says the key back", async () => {
    const never = (() => Promise.reject(new Error("asked"))) as unknown as typeof fetch;
    expect(await celestoApi(() => undefined, never)("GET", "/computers")).toEqual({ status: 401, body: undefined });
    const said = celestoApi(signIn, (async () => Response.json({ detail: "bad k3y" })) as unknown as typeof fetch);
    expect((await said("GET", "/")).body).toEqual({ detail: "bad …" });
    const broken = celestoApi(signIn, (() => Promise.reject(new Error("k3y: offline"))) as unknown as typeof fetch);
    await expect(broken("GET", "/")).rejects.toThrow("…: offline");
  });

  it("is read when it isn't JSON, or empty, and not past what an answer may be", async () => {
    const saying = (body: string | null) =>
      celestoApi(signIn, (async () => new Response(body, { status: 502 })) as unknown as typeof fetch)("GET", "/");
    expect(await saying("<html>")).toEqual({ status: 502, body: undefined });
    expect(await saying(null)).toEqual({ status: 502, body: undefined });
    await expect(saying("x".repeat(20 * 2 ** 20))).rejects.toThrow("it said too much");
  });
});

describe("Celesto's computers", () => {
  it("can be made when it lists them, else why not", async () => {
    const ready = (answer: Answer, key = KEY) => celesto({ "GET /computers?limit=1": answer }, key).boxes.ready();
    expect(await ready({ status: 200, body: [] })).toBeUndefined();
    expect(await ready(no(401), { variable: "CI_CELESTO_KEY" })).toBe(
      "it isn't signed in: save its API key with `towerline keys set celesto`, set `CI_CELESTO_KEY` to it where the agent starts, or run `celesto auth login`",
    );
    expect(await ready(no(401))).toBe(
      "Celesto refused the key in `CI_CELESTO_KEY`: it is mistyped, revoked or expired",
    );
    expect(await ready(no(503, "down for a while"))).toBe("Celesto couldn't list its computers: down for a while");
    expect(await ready({ status: 500, body: undefined })).toBe("Celesto couldn't list its computers: HTTP 500");
    // The key its CLI kept is refused.
    const boxes = celestoBoxes({
      api: async () => no(401),
      signIn: () => ({ value: "its" }),
      key: { variable: "CI_CELESTO_KEY" },
      made: new Made(dir),
    });
    expect(await boxes.ready()).toBe("Celesto refused the key its CLI has: run `celesto auth login` again");
  });

  it("run as many at once as its plan says, and the trial's 10 when that isn't known", async () => {
    const plan = async (body: unknown, status = 200) =>
      (await celesto({ "GET /billing/usage-overview": { status, body } }).boxes.plan()).boxes;
    expect(await plan({ state: "active", running_limit: 50 })).toBe(50);
    expect(await plan({ state: "trial", running_limit: 50 })).toBe(10);
    expect(await plan({ state: "active", running_limit: "many" })).toBe(10);
    expect(await plan(undefined, 404)).toBe(10);
  });

  it("are written down before they are asked for, and power themselves off when left alone", async () => {
    let before: unknown;
    const spying = celesto({
      "POST /computers": () => {
        before = spying.left();
        return { status: 201, body: { id: "cmp_9" } };
      },
      "GET /computers/cmp_9": { status: 200, body: { status: "running" } },
      "POST /computers/cmp_9/exec": { status: 200, body: { exit_code: 0 } },
    });
    expect(await spying.boxes.create("tl-j1", "j1", "130m")).toBe("cmp_9");
    const [first] = spying.asked as [Ask];
    expect(before).toEqual([{ key: first.key as string, job: "j1", request: first.body, by: hashOfKey("k3y") }]);
    // Another Towerline that has the same key asked for it the same way.
    expect(isAskedWith([hashOfKey("old"), hashOfKey("k3y")], (before as Asked[])[0] as Asked)).toBe(true);
    // Of the key it was asked for with, nothing.
    expect(JSON.stringify(before)).not.toContain("k3y");
    expect(spying.left()).toMatchObject([{ job: "j1", box: "cmp_9" }]);

    const { boxes, asked, made } = celesto();
    expect(await boxes.create("tl-j1", "j1", "130m")).toBe("cmp_1");
    expect(asked[0]).toEqual({
      what: "POST /computers",
      body: { size_id: "memory", template_id: "coding-agent" },
      key: expect.stringMatching(/^towerline-[0-9a-f-]{36}$/) as unknown as string,
    });
    const exec = asked.at(-1) as Ask;
    expect(exec.what).toBe("POST /computers/cmp_1/exec");
    const { command, timeout } = exec.body as { command: string; timeout: number };
    expect(timeout).toBe(60);
    expect(command).toContain("\nsetsid nohup sh -c '");
    // It gives them the devices that they lack, once.
    const dev = mkdtempSync(join(dir, "dev-"));
    writeFileSync(join(dev, "stdin"), "");
    const devices = command.slice(0, command.indexOf("setsid")).replaceAll("/dev/", `${dev}/`);
    for (const _ of [1, 2]) expect(Bun.spawnSync(["sh", "-c", devices]).exitCode).toBe(0);
    const links = ["fd", "stdout", "stderr"].map((name) => readlinkSync(join(dev, name)));
    expect(links).toEqual(["/proc/self/fd", "/proc/self/fd/1", "/proc/self/fd/2"]);
    expect(readFileSync(join(dev, "stdin"), "utf8")).toBe("");
    expect(command).toContain(`cat ${CELESTO_DIR}/seen`);
    expect(command).toContain("echo o > /proc/sysrq-trigger");
    // What is written is its user's alone to read.
    const folder = join(dir, "new", "made");
    new Made(folder).ask("j1", {});
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    for (const name of readdirSync(folder)) expect(statSync(join(folder, name)).mode & 0o777).toBe(0o600);
    expect(made.all()).toHaveLength(1);
  });

  it("are never asked for when what is written down can't be saved, nor looked for then", async () => {
    const made = new Made(mkdtempSync(join(dir, "made-")));
    const boxes = celestoBoxes({
      signIn: () => ({ value: "k3y" }),
      key: KEY,
      made,
      saved: () => Promise.reject(new Unsaved()),
      api: async () => {
        throw new Error("Celesto was asked");
      },
    });
    await expect(boxes.create("tl-j1", "j1", "130m")).rejects.toBeInstanceOf(Unsaved);
    expect(await boxes.tagged("j1")).toEqual([]);
    expect(made.all()).toEqual([]);
  });

  it("tells a refusal, which made none, from every other failure", async () => {
    const refusal = async (answer: Answer) => {
      const its = celesto({ "POST /computers": answer });
      const error = (await its.boxes.create("a", "j", "1m").catch((e: unknown) => e)) as Error;
      const said = error instanceof StartRefused ? [error.message, error.ends, error.afterMs] : error.message;
      return [said, its.left().length];
    };
    const full = { error_code: "concurrency_limit_reached", message: "10 are there" };
    const none = "Celesto made no computer:";
    expect(await refusal(no(429, full, 30))).toEqual([[`${none} 10 are there`, true, 30_000], 0]);
    expect(await refusal(no(429))).toEqual([[`${none} HTTP 429`, true, undefined], 0]);
    expect(await refusal(no(402, "Add a card"))).toEqual([[`${none} Add a card`, false, undefined], 0]);
    expect(await refusal(no(403, { error_code: "trial_micro_only" }))).toEqual([
      [`${none} trial_micro_only`, false, undefined],
      0,
    ]);
    // Asked wrong: none was made, and a later try is no better.
    expect(await refusal(no(422, "bad size"))).toEqual(["Celesto couldn't make a computer: bad size", 0]);
    expect(await refusal(no(403, "not yours"))).toEqual(["Celesto couldn't make a computer: not yours", 0]);
    // Nothing says whether one was made: it stays written, to be found and deleted.
    expect(await refusal(no(500))).toEqual(["Celesto couldn't make a computer: HTTP 500", 1]);
    expect(await refusal(no(409, "in progress"))).toEqual(["Celesto couldn't make a computer: in progress", 1]);
    expect(await refusal({ status: 201, body: {} })).toEqual(["Celesto didn't say which computer it made", 1]);
  });

  it("fail to start when they stop meanwhile, are gone, or take too long", async () => {
    const state = (its: Answer) => celesto({ "GET /computers/cmp_1": its }).boxes.create("a", "j", "1m");
    await expect(state({ status: 200, body: { status: "error" } })).rejects.toThrow("Celesto's computer is `error`");
    await expect(state(no(404))).rejects.toThrow("Celesto's computer is `undefined`");
    await expect(state({ status: 200, body: {} })).rejects.toThrow("Celesto's computer is `unknown`");
    await expect(state(no(500))).rejects.toThrow("Celesto couldn't say how its computer is: HTTP 500");
    await expect(state({ status: 200, body: { status: "creating" } })).rejects.toThrow("took over 3 minutes to start");
    const broken = celesto({ "POST /computers/cmp_1/exec": { status: 200, body: { exit_code: 2 } } });
    await expect(broken.boxes.create("a", "j", "1m")).rejects.toThrow(
      "couldn't start a command on its computer: exit 2",
    );
  });

  it("are found again when the answer that said which never came: asked for with the same key", async () => {
    const lost: { says: Answer | undefined } = { says: undefined };
    const its = celesto({
      "POST /computers": () => {
        if (lost.says === undefined) throw new Error("the connection broke");
        return lost.says;
      },
    });
    await expect(its.boxes.create("a", "j1", "1m")).rejects.toThrow("the connection broke");
    expect(its.left()).toHaveLength(1);
    lost.says = no(503);
    await expect(its.boxes.tagged("j1")).rejects.toThrow("Celesto couldn't say which computer it made: HTTP 503");
    lost.says = { status: 201, body: { id: "cmp_7" } };
    expect(await its.boxes.tagged("j1")).toEqual(["cmp_7"]);
    expect(await its.boxes.tagged("j2")).toEqual([]);
    // Known from then on.
    expect(await its.boxes.tagged("j1")).toEqual(["cmp_7"]);
    expect(its.whats()).toEqual(Array(3).fill("POST /computers"));
    expect(new Set(its.asked.map((a) => a.key)).size).toBe(1);
    expect(new Set(its.asked.map((a) => JSON.stringify(a.body))).size).toBe(1);
  });

  it("say their job, as it is written here, and their state", async () => {
    const info = async (body: unknown, status = 200) => {
      const its = celesto({ "GET /computers/cmp_1": { status, body } });
      its.made.is(its.made.ask("j1", {}), "cmp_1");
      return its.boxes.info("cmp_1");
    };
    expect(await info({ status: "running" })).toEqual({ job: "j1", state: "running" });
    expect(await info({ status: "creating" })).toEqual({ job: "j1", state: "starting" });
    // Powered off from inside, as its watchdog does.
    expect(await info({ status: "error" })).toEqual({ job: "j1", state: "stopped" });
    expect(await info({ status: "deleting" })).toBeNull();
    expect(await info(undefined, 404)).toBeNull();
    // A state not known here is said as it is.
    expect(await info({ status: "constructor" })).toEqual({ job: "j1", state: "constructor" });
    expect(await celesto({ "GET /computers/x": { status: 200, body: { status: "running" } } }).boxes.info("x")).toEqual(
      {
        state: "running",
      },
    );
  });

  it("run a script, its own exit code told from a failure to run it", async () => {
    const run = (answer: Answer) => celesto({ "POST /computers/cmp_1/exec": answer }).boxes.run("cmp_1", "x");
    expect(await run({ status: 200, body: { exit_code: 3, stdout: "done\n" } })).toEqual({ code: 3, out: "done\n" });
    expect(await run({ status: 200, body: { exit_code: 0, stdout: null } })).toEqual({ code: 0, out: "" });
    await expect(run(no(404))).rejects.toBeInstanceOf(NoBox);
    await expect(run(no(409, "it is stopped"))).rejects.toThrow(
      "Celesto couldn't run a script on its computer: it is stopped",
    );
    await expect(run({ status: 200, body: {} })).rejects.toThrow("couldn't run a script on its computer");
  });

  it("are deleted, and forgotten once there is none", async () => {
    const its = celesto();
    const box = await its.boxes.create("a", "j1", "1m");
    await its.boxes.remove(box);
    expect(its.computers.get(its.left()[0]?.key as string)?.status).toBe("deleting");
    its.later();
    await its.boxes.remove(box);
    expect(its.left()).toEqual([]);
    const other = await its.boxes.create("a", "j2", "1m");
    // Unknown to Celesto: gone too.
    its.computers.clear();
    await its.boxes.remove(other);
    expect(its.left()).toEqual([]);
    // One still being made can't be deleted yet: asked again, for a minute.
    let tries = 0;
    const busy = celesto({ "DELETE /computers/cmp_1": () => (++tries < 3 ? no(409, "busy") : no(204)) });
    await busy.boxes.remove("cmp_1");
    expect(tries).toBe(3);
    const stuck = celesto({ "DELETE /computers/cmp_1": no(409, "busy") });
    await expect(stuck.boxes.remove("cmp_1")).rejects.toThrow("Celesto couldn't delete its computer: busy");
    await expect(celesto({ "DELETE /computers/cmp_1": no(500) }).boxes.remove("cmp_1")).rejects.toThrow("HTTP 500");
  });

  it("whose jobs no one follows are deleted, whatever the answers of the others", async () => {
    const its = celesto({ "DELETE /computers/cmp_2": no(500) });
    for (const job of ["j1", "j2", "j3", "j4"]) await its.boxes.create("a", job, "1m");
    // One that was asked for as the agent crashed.
    its.made.ask("j5", { size_id: "memory" });
    const tidy = () => its.boxes.tidy?.((job) => job === "j3") as Promise<void>;
    await expect(tidy()).rejects.toThrow(
      "job j2's computer may still run on Celesto: Celesto couldn't delete its computer: HTTP 500",
    );
    const states = () => [...its.computers.values()].map((c) => `${c.id} ${c.status}`);
    expect(states()).toEqual(["cmp_1 deleting", "cmp_2 running", "cmp_3 running", "cmp_4 deleting", "cmp_5 deleting"]);
    its.later();
    // Every one that stays is said.
    writeFileSync(join(its.folder, `towerline-${crypto.randomUUID()}.json`), "");
    await expect(tidy()).rejects.toThrow(/^a computer may .* can't be read: .*; job j2's computer may /);
    for (const name of readdirSync(its.folder))
      if (statSync(join(its.folder, name)).size === 0) rmSync(join(its.folder, name));
    expect(
      its
        .left()
        .map((a) => a.job)
        .sort(),
    ).toEqual(["j2", "j3"]);
  });

  it("that may be there are kept, whatever Celesto refuses when asked which it made", async () => {
    for (const status of [400, 401, 402, 403, 404, 409, 422, 429, 500]) {
      const its = celesto({ "POST /computers": no(status, "no") });
      its.made.ask("j1", { size_id: "memory" });
      await expect(its.boxes.tidy?.(() => false) as Promise<void>).rejects.toThrow(
        "job j1's computer may still run on Celesto",
      );
      expect(its.left()).toHaveLength(1);
    }
  });

  it("are deleted at once, as one that is still being made keeps the others waiting for up to a minute", async () => {
    let asks = 0;
    const its = celesto({ "DELETE /computers/cmp_1": () => (++asks < 30 ? no(409, "creating") : no(204)) });
    for (const job of ["j1", "j2", "j3"]) await its.boxes.create("a", job, "1m");
    const before = its.whats().length;
    await its.boxes.tidy?.(() => false);
    const deleted = its
      .whats()
      .slice(before)
      .filter((what) => what.startsWith("DELETE"));
    expect(deleted.slice(0, 3).sort()).toEqual([1, 2, 3].map((n) => `DELETE /computers/cmp_${n}`));
    expect(asks).toBe(30);
  });

  it("made with another key are never taken for gone, nor asked for again", async () => {
    // The other account knows neither of them.
    const its = celesto();
    const box = await its.boxes.create("a", "j1", "1m");
    const kept = its.made.ask("j2", { size_id: "memory" }, its.left()[0]?.by);
    expect(kept.by).toMatch(/^[0-9a-f]{12}$/);
    its.computers.clear();
    its.as("another");
    const before = its.asked.length;
    const why = "it was made with another API key than the one used now: look for it in that key's account";
    // Its job is lost, and doesn't run on for ever; the computer isn't.
    expect(await its.boxes.info(box)).toBeNull();
    await expect(its.boxes.run(box, "true")).rejects.toBeInstanceOf(NoBox);
    await expect(its.boxes.remove(box)).rejects.toThrow(why);
    await expect(its.boxes.tidy?.(() => false) as Promise<void>).rejects.toThrow(why);
    await expect(its.boxes.tagged("j2")).rejects.toThrow(why);
    expect(its.whats().slice(before)).not.toContain("POST /computers");
    expect(its.left()).toHaveLength(2);
    // Signed in again as before, what isn't there is gone.
    its.as("k3y");
    await its.boxes.remove(box);
    expect(its.left().map((a) => a.job)).toEqual(["j2"]);
    // Another key of the same account finds its own.
    const same = celesto();
    const one = await same.boxes.create("a", "j1", "1m");
    same.as("newer");
    expect(await same.boxes.info(one)).toEqual({ job: "j1", state: "running" });
    await same.boxes.remove(one);
    same.later();
    await same.boxes.remove(one);
    expect(same.left()).toEqual([]);
    // Gone altogether by the time it is asked again: it was that key's too, as it could delete it.
    const two = await same.boxes.create("a", "j2", "1m");
    same.as("newest");
    await same.boxes.remove(two);
    same.computers.clear();
    await same.boxes.tidy?.(() => false);
    expect(same.left()).toEqual([]);
  });

  it("are deleted though what says another can't be read, which is said", async () => {
    const its = celesto();
    const box = await its.boxes.create("a", "j1", "1m");
    const torn = join(its.folder, `towerline-${crypto.randomUUID()}.json`);
    writeFileSync(torn, "{");
    expect(await its.boxes.info(box)).toEqual({ job: "j1", state: "running" });
    await expect(its.boxes.tidy?.(() => false) as Promise<void>).rejects.toThrow(
      `\`${torn}\`, which says it, can't be read`,
    );
    expect([...its.computers.values()].map((c) => c.status)).toEqual(["deleting"]);
  });

  it("take files through an address of theirs, taken away after", async () => {
    writeFileSync(join(dir, "job.sh"), "x");
    let on = 0;
    const says = (more: Record<string, Answer | (() => Answer)> = {}) => ({
      "POST /computers/cmp_1/exec": () => ({ status: 200, body: { exit_code: 0, stdout: "41\n" } }),
      "POST /computers/cmp_1/published-ports": () => {
        on++;
        return { status: 201, body: { url: "https://p-1.celesto.dev" } };
      },
      ...more,
    });
    const api = (its: Record<string, Answer | (() => Answer)>, lost = false) => {
      const asked: string[] = [];
      const boxes = celestoBoxes({
        signIn: () => ({ value: "k3y" }),
        key: KEY,
        made: new Made(join(dir, "made")),
        sleep: async () => {},
        fetch: (async (url: string) => {
          if (url.endsWith("/")) return new Response("ready");
          return new Response("the log", { status: lost ? 410 : 200 });
        }) as unknown as typeof fetch,
        api: async (method, path) => {
          asked.push(`${method} ${path.replace(/\d{5}$/, "PORT")}`);
          if (path.includes("/published-ports/")) {
            const said = its.unpublish;
            return typeof said === "function" ? said() : (said ?? no(204));
          }
          const said = its[`${method} ${path}`];
          return typeof said === "function" ? said() : (said ?? no(404));
        },
      });
      return { boxes, asked };
    };
    const { boxes, asked } = api(says());
    expect(await boxes.pull("cmp_1", `${CELESTO_DIR}/log`, join(dir, "log"))).toBe(true);
    expect(readFileSync(join(dir, "log"), "utf8")).toBe("the log");
    expect(asked).toEqual([
      "POST /computers/cmp_1/exec",
      "POST /computers/cmp_1/published-ports",
      "POST /computers/cmp_1/exec",
      "DELETE /computers/cmp_1/published-ports/PORT",
    ]);
    expect(on).toBe(1);
    expect(await api(says(), true).boxes.pull("cmp_1", "/a/log", join(dir, "none"))).toBe(false);
    // The computer isn't there: no file. Anything else is a failure.
    const gone = api({});
    expect(await gone.boxes.pull("cmp_1", "/a/log", join(dir, "none"))).toBe(false);
    await expect(gone.boxes.push("cmp_1", dir, "/a")).rejects.toBeInstanceOf(NoBox);
    const shut = api(says({ "POST /computers/cmp_1/published-ports": () => no(403, "no ports") }));
    await expect(shut.boxes.pull("cmp_1", "/a/log", join(dir, "none"))).rejects.toThrow(
      "Celesto couldn't give its computer an address: no ports",
    );
    const full = api({ "POST /computers/cmp_1/exec": { status: 200, body: { exit_code: 1 } } });
    await expect(full.boxes.push("cmp_1", dir, "/a")).rejects.toThrow("its computer couldn't make `/a`");
    // An address that stays is asked away three times; a file that came is here all the same.
    const stays = api(says({ unpublish: () => no(500) }));
    expect(await stays.boxes.pull("cmp_1", "/a/log", join(dir, "log"))).toBe(true);
    expect(stays.asked.filter((a) => a.startsWith("DELETE"))).toHaveLength(3);
    const broken = api(
      says({
        unpublish: () => {
          throw new Error("offline");
        },
      }),
    );
    expect(await broken.boxes.pull("cmp_1", "/a/log", join(dir, "log"))).toBe(true);
  });
});

describe("the Celesto target", () => {
  const job = {
    id: "j1",
    project: "web",
    name: "ci/check",
    command: [],
    weight: 1,
    targets: [CELESTO],
    state: "running",
    target: CELESTO,
    createdAt: 0,
    commit: "a".repeat(40),
    repo: "https://example.com/web.git",
    steps: { spec: { file: "ci.yml", job: "check" }, runsOn: ["ubuntu-latest"], pushed: true },
  } as unknown as Job;

  it("runs a job on Linux on a computer of its own, which its script can power off", async () => {
    const its = celesto();
    const pushed: string[] = [];
    let script = "";
    const boxes = {
      ...its.boxes,
      run: async () => ({ code: 0, out: "running\n" }),
      push: async (box: string, folder: string, into: string) => {
        // One that starts is followed: its computer isn't one that was left.
        await target.tidy();
        pushed.push(box, into);
        script = readFileSync(join(folder, "job.sh"), "utf8");
      },
    };
    const target: CelestoTarget = new CelestoTarget({
      boxes,
      commits: { bundle: async () => true },
      version: "1",
      dir: CELESTO_DIR,
    });
    expect(target.name).toBe(CELESTO);
    expect(target.systems).toEqual([...CELESTO_SYSTEMS]);
    const { remote } = await target.start(job);
    expect(remote).toEqual({ id: "cmp_1" });
    expect(pushed).toEqual(["cmp_1", CELESTO_DIR]);
    expect(script).toContain("echo o > /proc/sysrq-trigger");
    expect(script).not.toContain("poweroff");
    await target.tidy();
    expect([...its.computers.values()].map((c) => c.status)).toEqual(["running"]);
    // The agent stops: the next one follows it on.
    await target.tidy(true);
    expect([...its.computers.values()].map((c) => c.status)).toEqual(["running"]);
    const next: CelestoTarget = new CelestoTarget({
      boxes,
      commits: { bundle: async () => true },
      version: "1",
      dir: CELESTO_DIR,
    });
    next.follow({ ...job, remote: { id: "cmp_1" } });
    await next.tidy();
    expect([...its.computers.values()].map((c) => c.status)).toEqual(["running"]);
    // One that no agent follows is one that was left.
    await new CelestoTarget({
      boxes,
      commits: { bundle: async () => true },
      version: "1",
      dir: CELESTO_DIR,
    }).tidy();
    expect([...its.computers.values()].map((c) => c.status)).not.toContain("running");
  });

  it("makes none for a job that was starting as the agent stopped", async () => {
    const its = celesto();
    let bundled = () => {};
    const bundle = () =>
      new Promise<boolean>((resolve) => {
        bundled = () => resolve(true);
      });
    const target = new CelestoTarget({ boxes: its.boxes, commits: { bundle }, version: "1", dir: CELESTO_DIR });
    const starting = target.start(job);
    await target.tidy(true);
    bundled();
    await expect(starting).rejects.toThrow("the agent is stopping");
    expect(its.asked).toEqual([]);
  });

  it("is made for an agent, in Towerline's folder", () => {
    const made = celestoTarget({
      env: { HOME: dir },
      version: "1",
      mirrors: "/nowhere/mirrors",
      files: "/nowhere/files",
      folder: join(dir, "celesto"),
      key: { variable: "CI_CELESTO_KEY" },
    });
    expect(made.name).toBe(CELESTO);
    expect(made.key).toEqual({ variable: "CI_CELESTO_KEY", set: false });
    expect(made.unavailable()).toBe("not checked yet");
  });
});
