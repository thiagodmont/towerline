import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RouterView, StandbyView } from "../src/beats.ts";
import { sentKeys } from "../src/cloudflare/made.ts";
import { type CloudflareView, OnPage } from "../src/cloudflare/onpage.ts";
import { placesOf } from "../src/hosted.ts";
import { paths } from "../src/paths.ts";
import { alone } from "../src/standbychanges.ts";
import { VERSION } from "../src/version.ts";
import { Account } from "./fixtures/account.ts";
import { until } from "./until.ts";

const [WEB, API] = ["https://github.com/acme/web.git", "https://github.com/acme/api.git"];
const [TOKEN, KEY, OTHER] = [
  `github_pat_${"x".repeat(20)}9Qf2`,
  `ibk_${"y".repeat(20)}7f3a`,
  `ibk_${"z".repeat(20)}21cd`,
];

let dir: string;
let account: Account;
let view: RouterView;
let targets: string[];
/** What the starter says, once there is one. */
let standby: Omit<Partial<StandbyView>, "prepared"> & { prepared?: { why: string | null } };
let now: number;
let its: OnPage;
/** What each key was tried with, and what its cloud says of one. */
let tried: string[];
let refuses: (cloud: string, key: string) => string | undefined | Promise<string | undefined>;

const p = () => paths(dir);
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const worker = () => [...account.workers.values()][0];
const secrets = () => worker()?.secrets ?? {};
/** Which sending the Worker that is there says that it is. */
const sentLast = () => JSON.parse(worker()?.files["wrangler.json"] ?? "{}").vars?.SENT;

const router = async (): Promise<RouterView> => {
  const quiet = { machine: null, heard: 1, wrong: null, stands: null, owes: false, prepared: null };
  const at = existsSync(p().starter) ? read(p().starter) : undefined;
  const prepared = standby.prepared && { version: VERSION, sent: sentLast(), ...standby.prepared };
  const there = at && { ...quiet, ...at, key: undefined, ...standby, ...(prepared && { prepared }) };
  const places = placesOf(p().starter, undefined, () => undefined);
  return { ...view, standby: there ?? null, keys: sentKeys(p().cloudflare), places };
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-onpage-"));
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "wrangler"), "#!/bin/sh\n", { mode: 0o755 });
  account = new Account();
  const hears = [
    { project: "web", repo: WEB },
    { project: "api", repo: API },
  ];
  view = { schema: 1, takes: true, standby: null, keys: null, hears, missing: [], places: [] };
  targets = ["instabox", "boat"];
  standby = { prepared: { why: null } };
  now = 1_800_000_000_000;
  tried = [];
  refuses = () => undefined;
  its = make();
});
const make = () =>
  new OnPage({
    p: p(),
    // Keys of its user's, which are not for the standby.
    sys: {
      exec: account.exec,
      env: { PATH: "/nowhere", CI_GITHUB_KEY: "env-gh", GH_TOKEN: "env-user", CI_INSTABOX_KEY: "env-ibk" },
    },
    router,
    targets: () => targets,
    tries: async (cloud, key) => {
      tried.push(cloud);
      return refuses(cloud, key);
    },
    said: () => [{ at: 1, line: "its standby takes over" }],
    now: () => now,
    options: { fetcher: account.fetch, path: join(dir, "bin"), pollMs: 1, waitMs: 300 },
  });

afterEach(async () => {
  await its.close();
  rmSync(dir, { recursive: true, force: true });
});

/** What was asked for is done: how it ended. */
const ended = async () => {
  const work = await until("the work ends", () => its.view().work?.ended && its.view().work);
  return { ...work, ended: work.ended as NonNullable<typeof work.ended> };
};
/** One that is there, with both keys. */
async function setUp() {
  await its.look();
  await its.token(TOKEN);
  await its.key("instabox", KEY);
  its.send();
  expect((await ended()).ended).toEqual({ ok: true, why: null, at: expect.any(Number) });
  its.seen();
}
/** Nothing of what was typed is in what the page is told, nor in this machine's folder. */
function nowhere(its: CloudflareView) {
  const files = readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((one) => one.isFile())
    .map((one) => readFileSync(join(one.parentPath, one.name), "utf8"));
  for (const text of [JSON.stringify(its), ...files])
    for (const key of [TOKEN, KEY, OTHER]) expect(text).not.toContain(key.slice(0, -4));
}

describe("a standby set up on the dashboard", () => {
  it("is made with the keys that were typed there, and with none of the agent's environment", async () => {
    expect(its.view()).toEqual({
      ...{ made: null, wrong: null, account: null, clouds: ["instabox", "boat"], starts: false, there: [], given: {} },
      ...{ heard: null, token: null, isReady: false, work: null, said: [{ at: 1, line: "its standby takes over" }] },
    });
    its.opened();
    expect(its.view().account).toEqual({ is: "asking" });
    await until("the account is found", () => its.view().account?.is === "found");
    expect(its.view()).toMatchObject({
      account: { is: "found", id: "a".repeat(32), name: "Acme" },
      heard: { hears: [{ project: "web" }, { project: "api" }], missing: [] },
      token: { only: ["acme/web", "acme/api"], elsewhere: [] },
      isReady: false,
    });
    await its.token(TOKEN);
    expect([its.view().given, its.view().isReady]).toEqual([{ github: { ends: "9Qf2" } }, false]);
    await its.key("instabox", KEY);
    expect(its.view()).toMatchObject({ given: { instabox: { ends: "7f3a" } }, isReady: true });
    expect(tried).toEqual(["instabox"]);
    nowhere(its.view());
    its.send();
    expect(its.view().work).toMatchObject({ what: "set-up", cloud: null, since: now, ended: null });
    const { ended: how, lines } = await ended();
    expect(how).toEqual({ ok: true, why: null, at: expect.any(Number) });
    expect(lines[0]).toBe("Sending it to Cloudflare…");
    expect(lines.join("\n")).toContain("✓ It is ready");
    expect(secrets()).toEqual({ GH_TOKEN: TOKEN, CI_INSTABOX_KEY: KEY, KEY_HASH: expect.any(String) });
    expect(its.view()).toMatchObject({
      made: { version: VERSION, isThis: true, starts: false },
      account: null,
    });
    expect(its.view().given).toEqual({});
    // Nothing of a key is given to wrangler but in the file that it is told to send.
    expect(JSON.stringify([account.ran, account.envs])).not.toContain("env-");
    for (const key of [TOKEN, KEY]) expect(JSON.stringify([account.ran, account.envs])).not.toContain(key);
    nowhere(its.view());
    expect(sentKeys(p().cloudflare)).toEqual([
      { cloud: "github", ends: "9Qf2", at: expect.any(Number) },
      { cloud: "instabox", ends: "7f3a", at: expect.any(Number) },
    ]);
  });

  it("sends no key of a cloud that was turned off since it was typed", async () => {
    await its.look();
    await its.token(TOKEN);
    await its.key("instabox", KEY);
    await its.key("boat", OTHER);
    targets = ["instabox"];
    const sent: string[] = [];
    account.before = (args, { cwd }) => {
      if (args[0] === "deploy") sent.push(readFileSync(join(cwd as string, "secrets.json"), "utf8"));
    };
    its.send();
    expect((await ended()).ended.ok).toBe(true);
    expect(sent.map((text) => Object.keys(JSON.parse(text)).sort())).toEqual([
      ["CI_INSTABOX_KEY", "GH_TOKEN", "KEY_HASH"],
    ]);
    expect(sentKeys(p().cloudflare)?.map(({ cloud }) => cloud)).toEqual(["github", "instabox"]);
  });

  it("says nothing of a key that a cloud, or wrangler, repeats", async () => {
    await its.look();
    refuses = (_, key) => `no such key: ${key}`;
    await expect(its.key("instabox", KEY)).rejects.toThrow("no such key: …");
    refuses = (_, key) => Promise.reject(new Error(`it failed with ${key}`));
    await expect(its.key("instabox", KEY)).rejects.toThrow("it failed with …");
    // The token isn't tried as a cloud's key is.
    await expect(its.key("github", TOKEN)).rejects.toThrow("a GitHub token is tried by what GitHub says of it");
    refuses = () => undefined;
    await its.token(TOKEN);
    await its.key("instabox", KEY);
    account.failures.set("deploy", { message: `these can't be used: ${TOKEN}, ${KEY}` });
    its.send();
    expect((await ended()).ended.why).toContain("these can't be used: …, …");
    nowhere(its.view());
  });

  it("is not made before all that it needs is there", async () => {
    expect(() => its.send()).toThrow("it isn't all there yet");
    await its.look();
    await its.key("instabox", KEY);
    expect(its.view().isReady).toBe(false);
    expect(() => its.send()).toThrow("it isn't all there yet");
    await its.token(TOKEN);
    await its.key("instabox");
    expect([its.view().given, its.view().isReady]).toEqual([{ github: { ends: "9Qf2" } }, false]);
    // GitHub's machines are a cloud too, and the token is their key.
    targets = ["github", "instabox"];
    await its.look();
    expect(its.view()).toMatchObject({ clouds: ["instabox"], starts: true, isReady: true });
    expect(account.workers.size).toBe(0);
  });

  it("says what a person has to do first, and which accounts there are", async () => {
    account.signedIn = false;
    await its.look();
    expect(its.view().account).toMatchObject({ is: "unready", needs: "login" });
    [account.signedIn, account.version] = [true, "3.1.0"];
    await its.look();
    expect(its.view().account).toMatchObject({ is: "unready", needs: "update" });
    rmSync(join(dir, "bin", "wrangler"));
    await its.look();
    expect(its.view().account).toMatchObject({ is: "unready", needs: "install" });
    writeFileSync(join(dir, "bin", "wrangler"), "#!/bin/sh\n", { mode: 0o755 });
    account.version = "4.177.0";
    account.accounts.push({ id: "b".repeat(32), name: "Labs" });
    await its.look();
    expect(its.view().account).toEqual({ is: "several", accounts: account.accounts });
    expect(its.view().token).toBeNull();
    const [acme, labs] = account.accounts.map(({ id }) => id) as [string, string];
    await its.look(labs);
    expect(its.view().account).toEqual({ is: "found", id: "b".repeat(32), name: "Labs" });
    await its.token(TOKEN);
    await its.key("instabox", KEY);
    // A page that shows the other one still: the keys don't go where nobody there said.
    expect(() => its.send(acme)).toThrow("another account was chosen meanwhile, on another page");
    its.send(labs);
    expect((await ended()).ended.ok).toBe(true);
    expect(read(p().cloudflare).account).toBe(labs);
    // With nothing for it to do.
    view = { ...view, hears: [], missing: [{ project: "web", why: "it watches no branch" }] };
    await its.look();
    expect(its.view().account).toEqual({
      is: "wrong",
      why: "a standby would have nothing to run: web: it watches no branch",
    });
  });

  it("takes no answer for an account that was asked for before", async () => {
    const [first, go] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    account.before = async (args) => {
      if (args[0] !== "whoami") return;
      first.resolve();
      await go.promise;
    };
    const looks = its.look();
    await first.promise;
    its.forget();
    go.resolve();
    await looks;
    expect(its.view()).toMatchObject({ account: null, token: null, isReady: false });
  });

  it("keeps no key that doesn't work, and says why", async () => {
    await its.look();
    refuses = () => "Instabox doesn't know this key";
    await expect(its.key("instabox", KEY)).rejects.toThrow("Instabox doesn't know this key");
    await expect(its.key("instabox", "with a space in it")).rejects.toThrow();
    await expect(its.token("with a space in it")).rejects.toThrow();
    account.answers = (_, url) =>
      url.includes("api.github.com/rate_limit")
        ? Response.json({ message: "Bad credentials" }, { status: 401 })
        : undefined;
    await expect(its.token(TOKEN)).rejects.toThrow("that GitHub token can't be used");
    expect(tried).toEqual(["instabox"]);
    expect(its.view()).toMatchObject({ isReady: false });
    expect(its.view().given).toEqual({});
  });

  it("says which repositories a token isn't enough for, and tries it again once it was given more", async () => {
    let lacks = true;
    account.answers = (method, url) =>
      lacks && method === "GET" && url.endsWith("/repos/acme/api") ? new Response("", { status: 404 }) : undefined;
    await expect(its.token()).rejects.toThrow("no token is typed here any more");
    await its.look();
    await its.token(TOKEN);
    expect(its.view().heard).toMatchObject({
      hears: [{ project: "web" }],
      missing: [{ project: "api", why: expect.stringContaining("the GitHub token isn't enough") }],
    });
    lacks = false;
    await its.token();
    expect(its.view().heard).toMatchObject({ hears: [{ project: "web" }, { project: "api" }], missing: [] });
    // Forgotten while GitHub was asked: it isn't kept after all.
    account.answers = () => {
      its.forget();
      return undefined;
    };
    await expect(its.token()).rejects.toThrow("the set-up was given up meanwhile");
    expect(its.view()).toMatchObject({ heard: null });
    expect(its.view().given).toEqual({});
  });

  it("doesn't keep a key whose page went away as it was tried", async () => {
    await its.look();
    const gone = new AbortController();
    refuses = () => void gone.abort();
    await expect(its.key("instabox", KEY, gone.signal)).rejects.toThrow();
    await expect(its.token(TOKEN, gone.signal)).rejects.toThrow();
    await Bun.sleep(5);
    expect(its.view().given).toEqual({});
  });

  it("doesn't keep a key either whose set-up was given up as it was tried", async () => {
    await its.look();
    refuses = () => void its.forget();
    await expect(its.key("instabox", KEY)).rejects.toThrow("the set-up was given up meanwhile: the key isn't kept");
    account.answers = () => void its.forget();
    await expect(its.token(TOKEN)).rejects.toThrow("the set-up was given up meanwhile: the key isn't kept");
    expect(its.view().given).toEqual({});
  });

  it("looks again at the account that was chosen, and has what was found there meanwhile", async () => {
    const labs = { id: "b".repeat(32), name: "Labs" };
    account.accounts.push(labs);
    await its.look();
    await its.look(labs.id);
    const { token, heard } = its.view();
    expect(token).not.toBeNull();
    now += 15 * 60_000;
    its.opened();
    // Its steps stay as they are: a key may be being typed in one. It isn't sent before the answer.
    expect(its.view()).toMatchObject({ account: { is: "asking" }, token, heard, isReady: false });
    await until("the answer", () => its.view().account?.is !== "asking");
    expect(its.view().account).toEqual({ is: "found", ...labs });
    // Asked by a person, it is to be chosen again.
    await its.look();
    expect(its.view()).toMatchObject({ account: { is: "several" }, token: null });
  });

  it("keeps what was typed for 15 minutes with nobody at the page", async () => {
    const real = setTimeout;
    const timers: (() => void)[] = [];
    try {
      globalThis.setTimeout = ((does: () => void, ms: number) => {
        if (ms !== 15 * 60_000) return real(does, ms);
        timers.push(does);
        return real(() => {}, 0);
      }) as unknown as typeof setTimeout;
      its.opened();
    } finally {
      globalThis.setTimeout = real;
    }
    await until("the account is found", () => its.view().account?.is === "found");
    await its.token(TOKEN);
    const ran = account.ran.length;
    // The page asks again and again: the account isn't looked at each time, until what was found is old.
    its.opened();
    expect([account.ran.length, its.view().account?.is]).toEqual([ran, "found"]);
    now += 15 * 60_000;
    its.opened();
    expect(its.view().account).toEqual({ is: "asking" });
    await until("the account is found", () => its.view().account?.is === "found");
    expect(its.view().given).toEqual({ github: { ends: "9Qf2" } });
    timers[0]?.();
    expect(its.view()).toMatchObject({ account: null });
    expect(its.view().given).toEqual({});
  });

  it("does one thing at a time, also with the terminal's", async () => {
    await its.look();
    await its.token(TOKEN);
    await its.key("instabox", KEY);
    await alone(p(), async () => {
      its.send();
      expect((await ended()).ended).toEqual({
        ok: false,
        why: "the standby is being set up or changed already, in another terminal or on the dashboard",
        at: expect.any(Number),
      });
    });
    // What was typed is there still: it can be sent again.
    expect(its.view()).toMatchObject({ isReady: true, given: { github: { ends: "9Qf2" } } });
    const since = its.view().work?.since as number;
    its.seen(since - 1);
    expect(its.view().work?.since).toBe(since);
    its.seen(since);
    expect(its.view().work).toBeNull();
    const go = Promise.withResolvers<void>();
    account.before = (args) => (args[0] === "deploy" ? go.promise : undefined);
    its.send();
    for (const asks of [() => its.send(), () => its.update(), () => its.removeKey("instabox")])
      expect(asks).toThrow("something is being done there already");
    await expect(its.replace("boat", OTHER)).rejects.toThrow("something is being done there already");
    await expect(its.remove(true)).rejects.toThrow("something is being done there already");
    expect(its.busy).toBe(true);
    // It isn't forgotten as it goes on, whatever the page asks.
    its.seen();
    its.forget();
    its.opened();
    expect(its.view()).toMatchObject({ account: null, work: { what: "set-up", ended: null } });
    go.resolve();
    expect((await ended()).ended.ok).toBe(true);
    expect(its.busy).toBe(false);
    expect(secrets()).toMatchObject({ GH_TOKEN: TOKEN, CI_INSTABOX_KEY: KEY });
  });

  it("goes on after one that was cut short, with what is there", async () => {
    account.failures.set("deploy", { message: "The account has no Workers Paid plan" });
    await its.look();
    await its.token(TOKEN);
    await its.key("instabox", KEY);
    its.send();
    expect((await ended()).ended).toEqual({
      ok: false,
      why: expect.stringContaining("no Workers Paid plan"),
      at: expect.any(Number),
    });
    expect(its.view().made).toEqual({ version: VERSION, isThis: true, starts: false });
    account.failures.clear();
    // The agent started again: nothing of the keys is left, and the account is looked at anew.
    await its.close();
    its = make();
    expect(its.view()).toMatchObject({ account: null });
    expect(its.view().given).toEqual({});
    await its.look();
    expect(its.view()).toMatchObject({ there: [], isReady: false });
    await its.token(TOKEN);
    await its.key("instabox", KEY);
    its.send();
    expect((await ended()).what).toBe("set-up");
    expect(secrets()).toMatchObject({ GH_TOKEN: TOKEN, CI_INSTABOX_KEY: KEY });
  });

  it("is sent again from the page where it was cut short, with what is there by then", async () => {
    await its.look();
    await its.token(TOKEN);
    await its.key("instabox", KEY);
    account.failures.set("deploy", { message: "The account has no Workers Paid plan" });
    its.send();
    expect((await ended()).ended.ok).toBe(false);
    account.failures.clear();
    its.seen();
    // Half of it came there, another cloud's key say, which nothing here needs.
    const { worker: name } = read(p().cloudflare);
    account.workers.set(name, { secrets: { CI_CELESTO_KEY: "old" }, files: {} });
    its.send();
    expect((await ended()).ended).toEqual({ ok: true, why: null, at: expect.any(Number) });
    expect(Object.keys(secrets()).sort()).toEqual(["CI_INSTABOX_KEY", "GH_TOKEN", "KEY_HASH"]);
  });

  it("isn't sent once it was changed in another place", async () => {
    await its.look();
    await its.token(TOKEN);
    await its.key("instabox", KEY);
    const other = make();
    await other.look();
    await other.token(TOKEN);
    await other.key("instabox", OTHER);
    other.send();
    await until("the other is there", () => other.view().work?.ended?.ok);
    its.send();
    expect((await ended()).ended).toEqual({
      ok: false,
      why: "it was changed meanwhile, in another place: look at it again",
      at: expect.any(Number),
    });
    expect(secrets().CI_INSTABOX_KEY).toBe(OTHER);
    await other.close();
  });

  it("is stopped as Ctrl-C does the command, and as the agent stops", async () => {
    await its.look();
    await its.token(TOKEN);
    await its.key("instabox", KEY);
    standby = {};
    its.send();
    await until("it waits for its container", () =>
      its.view().work?.lines.some((line) => line.startsWith("Installing")),
    );
    // Not by whom it was asked of what went on before.
    const since = its.view().work?.since as number;
    await its.stop(since - 1);
    expect(its.view().work?.ended).toBeNull();
    await its.stop(since);
    expect(its.view().work?.ended).toEqual({ ok: false, why: "stopped", at: expect.any(Number) });
    // It is there, though nobody waited until it was ready.
    expect(secrets()).toMatchObject({ GH_TOKEN: TOKEN });
    its.update();
    await until("it waits for its container", () =>
      its.view().work?.lines.some((line) => line.startsWith("Installing")),
    );
    await its.close();
    expect(existsSync(p().cloudflare)).toBe(true);
    expect(() => its.update()).toThrow("the agent stopped");
    // Nothing is left of what was sent.
    expect(readdirSync(dir).filter((name) => name.startsWith("cloudflare-"))).toEqual([]);
  });
});

describe("a standby changed on the dashboard", () => {
  it("is given a key in the place of another, once that works", async () => {
    await setUp();
    refuses = (_, key) => (key === OTHER ? "it doesn't work" : undefined);
    await expect(its.replace("instabox", OTHER)).rejects.toThrow("it doesn't work");
    expect(its.view().work).toBeNull();
    refuses = () => undefined;
    // One whose cloud is off here would be deleted there as this is sent.
    targets = ["instabox"];
    await expect(its.replace("boat", OTHER)).rejects.toThrow("`boat` is off here, so its key would be deleted");
    targets = ["instabox", "boat"];
    await its.replace("instabox", OTHER);
    expect(its.view().work).toMatchObject({ what: "replace", cloud: "instabox" });
    expect((await ended()).ended).toEqual({ ok: true, why: null, at: expect.any(Number) });
    expect(secrets()).toMatchObject({ GH_TOKEN: TOKEN, CI_INSTABOX_KEY: OTHER });
    expect(sentKeys(p().cloudflare)).toMatchObject([{ ends: "9Qf2" }, { ends: "21cd" }]);
    nowhere(its.view());
    // Its first key of another cloud.
    await its.replace("boat", KEY);
    await ended();
    expect(Object.keys(secrets()).sort()).toEqual(["CI_BOAT_KEY", "CI_INSTABOX_KEY", "GH_TOKEN", "KEY_HASH"]);
    // The page left as it was tried: it isn't sent.
    const gone = new AbortController();
    refuses = () => void gone.abort();
    const ran = account.ran.length;
    await expect(its.replace("instabox", KEY, gone.signal)).rejects.toThrow();
    await Bun.sleep(5);
    expect(account.ran.length).toBe(ran);
  });

  it("is given another GitHub token, which GitHub is asked about first", async () => {
    await setUp();
    account.answers = (_, url) => (url.includes("/repos/acme/") ? new Response("", { status: 404 }) : undefined);
    const another = `github_pat_${"w".repeat(20)}aaaa`;
    await expect(its.replace("github", another)).rejects.toThrow("the GitHub token isn't enough");
    await expect(its.replace("github", "no token")).rejects.toThrow();
    account.answers = () => undefined;
    await its.replace("github", another);
    expect((await ended()).ended.ok).toBe(true);
    expect(secrets()).toMatchObject({ GH_TOKEN: another, CI_INSTABOX_KEY: KEY });
    expect(tried).toEqual(["instabox"]);
  });

  it("loses the key of a cloud, but not the last one", async () => {
    await setUp();
    its.removeKey("instabox");
    expect((await ended()).ended).toEqual({
      ok: false,
      why: expect.stringContaining("the only key for a cloud"),
      at: expect.any(Number),
    });
    await its.replace("boat", OTHER);
    await ended();
    its.removeKey("instabox");
    expect(await ended()).toMatchObject({ what: "remove-key", cloud: "instabox", ended: { ok: true, why: null } });
    expect(Object.keys(secrets()).sort()).toEqual(["CI_BOAT_KEY", "GH_TOKEN", "KEY_HASH"]);
  });

  it("is brought up to date with the keys that it has", async () => {
    its.update();
    expect((await ended()).ended).toEqual({
      ok: false,
      why: "this machine has set up no standby on Cloudflare",
      at: expect.any(Number),
    });
    await setUp();
    writeFileSync(p().cloudflare, JSON.stringify({ ...read(p().cloudflare), version: "0.31.0" }), { mode: 0o600 });
    expect(its.view().made).toEqual({ version: "0.31.0", isThis: false, starts: false });
    const before = secrets();
    its.update();
    expect(await ended()).toMatchObject({ what: "update", ended: { ok: true } });
    expect([its.view().made, secrets()]).toEqual([{ version: VERSION, isThis: true, starts: false }, before]);
    // As one that is there already, on the page that sets one up.
    await its.look();
    expect(its.view()).toMatchObject({ there: ["github", "instabox"], isReady: true });
    its.send();
    expect((await ended()).what).toBe("update");
    // One that isn't ready says so in its lines, and is no failure.
    standby = { prepared: { why: "npm answers 500" } };
    its.update();
    const { ended: how, lines } = await ended();
    expect([how, lines.join("\n")]).toEqual([
      { ok: false, why: null, at: expect.any(Number) },
      expect.stringContaining("It isn't ready: npm answers 500"),
    ]);
  });

  it("is deleted once its jobs ended, or at once", async () => {
    await setUp();
    standby = { owes: true };
    await its.remove(false);
    await until("it waits", () => its.view().work?.lines.length);
    expect(its.view().work).toMatchObject({
      ...{ what: "remove", ended: null },
      lines: [expect.stringContaining("(“Delete it anyway” doesn't wait)")],
    });
    expect(account.workers.size).toBe(1);
    await its.remove(true);
    expect((await ended()).ended).toEqual({ ok: true, why: null, at: expect.any(Number) });
    expect([account.workers.size, existsSync(p().cloudflare), its.view().made]).toEqual([0, false, null]);
  });

  it("isn't deleted while its starter doesn't answer, unless it is asked for anyway", async () => {
    await setUp();
    standby = { wrong: "it answers 500" };
    await its.remove(false);
    expect((await ended()).ended).toEqual({
      ok: false,
      why: expect.stringContaining("“Delete it anyway” deletes it"),
      at: expect.any(Number),
    });
    await its.remove(true);
    expect((await ended()).ended.ok).toBe(true);
    expect(account.workers.size).toBe(0);
  });

  it("says that what is kept of it here can't be read", async () => {
    writeFileSync(p().cloudflare, "no JSON");
    expect(its.view()).toMatchObject({ made: null, wrong: expect.any(String) });
  });
});
