import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, startAgent } from "../../src/agent.ts";
import { withoutGitEnv } from "../../src/checkout.ts";
import { cli } from "../../src/cli.ts";
import { AgentClient } from "../../src/client.ts";
import { Access, startDashboard } from "../../src/dashboard.ts";
import { findRouters } from "../../src/find.ts";
import { joinRouter } from "../../src/join.ts";
import type { MachinesView } from "../../src/machines.ts";
import { paths } from "../../src/paths.ts";
import { realSystem, type System } from "../../src/system.ts";
import { freePort } from "../port.ts";
import { until } from "../until.ts";
import { type Hand, Page, startBrowser } from "./page.ts";

/*
 * The dashboard's own code (`src/web/app.js`) in a real browser, against an agent of its own: `pnpm check:dashboard`
 * (docs/plan/interfaces.md › The dashboard). Not a `*.test.ts`: a machine without a browser runs all the others.
 */

let root: string;
let agents: Agent[];
let pages: Page[];
const home = (name: string) => join(root, name);
const WEB = "https://example.com/acme/web.git";
const API = "https://example.com/acme/api.git";

beforeAll(startBrowser);
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tl-web-"));
  [agents, pages] = [[], []];
});
afterEach(async () => {
  const errors = pages.flatMap((page) => page.errors);
  for (const page of pages) page.close();
  await Promise.all(agents.map((agent) => agent.stop()));
  rmSync(root, { recursive: true, force: true });
  // Whatever the test saw: one of the page's scripts failed.
  expect(errors).toEqual([]);
});

const client = (name = "mac") => new AgentClient(paths(home(name)).socket);
async function post<T>(path: string, body: unknown = {}): Promise<T> {
  const res = await client().request("POST", path, body);
  expect(res.status).toBe(200);
  return (await res.json()) as T;
}
/** An agent of a machine called `name`, with no cloud target: none asks for a credential of this machine's user. */
function machine(name: string, dashboardPort = 0): Agent {
  const network = { name, addresses: async () => [], holdMs: 100, retryMs: 10, listenAgainMs: 20 };
  const targets = { targets: [], targetsFrom: "TOWERLINE_TARGETS" };
  const agent = startAgent({ dir: home(name), dashboardPort, ...targets, network });
  agents.push(agent);
  return agent;
}
const dashboard = () => post<{ url: string; open: string }>("/v1/dashboard");
/** A page of the browser at an address: a new one each time, as a tab just opened. */
async function open(url: string, hand?: Hand): Promise<Page> {
  const page = new Page(hand);
  pages.push(page);
  await page.goto(url);
  return page;
}
/** The dashboard of the machine `mac`, at one of its pages. */
async function mac(at = "/", hand?: Hand): Promise<Page> {
  machine("mac");
  const page = await open((await dashboard()).open, hand);
  await page.sees("Runs");
  if (at !== "/") await page.follow(at);
  return page;
}
/**
 * `towerline run` of a shell script: its exit code, once it ended. In the background (`detached`), as a push runs its jobs,
 * it is a job of a commit, whose log the agent has.
 */
async function run(
  name: string,
  script: string,
  { project = "web", branch = "main", repo = WEB } = {},
  detached = false,
) {
  const sys: System = {
    ...realSystem(),
    env: { ...withoutGitEnv(process.env), TOWERLINE_HOME: home("mac"), TOWERLINE_NOTIFY: "0", TOWERLINE_JOB: "" },
    cwd: detached ? repository() : root,
    self: [process.execPath, join(import.meta.dir, "..", "..", "src", "main.ts")],
  };
  const of = [
    "--project",
    project,
    "--branch",
    branch,
    "--repo",
    repo,
    "--name",
    name,
    ...(detached ? ["--detach"] : []),
  ];
  return cli(["run", ...of, "--", "sh", "-c", script], { out: () => {}, err: () => {} }, sys);
}
/** A git repository with one commit. */
function repository(): string {
  const repo = join(root, "web");
  mkdirSync(repo);
  const git = (...args: string[]) => {
    const as = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    const done = Bun.spawnSync(["git", "-C", repo, ...as, ...args], { env: withoutGitEnv(process.env) });
    if (done.exitCode !== 0) throw new Error(done.stderr.toString());
  };
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "one");
  return repo;
}
const machines = async () => ((await (await client().request("GET", "/v1/machines")).json()) as MachinesView).machines;

describe("the key", () => {
  it("is taken from the address, which has it no more, and is kept for the next time", async () => {
    machine("mac");
    const { url, open: ticket } = await dashboard();
    const key = url.split("#key=")[1] as string;
    const page = await open(ticket);
    await page.sees("Runs");
    expect(await page.address()).toBe("/#/");
    expect(await page.kept()).toEqual({ "towerline-key": key });
    await page.reload();
    await page.sees("Nothing runs or waits");
    // The address with the key itself does too, and back leads to no address with it.
    const other = await open(url);
    await other.sees("Runs");
    expect(await other.address()).toBe("/#/");
    const plain = await open(new URL("/#/", url).href);
    expect(await other.js("history.length")).toBe(await plain.js("history.length"));
    // A ticket is good once: it says what to do.
    const used = await open(ticket);
    await used.sees(
      "this address was used already, or is older than a minute: open it again with `towerline dashboard`",
    );
    expect(await used.address()).toBe("/#/");
  });

  it("that isn't the agent's shows nothing of it, and says what to do", async () => {
    machine("mac");
    const { url } = await dashboard();
    const page = await open(url.replace(/[0-9a-f]{64}$/, "0".repeat(64)));
    await page.sees("this page's key is not the agent's: open it again with `towerline dashboard`");
    expect(await page.text("#view")).not.toContain("Nothing runs or waits");
  });
});

describe("the agent", () => {
  it("stops while its page is open, which says since when and keeps what it said, then comes back", async () => {
    const access = new Access("ab".repeat(32));
    const port = await freePort();
    machine("mac");
    // The page alone, of a server that goes away and comes back with its key: what an agent gives it doesn't matter here.
    const source = {
      ls: () => {
        throw new Error("not asked");
      },
      machines: () => ({ schema: 1 as const, machines: [] }),
      now: Date.now,
    } as unknown as Parameters<typeof startDashboard>[0];
    let server = startDashboard(source, { port, access });
    try {
      const page = await open(`http://127.0.0.1:${port}/#key=${access.key}`);
      await page.follow("/machines");
      await page.sees("Machines", "h1");
      expect(await page.shown("#lost")).toBe(false);
      await server.stop();
      await until("it to say so", () => page.shown("#lost"));
      expect(await page.text("#lost")).toMatch(
        /The agent stopped answering at [\d:]+\. This page shows what it said at/,
      );
      expect(await page.text("h1")).toBe("Machines");
      server = startDashboard(source, { port, access });
      await until("it to be back", async () => !(await page.shown("#lost")));
      expect(await page.text("#updated")).toMatch(/^Updated \d\d:\d\d:\d\d$/);
    } finally {
      await server.stop();
    }
  });

  it("that started again has another key: the page says how to open it", async () => {
    const port = await freePort();
    const first = machine("mac", port);
    const page = await open((await dashboard()).open);
    await page.sees("Nothing runs or waits");
    await first.stop();
    agents = [];
    machine("mac", port);
    await dashboard();
    await page.sees("this page's key is not the agent's: open it again with `towerline dashboard`");
    const again = await open((await dashboard()).open);
    await again.sees("Nothing runs or waits");
  });
});

for (const hand of ["pointer", "keyboard"] as const) {
  describe(`with the ${hand}`, () => {
    it("the runs are filtered, and a filter being typed stays through a refresh", async () => {
      const page = await mac("/", hand);
      expect(await run("unit", "true")).toBe(0);
      expect(await run("lint", "exit 3", { branch: "fix" })).toBe(3);
      expect(await run("e2e", "true", { project: "api", repo: API })).toBe(0);
      await page.look();
      await page.sees("3 jobs in", ".count");
      await page.use("nav[aria-label='State'] a[href*='state=failed']");
      await page.sees("1 job in", ".count");
      expect(await page.address()).toMatch(/[?&]state=failed(&|$)/);
      expect(await page.text("table.runs")).toContain("lint");
      expect(await page.text("table.runs")).not.toContain("unit");
      await page.use("nav[aria-label='State'] a:first-child");
      await page.sees("3 jobs in", ".count");
      // Typed, and not chosen yet: a refresh that has news leaves it, and what has the focus.
      await page.fill("input[name='name']", "e2");
      expect(await run("later", "true")).toBe(0);
      await page.look();
      await page.sees("4 jobs in", ".count");
      expect(await page.value("input[name='name']")).toBe("e2");
      expect(await page.focus()).toBe("name");
      await page.press("Enter");
      await page.sees("1 job in", ".count");
      expect(await page.address()).toMatch(/[?&]name=e2(&|$)/);
      expect(await page.text("table.runs")).toContain("e2e");
      expect(await page.focus()).toBe("name");
    });

    it("a run's log is followed to its end", async () => {
      const page = await mac("/", hand);
      const go = join(root, "go");
      // It ends by itself once the test is over, however that ends.
      const script = `echo first; while [ -d '${root}' ] && [ ! -e '${go}' ]; do sleep 0.05; done; echo last; exit 4`;
      expect(await run("slow", script, {}, true)).toBe(0);
      const queue = agents[0]?.queue;
      const job = await until("it to run", () => queue?.list("running")[0]);
      await page.look();
      await page.sees("slow");
      await page.use(`a[href='#/runs/${job.id}']`);
      await page.sees("first", "#log");
      expect(await page.text("#log")).not.toContain("last");
      writeFileSync(go, "");
      await until("it to end", () => queue?.get(job.id)?.state === "failed");
      await page.sees("last", "#log");
      await page.look();
      await page.sees("Failed", "#view");
      expect((await page.text("#log")).match(/first/g)).toHaveLength(1);
      // Another page has no log beside it.
      await page.use("header nav a[data-page='queue']");
      await page.sees("Queue", "h1");
      expect(await page.shown("#log-part")).toBe(false);
    });

    it("a setting is saved, one refused keeps what was typed, and a refresh leaves the one being changed", async () => {
      const page = await mac("/settings", hand);
      const kept = () => (JSON.parse(readFileSync(paths(home("mac")).config, "utf8")) as { slots?: number }).slots;
      await page.sees("Local slots");
      await page.fill("input[name='slots']", "5");
      // Another save meanwhile, from a terminal: the page takes the rest of it, and leaves what is being typed.
      await post("/v1/config", { slots: 3 });
      await page.look();
      await page.sees("of 3", "[data-part='use']");
      expect(await page.value("input[name='slots']")).toBe("5");
      expect(kept()).toBe(3);
      await page.use("form[data-setting='slots'] [name='save']");
      await page.sees("Saved. The agent has 5 slots now.", "#slots-said");
      expect(kept()).toBe(5);
      await page.use("form[data-setting='slots'] [name='more']");
      await page.use("form[data-setting='slots'] [name='save']");
      await page.sees("Saved. The agent has 6 slots now.", "#slots-said");
      expect(kept()).toBe(6);
      await page.fill("input[name='router']", "not-a-code");
      await page.press("Enter");
      await page.sees("Not saved: ", "#router-said");
      expect(await page.value("input[name='router']")).toBe("not-a-code");
      expect(await page.js("document.querySelector(\"input[name='router']\").getAttribute('aria-invalid')")).toBe(
        "true",
      );
      // Still there once the page was asked for again.
      const at = await page.text("#updated");
      await until("a refresh", async () => (await page.text("#updated")) !== at);
      expect(await page.value("input[name='router']")).toBe("not-a-code");
      expect(await page.text("#router-said")).toContain("Not saved: ");
    });

    it("a machine is added, approved by its number, limited, renamed and removed", async () => {
      const page = await mac("/machines", hand);
      expect(await run("unit", "true")).toBe(0);
      expect(await run("e2e", "true", { project: "api", repo: API })).toBe(0);
      const port = await freePort();
      await post("/v1/config", { listen: `127.0.0.1:${port}` });
      await page.use("button[data-machines='add']");
      await page.sees("towerline join tl_", "#join-code");
      const code = (await page.text("#join-code pre")).replace("towerline join ", "");
      // The code is in this page's memory alone: not in its address, not kept, and gone once it is loaded again.
      expect(await page.address()).toMatch(/^\/#\/machines\?join=[0-9a-f-]{36}$/);
      expect(Object.keys(await page.kept())).toEqual(["towerline-key"]);
      await page.reload();
      await page.sees("Only the page that added it shows its code", "#join-code");
      expect(await page.js("document.documentElement.outerHTML")).not.toContain(code);
      await page.use(".bar.top a[href='#/machines']");
      await page.use("button[data-machines='add']");
      await page.sees("towerline join tl_", "#join-code");
      // The other machine asks by name: its person reads its number, and types it here.
      const phone = person("phone");
      const find: typeof findRouters = (name, at) => findRouters(name, at, { to: "127.0.0.1", waitMs: 1000 });
      const joined = joinRouter([`mac:${port}`], phone.io, phone.sys, find);
      const number = await until("its number", () =>
        / Type this number on \S+: ([0-9]{3} [0-9]{3})\n/.exec(phone.said.err),
      );
      await page.sees("A machine asks to join");
      expect(await page.js("document.body.textContent")).not.toContain(number[1]);
      await page.fill("#number", (number[1] as string).endsWith("0") ? "000 001" : "000 000");
      await page.press("Enter");
      await page.sees("That isn't its number", "#number-said");
      expect(await machines()).toHaveLength(1);
      await page.fill("#number", number[1] as string);
      await page.use("form[data-machines='number'] [name='check']");
      await page.sees("Now say yes on the new machine");
      machine("phone");
      phone.type("y");
      expect(await joined).toBe(0);
      const name = await until("it to be there", async () => (await machines())[1]?.name);
      await page.sees(`${name} joined.`);
      await page.use(".bar.top a[href='#/machines']");
      // Limited to one project.
      await page.use(`a[href='#/machines?limit=${name}']`);
      await page.choose("input[name='may'][value='only']");
      await page.choose(`input[name='only'][value='${WEB}']`);
      await page.use("form[data-machines='limit'] [name='save']");
      await until("it to be limited", async () => (await machines())[1]?.projects?.length === 1);
      expect((await machines())[1]?.projects).toEqual([WEB]);
      await page.sees("web", `tr[data-key='${name}'] .may`);
      // Renamed.
      await page.use(`a[href='#/machines?rename=${name}']`);
      await page.fill("input[name='name']", "pixel");
      await page.use("form[data-machines='rename'] [name='save']");
      await page.sees("pixel", "tr[data-key='pixel']");
      expect((await machines())[1]?.name).toBe("pixel");
      // Removed, once it was asked again: not by leaving it.
      await page.use("a[href='#/machines?remove=pixel']");
      await page.sees("Remove pixel?");
      await page.use("tr.ask a[href='#/machines']");
      await until("the question to go", async () => !(await page.text("#view")).includes("Remove pixel?"));
      expect(await machines()).toHaveLength(2);
      await page.use("a[href='#/machines?remove=pixel']");
      await page.use("tr.ask button[name='remove']");
      await until("it to be gone", async () => (await machines()).length === 1);
      await until("it to go from the page", async () => !(await page.text("#view")).includes("pixel"));
    });
  });
}

/** A person at the terminal of another machine: what it says, and what they type when it asks. */
function person(name: string) {
  const said = { out: "", err: "" };
  const io = { out: (t: string) => (said.out += t), err: (t: string) => (said.err += t) };
  const lines: (string | undefined)[] = [];
  const asked: ((line: string | undefined) => void)[] = [];
  const sys: System = {
    ...realSystem(),
    env: { TOWERLINE_HOME: home(name), TOWERLINE_TARGETS: "" },
    platform: "none",
    terminal: () => true,
    line: () =>
      lines.length > 0 ? Promise.resolve(lines.shift()) : new Promise((resolve) => void asked.push(resolve)),
  };
  const type = (line: string) => {
    const next = asked.shift();
    if (next === undefined) lines.push(line);
    else next(line);
  };
  return { said, io, sys, type };
}
