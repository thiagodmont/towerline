import { afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, startAgent } from "../../src/agent.ts";
import { withoutGitEnv } from "../../src/checkout.ts";
import { cli } from "../../src/cli.ts";
import { AgentClient } from "../../src/client.ts";
import { CloudSettings } from "../../src/clouds.ts";
import { Access, startDashboard } from "../../src/dashboard.ts";
import { findRouters } from "../../src/find.ts";
import { joinRouter } from "../../src/join.ts";
import { placeOfKey } from "../../src/keys.ts";
import { Machines, type MachinesView } from "../../src/machines.ts";
import type { Job, JobRequest, Status, Target } from "../../src/model.ts";
import { paths } from "../../src/paths.ts";
import type { PushedJob } from "../../src/pushed.ts";
import { Keys, SavedKeys, type Vault } from "../../src/savedkeys.ts";
import type { Beat } from "../../src/starter.ts";
import { hashOf } from "../../src/starterapi.ts";
import { realSystem, type System } from "../../src/system.ts";
import { VERSION } from "../../src/version.ts";
import { lsView } from "../../src/views.ts";
import { Account } from "../fixtures/account.ts";
import { Clock, hostsWith } from "../fixtures/hosts.ts";
import { info, lsAt, pushed } from "../fixtures/jobs.ts";
import { PACE } from "../fixtures/pair.ts";
import { Told } from "../fixtures/told.ts";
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
/** What a test put in the place of a global: put back after it. */
let spies: { mockRestore(): void }[] = [];
const home = (name: string) => join(root, name);
/** How Towerline is started, by a command and by the agent. */
const self = [process.execPath, join(import.meta.dir, "..", "..", "src", "main.ts")];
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
  for (const spy of spies.splice(0)) spy.mockRestore();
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
function machine(name: string, dashboardPort = 0, more: Partial<Parameters<typeof startAgent>[0]> = {}): Agent {
  const network = { name, addresses: async () => [], holdMs: 100, retryMs: 10, listenAgainMs: 20 };
  const targets = { targets: [], clouds: new CloudSettings({ TOWERLINE_TARGETS: "" }, {}, "") };
  const agent = startAgent({ dir: home(name), dashboardPort, self, ...targets, network, ...more });
  agents.push(agent);
  return agent;
}
const dashboard = (page?: string) =>
  post<{ url: string; open: string }>("/v1/dashboard", page === undefined ? {} : { page });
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
  return towerline(["run", ...of, "--", "sh", "-c", script], detached ? repository() : root);
}
/** A command of Towerline's in a folder: its exit code. */
function towerline(args: readonly string[], cwd: string): Promise<number> {
  const env = { ...withoutGitEnv(process.env), TOWERLINE_HOME: home("mac"), TOWERLINE_NOTIFY: "0", TOWERLINE_JOB: "" };
  return cli(args, { out: () => {}, err: () => {} }, { ...realSystem(), env, cwd, self });
}
/** A git repository with one commit, of these files. */
function repository(files: Record<string, string> = {}): string {
  const repo = join(root, "web");
  mkdirSync(repo);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(repo, name, ".."), { recursive: true });
    writeFileSync(join(repo, name), text);
  }
  const git = (...args: string[]) => {
    const as = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    const done = Bun.spawnSync(["git", "-C", repo, ...as, ...args], { env: withoutGitEnv(process.env) });
    if (done.exitCode !== 0) throw new Error(done.stderr.toString());
  };
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", WEB);
  git("add", "-A");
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
      ls: () => ({ running: 0, queued: 0, targets: [] }),
      settings: () => {
        throw new Error("not known here");
      },
      machines: () => ({ schema: 1 as const, machines: [] }),
      now: Date.now,
    } as unknown as Parameters<typeof startDashboard>[0];
    let server = startDashboard(source, { port, access });
    try {
      const page = await open(`http://127.0.0.1:${port}/#key=${access.key}`);
      await page.follow("/router");
      await page.sees("Router", "h1");
      expect(await page.shown("#lost")).toBe(false);
      await server.stop();
      await until("it to say so", () => page.shown("#lost"));
      expect(await page.text("#lost")).toMatch(
        /The agent stopped answering at [\d:]+\. This page shows what it said at/,
      );
      expect(await page.text("h1")).toBe("Router");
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

describe("what was pushed from here", () => {
  const [, , , job] = (pushed as { jobs: PushedJob[] }).jobs as [PushedJob, PushedJob, PushedJob, PushedJob];
  /** A dashboard whose router answers so when it is asked for the job's log from there on. */
  const routed = (logFrom: (from: number) => Response) =>
    startDashboard(
      {
        ...{ ls: () => lsView(info, []), machines: () => ({ schema: 1 as const, machines: [] }), now: () => lsAt },
        queue: { list: () => [], history: () => [], get: () => undefined },
        pushed: async () => pushed,
        ofPushed: async (_: string, what: "log" | undefined, from: string) =>
          what === undefined ? Response.json({ router: "studio", job }) : logFrom(Number(from)),
      } as unknown as Parameters<typeof startDashboard>[0],
      { access: new Access("ab".repeat(32)) },
    );

  it("has a page, and a log that is followed to its end, from its router", async () => {
    // A long log, which comes in parts, and whose end is written while the page is open.
    let text = "x".repeat(99).concat("\n").repeat(6000);
    let done = false;
    const server = routed((from) => {
      const part = Buffer.from(text).subarray(from, from + 256 * 1024);
      const next = from + part.length;
      const headers = {
        "x-log-from": `${from}`,
        "x-log-next": `${next}`,
        "x-log-done": done && next === text.length ? "1" : "0",
      };
      return new Response(part, { headers });
    });
    try {
      const page = await open(server.url());
      await page.sees("Pushed from here on the router studio");
      await page.use(`a[href='#/pushed/${job.id}']`);
      await page.sees("ci/types", "h1");
      await page.sees("Pushed from here, on the router studio");
      const length = () => page.js<number>("document.querySelector('#log').textContent.length");
      await until("all of it so far", async () => (await length()) === text.length);
      text += "the end\n";
      done = true;
      await page.sees("the end", "#log");
      expect(await length()).toBe(text.length);
      expect(await page.js('document.querySelector("header nav a[aria-current]")?.dataset.page')).toBe("runs");
    } finally {
      await server.stop();
    }
  });

  it("is asked for its log no faster than any other's by a router that says the same part again and again", async () => {
    let asks = 0;
    const server = routed(() => {
      asks++;
      return new Response("x".repeat(256 * 1024), { headers: { "x-log-from": "0", "x-log-next": "0" } });
    });
    try {
      const page = await open(server.url());
      await page.use(`a[href='#/pushed/${job.id}']`);
      await until("its log is asked for", async () => asks > 0);
      await Bun.sleep(2_500);
      // Once a second; at once each time, it would be many more.
      expect(asks).toBeLessThanOrEqual(4);
    } finally {
      await server.stop();
    }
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

    it("the jobs to come are unfolded, and one that failed is run again", async () => {
      const page = await mac("/", hand);
      await post("/v1/config", { slots: 2 });
      const go = join(root, "go");
      const waits = `while [ -d '${root}' ] && [ ! -e '${go}' ]; do sleep 0.05; done; exit 3`;
      const later = [1, 2, 3, 4, 5].map(
        (n) => `  l${n}: { needs: first, runs-on: ubuntu-latest, steps: [{ run: "true" }] }`,
      );
      const yml = `on: push\njobs:\n  first: { runs-on: ubuntu-latest, steps: [{ run: "${waits}" }] }\n${later.join("\n")}\n`;
      const repo = repository({
        ".towerline/workflows/ci.yml": yml,
        ".towerline/towerline.yml": "sets: { all: [ci/first, ci/l1, ci/l2, ci/l3, ci/l4, ci/l5] }\n",
      });
      expect(await towerline(["run", "--detach", "--project", "web", "--set", "all"], repo)).toBe(0);
      const queue = agents[0]?.queue;
      const job = await until("it to run", () => queue?.list("running")[0]);
      await page.look();
      await page.sees("2 more to come");
      await page.sees("to come, after ci/first");
      expect(await page.shown("li.rest")).toBe(false);
      await page.use("button.more");
      expect(await page.shown("li.rest")).toBe(true);
      expect(await page.text("li.rest")).toContain("ci/l5");
      // A refresh that has news keeps it as it was left, and the keyboard where it was.
      expect(await run("unit", "true")).toBe(0);
      await page.look();
      await page.sees("1 job in", ".count");
      expect(await page.shown("li.rest")).toBe(true);
      expect(await page.js("document.activeElement.className")).toBe("more");
      await page.use("button.more");
      expect(await page.shown("li.rest")).toBe(false);
      writeFileSync(go, "");
      await until("it to end", () => queue?.get(job.id)?.state === "failed");
      await until("those to come to be skipped", async () => {
        await page.look();
        return !(await page.text("#view")).includes("to come");
      });
      // Its page has it run again, then says how that goes, where the focus is.
      await page.js(`location.hash = "#/runs/${job.id}"`);
      await page.sees("Run again on Local", ".again");
      await page.use("button[data-again]");
      await page.sees("again: ", ".again");
      expect(await page.js("document.activeElement.closest('.again') !== null")).toBe(true);
      const newer = await until("the new one to end", () => queue?.list("failed").find(({ id }) => id !== job.id));
      expect(newer).toMatchObject({ name: "ci/first", commit: job.commit });
      await page.look();
      await page.sees(`It ran again: ${newer.id}, failed, exit 3`, ".again");
      // Left while it was asked for: the page gone to is shown, and goes on being asked for.
      await page.use(".again a");
      await page.sees("Run again on Local", ".again");
      await page.js("document.querySelector('button[data-again]').click(), (location.hash = '#/router')");
      await page.sees("Router", "h1");
      const seen = await page.text("#updated");
      await until("it to be asked for again", async () => (await page.text("#updated")) !== seen);
      const last = await until("the last one to end", () =>
        queue?.list("failed").find(({ id }) => id !== job.id && id !== newer.id),
      );
      await page.js(`location.hash = "#/runs/${last.id}"`);
      await page.sees("Run again on Local", ".again");
      // One that can't be says why, through a refresh, until it is asked again.
      rmSync(repo, { recursive: true, force: true });
      await page.use("button[data-again]");
      const why = "It doesn't run again: can't run web › ci/first again: no repository known here has";
      await page.sees(why, ".again [role='status']");
      const at = await page.text("#updated");
      await until("a refresh", async () => (await page.text("#updated")) !== at);
      expect(await page.text(".again [role='status']")).toContain(why);
      expect(await page.js("document.activeElement.hasAttribute('data-again')")).toBe(true);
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

    it("its standby is paused, and takes over again, from the page that its address names", async () => {
      const key = "k".repeat(43);
      const starter = new Told(await hashOf(key));
      starter.answers = [{ prepared: { version: "9.9.9", sent: "4be01c77d2f9" } }];
      const file = paths(home("mac")).starter;
      mkdirSync(home("mac"), { recursive: true, mode: 0o700 });
      writeFileSync(file, JSON.stringify({ address: starter.address, key }), { mode: 0o600 });
      try {
        // The one that is asked for the pushes, as an agent that runs for good is.
        machine("mac", 0, { branches: { self: ["false"], env: {} } });
        const page = await open((await dashboard("machines")).open, hand);
        await page.sees("Router", "h1");
        expect(await page.address()).toBe("/#/router");
        const deaf = "It hears no push, so it takes over nothing.";
        await page.sees(deaf, ".standby");
        const button = "input[data-machines='standby']";
        const ticked = () => page.js(`document.querySelector("${button}").checked`);
        // The picture says it too, and who routes.
        await page.sees("Hears no push", ".map .by");
        await page.sees("Routes now", ".map .routes");
        await page.sees("0 of 1 slot in use", ".map .to");
        // What is being typed elsewhere on the page stays.
        await page.use("a[href='#/router?machine=mac']");
        await page.fill("input[name='labels']", "chrome");
        await page.choose(button);
        await page.sees("Paused. Pushes wait for mac while it is away", ".standby");
        expect([await ticked(), starter.beats.at(-1)?.stand]).toEqual([false, false]);
        await page.sees("Paused", ".map .by");
        // Where the keyboard was, on the box that is there now.
        expect(await page.js(`document.activeElement === document.querySelector("${button}")`)).toBe(true);
        expect(await page.value("input[name='labels']")).toBe("chrome");
        await page.use("a[href='#/router']");
        // Nor is what is typed on the page gone to lost, once a slow answer comes.
        await page.js(`(() => {
          const real = fetch;
          window.held = Promise.withResolvers();
          window.fetch = async (path, options) => {
            const res = await real(path, options);
            if (options.method === "POST") await held.promise;
            return res;
          };
          window.release = () => {
            window.after = 0;
            window.fetch = async (path, options) => {
              const res = await real(path, options);
              after++;
              return res;
            };
            held.resolve();
          };
        })()`);
        await page.choose(button);
        await page.use("a[href='#/router?machine=mac']");
        await page.fill("input[name='labels']", "docker");
        await page.js("release()");
        // It asks for the page again then, and that is dealt with a moment after.
        await until("the answer", async () => ((await page.js("after")) as number) > 0);
        await Bun.sleep(200);
        expect([await ticked(), await page.value("input[name='labels']")]).toEqual([true, "docker"]);
        await page.sees(deaf, ".standby");
        expect(starter.beats.at(-1)?.stand).toBe(true);
        // Nor on a page that a refresh put there, as its tab wasn't seen when it was gone to.
        await page.use("a[href='#/router']");
        await until(
          "no form",
          async () => (await page.js("document.querySelector(\"input[name='labels']\")")) === null,
        );
        const seen = (is: string) =>
          page.js(`(() => {
            Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "${is}" });
            document.dispatchEvent(new Event("visibilitychange"));
          })()`);
        await seen("hidden");
        await page.js("(() => { location.hash = '#/router?machine=mac'; })()");
        await Bun.sleep(100);
        await seen("visible");
        await page.fill("input[name='labels']", "gpu");
        await page.choose(button);
        await page.sees("Paused. Pushes wait for mac while it is away", ".standby");
        expect(await page.value("input[name='labels']")).toBe("gpu");
        await page.choose(button);
        await until(
          "it to take over again",
          async () => (await ticked()) === true && !(await page.text(".standby")).includes("Paused"),
        );
        // With no agent to ask, it is as it was.
        await page.js(`(() => {
          const real = fetch;
          window.answers = () => { window.fetch = real; };
          window.fetch = async () => { throw new Error("no agent"); };
        })()`);
        await page.choose(button);
        await page.sees("The agent didn't answer: try again.", "#standby-said");
        expect(await ticked()).toBe(true);
        await page.js("answers()");
        // One that can't be says why, through a refresh.
        rmSync(file);
        await page.choose(button);
        const why = "No standby is set up from this machine.";
        await page.sees(why, "#standby-said");
        const at = await page.text("#updated");
        await until("a refresh", async () => (await page.text("#updated")) !== at);
        expect(await page.text("#standby-said")).toContain(why);
        // It isn't as it was asked to be, and its box says so.
        expect(await ticked()).toBe(true);
        // The page gone to meanwhile is there, though what it asked for first was from before the answer.
        await page.js(`(() => {
          const real = fetch;
          const [asked, answered] = [Promise.withResolvers(), Promise.withResolvers()];
          window.fetch = async (path, options) => {
            if (path.startsWith("/api/runs")) asked.resolve();
            const res = await real(path, options);
            if (path.startsWith("/api/runs")) await answered.promise;
            else {
              await asked.promise;
              setTimeout(answered.resolve, 200);
            }
            return res;
          };
          document.querySelector("${button}").click();
          location.hash = "#/";
        })()`);
        await page.sees("Runs", "h1");
      } finally {
        await starter.server.stop(true);
      }
    });

    it("its standby is handed the new pushes once that is sure, and they are taken back", async () => {
      const key = "k".repeat(43);
      const starter = new Told(await hashOf(key));
      const prepared = { version: "9.9.9", sent: "4be01c77d2f9" };
      let lent = false;
      let turn = 0;
      const answer = (beat: Beat) => {
        const { on, turn: said } = beat.lend ?? {};
        if (said === turn) {
          turn++;
          lent = on === true;
        }
        const standby = { since: Date.now(), jobs: { running: 1, waiting: 2 } };
        return { prepared, turn, ...(lent ? { yours: false, lent: true as const, standby } : {}) };
      };
      starter.answers = [answer];
      const file = paths(home("mac")).starter;
      mkdirSync(home("mac"), { recursive: true, mode: 0o700 });
      writeFileSync(file, JSON.stringify({ address: starter.address, key }), { mode: 0o600 });
      const kept = () => (JSON.parse(readFileSync(file, "utf8")) as { lent?: number }).lent;
      try {
        const web = { project: "web", root, repo: "https://github.com/acme/web.git", watch: { main: "all" } };
        // Its remote isn't asked.
        const git = async () => ({ code: 1, out: "", err: "no network" });
        machine("mac", 0, { branches: { self: ["false"], env: {}, git, watched: async () => [web] } });
        const page = await open((await dashboard("machines")).open, hand);
        await page.sees("ready with Towerline 9.9.9", ".standby");
        const asks = "a[href='#/router?do=hand-over']";
        const at = () => page.js("document.activeElement.outerHTML");
        await page.use(asks);
        await page.sees("Hand over now?", ".standby");
        expect([await at(), kept()]).toEqual([expect.stringContaining("Hand over now?"), undefined]);
        await page.use(".standby .panel a[href='#/router']");
        await until("the question to be gone", async () => !(await page.text(".standby")).includes("Hand over now?"));
        // Where the keyboard was.
        expect(await at()).toContain("Hand over now…");
        await page.use(asks);
        await page.sees("Hand over now?", ".standby");
        // One that can't be says why, through a refresh, and the question stays.
        const pause = (on: boolean) =>
          page.js(`change("machines/standby", { paused: ${on} }, document.createElement("p")).then(showDropped)`);
        // Here the page is the same to the letter before it was refused and after: it said so already.
        await page.js(`(() => {
          const real = fetch;
          let same;
          window.fetch = async (path, options) => {
            const res = await real(path, options);
            if (path === "/api/machines/standby") window.wasRefused = !res.ok;
            if (!path.startsWith("/api/router")) return res;
            if (same === undefined) {
              const now = await res.text();
              if (!now.includes("The standby is paused")) return new Response(now);
              same = now;
            }
            return new Response(same);
          };
          window.unheld = () => { window.fetch = real; };
        })()`);
        await pause(true);
        const why = "The standby is paused: towerline router resume first.";
        await page.sees(why, "#lend-said");
        await page.use(".standby [name='lend']");
        await until("it to be refused", () => page.js<boolean>("window.wasRefused"));
        await page.sees(why, "#lend-said");
        const refreshed = async () => {
          const before = await page.text("#updated");
          await until("a refresh", async () => (await page.text("#updated")) !== before);
        };
        await refreshed();
        expect([await page.text("#lend-said"), await at()]).toEqual([
          ...[expect.stringContaining(why), expect.stringContaining("Hand over")],
        ]);
        await page.js("unheld()");
        // Resumed right there, the question stays: it said to do that first.
        await page.use("button[data-machines='resume-standby']");
        await until("the keyboard on what pauses it", async () => `${await at()}`.includes("Pause…"));
        await page.sees("Hand over now?", ".standby");
        expect([await page.address(), await page.text("#lend-said")]).toEqual(["/#/router?do=hand-over", ""]);
        await page.use(".standby [name='lend']");
        await page.sees("It has your new pushes for ", ".standby");
        await page.sees("as you asked: 1 job runs there, 2 wait.", ".standby");
        await page.sees("Has your pushes now", ".map .by");
        expect([await page.address(), await at(), kept()]).toEqual([
          ...["/#/router", expect.stringContaining("Take them back"), expect.any(Number)],
        ]);
        await page.use("button[data-machines='take-back']");
        await page.sees("ready with Towerline 9.9.9", ".standby");
        expect([await at(), kept(), lent]).toEqual([expect.stringContaining("Hand over now…"), undefined, false]);
        // Paused beside its name once that is asked, and resumed without: the keyboard goes to what undoes each.
        const paused = () => (JSON.parse(readFileSync(file, "utf8")) as { paused?: boolean }).paused;
        const rests = "a[href='#/router?do=pause-standby']";
        await page.use(rests);
        await page.sees("Pause the standby?", ".standby");
        expect([await at(), paused()]).toEqual([expect.stringContaining("Pause the standby?"), false]);
        await page.use(".standby .panel a[href='#/router']");
        await until(
          "the question to be gone",
          async () => !(await page.text(".standby")).includes("Pause the standby?"),
        );
        expect(await at()).toContain("Pause…");
        await page.use(rests);
        await page.use(".standby [name='pause']");
        await page.sees("Paused. Pushes wait for mac while it is away.", ".standby");
        expect([await page.address(), await at(), paused()]).toEqual([
          ...["/#/router", expect.stringContaining("Resume"), true],
        ]);
        await page.use("button[data-machines='resume-standby']");
        await page.sees("ready with Towerline 9.9.9", ".standby");
        expect([await at(), paused()]).toEqual([expect.stringContaining("Pause…"), false]);
        // Handed over elsewhere while the question was open here: taken back, it isn't asked again.
        await page.use(asks);
        await page.sees("Hand over now?", ".standby");
        await page.js(`change("machines/standby", { lent: true }, document.createElement("p")).then(showDropped)`);
        await page.sees("Take them back", ".standby");
        await page.use("button[data-machines='take-back']");
        await page.sees("ready with Towerline 9.9.9", ".standby");
        expect([await page.address(), await page.text(".standby")]).toEqual([
          ...["/#/router", expect.not.stringContaining("Hand over now?")],
        ]);
        expect(await at()).toContain("Hand over now…");

        // For good: who routes is chosen, once that is sure too.
        const who = "[data-part='who']";
        const chosen = () => page.js<string>("document.querySelector('.routers .picked h3').innerText");
        const works = () => (JSON.parse(readFileSync(file, "utf8")) as { works?: boolean }).works;
        const toThere = "a[href='#/router?do=route-there']";
        expect(await chosen()).toStartWith("mac");
        await page.use(toThere);
        await page.sees("Make your standby the router?", who);
        expect([await at(), await chosen(), kept()]).toEqual([
          ...[expect.stringContaining("Make your standby the router?"), "Your standby", undefined],
        ]);
        await page.use(`${who} .panel a[href='#/router']`);
        await until("the question to be gone", async () => !(await page.text(who)).includes("the router?"));
        expect([await at(), await chosen()]).toEqual([expect.stringContaining("Your standby"), expect.any(String)]);
        await page.use(toThere);
        await page.sees("Make your standby the router?", who);
        await pause(true);
        await page.use(`${who} [name='route']`);
        // As the answer has it, then as the page itself says it.
        await page.sees(why, "#route-said");
        await refreshed();
        expect(await page.text("#route-said[data-own]")).toContain(why);
        await pause(false);
        await until("it to be said no more", async () => (await page.text("#route-said")) === "");
        await page.use(`${who} [name='route']`);
        await page.sees("It never sleeps, and has the queue.", who);
        await page.sees("Routes now", ".map .hub:not(.by)");
        expect([await page.address(), await chosen(), kept(), works()]).toEqual([
          ...["/#/router", expect.stringContaining("Your standby"), expect.any(Number), true],
        ]);
        // The keyboard is where it is undone.
        expect(await at()).toContain("route-here");
        await page.use("a[href='#/router?do=route-here']");
        await page.sees("Make mac the router?", who);
        await page.use(`${who} [name='route']`);
        await page.sees("It has the queue, and says where each job goes.", who);
        expect([await chosen(), kept(), works(), lent]).toEqual([
          ...[expect.stringContaining("mac"), undefined, undefined, false],
        ]);
        expect(await at()).toContain("route-there");
      } finally {
        await starter.server.stop(true);
      }
    });

    it("its standby goes to another of its machines and back, as that is asked for sure", async () => {
      const key = "k".repeat(43);
      const starter = new Told(await hashOf(key));
      let owes = false;
      starter.answers = [
        () => ({
          prepared: { version: VERSION, sent: "s" },
          ...(owes ? { yours: false, standby: { since: Date.now(), jobs: { running: 1, waiting: 0 } } } : {}),
        }),
      ];
      const file = paths(home("mac")).starter;
      mkdirSync(home("mac"), { recursive: true, mode: 0o700 });
      writeFileSync(file, JSON.stringify({ address: starter.address, key }), { mode: 0o600 });
      const inUse = () => (JSON.parse(readFileSync(file, "utf8")) as { machine?: string }).machine;
      const clock = new Clock();
      try {
        const web = { project: "web", root, repo: "https://github.com/acme/web.git", watch: { main: "all" } };
        const git = async () => ({ code: 1, out: "", err: "no network" });
        machine("mac", 0, {
          branches: { self: ["false"], env: {}, git, watched: async () => [web] },
          ...{ starterTimes: { now: clock.now, pace: PACE }, changeTimes: { pollMs: 5 } },
          ...{ keys: await noKeys(), cloudflare: { exec: new Account().exec } },
        });
        const page = await open((await dashboard("router")).open, hand);
        const [who, at] = ["[data-part='who']", () => page.js<string>("document.activeElement.outerHTML")];
        await page.sees("Your standby", who);
        // With no other machine there is nothing to choose.
        expect(await page.text(who)).not.toContain("Another machine");
        const hosts = hostsWith({ root, gitconfig: "/dev/null" }, clock, await freePort());
        await joined("pixel", 1, { hosting: hosts, standbyTimes: { pace: PACE } });
        await page.sees("such as pixel, can stand by in place of Cloudflare", who);

        const chooses = "a[href='#/router?do=standby-there']";
        await page.use(chooses);
        await page.sees("Which machine is to stand by?", who);
        expect(await at()).toContain("Which machine is to stand by?");
        await page.use(`${who} .panel a[href='#/router']`);
        await until("the question to be gone", async () => !(await page.text(who)).includes("Which machine"));
        expect([await at(), inUse()]).toEqual([expect.stringContaining("Another machine"), undefined]);
        await page.use(chooses);
        await page.sees("Set it up on pixel", who);
        // The keyboard stays at its machine's button while the ones before it come and go.
        const before = await page.text("#updated");
        await page.js(`(() => {
          const its = document.querySelector("form[data-on='pixel']");
          const other = its.closest("li").cloneNode(true);
          other.querySelector("form").dataset.on = "fold";
          its.closest("li").before(other);
          its.elements.add.focus();
          // The agent says the same as before: it is put in place again all the same.
          shown = "";
        })()`);
        await until("a refresh", async () => (await page.text("#updated")) !== before);
        expect(
          await page.js<[number, string | undefined]>(
            `[document.querySelectorAll("form[data-on='fold']").length, document.activeElement.form?.dataset.on]`,
          ),
        ).toEqual([0, "pixel"]);
        await page.use("form[data-on='pixel'] [name='add']");
        // As it goes on, then how it ended, till that is read: the question is gone.
        await page.sees("It is set up on pixel", ".work");
        expect(await page.address()).toBe("/#/router");
        await page.sees("✓ pixel hosts it, at https://127.0.0.1:", ".work .lines");
        await page.use(".work [name='seen']");
        await until("it to be closed", async () => !(await page.shown(".work")));
        await page.sees("Also set up pixel, which takes over nothing", ".standby");
        await page.sees("hosts your standby", "tr[data-key='pixel']");
        // It stays a machine for as long as it does.
        await page.use("a[href='#/router?machine=pixel&do=remove']");
        await page.sees("It hosts your standby. Remove that one first", "tr.ask");
        await page.use("tr.ask a[href='#/router']");

        // Changed over: stopped, nothing is.
        const over = `${who} .routers a[href='#/router?do=change-over']`;
        owes = true;
        await page.use(over);
        await page.sees("Change over to pixel?", who);
        expect([await at(), inUse()]).toEqual([expect.stringContaining("Change over to pixel?"), undefined]);
        await page.use(`${who} [name='use']`);
        await page.sees("Changing over to pixel…", ".work");
        await page.sees("Waiting for the standby to end its jobs", ".work .lines");
        await page.use(".work [name='stop']");
        await page.sees("Nothing was changed over", ".work");
        await page.sees("Stopped", ".work .why");
        await page.use(".work [name='seen']");
        await until("it to be closed", async () => !(await page.shown(".work")));
        owes = false;
        await page.use(over);
        await page.use(`${who} [name='use']`);
        await page.sees("pixel stands by now", ".work");
        expect(inUse()).toMatch(/^[0-9a-f]{32}$/);
        await page.use(".work [name='seen']");
        await page.sees("pixel your standby, ready with Towerline", ".standby");
        await page.sees("Also set up Cloudflare, which takes over nothing", ".standby");

        // And removed, once that is asked for sure.
        const removes = ".standby .bar a[href='#/router?do=remove-there']";
        await page.use(removes);
        await page.sees("Remove the standby on pixel?", ".doing");
        expect(await at()).toContain("Remove the standby on pixel?");
        await page.use(".doing a[href='#/router']");
        await until("the question to be gone", async () => !(await page.shown(".doing .panel")));
        expect([await at(), inUse() !== undefined]).toEqual([expect.stringContaining("Remove…"), true]);
        await page.use(removes);
        await page.use(".doing [name='remove']");
        await page.sees("It is removed from pixel", ".work");
        expect(inUse()).toBeUndefined();
        await page.use(".work [name='seen']");
        await page.sees("such as pixel, can stand by in place of Cloudflare", who);
        expect(await page.text("tr[data-key='pixel']")).not.toContain("hosts your standby");
      } finally {
        clock.stop();
        await starter.server.stop(true);
      }
    });

    it("its standby is set up on Cloudflare from nothing, changed and deleted, and no key stays on the page", async () => {
      const token = `github_pat_${"x".repeat(20)}9Qf2`;
      const [first, second, wrong] = [
        "ibk_first-key-0000007f3a",
        "ibk_second-key-000009e1c",
        "ibk_wrong-key-00000000bad",
      ];
      const { page, account, starter, sent, takes, deploys } = await withCloudflare(hand);
      const nowhere = async () => {
        const all = await page.js<string>(`JSON.stringify([document.documentElement.outerHTML,
          [...document.querySelectorAll("input")].map((el) => el.value), { ...localStorage, ...sessionStorage }, location.href,
          performance.getEntries().map((e) => e.name)])`);
        for (const key of [token, first, second, wrong]) expect(all).not.toContain(key);
        expect(Object.keys(await page.kept())).toEqual(["towerline-key"]);
      };
      const at = () => page.js<string>("document.activeElement.outerHTML");
      const off = (selector: string) =>
        page.js(`document.querySelector(${JSON.stringify(selector)}).getAttribute("aria-disabled")`);
      const [ACCOUNT, TOKEN, INSTABOX, BOAT] = ["account", "token", "key-instabox", "key-boat"].map(
        (part) => `[data-part='${part}']`,
      );
      try {
        await page.sees("Nothing takes over while it is away", "[data-part='who']");
        await page.use("a[href='#/router?do=cloudflare']");
        // A page of its own, which its title has the focus of.
        await page.sees("Set up Cloudflare", "h1");
        expect(await page.focus()).toBe("H1");
        await page.sees("Sign in with Cloudflare's own command line.", ACCOUNT);
        expect(await off("[name='send']")).toBe("true");
        // Signed in meanwhile, in a terminal.
        account.signedIn = true;
        await page.use(`${ACCOUNT} [name='look']`);
        await page.sees("✓ Signed in. It goes to the account Acme.", ACCOUNT);
        // The token is tried once it is saved, and says for which repositories it isn't enough.
        await page.sees("Only select repositories: acme/web and acme/api.", TOKEN);
        const SAVE = `${TOKEN} [name='token']`;
        expect(await off(SAVE)).toBe("true");
        await page.fill(`${TOKEN} input`, "no token");
        await page.use(SAVE);
        await page.sees("That isn't a key: one has no space", `${TOKEN} .said.refused`);
        account.answers = (method, url) =>
          method === "GET" && url.endsWith("/repos/acme/api") ? new Response("", { status: 404 }) : undefined;
        await page.fill(`${TOKEN} input`, token);
        expect(await page.text(`${TOKEN} .said`)).toBe("");
        await page.press("Enter");
        await page.sees("9Qf2 ✓ Works for web.", TOKEN);
        await page.sees("Not for api:", TOKEN);
        // What is next has the focus: the field of the first cloud's key.
        await until("the next field", async () => (await at()).includes('id="key-instabox"'));
        await nowhere();
        // Why it couldn't be tried again stays there, also as the page is asked for with a key half typed.
        await page.fill(`${INSTABOX} input`, wrong);
        account.answers = (_, url) =>
          url.includes("/rate_limit") ? Response.json({ message: "Bad credentials" }, { status: 401 }) : undefined;
        await page.use(SAVE);
        await page.sees("That GitHub token can't be used", `${TOKEN} .said.refused`);
        await page.look();
        await Bun.sleep(100);
        await page.sees("That GitHub token can't be used", `${TOKEN} .said.refused`);
        account.answers = () => undefined;
        await page.use(SAVE);
        await page.sees("✓ Works for web and api.", TOKEN);
        // The account is looked at again: what is typed stays.
        const [looks, answer] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
        const { before } = account;
        account.before = async () => {
          looks.resolve();
          await answer.promise;
        };
        await page.use(`${ACCOUNT} [name='look']`);
        await looks.promise;
        await page.sees("Asking wrangler", ACCOUNT);
        await page.look();
        await Bun.sleep(100);
        expect(await page.value(`${INSTABOX} input`)).toBe(wrong);
        answer.resolve();
        account.before = before;
        await page.sees("✓ Signed in.", ACCOUNT);
        expect(await page.value(`${INSTABOX} input`)).toBe(wrong);
        // A cloud's key too: one that doesn't work is said, and stays in its field.
        await page.fill(`${INSTABOX} input`, wrong);
        await page.use(`${INSTABOX} [name='cloud-key']`);
        await page.sees("Instabox refused this key.", `${INSTABOX} .said.refused`);
        expect(await page.js(`document.querySelector("${INSTABOX} input").getAttribute("aria-invalid")`)).toBe("true");
        expect(await off("[name='send']")).toBe("true");
        // Typed in, it stays through a refresh.
        await page.look();
        expect(await page.value(`${INSTABOX} input`)).toBe(wrong);
        takes.add(first).add(second);
        await page.fill(`${INSTABOX} input`, first);
        await page.use(`${INSTABOX} [name='cloud-key']`);
        await page.sees("7f3a ✓ Works.", INSTABOX);
        await nowhere();
        // Left and come back to: it is all there still.
        await page.follow("/router");
        await page.sees("Who routes");
        await page.use("a[href='#/router?do=cloudflare']");
        await page.sees("7f3a ✓ Works.", INSTABOX);
        await until("it can be sent", async () => (await off("[name='send']")) === null);
        // Not while a key is typed that isn't saved: it would be left out, unsaid.
        await page.fill(`${BOAT} input`, second);
        await page.use("[name='send']");
        await page.sees(
          "The Boat key is typed, and not saved yet: save it first, or empty its field.",
          "#made-said.refused",
        );
        expect([await at(), account.workers.size]).toEqual([expect.stringContaining('id="key-boat"'), 0]);
        // Given up while it is tried, by a button that asks for something else: it isn't kept.
        const tries = Promise.withResolvers<void>();
        takes.wait = tries.promise;
        await page.use(`${BOAT} [name='cloud-key']`);
        await page.sees("Testing…", `${BOAT} [name='cloud-key']`);
        await page.use("[name='close']");
        await page.sees("Who routes");
        tries.resolve();
        delete takes.wait;
        await page.use("a[href='#/router?do=cloudflare']");
        await page.sees("Only select repositories", TOKEN);
        expect([await page.value(`${BOAT} input`), await page.value(`${INSTABOX} input`)]).toEqual(["", ""]);
        await page.fill(`${TOKEN} input`, token);
        await page.press("Enter");
        await page.sees("✓ Works for web and api.", TOKEN);
        await page.fill(`${INSTABOX} input`, first);
        await page.press("Enter");
        await page.sees("7f3a ✓ Works.", INSTABOX);
        const [sends, go] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
        deploys.before = async () => {
          sends.resolve();
          await go.promise;
        };
        await page.use("[name='send']");
        await page.sees("Setting it up…", ".work");
        expect(await at()).toContain("Setting it up…");
        expect(await page.shown(".steps .step")).toBe(false);
        await sends.promise;
        await page.sees("Sending it to Cloudflare…", ".work .lines");
        go.resolve();
        await page.sees("It is ready", ".work");
        await page.sees("✓ It is ready: it takes over once this machine is away", ".work .lines");
        expect(sent()).toMatchObject({ GH_TOKEN: token, CI_INSTABOX_KEY: first });
        await page.use(".work [name='seen']");
        await page.sees("ready with Towerline", ".standby");
        expect(await page.address()).toBe("/#/router");
        await page.sees("GitHub token ends in •••• 9Qf2 Works for web and api.", ".keys");
        await page.sees("Instabox ends in •••• 7f3a Sent ", ".keys");
        await nowhere();

        // A key in the place of another, from the table: tried first.
        await page.use("a[href='#/router?there=instabox&do=replace']");
        await until("its field", async () => (await page.focus()) === "key");
        await page.fill("#there-key", wrong);
        await page.use(".keys [name='replace']");
        await page.sees("Instabox refused this key.", "#there-said.refused");
        await page.fill("#there-key", second);
        await page.press("Enter");
        await page.sees("The Instabox key is there", ".work");
        expect([await page.address(), sent().CI_INSTABOX_KEY]).toEqual(["/#/router", second]);
        await page.sees("Instabox ends in •••• 9e1c", ".keys");
        await nowhere();
        // Another, given up while it is tried, with what was done before closed in between: it isn't sent.
        await page.use("a[href='#/router?there=instabox&do=replace']");
        await until("its field", async () => (await page.focus()) === "key");
        const tried = Promise.withResolvers<void>();
        takes.wait = tried.promise;
        await page.fill("#there-key", first);
        await page.use(".keys [name='replace']");
        await page.sees("Testing…", ".keys [name='replace']");
        await page.use(".work [name='seen']");
        await until("it to be closed", async () => !(await page.shown(".work")));
        await page.use(".keys .ask a.b");
        await until("the question to be gone", async () => !(await page.shown("#there-key")));
        tried.resolve();
        delete takes.wait;
        await Bun.sleep(200);
        expect([await page.shown(".work"), sent().CI_INSTABOX_KEY]).toEqual([false, second]);
        // The only key of a cloud isn't deleted: why is said where that was asked.
        await page.use("a[href='#/router?there=instabox&do=remove']");
        await page.sees("Delete the Instabox key that ends in 9e1c on Cloudflare?", ".keys");
        await page.use(".keys [name='remove-key']");
        await page.sees("It is the only key for a cloud that the standby has", ".work .why");
        expect(sent().CI_INSTABOX_KEY).toBe(second);
        await page.use(".work [name='seen']");
        await until("it to be closed", async () => !(await page.shown(".work")));
        // What was said of it here, and not deleted by leaving the question.
        await page.use("a[href='#/router?do=log']");
        await page.sees("What was said of it", ".doing");
        await page.use(".doing a.b");
        await until("it to be closed", async () => !(await page.text("#view")).includes("What was said of it"));
        expect(await at()).toContain("Show its log");
        await page.use("a[href='#/router?do=remove']");
        await page.sees("Remove Cloudflare?", ".doing");
        await page.use(".doing a.b");
        await until("the question to be gone", async () => !(await page.shown(".doing .panel")));
        // Its jobs are waited for, or not.
        starter().owes = true;
        await page.use("a[href='#/router?do=remove']");
        await page.use(".doing [name='remove']");
        await page.sees("Waiting for the standby to end its jobs", ".work .lines");
        expect(account.workers.size).toBe(1);
        await page.use(".work [name='remove']");
        await page.sees("It is removed", ".work");
        expect(account.workers.size).toBe(0);
        await page.sees("Set up Cloudflare…", "[data-part='who']");
        await page.use(".work [name='seen']");
        await until("it to be closed", async () => !(await page.shown(".work")));
      } finally {
        await starter().stop();
      }
    });

    it("a cloud's key is saved, tried, replaced and removed, and nothing of it stays on the page", async () => {
      const [first, second, wrong] = ["bk_first-key-0000007f3a", "bk_second-key-000009e1c", "bk_wrong-key-00000000bad"];
      const { page, takes, saved, asked, left } = await withBoat(hand);
      const nowhere = async () => {
        // What the page is made of, what its fields have, what the browser keeps, and each address it was at or asked for.
        const all = await page.js<string>(`JSON.stringify([document.documentElement.outerHTML,
          [...document.querySelectorAll("input")].map((el) => el.value), { ...localStorage, ...sessionStorage }, location.href,
          performance.getEntries().map((e) => e.name)])`);
        for (const key of [first, second, wrong]) expect(all).not.toContain(key);
        expect(Object.keys(await page.kept())).toEqual(["towerline-key"]);
      };
      const FIELD = "input[name='key']";
      const SAVE = "form[data-cloud='boat'] [name='save']";
      const off = () => page.js(`document.querySelector("${SAVE}").getAttribute("aria-disabled")`);
      // Its letters are hidden as they are typed, in a field that no browser takes for a password's.
      takes.add(first);
      await page.use("a[href='#/router?cloud=boat']");
      await page.sees("Boat key", "form[data-cloud='boat']");
      expect(await off()).toBe("true");
      await page.fill(FIELD, wrong);
      expect(await off()).toBe("false");
      expect(
        await page.js(`(({ type, autocomplete, spellcheck }) => [type, autocomplete, spellcheck,
          getComputedStyle(document.querySelector("${FIELD}")).webkitTextSecurity])(document.querySelector("${FIELD}"))`),
      ).toEqual(["text", "off", false, "disc"]);
      // Refused: said, with what was typed there to be put right.
      await page.press("Enter");
      await page.sees("Boat refused this key. Nothing was changed.", "#cloud-said.refused");
      expect([await page.value(FIELD), await page.focus(), saved.saved("boat")]).toEqual([wrong, "key", undefined]);
      expect(await page.js(`document.querySelector("${FIELD}").getAttribute("aria-invalid")`)).toBe("true");
      // What is being typed stays, whatever a refresh brings.
      await page.fill(FIELD, first);
      expect(await page.text("#cloud-said")).toBe("");
      await page.look();
      await Bun.sleep(100);
      expect(await page.value(FIELD)).toBe(first);
      // While it is tried there is nothing to press, and nothing to cancel.
      const held = Promise.withResolvers<void>();
      takes.wait = held.promise;
      await page.js(`void (window.field = document.querySelector("${FIELD}"))`);
      await page.use(SAVE);
      await page.sees("Testing…", SAVE);
      expect([await off(), await page.shown("form[data-cloud='boat'] .do a.b")]).toEqual(["true", false]);
      await page.press("Enter");
      expect(await page.js("window.field.readOnly")).toBe(true);
      // Left meanwhile, within this page too, it isn't saved.
      await page.use("header nav a[data-page='settings']");
      await page.sees("Settings", "h1");
      await until("the agent to hear of it", () => left.length === 1);
      held.resolve();
      delete takes.wait;
      await page.use("header nav a[data-page='router']");
      await page.use("a[href='#/router?cloud=boat']");
      await page.sees("Boat key", "label[for='cloud-key']");
      expect([saved.saved("boat"), await page.value(FIELD), await page.js("window.field.value")]).toEqual([
        undefined,
        "",
        "",
      ]);
      await page.fill(FIELD, first);
      await page.press("Enter");
      await page.sees("Works. Saved", ".its-key");
      expect(asked).toEqual([wrong, first, first]);
      // Not even in the field that is gone.
      expect(await page.js("window.field.value")).toBe("");
      expect(await page.text(".its-key .ends")).toContain("7f3a");
      expect(await page.js("document.activeElement.className")).toBe("its-key");
      await nowhere();
      // Tried again, as it is now: what it said stays there.
      await page.use("form[data-cloud='boat'] [name='test']");
      await page.sees("It works: a job could run there at ", "#cloud-said");
      takes.delete(first);
      await page.use("form[data-cloud='boat'] [name='test']");
      await page.sees(": Boat refused this key.", "#cloud-said.refused");
      expect(await page.text("#cloud-said")).toMatch(
        /^It didn't work at [0-9]{2}:[0-9]{2}:[0-9]{2}: Boat refused this key\.$/,
      );
      await page.sees("Can't run jobs now", ".clouds");
      await page.sees(": Boat refused this key.", "#cloud-said.refused");
      // Another in its place.
      takes.add(second);
      await page.use("a[href='#/router?cloud=boat&do=replace']");
      await page.sees("It takes the place of the key that ends in 7f3a", "#key-what");
      expect([await page.text("#cloud-said"), await page.focus()]).toEqual(["", "key"]);
      await page.fill(FIELD, second);
      await page.press("Enter");
      await page.sees("9e1c", ".its-key .ends");
      expect(await page.js("document.activeElement.className")).toBe("its-key");
      expect(await page.address()).toBe("/#/router?cloud=boat");
      await nowhere();
      // Removed, once it was asked: not by leaving it.
      await page.use("a[href='#/router?cloud=boat&do=remove']");
      await page.sees("Remove the Boat key that ends in 9e1c?", "form[data-cloud='boat']");
      await page.use("form[data-cloud='boat'] a.b");
      await page.sees("9e1c", ".its-key .ends");
      await page.use("a[href='#/router?cloud=boat&do=remove']");
      await page.use("form[data-cloud='boat'] [name='remove']");
      await until("it to be forgotten", () => saved.saved("boat") === undefined);
      await page.sees("Boat key", "label[for='cloud-key']");
      await page.use("form[data-cloud='boat'] a.b");
      await until("it to be closed", async () => !(await page.shown("form[data-cloud='boat']")));
      await nowhere();
    });

    it("what is changed of a cloud isn't lost, whatever else is asked meanwhile", async () => {
      const { page, takes, file } = await withBoat(hand);
      const [MOST, KEY] = ["input[name='most']", "input[name='key']"];
      const SAVE = "form[data-cloud='boat'] [name='save']";
      const isHeld = () => page.js(`document.querySelector("${MOST}").readOnly`);
      takes.add("bk-live-1234");
      const tried = Promise.withResolvers<void>();
      takes.wait = tried.promise;
      await page.use("a[aria-label='Edit Boat']");
      await until("its field", () => page.shown(KEY));
      await page.fill(KEY, "bk-live-1234");
      await page.use(SAVE);
      await page.sees("Testing…", SAVE);
      expect(await isHeld()).toBe(true);
      tried.resolve();
      await page.sees("Works. Saved", ".its-key");
      expect(await isHeld()).toBe(false);
      // Enter saves, with a key to test beside it.
      await page.fill(MOST, "2");
      await page.press("Enter");
      await until("it to be saved", () => file().most?.boat === 2);
      await until("its panel to be closed", async () => !(await page.shown(MOST)));
      // Another cloud turned on meanwhile is said in its row, and what is typed stays.
      await page.use("a[aria-label='Edit Boat']");
      await until("its panel", () => page.shown(MOST));
      await page.fill(MOST, "1");
      await page.use("button[data-on='instabox']");
      await page.sees("Ready 0 100 -", "tr:has([aria-label='Edit Instabox'])");
      expect(file().targets).toEqual(["boat", "instabox"]);
      expect(await page.js("document.activeElement.getAttribute('aria-label')")).toBe("Turn off Instabox");
      expect(await page.value(MOST)).toBe("1");
      await page.use(SAVE);
      await until("its panel to be closed", async () => !(await page.shown(MOST)));
      expect(file()).toEqual({ targets: ["boat", "instabox"], most: { boat: 1 } });
    });

    it("a cloud is turned on and off, limited and given a size, by its row", async () => {
      const { page, agent, sizes, file } = await withBoat(hand);
      const row = (name: string) => `tr:has([aria-label='Edit ${name}'])`;
      const MOST = "input[name='most']";
      const SAVE = "form[data-cloud='instabox'] [name='save']";
      const isOff = () => page.js(`document.querySelector("${SAVE}").getAttribute("aria-disabled")`);
      const at = () =>
        page.js<string>("document.activeElement.getAttribute('aria-label') ?? document.activeElement.name");
      // On at once, and what turns it off again has the focus.
      await page.sees("Off", row("Instabox"));
      await page.use("button[data-on='instabox']");
      await page.sees("Ready 0 100 -", row("Instabox"));
      expect([await at(), file()]).toEqual(["Turn off Instabox", { targets: ["boat", "instabox"] }]);
      // Off once asked; not by leaving it.
      await page.use("a[aria-label='Turn off Boat']");
      await page.sees("Turn Boat off? No new job goes there. Turn off Cancel", "form[data-cloud='boat'] .ask");
      await page.use("form[data-cloud='boat'] .do a.b");
      await until("it to be closed", async () => !(await page.shown("form[data-cloud='boat']")));
      expect([file().targets, await at()]).toEqual([["boat", "instabox"], "Turn off Boat"]);
      await page.use("a[aria-label='Turn off Boat']");
      await page.use("form[data-cloud='boat'] [name='off']");
      await page.sees("Off - -", row("Boat"));
      expect([file().targets, await at()]).toEqual([["instabox"], "Edit Boat"]);
      // One that lacks its key says so in its row, while another is being changed.
      await page.use("a[aria-label='Edit Instabox']");
      await until("its panel", () => page.shown(MOST));
      await page.fill(MOST, "1");
      await page.use("button[data-on='boat']");
      await page.sees("Can't run jobs now: it isn't signed in", row("Boat"));
      expect([await page.address(), await page.value(MOST)]).toEqual(["/#/router?cloud=instabox", "1"]);
      await page.use("a[aria-label='Turn off Boat']");
      await page.use("form[data-cloud='boat'] [name='off']");
      await page.sees("Off - -", row("Boat"));
      // Else it opens its panel, at that field.
      await page.use("button[data-on='boat']");
      await page.sees("Can't run jobs now: it isn't signed in", row("Boat"));
      await until("its panel", () => page.shown("form[data-cloud='boat'] input[name='key']"));
      expect([await page.address(), await at()]).toEqual(["/#/router?cloud=boat", "key"]);
      // Its limit and its size are saved together, and stay as they are typed whatever a refresh brings.
      await page.use("a[aria-label='Edit Instabox']");
      await page.sees("as many as its plan runs, 100 now", "form[data-cloud='instabox']");
      expect([await isOff(), await at()]).toEqual(["true", "Edit Instabox"]);
      await page.fill(MOST, "1");
      expect(await isOff()).toBe("false");
      await page.fill(MOST, "");
      expect(await isOff()).toBe("true");
      const choose = (size: string) =>
        page.js(`void ((el) => { el.value = "${size}"; el.dispatchEvent(new Event("input", { bubbles: true })); })
          (document.querySelector("select[name='size']"))`);
      await choose("8x16");
      expect(await isOff()).toBe("false");
      await page.js("document.activeElement.blur()");
      await post("/v1/config", { labels: ["chrome"] });
      await page.look();
      await page.sees("chrome", "tr[data-key='mac'] .labels");
      expect(await page.value("select[name='size']")).toBe("8x16");
      // Not a number that it may be: the browser says so, and nothing is asked.
      await page.fill(MOST, "0");
      await page.press("Enter");
      expect(await page.js(`document.querySelector("${MOST}").matches(":user-invalid")`)).toBe(true);
      await page.fill(MOST, "1");
      sizes.pop();
      await page.press("Enter");
      await page.sees(
        "Its plan has no box of 8 processors, 16 GB: it has 4x8, 2x4. Nothing was changed.",
        "#cloud-said.refused",
      );
      sizes.push("8x16");
      await page.use(SAVE);
      await page.sees("Ready 0 1 -", row("Instabox"));
      expect([file().most, file().size, await at()]).toEqual([{ instabox: 1 }, { instabox: "8x16" }, "Edit Instabox"]);
      // What runs there ends as asked, and what waits for it alone is said.
      const steps = { spec: {}, runsOn: ["ubuntu-latest"] } as unknown as NonNullable<JobRequest["steps"]>;
      const [one, two] = ["one", "two"].map((name) =>
        agent.queue.submit(
          { project: "web", name, command: ["true"], weight: 1, targets: ["instabox"], background: true, steps },
          () => {},
        ),
      );
      await until("it to run", () => agent.queue.get(one?.id as string)?.state === "running");
      await page.look();
      await page.sees("Ready 1 1 -", row("Instabox"));
      await page.use("a[aria-label='Turn off Instabox']");
      await page.sees("1 job runs there now.", "form[data-cloud='instabox'] .ask");
      await page.use("form[data-cloud='instabox'] [name='off']");
      await page.sees(`web › two waits, and can run nowhere now: towerline cancel ${two?.id}.`, "#clouds-said");
      await page.sees("Off. What runs there goes on to its end 1", row("Instabox"));
      expect(agent.queue.get(one?.id as string)?.state).toBe("running");
      await page.use("button[data-on='instabox']");
      await page.sees("Ready 1 1 -", row("Instabox"));
      expect(await page.text("#clouds-said")).toBe("");
      await page.use("a[aria-label='Turn off Instabox']");
      await page.use("form[data-cloud='instabox'] [name='end']");
      await until("it to be ended", () => agent.queue.get(one?.id as string)?.state === "canceled");
      await page.sees("Off - -", row("Instabox"));
      // Emptied, both are its plan's and its provider's again: on or off.
      await page.use("a[aria-label='Edit Instabox']");
      await page.sees("as many as its plan runs", "form[data-cloud='instabox']");
      await page.fill(MOST, "");
      await choose("");
      await page.use(SAVE);
      await until("both to be gone", () => file().most === undefined && file().size === undefined);
    });

    it("what is said of a cloud's key stays while the page is refreshed, and is of that key alone", async () => {
      const [first, second] = ["bk_first-key-0000007f3a", "bk_second-key-000009e1c"];
      const kept = new Map([["boat", first]]);
      const vault = {
        read: async (name: string) => kept.get(name),
        keep: async (name: string, key: string) => void kept.set(name, key),
        forget: () => Promise.reject(new Error("the Keychain is locked")),
      };
      const { page, takes, saved } = await withBoat(hand, vault);
      const TEST = "form[data-cloud='boat'] [name='test']";
      takes.add(first).add(second);
      await saved.save("boat", first);
      await page.use("a[href='#/router?cloud=boat']");
      // What the page says changes while the key is tried: its button stays as it is, and what came of it is said.
      const held = Promise.withResolvers<void>();
      takes.wait = held.promise;
      await page.use(TEST);
      await page.sees("Testing…", TEST);
      await post("/v1/config", { labels: ["chrome"] });
      await page.look();
      await page.sees("chrome", "tr[data-key='mac'] .labels");
      expect([
        await page.text(TEST),
        await page.js(`document.querySelector("${TEST}").getAttribute("aria-disabled")`),
      ]).toEqual(["Testing…", "true"]);
      held.reject(new Error("Boat didn't answer"));
      await page.sees("Boat didn't answer.", "#cloud-said.refused");
      await post("/v1/config", { labels: ["db"] });
      await page.look();
      await page.sees("db", "tr[data-key='mac'] .labels");
      expect([await page.text("#cloud-said"), await page.text(TEST)]).toEqual(["Boat didn't answer.", "Test"]);
      // Another in its place since, by the command line: what came of trying the one before is over.
      delete takes.wait;
      await page.use(TEST);
      await page.sees("It works: a job could run there at ", "#cloud-said");
      await Bun.sleep(2);
      await saved.save("boat", second);
      await page.look();
      await page.sees("9e1c", ".its-key .ends");
      expect(await page.text("#cloud-said")).toBe("");
      // It is used no more, and the Keychain has it still: that is said where its field is again.
      await page.use("a[href='#/router?cloud=boat&do=remove']");
      await page.use("form[data-cloud='boat'] [name='remove']");
      await page.sees("Boat key", "label[for='cloud-key']");
      expect(await page.text("#cloud-said")).toStartWith("It isn't used any more, but it is in the Keychain still");
      expect(await page.shown("#cloud-said.refused")).toBe(true);
      await page.fill("input[name='key']", "b");
      await page.fill("input[name='key']", "");
      await page.js("document.activeElement.blur()");
      await post("/v1/config", { labels: ["gpu"] });
      await page.look();
      await page.sees("gpu", "tr[data-key='mac'] .labels");
      expect(await page.text("#cloud-said")).toBe("");
    });

    it("the page that the reader goes to while something is changed is shown, whenever its answer comes", async () => {
      const { page, takes, saved } = await withBoat(hand);
      takes.add("bk_first-key-0000007f3a");
      await saved.save("boat", "bk_first-key-0000007f3a");
      // An answer is held until it is let go.
      await page.js(`void (window.held = {}, window.fetched = window.fetch, window.fetch = async (url, how) => {
        await window.held[url.split("?")[0]]?.promise;
        return window.fetched(url, how);
      })`);
      const hold = (path: string) => page.js(`void (window.held["${path}"] = Promise.withResolvers())`);
      const free = (path: string) => page.js(`void (window.held["${path}"].resolve(), delete window.held["${path}"])`);
      const leaves = async (path: string, by: string, change: string, typed?: [string, string]) => {
        await page.use(`a[href='${path}']`);
        if (typed !== undefined) await page.fill(...typed);
        const title = await page.js("document.title");
        await hold(change);
        await hold("/api/runs");
        await page.use(by);
        await page.use("header nav a[data-page='runs']");
        await free(change);
        await until("it to be changed", () =>
          page.js(`performance.getEntriesByName(new URL("${change}", location).href).length > 0`),
        );
        await Bun.sleep(100);
        await free("/api/runs");
        await until("the runs", async () => (await page.js("document.title")) !== title);
        expect(await page.address()).toBe("/#/");
        await page.use("header nav a[data-page='router']");
        await page.sees("Your clouds");
      };
      await leaves("#/router?cloud=boat", "form[data-cloud='boat'] [name='test']", "/api/keys/boat/test");
      const machine = "form[data-machines='edit']";
      await leaves("#/router?machine=mac", `${machine} [name='save']`, "/api/machines/edit", [
        `${machine} [name='labels']`,
        "gpu",
      ]);
      const slots = "form[data-setting='slots']";
      await leaves("#/settings", `${slots} [name='save']`, "/api/settings", [`${slots} [name='slots']`, "2"]);
    });

    it("a machine is added, approved by its number, and removed", async () => {
      const page = await mac("/router", hand);
      const port = await freePort();
      await post("/v1/config", { listen: `127.0.0.1:${port}` });
      await page.use("button[data-machines='add']");
      await page.sees("towerline join tl_", "#join-code");
      const code = (await page.text("#join-code pre")).replace("towerline join ", "");
      // The code is in this page's memory alone: not in its address, not kept, and gone once it is loaded again.
      expect(await page.address()).toMatch(/^\/#\/router\?join=[0-9a-f-]{36}$/);
      expect(Object.keys(await page.kept())).toEqual(["towerline-key"]);
      await page.reload();
      await page.sees("Only the page that added it shows its code", "#join-code");
      expect(await page.js("document.documentElement.outerHTML")).not.toContain(code);
      await page.use(".bar .right a[href='#/router']");
      await page.use("button[data-machines='add']");
      await page.sees("towerline join tl_", "#join-code");
      // It asks each second meanwhile, not each three: the wait by name stays open only while it does.
      const asked = `performance.getEntriesByType("resource").filter((r) => r.name.includes("/api/router?join=")).length`;
      const before = (await page.js(asked)) as number;
      const since = Date.now();
      await until("it to be asked for thrice", async () => ((await page.js(asked)) as number) >= before + 3);
      expect(Date.now() - since).toBeLessThan(6000);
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
      await page.use(".bar .right a[href='#/router']");
      // Removed, once it was asked again: not by leaving it.
      const [remove, row] = [`a[aria-label='Remove ${name}']`, `tr[data-key='${name}']`];
      await page.use(remove);
      await page.sees(`Remove ${name}?`);
      await page.use("tr.ask a.b");
      await until("the question to go", async () => !(await page.text("#view")).includes(`Remove ${name}?`));
      expect(await machines()).toHaveLength(2);
      await page.use(remove);
      await page.use("tr.ask button[name='remove']");
      await until("it to be gone", async () => (await machines()).length === 1);
      await until("it to go from the page", async () => !(await page.shown(row)));
      // At the address that the page had until 0.33.0, too.
      await page.js("(() => { location.hash = '#/machines'; })()");
      await page.sees("Your machines");
      expect(await page.text("header nav [aria-current='page']")).toBe("Router");
    });

    it("a machine is edited in one panel, paused, and given jobs again, by its row", async () => {
      const page = await mac("/router", hand);
      expect(await run("unit", "true")).toBe(0);
      expect(await run("e2e", "true", { project: "api", repo: API })).toBe(0);
      await joined("phone", 3);
      const row = (name: string) => `tr[data-key='${name}']`;
      const [FORM, NAME, MOST, LABELS] = [
        "form[data-machines='edit']",
        ...["name", "most", "labels"].map((name) => `input[name='${name}']`),
      ] as [string, string, string, string];
      const isOff = () => page.js(`document.querySelector("${FORM} [name='save']").getAttribute("aria-disabled")`);
      const at = () =>
        page.js<string>("document.activeElement.getAttribute('aria-label') ?? document.activeElement.name");
      // All that is changed is one request: with a label that is none, nothing of it is.
      await page.sees("Connected 0 of 3 Every project -", row("phone"));
      await page.use("a[aria-label='Edit phone']");
      await page.sees("Edit phone", FORM);
      expect([await isOff(), await at()]).toEqual(["true", "Edit phone"]);
      await page.fill(NAME, "pixel");
      await page.fill(MOST, "2");
      await page.fill(LABELS, "Chrome");
      await page.choose("input[name='may'][value='only']");
      await page.choose(`input[name='only'][value='${WEB}']`);
      expect(await isOff()).toBe("false");
      await page.use(`${FORM} [name='save']`);
      await page.sees("A label is 1 to 32 lowercase letters", "#machine-said");
      expect((await machines())[1]).toMatchObject({ name: "phone", most: null, labels: [], projects: null });
      await page.fill(LABELS, " db, chrome ");
      await page.press("Enter");
      await page.sees("Connected 0 of 3, at most 2 web chrome, db", row("pixel"));
      expect((await machines())[1]).toMatchObject({ most: 2, labels: ["chrome", "db"], projects: [WEB] });
      expect(await at()).toBe("Edit pixel");
      // A choice that is refused has the focus still.
      await page.use("a[aria-label='Edit pixel']");
      await page.choose(`input[name='only'][value='${WEB}']`);
      await page.press("Enter");
      await page.sees("Tick one project at least", "#machine-said");
      await until(
        "its choices to be there again",
        async () => !(await page.js(`document.querySelector("${FORM} [name='only']").disabled`)),
      );
      expect(await at()).toBe("only");
      await page.use("tr.ask a.b");
      await until("the panel to go", async () => !(await page.shown(FORM)));
      // This machine has slots of its own, and rests by them.
      await page.use("a[aria-label='Edit mac']");
      await page.sees("Its slots are how many jobs run here at once", FORM);
      await page.fill(MOST, "4");
      await page.press("Enter");
      await page.sees("Router 0 of 4", row("mac"));
      // What runs there is ended with the pause when that is chosen, and what waits for it is said.
      await page.use("a[aria-label='Edit pixel']");
      await page.choose("input[name='may'][value='all']");
      await page.fill(MOST, "1");
      await page.use(`${FORM} [name='save']`);
      await page.sees("at most 1 Every project", row("pixel"));
      const [first, next] = await onOthers("ci/check", "ci/next");
      await until("one to run there", async () => (await machines())[1]?.running.length === 1);
      await page.sees("runs web › ci/check", row("pixel"));
      await page.use("a[aria-label='Pause pixel']");
      await page.sees(
        "Pause pixel? It gets no new job until you resume it. The one that runs there goes on to its end. Pause it End its job too Cancel",
        `${FORM} .ask`,
      );
      await page.use("tr.ask a.b");
      await until("the question to go", async () => !(await page.shown(FORM)));
      expect((await machines())[1]?.paused).toBe(false);
      // Why it wasn't paused is there still once the list is another.
      await page.use("a[aria-label='Pause pixel']");
      const change = spyOn(Machines.prototype, "change").mockImplementationOnce(() => {
        throw new Error("the disk is full");
      });
      await page.use(`${FORM} [name='pause']`);
      await page.sees("The disk is full.", "#machine-said");
      change.mockRestore();
      await post("/v1/machines/pixel/label", { labels: ["gpu"] });
      await page.sees("gpu", row("pixel"));
      expect(await page.text("#machine-said")).toBe("The disk is full.");
      await page.use(`${FORM} [name='end']`);
      await page.sees("Waits until pixel is resumed: web › ci/next.", "#machines-said");
      await page.sees("Paused by you", row("pixel"));
      const queue = (agents[0] as Agent).queue;
      await until("its job to be ended", () => queue.get(first)?.state === "canceled");
      expect([queue.get(next)?.state, await at()]).toEqual(["queued", "Edit pixel"]);
      // Another being changed stays as it is typed, and the row says how this one is.
      await page.use("a[aria-label='Edit mac']");
      await page.fill(LABELS, "gpu");
      await page.use("button[aria-label='Resume pixel']");
      await page.sees("Connected, runs web › ci/next", row("pixel"));
      expect([await page.value(LABELS), await at()]).toEqual(["gpu", "Pause pixel"]);
      expect((await machines())[1]?.paused).toBe(false);
      await queue.cancel(next);
      // A pause that lets it be.
      await page.use("a[aria-label='Pause pixel']");
      await page.use(`${FORM} [name='pause']`);
      await page.sees("Paused by you", row("pixel"));
    });
  });
}

/** Has another machine join this one, with so many slots. */
async function joined(name: string, slots: number, more: Parameters<typeof machine>[2] = {}) {
  await post("/v1/config", { listen: `127.0.0.1:${await freePort()}` });
  const { code } = await post<{ code: string }>("/v1/machines", { name });
  machine(name, 0, { slots, workerTimes: { reportMs: 30 }, ...more });
  const res = await new AgentClient(paths(home(name)).socket).request("POST", "/v1/config", { router: code });
  if (!res.ok) throw new Error(await res.text());
  await until("it to connect", async () => (await machines())[1]?.connected);
}

/** What keeps the clouds' keys, as on a machine that has none. */
async function noKeys(): Promise<Keys> {
  const saved = new SavedKeys(join(root, "keys.json"), {});
  await saved.load();
  return new Keys({ saved, given: () => ({ variable: "CI_KEY" }), tries: async () => "no cloud is asked here" });
}

/** Queues these jobs for another machine alone, each of which runs until it is ended: their ids. */
async function onOthers(...names: string[]): Promise<[string, string]> {
  const steps = "steps: [{uses: actions/checkout@v4}, {run: sleep 600}]";
  const repo = repository({
    ".towerline/workflows/ci.yml": `on: push\njobs:\n  check: { runs-on: self-hosted, ${steps} }\n`,
  });
  const commit = Bun.spawnSync(["git", "-C", repo, "rev-parse", "HEAD"], { env: withoutGitEnv(process.env) });
  const strategy = { "fail-fast": true, "job-index": 0, "job-total": 1, "max-parallel": 1 };
  const spec = {
    file: ".towerline/workflows/ci.yml",
    job: "check",
    entry: {},
    needs: {},
    github: {},
    inputs: {},
    strategy,
  };
  const ids = names.map((name) => {
    const { id } = (agents[0] as Agent).queue.submit(
      {
        ...{ project: "web", name, command: ["towerline", "steps", "spec.json"], weight: 1, targets: ["machine"] },
        ...{ commit: commit.stdout.toString().trim(), repo, branch: "main" },
        steps: { spec, runsOn: ["self-hosted"], pushed: true },
      },
      () => {},
    );
    return id;
  });
  return ids as [string, string];
}

/**
 * The Router page of a machine that watches two projects, with Instabox on and no standby. The account at Cloudflare is a pretend
 * one, not signed in to yet, whose Worker answers as a starter that is ready.
 */
async function withCloudflare(hand: Hand) {
  const { config } = paths(home("mac"));
  mkdirSync(join(home("mac"), "bin"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home("mac"), "bin", "wrangler"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(config, '{"targets": ["instabox", "boat"]}');
  const account = new Account();
  account.signedIn = false;
  const deploys: { before: () => Promise<void> } = { before: async () => {} };
  account.before = async (args) => {
    if (args[0] === "deploy") await deploys.before();
  };
  const its = () => [...account.workers.values()][0];
  const sent = () => its()?.secrets ?? {};
  let told: Told | undefined;
  const state = { owes: false, stop: async () => void (await told?.server.stop(true)) };
  const real = globalThis.fetch;
  // The Worker's address is this machine's: nothing here asks Cloudflare or GitHub.
  spies.push(
    spyOn(globalThis, "fetch").mockImplementation((async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (!url.includes(".workers.dev/")) return real(input, init);
      if (told === undefined) {
        told = new Told(sent().KEY_HASH as string);
        told.answers = [
          () => {
            const { vars } = JSON.parse(its()?.files["wrangler.json"] ?? "{}");
            const standby = state.owes ? { since: Date.now(), jobs: { running: 1, waiting: 0 } } : undefined;
            return {
              prepared: { version: VERSION, sent: vars?.SENT },
              ...(standby === undefined ? {} : { yours: false, standby }),
            };
          },
        ];
      }
      return real(url.replace(/^https:\/\/[^/]+/, told.address), init);
    }) as typeof fetch),
  );
  const takes: Set<string> & { wait?: Promise<void> } = new Set<string>();
  const saved = new SavedKeys(join(root, "keys.json"), {});
  await saved.load();
  const tries = async (_: string, key: string) => {
    await takes.wait;
    return takes.has(key) ? undefined : "Instabox refused this key";
  };
  const keys = new Keys({ saved, given: () => ({ variable: "CI_INSTABOX_KEY" }), tries });
  const both: Target[] = ["instabox", "boat"].map((name) => ({ name, ...running, room: 5 }));
  const watched = ["web", "api"].map((project) => ({
    ...{ project, root, repo: `https://github.com/acme/${project}.git`, watch: { main: "all" as const } },
  }));
  const git = async () => ({ code: 1, out: "", err: "no network" });
  machine("mac", 0, {
    ...{ targets: both, clouds: new CloudSettings({}, { targets: ["instabox", "boat"] }, config), keys },
    branches: { self: ["false"], env: {}, git, watched: async () => watched },
    // A minute of its starter's is over in one of these milliseconds' hundreds.
    cloudflare: {
      exec: account.exec,
      options: { fetcher: account.fetch, path: join(home("mac"), "bin"), pollMs: 20, waitMs: 20_000 },
    },
  });
  const page = await open((await dashboard("router")).open, hand);
  return { page, account, starter: () => state, sent, takes, deploys };
}

/** The Router page of a machine with Boat on: a pretend one, that takes the keys in `takes`, once `wait` is over. */
/** What a cloud does with its jobs: each runs until it is canceled. */
const ended = new Set<string>();
const running = {
  runsJobs: true,
  fits: () => true,
  hasRoom: (_: unknown, _its: readonly unknown[]) => true,
  start: async (job: Job) => ({ log: null, remote: { id: job.id } }),
  status: async (job: Job): Promise<Status> =>
    ended.has(job.id) ? { state: "canceled", exitCode: null } : { state: "running" },
  logs: async () => null,
  cancel: async (job: Job) => void ended.add(job.id),
};

async function withBoat(hand: Hand, vault?: Vault) {
  const { config } = paths(home("mac"));
  mkdirSync(home("mac"), { mode: 0o700 });
  writeFileSync(config, '{"targets": ["boat"]}');
  const clouds = new CloudSettings({}, { targets: ["boat"] }, config);
  const saved = new SavedKeys(join(root, "keys.json"), { vault });
  await saved.load();
  const takes: Set<string> & { wait?: Promise<void> } = new Set<string>();
  const asked: string[] = [];
  const refuses = (key: string | undefined) =>
    key === undefined ? "it isn't signed in" : takes.has(key) ? undefined : "Boat refused this key";
  const given = (name: string) => ({ variable: `CI_${name.toUpperCase()}_KEY` });
  const left: string[] = [];
  /** Says which of the keys was asked for by one who left. */
  class Heard extends Keys {
    override set(name: string, key: string, signal?: AbortSignal) {
      signal?.addEventListener("abort", () => left.push(name));
      return super.set(name, key, signal);
    }
  }
  const keys = new Heard({
    saved,
    given,
    tries: async (_, key) => {
      asked.push(key);
      await takes.wait;
      return refuses(key);
    },
  });
  const key = saved.of("boat", given("boat"));
  let why = refuses(undefined);
  const boat: Target = {
    name: "boat",
    room: 2,
    get key() {
      return placeOfKey(key);
    },
    ...running,
    get most() {
      return clouds.most("boat");
    },
    unavailable: () => why,
    check: async () => {
      why = refuses(key.value);
    },
    off: () => !clouds.isOn("boat"),
  };
  const sizes = ["4x8", "2x4", "8x16"];
  const instabox: Target = {
    name: "instabox",
    ...running,
    hasRoom: (_, its) => its.length < (clouds.most("instabox") ?? 100),
    ...{ plan: 100, sizes },
    get room() {
      return clouds.most("instabox") ?? 100;
    },
    get most() {
      return clouds.most("instabox");
    },
    get size() {
      return clouds.size("instabox");
    },
    off: () => !clouds.isOn("instabox"),
  };
  const agent = machine("mac", 0, { targets: [boat, instabox], clouds, keys, followMs: 10 });
  const page = await open((await dashboard("router")).open, hand);
  await page.sees("Your clouds");
  const file = () => JSON.parse(readFileSync(config, "utf8"));
  return { page, takes, saved, asked, left, agent, sizes, file };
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
