import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { BadChange, changeConfig, Stranded } from "../src/config.ts";
import { type ConfigView, configView } from "../src/configure.ts";
import {
  Access,
  type DashboardSource,
  LOG_TAIL,
  logPart,
  type MachineChanges,
  newKey,
  serve,
  startDashboard,
  TICKET_MS,
  zoneOffset,
} from "../src/dashboard.ts";
import { type MachineView, viewOf } from "../src/machines.ts";
import type { Job, JobState } from "../src/model.ts";
import type { Joining, PushedThere } from "../src/network.ts";
import { type NeedsLabels, ticks } from "../src/pages.ts";
import { paths } from "../src/paths.ts";
import type { PushedJob } from "../src/pushed.ts";
import type { KeysHere, KeyView } from "../src/savedkeys.ts";
import { LOG_GONE, lsView } from "../src/views.ts";
import { back, cloudInfo, coming, history, historyAt, info, lsAt, passed, pushed, routed } from "./fixtures/jobs.ts";

const KEY = "ab".repeat(32);
const PORT = 4321;
const ACCESS = new Access(KEY);
let dir: string;
let logs: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-dash-"));
  logs = join(dir, "logs");
  mkdirSync(logs);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A source of these jobs, as the agent gives them. */
function source(jobs: readonly Job[] = history): DashboardSource {
  const live = (...states: JobState[]) => jobs.filter((job) => states.includes(job.state));
  return {
    settings: () => {
      throw new Error("no settings here");
    },
    configure: () => {
      throw new Error("no settings here");
    },
    machines: () => ({ schema: 1, machines: [] }),
    queue: {
      get: (id) => jobs.find((job) => job.id === id),
      list: live,
      history: (since) => jobs.filter((job) => job.endedAt === null || job.endedAt >= since),
    },
    ls: (now) => lsView(info, live("queued", "running"), {}, now),
    logs,
    now: () => historyAt,
    timeZone: "UTC",
  };
}

/** Whether a job runs or waits. */
const live = (job: Job) => job.state === "queued" || job.state === "running";

/** A request to the dashboard, as the browser sends it: to its address, with its key. */
function ask(path: string, init: RequestInit & { host?: string; key?: string | null } = {}) {
  const { host = `127.0.0.1:${PORT}`, key = KEY, ...rest } = init;
  const headers = new Headers(rest.headers);
  headers.set("host", host);
  if (key !== null) headers.set("authorization", `Bearer ${key}`);
  return new Request(`http://127.0.0.1:${PORT}${path}`, { ...rest, headers });
}

describe("the dashboard's server", () => {
  it("shows the user's machines as one target, each with the slots it said", async () => {
    const [job] = history as [Job];
    const on = { id: "jphone", target: "machine", remote: { id: "phone" }, startedAt: historyAt - 60_000 };
    const there: Job = { ...job, ...on, state: "running", endedAt: null };
    const phone = viewOf(
      "phone",
      { router: false, runner: true },
      { connected: true, seenAt: 0 },
      { version: "1.0.0", system: "linux", arch: "arm64", slots: 3, used: 1 },
    );
    const of = { ...source([there]), machines: () => ({ schema: 1 as const, machines: [phone] }) };
    const at = async (path: string) => (await serve(ask(path), of, ACCESS, PORT)).text();
    expect(await at("/api/runs")).toContain("<h3>Local<span>this machine 0 of 2 slots, phone 1 of 3</span></h3>");
    expect(await at("/api/queue?since=1h")).toContain('<span class="sub">phone, 3 lanes</span>');
  });

  it("shows what the standby did on the runs' page, of the runs asked for", async () => {
    const jobs = [...back.jobs, ...history];
    const of = { ...source(jobs), back: () => back };
    const at = async (query: string) => (await serve(ask(`/api/runs?${query}`), of, ACCESS, PORT)).text();
    expect(await at("")).toContain("While this machine was away <span>5 h 12 min, 7 jobs</span>");
    expect(await at("project=api")).toContain("While this machine was away <span>5 h 12 min, 1 job</span>");
    expect(await at("project=nope")).not.toContain("While this machine was away");
    // A name or a project that only they have, as they ended long ago, is one to choose too.
    const old = back.jobs.map((job) => ({ ...job, project: "far", endedAt: historyAt - 50 * 3600_000 }));
    const away = { ...source(), back: () => ({ ...back, jobs: old }) };
    const shown = await (await serve(ask("/api/runs?name=ci/test"), away, ACCESS, PORT)).text();
    expect(shown).toContain('<option value="far">');
    expect(shown).toContain("1 job</span>");
    expect(await (await serve(ask("/api/runs"), source(jobs), ACCESS, PORT)).text()).not.toContain("was away");
  });

  it("listens on 127.0.0.1 only, and gives its address with its key after #", async () => {
    const dashboard = startDashboard(source(), { access: ACCESS });
    try {
      expect(dashboard.url()).toBe(`http://127.0.0.1:${dashboard.port}/#key=${KEY}`);
      expect(dashboard.open()).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${dashboard.port}/#ticket=[0-9a-f]{64}$`));
      // At one of its pages, and never with anything else that is asked for.
      expect(dashboard.url("router")).toEndWith(`/#key=${KEY}&page=router`);
      expect(dashboard.open("router")).toMatch(/#ticket=[0-9a-f]{64}&page=router$/);
      // What it was called until 0.33.0.
      expect(dashboard.url("machines")).toBe(dashboard.url("router"));
      expect(dashboard.url("x&key=1")).toEndWith(`/#key=${KEY}`);
      const res = await fetch(`http://127.0.0.1:${dashboard.port}/api/runs`, {
        headers: { authorization: `Bearer ${KEY}` },
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("<h2>Now</h2>");
      // Not on another address of this machine: its IPv6 loopback, nor any address of its network.
      await expect(fetch(`http://[::1]:${dashboard.port}/`)).rejects.toThrow();
      const others = Object.values(networkInterfaces())
        .flat()
        .filter((a) => a !== undefined && a.family === "IPv4" && !a.internal);
      for (const other of others) {
        await expect(fetch(`http://${other?.address}:${dashboard.port}/`)).rejects.toThrow();
      }
    } finally {
      await dashboard.stop();
    }
    expect(newKey()).toMatch(/^[0-9a-f]{64}$/);
    expect(newKey()).not.toBe(newKey());
  });

  it("says it failed when a page can't be made", async () => {
    const broken: DashboardSource = {
      ...source(),
      ls: () => {
        throw new Error("no");
      },
    };
    const dashboard = startDashboard(broken, { access: ACCESS });
    try {
      const res = await fetch(`http://127.0.0.1:${dashboard.port}/api/runs`, {
        headers: { authorization: `Bearer ${KEY}` },
      });
      expect([res.status, await res.text()]).toEqual([500, "the dashboard failed"]);
    } finally {
      await dashboard.stop();
    }
  });

  it("gives its key for a ticket, once, for a minute", async () => {
    let now = 0;
    const access = new Access(KEY, () => now);
    const claim = (ticket: string) =>
      serve(ask("/api/key", { key: null, headers: { authorization: `Ticket ${ticket}` } }), source(), access, PORT);
    const ticket = access.ticket();
    const first = await claim(ticket);
    expect([first.status, await first.text()]).toEqual([200, KEY]);
    // Given again: someone else had it too. The key is replaced, and the old one opens nothing.
    const again = await claim(ticket);
    expect(again.status).toBe(401);
    expect(await again.text()).toContain("towerline dashboard");
    expect(access.key).toMatch(/^[0-9a-f]{64}$/);
    expect(access.key).not.toBe(KEY);
    expect((await serve(ask("/api/runs"), source(), access, PORT)).status).toBe(401);
    const fresh = access.ticket();
    expect(await (await claim(fresh)).text()).toBe(access.key);
    // An old one is good no more, and is forgotten when the next is made.
    const old = access.ticket();
    now = TICKET_MS + 1;
    expect((await claim(old)).status).toBe(401);
    access.ticket();
    expect((await claim("ab")).status).toBe(401);
    expect((await serve(ask("/api/key", { key: null }), source(), access, PORT)).status).toBe(401);
    // The key itself gives no key.
    expect((await serve(ask("/api/key"), source(), access, PORT)).status).toBe(401);
  });

  it("answers only for its own address: another name for it is refused", async () => {
    expect((await serve(ask("/", { host: "evil.example" }), source(), ACCESS, PORT)).status).toBe(403);
    expect((await serve(ask("/", { host: `127.0.0.1:${PORT + 1}` }), source(), ACCESS, PORT)).status).toBe(403);
    expect((await serve(ask("/", { host: `localhost:${PORT}` }), source(), ACCESS, PORT)).status).toBe(200);
  });

  it("only reads, but for its settings, its machines, its keys and a job run again", async () => {
    const res = await serve(ask("/api/runs", { method: "POST" }), source(), ACCESS, PORT);
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET");
    // A change to the machines, a key, or a job run again, is never a page, nor a GET that a link could make.
    for (const path of ["/api/machines/add", "/api/keys/boat", "/api/runs/jmxm7f00000000000/again"]) {
      for (const method of ["GET", "PUT"]) {
        const change = await serve(ask(path, { method }), source(), ACCESS, PORT);
        expect([change.status, change.headers.get("allow")]).toEqual([405, "POST"]);
      }
    }
    const put = await serve(ask("/api/settings", { method: "PUT" }), source(), ACCESS, PORT);
    expect([put.status, put.headers.get("allow")]).toEqual([405, "GET, POST"]);
  });

  describe("its settings", () => {
    const at = `http://127.0.0.1:${PORT}`;
    /** A source whose settings are a real `config.json`, for an agent with one slot. */
    const settings = (): DashboardSource => ({
      ...source(),
      settings: () => ({ config: configView(paths(dir), info), targets: [] }),
      configure: (change) => {
        changeConfig(paths(dir), change).write();
        return configView(paths(dir), info);
      },
    });
    const post = (body: string, init: Parameters<typeof ask>[1] = {}) =>
      serve(ask("/api/settings", { method: "POST", body, headers: { origin: at }, ...init }), settings(), ACCESS, PORT);

    it("are a page, and are changed with its key, answering with the page as it is then", async () => {
      const before = await (await serve(ask("/api/settings"), settings(), ACCESS, PORT)).text();
      expect(before).toContain('name="slots" value="1"');
      const res = await post('{"slots": 3}');
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('name="slots" value="3"');
      expect(JSON.parse(readFileSync(paths(dir).config, "utf8"))).toEqual({ slots: 3 });
    });

    it("aren't changed without the key, nor from another site's page, nor by one that says no origin", async () => {
      expect((await post('{"slots": 3}', { key: null })).status).toBe(401);
      for (const origin of ["https://evil.example", `http://localhost:${PORT}`, "null"]) {
        expect((await post('{"slots": 3}', { headers: { origin } })).status).toBe(403);
      }
      expect((await post('{"slots": 3}', { headers: {} })).status).toBe(403);
      expect((await post('{"slots": 3}', { host: "evil.example" })).status).toBe(403);
      expect(existsSync(paths(dir).config)).toBe(false);
    });

    it("say why a change isn't made, and that the file is wrong", async () => {
      const said = async (res: Response) => [res.status, await res.text()] as const;
      expect(await said(await post("{"))).toEqual([400, "a change is JSON"]);
      expect((await said(await post('{"slots": -1}')))[1]).toContain("`slots` is a whole number, 0 or more");
      const waits: DashboardSource = {
        ...settings(),
        configure: () => {
          throw new Stranded("a job waits");
        },
      };
      const request = ask("/api/settings", { method: "POST", body: "{}", headers: { origin: at } });
      expect(await said(await serve(request, waits, ACCESS, PORT))).toEqual([409, "a job waits"]);
      writeFileSync(paths(dir).config, '{"slot": 2}');
      expect((await post('{"slots": 3}')).status).toBe(500);
      const page = await (await serve(ask("/api/settings"), settings(), ACCESS, PORT)).text();
      expect(page).toContain("a setting Towerline doesn&#39;t know: <code>slot</code>");
      expect(page).not.toContain("<form");
    });
  });

  describe("its clouds' keys", () => {
    const at = `http://127.0.0.1:${PORT}`;
    const SECRET = "bk_live_0123456789abcdef7f3a";
    let calls: unknown[][];
    let wrong: string | undefined;
    const saved: KeyView = {
      name: "boat",
      variable: "CI_BOAT_KEY",
      set: false,
      saved: { at: 1, ends: "7f3a" },
      on: true,
    };
    const keys = (): KeysHere => {
      const says = async <T>(value: T, ...call: unknown[]) => {
        calls.push(call);
        if (wrong !== undefined) throw new Error(wrong);
        return value;
      };
      return {
        view: () => ({ schema: 1, kept: "file", keys: [saved] }),
        set: (name, key, signal) => says(saved, "set", name, key, signal?.aborted),
        test: (name) => says({ why: null }, "test", name),
        remove: (name) => says(saved, "remove", name),
      };
    };
    const post = async (
      path: string,
      body = "",
      init: Parameters<typeof ask>[1] = {},
      its = { ...source(), keys: keys() },
    ) => {
      const asked = ask(`/api/keys/${path}`, { method: "POST", body, headers: { origin: at }, ...init });
      const res = await serve(asked, its, ACCESS, PORT);
      const said = await res.text();
      expect(said).not.toContain(SECRET);
      return [res.status, said] as const;
    };
    beforeEach(() => {
      calls = [];
      wrong = undefined;
    });

    it("are changed with its key, from its own page alone", async () => {
      const body = JSON.stringify({ key: SECRET });
      for (const path of ["boat", "boat/test", "boat/remove"]) {
        expect((await post(path, body, { key: null }))[0]).toBe(401);
        for (const origin of ["https://evil.example", `http://localhost:${PORT}`, "null"])
          expect((await post(path, body, { headers: { origin } }))[0]).toBe(403);
        expect((await post(path, body, { headers: {} }))[0]).toBe(403);
        expect((await post(path, body, { host: "evil.example" }))[0]).toBe(403);
        // One whose agent keeps none.
        expect((await post(path, body, {}, source() as never))[0]).toBe(404);
      }
      // GitHub's isn't one, nor any other name.
      for (const path of ["github", "boat/set", "__proto__", "Boat", "boat/"])
        expect((await post(path, body))[0]).toBe(405);
      expect(calls).toEqual([]);
    });

    it("are saved, tried and removed, and say why not, with nothing of one in any answer", async () => {
      expect(await post("boat", JSON.stringify({ key: SECRET }))).toEqual([200, "{}"]);
      expect(await post("boat/test")).toEqual([200, '{"why":null}']);
      expect(await post("boat/remove")).toEqual([200, "{}"]);
      // For as long as the page that asked is there.
      expect(calls).toEqual([
        ["set", "boat", SECRET, false],
        ["test", "boat"],
        ["remove", "boat"],
      ]);
      wrong = "Boat refused this key";
      for (const path of ["boat", "boat/test", "boat/remove"])
        expect(await post(path, JSON.stringify({ key: SECRET }))).toEqual([409, "Boat refused this key"]);
      calls = [];
      // What isn't a key is asked of no one, and never repeated: not by a parser either.
      for (const body of ["", "null", "[]", `{"key": "${SECRET}`, SECRET, JSON.stringify({ key: 7 })])
        expect(await post("boat", body)).toEqual([400, "the key is a text"]);
      const [status, why] = await post("boat", JSON.stringify({ key: `${SECRET} x` }));
      expect([status, why]).toEqual([
        400,
        "that isn't a key: one has no space, and only plain letters, digits and signs",
      ]);
      expect(calls).toEqual([]);
    });

    it("are edited under their cloud, where the agent keeps them", async () => {
      const settings = {
        targets: { value: ["boat"], set: true, running: null },
        targetsOver: null,
        most: {},
        size: {},
      };
      const its = {
        ...source(),
        settings: () => ({ config: settings, targets: [{ name: "boat" }], network: {} }) as never,
      };
      const page = async (
        query: string,
        of: DashboardSource = { ...its, keys: keys(), changeCloud: async () => ({}) },
      ) => (await serve(ask(`/api/router?${query}`), of, ACCESS, PORT)).text();
      expect(await page("cloud=boat")).toContain('<form data-part="clouds" data-cloud="boat" data-from="boat  1">');
      expect(await page("cloud=boat&do=replace")).toContain('<input id="cloud-key" name="key"');
      expect(await page("cloud=boat&do=remove")).toContain("Remove the Boat key that ends in 7f3a?");
      for (const query of ["", "cloud=nobody", "do=remove"])
        expect(await page(query)).toContain('<div data-part="clouds">');
      expect(await page("")).toContain('href="#/router?cloud=boat" aria-label="Edit Boat">Edit</a>');
      expect(await page("cloud=boat", its)).not.toContain("Edit");
      expect(calls).toEqual([]);
    });
  });

  describe("its clouds", () => {
    const at = `http://127.0.0.1:${PORT}`;
    let calls: unknown[][];
    let wrong: Error | undefined;
    const failing = (error: Error) => {
      wrong = error;
      return error.message;
    };
    const its = (): DashboardSource => ({
      ...source(),
      settings: () => ({ config: {}, targets: [{ name: "boat", unavailable: "no key" }, { name: "github" }] }) as never,
      changeCloud: async (...call) => {
        calls.push(call);
        if (wrong !== undefined) throw wrong;
        return call[1].on === false ? { waiting: [{ id: "j1", project: "web", name: "e2e" }] } : {};
      },
    });
    const post = async (name: string, body: unknown, init: Parameters<typeof ask>[1] = {}, of = its()) => {
      const text = typeof body === "string" ? body : JSON.stringify(body);
      const asked = ask(`/api/clouds/${name}`, { method: "POST", body: text, headers: { origin: at }, ...init });
      const res = await serve(asked, of, ACCESS, PORT);
      return [res.status, await res.text()];
    };
    beforeEach(() => {
      calls = [];
      wrong = undefined;
    });

    it("are changed with its key, from its own page alone", async () => {
      expect((await post("boat", { on: true }, { key: null }))[0]).toBe(401);
      for (const origin of ["https://evil.example", `http://localhost:${PORT}`, "null"])
        expect((await post("boat", { on: true }, { headers: { origin } }))[0]).toBe(403);
      expect((await post("boat", { on: true }, { headers: {} }))[0]).toBe(403);
      expect((await post("boat", { on: true }, {}, source()))[0]).toBe(404);
      for (const name of ["local", "mars", "__proto__", "boat/", "Boat"]) expect((await post(name, {}))[0]).toBe(405);
      expect((await serve(ask("/api/clouds/boat"), its(), ACCESS, PORT)).status).toBe(405);
      expect(calls).toEqual([]);
    });

    it("are turned on and off, limited and sized: each says whether it can run jobs, and what waits for nothing", async () => {
      expect(await post("boat", { on: true })).toEqual([200, '{"why":"no key","waiting":[]}']);
      expect(await post("github", { on: false, end: true })).toEqual([
        200,
        '{"why":null,"waiting":[{"id":"j1","project":"web","name":"e2e"}]}',
      ]);
      await post("instabox", { most: 5, size: "8x16", other: 1 });
      await post("instabox", { most: null, size: null });
      expect(calls).toEqual([
        ["boat", { on: true }],
        ["github", { on: false, end: true }],
        ["instabox", { most: 5, size: "8x16" }],
        ["instabox", { most: null, size: null }],
      ]);
      calls = [];
      for (const [body, why] of [
        ["{", "a change is JSON"],
        [{ on: "yes" }, "`on` and `end` are true or false"],
        [{ on: false, end: 1 }, "`on` and `end` are true or false"],
        ...[0, 1001, 1.5, "2", []].map((most) => [
          { most },
          "how many run at once at most is a whole number, 1 to 1000",
        ]),
        [{ size: "big" }, "a size is its processors and its GB, such as `4x8`"],
      ] as [unknown, string][])
        expect(await post("boat", body)).toEqual([400, why]);
      expect(calls).toEqual([]);
      const no = failing(new BadChange("its plan has no box of 32 processors, 64 GB: it has 4x8"));
      expect(await post("instabox", { size: "32x64" })).toEqual([400, no]);
      const full = failing(new Error("can't write `config.json`: ENOSPC"));
      expect(await post("boat", { on: true })).toEqual([500, full]);
    });
  });

  describe("its machines", () => {
    const at = `http://127.0.0.1:${PORT}`;
    const ID = "0b0c4e2a-8d3c-4c1e-9d7a-2f1e3d4c5b6a";
    let calls: unknown[][];
    let joining: Joining;
    let needing: NeedsLabels[];
    let runs = 0;
    const changes = (): MachineChanges => ({
      add: async (...args: unknown[]) => {
        calls.push(["add", ...args]);
        return { code: "tl_x", until: 1, id: ID, projects: null };
      },
      joining: (id) => {
        calls.push(["joining", id]);
        return joining;
      },
      typed: (id, n, number) => {
        calls.push(["typed", id, n, number]);
        return number === null ? undefined : number === "123456";
      },
      edit: async (name, change) => {
        calls.push(["edit", name, change]);
        if (name === "nas") throw new Error(`no machine is called \`${name}\``);
        return { waiting: change.labels?.length === 0 ? [{ id: "j1", project: "web", name: "ui" }] : [] };
      },
      pause: async (name, paused, end) => {
        calls.push(["pause", name, paused, end]);
        if (name === "nas") throw new Error(`no machine is called \`${name}\``);
        return { waiting: paused ? [{ id: "j2", project: "web", name: "e2e" }] : [] };
      },
      remove: (name) => {
        calls.push(["remove", name]);
        return name === "phone";
      },
      repositories: () => ["https://git.example.com/ana/notes", "git@github.com:Acme/web.git"],
      limitAdding: (id, only) => {
        calls.push(["limitAdding", id, only]);
      },
      needing: (name) => {
        calls.push(["needing", name]);
        return needing;
      },
      // What it was called as they started is another's to know.
      runningOn: () => runs,
      pauseStandby: async (paused) => {
        calls.push(["pauseStandby", paused]);
        if (!paused) throw new Error("no standby is set up from this machine");
      },
      lendPushes: async (on, works) => {
        calls.push(["lendPushes", on, works]);
        if (on && !works) throw new Error("the standby isn't ready yet: it is being prepared");
      },
    });
    const sample = JSON.parse(readFileSync(join(import.meta.dir, "..", "docs", "samples", "machines.json"), "utf8"));
    const of = (): DashboardSource => ({ ...source(), machines: () => sample, changeMachines: changes() });
    const post = (path: string, body: string, init: Parameters<typeof ask>[1] = {}) =>
      serve(
        ask(`/api/machines/${path}`, { method: "POST", body, headers: { origin: at }, ...init }),
        of(),
        ACCESS,
        PORT,
      );
    const said = async (res: Response) => [res.status, await res.text()] as const;
    beforeEach(() => {
      calls = [];
      needing = [];
      joining = { name: null, open: true, until: historyAt + 600_000, byName: "mac" };
    });

    it("are changed with its key, from its own page alone, and never given the permission to push", async () => {
      expect(await said(await post("add", '{"mayPush": true, "name": "x"}'))).toEqual([
        200,
        JSON.stringify({ code: "tl_x", until: 1, id: ID, projects: null }),
      ]);
      expect(calls).toEqual([["add"]]);
      for (const path of ["add", "edit", "pause", "remove", "standby", `joins/${ID}`, `joins/${ID}/limit`]) {
        expect((await post(path, "{}", { key: null })).status).toBe(401);
        for (const origin of ["https://evil.example", `http://localhost:${PORT}`, "null"]) {
          expect((await post(path, "{}", { headers: { origin } })).status).toBe(403);
        }
        expect((await post(path, "{}", { headers: {} })).status).toBe(403);
        expect((await post(path, "{}", { host: "evil.example" })).status).toBe(403);
      }
      expect(calls).toHaveLength(1);
      // One whose agent changes none, and a path that is no change.
      const none = ask("/api/machines/add", { method: "POST", body: "{}", headers: { origin: at } });
      expect((await serve(none, source(), ACCESS, PORT)).status).toBe(404);
      for (const path of ["joins/nothing", "limit", "label", "rename"])
        expect((await post(path, "{}")).status).toBe(405);
    });

    it("are removed, and given the number typed, or say why not", async () => {
      expect(await said(await post("remove", '{"name": "phone"}'))).toEqual([200, "{}"]);
      expect(await said(await post("remove", '{"name": "nas"}'))).toEqual([404, "no machine is called `nas`"]);
      expect((await post("remove", "{}")).status).toBe(400);
      const typed = (body: unknown) => post(`joins/${ID}`, JSON.stringify(body)).then(said);
      expect(await typed({ n: 1, number: "123456" })).toEqual([200, '{"right":true}']);
      expect(await typed({ n: 1, number: "1" })).toEqual([200, '{"right":false}']);
      expect(await typed({ n: 1, number: null })).toEqual([200, '{"right":null}']);
      expect((await typed({ n: "1", number: "1" }))[0]).toBe(400);
      expect(await said(await post("add", "{"))).toEqual([400, "a change is JSON"]);
    });

    it("have a standby, which is paused or goes on, and is shown only when one is set up", async () => {
      expect(await said(await post("standby", '{"paused": true}'))).toEqual([200, "{}"]);
      expect(await said(await post("standby", '{"paused": false}'))).toEqual([
        409,
        "no standby is set up from this machine",
      ]);
      expect(await said(await post("standby", '{"lent": false}'))).toEqual([200, "{}"]);
      expect(await said(await post("standby", '{"lent": true}'))).toEqual([
        409,
        "the standby isn't ready yet: it is being prepared",
      ]);
      expect(await said(await post("standby", '{"lent": true, "works": true}'))).toEqual([200, "{}"]);
      for (const body of ['{"paused": "no"}', '{"lent": 1}', "{}", '{"paused": true, "lent": true}'])
        expect(await said(await post("standby", body))).toEqual([400, "one of `paused` and `lent`, true or false"]);
      for (const more of ['"lent": false, "works": true', '"paused": false, "works": true', '"lent": true, "works": 1'])
        expect(await said(await post("standby", `{${more}}`))).toEqual([400, "`works` goes with `lent`, both true"]);
      expect(calls).toEqual([
        ["pauseStandby", true],
        ["pauseStandby", false],
        ["lendPushes", false, false],
        ["lendPushes", true, false],
        ["lendPushes", true, true],
      ]);
      const page = async (more: Partial<DashboardSource>) =>
        (await serve(ask("/api/router"), { ...of(), ...more }, ACCESS, PORT)).text();
      const box = '<input type="checkbox" data-machines="standby"';
      expect(await page({})).not.toContain(box);
      expect(await page({ router: async () => ({ ...routed, standby: null }) })).not.toContain(box);
      expect(await page({ router: async () => routed })).toContain(`${box} checked>`);
      // What it did last, by the clock; and the clouds, or why their settings can't be read.
      expect(await page({ router: async () => routed, back: () => back })).toContain("<dt>Stood in last</dt>");
      const config = { targets: { value: ["instabox"], set: true, running: null }, targetsOver: null } as ConfigView;
      const targets = [{ name: "instabox", room: 12 }];
      expect(await page({ settings: () => ({ config, targets }) })).toContain("<b>Instabox</b></td><td>Ready</td>");
      const settings = () => {
        throw new Error("`config.json` is no JSON");
      };
      expect(await page({ settings })).toContain('<p class="bad"><code>config.json</code> is no JSON.</p>');
    });

    it("are edited, with all that was changed in one request, and never by what is left out", async () => {
      const edit = (body: unknown) => post("edit", JSON.stringify(body)).then(said);
      const all = { to: " pixel ", most: 2, labels: ["chrome", "db"], only: ["https://github.com/acme/web"] };
      expect(await edit({ name: "phone", ...all })).toEqual([200, '{"waiting":[]}']);
      expect(await edit({ name: "phone", most: null, only: null })).toEqual([200, '{"waiting":[]}']);
      expect(await edit({ name: "mac", labels: [], paused: true, mayPush: true })).toEqual([
        200,
        '{"waiting":[{"id":"j1","project":"web","name":"ui"}]}',
      ]);
      expect(await edit({ name: "nas", most: 1 })).toEqual([409, "no machine is called `nas`"]);
      expect(calls).toEqual([
        ["edit", "phone", { name: "pixel", most: 2, labels: ["chrome", "db"], only: ["https://github.com/acme/web"] }],
        ["edit", "phone", { most: null, only: null }],
        ["edit", "mac", { labels: [] }],
        ["edit", "nas", { most: 1 }],
      ]);
      for (const [wrong, why] of [
        [{ name: 1 }, "`name` is a machine's, and `to` what it is called from now"],
        [{ name: "phone", to: null }, "`name` is a machine's, and `to` what it is called from now"],
        [{ name: "phone", most: "2" }, "`most` is a number, or null for all of its slots"],
        [{ name: "phone", labels: "chrome" }, "`labels` is a list of labels (`chrome`)"],
        [{ name: "phone", labels: null }, "`labels` is a list of labels (`chrome`)"],
        [{ name: "phone", only: "a" }, "`only` is a list of repositories, or null for every project"],
        [{ name: "phone", only: [1] }, "`only` is a list of repositories, or null for every project"],
        [{ name: "phone", only: [] }, "tick one project at least, or choose every one"],
      ] as const)
        expect(await edit(wrong)).toEqual([400, why]);
      expect((await edit({ name: "phone", labels: ["Chrome"] }))[1]).toEndWith("not `Chrome`");
      expect(calls).toHaveLength(4);
    });

    it("are paused, with what they run left or ended, and get jobs again", async () => {
      const pause = (body: unknown) => post("pause", JSON.stringify(body)).then(said);
      const waits = '{"waiting":[{"id":"j2","project":"web","name":"e2e"}]}';
      expect(await pause({ name: "phone", paused: true })).toEqual([200, waits]);
      expect(await pause({ name: "phone", paused: true, end: true })).toEqual([200, waits]);
      expect(await pause({ name: "phone", paused: false })).toEqual([200, '{"waiting":[]}']);
      expect(await pause({ name: "nas", paused: true })).toEqual([409, "no machine is called `nas`"]);
      expect(calls).toEqual([
        ["pause", "phone", true, false],
        ["pause", "phone", true, true],
        ["pause", "phone", false, false],
        ["pause", "nas", true, false],
      ]);
      expect(await pause({ paused: true })).toEqual([400, "`name` is a machine's"]);
      for (const wrong of [{}, { paused: "yes" }, { paused: true, end: 1 }])
        expect(await pause({ name: "phone", ...wrong })).toEqual([400, "`paused` and `end` are true or false"]);
      expect(calls).toHaveLength(4);
    });

    it("have what one that is to join may run said, each time", async () => {
      const limit = (body: unknown) => post(`joins/${ID}/limit`, JSON.stringify(body)).then(said);
      expect(await limit({ only: [] })).toEqual([200, "{}"]);
      expect(await limit({ only: null })).toEqual([200, "{}"]);
      expect(calls).toEqual([
        ["limitAdding", ID, []],
        ["limitAdding", ID, null],
      ]);
      for (const wrong of [{}, { only: "a" }, { only: [1] }, { only: { 0: "a" } }]) {
        expect(await limit(wrong)).toEqual([400, "`only` is a list of repositories, or null for every project"]);
      }
      expect(calls).toHaveLength(2);
    });

    it("show the labels of each, written in its row, and which waiting jobs need them", async () => {
      const page = async (query = "", machines = sample, changeMachines: MachineChanges | undefined = changes()) => {
        const its = { ...source(), machines: () => machines, ...(changeMachines && { changeMachines }) };
        return (await serve(ask(`/api/router?${query}`), its, ACCESS, PORT)).text();
      };
      const list = await page();
      expect(list).toContain('<td class="labels">chrome, cloudflare</td>');
      expect(list).toContain('<td class="labels none">-</td>');
      expect(calls).toEqual([]);
      // This machine too: it is asked about as no other's name.
      needing = [
        { project: "web", name: "site/deploy", labels: ["cloudflare"] },
        { project: "web", name: "<ui>", labels: ["chrome", "cloudflare"] },
        { project: "web", name: "site/deploy", labels: ["cloudflare"] },
        { project: "api", name: "docs", labels: ["cloudflare"] },
      ];
      const mac = await page("machine=mac");
      expect(mac).toContain('<form data-part="list" data-machines="edit" data-name="mac"');
      expect(mac).toContain("<legend>Edit mac</legend>");
      expect(mac).toContain('name="labels" class="name wide" value="chrome, cloudflare"');
      expect([...mac.matchAll(/<p class="stays">(.*?)<\/p>/g)].map(([, line]) => line)).toEqual([
        "Without <b>cloudflare</b>, <b>web › site/deploy</b>, <b>api › docs</b>, which wait, could run nowhere.",
        "Without <b>chrome</b> or <b>cloudflare</b>, <b>web › &lt;ui&gt;</b>, which waits, could run nowhere.",
      ]);
      needing = [];
      const phone = await page("machine=phone");
      expect(phone).toContain('<tr class="ask choose" data-key="phone edit"><td colspan="6">');
      expect(phone).toContain('name="labels" class="name wide" value=""');
      expect(phone).not.toContain('class="stays"');
      expect(calls).toEqual([
        ["needing", undefined],
        ["needing", "phone"],
      ]);
      expect(await page("machine=nas")).not.toContain("<form");
      // A runner's page changes nothing, and knows only its own.
      const [first, , last] = sample.machines;
      const router = { ...first, here: false, labels: null };
      const runner = { schema: 1, machines: [router, { ...last, here: true, labels: ["chrome"] }] };
      const there = await page("machine=phone", runner);
      expect(there).not.toContain("<form");
      expect(there).toContain('<td class="labels none">-</td>');
      expect(there).toContain('<td class="labels">chrome</td>');
    });

    it("offer no repository by the path from its folder that its old jobs have", async () => {
      const limited = (m: MachineView) => ({ ...m, projects: ["../web.git", "/src/web.git"] });
      const machines = { ...sample, machines: sample.machines.map(limited) };
      const served = await serve(ask("/api/router?machine=phone"), { ...of(), machines: () => machines }, ACCESS, PORT);
      const page = await served.text();
      expect(page).toContain('value="/src/web.git" checked>');
      expect(page).not.toContain('value="../web.git"');
    });

    it("show what one may run in its panel, chosen from the repositories jobs ran of here", async () => {
      const page = async (query: string, machines = sample) =>
        (await serve(ask(`/api/router?${query}`), { ...of(), machines: () => machines }, ACCESS, PORT)).text();
      const phone = await page("machine=phone");
      expect(phone).toContain('<div role="group" aria-labelledby="machine-may">');
      expect(phone).toContain('value="only" checked>');
      // In the order they ran, each once and ticked or not as it is.
      const boxes = [
        ...phone.matchAll(/name="only" value="([^"]*)"( checked)?> <b>([^<]*)<\/b> <span class="sub">([^<]*)/g),
      ];
      expect(boxes.map(([, repo, is, ...its]) => [repo, is === undefined, ...its])).toEqual([
        ["https://git.example.com/ana/notes", true, "notes", "git.example.com/ana/notes"],
        ["https://github.com/acme/web.git", false, "web", "acme/web"],
      ]);
      expect(phone).not.toContain("it may push");
      expect(await page("machine=old-mac")).toContain("But it may push: what it pushes runs on this machine");
      const [mac, , last] = sample.machines;
      const of2 = (more: object) => ({ schema: 1, machines: [mac, { ...last, ...more }] });
      expect(await page("machine=phone", of2({ projects: null }))).toContain('value="all" checked>');
      expect(await page("", of2({ projects: [] }))).toContain('<td class="may">Nothing yet</td>');
      // This one runs what is queued on it: that isn't chosen.
      expect(await page("machine=mac")).not.toContain("May run</p>");
    });

    it("show the one being added as its add goes, asked for again and again while it waits", async () => {
      const page = async (query: string) => (await serve(ask(`/api/router?${query}`), of(), ACCESS, PORT)).text();
      const waiting = await page(`join=${ID}`);
      expect(calls).toEqual([["joining", ID]]);
      expect(waiting).toContain(`id="join-code" data-id="${ID}"`);
      expect(waiting).toContain("towerline join mac</code>");
      expect(waiting).toContain("for 10 min 0 s more");
      expect(waiting).toContain(">Close</a>");
      expect(waiting).not.toContain("over Tailscale, from anywhere");
      joining = { ...joining, overTailscale: "mac-mini:7434" };
      const both = await page(`join=${ID}`);
      expect(both).toContain("Or, on the same network, with no code:</b> <code>towerline join mac</code>");
      expect(both).toContain(
        "Or, over Tailscale, from anywhere, with no code:</b> <code>towerline join mac-mini:7434</code>",
      );
      // One that listens on Tailscale alone has no name on a network, and one name may be both.
      const { byName: _, ...far } = joining;
      joining = far;
      expect(await page(`join=${ID}`)).not.toContain("on the same network");
      joining = { ...far, byName: "Mac-mini:7434" };
      const one = await page(`join=${ID}`);
      expect(one).toContain("Or, on the same network, or over Tailscale from anywhere, with no code:</b>");
      expect(one.match(/towerline join /g)).toHaveLength(1);
      // What it may run comes first: every project until it is chosen, and as it was.
      expect(waiting.indexOf("What may it run?")).toBeLessThan(waiting.indexOf("join-code"));
      expect(waiting).toContain('value="all" checked>');
      joining = { ...joining, projects: ["https://github.com/acme/web"] };
      const chosen = await page(`join=${ID}`);
      expect(chosen).toContain('value="only" checked>');
      expect(chosen).toContain('value="https://github.com/acme/web" checked>');
      // Not one asked for by another page's address.
      expect(await page("join=../remove")).not.toContain("join-code");
      joining = { name: null, open: false, until: historyAt + 1000 };
      expect(await page(`join=${ID}`)).toContain("No machine may join by name now");
      const asking = {
        n: 2,
        name: "<b>pixel",
        system: "linux",
        arch: "arm64",
        from: "192.0.2.7",
        until: historyAt + 61_000,
      };
      joining = { name: null, open: true, asking: { ...asking, state: "waits" } };
      const asks = await page(`join=${ID}`);
      expect(asks).toContain(`data-machines="number" data-id="${ID}" data-n="2"`);
      expect(asks).toContain("“&lt;b&gt;pixel”");
      expect(asks).toContain("This ends in 1 min 1 s");
      expect(asks).not.toContain("join-code");
      joining = { name: null, open: true, asking: { ...asking, state: "right", number: "546795" } };
      expect(await page(`join=${ID}`)).toContain("✓ 546 795 is its number</p><p>Now say yes on the new machine.");
      joining = { name: null, open: false, taken: true };
      expect(await page(`join=${ID}`)).toContain("It said yes, and is joining.");
      joining = { name: "phone", open: false };
      expect(await page(`join=${ID}`)).toContain("<b>phone joined.</b> Linux arm64, 1 slot. It can take jobs now.");
      joining = { name: "old-mac", open: false };
      expect(await page(`join=${ID}`)).toContain("Its agent isn't connected yet");
      joining = { name: null, open: false };
      expect(await page(`join=${ID}`)).toContain("This code is no longer good");
    });

    it("show one being edited, paused or removed under its row, and only where it can be", async () => {
      const page = async (query: string, from = of()) =>
        (await serve(ask(`/api/router?${query}`), from, ACCESS, PORT)).text();
      const editing = await page("machine=phone");
      expect(editing).toContain('name="name" class="name" value="phone"');
      expect(editing).toContain('name="most" class="name" value="" placeholder="1"');
      const pausing = await page("machine=phone&do=pause");
      expect(pausing).toContain('data-machines="edit" data-name="phone" data-from="phone pause"');
      expect(pausing).toContain("<legend>Pause phone?</legend>");
      expect(pausing).not.toContain('name="end"');
      const removing = await page("machine=old-mac&do=remove");
      expect(removing).toContain("<legend>Remove old-mac?</legend>");
      expect(removing).not.toContain("would be lost");
      runs = 1;
      expect(await page("machine=phone&do=pause")).toContain('name="end">End its job too</button>');
      expect(await page("machine=phone&do=remove")).toContain(" The job it runs now would be lost.");
      runs = 2;
      expect(await page("machine=phone&do=pause")).toContain("Those that run there go on to their end.");
      expect(await page("machine=phone&do=remove")).toContain(" The jobs it runs now would be lost.");
      runs = 0;
      // This machine is edited, never paused or removed; and a name that is none is no form.
      for (const what of ["pause", "remove"]) {
        const own = await page(`machine=mac&do=${what}`);
        expect(own).toContain("<legend>Edit mac</legend>");
        expect(own).not.toContain(` name="${what}"`);
      }
      expect(await page("machine=nas")).not.toContain("<form");
      // One that upgrades itself says to what, also while it still runs a job.
      const [mac, phone] = sample.machines;
      for (const running of [[], [{ project: "web", name: "ci/check" }]]) {
        const upgrade = { to: mac.version, why: null };
        const its = { ...phone, connected: true, paused: false, version: "0.1.0", upgrade, running };
        const said = await page("", { ...of(), machines: () => ({ ...sample, machines: [mac, its] }) });
        expect(said).toMatch(/<td class="is">Upgrading itself[^<]* <span class="sub">to 0\.18\.0<\/span><\/td>/);
      }
      const list = await page("");
      expect(list).toContain('aria-label="Remove phone"');
      expect(list).toContain('aria-label="Pause phone"');
      expect(list).not.toMatch(/aria-label="(Remove|Pause|Resume) mac"/);
      // One that only shows them, and a runner, change nothing.
      const shows = await page("machine=phone&join=" + ID, { ...source(), machines: () => sample });
      expect(shows).not.toContain("<form");
      expect(shows).not.toContain("join-code");
      const runner = {
        ...sample,
        machines: sample.machines.map((m: { here: boolean; role: object }) => ({ ...m, here: false })),
      };
      runner.machines[2] = { ...runner.machines[2], here: true };
      const theirs = await page("", { ...of(), machines: () => runner });
      expect(theirs).not.toContain("data-machines");
      expect(theirs).not.toContain('class="act"');
      expect(theirs).toContain("The router&#39;s own page shows every machine, and changes them.");
    });
  });

  it("serves its page, script and style to anyone at its address, with a strict policy", async () => {
    for (const [path, type] of [
      ["/", "text/html"],
      ["/app.js", "text/javascript"],
      ["/style.css", "text/css"],
      ["/icon.svg", "image/svg+xml"],
      ["/fonts/OFL.txt", "text/plain"],
      ["/fonts/archivo.woff2", "font/woff2"],
      ["/fonts/overpass-mono.woff2", "font/woff2"],
    ] as const) {
      const res = await serve(ask(path, { key: null }), source(), ACCESS, PORT);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toStartWith(type);
      expect(res.headers.get("content-security-policy")).toContain("script-src 'self'");
      expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    }
    // The fonts as they are, byte for byte: woff2 files start so.
    const font = await (await serve(ask("/fonts/archivo.woff2", { key: null }), source(), ACCESS, PORT)).bytes();
    expect(Buffer.from(font.subarray(0, 4)).toString()).toBe("wOF2");
    expect(await (await serve(ask("/", { key: null }), source(), ACCESS, PORT)).text()).toContain('src="/app.js"');
    expect((await serve(ask("/nothing"), source(), ACCESS, PORT)).status).toBe(404);
    expect((await serve(ask("/api/nothing"), source(), ACCESS, PORT)).status).toBe(404);
  });

  it("gives what the agent keeps only with its key", async () => {
    for (const key of [null, "", "ab".repeat(31), "cd".repeat(32), "not hex"]) {
      const res = await serve(ask("/api/runs", { key }), source(), ACCESS, PORT);
      expect(res.status).toBe(401);
      expect(await res.text()).toContain("towerline dashboard");
    }
  });

  const at = (path: string, jobs: readonly Job[] = history) =>
    serve(ask(path), source(jobs), ACCESS, PORT).then((res) => res.text());

  it("gives the runs page, with the filters asked for", async () => {
    const all = await at("/api/runs");
    expect(all).toContain("web › e2e");
    expect(all).toContain("api › unit");
    expect(all).toContain(">All <b>5</b></a>");
    const some = await at("/api/runs?project=web&state=failed&since=24h&name=e2e");
    expect(some).toContain('<option value="web" selected>web</option>');
    expect(some).toContain('state=failed&amp;since=24h" aria-current="true">Failed <b>1</b></a>');
    expect(some).toContain('aria-current="true">24 hours</a>');
    expect(some).toContain('<input type="hidden" name="state" value="failed">');
    expect(some).not.toContain("passed</span></td>");
    // One job's runs: their times, whatever the state shown.
    expect(some).toContain("1 job in 1 push. web › e2e, 3 passed: half under 2 min 10 s");
    // A stretch or state it doesn't know is the default.
    const odd = await at("/api/runs?since=2w&state=done");
    expect(odd).toContain('<a href="#/?since=7d" aria-current="true">7 days</a>');
    expect(odd).toContain('<a href="#/?since=7d" aria-current="true">All <b>5</b></a>');
    // Several states, with commas: those it knows, each once.
    const ended = await at("/api/runs?state=passed,failed,done,passed");
    expect(ended).toContain('aria-current="true">Passed or failed <b>4</b></a>');
    expect(ended).toContain('<span class="st failed">failed, exit 1</span>');
    expect(ended).toContain("passed</span></td>");
    expect(all).toContain("replaced</span></td>");
    expect(ended).not.toContain("replaced</span></td>");
  });

  it("filters what runs and waits with what ended: by branch, pull request and a part of a job's name", async () => {
    const pull = await at("/api/runs?pr=%2312");
    // The one that runs, and the one that failed; not main's, nor api's replaced one, which has none.
    expect(pull).toContain("#/runs/jmxm8fcg7613925b0");
    expect(pull).toContain("#/runs/jmxm7f00000000000");
    expect(pull).toContain(">All <b>1</b></a>");
    expect(pull).not.toContain("#/runs/jmxm8fcot0cce706e");
    const branch = await at("/api/runs?branch=login&name=2e");
    expect(branch).toContain(">All <b>1</b></a>");
    expect(branch).toContain('value="login"');
    expect(await at("/api/runs?branch=%20%20")).toContain(">All <b>5</b></a>");
    expect(await at("/api/runs?branch=nope")).toContain("Nothing that matches runs or waits.");
  });

  it("keeps the project asked for among those to choose, though it has no job in the stretch", async () => {
    expect(await at("/api/runs?project=old&since=24h")).toContain('<option value="old" selected>old</option>');
  });

  it("compares one job's times with that job's alone before", async () => {
    const HOUR = 3600_000;
    const runs = (name: string, hoursAgo: number, ms: number) =>
      Array.from({ length: 5 }, (_, i) => {
        const endedAt = historyAt - hoursAgo * HOUR - i * 1000;
        return {
          ...passed,
          id: `j${name}${hoursAgo}${i}`,
          name,
          createdAt: endedAt - ms,
          startedAt: endedAt - ms,
          endedAt,
        };
      }) as Job[];
    // e2e twice as slow as the day before; unit, which didn't run today, was as slow then as e2e is now.
    const jobs = [
      ...runs("e2e", 30, 60_000),
      ...runs("unit", 31, 120_000),
      ...runs("unit", 32, 120_000),
      ...runs("e2e", 2, 120_000),
    ];
    expect(await at("/api/runs?since=24h", jobs)).toContain("Half of them 100% slower than before");
  });

  it("knows a run's pull request from another run of its push", async () => {
    const pr = { number: 79, url: "https://x.test/79" };
    const { pr: _, ...bare } = passed;
    const jobs = [
      { ...bare, id: "jfirst", name: "lint" },
      { ...passed, id: "jlater", pr },
    ] as Job[];
    expect(await at("/api/runs?pr=79", jobs)).toContain("#/runs/jfirst");
    expect(await at("/api/runs/jfirst", jobs)).toContain(
      '<a href="https://x.test/79" rel="noreferrer">Open #79 on x.test</a>',
    );
  });

  it("lists whole pushes, 200 jobs of them at most, and says when it leaves older ones out", async () => {
    // 80 pushes of 3 jobs, then one of 300: what a push says of its jobs is true of them all.
    const pushes = (n: number, jobs: number) =>
      Array.from({ length: n * jobs }, (_, i) => ({
        ...passed,
        id: `j${n}-${i}`,
        commit: `c${n}-${Math.floor(i / jobs)}`,
        endedAt: historyAt - i * 1000,
      })) as Job[];
    const page = await at("/api/runs", pushes(80, 3));
    expect(page).toContain("The newest 198 of 240 jobs, in 66 pushes: filter to see older ones.");
    expect(page.match(/3 passed<\/span>/g)).toHaveLength(66);
    // One of more alone (the same commit run again and again): its newest.
    const one = await at("/api/runs", pushes(1, 300));
    expect(one).toContain("The newest 200 of 300 jobs, in 1 push: filter to see older ones.");
    expect(one.match(/<tr><td>/g)).toHaveLength(200);
  });

  it("says a day with a time that isn't today's", async () => {
    const page = await at("/api/runs", [
      { ...passed, id: "jtoday", endedAt: historyAt - 1000 },
      { ...passed, id: "jbefore", endedAt: historyAt - 48 * 3600_000 },
    ] as Job[]);
    expect(page).toMatch(/<td class="n wide">\d\d:\d\d<\/td>/);
    expect(page).toMatch(/<td class="n wide">\d+ [A-Z][a-z]{2}, \d\d:\d\d<\/td>/);
  });

  it("gives a run's page: what it is, its estimate, its lock wait, and what ran meanwhile", async () => {
    const page = await (await serve(ask("/api/runs/jmxm7f00000000000"), source(), ACCESS, PORT)).text();
    expect(page).toContain(">web › e2e</h1>");
    expect(page).toContain('<span class="st failed">failed, exit 1</span>');
    // Its usual time, though it ended.
    expect(page).toContain("usually 2 min 10 s");
    const waiting = await (await serve(ask("/api/runs/jmxm8fd1a2b3c4d5e"), source(), ACCESS, PORT)).text();
    expect(waiting).toContain('<a class="job" href="#/runs/jmxm8fcg7613925b0">web › e2e</a>');
    expect(waiting).toContain("waits for the lock port:8787, held by web › e2e</span>");
    // What the queue says it waits for, not what its page would work out: here, no lock.
    const said = { ...source(), ls: (now: number) => lsView(info, history.filter(live), { waits: {} }, now) };
    const other = await (await serve(ask("/api/runs/jmxm8fd1a2b3c4d5e"), said, ACCESS, PORT)).text();
    expect(other).not.toContain("waits for the lock");
    // One that only a machine that is away could run.
    const away = { jmxm8fd1a2b3c4d5e: ["macbook-pro"] };
    const waits = { ...source(), ls: (now: number) => lsView(info, history.filter(live), { waits: {}, away }, now) };
    expect(await (await serve(ask("/api/runs/jmxm8fd1a2b3c4d5e"), waits, ACCESS, PORT)).text()).toContain(
      '<b>Still waiting</b><span class="quiet">waits for macbook-pro, which is away',
    );
    const missing = await serve(ask("/api/runs/jnothere"), source(), ACCESS, PORT);
    expect(await missing.text()).toContain("No such run");
    // An escape that isn't one names no run.
    const odd = await serve(ask("/api/runs/j%E0%A4%A"), source(), ACCESS, PORT);
    expect([odd.status, await odd.text()]).toEqual([200, expect.stringContaining("No such run")]);
    expect((await serve(ask("/api/runs/j%E0%A4%A/log"), source(), ACCESS, PORT)).status).toBe(404);
  });

  it("gives a run's page with its usual time and start, when the queue says them", async () => {
    const queued = history.find((job) => job.id === "jmxm8fcot0cce706e") as Job;
    const withUsual: DashboardSource = {
      ...source(),
      ls: (now) =>
        lsView(
          info,
          history.filter((j) => j.state === "queued" || j.state === "running"),
          {
            usual: { jmxm8fcg7613925b0: 130_000, [queued.id]: 60_000 },
          },
          now,
        ),
    };
    const page = await (await serve(ask(`/api/runs/${queued.id}`), withUsual, ACCESS, PORT)).text();
    expect(page).toContain("<dt>Usual time</dt><dd>1 min 0 s</dd>");
    expect(page).toMatch(/waits for a slot on Local, starts in about \d+ /);
  });
});

describe("a job run again from its page", () => {
  const FAILED = "jmxm7f00000000000";
  const failed = history.find((job) => job.id === FAILED) as Job;
  /** The dashboard of these jobs, and the ids it had run again: each is then in the queue, as `then` says. */
  const dashboard = (jobs: readonly Job[] = history, then: (id: string) => Job[] = () => []) => {
    const asked: string[] = [];
    let now = jobs;
    const of = (): DashboardSource => ({
      ...source(now),
      again: async (id) => {
        asked.push(id);
        now = [...now, ...then(id)];
      },
    });
    // The queue is asked as it is at each request, as an agent's.
    const its: DashboardSource = {
      ...of(),
      ls: (at) => of().ls(at),
      queue: { ...source().queue, get: (id) => of().queue.get(id), history: (since) => of().queue.history(since) },
    };
    const page = async (id: string) => (await serve(ask(`/api/runs/${id}`), its, ACCESS, PORT)).text();
    const click = async (id: string, init: Parameters<typeof ask>[1] = {}) => {
      const headers = { origin: `http://127.0.0.1:${PORT}` };
      const res = await serve(ask(`/api/runs/${id}/again`, { method: "POST", headers, ...init }), its, ACCESS, PORT);
      return [res.status, await res.text()] as const;
    };
    return { asked, page, click, its };
  };

  it("is, for the same commit, and its page then says how the new run goes", async () => {
    const { endedAt: _, exitCode: _e, ...ran } = failed;
    const anew: Job = {
      ...ran,
      ...{ id: "jagain", state: "queued", target: null, startedAt: null, endedAt: null, exitCode: null },
      createdAt: historyAt - 5_000,
    };
    const { asked, page, click } = dashboard(history, () => [anew]);
    expect(await page(FAILED)).toContain('<button type="button" data-again>Run again on Local</button>');
    const [status, after] = await click(FAILED);
    expect([status, asked]).toEqual([200, [FAILED]]);
    expect(after).toContain('It runs again: <a class="job" href="#/runs/jagain">jagain</a>, 3rd in line for Local.');
    expect(after).not.toContain("data-again");
    expect(await page(FAILED)).toContain("It runs again: ");
    // One that passed has nothing to press.
    expect(await page("jmxm7a200000000000")).not.toContain('class="again"');
  });

  it("says how its newer run went, or that one is to come: of the same job, commit and repository", async () => {
    const newer = { ...failed, id: "jnewer", state: "passed" as const, exitCode: 0, createdAt: failed.createdAt + 1 };
    const again = async (jobs: Job[]) =>
      /<div class="again">(.*?)<\/div>/.exec(await dashboard(jobs).page(FAILED))?.[1];
    const link = '<a class="job" href="#/runs/jnewer">jnewer</a>';
    expect(await again([failed, newer])).toBe(`<p tabindex="-1">It ran again: ${link}, passed 2 h ago.</p>`);
    const running = {
      ...newer,
      state: "running" as const,
      startedAt: historyAt - 9_000,
      endedAt: null,
      target: "local",
    };
    expect(await again([failed, running])).toBe(
      `<p tabindex="-1">It runs again: ${link}, running on this machine for 9 s.</p>`,
    );
    const tiny = {
      ...running,
      state: "queued" as const,
      target: null,
      startedAt: null,
      weight: 0,
      createdAt: historyAt,
    };
    expect(await again([failed, tiny])).toBe(`<p tabindex="-1">It runs again: ${link}, waiting for 0 s.</p>`);
    for (const other of [{ commit: "other" }, { name: "unit" }, { project: "api" }, { repo: "https://x.test/a.git" }]) {
      expect(await again([failed, { ...newer, ...other }])).toContain("data-again");
    }
    // Nor is it run again by a run of a working tree with changes at its commit.
    expect(await again([failed, { ...newer, dirty: true }])).toContain("data-again");
    // The run it was in is still to queue it again.
    const its = { ...dashboard([failed]).its };
    const run = { project: "web", commit: failed.commit as string, jobs: [] };
    const toCome = (after: { name: string; jobs: string[] }[]) => ({
      ...its,
      ls: (now: number) =>
        lsView(info, [], { coming: [{ ...run, jobs: [{ name: "e2e", targets: ["local"], after }] }] }, now),
    });
    const said = async (of: DashboardSource) => (await serve(ask(`/api/runs/${FAILED}`), of, ACCESS, PORT)).text();
    expect(await said(toCome([{ name: "build", jobs: [] }]))).toContain(
      '<p tabindex="-1">It is to run again, after build.</p>',
    );
    expect(await said(toCome([]))).toContain('<p tabindex="-1">It is to run again.</p>');
    // The newest of all, though it ran again before and failed then too.
    const twice = { ...toCome([]), queue: dashboard([failed, { ...newer, state: "failed", exitCode: 1 }]).its.queue };
    expect(await said(twice)).toContain('<p tabindex="-1">It is to run again.</p>');
  });

  it("says that an entry of a matrix is to come, which its run says by the job's name, when it is one of its", async () => {
    const entry = { ...failed, id: "jentry", name: "e2e (2)" };
    const { its } = dashboard([entry]);
    const run = { project: "web", commit: failed.commit as string };
    const jobs = [{ name: "e2e", targets: ["local"], after: [{ name: "build", jobs: [] }] }];
    const said = async (left: string[] | undefined, going = true) => {
      const runs = [{ ...run, id: "r", planned: left ?? [], left: left ?? [], allowed: [], beganAt: historyAt, going }];
      const of: DashboardSource = {
        ...its,
        ls: (now) => lsView(info, [], { coming: [{ ...run, jobs }] }, now),
        ...(left === undefined ? {} : { commit: () => ({ runs }) }),
      };
      return (await serve(ask("/api/runs/jentry"), of, ACCESS, PORT)).text();
    };
    for (const left of [["e2e"], ["build", "e2e (2)"]]) expect(await said(left)).toContain("It is to run again, after");
    // Another entry alone, a run that is over, or no word of the runs.
    expect(await said(["e2e (1)"])).toContain("data-again");
    expect(await said(["e2e (2)"], false)).toContain("data-again");
    expect(await said(undefined)).toContain("data-again");
  });

  it("isn't without the key, nor from another site's page, nor by one that says no origin", async () => {
    const { asked, click } = dashboard();
    expect((await click(FAILED, { key: null }))[0]).toBe(401);
    expect((await click(FAILED, { key: "cd".repeat(32) }))[0]).toBe(401);
    for (const origin of ["https://evil.example", `http://localhost:${PORT}`, "null"]) {
      expect((await click(FAILED, { headers: { origin } }))[0]).toBe(403);
    }
    expect((await click(FAILED, { headers: {} }))[0]).toBe(403);
    expect((await click(FAILED, { host: "evil.example" }))[0]).toBe(403);
    expect(asked).toEqual([]);
  });

  it("isn't when it can't be, and says why", async () => {
    const own = { ...failed, id: "jown", again: { folder: "" } };
    const { asked, click, page, its } = dashboard([...history, own]);
    expect(await click("jnothere")).toEqual([404, "no such run"]);
    expect(await click("j%E0%A4%A")).toEqual([404, "no such run"]);
    expect((await click("jmxm7a200000000000"))[0]).toBe(409);
    expect((await click("jmxm8fcg7613925b0"))[0]).toBe(409);
    const [status, why] = await click("jown");
    expect([status, why]).toEqual([409, expect.stringContaining("In a terminal: `towerline rerun jown`")]);
    // The page says so before it is asked, with a button that can't be pressed.
    expect(await page("jown")).toContain('<button type="button" disabled>Run again</button>');
    expect(await page("jown")).toContain("In a terminal: <code>towerline rerun jown</code>.");
    expect(asked).toEqual([]);
    const refuses = { ...its, again: () => Promise.reject(new Error("its folder is gone")) };
    const request = () =>
      ask(`/api/runs/${FAILED}/again`, { method: "POST", headers: { origin: `http://127.0.0.1:${PORT}` } });
    const res = await serve(request(), refuses, ACCESS, PORT);
    expect([res.status, await res.text()]).toEqual([409, "its folder is gone"]);
    // A dashboard that runs nothing offers nothing.
    expect((await serve(request(), source(), ACCESS, PORT)).status).toBe(404);
    expect(await (await serve(ask(`/api/runs/${FAILED}`), source(), ACCESS, PORT)).text()).not.toContain(
      'class="again"',
    );
  });
});

describe("the jobs to come, and those pushed from here", () => {
  /** A dashboard of nothing else, as it is when the samples were taken. */
  const its = (more: Partial<DashboardSource> = {}): DashboardSource => ({
    ...source([]),
    now: () => lsAt,
    ls: (now) => lsView(info, [], { coming }, now),
    ...more,
  });
  const at = async (path: string, of = its()) => (await serve(ask(path), of, ACCESS, PORT)).text();
  const there = (said: PushedThere | undefined) => its({ pushed: async () => said });

  it("are on the runs page, filtered as the rest", async () => {
    const all = await at("/api/runs", there(pushed));
    expect(all).toContain('<span class="job">web › ci/browser</span>');
    expect(all).toContain("to come, after e2e, unit");
    expect(all).toContain("Pushed from here <span>on the router studio</span>");
    for (const name of ["ci/check", "ci/browser", "ci/lint", "ci/types"]) expect(all).toContain(`">web › ${name}</a>`);
    expect(all).toContain('<span class="job">api › pre-push</span> <code class="quiet">0a1b2c3</code>');
    // A job to come has the branch and pull request of its push.
    expect(all).toMatch(/web › ci\/passed<\/span> <span class="sub made">.*?tow-12-login.*?#14/);
    const api = await at("/api/runs?project=api", there(pushed));
    expect(api).toContain("api › pre-push");
    expect(api).not.toContain("ci/check");
    expect(api).not.toContain("to come");
    const pull = await at("/api/runs?pr=14", there(pushed));
    expect(pull).toContain('">web › ci/check</a>');
    expect(pull).toContain('<span class="job">web › ci/passed</span>');
    expect(pull).not.toContain("api › pre-push");
    // A name that only they have is one to choose, and is found whole: not another that has it in it.
    const [job] = (pushed as { jobs: PushedJob[] }).jobs as [PushedJob];
    const long = { ...job, id: "jlong", name: "ci/check-more", branch: "tow-12-login-2" };
    const two = there({ router: "studio", waiting: [], jobs: [job, long], toCome: [] });
    expect(await at("/api/runs", two)).toContain('<option value="tow-12-login">');
    for (const query of ["branch=tow-12-login", "name=ci/check"]) {
      const found = await at(`/api/runs?${query}`, two);
      expect(found).toContain("#/pushed/jmxm80a0000000000");
      expect(found).not.toContain("#/pushed/jlong");
    }
    // Nothing that matches, nothing pushed, or a machine that may not push: no such part.
    for (const [path, of] of [
      ["/api/runs?project=old", there(pushed)],
      ["/api/runs", there({ router: "studio", waiting: [], jobs: [], toCome: [] })],
      ["/api/runs", there(undefined)],
      ["/api/runs", its()],
    ] as const) {
      expect(await at(path, of)).not.toContain("Pushed from here");
    }
    const away = await at("/api/runs?project=old", there({ router: "studio", why: "it's away" }));
    expect(away).toContain("The router can't be asked now: it&#39;s away. Its jobs go on there.");
  });

  it("have a page and a log each, as their router says them", async () => {
    const [job] = (pushed as { jobs: object[] }).jobs;
    const asked: unknown[] = [];
    const answers = (res: () => Response) =>
      its({
        ofPushed: async (...args) => {
          asked.push(args);
          return res();
        },
      });
    const page = await at(
      "/api/pushed/jmxm80a0000000000",
      answers(() => Response.json({ router: "studio", job })),
    );
    expect(page).toContain("Pushed from here, on the router studio");
    expect(page).toContain('data-title="running: web › ci/check"');
    expect(page).toContain("https://github.com/acme/web/pull/14");
    expect(page).not.toContain("data-again");
    const log = (
      from = "",
      of = answers(() => new Response("ok\n", { headers: { "x-log-next": "3", "x-other": "1" } })),
    ) => serve(ask(`/api/pushed/jmxm80a0000000000/log${from}`), of, ACCESS, PORT);
    const part = await log();
    expect([await part.text(), part.headers.get("x-log-next"), part.headers.get("x-other")]).toEqual([
      "ok\n",
      "3",
      null,
    ]);
    expect(part.headers.get("content-security-policy")).not.toBeNull();
    await log("?from=3");
    const id = "jmxm80a0000000000";
    expect(asked).toEqual([
      [id, undefined, "0"],
      [id, "log", "0"],
      [id, "log", "3"],
    ]);
    // One that a provider has: where, as the router says, with a link on its page.
    const url = "https://github.com/acme/web/actions/runs/7/job/9";
    const elsewhere = its({
      ofPushed: async (_, what) =>
        what === "log"
          ? Response.json({ error: "no log" }, { status: 404 })
          : Response.json({ router: "studio", job: { ...job, log: url } }),
    });
    expect(await (await log("", elsewhere)).text()).toBe(`its log is ${url}`);
    expect(await at("/api/pushed/j1", elsewhere)).toContain(
      `<dt>Log</dt><dd><a href="${url}" rel="noreferrer">Open it on GitHub</a></dd>`,
    );
    // Gone, or not to be asked for now.
    const gone = answers(() => Response.json({ error: "no such job" }, { status: 404 }));
    const away = answers(() => Response.json({ router: "studio", error: "it's away" }, { status: 502 }));
    for (const of of [gone, its()]) {
      expect(await at("/api/pushed/j1", of)).toContain("Nothing called <code>j1</code> was pushed from here");
      expect((await log("", of)).status).toBe(404);
    }
    expect(await at("/api/pushed/j1", away)).toContain("The router studio can&#39;t be asked now: it&#39;s away.");
    const none = await log("", away);
    expect([none.status, await none.text()]).toEqual([502, "its log can't be asked for now: it's away"]);
    // An id is one: nothing of another path is asked of the router; and neither is served without the key.
    const before = asked.length;
    for (const path of ["/api/pushed/..%2fjobs", "/api/pushed/j1/cancel", "/api/pushed/"]) {
      expect((await serve(ask(path), gone, ACCESS, PORT)).status).toBe(404);
    }
    for (const path of ["/api/pushed/j1", "/api/pushed/j1/log"]) {
      expect((await serve(ask(path, { key: null }), gone, ACCESS, PORT)).status).toBe(401);
    }
    expect(asked).toHaveLength(before);
  });
});

describe("the runs that a filter leaves out", () => {
  it("still take the room of their target", async () => {
    const [running] = history.filter((job) => job.state === "running") as [Job];
    const there: Job = { ...running, id: "japi", project: "api", target: "instabox", targets: ["instabox"] };
    const of: DashboardSource = { ...source([there]), ls: (now) => lsView(cloudInfo, [there], { coming }, now) };
    const page = await (await serve(ask("/api/runs?project=web"), of, ACCESS, PORT)).text();
    expect(page).toContain("<h3>Instabox<span>1 of 1 in use</span></h3>");
    expect(page).toContain("web › ci/browser");
    expect(page).not.toContain("#/runs/japi");
  });
});

describe("the other pages", () => {
  const at = (path: string, jobs: readonly Job[] = history) =>
    serve(ask(path), source(jobs), ACCESS, PORT).then((res) => res.text());

  it("give the queue over a stretch: 6 hours by default, a project's jobs when asked", async () => {
    const hours = await at("/api/queue");
    expect(hours).toContain('<a href="#/queue?since=6h" aria-current="true">6 hours</a>');
    expect(hours).toContain('Local</h3><span class="sub">2 lanes</span>');
    expect(hours).toContain('<a href="#/runs/jmxm8fcg7613925b0"');
    expect(hours).toMatch(/<text class="tick" x="[0-9.]+%" y="15">\d\d:00<\/text>/);
    const week = await at("/api/queue?since=7d&project=api");
    expect(week).toMatch(/<text class="tick" x="[0-9.]+%" y="15">\d+ [A-Z][a-z]{2}, 00:00<\/text>/);
    expect(week).not.toContain("#/runs/jmxm8fcg7613925b0");
    expect(await at("/api/queue?since=nope")).toContain('aria-current="true">6 hours</a>');
    // A project keeps its colour whatever the stretch: api came first, long before this hour.
    const old = { ...passed, id: "jold", project: "api", startedAt: 1000, endedAt: 2000 } as Job;
    expect(await at("/api/queue?since=1h", [old, { ...passed, endedAt: historyAt - 1000 }])).toContain(
      '<span class="swatch p1"></span>web',
    );
    // A job on a target the agent doesn't list has one lane.
    const elsewhere = { ...passed, id: "jc", target: "cloud", endedAt: historyAt - 1000 } as Job;
    expect(await at("/api/queue", [elsewhere])).toContain('cloud</h3><span class="sub">1 lane</span>');
  });

  it("give each job's performance, with its run times over the stretch", async () => {
    const page = await at("/api/performance");
    // Too few passed runs here to compare: its runs, and the time they ran in all (the failed one's too).
    expect(page).toMatch(
      /name=e2e&amp;since=7d">web › e2e<\/a> <span class="sub">4 runs, .*>1<\/a> failed, 11 min \d+ s</,
    );
    expect(await at("/api/performance?project=api")).not.toContain("web › e2e</a>");
    // With enough, a line of their times.
    const many = Array.from({ length: 6 }, (_, i) => ({ ...passed, id: `j${i}`, endedAt: historyAt - 1000 }) as Job);
    expect(await at("/api/performance", many)).toMatch(/<svg class="spark"[^>]*><circle /);
  });

  it("give the signals", async () => {
    const page = await at("/api/signals?since=30d");
    expect(page).toContain('aria-current="true">30 days</a>');
    expect(page).toContain("<h2>Nothing to report</h2>");
    expect(await at("/api/signals?project=nothing")).toContain("No job ended in the last 7 days.");
  });
});

describe("a time zone", () => {
  it("is said as how far ahead of UTC it is, at a time", () => {
    const winter = Date.UTC(2026, 0, 15, 12);
    const summer = Date.UTC(2026, 6, 15, 12);
    expect(zoneOffset(winter, "UTC")).toBe(0);
    expect(zoneOffset(winter, "Asia/Kolkata")).toBe(5.5 * 3600_000);
    expect(zoneOffset(winter, "America/New_York")).toBe(-5 * 3600_000);
    expect(zoneOffset(summer, "America/New_York")).toBe(-4 * 3600_000);
    expect(Number.isInteger(zoneOffset(winter))).toBe(true);
  });

  it("puts the queue's ticks on its midnights over a week its clock goes back in", () => {
    const from = Date.UTC(2026, 9, 29, 12);
    const at = ticks(from, from + 7 * 24 * 3600_000, (ms) => zoneOffset(ms, "America/New_York"));
    const local = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      hourCycle: "h23",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
    expect(at.map((ms) => local.format(ms))).toEqual([
      "30, 00:00",
      "31, 00:00",
      "1, 00:00",
      "2, 00:00",
      "3, 00:00",
      "4, 00:00",
      "5, 00:00",
    ]);
  });
});

describe("a run's log", () => {
  const ended = (fields: Partial<Job> = {}): Job => ({ ...passed, id: "jlog", log: join(logs, "jlog.log"), ...fields });
  const part = async (job: Job, from: string | null = null) => {
    const res = logPart({ queue: source([job]).queue, logs }, job.id, from);
    return { res, text: await res.text() };
  };

  it("gives its end first, then from a byte, and says when all of it is given", async () => {
    const job = ended();
    writeFileSync(job.log as string, `${"x".repeat(LOG_TAIL)}tail\n`);
    const first = await part(job);
    expect(first.res.headers.get("x-log-from")).toBe("5");
    expect(first.res.headers.get("x-log-next")).toBe(String(LOG_TAIL + 5));
    expect(first.res.headers.get("x-log-done")).toBe("1");
    expect(first.text.endsWith("tail\n")).toBe(true);
    const from = await part(job, "0");
    expect(from.text).toHaveLength(LOG_TAIL + 5);
    // Past its end: nothing, from its end.
    expect((await part(job, "999999999")).res.headers.get("x-log-from")).toBe(String(LOG_TAIL + 5));
  });

  it("is nothing yet while its job waits", async () => {
    const { res, text } = await part(ended({ state: "queued", startedAt: null, endedAt: null, log: null }));
    expect([res.status, text, res.headers.get("x-log-next")]).toEqual([200, "", "0"]);
  });

  it("isn't done while its job runs", async () => {
    const job = ended({ state: "running", endedAt: null });
    writeFileSync(job.log as string, "so far\n");
    const { res, text } = await part(job);
    expect(text).toBe("so far\n");
    expect(res.headers.get("x-log-done")).toBeNull();
    // Not made yet by a run that just started: nothing so far.
    rmSync(job.log as string);
    const none = await part(job);
    expect([none.res.status, none.text, none.res.headers.get("x-log-next")]).toEqual([200, "", "0"]);
  });

  it("says why there is none, and reads nothing outside the logs folder", async () => {
    expect((await part(ended({ log: null }))).text).toContain("it keeps no log");
    const gone = await part(ended());
    expect([gone.res.status, gone.text]).toEqual([404, `its log ${LOG_GONE}`]);
    writeFileSync(join(dir, "secret"), "SECRET-OUTSIDE-LOGS");
    // A link in the logs folder to a file outside it is followed, and refused there.
    symlinkSync(join(dir, "secret"), join(logs, "link.log"));
    for (const log of [join(dir, "secret"), `${logs}/../secret`, join(logs, "link.log"), "https://ci.example/1"]) {
      const { res, text } = await part(ended({ log }));
      expect(res.status).toBe(404);
      expect(text).not.toContain("SECRET-OUTSIDE-LOGS");
    }
    expect((await part(ended(), "-1")).res.status).toBe(400);
    expect((await part(ended(), "1e3")).res.status).toBe(400);
    expect(logPart({ queue: source([]).queue, logs }, "jnothere", null).status).toBe(404);
    expect(logPart({ queue: source([ended()]).queue, logs: undefined }, "jlog", null).status).toBe(404);
  });

  it("is served at its run's address, with the key", async () => {
    const job = ended();
    writeFileSync(job.log as string, "hello\n");
    const res = await serve(ask("/api/runs/jlog/log?from=0"), source([job]), ACCESS, PORT);
    expect(await res.text()).toBe("hello\n");
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
  });
});
