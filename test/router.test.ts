import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, startAgent } from "../src/agent.ts";
import type { AgentInfo } from "../src/api.ts";
import { keepBack } from "../src/back.ts";
import type { RouterView, StandbyView } from "../src/beats.ts";
import { checkoutsOf, REPOSITORY_FILE } from "../src/checkout.ts";
import { cli, EXIT } from "../src/cli.ts";
import { AgentClient } from "../src/client.ts";
import { paths } from "../src/paths.ts";
import { routerText } from "../src/router.ts";
import { hashOf } from "../src/starterapi.ts";
import { Store } from "../src/store.ts";
import { realSystem } from "../src/system.ts";
import { keepTold } from "../src/takeback.ts";
import type { LsExtra } from "../src/views.ts";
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
const setUp = () => writeFileSync(file(), JSON.stringify({ address: told.address, key: KEY }), { mode: 0o600 });

describe("towerline router", () => {
  it("says that no standby is set up, and has none to pause", async () => {
    starts();
    expect(await router()).toEqual({
      ...{ code: EXIT.ok, err: "", out: "pushes: this machine's\nstandby: none is set up\n" },
    });
    const { out, ...rest } = await router("status", "--json");
    expect([rest, JSON.parse(out)]).toEqual([
      { code: EXIT.ok, err: "" },
      { schema: 1, takes: true, standby: null, hears: [], missing: [] },
    ]);
    for (const what of ["pause", "resume"])
      expect(await router(what)).toEqual({
        ...{ code: EXIT.error, out: "", err: "towerline router: no standby is set up from this machine\n" },
      });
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
    const ready = { on: null, takes: true, paused: false, is: "ready" as const };
    const rest = { since: null, why: null, short: 0, tokenEnds: null };
    await until("the pushes to be its", async () => (await says())?.takes === true);
    expect(await says()).toEqual({ ...ready, ...rest });
    const { url } = (await (await client.request("POST", "/v1/dashboard")).json()) as { url: string };
    const { origin, hash } = new URL(url);
    const authorization = `Bearer ${hash.slice("#key=".length)}`;
    const pause = async (paused: boolean) => {
      const headers = { authorization, origin };
      const res = await fetch(`${origin}/api/machines/standby`, {
        method: "POST",
        body: JSON.stringify({ paused }),
        headers,
      });
      return [res.status, await res.text()];
    };
    // Its starter has heard of it by the time it is answered.
    expect(await pause(true)).toEqual([200, "{}"]);
    expect(await says()).toEqual({ ...ready, ...rest, paused: true, is: "paused" });
    expect(told.beats.at(-1)?.stand).toBe(false);
    const page = await (await fetch(`${origin}/api/router`, { headers: { authorization } })).text();
    expect(page).toContain("<b>Paused.</b>");
    expect(await pause(false)).toEqual([200, "{}"]);
    expect((await says())?.is).toBe("ready");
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
      { prepared: { version: "0.32.0", sent: "4be01c77d2f9", keys: { lacks: {}, ends: 1829930000000 } } },
    ];
    // A project that ran something here, and whose settings watch no branch.
    const root = join(dir, "docs");
    mkdirSync(join(root, ".towerline"), { recursive: true });
    writeFileSync(join(root, ".towerline", "towerline.yml"), "jobs:\n  ci/check: { run: make }\n");
    const its = checkoutsOf(paths(dir).checkouts, "docs", root);
    mkdirSync(its, { recursive: true, mode: 0o700 });
    writeFileSync(join(its, REPOSITORY_FILE), JSON.stringify({ project: "docs", root }));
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

  it("keeps it for a starter that doesn't answer, and says that it wasn't told", async () => {
    setUp();
    told.answers = [new Error("broken")];
    starts();
    const { code, err } = await router("pause");
    expect([code, err]).toEqual([
      EXIT.error,
      expect.stringContaining("its starter doesn't know yet, and is told once"),
    ]);
    expect(JSON.parse(readFileSync(file(), "utf8")).paused).toBe(true);
    // The next beat says it.
    told.answers = [{}];
    const client = new AgentClient(paths(dir).socket);
    await client.request("POST", "/v1/router");
    expect(told.beats.at(-1)?.stand).toBe(false);
    expect((await client.request("DELETE", "/v1/router")).status).toBe(405);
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
  });
});

describe("what it says of a standby", () => {
  const NOW = 1_000_000_000;
  const HEARS = [{ project: "web", repo: "https://github.com/acme/web.git" }];
  const standby = (change: Partial<StandbyView> = {}): StandbyView => ({
    ...{ address: "https://its.example", paused: false, heard: NOW - 20_000, wrong: null, stands: null, owes: false },
    ...{ prepared: { version: "1.2.3", sent: "s1", why: null }, tokenEnds: null, ...change },
  });
  const text = (change: Partial<StandbyView>, more: Partial<RouterView> = {}) =>
    routerText({ schema: 1, takes: true, hears: HEARS, missing: [], ...more, standby: standby(change) }, NOW);

  it("is whose the pushes are", () => {
    const pushes = (takes: boolean, wrong: string | null, stands: StandbyView["stands"] = null) =>
      text({ wrong, stands }, { takes }).split("\n")[0];
    expect(pushes(true, "no answer")).toBe("pushes: this machine's");
    expect(pushes(false, null)).toBe("pushes: this machine's in a moment");
    expect(pushes(false, null, { since: 1, why: null })).toBe(
      "pushes: its standby's, and this machine's again in a minute",
    );
    expect(pushes(false, "no answer")).toBe(
      "pushes: this machine's once its starter answers, or a minute after it doesn't",
    );
  });

  it("is how it is now", () => {
    const stands = { since: NOW - 300_000, why: null };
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
      [{ stands: { ...stands, why: "no\u001b[1mroom" } }, "there for 5 min, and it doesn't work: no?[1mroom"],
      [{ wrong: "it answers 500", stands }, "not known: its starter doesn't answer (it answers 500)"],
    ] as [Partial<StandbyView>, string][])
      expect(text(change).split("\n")[1]).toBe(`standby: ${said}`);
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
