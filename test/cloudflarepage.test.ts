import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RouterView } from "../src/beats.ts";
import type { AccountView, CloudflareView, Doing, WorkView } from "../src/cloudflare/onpage.ts";
import { setUpPage } from "../src/cloudflarepage.ts";
import { Access, type DashboardSource, serve } from "../src/dashboard.ts";
import type { MachineView } from "../src/machines.ts";
import { routerPage } from "../src/pages.ts";
import { VERSION } from "../src/version.ts";
import { info, lsAt as now, routed } from "./fixtures/jobs.ts";

const DAY = 24 * 3600_000;
const ACCOUNT = "a".repeat(32);
const clock = (ms: number, seconds = false) => new Date(ms).toISOString().slice(11, seconds ? 19 : 16);
const HOSTILE = `<script>alert("x")</script>&'`;
const samples = join(import.meta.dir, "..", "docs", "samples");
const [mac] = JSON.parse(readFileSync(join(samples, "machines.json"), "utf8")).machines as [MachineView];

const view = (more: Partial<CloudflareView> = {}): CloudflareView => ({
  ...{ made: null, wrong: null, account: null, clouds: ["instabox", "boat"], starts: true, there: [], given: {} },
  ...{ heard: null, token: null, isReady: false, work: null, said: [], ...more },
});
const [web, api] = [
  { project: "web", repo: "https://github.com/acme/web.git" },
  { project: "api", repo: "https://github.com/acme/api.git" },
];
const found: Partial<CloudflareView> = {
  account: { is: "found", id: ACCOUNT, name: "Acme" },
  heard: { hears: [web, api], missing: [] },
  token: { page: "https://github.com/settings/personal-access-tokens/new?name=x", only: ["acme/web"], elsewhere: [] },
};
const work = (what: Doing, more: Partial<WorkView> = {}): Partial<CloudflareView> => ({
  work: { ...{ what, cloud: null, since: now, lines: ["Sending it…"], ended: null }, ...more },
});
/** A page as it is read: its tags gone. */
const words = (text: string) =>
  text
    .replace(/<[^>]*>/g, " ")
    .replaceAll("&#39;", "'")
    .replace(/\s+/g, " ")
    .trim();
/** A part of a page, with its tags. */
const part = (text: string, name: string) => {
  const from = text.lastIndexOf("<", text.indexOf(`data-part="${name}"`));
  const tag = /^<(\w+)/.exec(text.slice(from))?.[1] ?? "";
  const ends = { form: "</form>", section: "</section>", div: "</div>" }[tag] ?? "";
  return text.slice(from, text.indexOf(ends, from));
};

describe("the page that sets a standby up on Cloudflare", () => {
  const none: RouterView = { ...routed, standby: null, keys: null };
  const page = (more: Partial<CloudflareView> = {}, typed?: string, router = none) =>
    setUpPage(view(more), router, typed).text;

  it("has the same parts whatever they say, so that each is put in place alone", () => {
    const parts = (text: string) => [...text.matchAll(/data-part="([a-z-]+)"/g)].map(([, name]) => name);
    const all = ["work", "account", "token", "keys", "key-instabox", "key-boat", "made"];
    const states = [
      page(),
      page(found),
      page({ ...found, ...work("set-up") }),
      page(found, "github"),
      page({}, "boat"),
    ];
    for (const one of [...states, page({}, undefined, routed)]) {
      expect(parts(one)).toEqual(all);
      // The page's policy lets no style in an attribute through.
      expect(one).not.toContain("style=");
    }
  });

  it("is there beside a standby on a machine, which stays the one in use", () => {
    const its = routed.standby as NonNullable<RouterView["standby"]>;
    const place = (machine: string | null, inUse: boolean) => ({ machine, inUse, isThere: true, why: null });
    const onMini: RouterView = { ...routed, standby: { ...its, machine: "mini" }, places: [place("mini", true)] };
    const text = page({ ...found, isReady: true }, undefined, onMini);
    expect(text).not.toContain(" hidden");
    expect(words(text)).toContain(
      "It can take over while this machine is away in place of mini, in your own Cloudflare",
    );
    const made = part(text, "made");
    expect(words(made)).toContain("mini is your standby still, until you change over on the Router page.");
    expect(made).toContain('<button class="b solid" name="send">Set it up</button>');
    const first = page({ ...found, isReady: true });
    expect(words(first)).toContain("It takes over while this machine is away, in your own Cloudflare account.");
    expect(words(first)).not.toContain("standby still");
    // One that is set up there is changed on the Router page, in use or not.
    for (const there of [routed, { ...onMini, places: [place("mini", true), place(null, false)] }]) {
      const done = page(found, undefined, there);
      expect(words(part(done, "work"))).toBe("This machine has a standby there already. To the Router page");
      expect(done.match(/class="step[^"]*" hidden/g)).toHaveLength(6);
    }
  });

  it("says what is to be done to sign in, and which account it goes to", () => {
    const says = (account: AccountView | null) => part(page({ account }), "account");
    for (const account of [null, { is: "asking" } as const])
      expect(says(account)).toContain("<p data-soon>Asking <code>wrangler</code>");
    const again = '<button class="b" name="look">Check again</button>';
    for (const [needs, commands] of [
      ["install", "npm install --global wrangler\nwrangler login"],
      ["update", "npm install --global wrangler@latest\nwrangler login"],
      ["login", "wrangler login"],
    ] as const) {
      const text = says({ is: "unready", needs, why: "no" });
      expect(text).toContain(`<pre>${commands}</pre>`);
      expect(text).toContain(again);
    }
    expect(says({ is: "wrong", why: `it has <no> \`rights\`` })).toContain(
      '<p class="bad">It has &lt;no&gt; <code>rights</code>.</p>',
    );
    const several = says({
      is: "several",
      accounts: [
        { id: "a1", name: HOSTILE },
        { id: "b2", name: "Labs" },
      ],
    });
    expect(several).toContain('<button class="b" name="look" value="b2">Labs</button>');
    expect(several).not.toContain("<script>");
    const its = says({ is: "found", id: ACCOUNT, name: HOSTILE });
    expect(its).toContain('class="step over"');
    expect(words(its)).toContain("✓ Signed in. It goes to the account &lt;script&gt;");
  });

  it("asks for a GitHub token once the account is known, with where one is made", () => {
    expect(part(page(), "token")).not.toContain("<input");
    const token = { ...(found.token as NonNullable<CloudflareView["token"]>), elsewhere: ["labs/site"] };
    const asks = part(page({ ...found, token }), "token");
    expect(asks).toContain(`<a href="${token.page}" target="_blank" rel="noreferrer">Make one on GitHub's page</a>`);
    expect(words(asks)).toContain("Only select repositories : acme/web.");
    expect(words(asks)).toContain(
      "Commit statuses (read and write) and Actions (read and write), and lives for 366 days.",
    );
    expect(words(asks)).toContain("the pushes of labs/site wait for this machine.");
    // What it costs is each one's own: where that is said, and no amount.
    expect(words(page())).toMatch(/Cloudflare charges for the time that the container is there: their prices/);
    expect(words(page())).not.toContain("$");
    expect(words(part(page({ ...found, starts: false }), "token"))).not.toContain("Actions");
    // Its field is no password's, which a browser would offer to keep.
    expect(asks).toMatch(/<input id="token-key" name="key" class="name secret" type="text"[^>]*autocomplete="off"/);
    expect(asks).toContain('<button class="b solid" name="token" data-types aria-disabled="true">Save</button>');
  });

  it("says what a token that was typed is good for, by its end alone", () => {
    const missing = [
      { ...api, why: "it doesn't have it" },
      { project: "docs", why: "it watches nothing" },
    ];
    const its = { ...found, given: { github: { ends: "9Qf2" } } };
    const text = part(page({ ...its, heard: { hears: [web], missing } }), "token");
    expect(text).toContain("</span>9Qf2</span>");
    expect(words(text)).toContain("✓ Works for web. Replace Not for api: it doesn't have it.");
    expect(words(text)).not.toContain("docs");
    expect(text).toContain('<button class="act" name="token">Test it again</button>');
    expect(part(page(its), "token")).not.toContain("Test it again");
    // One too short for its end to be kept.
    expect(part(page({ ...found, given: { github: { ends: null } } }), "token")).not.toContain("ends in");
    const another = part(page(its, "github"), "token");
    expect(another).toContain(" data-first>");
    expect(another).toContain('data-go="/router?do=cloudflare"');
    expect(another).toContain('<a class="b" href="#/router?do=cloudflare">Cancel</a>');
    expect(words(part(page({ ...found, there: ["github"] }), "token"))).toContain("✓ It has one already.");
  });

  it("asks for the key of each cloud that is on", () => {
    expect(part(page(), "key-boat")).toBe('<section data-part="key-boat" hidden>');
    const its = { ...found, given: { instabox: { ends: "7f3a" } }, there: ["boat"] };
    expect(words(part(page(its), "key-instabox"))).toContain("Instabox key ends in •••• 7f3a ✓ Works. Remove");
    expect(part(page(its), "key-instabox")).toContain('data-of="instabox"');
    expect(words(part(page(its), "key-boat"))).toContain("Boat key ✓ It has one already. Replace");
    const asks = part(page(its, "boat"), "key-boat");
    expect(asks).toContain('<label for="key-boat">Boat key</label>');
    expect(asks).toContain(" data-first>");
    const isOver = (more: Partial<CloudflareView>) => part(page(more), "keys").includes('class="step over"');
    expect([isOver(found), isOver(its), isOver({ ...its, account: null })]).toEqual([false, true, false]);
    // With GitHub's machines alone, the token is all.
    const alone = { ...found, clouds: [] };
    expect(words(part(page(alone), "keys"))).toContain("GitHub's machines are your only cloud");
    expect([isOver(alone), isOver({ ...alone, given: { github: { ends: "9Qf2" } } })]).toEqual([false, true]);
  });

  it("says what will be made and what it lacks, and is asked for once it lacks nothing", () => {
    const made = (more: Partial<CloudflareView>) => part(page(more), "made");
    const button = '<button class="b solid" name="send"';
    expect(made({})).toContain(`${button} aria-disabled="true">`);
    expect(words(made({}))).toContain("It needs a sign-in and a GitHub token first.");
    expect(words(made({ ...found, starts: false }))).toContain(
      "It needs a GitHub token and the key of one cloud first.",
    );
    const its = { ...found, given: { github: { ends: null }, boat: { ends: null } }, starts: false, isReady: true };
    expect(made(its)).toContain(`${button}>`);
    expect(words(made(its))).not.toContain("It needs a");
    expect(words(made(its))).toContain("It hears the pushes of web and api. The keys");
    const missing = [{ project: HOSTILE, why: "no" }];
    expect(made({ ...its, heard: { hears: [web], missing } })).toContain("Not of &lt;script&gt;");
  });

  it("says how it goes in the place of the steps, and how it ended", () => {
    const goes = page({ ...found, ...work("set-up", { lines: ["Sending it…", `it says ${HOSTILE}`] }) });
    expect(goes.match(/<(section|form)[^>]* hidden>/g)?.length).toBe(6);
    expect(words(part(goes, "work"))).toContain("Setting it up… Sending it… it says &lt;script&gt;");
    expect(goes).toContain('<button class="b" name="stop" data-soon>Stop</button>');
    const well = part(page({ ...found, ...work("set-up", { ended: { ok: true, why: null, at: now } }) }), "work");
    expect(words(well)).toContain("It is ready");
    expect(well).toContain('<button class="b solid" name="seen" data-go="/router">To the Router page</button>');
    const not = part(
      page({ ...found, ...work("set-up", { ended: { ok: false, why: "`npm` says <no>", at: now } }) }),
      "work",
    );
    expect(words(not)).toContain("It isn't set up yet");
    expect(not).toContain('<p class="why bad"><code>npm</code> says &lt;no&gt;</p>');
    expect(not).toContain('<button class="b" name="seen">Back to the keys</button>');
    // One that is there already is changed on the Router page.
    const there = page({}, undefined, routed);
    expect(words(part(there, "work"))).toContain("This machine has a standby there already. To the Router page");
    expect(there.match(/<(section|form)[^>]* hidden>/g)?.length).toBe(6);
  });
});

describe("a standby on Cloudflare, on the Router page", () => {
  const made = { version: VERSION, isThis: true, starts: true };
  const keys = [
    { cloud: "github", ends: "9Qf2", at: now },
    { cloud: "instabox", ends: "7f3a", at: now - DAY },
  ];
  type Asked = NonNullable<Parameters<typeof routerPage>[4]>;
  const page = (more: Partial<CloudflareView> = {}, asked: Asked = {}, router: Partial<RouterView> = {}) =>
    routerPage({ schema: 1, machines: [mac] }, { running: 0, queued: 0, targets: [] }, now, clock, {
      ...{ router: { ...routed, keys, ...router }, cloudflare: view({ made, ...more }), pauses: true, ...asked },
    }).text;
  const there = (...of: Parameters<typeof page>) => part(page(...of), "there");
  const doing = (...of: Parameters<typeof page>) => {
    const text = page(...of);
    return text.slice(text.indexOf('data-part="doing"'), text.lastIndexOf("<", text.indexOf('data-part="list"')));
  };

  it("is offered where there is none, and gone on with where it was cut short", () => {
    const who = (more: Partial<CloudflareView>) => part(page(more, {}, { standby: null }), "who");
    expect(who({ made: null })).toContain('<a class="b solid" href="#/router?do=cloudflare">Set up Cloudflare…</a>');
    expect(who({ made: null })).not.toContain("do=remove");
    expect(words(who({}))).toContain("was cut short, and something of it is there.");
    expect(who({})).toContain('<a class="b solid" href="#/router?do=cloudflare">Go on</a>');
    expect(who({})).toContain('<a class="b" href="#/router?do=remove">Remove…</a>');
    // Not while one is being made, or deleted.
    expect(words(who(work("set-up")))).toEndWith("Nothing takes over while it is away now.");
    expect(who(work("set-up", { ended: { ok: false, why: "no", at: now } }))).toContain("Go on</a>");
    // Its keys are asked for where it is set up.
    expect(page({}, {}, { standby: null })).toContain('<div data-part="there" hidden></div>');
    // On a page that changes nothing, the terminal does.
    const reads = routerPage({ schema: 1, machines: [mac] }, { running: 0, queued: 0, targets: [] }, now, clock, {
      router: { ...routed, standby: null },
    }).text;
    expect(reads).toContain("towerline router add cloudflare");
    expect(reads).not.toMatch(/do=cloudflare|data-part="(there|doing)"/);
  });

  it("lists its keys by their ends, with how each is", () => {
    const rows = there()
      .split("<tr>")
      .slice(2)
      .map((row) => words(row));
    expect(rows).toEqual([
      "GitHub token ends in •••• 9Qf2 Works for web and api. Ends in 200 d. Replace",
      `Instabox ends in •••• 7f3a Sent ${clock(now - DAY)} Replace Remove`,
      "Boat - None: a job that runs only there waits for this machine Add",
    ]);
    expect(there()).toContain(
      '<a class="act" href="#/router?there=boat&amp;do=replace" aria-label="Add the Boat key there">Add</a>',
    );
    const token = (more: object, router: Partial<RouterView> = {}) =>
      words(
        there({}, {}, { standby: { ...(routed.standby as NonNullable<RouterView["standby"]>), ...more }, ...router })
          .split("<tr>")
          .slice(2, 3)
          .join(""),
      );
    expect(token({ prepared: null })).toContain("Not tried there yet");
    expect(token({ tokenEnds: null })).toContain("Works for web and api. Replace");
    expect(token({ tokenEnds: now + 3 * DAY })).toContain("It ends in 3 d: replace it.");
    expect(token({ tokenEnds: now - DAY })).toContain("It has ended: replace it.");
    expect(token({}, { hears: [], missing: [{ ...web, why: "no" }] })).toContain("9Qf2 Not for web. Ends in 200 d.");
    // One that isn't on here any more, and one of which little is known.
    const old = [...keys, { cloud: "celesto", ends: null, at: null }];
    expect(words(there({}, {}, { keys: old }))).toContain(
      "Celesto not known Celesto is off here: it is deleted the next time that this is sent",
    );
    // So another in its place would be too.
    expect(there({}, {}, { keys: old })).toContain("there=celesto&amp;do=remove");
    expect(there({}, {}, { keys: old })).not.toContain("there=celesto&amp;do=replace");
    expect(there({}, { there: "celesto", change: "replace" }, { keys: old })).toStartWith("<div");
    expect(there({}, { there: "celesto", change: "remove" }, { keys: old })).toStartWith("<form");
    expect(words(there({ clouds: ["celesto"] }, {}, { keys: old }))).toContain("It isn't known here when it was sent");
    expect(words(there({}, {}, { keys: null }))).toContain("Which keys it has isn't known");
  });

  it("asks for a key in the place of one, or before one is deleted, under its row", () => {
    const asks = there({}, { there: "instabox", change: "replace" });
    expect(asks).toStartWith('<form data-part="there" class="keys" data-cloudflare data-of="instabox"');
    expect(asks).toContain('<label for="there-key">Instabox key</label>');
    // The link that asked is gone, so that the field has the focus in its place; the others' are there.
    expect(asks).not.toContain("there=instabox");
    expect(asks).toContain("there=github");
    expect(asks).toContain('name="replace" data-types data-go="/router" aria-disabled="true">Save</button>');
    expect(words(asks)).toContain("in the place of the one that ends in 7f3a, which takes a minute.");
    expect(words(there({}, { there: "boat", change: "replace" }))).toContain("sent to Cloudflare, beside the others");
    const deletes = there({}, { there: "instabox", change: "remove" });
    expect(words(deletes)).toContain("Delete the Instabox key that ends in 7f3a on Cloudflare?");
    expect(deletes).toContain('<button class="b red" name="remove-key" data-go="/router">Delete it</button>');
    // Not for a cloud that has no row, nor as something is being done there.
    expect(there({}, { there: "celesto", change: "replace" })).toStartWith("<div");
    expect(there(work("update"), { there: "instabox", change: "replace" })).toStartWith("<div");
    // What is asked of a key is no question about the standby.
    expect(doing({}, { there: "instabox", change: "remove" })).not.toContain("Remove Cloudflare?");
    expect(page({}, { there: "instabox", change: "hand-over" })).not.toContain("Hand over now?");
  });

  it("says that what is there is another Towerline's, and brings it up to date", () => {
    const older = { version: "0.31.0", isThis: false, starts: false };
    expect(words(page({ made: older }))).toContain(
      `What is on Cloudflare is from Towerline 0.31.0, and this is ${VERSION}. Bring it up to date`,
    );
    // Or that it was sent before GitHub's machines were turned on.
    const before = { made: { ...made, starts: false } };
    expect(words(page(before))).toContain("so it starts no job there. Send it again");
    for (const more of [{}, { ...before, starts: false }, { made: older, ...work("update") }])
      expect(page(more)).not.toContain('<button class="b solid" name="update">');
  });

  it("shows what was said of it, and asks before it is removed", () => {
    const text = page();
    const [log, remove] = [
      '<a class="b" href="#/router?do=log">Show its log</a>',
      '<a class="b" href="#/router?do=remove">Remove…</a>',
    ];
    const has = (text: string) => [text.includes(log), text.includes(remove)];
    expect(has(text)).toEqual([true, true]);
    // Each but the one that is open.
    expect(has(page({}, { change: "log" }))).toEqual([false, true]);
    expect(has(page({}, { change: "remove" }))).toEqual([true, false]);
    expect(has(page({}, { change: "remove", there: "boat" }))).toEqual([true, true]);
    expect(has(page(work("update"), { change: "remove" }))).toEqual([true, true]);
    expect(doing()).toContain('class="standby doing"></div>');
    expect(words(doing({}, { change: "log" }))).toContain("Nothing, since the agent started.");
    const said = [{ at: now, line: `it <can't> start \`x\`` }];
    expect(doing({ said }, { change: "log" })).toContain(
      `<li><time>${clock(now, true)}</time> it &lt;can&#39;t&gt; start <code>x</code></li>`,
    );
    const asks = doing({}, { change: "remove" });
    expect(words(asks)).toContain("Remove Cloudflare?");
    expect(asks).toContain('<button class="b red" name="remove" data-go="/router">Remove it</button>');
    // One that this machine didn't make isn't its to remove.
    expect(doing({ made: null }, { change: "remove" })).not.toContain("name=");
    expect(page({ made: null })).not.toContain("do=remove");
  });

  it("says how it goes, with what each key is called", () => {
    const title = (what: Doing, more: Partial<WorkView> = {}) =>
      words(/<h2 id="work-title".*?<\/h2>/.exec(doing(work(what, more)))?.[0] ?? "");
    const ended = (ok: boolean) => ({ ended: { ok, why: null, at: now } });
    expect(title("replace", { cloud: "instabox" })).toBe("Putting the Instabox key there…");
    expect(title("replace", { cloud: "github", ...ended(true) })).toBe("The GitHub token is there");
    expect(title("remove-key", { cloud: "boat", ...ended(false) })).toBe("The Boat key is there still");
    expect(title("update", ended(true))).toBe("It is up to date");
    // What waits for its jobs can be deleted at once; what is being deleted, or is, can't be more.
    const force = '<button class="b" name="remove" value="force">Delete it anyway</button>';
    expect(doing(work("remove", { lines: ["Waiting for the standby…"] }))).toContain(force);
    expect(doing(work("remove", ended(false)))).toContain(force);
    expect(doing(work("remove", { lines: ["Deleting `x`…"] }))).not.toContain(force);
    expect(doing(work("remove", ended(true)))).not.toContain(force);
    expect(doing(work("update", ended(false)))).toContain('<button class="b" name="seen">Close</button>');
  });
});

describe("the standby on Cloudflare, as the dashboard is asked to change it", () => {
  const [PORT, KEY] = [4321, "ab".repeat(32)];
  const SECRET = "ibk_secretsecret7f3a";
  let calls: unknown[][] = [];
  let wrong: Error | undefined;
  const does =
    (name: string) =>
    (...given: unknown[]) => {
      calls.push([name, ...given.filter((one) => !(one instanceof AbortSignal))]);
      if (wrong !== undefined) throw wrong;
    };
  const its = Object.fromEntries(
    [
      "look",
      "token",
      "key",
      "send",
      "update",
      "replace",
      "removeKey",
      "remove",
      "stop",
      "seen",
      "forget",
      "opened",
    ].map((name) => [name, does(name)]),
  );
  const source = (more: object = { cloudflare: () => ({ ...its, view: () => view() }) }) =>
    ({
      ...{ router: async () => ({ ...routed, standby: null }), machines: () => ({ schema: 1, machines: [mac] }) },
      ...{ queue: { list: () => [], history: () => [], get: () => undefined }, logs: undefined, now: () => now },
      ...{
        ls: () => ({ ...info, targets: [] }),
        configure: () => {},
        settings: () => settings,
        timeZone: "UTC",
        ...more,
      },
    }) as unknown as DashboardSource;
  const settings = {
    config: { targets: { value: [], set: true, running: null }, targetsOver: null, most: {}, size: {} },
    targets: [],
  };
  const at = `http://127.0.0.1:${PORT}`;
  const ask = async (path: string, init: RequestInit = {}, of = source()) => {
    const headers = { host: `127.0.0.1:${PORT}`, authorization: `Bearer ${KEY}`, ...init.headers };
    const res = await serve(new Request(`${at}${path}`, { ...init, headers }), of, new Access(KEY), PORT);
    return [res.status, await res.text()] as const;
  };
  const post = (what: string, body: unknown = {}, headers: Record<string, string> = { origin: at }, of = source()) => {
    [calls, wrong] = [[], wrong];
    const text = typeof body === "string" ? body : JSON.stringify(body);
    return ask(`/api/cloudflare/${what}`, { method: "POST", body: text, headers }, of);
  };

  it("does each thing that its page asks", async () => {
    for (const [what, body, call] of [
      ["look", {}, ["look", undefined]],
      ["look", { account: ACCOUNT }, ["look", ACCOUNT]],
      ["token", { key: SECRET }, ["token", SECRET]],
      ["token", {}, ["token", undefined]],
      ["cloud-key", { cloud: "boat", key: SECRET }, ["key", "boat", SECRET]],
      ["forget", { cloud: "boat", key: SECRET }, ["key", "boat"]],
      ["send", { account: ACCOUNT }, ["send", ACCOUNT]],
      // It says which account it shows: one that says none is refused, as no account is called so.
      ["send", {}, ["send", "undefined"]],
      ["update", "", ["update"]],
      ["replace", { cloud: "github", key: SECRET }, ["replace", "github", SECRET]],
      ["remove-key", { cloud: "boat" }, ["removeKey", "boat"]],
      ["remove", {}, ["remove", false]],
      ["remove", { force: true }, ["remove", true]],
      ["stop", { since: 5 }, ["stop", 5]],
      ["seen", { since: 5 }, ["seen", 5]],
      ["close", {}, ["forget"]],
    ] as [string, unknown, unknown[]][]) {
      expect(await post(what, body)).toEqual([200, "{}"]);
      expect(calls).toEqual([call]);
    }
  });

  it("is changed with its key, from its own page alone, and says nothing of a key that it was given", async () => {
    const body = { cloud: "boat", key: SECRET };
    expect((await post("cloud-key", body, { origin: at, authorization: "Bearer 00" }))[0]).toBe(401);
    for (const origin of ["https://evil.example", "null"])
      expect((await post("cloud-key", body, { origin }))[0]).toBe(403);
    expect((await post("cloud-key", body, {}))[0]).toBe(403);
    expect((await post("cloud-key", body, { origin: at }, source({})))[0]).toBe(404);
    expect((await ask("/api/cloudflare/cloud-key"))[0]).toBe(405);
    expect((await post("other"))[0]).toBe(405);
    expect(calls).toEqual([]);
    for (const [what, given] of [
      ["cloud-key", `{"cloud":"boat","key":"${SECRET}`],
      ["cloud-key", { cloud: SECRET, key: SECRET }],
      ["cloud-key", { cloud: "boat" }],
      ["cloud-key", { cloud: "boat", key: [SECRET] }],
      ["replace", { cloud: "boat" }],
      ["remove-key", {}],
      ["look", { account: 1 }],
      ["look", { account: "../a" }],
      ["send", { account: "acme" }],
      ["remove", { force: "yes" }],
      ["stop", {}],
      ["seen", { since: "5" }],
      ["token", { key: { [SECRET]: 1 } }],
    ] as [string, unknown][]) {
      const [status, text] = await post(what, given);
      expect([what, status, calls]).toEqual([what, 400, []]);
      expect(text).not.toContain("secretsecret");
    }
    // Why not, as whatever does it says.
    wrong = new Error("Boat doesn't know this key");
    expect(await post("cloud-key", body)).toEqual([409, "Boat doesn't know this key"]);
    wrong = undefined;
  });

  it("is set up on a page of its own, which says that somebody is there", async () => {
    calls = [];
    const [status, text] = await ask("/api/router?do=cloudflare&cloud=boat");
    expect([status, calls]).toEqual([200, [["opened"]]]);
    expect(text).toContain('<h1 tabindex="-1">Set up Cloudflare</h1>');
    calls = [];
    expect((await ask("/api/router"))[1]).toContain("Set up Cloudflare…");
    expect((await ask("/api/router?do=cloudflare", {}, source({})))[1]).toContain("Who routes");
    expect(calls).toEqual([]);
  });
});
