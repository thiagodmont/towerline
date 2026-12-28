import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { RouterView, StandbyView } from "../src/beats.ts";
import { hashOfKey } from "../src/celesto.ts";
import { makeCertificate } from "../src/certificate.ts";
import { EXIT } from "../src/cli.ts";
import { sentKeys } from "../src/cloudflare/made.ts";
import { paths } from "../src/paths.ts";
import { router } from "../src/router.ts";
import { hashOf } from "../src/starterapi.ts";
import { keeps, pauses, readStarter } from "../src/starterfile.ts";
import { realSystem, type System } from "../src/system.ts";
import { VERSION } from "../src/version.ts";
import { Account } from "./fixtures/account.ts";
import { until } from "./until.ts";

const REPO = "https://github.com/acme/web.git";
const ACCOUNT = "a".repeat(32);

let dir: string;
let account: Account;
/** The agent, as far as these commands ask it: what it says of its standby is the test's. */
let agent: ReturnType<typeof Bun.serve>;
let view: RouterView;
let targets: string[];
/** How often the agent is asked about itself before it answers. */
let starting: number;
/** What the starter answers the agent, one after the other, once there is one: the last again and again. */
/** Whether there was a standby, each time that the agent was told to look now. */
let looks: boolean[];
/** What it waits for before it answers that there is none now, when a test says. */
let slow: Promise<void> | undefined;
let standbys: (Omit<Partial<StandbyView>, "prepared"> & { prepared?: { why: string | null; sent?: string } })[];
let env: Record<string, string>;
/** What a person types, when one is there: the hidden lines, then the others. */
let typed: { secrets: (string | undefined)[]; lines: string[] } | undefined;
let stop: () => void;
/** What a person does as they are asked, in place of typing it. */
let asked: ((signal?: AbortSignal) => Promise<string | undefined>) | undefined;
/** How often keys were asked for with nothing of what is typed shown, and whether a person gives that up. */
let [unseen, givesUp] = [0, false];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-setup-"));
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "wrangler"), "#!/bin/sh\n", { mode: 0o755 });
  account = new Account();
  view = {
    schema: 1,
    takes: true,
    standby: null,
    keys: null,
    hears: [{ project: "web", repo: REPO }],
    missing: [],
    places: [],
  };
  targets = ["local", "instabox"];
  standbys = [{ prepared: { why: null } }];
  looks = [];
  slow = undefined;
  starting = 0;
  env = {
    PATH: join(dir, "bin"),
    CI_GITHUB_KEY: "gh-key",
    CI_INSTABOX_KEY: "ibk-key",
    GH_TOKEN: "its-user's",
    SECRET: "no",
  };
  [typed, asked] = [undefined, undefined];
  [unseen, givesUp] = [0, false];
  agent = Bun.serve({
    unix: paths(dir).socket,
    fetch: async (request) => {
      if (new URL(request.url).pathname !== "/v1/router" && starting-- > 0) return new Response("", { status: 503 });
      if (new URL(request.url).pathname !== "/v1/router")
        return Response.json({ schema: 1, pid: 1, version: VERSION, targets: targets.map((name) => ({ name })) });
      const at = existsSync(paths(dir).starter) ? JSON.parse(readFileSync(paths(dir).starter, "utf8")) : undefined;
      if (request.method === "POST") looks.push(at !== undefined);
      if (at === undefined) await slow;
      const its = standbys.length > 1 && at !== undefined ? standbys.shift() : standbys[0];
      const quiet = { machine: null, heard: 1, wrong: null, stands: null, owes: false, prepared: null };
      // As the Worker that is there does, unless the test says of which it is.
      const prepared = its?.prepared && { version: VERSION, sent: sentLast(), ...its.prepared };
      const standby =
        at === undefined ? null : { ...quiet, ...at, key: undefined, ...its, ...(prepared && { prepared }) };
      return Response.json({ ...view, standby, keys: sentKeys(paths(dir).cloudflare) });
    },
  });
});
/** Which sending the Worker that is there says that it is. */
const sentLast = () => JSON.parse([...account.workers.values()].at(-1)?.files["wrangler.json"] ?? "{}").vars?.SENT;

afterEach(async () => {
  await agent.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

async function asks(...args: string[]) {
  let [out, err] = ["", ""];
  const sys: System = {
    ...realSystem(),
    env: { ...env, TOWERLINE_HOME: dir },
    exec: account.exec,
    terminal: () => typed !== undefined,
    line: async () => (asked === undefined ? typed?.lines.shift() : asked()),
    secret: async (signal) => (asked === undefined ? typed?.secrets.shift() : asked(signal)),
    unseen: async (work) => {
      unseen++;
      return givesUp ? undefined : await work();
    },
    onSignal: (handler) => {
      stop = () => handler("SIGINT");
      return () => {};
    },
  };
  const io = { out: (text: string) => (out += text), err: (text: string) => (err += text) };
  const code = await router(args, io, sys, Date.now, {
    fetcher: account.fetch,
    path: join(dir, "bin"),
    pollMs: 1,
    waitMs: 300,
  });
  return { code, out, err };
}
const add = (...args: string[]) => asks("add", "cloudflare", "--yes", ...args);
const remove = (...args: string[]) => asks("remove", "cloudflare", ...args);
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const p = () => paths(dir);
const theWorker = () => {
  const [[name, its] = ["", { secrets: {}, files: {} }], ...more] = account.workers;
  expect(more).toEqual([]);
  return { name, ...its };
};
/** What there is beside the command, and what a command leaves nothing of. */
const left = () => readdirSync(dir).filter((name) => name.startsWith("cloudflare-"));

describe("towerline router add cloudflare", () => {
  it("makes the Worker with the keys, keeps where it is, and waits until a container could start", async () => {
    standbys = [{ wrong: "it answers 404" }, {}, { prepared: { why: null } }];
    const { code, out, err } = await add();
    expect([code, out]).toEqual([EXIT.ok, ""]);
    const { name, secrets, files } = theWorker();
    expect(name).toMatch(/^towerline-[a-z0-9-]*[0-9a-f]{6}$/);
    const { address, key, paused } = read(p().starter);
    expect([address, paused]).toEqual([`https://${name}.acme.workers.dev`, false]);
    expect(key).toMatch(/^[\w-]{43}$/);
    expect(secrets).toEqual({ KEY_HASH: await hashOf(key), GH_TOKEN: "gh-key", CI_INSTABOX_KEY: "ibk-key" });
    // Keys so short have no end that could be said.
    const keys = {
      GH_TOKEN: { ends: null, at: expect.any(Number) },
      CI_INSTABOX_KEY: { ends: null, at: expect.any(Number) },
    };
    expect(read(p().cloudflare)).toEqual({ account: ACCOUNT, worker: name, version: VERSION, keys, starts: false });
    for (const file of [p().starter, p().cloudflare]) expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(files["wrangler.json"] as string)).toEqual({
      ...{ name, account_id: ACCOUNT, main: "src/cloudflare/worker.ts", compatibility_date: "2026-12-20" },
      ...{ workers_dev: true, preview_urls: false, observability: { enabled: false } },
      vars: { SENT: expect.stringMatching(/^[0-9a-f]{12}$/) },
      containers: [
        { name, class_name: "StandbyStarter", scheduling_policy: "durable_object", ssh: { enabled: false } },
      ],
      durable_objects: { bindings: [{ name: "STARTER", class_name: "StandbyStarter" }] },
      exports: { StandbyStarter: { type: "durable-object", storage: "sqlite" } },
    });
    for (const said of [
      `To be made in your Cloudflare account Acme:\n  the Worker \`${name}\``,
      "as its secrets: GH_TOKEN, CI_INSTABOX_KEY\nIt hears the pushes of acme/web\n",
      "This machine believes how the standby's jobs ended and what they gave",
      "It needs Cloudflare's Workers Paid plan. Beyond what that includes, they charge for the time",
      "✓ It is ready",
    ])
      expect(err).toContain(said);
    expect(left()).toEqual([]);
  });

  it("keeps which key of Celesto's it has, as only what is asked for with that one is the standby's", async () => {
    await add();
    expect(read(p().starter)).not.toHaveProperty("celesto");
    targets.push("celesto");
    env.CI_CELESTO_KEY = "its-own";
    await add();
    expect(read(p().starter).celesto).toEqual([hashOfKey("its-own")]);
    // It keeps the key that it has, and that one is known still, through a pause too.
    delete env.CI_CELESTO_KEY;
    await add();
    await asks("pause");
    expect(read(p().starter)).toMatchObject({ celesto: [hashOfKey("its-own")], paused: true });
    // One that takes its place is there too, also when that `add` was cut short: some asked for with the first may run still.
    env.CI_CELESTO_KEY = "another";
    account.failures.set("deploy", { message: "no" });
    await add();
    const both = [hashOfKey("its-own"), hashOfKey("another")];
    expect(read(p().starter)).toMatchObject({ celesto: both, paused: true });
    account.failures.clear();
    delete env.CI_CELESTO_KEY;
    await add();
    expect(read(p().starter).celesto).toEqual(both);
    expect(JSON.stringify([read(p().starter), read(p().cloudflare)])).not.toContain("its-own");
  });

  it("knows the key of Celesto's that the first `add` sent, when that one was cut short and the next keeps it", async () => {
    targets.push("celesto");
    env.CI_CELESTO_KEY = "its-own";
    account.failures.set("deploy", { message: "no" });
    await add();
    expect(existsSync(p().starter)).toBe(false);
    account.failures.clear();
    // It had got there with its keys all the same.
    const secrets = { GH_TOKEN: "gh-key", CI_CELESTO_KEY: "its-own" };
    account.workers.set(read(p().cloudflare).worker, { secrets, files: {} });
    delete env.CI_CELESTO_KEY;
    await add();
    expect(theWorker().secrets).toMatchObject(secrets);
    expect(read(p().starter).celesto).toEqual([hashOfKey("its-own")]);
  });

  it("says before it asks which projects it wouldn't hear, and why", async () => {
    view.missing = [{ project: "docs", why: "its `towerline.yml` watches no branch (`watch:`)" }];
    typed = { secrets: [], lines: ["n"] };
    expect((await asks("add", "cloudflare")).err).toContain(
      "It hears the pushes of acme/web\n  not those of docs: its `towerline.yml` watches no branch (`watch:`)\n",
    );
    // A reason may be a starter's words: they don't write to the terminal.
    view.missing = [{ project: "docs", why: "no\u001b[2Jroom\nIt is all well" }];
    expect((await asks("add", "cloudflare")).err).toContain("  not those of docs: no?[2Jroom?It is all well\n");
    view.hears = [];
    expect((await asks("add", "cloudflare")).err).toContain("nothing to run: docs: no?[2Jroom?It is all well\n");
  });

  it("sends files that make one, with nothing else beside them", async () => {
    await add();
    const its = join(dir, "sent");
    for (const [path, text] of Object.entries(theWorker().files)) {
      mkdirSync(dirname(join(its, path)), { recursive: true });
      writeFileSync(join(its, path), text);
    }
    const built = await Bun.build({ entrypoints: [join(its, "src/cloudflare/worker.ts")], target: "browser" });
    expect(await (built.outputs[0] as Blob).text()).toContain("class StandbyStarter");
  });

  it("gives wrangler no key but its own, in no argument either, and says them nowhere", async () => {
    Object.assign(env, { CLOUDFLARE_API_TOKEN: "cf-token", HTTPS_PROXY: "http://proxy", HOME: "/home/me" });
    const { err } = await add();
    for (const its of account.envs) {
      expect(its).toMatchObject({ CLOUDFLARE_API_TOKEN: "cf-token", HTTPS_PROXY: "http://proxy", HOME: "/home/me" });
      expect(its).toMatchObject({ WRANGLER_SEND_METRICS: "false", CI: "1" });
      expect(its.WRANGLER_LOG_PATH).toStartWith(join(dir, "cloudflare-"));
      const told = JSON.stringify(its);
      for (const key of ["gh-key", "ibk-key", "its-user's", "SECRET"]) expect(told).not.toContain(key);
    }
    const said = [...account.ran, err].join("\n");
    for (const key of ["gh-key", "ibk-key", read(p().starter).key]) expect(said).not.toContain(key);
    // And in the account that it was told, from the first command that is about one.
    expect(account.envs.map((its) => its.CLOUDFLARE_ACCOUNT_ID)).toEqual([undefined, undefined, ACCOUNT]);
  });

  it("works in that account whatever a settings file of wrangler's in a folder above says", async () => {
    const told: unknown[] = [];
    account.before = (args, { cwd }) => {
      if (args[0] !== "deploy") told.push(JSON.parse(readFileSync(join(cwd as string, "wrangler.json"), "utf8")));
    };
    await add();
    await remove();
    const [version, who, ...others] = told;
    const its = { name: "towerline", account_id: ACCOUNT };
    expect([version, who, others.slice(0, 2)]).toEqual([{ name: "towerline" }, { name: "towerline" }, [version, who]]);
    expect(others.slice(2).length).toBeGreaterThan(1);
    for (const one of others.slice(2)) expect(one).toEqual(its);
  });

  it("deletes the folder that one which was killed left, with the keys that it was sending", async () => {
    const hour = 3600_000;
    for (const [name, age] of [
      ["cloudflare-aB3xY9", hour + 60_000],
      ["cloudflare-now123", hour - 60_000],
      ["cloudflare-its-own", 9 * hour],
    ] as const) {
      mkdirSync(join(dir, name));
      writeFileSync(join(dir, name, "secrets.json"), "{}");
      utimesSync(join(dir, name), new Date(), new Date(Date.now() - age));
    }
    await add();
    expect(left().sort()).toEqual(["cloudflare-its-own", "cloudflare-now123"]);
  });

  it("goes on when its own folder was deleted as old, while a person thought or a standby's jobs ended", async () => {
    typed = { secrets: [], lines: [] };
    const gone = () => {
      for (const name of left()) rmSync(join(dir, name), { recursive: true });
    };
    asked = async () => {
      gone();
      return "y";
    };
    expect((await asks("add", "cloudflare")).code).toBe(EXIT.ok);
    expect([account.workers.size, left()]).toEqual([1, []]);
    account.before = ([first]) => {
      if (first === "whoami") gone();
    };
    expect((await remove()).code).toBe(EXIT.ok);
    expect([account.workers.size, left()]).toEqual([0, []]);
  });

  it("asks a person for the keys that aren't in the environment, and whether to go on", async () => {
    targets = ["local", "github", "instabox", "boat", "celesto"];
    env = { PATH: env.PATH as string, CI_BOAT_KEY: "boat-key" };
    typed = { secrets: [" typed-gh ", "typed-ibk", ""], lines: ["y"] };
    const { code, err } = await asks("add", "cloudflare");
    expect(code).toBe(EXIT.ok);
    // Where they go, and what this machine believes of what comes back, is said first.
    expect(err).toMatch(
      /^The keys that the standby needs are kept as secrets [^\n]* can get them[^\n]* believes how the standby's jobs ended [^\n]*\nA GitHub token /,
    );
    expect(theWorker().secrets).toMatchObject({
      ...{ GH_TOKEN: "typed-gh", CI_INSTABOX_KEY: "typed-ibk", CI_BOAT_KEY: "boat-key" },
    });
    expect(theWorker().secrets).not.toHaveProperty("CI_CELESTO_KEY");
    for (const said of [
      "https://github.com/settings/personal-access-tokens/new?name=Towerline+standby&target_name=acme&expires_in=366&contents=read&statuses=write&actions=write\n",
      `for "Only select repositories": acme/web. It has Contents (read), Commit statuses (read and write), Actions (read and write), and lives for 366 days.\n`,
      "It isn't shown as you type it: \nGot it\n✓ GitHub takes it, for acme/web\n",
      "An API key of instabox's.\nIt isn't shown as you type it; only Enter leaves it out: \nGot it\n",
      "boat's API key: the one that `CI_BOAT_KEY` has here\n",
      "No `CI_CELESTO_KEY`: a push with a job that runs only there waits for this machine\n",
      "Go on? [y/N] ",
    ])
      expect(err).toContain(said);
  });

  it("tries a typed GitHub token at once, and asks again for one that is good for nothing", async () => {
    delete env.CI_GITHUB_KEY;
    const its: string[] = [];
    // The first is refused, and the second doesn't have the repository.
    account.answers = (_, url) => {
      const nth = its.length;
      if (url.endsWith("/rate_limit") && its.push(url) === 1) return new Response("", { status: 401 });
      return nth === 2 && url.includes("/repos/") ? Response.json({}, { status: 404 }) : undefined;
    };
    typed = { secrets: ["cut-sho", "another's", "good"], lines: ["y"] };
    const { code, err } = await asks("add", "cloudflare");
    expect([code, its.length, theWorker().secrets.GH_TOKEN]).toEqual([EXIT.ok, 3, "good"]);
    const again = "\nPaste another, or press Ctrl-C to stop. It isn't shown as you type it: \nGot it\n";
    expect(err).toContain(
      [
        "It isn't shown as you type it: \nGot it\n",
        `that GitHub token can't be used. GitHub refuses it: it is mistyped, revoked or expired${again}`,
        "the GitHub token isn't enough for what the standby would hear\n",
        `  acme/web: it doesn't have it, or its user may not push to it${again}`,
        "✓ GitHub takes it, for acme/web\ninstabox's API key: the one that `CI_INSTABOX_KEY` has here\n",
      ].join(""),
    );
    // One that nobody typed ends it, and so does no other.
    await remove();
    account.answers = (_, url) => (url.endsWith("/rate_limit") ? new Response("", { status: 401 }) : undefined);
    env.CI_GITHUB_KEY = "old";
    expect((await asks("add", "cloudflare")).err).toEndWith("it is mistyped, revoked or expired\n");
    delete env.CI_GITHUB_KEY;
    typed = { secrets: ["cut-sho", ""], lines: ["y"] };
    expect((await asks("add", "cloudflare")).err).toEndWith("needs a GitHub token of its own (`CI_GITHUB_KEY`)\n");
    // GitHub not answering says nothing of a token.
    account.answers = (_, url) => (url.endsWith("/rate_limit") ? new Response("", { status: 502 }) : undefined);
    typed = { secrets: ["good", "good"], lines: ["y"] };
    expect((await asks("add", "cloudflare")).err).toEndWith("GitHub answers 502 to what the token may do\n");
    // From the first question to the last, nothing is shown of what is typed, and Ctrl-C between two of them ends it too.
    expect(unseen).toBe(4);
    givesUp = true;
    typed = { secrets: ["good", "good"], lines: ["y"] };
    expect((await asks("add", "cloudflare")).err).toEndWith("\ntowerline router: nothing was made\n");
    expect(account.workers.size).toBe(0);
  });

  it("makes nothing when a person says no, or types no key, or when nobody is there to say yes", async () => {
    typed = { secrets: [], lines: ["n"] };
    expect(await asks("add", "cloudflare")).toMatchObject({
      code: EXIT.error,
      err: expect.stringContaining("nothing was made"),
    });
    env.CI_INSTABOX_KEY = " ";
    typed = { secrets: [undefined], lines: ["y"] };
    expect((await asks("add", "cloudflare")).err).toEndWith("towerline router: nothing was made\n");
    env.CI_INSTABOX_KEY = "ibk-key";
    typed = undefined;
    expect((await asks("add", "cloudflare")).err).toEndWith("`--yes` says yes to that, where nobody can be asked\n");
    delete env.CI_INSTABOX_KEY;
    expect((await add()).err).toEndWith("the standby needs a key for a cloud: `CI_INSTABOX_KEY`\n");
    // Nor when it has several, and a key for none.
    targets.push("celesto");
    typed = { secrets: ["", ""], lines: ["y"] };
    expect((await asks("add", "cloudflare")).err).toEndWith("for a cloud: `CI_INSTABOX_KEY`, `CI_CELESTO_KEY`\n");
    typed = undefined;
    delete env.CI_GITHUB_KEY;
    expect((await add()).err).toContain("needs a GitHub token of its own (`CI_GITHUB_KEY`)");
    expect([account.workers.size, existsSync(p().cloudflare), existsSync(p().starter), left()]).toEqual([
      ...[0, false, false, []],
    ]);
  });

  it("looks for a provider's key where this machine's settings say it is", async () => {
    writeFileSync(
      p().config,
      JSON.stringify({ keys: { instabox: "MINE" }, name: "Mac_of-Me", slots: 1 }).replace("_", "-"),
    );
    env.MINE = "mine";
    await add();
    expect(theWorker()).toMatchObject({
      name: expect.stringMatching(/^towerline-mac-of-me-[0-9a-f]{6}$/),
      secrets: { CI_INSTABOX_KEY: "mine" },
    });
  });

  it("goes on with the repositories that a GitHub token is enough for, and says which it leaves out", async () => {
    view.hears = ["web", "api", "docs", "theirs", "site"].map((project) => ({
      project,
      repo: `git@github.com:acme/${project}.git`,
    }));
    // What a repository says of itself is no answer about a limit.
    const theirs = { permissions: { push: true }, description: "Rate limit middleware" };
    const refused = () =>
      Response.json({ message: "Resource not accessible by personal access token" }, { status: 403 });
    account.answers = (method, url) => {
      if (url.includes("/repos/acme/web")) return Response.json({ message: "Not Found" }, { status: 404 });
      if (url.includes("/acme/api/branches")) return refused();
      if (url.endsWith("/acme/theirs")) return Response.json({ permissions: { push: false, pull: true } });
      if (method === "POST" && url.includes("/acme/docs/statuses/")) return refused();
      if (url.endsWith("/acme/site")) return Response.json(theirs);
      return undefined;
    };
    const { code, err } = await add();
    expect(code).toBe(EXIT.ok);
    expect(err).toContain(
      [
        "It hears the pushes of acme/site",
        "  not those of web: the GitHub token isn't enough: it doesn't have it, or its user may not push to it",
        "  not those of api: the GitHub token isn't enough: it may not read its code (Contents: read)",
        "  not those of docs: the GitHub token isn't enough: it doesn't have it, or may not post its statuses (Commit statuses: read and write)",
        "  not those of theirs: the GitHub token isn't enough: it doesn't have it, or its user may not push to it\n",
      ].join("\n"),
    );
    await remove();
    // Not when it is good for none, or GitHub doesn't say.
    view.hears.pop();
    expect((await add()).err).toContain(
      "the GitHub token isn't enough for what the standby would hear\n  acme/web: it doesn't have it",
    );
    for (const answer of [
      new Response("", { status: 502 }),
      Response.json({ message: "You have exceeded a secondary rate limit" }, { status: 403 }),
    ]) {
      account.answers = (_, url) => (url.includes("/repos/") ? answer.clone() : undefined);
      expect((await add()).err).toContain(`GitHub answers ${answer.status} to what the token may do`);
    }
    account.answers = (_, url) => (url.endsWith("/rate_limit") ? new Response("", { status: 401 }) : undefined);
    expect((await add()).err).toContain("that GitHub token can't be used. GitHub refuses it: it is mistyped");
    expect(account.workers.size).toBe(0);
  });

  it("takes another token for what the one that is there isn't enough for, and says what that one lacks", async () => {
    const why = "the standby's GitHub token isn't enough: it is expired";
    const api = { project: "api", repo: "git@github.com:acme/api.git" };
    view = { ...view, hears: [api], missing: [{ project: "web", why, repo: REPO }] };
    const first = await add();
    expect([first.code, first.err]).toEqual([
      EXIT.ok,
      expect.stringContaining("It hears the pushes of acme/api, acme/web\nIt needs"),
    ]);
    // It says itself what it lacks, once it has tried it there.
    expect(first.err).toEndWith(`It doesn't hear those of web: ${why}\n`);
    // One that is kept is known to lack it before.
    delete env.CI_GITHUB_KEY;
    const { code, err } = await add();
    expect([code, err.split(why).length]).toEqual([EXIT.ok, 2]);
    expect(err).toContain(`It hears the pushes of acme/api\n  not those of web: ${why}`);
    // Good for none, it is sent all the same: it may be enough by now, or for what is sent. It is tried there.
    view.hears = [];
    const { files } = theWorker();
    const last = await add();
    expect(theWorker().files).not.toEqual(files);
    expect(last.code).toBe(EXIT.error);
    expect(last.err).toContain(
      `It hears no push with the GitHub token that it has, as that was tried last\n  not those`,
    );
    expect(last.err).toEndWith(
      "It hears no push, so it takes over nothing: it needs another GitHub token (`CI_GITHUB_KEY`), or this one with more rights\n",
    );
    expect(last.err).not.toContain("It is ready");
  });

  it("asks for a token for the owner of the most repositories, and says whose it isn't for", async () => {
    view.hears = ["one/a", "acme/web", "two/b", "acme/api"].map((slug) => ({
      project: slug,
      repo: `https://github.com/${slug}.git`,
    }));
    env = { PATH: env.PATH as string, CI_INSTABOX_KEY: "ibk-key" };
    typed = { secrets: ["gh"], lines: ["n"] };
    const { err } = await asks("add", "cloudflare");
    expect(err).toContain("&target_name=acme&expires_in=366&contents=read&statuses=write\n");
    expect(err).toContain('for "Only select repositories": acme/web, acme/api. It has');
    expect(err).toContain("one owner's repositories: the pushes of one/a, two/b wait for this machine then.\n");
  });

  it("says why there would be nothing to run, or where a standby is to be set up instead", async () => {
    const why = async () => (await add()).err;
    view = {
      ...view,
      hears: [],
      missing: [{ project: "docs", why: "its `towerline.yml` watches no branch (`watch:`)" }],
    };
    expect(await why()).toContain("nothing to run: docs: its `towerline.yml` watches no branch");
    view.missing = [];
    expect(await why()).toContain("nothing to run: no project of this machine watches a branch");
    view.hears = [{ project: "web", repo: REPO }];
    targets = ["local", "machine"];
    expect(await why()).toContain("none is on (`towerline config add targets …`)");
    writeFileSync(p().starter, JSON.stringify({ address: "https://its.example", key: "k".repeat(43) }));
    expect(await why()).toContain("has a standby already, whose starter is at https://its.example");
    rmSync(p().starter);
    writeFileSync(p().config, JSON.stringify({ router: "https://192.168.1.2:7433" }));
    expect(await why()).toContain("its router: that one is to have a standby");
    expect(account.ran).toEqual([]);
  });

  it("says what wrangler needs: to be there, not to be old, a sign-in, and which account", async () => {
    const why = async (...args: string[]) => (await add(...args)).err;
    account.signedIn = false;
    expect(await why()).toContain("run `wrangler login`");
    for (const [version, old] of [
      ["4.176.9", true],
      ["3.200.0", true],
      ["none", true],
      ["4.177.1", false],
      ["5.0.0", false],
    ] as const) {
      account.version = version;
      expect((await why()).includes("is too old: `npm install --global wrangler@latest`")).toBe(old);
    }
    account.signedIn = true;
    account.accounts.push({ id: "b".repeat(32), name: "Other" });
    expect(await why()).toEndWith(
      `you have several accounts there: say which with \`--account <id>\`\n  ${ACCOUNT}  Acme\n  ${"b".repeat(32)}  Other\n`,
    );
    expect(await why("--account", "c".repeat(32))).toContain("isn't signed in to the account ccc");
    expect(account.workers.size).toBe(0);
    env.CLOUDFLARE_ACCOUNT_ID = "b".repeat(32);
    expect(await why()).toContain("account Other");
    // Where it is stays its account, whatever is said elsewhere.
    env.CLOUDFLARE_ACCOUNT_ID = ACCOUNT;
    expect(await why()).toContain("To be sent anew in your Cloudflare account Other:");
    expect(await why("--account", ACCOUNT)).toContain("its standby is in another account: `towerline router remove");
    env.CLOUDFLARE_ACCOUNT_ID = "b".repeat(32);
    await remove();
    expect(await why("--account", ACCOUNT)).toContain("account Acme");
    await remove();
    // A token may not say which accounts it is for.
    account.accounts = [];
    expect(await why()).toContain(`account ${"b".repeat(32)}`);
    await remove();
    delete env.CLOUDFLARE_ACCOUNT_ID;
    expect(await why()).toContain("doesn't say in which account: `--account <id>` does");
    chmodSync(join(dir, "bin", "wrangler"), 0o644);
    expect(await why()).toContain("isn't installed: `npm install --global wrangler`");
  });

  it("goes on from one that was cut short, and can be deleted then", async () => {
    account.failures.set("deploy", {
      message: "A request to the Cloudflare API (/accounts/a/workers) failed.",
      err: "✘ [ERROR] A request to the Cloudflare API (/accounts/a/workers) failed.\n\n  You need a workers.dev subdomain. [code: 10063]\n\n",
    });
    const { code, err } = await add();
    expect([code, err]).toEqual([
      EXIT.error,
      expect.stringMatching(
        /router: `wrangler deploy --config`: You need a workers\.dev subdomain\. \[code: 10063\]\n$/,
      ),
    ]);
    const { worker } = read(p().cloudflare);
    expect([existsSync(p().starter), left()]).toEqual([false, []]);
    expect((await asks()).out).toContain("standby: one was cut short: `towerline router add cloudflare` goes on");
    account.failures.clear();
    expect((await add()).code).toBe(EXIT.ok);
    expect(theWorker().name).toBe(worker);
  });

  it("sent again, keeps the key, the keys that aren't given, and the pause, and takes away those of a cloud that is off", async () => {
    targets.push("boat");
    env.CI_BOAT_KEY = "boat-key";
    await add();
    const { name } = theWorker();
    const before = read(p().starter);
    writeFileSync(p().starter, JSON.stringify({ ...before, paused: true }));
    writeFileSync(p().cloudflare, JSON.stringify({ ...read(p().cloudflare), version: "0.0.1", application: "app-9" }));
    const from = "its starter is Towerline 0.0.1's: `towerline router add cloudflare` sends this one's\n";
    expect((await asks()).out).toEndWith(from);
    targets.pop();
    env = { PATH: env.PATH as string, CI_INSTABOX_KEY: "new-key" };
    account.asked.length = 0;
    const { code, err } = await add();
    expect([code, err]).toEqual([EXIT.ok, expect.stringContaining("To be sent anew in your Cloudflare account Acme:")]);
    expect(err).toEndWith("It is paused, as it was: `towerline router resume` has it take over again\n");
    expect(theWorker()).toMatchObject({ name });
    expect(theWorker().secrets).toEqual({
      ...{ KEY_HASH: await hashOf(before.key), GH_TOKEN: "gh-key", CI_INSTABOX_KEY: "new-key" },
    });
    expect(read(p().starter)).toEqual({ ...before, paused: true });
    expect(read(p().cloudflare)).toMatchObject({
      account: ACCOUNT,
      worker: name,
      version: VERSION,
      application: "app-9",
    });
    // One that has the pushes, as was asked for, has them still, also when that was asked for as this one was sent.
    writeFileSync(p().starter, JSON.stringify({ ...before, lent: 5 }));
    expect((await add()).err).toContain("It has your new pushes still, as you asked");
    expect(read(p().starter)).toEqual({ ...before, lent: 5 });
    writeFileSync(p().starter, JSON.stringify({ ...before, paused: true }));
    // The token that is there was looked at as it was given.
    expect(account.asked).toEqual([]);
    expect((await asks()).out).not.toContain("its starter is");
    // A person may keep the one that is there too.
    typed = { secrets: ["", ""], lines: ["yes"] };
    env = { PATH: env.PATH as string };
    expect((await asks("add", "cloudflare")).err).toContain("only Enter keeps the one that it has: ");
    expect(theWorker().secrets).toMatchObject({ GH_TOKEN: "gh-key", CI_INSTABOX_KEY: "new-key" });
  });

  it("says why no container could start, or that its starter doesn't answer, and leaves it to go on trying", async () => {
    standbys = [{ prepared: { why: "no such version" } }];
    const { code, err } = await add();
    expect([code, err]).toEqual([
      EXIT.error,
      expect.stringContaining("It isn't ready: no such version\nIts starter goes on trying."),
    ]);
    standbys = [{ wrong: "it answers 404" }];
    expect((await add()).err).toContain("It isn't ready: it answers 404\n");
    standbys = [{}];
    expect((await add()).err).toContain("It isn't ready: its starter doesn't say why\n");
    expect(theWorker().name).toBe(read(p().cloudflare).worker);
  });

  it("waits for what the Worker says that it sent, not for what one before it said", async () => {
    await add();
    const first = sentLast();
    standbys = [{ prepared: { why: "no room", sent: first } }, { prepared: { why: null, sent: first } }, {}];
    expect((await add()).err).toContain("It isn't ready: its starter doesn't say why\n");
    expect(sentLast()).not.toBe(first);
    standbys = [{ prepared: { why: "no room", sent: first } }, { prepared: { why: null } }];
    expect(await add()).toMatchObject({ code: EXIT.ok, err: expect.stringContaining("✓ It is ready") });
  });

  it("keeps saying that the starter is another Towerline's until its own was sent", async () => {
    await add();
    writeFileSync(p().cloudflare, JSON.stringify({ ...read(p().cloudflare), version: "0.0.1" }));
    account.failures.set("deploy", { message: "no" });
    expect((await add()).code).toBe(EXIT.error);
    expect((await asks()).out).toContain("its starter is Towerline 0.0.1's");
    account.failures.clear();
    account.failures.set("secret list", { message: "no" });
    expect((await add()).code).toBe(EXIT.error);
    account.failures.clear();
    await add();
    expect((await asks()).out).not.toContain("its starter is");
  });

  it("needs a token that may start workflows where jobs run on GitHub's machines, and no other cloud's key then", async () => {
    targets = ["local", "github"];
    env.CI_INSTABOX_KEY = "";
    const its = "POST api.github.com/repos/acme/web/actions/workflows/towerline-has-no-such.yml/dispatches";
    account.answers = (_, url) => (url.endsWith("/dispatches") ? new Response("{}", { status: 403 }) : undefined);
    expect((await add()).err).toEndWith("  acme/web: it may not start its workflows (Actions: read and write)\n");
    expect([account.workers.size, account.asked.includes(its)]).toEqual([0, true]);
    // Whatever a repository calls its workflows, none starts by this.
    const refs: string[] = [];
    account.answers = (_, url, body) => {
      if (!url.endsWith("/dispatches")) return undefined;
      refs.push(JSON.parse(body).ref);
      return new Response("{}", { status: 404 });
    };
    expect((await add()).code).toBe(EXIT.ok);
    expect(refs).toEqual(["no..such"]);
    const vars = () => JSON.parse(theWorker().files["wrangler.json"] as string).vars;
    expect(vars().STARTS).toBe("1");
    // One that starts none isn't asked for that.
    targets = ["local", "instabox"];
    env.CI_INSTABOX_KEY = "ibk-key";
    account.asked.length = 0;
    await add();
    expect(vars()).not.toHaveProperty("STARTS");
    expect(account.asked).not.toContain(its);
    expect(account.asked).toContain(`POST api.github.com/repos/acme/web/statuses/${"0".repeat(40)}`);
  });

  it("installs what a Towerline that isn't released is told to", async () => {
    env.TOWERLINE_NPM = "a; b";
    expect((await add()).err).toContain("`TOWERLINE_NPM` is what `npm install` takes");
    env.TOWERLINE_NPM = "https://its.example/towerline.tgz";
    await add();
    expect(JSON.parse(theWorker().files["wrangler.json"] as string).vars).toEqual({
      ...{ SENT: sentLast(), PACKAGES: "https://its.example/towerline.tgz" },
    });
  });

  it("stops as it is asked to, whatever it does then, and leaves no key behind", async () => {
    account.before = async (args) => {
      if (args[0] !== "deploy") return;
      expect(left()).toHaveLength(1);
      stop();
    };
    expect((await add()).err).toEndWith("towerline router: stopped\n");
    expect([left(), existsSync(p().starter), existsSync(p().cloudflare)]).toEqual([[], false, true]);
    account.before = () => {};
    // As a person is asked, whatever they type or don't: for a key, and whether to go on.
    typed = { secrets: [], lines: [] };
    let heard: AbortSignal | undefined;
    asked = (signal) => {
      heard = signal;
      stop();
      return signal === undefined ? new Promise(() => {}) : Promise.resolve(undefined);
    };
    expect((await asks("add", "cloudflare")).err).toEndWith("Go on? [y/N] towerline router: stopped\n");
    env.CI_INSTABOX_KEY = "";
    account.workers.clear();
    expect((await asks("add", "cloudflare")).err).toEndWith("leaves it out: \ntowerline router: stopped\n");
    expect([heard?.aborted, account.workers.size]).toEqual([true, 0]);
    [env.CI_INSTABOX_KEY, typed, asked] = ["ibk-key", undefined, undefined];
    // As it waits, too: all of it is there, and goes on by itself.
    standbys = [{}];
    const adding = add();
    setTimeout(() => {
      // The keys are here no longer than it takes to send them.
      const its = left()[0] as string;
      expect([existsSync(join(dir, its, "said.ndjson")), existsSync(join(dir, its, "secrets.json"))]).toEqual([
        ...[true, false],
      ]);
      stop();
    }, 100);
    expect((await adding).err).toEndWith("towerline router: stopped\n");
    expect(existsSync(p().starter)).toBe(true);
  });
});

describe("towerline router remove cloudflare", () => {
  const snapshots = () => {
    account.snapshots = [
      { id: "s1", application_id: "app-0" },
      { id: "s2", application_id: "app-0" },
      { id: "s3", application_id: "another" },
    ];
  };

  it("deletes all of it, once what the standby did is here", async () => {
    await add();
    snapshots();
    account.applications.set("another", "towerline");
    writeFileSync(p().told, "{}");
    standbys = [{ stands: { since: 1, why: null, jobs: null }, owes: true }, { owes: true }, {}];
    let paused: boolean | undefined;
    account.before = ([first]) => {
      if (first === "containers") paused ??= existsSync(p().starter);
    };
    const { code, out, err } = await remove();
    expect([code, out]).toEqual([EXIT.ok, ""]);
    expect(err.split("\n").filter((line) => line.startsWith("Waiting"))).toHaveLength(1);
    expect(err).toEndWith("The keys that it had still work: revoke those you made for it\n");
    expect([account.workers.size, [...account.applications.keys()], account.snapshots]).toEqual([
      ...[0, ["another"], [{ id: "s3", application_id: "another" }]],
    ]);
    // This machine had none any more before anything was deleted.
    const { starter, told, cloudflare } = p();
    expect([paused, ...[starter, told, cloudflare].map(existsSync), left()]).toEqual([
      ...[false, false, false, false],
      [],
    ]);
    // The agent looked once more then, so that nothing speaks of it still.
    expect(looks.slice(-2)).toEqual([true, false]);
    expect((await remove()).err).toBe("towerline router: this machine has set up no standby on Cloudflare\n");
  });

  it("finds a snapshot that was made as the rest was deleted, and minds none that is listed though it is gone", async () => {
    await add();
    account.before = (args) => {
      if (args.slice(0, 2).join(" ") === "containers delete")
        account.snapshots.push({ id: "late", application_id: "app-0" });
    };
    account.answers = (method, url) =>
      method === "GET" && url.includes("/snapshots")
        ? Response.json({ result: [{ id: "gone", application_id: "app-0" }, ...account.snapshots] })
        : undefined;
    expect((await remove()).code).toBe(EXIT.ok);
    expect(account.snapshots).toEqual([]);
  });

  it("has it take over no more meanwhile, and deletes nothing while what it did isn't here", async () => {
    await add();
    standbys = [{ wrong: "it answers 500" }];
    const { code, err } = await remove();
    expect([code, err]).toEqual(
      [
        ...[
          EXIT.error,
          "towerline router: its starter doesn't answer (it answers 500): what its standby did last may not be ",
        ],
      ].map((one) => (typeof one === "string" ? expect.stringContaining(one) : one)) as [number, string],
    );
    // Nothing was deleted, so it is as it was.
    expect([read(p().starter), account.workers.size]).toEqual([expect.objectContaining({ paused: false }), 1]);
    expect(read(p().starter)).not.toHaveProperty("idle");
    // As one is told to.
    expect((await remove("--force")).code).toBe(EXIT.ok);
    expect([account.workers.size, existsSync(p().starter)]).toEqual([0, false]);
  });

  it("waits no longer than it is let", async () => {
    await add();
    standbys = [{ owes: true }];
    const removing = remove();
    setTimeout(() => stop(), 100);
    expect((await removing).err).toEndWith("towerline router: stopped\n");
    expect([readStarter(p().starter)?.paused, account.workers.size]).toEqual([false, 1]);
  });

  it("can be stopped as the agent takes its time to hear that there is none, and goes on then", async () => {
    await add();
    const { promise, resolve } = Promise.withResolvers<void>();
    slow = promise;
    const removing = remove("--force");
    await until("it to be asked", () => looks.at(-1) === false);
    stop();
    expect((await removing).err).toEndWith("towerline router: stopped\n");
    resolve();
    expect([existsSync(p().starter), account.workers.size]).toEqual([false, 1]);
    expect((await remove()).code).toBe(EXIT.ok);
    expect(account.workers.size).toBe(0);
    // The agent of this test ends a request after 10 seconds by itself.
  }, 8_000);

  it("starts no agent for that", async () => {
    await add();
    await agent.stop(true);
    const before = readdirSync(dir);
    expect((await remove("--force")).code).toBe(EXIT.ok);
    expect(readdirSync(dir).filter((name) => !before.includes(name))).toEqual([]);
    expect(account.workers.size).toBe(0);
  });

  it("goes on from where one before it stopped, whatever was deleted by then", async () => {
    await add();
    snapshots();
    account.failures.set("delete", { message: "no way" });
    expect((await remove()).err).toEndWith("towerline router: `wrangler delete --name`: no way\n");
    expect([existsSync(p().starter), read(p().cloudflare).application, account.applications.size]).toEqual([
      ...[false, "app-0", 0],
    ]);
    // One was made as the application was deleted, which is known by its id alone now.
    snapshots();
    account.failures.clear();
    account.workers.clear();
    expect((await remove()).code).toBe(EXIT.ok);
    expect(account.snapshots.map(({ id }) => id)).toEqual(["s3"]);
  });

  it("says what Cloudflare refuses to delete, and keeps what there is to go on from", async () => {
    await add();
    snapshots();
    account.answers = (method) => (method === "DELETE" ? new Response("", { status: 409 }) : undefined);
    expect((await remove()).err).toContain("Cloudflare answers 409 when told to delete the snapshot s1");
    account.answers = () => new Response("no", { status: 403 });
    expect((await remove()).err).toContain("Cloudflare answers 403 when asked for its snapshots");
    account.answers = () => undefined;
    account.failures.set("containers list", { message: "" });
    expect((await remove()).err).toContain("`wrangler containers list`: ");
    account.failures.clear();
    account.failures.set("auth token", { message: "", err: "\u001b[31mit is late\u001b[0m\n" });
    expect((await remove()).err).toEndWith("towerline router: `wrangler auth token`: it is late\n");
    account.auth = { type: "api_key", key: "its-key", email: "its-email" };
    expect(existsSync(p().cloudflare)).toBe(true);
    account.failures.clear();
    let headers: Headers | undefined;
    const { fetch } = account;
    Object.assign(account, {
      fetch: (input: string, init: RequestInit) => {
        headers = new Headers(init.headers);
        return fetch(input, init);
      },
    });
    expect((await remove()).code).toBe(EXIT.ok);
    expect([headers?.get("x-auth-key"), headers?.get("x-auth-email"), headers?.get("authorization")]).toEqual([
      ...["its-key", "its-email", null],
    ]);
  });
});

describe("towerline router keys", () => {
  const TOKEN = "github_pat_of-the-standby-7f3a";
  const [first, second] = ["ibk_the-first-one-000009e1c", "ibk_the-second-one-00002b2b"];
  const keys = () => sentKeys(p().cloudflare)?.map(({ cloud, ends, at }) => [cloud, ends, at !== null]);

  beforeEach(() => {
    targets.push("boat");
    Object.assign(env, { CI_GITHUB_KEY: TOKEN, CI_INSTABOX_KEY: first, CI_BOAT_KEY: "bk_one-of-its-own-00000d4d4" });
  });

  it("says each that the standby has by its end, as it was sent, and never more", async () => {
    expect(await asks("keys")).toEqual({
      ...{ code: EXIT.error, out: "", err: "towerline router: this machine has set up no standby on Cloudflare\n" },
    });
    await add();
    const all = [
      ["github", "7f3a", true],
      ["instabox", "9e1c", true],
      ["boat", "d4d4", true],
    ];
    expect(keys()).toEqual(all);
    const { code, out } = await asks("keys");
    expect([code, out]).toEqual([
      EXIT.ok,
      expect.stringMatching(
        /^github {4}a token that ends in 7f3a, sent \d s ago\ninstabox {2}a key that ends in 9e1c, .*\nboat .* d4d4, .*\n$/,
      ),
    ]);
    expect(JSON.parse((await asks("status", "--json")).out).keys).toHaveLength(3);
    for (const key of [TOKEN, first, env.CI_BOAT_KEY as string])
      expect(readFileSync(p().cloudflare, "utf8")).not.toContain(key.slice(0, -4));

    // One that is replaced, and the others as they were. One whose sending failed may be either of the two.
    const before = read(p().cloudflare).keys;
    env = { PATH: env.PATH as string, CI_INSTABOX_KEY: second };
    account.failures.set("deploy", { message: "no" });
    expect((await add()).code).toBe(EXIT.error);
    expect(read(p().cloudflare).keys).toEqual({ ...before, CI_INSTABOX_KEY: { ends: null, at: null } });
    expect((await asks("keys")).out).toContain("instabox  a key, whose end isn't known here\n");
    account.failures.clear();
    await add();
    expect(read(p().cloudflare).keys).toEqual({ ...before, CI_INSTABOX_KEY: { ends: "2b2b", at: expect.any(Number) } });
    // A cloud that is off has none there any more.
    targets = ["instabox"];
    await add();
    expect(keys()?.map(([cloud]) => cloud)).toEqual(["github", "instabox"]);
  });

  it("knows of those that a Towerline before this sent that they are there, once this one sent it anew", async () => {
    await add();
    const { keys: _, ...before } = read(p().cloudflare);
    writeFileSync(p().cloudflare, JSON.stringify(before));
    expect(keys()).toBeUndefined();
    expect((await asks("keys")).out).toStartWith("not known: a Towerline before 0.33.0 sent them (");
    env = { PATH: env.PATH as string, CI_BOAT_KEY: "bk_one-of-its-own-00000e5e5" };
    await add();
    expect(keys()).toEqual([
      ["github", null, false],
      ["instabox", null, false],
      ["boat", "e5e5", true],
    ]);
    // Written by another, it says nothing that isn't as it says.
    for (const its of [null, [], "x", { GH_TOKEN: null }, { GH_TOKEN: {} }, { GH_TOKEN: { ends: 5, at: 1 } }]) {
      writeFileSync(p().cloudflare, JSON.stringify({ ...before, keys: its }));
      const said = [its, keys(), (await asks("keys")).err];
      expect(said).toEqual([its, undefined, expect.stringContaining("doesn't say what is on")]);
    }
  });

  it("deletes one there, but the GitHub token and the last that a job could run with", async () => {
    expect((await asks("keys", "remove", "boat")).err).toContain("this machine has set up no standby on Cloudflare");
    await add();
    // The agent is just starting: which clouds are on isn't known before it answers.
    starting = 2;
    const { code, err } = await asks("keys", "remove", "boat");
    expect([code, err]).toEqual([
      EXIT.ok,
      "✓ The key of boat is deleted there. A push with a job that runs only on boat waits for this machine now\n" +
        "The key itself still works: revoke it if you made it for the standby\n",
    ]);
    expect(Object.keys(theWorker().secrets).sort()).toEqual(["CI_INSTABOX_KEY", "GH_TOKEN", "KEY_HASH"]);
    expect(keys()?.map(([cloud]) => cloud)).toEqual(["github", "instabox"]);
    expect(await asks("keys", "remove", "boat")).toMatchObject({
      ...{ code: EXIT.ok, err: "The standby has no key of boat\n" },
    });
    const fails = async (cloud: string) => (await asks("keys", "remove", cloud)).err;
    expect(await fails("github")).toContain("a standby is nothing without its GitHub token");
    // Boat is on still, but has no key there; and a key of a cloud that is off runs nothing.
    expect(await fails("instabox")).toContain("the only key for a cloud that the standby has");
    (account.workers.get(theWorker().name) as { secrets: object }).secrets = {
      ...theWorker().secrets,
      CI_CELESTO_KEY: "x",
    };
    expect(await fails("instabox")).toContain("the only key for a cloud that the standby has");
    expect(theWorker().secrets).toHaveProperty("CI_INSTABOX_KEY");
    // GitHub's machines are a cloud too, once it was sent to start jobs there.
    targets.push("github");
    expect(await fails("instabox")).toContain(
      "without it. To have it start jobs on GitHub's machines too, send it again",
    );
    await add();
    expect((await asks("keys", "remove", "instabox")).code).toBe(EXIT.ok);
    expect(keys()).toEqual([
      ["github", "7f3a", true],
      ["boat", "d4d4", true],
    ] as unknown as ReturnType<typeof keys>);
    expect(left()).toEqual([]);
  });

  it("says them as they are kept, also beside an agent of before", async () => {
    await add();
    view = { ...view, keys: null };
    await agent.stop(true);
    expect((await asks("keys")).out).toContain("instabox  a key that ends in 9e1c");
  });

  it("changes nothing while another changes it", async () => {
    let meanwhile: Awaited<ReturnType<typeof asks>>[] = [];
    account.before = async (args) => {
      if (args[0] !== "deploy") return;
      account.before = () => {};
      meanwhile = [await add(), await remove(), await asks("keys", "remove", "boat"), await asks("keys")];
    };
    expect((await add()).code).toBe(EXIT.ok);
    const err =
      "towerline router: the standby is being set up or changed already, in another terminal or on the dashboard\n";
    expect(meanwhile.slice(0, 3)).toEqual(Array(3).fill({ code: EXIT.error, out: "", err }));
    expect(meanwhile[3]?.code).toBe(EXIT.ok);
    expect((await remove()).code).toBe(EXIT.ok);
    writeFileSync(p().cloudflareLock, "no lock");
    expect((await add()).err).toMatch(
      /can't take the standby's lock `.*` \(remove it if nothing sets one up or deletes it\)/,
    );
  });
});

describe("one on Cloudflare beside one on another machine", () => {
  const AT = "https://192.168.1.10:7433";
  const phone = () => ({
    ...{ address: AT, cert: makeCertificate().cert, addresses: [AT], key: "p".repeat(43), machine: "1".repeat(32) },
  });

  it("is put aside, with a key of its own, and waits for nothing: the machine's stays in use", async () => {
    const its = phone();
    writeFileSync(p().starter, JSON.stringify(its), { mode: 0o600 });
    // Nothing is prepared there: it is asked nothing.
    standbys = [{ machine: "phone", prepared: { why: "it is another's" } }];
    const { code, err } = await add();
    expect(code).toBe(EXIT.ok);
    expect(err).toEndWith(
      "This machine's standby is the one on another of your machines still: `towerline router use cloudflare` changes over\n",
    );
    const { aside, ...used } = read(p().starter);
    expect(used).toEqual({ ...its, paused: false });
    expect(aside).toEqual({
      address: expect.stringContaining("workers.dev"),
      key: expect.stringMatching(/^[\w-]{43}$/),
    });
    // The key of the one on the machine is nothing to it.
    expect(theWorker().secrets.KEY_HASH).toBe(await hashOf(aside.key));
    expect(aside.key).not.toBe(its.key);

    // Sent again, it has the same key, and neither changes places.
    expect((await add()).code).toBe(EXIT.ok);
    expect(read(p().starter)).toEqual({ ...its, paused: false, aside });
    expect(theWorker().secrets.KEY_HASH).toBe(await hashOf(aside.key));

    // Deleted, nobody waits for what the one on the machine does, nor is that one paused.
    standbys = [{ owes: true }];
    writeFileSync(p().told, "{}");
    const removed = await remove();
    expect([removed.code, account.workers.size]).toEqual([EXIT.ok, 0]);
    expect(removed.err).toContain("This machine's standby is the one on another of your machines now\n");
    expect(removed.err).not.toContain("Waiting");
    expect([read(p().starter), existsSync(p().told)]).toEqual([{ ...its, paused: false }, true]);
  });

  it("is in use until its user says otherwise, and the machine's is, once it is deleted", async () => {
    await add();
    const { address, key } = read(p().starter);
    const its = phone();
    keeps(p().starter, its);
    expect(read(p().starter)).toMatchObject({ address, key, aside: its });
    // Sent again, it is made ready, as it is in use.
    expect((await add()).err).toContain("✓ It is ready: ");
    standbys = [{ owes: true }, {}];
    const removed = await remove();
    expect(removed.err).toContain("Waiting for the standby to end its jobs");
    expect(read(p().starter)).toEqual({ ...its, paused: false });
    expect(removed.err).not.toContain("It is paused");
  });

  it("leaves the machine's paused, once it is deleted, when its user paused it", async () => {
    await add();
    const its = phone();
    keeps(p().starter, its);
    pauses(p().starter, true);
    expect((await remove()).err).toContain("It is paused, as it was: `towerline router resume` has it take over again");
    expect(read(p().starter)).toEqual({ ...its, paused: true });
  });
});

describe("what `towerline router` takes", () => {
  it("is where and how, or the usage", async () => {
    for (const args of [
      ["add"],
      ["remove"],
      ["use"],
      ["add", "-phone"],
      ["add", "phone", "--force"],
      ["use", "phone", "--yes"],
      ["use", "another machine"],
      ["remove", "a machine"],
      ["remove", "phone", "--yes"],
      ["add", "cloudflare", "--force"],
      ["add", "cloudflare", "--account"],
      ["add", "cloudflare", "--account", "Acme"],
      ["add", "cloudflare", "--yes", "--yes"],
      ["remove", "cloudflare", "--yes"],
      ["pause", "cloudflare"],
      ["status", "cloudflare"],
      ["keys", "--json"],
      ["keys", "remove"],
      ["keys", "remove", "local"],
      ["keys", "remove", "boat", "now"],
    ])
      expect(await asks(...args)).toMatchObject({ code: EXIT.usage, err: expect.stringContaining("usage: ") });
    writeFileSync(p().cloudflare, "{}");
    expect((await add()).err).toContain("doesn't say what is on Cloudflare");
  });
});
