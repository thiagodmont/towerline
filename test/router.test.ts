import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, startAgent } from "../src/agent.ts";
import type { AgentInfo } from "../src/api.ts";
import { keepBack } from "../src/back.ts";
import type { RouterView, StandbyView } from "../src/beats.ts";
import { checkoutsOf, REPOSITORY_FILE, withoutGitEnv } from "../src/checkout.ts";
import { cli, EXIT } from "../src/cli.ts";
import { AgentClient } from "../src/client.ts";
import { ownName } from "../src/machines.ts";
import { paths } from "../src/paths.ts";
import { router as inFolder, routerText } from "../src/router.ts";
import { Keys, SavedKeys } from "../src/savedkeys.ts";
import type { Answer, Beat, Stood } from "../src/starter.ts";
import { hashOf } from "../src/starterapi.ts";
import { Store } from "../src/store.ts";
import { realSystem } from "../src/system.ts";
import { keepTold } from "../src/takeback.ts";
import { VERSION } from "../src/version.ts";
import { type LsExtra, stoodText } from "../src/views.ts";
import { Account } from "./fixtures/account.ts";
import { Told } from "./fixtures/told.ts";
import { until } from "./until.ts";

const KEY = "k".repeat(43);

let dir: string;
let told: Told;
let agent: Agent | undefined;
let old: ReturnType<typeof Bun.serve> | undefined;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tl-router-"));
  told = new Told(await hashOf(KEY));
});
afterEach(async () => {
  await agent?.stop();
  await old?.stop(true);
  [agent, old] = [undefined, undefined];
  await told.server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

async function router(...args: string[]) {
  let out = "";
  let err = "";
  const sys = { ...realSystem(), env: { TOWERLINE_HOME: dir } };
  const code = await cli(["router", ...args], { out: (t) => (out += t), err: (t) => (err += t) }, sys);
  return { code, out, err };
}
const starts = () => {
  agent = startAgent({ dir, targets: [], branches: { self: ["false"], env: {} } });
};
const file = () => paths(dir).starter;
const setUp = (more: object = {}) =>
  writeFileSync(file(), JSON.stringify({ address: told.address, key: KEY, ...more }), { mode: 0o600 });

describe("towerline router", () => {
  it("says that no standby is set up, and has none to pause", async () => {
    starts();
    expect(await router()).toEqual({
      ...{ code: EXIT.ok, err: "", out: "pushes: this machine's\nstandby: none is set up\n" },
    });
    const { out, ...rest } = await router("status", "--json");
    expect([rest, JSON.parse(out)]).toEqual([
      { code: EXIT.ok, err: "" },
      { schema: 1, takes: true, standby: null, keys: null, hears: [], missing: [], places: [] },
    ]);
    for (const what of ["pause", "resume"])
      expect(await router(what)).toEqual({
        ...{ code: EXIT.error, out: "", err: "towerline router: no standby is set up from this machine\n" },
      });
  });

  it("is upgraded only once what the dashboard does on Cloudflare has ended", async () => {
    const [program, bin, account] = [join(dir, "towerline"), join(dir, "bin"), new Account()];
    mkdirSync(bin);
    writeFileSync(join(bin, "wrangler"), "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(program, "old");
    const its = { account: account.accounts[0]?.id, worker: "towerline-mac", version: VERSION };
    writeFileSync(paths(dir).cloudflare, JSON.stringify(its), { mode: 0o600 });
    const [asked, go] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    account.before = async () => {
      asked.resolve();
      await go.promise;
    };
    agent = startAgent({
      ...{ dir, targets: [], branches: { self: ["false"], env: {} }, checkMs: 5 },
      keys: new Keys({
        saved: new SavedKeys(join(dir, "keys.json")),
        given: () => ({ variable: "NONE" }),
        tries: async () => undefined,
      }),
      cloudflare: { exec: account.exec, options: { path: bin } },
      watch: { program, everyMs: 5, version: async () => "9.9.9" },
    });
    let left = false;
    void agent.left.then(() => (left = true));
    const client = new AgentClient(paths(dir).socket);
    const { url } = (await (await client.request("POST", "/v1/dashboard")).json()) as { url: string };
    const [base, key] = url.split("/#key=") as [string, string];
    const headers = { authorization: `Bearer ${key}`, origin: base };
    const removes = await fetch(`${base}/api/cloudflare/remove`, { method: "POST", headers, body: '{"force": true}' });
    expect(removes.status).toBe(200);
    await asked.promise;
    writeFileSync(program, "upgraded");
    await until("the upgrade is seen", async () => (await client.info())?.leaving?.why === "upgrade");
    await Bun.sleep(50);
    expect(left).toBe(false);
    go.resolve();
    expect(await agent.left).toEqual({ restart: true });
    expect(existsSync(paths(dir).cloudflare)).toBe(false);
  });

  it("has this machine's projects on the dashboard's Router page with no standby too", async () => {
    // A project that watches no branch: its pushes' jobs come here all the same.
    const [root, checkout] = [join(dir, "web"), join(paths(dir).checkouts, "web-0123456789")];
    for (const folder of [root, checkout]) mkdirSync(folder, { recursive: true });
    writeFileSync(join(checkout, REPOSITORY_FILE), JSON.stringify({ project: "web", root }));
    starts();
    const { url } = (await (await new AgentClient(paths(dir).socket).request("POST", "/v1/dashboard")).json()) as {
      url: string;
    };
    const { origin, hash } = new URL(url);
    const headers = { authorization: `Bearer ${hash.slice("#key=".length)}` };
    const page = await (await fetch(`${origin}/api/router`, { headers })).text();
    expect(page).toContain("<h3>Projects</h3><ul><li><span>web</span></li></ul>");
    expect(page).toContain("Nothing takes over while it is away");
  });

  it("says how the standby is, once its starter was heard", async () => {
    setUp();
    told.answers = [{ prepared: { version: "9.9.9", sent: "4be01c77d2f9" } }];
    starts();
    // It asks for itself what the agent, which has just started, hasn't heard yet.
    expect((await router()).out).toContain("\nstandby: ready, with Towerline 9.9.9, but it hears no push\n");
    await until("the pushes to be its", async () => (await router()).out.startsWith("pushes: this machine's\n"));
    expect((await router("status")).out).toBe(
      `pushes: this machine's\nstandby: ready, with Towerline 9.9.9, but it hears no push\nstarter: ${told.address}, which answered 0 s ago\n`,
    );
  });

  it("is said by the agent in a line for those that show it, and pauses for the dashboard", async () => {
    setUp();
    told.answers = [{ prepared: { version: "9.9.9", sent: "4be01c77d2f9" } }];
    starts();
    const client = new AgentClient(paths(dir).socket);
    const says = async () => ((await (await client.request("GET", "/v1/agent")).json()) as AgentInfo).standby;
    const ready = { of: ownName({}), on: null, takes: true, paused: false, is: "ready" as const };
    const rest = { since: null, why: null, short: 0, tokenEnds: null, lent: null, works: false, jobs: null };
    await until("the pushes to be its", async () => (await says())?.takes === true);
    expect(await says()).toEqual({ ...ready, ...rest });
    const { url } = (await (await client.request("POST", "/v1/dashboard")).json()) as { url: string };
    const { origin, hash } = new URL(url);
    const authorization = `Bearer ${hash.slice("#key=".length)}`;
    const asks = async (body: object) => {
      const headers = { authorization, origin };
      const res = await fetch(`${origin}/api/machines/standby`, {
        method: "POST",
        body: JSON.stringify(body),
        headers,
      });
      return [res.status, await res.text()];
    };
    const pause = (paused: boolean) => asks({ paused });
    // Its starter has heard of it by the time it is answered.
    expect(await pause(true)).toEqual([200, "{}"]);
    expect(await says()).toEqual({ ...ready, ...rest, paused: true, is: "paused" });
    expect(told.beats.at(-1)?.stand).toBe(false);
    const page = await (await fetch(`${origin}/api/router`, { headers: { authorization } })).text();
    expect(page).toContain("<b>Paused.</b>");
    expect(await pause(false)).toEqual([200, "{}"]);
    expect((await says())?.is).toBe("ready");
    // Nor are the pushes lent to one that couldn't take them; those that are, are taken back.
    expect(await asks({ lent: true })).toEqual([
      409,
      "its starter is from before this: `towerline router add cloudflare` sends this one's",
    ]);
    setUp({ lent: 5 });
    told.answers = [{ turn: 1, yours: false, lent: true, standby: { since: 5 } }];
    await client.request("POST", "/v1/router");
    expect(await says()).toMatchObject({ lent: 5, takes: false, is: "there" });
    expect(await asks({ lent: false })).toEqual([200, "{}"]);
    expect([(await says())?.lent, told.beats.at(-1)?.lend]).toEqual([null, { on: false, turn: 1 }]);
    // For good, with this machine at work: those that are lent already stay so since then, and a page from before says nothing else.
    const lent = () => {
      const { lent, works } = JSON.parse(readFileSync(file(), "utf8")) as { lent?: number; works?: true };
      return [lent, works];
    };
    setUp({ lent: 5 });
    expect(await asks({ lent: true, works: true })).toEqual([200, "{}"]);
    expect(lent()).toEqual([5, true]);
    expect(await asks({ lent: true })).toEqual([200, "{}"]);
    expect(lent()).toEqual([5, true]);
    expect(await asks({ lent: false })).toEqual([200, "{}"]);
    expect(lent()).toEqual([undefined, undefined]);
    rmSync(file());
    expect(await pause(true)).toEqual([409, "no standby is set up from this machine"]);
  });

  it("shows what its standby did, until that one stands in for it again", async () => {
    setUp();
    const store = new Store(paths(dir).state);
    const { id } = store.add({ project: "web", name: "ci/test", command: ["true"], weight: 1, targets: ["local"] });
    store.start(id, "local");
    store.end(id, "passed", 0);
    store.close();
    const at = Date.now() - 60_000;
    keepBack(paths(dir).back, { since: at - 3600_000, at, jobs: [id] });
    told.answers = [{ standby: { since: at - 3600_000 } }];
    starts();
    const client = new AgentClient(paths(dir).socket);
    const back = async () => ((await (await client.request("GET", "/v1/jobs?back=1")).json()) as LsExtra).back;
    await until("it to be heard", () => told.beats.length > 0);
    expect((await back())?.jobs.map((job) => job.id)).toEqual([id]);
    told.answers = [{ standby: { since: at + 30_000 } }];
    // It says itself again at once, and is answered.
    await router("resume");
    expect(await back()).toBeUndefined();
  });

  it("keeps the heads that its standby dealt with, of the repositories that it was told of alone", async () => {
    const [ours, theirs, head] = ["git@github.com:acme/web.git", "git@github.com:acme/other.git", "a".repeat(40)];
    setUp();
    keepTold(paths(dir).told, [{ project: "web", repo: ours }]);
    told.answers = [{ heads: { [theirs]: { main: head }, [ours]: { main: head } } }];
    starts();
    await until("the pushes to be its", async () => (await router()).out.startsWith("pushes: this machine's\n"));
    const kept = readFileSync(paths(dir).watched, "utf8");
    expect([kept.includes(ours), kept.includes(theirs)]).toEqual([true, false]);
  });

  it("is as docs/samples shows it in JSON: scripts read it", async () => {
    const sample = JSON.parse(readFileSync(join(import.meta.dir, "..", "docs", "samples", "router.json"), "utf8"));
    setUp();
    told.answers = [
      {
        turn: 1,
        stood: { month: "2026-12", ms: 136_800_000, before: 43_200_000, since: 1793500000000 },
        prepared: { version: "0.32.0", sent: "4be01c77d2f9", keys: { lacks: {}, ends: 1829930000000 } },
      },
    ];
    // A project that ran something here, and whose settings watch no branch.
    const root = join(dir, "docs");
    mkdirSync(join(root, ".towerline"), { recursive: true });
    writeFileSync(join(root, ".towerline", "towerline.yml"), "jobs:\n  ci/check: { run: make }\n");
    const its = checkoutsOf(paths(dir).checkouts, "docs", root);
    mkdirSync(its, { recursive: true, mode: 0o700 });
    writeFileSync(join(its, REPOSITORY_FILE), JSON.stringify({ project: "docs", root }));
    const keys = { GH_TOKEN: { ends: "7f3a", at: 1798360000000 }, CI_INSTABOX_KEY: { ends: null, at: null } };
    const made = { account: "a".repeat(32), worker: "towerline-mac-4f9c", version: "0.33.0", keys };
    writeFileSync(paths(dir).cloudflare, JSON.stringify(made));
    starts();
    const says = async () => JSON.parse((await router("--json")).out);
    await until("the pushes to be its", async () => (await says()).takes);
    const said = await says();
    expect(said.standby.heard).toBeWithin(Date.now() - 60_000, Date.now() + 1);
    expect(said.hears).toEqual([]);
    expect({
      ...said,
      hears: sample.hears,
      standby: { ...said.standby, address: sample.standby.address, heard: sample.standby.heard },
    }).toEqual(sample);
  });

  it("knows of one that was set up a moment ago", async () => {
    starts();
    expect((await router()).out).toContain("none is set up");
    setUp();
    expect((await router()).out).toContain(`starter: ${told.address}, which answered`);
  });

  it("has it take over no more, and again, which its starter hears at once", async () => {
    setUp();
    starts();
    expect(await router("pause")).toEqual({
      ...{ code: EXIT.ok, out: "" },
      err: "✓ The standby takes over no more, until `towerline router resume`\n",
    });
    expect(told.beats.at(-1)?.stand).toBe(false);
    expect((await router()).out).toContain("standby: paused: ");
    expect([JSON.parse(readFileSync(file(), "utf8")), statSync(file()).mode & 0o777]).toEqual([
      { address: told.address, key: KEY, paused: true },
      0o600,
    ]);
    expect(await router("resume")).toEqual({
      ...{ code: EXIT.ok, out: "", err: "✓ The standby takes over again while this machine is away\n" },
    });
    expect(told.beats.at(-1)?.stand).toBe(true);
    // One that is there goes once none of its jobs runs.
    told.answers = [{ yours: false, standby: { since: 1 } }];
    expect((await router("pause")).err).toContain("and what it did comes back once none of its jobs runs");
  });

  it("hands the new pushes over to it, and takes them back, which its starter hears at once", async () => {
    const no = async (args: string[], why: string) =>
      expect(await router(...args)).toEqual({ code: EXIT.error, out: "", err: `towerline router: ${why}\n` });
    starts();
    for (const what of ["hand-over", "take-back"]) await no([what], "no standby is set up from this machine");
    setUp();
    // Only one that works, and hears something.
    await no(["hand-over"], "its starter is from before this: `towerline router add cloudflare` sends this one's");
    told.answers = [{ turn: 1 }];
    await no(["hand-over"], "the standby isn't ready yet: it is being prepared");
    const ready = { version: "0.33.0", sent: "s1" };
    told.answers = [{ turn: 1, prepared: { ...ready, why: "no\u001b room" } }];
    await no(["hand-over"], "the standby doesn't work: no? room");
    told.answers = [{ turn: 1, prepared: ready }];
    await no(["hand-over"], "the standby hears no push: `towerline router` says why");
    // An agent from before an upgrade, which runs until its jobs have ended.
    const { request } = AgentClient.prototype;
    const older = spyOn(AgentClient.prototype, "request").mockImplementation(async function (
      this: AgentClient,
      ...args
    ) {
      const res = await request.apply(this, args);
      if (args[1] !== "/v1/router") return res;
      const { standby, ...view } = (await res.json()) as RouterView;
      return Response.json({ ...view, standby: { ...standby, works: undefined } });
    });
    try {
      const how = "`towerline agent restart` has this version's take over";
      await no(["hand-over", "--keep-working"], `the agent is from before this: ${how}`);
    } finally {
      older.mockRestore();
    }
    expect(readFileSync(file(), "utf8")).not.toContain("lent");
    for (const args of [["hand-over", "now"], ["take-back", "--json"], ["give"]])
      expect((await router(...args)).code).toBe(EXIT.usage);
    // Not handed over: there is nothing to take back.
    expect(await router("take-back")).toEqual({ code: EXIT.ok, out: "", err: "✓ New pushes aren't handed over\n" });
  });

  it("hands them over from a folder that watches branches, until they are taken back", async () => {
    // Two projects whose pushes are heard, of which the standby's token isn't enough for one, and one that watches nothing.
    for (const [project, watch] of [
      ["web", true],
      ["api", true],
      ["docs", false],
    ] as const) {
      const root = join(dir, project);
      mkdirSync(join(root, ".towerline"), { recursive: true });
      const yml = `sets: { all: [ci/check] }\njobs:\n  ci/check: { run: make }\n${watch ? "watch: { main: all }\n" : ""}`;
      writeFileSync(join(root, ".towerline", "towerline.yml"), yml);
      const git = (...args: string[]) =>
        Bun.spawnSync(["git", "-C", root, ...args], { env: withoutGitEnv(process.env) });
      git("init", "-q");
      git("remote", "add", "origin", `https://github.com/acme/${project}.git`);
      const its = checkoutsOf(paths(dir).checkouts, project, root);
      mkdirSync(its, { recursive: true, mode: 0o700 });
      writeFileSync(join(its, REPOSITORY_FILE), JSON.stringify({ project, root }));
    }
    setUp();
    const keys = { lacks: { "https://github.com/acme/api.git": "it is expired" } };
    const prepared = { version: "0.33.0", sent: "s1", keys };
    const lent = {
      yours: false,
      lent: true,
      standby: { since: Date.now(), jobs: { running: 1, waiting: 0 } },
    } as const;
    told.answers = [({ lend }) => ({ turn: 1, prepared, ...(lend?.on === true && lend.turn === 1 ? lent : {}) })];
    starts();
    await until("the pushes to be its", async () => (await router()).out.startsWith("pushes: this machine's\n"));
    expect(await router("hand-over")).toEqual({
      ...{ code: EXIT.ok, out: "" },
      err:
        "✓ New pushes are the standby's from now on, until `towerline router take-back`\n" +
        "  What runs here goes on to its end. A job that only this machine can run waits until then\n" +
        "  So do the pushes of api: the standby's GitHub token isn't enough: it is expired\n",
    });
    expect(told.beats.at(-1)?.lend).toEqual({ on: true, turn: 1 });
    const its = JSON.parse(readFileSync(file(), "utf8"));
    expect([its, statSync(file()).mode & 0o777]).toEqual([
      { address: told.address, key: KEY, paused: false, lent: expect.any(Number) },
      0o600,
    ]);
    expect(its.lent).toBeWithin(Date.now() - 60_000, Date.now() + 1);
    expect((await router()).out).toMatch(
      /^pushes: its standby's, for \d+ s, until `towerline router take-back`\nstandby: there for \d+ s: 1 job runs there\n/,
    );
    expect((await router("hand-over")).err).toMatch(/^✓ New pushes are the standby's already, for \d+ s\n$/);
    // Whether this machine goes on running jobs may change meanwhile: they are lent since when they were.
    const { lent: since } = its;
    for (const [args, says, works] of [
      [["--keep-working"], "This machine goes on running jobs: the standby gives it those that it has room for", true],
      [["--keep-working"], undefined, true],
      [[], "What runs here goes on to its end. A job that only this machine can run waits until then", undefined],
    ] as const) {
      expect((await router("hand-over", ...args)).err.split("\n").slice(1)).toEqual(
        says === undefined ? [""] : [`  ${says}`, ""],
      );
      expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({ ...its, lent: since, ...(works && { works }) });
      const line = "this machine: it runs the jobs that its standby gives it";
      expect((await router()).out.split("\n")[1] === line).toBe(works === true);
    }
    expect(await router("take-back")).toEqual({
      ...{ code: EXIT.ok, out: "" },
      err: "✓ New pushes are this machine's again in a minute. What the standby did is here once none of its jobs runs\n",
    });
    expect([told.beats.at(-1)?.lend, readFileSync(file(), "utf8").includes("lent")]).toEqual([
      { on: false, turn: 1 },
      false,
    ]);
    // One that stops answering just then hears of it later: that it holds here is said, and how it is undone.
    const [answers] = told.answers;
    told.answers = [
      (beat) => {
        if (beat.lend?.on === true) throw new Error("no room");
        return (answers as (beat: Beat) => Partial<Answer>)(beat);
      },
    ];
    expect(await router("hand-over")).toEqual({
      ...{ code: EXIT.error, out: "" },
      err: "towerline router: your new pushes are handed over (`towerline router take-back` undoes it), but the standby's starter doesn't know yet, and is told once it answers: it answers 500\n",
    });
    expect(readFileSync(file(), "utf8")).toContain('"lent"');
    expect((await router("take-back")).code).toBe(EXIT.ok);
    told.answers = [answers as (typeof told.answers)[number]];
    // A pause takes them back too, and one that is paused gets none.
    await router("hand-over");
    await router("pause");
    expect(readFileSync(file(), "utf8")).not.toContain("lent");
    expect((await router("hand-over")).err).toBe(
      "towerline router: the standby is paused: `towerline router resume` first\n",
    );
  });

  it("keeps it for a starter that doesn't answer, and says that it wasn't told", async () => {
    setUp();
    told.answers = [new Error("broken")];
    starts();
    const { code, err } = await router("pause");
    expect([code, err]).toEqual([
      EXIT.error,
      expect.stringContaining(
        "it is paused here, but the standby's starter doesn't know yet, and is told once it answers: ",
      ),
    ]);
    expect(JSON.parse(readFileSync(file(), "utf8")).paused).toBe(true);
    // The next beat says it.
    told.answers = [{}];
    const client = new AgentClient(paths(dir).socket);
    await client.request("POST", "/v1/router");
    expect(told.beats.at(-1)?.stand).toBe(false);
    expect((await client.request("DELETE", "/v1/router")).status).toBe(405);
  });

  it("asks the agent for one on a machine, once a person said yes to what that is", async () => {
    starts();
    const sys = { ...realSystem(), env: { TOWERLINE_HOME: dir }, terminal: () => true };
    const asks = async (line: string | undefined, args = ["add", "phone"]) => {
      let err = "";
      const code = await cli(
        ["router", ...args],
        { out: () => {}, err: (t) => (err += t) },
        {
          ...sys,
          line: async () => line,
        },
      );
      return { code, err };
    };
    for (const no of ["n", "", undefined]) {
      const { code, err } = await asks(no);
      expect([code, err.split("Go on? [y/N] ")]).toEqual([
        EXIT.error,
        [
          expect.stringContaining("This machine's standby is to be on phone: "),
          "towerline router: nothing was changed\n",
        ],
      ]);
      expect(err).toContain("  It hears the pushes of no project yet\n");
    }
    expect((await asks("y")).err).toEndWith(
      "towerline router: a standby would have nothing to run: no project of this machine watches a branch (`watch:` in its `towerline.yml`)\n",
    );
    expect((await asks(undefined, ["use", "phone"])).err).toBe(
      "towerline router: no standby is set up from this machine\n",
    );
    const alone = await router("add", "phone");
    expect([alone.code, alone.err]).toEqual([
      EXIT.error,
      expect.stringContaining("towerline router: `--yes` says yes to that, where nobody can be asked\n"),
    ]);
  });

  it("says how a change goes, stops it, and isn't taken for another's", async () => {
    let stop = () => {};
    const asked: unknown[] = [];
    const missing = [
      { project: "web", repo: "https://github.com/acme/web.git", why: "not yet" },
      { project: "docs", why: "it watches none" },
    ];
    const view = { schema: 1, takes: true, standby: null, keys: null, hears: [], missing, places: [] };
    const change = { what: "add", on: "phone", since: 5, lines: ["one"], ended: null } as object;
    let answers: (object | number)[] = [];
    old = Bun.serve({
      unix: paths(dir).socket,
      fetch: async (request) => {
        const { pathname } = new URL(request.url);
        if (pathname === "/v1/agent") return Response.json({ schema: 1, pid: 1, version: VERSION });
        if (pathname === "/v1/router") return Response.json(view);
        if (request.method === "POST") asked.push(await request.json());
        const next = answers.length > 1 ? answers.shift() : answers[0];
        return typeof next === "number" ? new Response("{}", { status: next }) : Response.json(next);
      },
    });
    const sys = {
      ...realSystem(),
      env: { TOWERLINE_HOME: dir },
      terminal: () => false,
      onSignal: (handler: (signal: "SIGINT") => void) => {
        stop = () => handler("SIGINT");
        return () => {};
      },
    };
    const add = async (...all: (object | number)[]) => {
      let err = "";
      answers = all;
      const io = { out: () => {}, err: (t: string) => (err += t) };
      const code = await inFolder(["add", "phone", "--yes"], io, sys, Date.now, { pollMs: 1 });
      return { code, err };
    };
    const ended = (ok: boolean, why: string | null) => ({
      change: { ...change, lines: ["one", "two"], ended: { ok, why } },
    });
    const going = add({ change }, { change }, ended(true, null));
    expect(await going).toEqual({ code: EXIT.ok, err: expect.stringMatching(/nothing takes over\none\ntwo\n$/) });
    expect((await going).err).toContain("  It hears the pushes of web\n  not those of docs: it watches none\n");
    expect(await add(ended(false, null))).toEqual({ code: EXIT.error, err: expect.stringMatching(/one\ntwo\n$/) });
    expect((await add(ended(false, "no way"))).err).toEndWith("two\ntowerline router: no way\n");
    expect((await add({ change }, { change: { ...change, since: 6 } })).err).toEndWith(
      "one\ntowerline router: something else is changed meanwhile, from another place\n",
    );
    expect((await add({ error: "busy" })).err).toEndWith("towerline router: busy\n");
    expect((await add(500)).err).toEndWith("towerline router: the agent answered 500\n");
    expect((await add(404)).err).toEndWith("the agent is from before this: `towerline agent restart`\n");
    asked.length = 0;
    const stopped = add({ change });
    await until("it to go on", () => asked.length === 1);
    stop();
    await until("the agent to hear so", () => asked.length === 2);
    answers = [ended(false, "stopped")];
    expect((await stopped).err).toEndWith("towerline router: stopped\n");
    expect(asked).toEqual([
      { what: "add", on: "phone" },
      { what: "stop", since: 5 },
    ]);
    // One that can't be told so leaves nothing unhandled.
    answers = [500];
    stop();
    await until("the agent to be asked", () => asked.length === 3);
    await Bun.sleep(5);
    // Stopped before the agent said that it began, it is once that is known.
    asked.length = 0;
    answers = [{ change }, { change }, ended(false, "stopped")];
    sys.onSignal = (handler) => {
      handler("SIGINT");
      return () => {};
    };
    let err = "";
    const io = { out: () => {}, err: (t: string) => (err += t) };
    await inFolder(["remove", "another machine"], io, sys, Date.now, { pollMs: 1 });
    expect([asked, err]).toEqual([
      [
        { what: "remove", on: "another machine" },
        { what: "stop", since: 5 },
      ],
      expect.stringMatching(/towerline router: stopped\n$/),
    ]);
  });

  it("says what it takes, and that an agent from before has to restart, or what it answers", async () => {
    for (const args of [["more"], ["status", "more"], ["pause", "--json"], ["--all"]])
      expect(await router(...args)).toEqual({
        ...{ code: EXIT.usage, out: "" },
        err: expect.stringMatching(/^towerline router: usage: towerline router \[status\] \[--json\] \| .*\n$/),
      });
    let answer = () => Response.json({ error: "no such endpoint" }, { status: 404 });
    old = Bun.serve({
      unix: paths(dir).socket,
      fetch: (request) =>
        new URL(request.url).pathname === "/v1/agent"
          ? Response.json({ schema: 1, pid: 1, version: "0.31.0" })
          : answer(),
    });
    const says = async (text: string) =>
      expect(await router()).toEqual({ code: EXIT.error, out: "", err: `towerline router: ${text}\n` });
    await says("the agent is from before this: `towerline agent restart`");
    answer = () => Response.json({ error: "no room" }, { status: 500 });
    await says("no room");
    answer = () => Response.json({}, { status: 500 });
    await says("the agent answered 500");
    // What was chosen is kept by then, whatever the agent can say of it.
    setUp();
    expect((await router("resume")).err).toBe(
      "towerline router: it is resumed here, but the standby's starter doesn't know yet, and is told once it answers: the agent answered 500\n",
    );
  });
});

describe("what it says of a standby", () => {
  it("says for how long it stood in this month, and in the last once all of that was counted", () => {
    const [now, hour] = [Date.UTC(2026, 11, 28, 12), 3600_000];
    const says = (stood: Partial<Stood> | null) =>
      stoodText(
        stood === null ? null : { month: "2026-12", ms: 38 * hour + 5 * 60_000, before: hour, since: 0, ...stood },
        now,
      );
    expect(says({})).toBe("38 h 5 min; 1 h 0 min last month");
    expect(says({ ms: 0, before: 0 })).toBe("0 min; 0 min last month");
    // From when this was counted, of which nothing is left out.
    expect(says({ since: Date.UTC(2026, 10, 1) })).toBe("38 h 5 min; 1 h 0 min last month");
    expect(says({ since: Date.UTC(2026, 10, 2) })).toBe("38 h 5 min");
    expect(says({ since: Date.UTC(2026, 11, 1) })).toBe("38 h 5 min");
    expect(says({ since: now - 3 * 24 * hour })).toBe("38 h 5 min, counted for 3 d");
    // As a starter said it in another month, or one that doesn't count.
    expect([says({ month: "2026-11" }), says(null)]).toEqual([undefined, undefined]);
  });

  const NOW = 1_000_000_000;
  const HEARS = [{ project: "web", repo: "https://github.com/acme/web.git" }];
  const standby = (change: Partial<StandbyView> = {}): StandbyView => ({
    ...{ address: "https://its.example", paused: false, heard: NOW - 20_000, wrong: null, stands: null, owes: false },
    ...{ machine: null, lent: null, lends: true, works: false, brings: false, stood: null },
    ...{ prepared: { version: "1.2.3", sent: "s1", why: null }, tokenEnds: null, ...change },
  });
  const text = (change: Partial<StandbyView>, more: Partial<RouterView> = {}) =>
    routerText(
      { schema: 1, takes: true, keys: null, hears: HEARS, missing: [], places: [], ...more, standby: standby(change) },
      NOW,
    );

  it("is whose the pushes are", () => {
    const pushes = (takes: boolean, wrong: string | null, stands: StandbyView["stands"] = null) =>
      text({ wrong, stands }, { takes }).split("\n")[0];
    expect(pushes(true, "no answer")).toBe("pushes: this machine's");
    expect(pushes(false, null)).toBe("pushes: this machine's in a moment");
    expect(pushes(false, null, { since: 1, why: null, jobs: null })).toBe(
      "pushes: its standby's, and this machine's again in a minute",
    );
    expect(pushes(false, "no answer")).toBe(
      "pushes: this machine's once its starter answers, or a minute after it doesn't",
    );
    const lent = NOW - 300_000;
    const stands = { since: NOW - 200_000, why: null, jobs: null };
    for (const [change, takes, said] of [
      [{ stands }, false, "its standby's, for 5 min, until `towerline router take-back`"],
      [{}, false, "its standby's in a moment, until `towerline router take-back`"],
      [{ wrong: "no answer" }, true, "this machine's, while its starter doesn't answer: they are handed over"],
      [{ wrong: "no answer", stands }, false, "this machine's once its starter answers, or a minute after it doesn't"],
    ] as const)
      expect(text({ lent, ...change }, { takes }).split("\n")[0]).toBe(`pushes: ${said}`);
    // They are its own for a moment, as what the standby did comes here.
    const brings = { lent, works: true, brings: true };
    const why = { prepared: { version: "1.2.3", sent: "s1", why: "no" } };
    for (const [change, takes, said] of [
      [{ stands }, false, "this machine's in a moment, as what its standby did comes here"],
      [{}, true, "this machine's for a moment, as what its standby did comes here"],
      [why, true, "this machine's until its standby can start"],
      [{ wrong: "no answer" }, true, "this machine's, while its starter doesn't answer: they are handed over"],
    ] as const) {
      const lines = text({ ...brings, ...change }, { takes }).split("\n");
      expect([lines[0], lines[1]?.startsWith("standby: ")]).toEqual([`pushes: ${said}`, true]);
    }
    const deaf = text(brings, { hears: [] }).split("\n");
    expect(deaf[0]).toBe("pushes: this machine's until its standby hears a push again");
  });

  it("is how it is now", () => {
    const stands = { since: NOW - 300_000, why: null, jobs: null };
    for (const [change, said] of [
      [{}, "ready, with Towerline 1.2.3"],
      [{ prepared: null }, "not ready yet: it is being prepared"],
      [{ prepared: { version: "1.2.3", sent: "s1", why: "no such\nversion" } }, "it can't start: no such?version"],
      [{ paused: true }, "paused: it takes over no more, until `towerline router resume`"],
      [
        { paused: true, owes: true },
        "paused: it takes over no more, until `towerline router resume`; what it did is on its way here",
      ],
      [{ owes: true }, "ready, with Towerline 1.2.3; what it did is on its way here"],
      [{ stands, owes: true, paused: true }, "there for 5 min"],
      [{ stands: { ...stands, jobs: { running: 4, waiting: 2 } } }, "there for 5 min: 4 jobs run there, 2 wait"],
      [{ stands: { ...stands, why: "no\u001b[1mroom" } }, "there for 5 min, and it doesn't work: no?[1mroom"],
      [{ wrong: "it answers 500", stands }, "not known: its starter doesn't answer (it answers 500)"],
    ] as [Partial<StandbyView>, string][])
      expect(text(change).split("\n")[1]).toBe(`standby: ${said}`);
  });

  it("is on which machine, and what else is set up", () => {
    const lines = (change: Partial<StandbyView> | null, places: RouterView["places"], made?: { version: string }) => {
      const its = { schema: 1, takes: true, keys: null, hears: HEARS, missing: [], places } as const;
      const view: RouterView = { ...its, standby: change === null ? null : standby(change) } as never;
      return routerText(view, NOW, made as never)
        .split("\n")
        .slice(1, -1);
    };
    const [phone, cloudflare] = [
      { machine: "phone", inUse: true, isThere: true, why: null },
      { machine: null, inUse: false, isThere: true, why: null },
    ];
    const starter = "starter: https://its.example, on phone, which answered 20 s ago";
    const [ready, hears] = ["standby: ready, with Towerline 1.2.3", "hears: the pushes of web"];
    expect(lines({ machine: "phone" }, [phone])).toEqual([ready, starter, hears]);
    // The version of the one on Cloudflare is nothing of the one on a machine.
    const old = { version: "0.1.0" };
    expect(lines({ machine: "phone" }, [phone, cloudflare], old).join("\n")).not.toContain("0.1.0");
    // With none in use there, something of it is there all the same.
    const cut =
      "one on Cloudflare was cut short: `towerline router add cloudflare` goes on, `router remove cloudflare` deletes it";
    expect(lines({ machine: "phone" }, [phone], old)).toEqual([ready, starter, cut, hears]);
    expect(lines(null, [{ ...phone, inUse: false, isThere: false }], old)).toEqual([
      ...["standby on phone: it isn't there yet", cut],
    ]);
    expect(lines({ machine: "phone" }, [{ ...phone, why: "it left\n10.0.0.7" }, cloudflare])).toEqual([
      ...[ready, starter, "on phone: it left?10.0.0.7"],
      ...["also set up: one on Cloudflare, which `towerline router use cloudflare` changes over to", hears],
    ]);
    const asked = { ...phone, inUse: false, isThere: false };
    expect(
      lines({}, [
        { ...cloudflare, inUse: true },
        { ...asked, why: "it wasn't heard yet" },
      ]),
    ).toEqual([
      ...[ready, "starter: https://its.example, which answered 20 s ago"],
      ...["standby on phone: it isn't there yet: it wasn't heard yet", hears],
    ]);
    expect(
      lines({}, [
        { ...cloudflare, inUse: true },
        { ...asked, isThere: true },
      ]),
    ).toContain("also set up: one on phone, which `towerline router use phone` changes over to");
    // Asked for, and not there yet: there is no starter.
    expect(lines(null, [asked])).toEqual(["standby on phone: it isn't there yet"]);
    // An agent from before says neither which machine, nor where else.
    const older = { ...standby(), machine: undefined, stood: undefined };
    const view = { schema: 1, takes: true, keys: null, hears: HEARS, missing: [], standby: older } as never;
    expect(routerText(view, NOW, { version: VERSION } as never)).not.toMatch(/undefined|phone|cut short/);
    const day = 24 * 3600_000;
    expect(lines({ machine: "phone", tokenEnds: NOW + day }, [phone]).at(-1)).toBe(
      "its GitHub token ends in 24 h: renew it on phone",
    );
  });

  it("is where its starter is, and which projects it doesn't hear", () => {
    const missing = [{ project: "we\nb", why: "its settings can't be read now\u001b" }];
    const hears = ["web", "a\npi"].map((project) => ({ project, repo: "" }));
    expect(text({}, { hears, missing }).split("\n").slice(2)).toEqual([
      "starter: https://its.example, which answered 20 s ago",
      "hears: the pushes of web, a?pi",
      "doesn't hear: those of we?b: its settings can't be read now?",
      "",
    ]);
    const day = 24 * 3600_000;
    const next = ": make another, and `towerline router add cloudflare` takes it";
    for (const [left, said] of [
      [90 * day, "ends in 90 d"],
      [14 * day, "ends in 14 d"],
      [6 * day, `ends in 6 d${next}`],
      [0, `has ended${next}`],
    ] as const)
      expect(
        text({ tokenEnds: NOW + left })
          .split("\n")
          .at(-2),
      ).toBe(`its GitHub token ${said}`);
    expect(text({ heard: null })).toContain("starter: https://its.example\n");
    expect(text({ address: null, wrong: "it isn't JSON" })).not.toContain("starter: ");
  });
});
