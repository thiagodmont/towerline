import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { changeConfig, Stranded } from "../src/config.ts";
import { configView } from "../src/configure.ts";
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
import type { Joining } from "../src/network.ts";
import { ticks } from "../src/pages.ts";
import { paths } from "../src/paths.ts";
import { LOG_GONE, lsView } from "../src/views.ts";
import { history, historyAt, info, passed } from "./fixtures/jobs.ts";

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

  it("listens on 127.0.0.1 only, and gives its address with its key after #", async () => {
    const dashboard = startDashboard(source(), { access: ACCESS });
    try {
      expect(dashboard.url()).toBe(`http://127.0.0.1:${dashboard.port}/#key=${KEY}`);
      expect(dashboard.open()).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${dashboard.port}/#ticket=[0-9a-f]{64}$`));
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

  it("only reads, but for its settings and machines", async () => {
    const res = await serve(ask("/api/runs", { method: "POST" }), source(), ACCESS, PORT);
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET");
    // A change to the machines is never a page, nor a GET that a link could make.
    for (const method of ["GET", "PUT"]) {
      const change = await serve(ask("/api/machines/add", { method }), source(), ACCESS, PORT);
      expect([change.status, change.headers.get("allow")]).toEqual([405, "POST"]);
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

  describe("its machines", () => {
    const at = `http://127.0.0.1:${PORT}`;
    const ID = "0b0c4e2a-8d3c-4c1e-9d7a-2f1e3d4c5b6a";
    let calls: unknown[][];
    let joining: Joining;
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
      rename: async (from, to) => {
        calls.push(["rename", from, to]);
        if (to === "mac") throw new Error("`mac` is this machine's own name");
      },
      remove: (name) => {
        calls.push(["remove", name]);
        return name === "phone";
      },
      repositories: () => ["https://git.example.com/ana/notes", "git@github.com:Acme/web.git"],
      limit: (name, only) => {
        calls.push(["limit", name, only]);
        if (name !== "phone") throw new Error(`no machine is called \`${name}\``);
        return { projects: only, mayPush: false, running: [], waiting: [] };
      },
      limitAdding: (id, only) => {
        calls.push(["limitAdding", id, only]);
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
      joining = { name: null, open: true, until: historyAt + 600_000, byName: "mac" };
    });

    it("are changed with its key, from its own page alone, and never given the permission to push", async () => {
      expect(await said(await post("add", '{"mayPush": true, "name": "x"}'))).toEqual([
        200,
        JSON.stringify({ code: "tl_x", until: 1, id: ID, projects: null }),
      ]);
      expect(calls).toEqual([["add"]]);
      for (const path of ["add", "limit", "rename", "remove", `joins/${ID}`, `joins/${ID}/limit`]) {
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
      expect((await post("joins/nothing", "{}")).status).toBe(405);
    });

    it("are renamed, removed, and given the number typed, or say why not", async () => {
      expect(await said(await post("rename", '{"from": "phone", "to": " pixel "}'))).toEqual([200, "{}"]);
      expect(await said(await post("rename", '{"from": "phone", "to": "mac"}'))).toEqual([
        409,
        "`mac` is this machine's own name",
      ]);
      expect((await post("rename", '{"from": "phone"}')).status).toBe(400);
      expect(await said(await post("remove", '{"name": "phone"}'))).toEqual([200, "{}"]);
      expect(await said(await post("remove", '{"name": "nas"}'))).toEqual([404, "no machine is called `nas`"]);
      expect((await post("remove", "{}")).status).toBe(400);
      const typed = (body: unknown) => post(`joins/${ID}`, JSON.stringify(body)).then(said);
      expect(await typed({ n: 1, number: "123456" })).toEqual([200, '{"right":true}']);
      expect(await typed({ n: 1, number: "1" })).toEqual([200, '{"right":false}']);
      expect(await typed({ n: 1, number: null })).toEqual([200, '{"right":null}']);
      expect((await typed({ n: "1", number: "1" }))[0]).toBe(400);
      expect(await said(await post("add", "{"))).toEqual([400, "a change is JSON"]);
      expect(calls.filter(([what]) => what === "rename")).toEqual([
        ["rename", "phone", "pixel"],
        ["rename", "phone", "mac"],
      ]);
    });

    it("are limited to the projects given, or to none with null, and never by what is left out", async () => {
      const limit = (body: unknown, path = "limit") => post(path, JSON.stringify(body)).then(said);
      expect(await limit({ name: "phone", only: ["a"] })).toEqual([
        200,
        '{"projects":["a"],"mayPush":false,"running":[],"waiting":[]}',
      ]);
      expect(await limit({ name: "phone", only: null })).toEqual([
        200,
        '{"projects":null,"mayPush":false,"running":[],"waiting":[]}',
      ]);
      expect(await limit({ name: "nas", only: null })).toEqual([409, "no machine is called `nas`"]);
      expect((await limit({ only: null }))[0]).toBe(400);
      expect(await limit({ only: [] }, `joins/${ID}/limit`)).toEqual([200, "{}"]);
      expect(calls).toEqual([
        ["limit", "phone", ["a"]],
        ["limit", "phone", null],
        ["limit", "nas", null],
        ["limitAdding", ID, []],
      ]);
      for (const wrong of [{}, { only: "a" }, { only: [1] }, { only: { 0: "a" } }]) {
        expect(await limit({ name: "phone", ...wrong })).toEqual([
          400,
          "`only` is a list of repositories, or null for every project",
        ]);
        expect((await limit(wrong, `joins/${ID}/limit`))[0]).toBe(400);
      }
      expect(calls).toHaveLength(4);
    });

    it("offer no repository by the path from its folder that its old jobs have", async () => {
      const limited = (m: MachineView) => ({ ...m, projects: ["../web.git", "/src/web.git"] });
      const machines = { ...sample, machines: sample.machines.map(limited) };
      const served = await serve(ask("/api/machines?limit=phone"), { ...of(), machines: () => machines }, ACCESS, PORT);
      const page = await served.text();
      expect(page).toContain('value="/src/web.git" checked>');
      expect(page).not.toContain('value="../web.git"');
    });

    it("show what one may run in its row, chosen from the repositories jobs ran of here", async () => {
      const page = async (query: string, machines = sample) =>
        (await serve(ask(`/api/machines?${query}`), { ...of(), machines: () => machines }, ACCESS, PORT)).text();
      const phone = await page("limit=phone");
      expect(phone).toContain('<form data-part="list" data-machines="limit" data-from="phone">');
      expect(phone).toContain("<legend>What may phone run?</legend>");
      expect(phone).toContain('value="only" checked>');
      // In the order they ran, each once and ticked or not as it is.
      const boxes = [
        ...phone.matchAll(/name="only" value="([^"]*)"( checked)?> <b>([^<]*)<\/b> <span class="sub">([^<]*)/g),
      ];
      expect(boxes.map(([, repo, is, ...its]) => [repo, is === undefined, ...its])).toEqual([
        ["https://git.example.com/ana/notes", true, "notes", "git.example.com/ana/notes"],
        ["https://github.com/acme/web.git", false, "web", "acme/web"],
      ]);
      expect(phone).not.toContain("will finish");
      expect(phone).not.toContain("it may push");
      expect(await page("limit=old-mac")).toContain("But it may push: what it pushes runs on this machine");
      const [mac, , last] = sample.machines;
      const of2 = (more: object) => ({ schema: 1, machines: [mac, { ...last, ...more }] });
      const running = [{ project: "<i>", name: "one" }];
      const open = await page("limit=phone", of2({ projects: null, running }));
      expect(open).toContain('value="all" checked>');
      expect(open).toContain('<p class="stays"><b>&lt;i&gt; › one</b> runs there now, and will finish.');
      expect(await page("limit=phone", of2({ running: [...running, ...running] }))).toContain(
        "run there now, and will",
      );
      const none = await page("", of2({ projects: [] }));
      expect(none).toContain(">Nothing yet</a>");
      // Never this machine, nor one that is none.
      expect(await page("limit=mac")).not.toContain("<form");
      expect(await page("limit=nas")).not.toContain("<form");
    });

    it("show the one being added as its add goes, asked for again and again while it waits", async () => {
      const page = async (query: string) => (await serve(ask(`/api/machines?${query}`), of(), ACCESS, PORT)).text();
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

    it("show one being renamed or removed in its row, and only where it can be", async () => {
      const page = async (query: string, from = of()) =>
        (await serve(ask(`/api/machines?${query}`), from, ACCESS, PORT)).text();
      const renaming = await page("rename=phone");
      expect(renaming).toContain('<form data-part="list" data-machines="rename" data-from="phone">');
      expect(renaming).toContain('<input name="name" value="phone" aria-label="New name for phone"');
      const removing = await page("remove=old-mac");
      expect(removing).toContain('data-machines="remove" data-name="old-mac"');
      expect(removing).toContain("<b>Remove old-mac?</b>");
      // This machine is renamed, never removed; and a name that is none is no form.
      expect(await page("remove=mac")).not.toContain("<form");
      expect(await page("remove=mac")).not.toContain("Remove mac?");
      expect(await page("rename=nas")).not.toContain("<form");
      expect(await page("")).toContain('aria-label="Remove phone"');
      // One that only shows them, and a runner, change nothing.
      const shows = await page("rename=phone&join=" + ID, { ...source(), machines: () => sample });
      expect(shows).not.toContain("<form");
      expect(shows).not.toContain("join-code");
      const runner = {
        ...sample,
        machines: sample.machines.map((m: { here: boolean; role: object }) => ({ ...m, here: false })),
      };
      runner.machines[2] = { ...runner.machines[2], here: true };
      const theirs = await page("", { ...of(), machines: () => runner });
      expect(theirs).not.toContain("data-machines");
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
