import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RouterView, StandbyPlace } from "../src/beats.ts";
import type { CloudflareView } from "../src/cloudflare/onpage.ts";
import { Access, type DashboardSource, serve } from "../src/dashboard.ts";
import type { MachineView } from "../src/machines.ts";
import { routerPage } from "../src/pages.ts";
import type { ChangeView } from "../src/standbychanges.ts";
import { VERSION } from "../src/version.ts";
import { info, lsAt as now, routed } from "./fixtures/jobs.ts";

const samples = join(import.meta.dir, "..", "docs", "samples");
const [sample] = JSON.parse(readFileSync(join(samples, "machines.json"), "utf8")).machines as [MachineView];
const mac: MachineView = { ...sample, name: "mac", here: true, version: VERSION };
const mini: MachineView = {
  ...{ ...mac, name: "mini", here: false, role: { router: false, runner: true }, system: "linux", arch: "x64" },
  ...{ projects: null, used: 0, running: [], labels: [], paused: false },
};
const all = [mac, mini];

type Its = NonNullable<RouterView["standby"]>;
type Asked = NonNullable<Parameters<typeof routerPage>[4]>;
const cloudflare: CloudflareView = {
  ...{ made: { version: VERSION, isThis: true, starts: true }, wrong: null, account: null, clouds: ["instabox"] },
  ...{ starts: true, there: [], given: {}, heard: null, token: null, isReady: false, work: null, said: [] },
};
const none: CloudflareView = { ...cloudflare, made: null };
const place = (machine: string | null, more: Partial<StandbyPlace> = {}): StandbyPlace => ({
  ...{ machine, inUse: false, isThere: true, why: null },
  ...more,
});
const router = (places: StandbyPlace[], more: Partial<Its> = {}): RouterView => {
  const one = places.find(({ inUse }) => inUse);
  const address = one?.machine == null ? (routed.standby as Its).address : "https://192.168.1.10:7433";
  const standby = { ...(routed.standby as Its), machine: one?.machine ?? null, address, ...more };
  return { ...routed, missing: [], keys: [], places, standby: one === undefined ? null : standby };
};
const onCloudflare = [place(null, { inUse: true })];
const onMini = [place("mini", { inUse: true })];
const both = [place(null, { inUse: true }), place("mini")];
const onMiniToo = [place("mini", { inUse: true }), place(null)];

const at = (ms: number) => `[${(ms - now) / 60_000} min]`;
/** What a page is asked, but for `without`: it can't change that. */
type Without = { without?: "changing" | "cloudflare" };
const page = (its: RouterView, { without, ...asked }: Asked & Without = {}, machines = all) => {
  const given: Asked = { router: its, pauses: true, cloudflare, changing: null, ...asked };
  if (without !== undefined) delete given[without];
  const ls = { running: 0, queued: 0, targets: [] };
  return routerPage({ schema: 1, machines }, ls, now, at, given).text;
};
/** A part of the page, with its tags. */
const part = (text: string, name: string) => {
  const at = text.indexOf(`data-part="${name}"`);
  const next = text.indexOf("data-part=", at + 1);
  return text.slice(text.lastIndexOf("<", at), next < 0 ? undefined : text.lastIndexOf("<", next));
};
/** A text as it is read, each of its texts apart. */
const read = (text: string) =>
  text
    .split(/<[^>]*>/)
    .map((words) => words.replaceAll("&#39;", "'").trim())
    .filter((words) => words !== "");
const words = (text: string) => read(text).join(" ").replace(/\s+/g, " ");
const cards = (text: string) => /<ul class="routers".*?<\/ul>/s.exec(text)?.[0] ?? "";
const picked = (text: string) => words(/<li class="picked"><h3>(.*?)<\/h3>/.exec(text)?.[1] ?? "");

describe("where a standby can be, on the page", () => {
  it("is another of the user's machines too, one that can be asked", () => {
    const text = page(router(onCloudflare));
    expect(cards(text)).toContain('<a href="#/router?do=standby-there">Another machine</a>');
    expect(words(cards(text))).toEndWith(
      "One of yours that is always on, such as mini, can stand by in place of Cloudflare, and route.",
    );
    // One that could be asked now is the example, whichever is first.
    const away = { ...mini, name: "attic", connected: false };
    expect(words(cards(page(router(onCloudflare), {}, [mac, away, mini])))).toContain("such as mini,");
    expect(words(cards(page(router(onCloudflare), {}, [mac, away])))).toContain("such as attic,");
    // None where there is no other, or on a page that only shows.
    for (const other of [
      page(router(onCloudflare), {}, [mac]),
      page(router(onCloudflare), { without: "changing" }),
      page(router(onCloudflare), { without: "changing", change: "standby-there" }),
    ]) {
      expect(other).not.toContain("Another machine");
      expect(other).not.toContain("standby-there");
      expect(other).not.toContain("data-standby");
    }
  });

  it("is chosen among them, each with why it can't", () => {
    const old = { ...mini, name: "old", version: "0.1.0" };
    const away = { ...mini, name: "attic", connected: false };
    const some = { ...mini, name: "pi", projects: ["https://github.com/acme/web.git"], system: null };
    const text = page(router(onCloudflare), { change: "standby-there" }, [mac, mini, old, away, some]);
    expect(picked(text)).toBe("Another machine");
    expect(text).toContain('<a href="#/router">mac</a><span class="sr">, which routes now</span>');
    const rows = [...text.slice(text.indexOf('<ul class="hosts">')).matchAll(/<li>(.*?)<\/li>/gs)].map(
      ([, row]) => row as string,
    );
    expect(rows.map(words)).toEqual([
      "mini Linux x64 Set it up on mini",
      `old Linux x64 old has Towerline 0.1.0, and this machine ${VERSION}: both are to have the same.`,
      "attic Linux x64 attic isn't connected now.",
      "pi It may run only some projects, and a standby hears them all. Change what pi may run",
    ]);
    expect(rows[0]).toContain('<form data-standby data-on="mini"><button class="b" name="add" data-go="/router">');
    expect(rows.slice(1).join("")).not.toContain("<form");
    expect(rows[3]).toContain('href="#/router?machine=pi"');
    const said = words(text);
    expect(said).toContain("A second agent there takes your new pushes while mac is away, and gives everything back.");
    expect(said).toContain("It listens on its networks at port 7433, for mac and those that ask it for jobs.");
    expect(said).toContain("whoever may use that machine can change that.");
    // Its title has the focus, and there is one way out.
    expect(text).toContain('<h2 id="choose-title" data-first tabindex="-1">Which machine is to stand by?</h2>');
  });

  it("can be there from the start, with none on Cloudflare", () => {
    const start = router([]);
    const text = part(page(start, { cloudflare: none }), "who");
    expect(text).toContain('<a class="b" href="#/router?do=standby-there">Use another machine…</a>');
    expect(words(text)).toContain(
      "A standby does, in your Cloudflare account or on another machine of yours that is always on.",
    );
    const asked = part(page(start, { cloudflare: none, change: "standby-there" }), "who");
    expect(asked).toContain('data-on="mini"');
    expect(asked).not.toContain("Set up Cloudflare…");
    // With no other machine there is only Cloudflare, whatever is asked.
    const alone = part(page(start, { cloudflare: none, change: "standby-there" }, [mac]), "who");
    expect(alone).not.toContain("standby-there");
    expect(words(alone)).toContain("A standby in your Cloudflare account does.");
  });

  it("is being made there, or tried again, until it is there", () => {
    const adding: ChangeView = { what: "add", on: "mini", since: now, lines: ["Asking mini…"], ended: null };
    const goes = page(router([]), { cloudflare: none, changing: adding });
    expect(words(part(goes, "who"))).toEndWith("Nothing takes over while it is away now.");
    expect(part(goes, "who")).not.toContain('class="b');
    const lone = { cloudflare: none };
    const waits = part(page(router([place("mini", { isThere: false, why: "its port is taken" })]), lone), "who");
    expect(words(waits)).toContain(
      "Nothing takes over while it is away: jobs wait for it. mini is to host a standby, and isn't there yet: its port is taken. It goes on trying.",
    );
    expect(waits).toContain('<a class="b" href="#/router?do=remove-there">Remove…</a>');
    expect(waits).not.toContain("Set up Cloudflare…");
    expect(words(part(page(router([place("mini", { isThere: false })])), "who"))).toContain("isn't there yet. It goes");
  });

  it("is on one of two, and is changed over once that is asked for sure", () => {
    for (const [its, from, to, on] of [
      [router(both), "Cloudflare", "mini", "mini"],
      [router(onMiniToo), "mini", "Cloudflare", ""],
    ] as const) {
      const text = page(its);
      expect(cards(text)).toContain(`<a href="#/router?do=change-over">${to}</a>`);
      expect(words(cards(text))).toEndWith(
        `It is set up too, and takes over nothing. It can take the place of ${from}.`,
      );
      const asks = page(its, { change: "change-over" });
      expect(picked(asks)).toBe(to);
      expect(asks).toContain(`<form class="panel changes" data-standby data-on="${on}" aria-labelledby="over-title">`);
      const panel = asks.slice(asks.indexOf('aria-labelledby="over-title"'));
      expect(words(panel)).toContain(`Change over to ${to}?`);
      expect(words(panel)).toContain(
        `${from} Ends the jobs that it runs, if any, and gives back what it did. It stays set up, and takes over nothing. ${to} Takes over from then on while mac is away.`,
      );
      expect(panel).toContain('<button class="b solid" name="use" data-go="/router">Change over</button>');
      expect(panel).toContain('<p class="said" id="over-said" role="status"></p>');
    }
  });

  it("says why it can't be changed over now, for as long as that is so", () => {
    const why = (its: RouterView) =>
      /<p class="said refused" id="over-said" data-own role="status">(.*?)<\/p>/.exec(
        page(its, { change: "change-over" }),
      )?.[1];
    expect(why(router(both, { paused: true }))).toBe(
      "It is paused: have it take over again first, with the box below.",
    );
    // The pushes are with the one in use: they are taken back first, on their own.
    const lent = page(router(both, { lent: 1 }), { change: "change-over" });
    expect(lent).not.toContain("data-standby");
    expect(words(cards(lent))).toEndWith(
      "mini It is set up too. It can take the place of Cloudflare once the pushes are mac's again.",
    );
    expect(cards(lent)).not.toContain("change-over");
    // Nor to one that isn't there yet, which says why.
    const waits = [place(null, { inUse: true }), place("mini", { isThere: false, why: "its port is taken" })];
    const text = page(router(waits), { change: "change-over" });
    expect(words(cards(text))).toEndWith("mini It is to host a standby too, and isn't there yet: its port is taken.");
    expect(text).not.toContain("over-title");
  });

  it("is on a machine, which Cloudflare can take the place of", () => {
    const text = page(router(onMini), { cloudflare: none });
    expect(cards(text)).toContain('<a href="#/router?do=cloudflare">Cloudflare</a>');
    expect(words(cards(text))).toEndWith("It never sleeps. It can stand by in place of mini, and route.");
    // Where this page sets none up there, there is nothing to choose.
    expect(cards(page(router(onMini), { without: "cloudflare" }))).not.toContain("Cloudflare");
  });

  it("is said under its name, with what else is set up, and what can be done of each", () => {
    const mine = part(page(router(onMini), { cloudflare: none }), "standby");
    expect(words(mine)).toStartWith("mini your standby");
    for (const to of ["log", "remove-there"]) expect(mine).toContain(`href="#/router?do=${to}"`);
    // What is open has no button to it.
    const open = (change: string) => part(page(router(onMini), { cloudflare: none, change }), "standby");
    expect(open("log")).not.toContain("do=log");
    expect(open("remove-there")).not.toContain("do=remove-there");
    // What is asked of a machine is no question of the standby's.
    const other = part(page(router(onMini), { cloudflare: none, machine: "mini", change: "remove-there" }), "standby");
    expect(other).toContain("do=remove-there");

    const two = part(page(router(both)), "standby");
    expect(words(two)).toContain("Also set up mini, which takes over nothing Change over… Remove…");
    expect(two).toContain('href="#/router?do=change-over" aria-label="Change over to mini"');
    expect(two).toContain('href="#/router?do=remove-there" aria-label="Remove mini"');
    // Nothing leads to what is open: its question has the focus, not another way to it.
    for (const change of ["change-over", "remove-there"])
      expect(part(page(router(both), { change }), "standby")).not.toContain(`do=${change}`);
    // The one on Cloudflare is removed as it always was.
    const there = part(page(router(onMiniToo)), "standby");
    expect(there).toContain('href="#/router?do=remove" aria-label="Remove Cloudflare"');
    // It isn't there yet, or has the pushes: it is only removed.
    const waits = part(
      page(router([place(null, { inUse: true }), place("mini", { isThere: false, why: "no" })])),
      "standby",
    );
    expect(words(waits)).toContain("Also set up mini, which isn't there yet: no Remove…");
    expect(words(part(page(router(both, { lent: 1 })), "standby"))).toContain("which takes over nothing Remove…");
    // Neither while one is being changed, nor where that can't be.
    const change: ChangeView = { what: "use", on: "mini", since: now, lines: [], ended: null };
    for (const asked of [{ changing: change }, { without: "changing" as const }]) {
      const shown = part(page(router(both), asked), "standby");
      expect(words(shown)).toContain("Also set up mini, which takes over nothing");
      expect(shown).not.toContain("change-over");
      expect(shown).not.toContain("remove-there");
    }
    const work = { what: "update" as const, cloud: null, since: now, lines: [], ended: null };
    const sent = part(page(router(both), { cloudflare: { ...cloudflare, work } }), "standby");
    expect(sent).not.toContain("change-over");
    expect(sent).not.toContain("remove-there");
    const over = { ...work, ended: { ok: true, why: null, at: now } };
    expect(part(page(router(both), { cloudflare: { ...cloudflare, work: over } }), "standby")).toContain("change-over");
    // Nor can the one on Cloudflare, which would be refused now: that would be said of it, and of nothing that its user did.
    const old = { ...cloudflare, made: { version: "0.31.0", isThis: false, starts: true } };
    const keys = [{ cloud: "github", ends: "9Qf2", at: now }] as RouterView["keys"];
    const its = { ...router(both), keys };
    for (const [asked, can] of [
      [{ changing: change }, false],
      [{}, true],
    ] as const) {
      const shown = page(its, { ...asked, cloudflare: old, there: "github", change: "replace" });
      expect([/name="update"/.test(shown), /do=replace|name="replace"/.test(shown)]).toEqual([can, can]);
    }
    // What is wrong with one that is there: it is said before the pushes would go to it.
    const lacks = [place(null, { inUse: true }), place("mini", { why: "it can't read `web`" })];
    expect(words(part(page(router(lacks)), "standby"))).toContain(
      "Also set up mini, which takes over nothing: it can't read web Change over… Remove…",
    );
    // What is wrong with the one in use.
    const wrong = [place("mini", { inUse: true, why: "it can't read its clouds' keys" })];
    expect(words(part(page(router(wrong)), "standby"))).toContain("Wrong there it can't read its clouds' keys");
  });

  it("says what was left on Cloudflare, by one that was cut short, wherever the standby is", () => {
    const text = page(router(onMini));
    expect(words(cards(text))).toEndWith(
      "Cloudflare Setting one up there was cut short, or deleting it: go on with it, to have it stand by in place of mini.",
    );
    const said = part(text, "standby");
    expect(words(said)).toContain(
      "On Cloudflare something is there still: setting one up, or deleting it, was cut short Go on Remove…",
    );
    expect(said).toContain('href="#/router?do=cloudflare" aria-label="Go on with Cloudflare"');
    expect(said).toContain('href="#/router?do=remove" aria-label="Remove Cloudflare"');
    expect(part(page(router(onMini), { change: "remove" }), "doing")).toContain("Remove Cloudflare?");
    const waits = part(page(router([place("mini", { isThere: false })])), "who");
    expect(waits).toContain('<a class="b" href="#/router?do=cloudflare">Go on with Cloudflare</a>');
    expect(waits).toContain('<a class="b" href="#/router?do=remove">Remove Cloudflare…</a>');
    // Not where one is there, nor with nothing left.
    for (const other of [
      page(router(both)),
      page(router(onMiniToo)),
      page(router(onMini), { cloudflare: none }),
      page(router([place("mini", { isThere: false })]), { cloudflare: none }),
    ])
      expect(words(other)).not.toMatch(/something is|was cut short/i);
  });

  it("has no keys to show when it is on a machine, which has its own", () => {
    expect(page(router(onMiniToo))).toContain('<div data-part="there" hidden></div>');
    expect(page(router(both))).toContain('<div data-part="there" class="keys">');
  });

  it("is removed from there once that is asked for sure", () => {
    const text = part(page(router(onMini), { change: "remove-there" }), "doing");
    expect(words(text)).toStartWith("Remove the standby on mini? What it did is brought here first");
    expect(text).toContain('<form class="panel" data-standby data-on="mini"');
    expect(text).toContain('<button class="b red" name="remove" data-go="/router">Remove it</button>');
    // What is asked of a machine is asked under its row, and nothing here.
    const ofMachine = page(router(onMini), { machine: "mini", change: "remove-there" });
    expect(ofMachine).toContain('<div data-part="doing" class="standby doing"></div>');
    // Not with none there, nor while something is being done on Cloudflare: that is shown.
    expect(part(page(router(onCloudflare), { change: "remove-there" }), "doing")).not.toContain("<form");
    const work = { what: "update" as const, cloud: null, since: now, lines: ["Sending it…"], ended: null };
    const busy = part(page(router(both), { change: "remove-there", cloudflare: { ...cloudflare, work } }), "doing");
    expect(busy).toContain("Sending it…");
    expect(busy).not.toContain("data-standby");
  });
});

describe("what is being changed of which standby there is, on the page", () => {
  const change = (what: ChangeView["what"], ended: ChangeView["ended"] = null, on: string | null = "mini") =>
    part(page(router(both), { changing: { what, on, since: now, lines: ["One `line`"], ended } }), "doing");
  const title = (text: string) => words(/<h2[^>]*>(.*?)<\/h2>/.exec(text)?.[1] ?? "");
  const well = { ok: true, why: null, at: now };
  const unready = { ok: false, why: null, at: now };
  const badly = { ok: false, why: "mini said no", at: now };

  it("says how it goes, then how it ended", () => {
    const whats = ["add", "use", "remove"] as const;
    expect(whats.map((what) => [null, well, unready, badly].map((ended) => title(change(what, ended))))).toEqual([
      [
        ...["Setting it up on mini…", "It is set up on mini"],
        ...["It isn't ready on mini yet", "It isn't set up on mini"],
      ],
      [
        ...["Changing over to mini…", "mini stands by now"],
        ...["mini stands by now, and isn't ready yet", "Nothing was changed over"],
      ],
      ["Removing it from mini…", "It is removed from mini", "", "It isn't removed from mini yet"],
    ]);
    expect(title(change("use", null, null))).toBe("Changing over to Cloudflare…");
    const goes = change("add");
    expect(goes).toContain("<li>One <code>line</code></li>");
    expect(goes).toContain('<button class="b" name="stop" data-soon>Stop</button>');
    // Which it is: another may go on by the time that this one is stopped.
    expect(goes).toContain(`data-on="mini" data-since="${now}"`);
    expect(goes).not.toContain('name="seen"');
    const ended = change("add", badly);
    expect(ended).toContain('<p class="why bad">mini said no</p>');
    expect(ended).toContain('<button class="b" name="seen">Close</button>');
    expect(ended).not.toContain('name="stop"');
    expect(change("add", well)).toContain('<button class="b solid" name="seen">Close</button>');
  });

  it("is removed anyway only once that didn't go well", () => {
    const force = '<button class="b" name="remove" value="force">Remove it anyway</button>';
    expect(change("remove", badly)).toContain(force);
    expect(words(change("remove", badly))).toContain("what it did last and didn't give back yet is lost.");
    for (const text of [change("remove"), change("remove", well), change("add", badly), change("use", badly)])
      expect(text).not.toContain("force");
  });

  it("is what goes on, or else what is asked, or else how the last ended, on Cloudflare too", () => {
    const by = (since: number, ended: ChangeView["ended"], line: string) => ({ since, lines: [line], ended });
    const both = (its: ReturnType<typeof by>, there: ReturnType<typeof by>, change?: string) => {
      const work = { what: "update" as const, cloud: null, ...there };
      const asked: Asked = { changing: { what: "use", on: "mini", ...its }, cloudflare: { ...cloudflare, work } };
      const places = [place("mini", { inUse: true }), place(null)];
      return words(part(page(router(places), { ...asked, ...(change === undefined ? {} : { change }) }), "doing"));
    };
    const [old, late] = [now - 60_000, now];
    for (const change of [undefined, "log", "remove", "remove-there"]) {
      expect(both(by(late, null, "One"), by(old, well, "Two"), change)).toContain("One");
      expect(both(by(old, well, "One"), by(late, null, "Two"), change)).toContain("Two");
      // It is what goes on, also when the other was begun later.
      expect(both(by(old, null, "One"), by(late, well, "Two"), change)).toContain("One");
      expect(both(by(late, well, "One"), by(old, null, "Two"), change)).toContain("Two");
    }
    // The last to end is the news: one that was refused as another went on began after that one.
    const before = { ...badly, at: now - 1 };
    const [mine, theirs] = [
      [by(old, well, "One"), by(late, before, "Two")],
      [by(late, before, "One"), by(old, well, "Two")],
    ] as const;
    for (const [its, there] of [mine, theirs]) {
      expect(both(its, there, "log")).toStartWith("What was said of it");
      expect(both(its, there, "remove")).toStartWith("Remove Cloudflare?");
      expect(both(its, there, "remove-there")).toStartWith("Remove the standby on mini?");
    }
    expect(both(...mine)).toStartWith("mini stands by now One");
    expect(both(...theirs)).toStartWith("It is up to date Two");
  });

  it("is shown and removed where nothing can be set up on Cloudflare too", () => {
    const without = "cloudflare" as const;
    const changing: ChangeView = { what: "use", on: "mini", since: now, lines: ["One line"], ended: null };
    expect(part(page(router(onMini), { without, changing }), "doing")).toContain("<li>One line</li>");
    const asks = page(router(onMini), { without, change: "remove-there" });
    expect(part(asks, "doing")).toContain("Remove the standby on mini?");
    expect(page(router(onMini), { without, change: "log" })).toContain(
      '<div data-part="doing" class="standby doing"></div>',
    );
    expect(part(page(router(onMini), { without }), "standby")).not.toContain("do=log");
    expect(asks).not.toContain('data-part="there"');
  });

  it("is all that is asked meanwhile", () => {
    const changing: ChangeView = { what: "use", on: "mini", since: now, lines: [], ended: null };
    for (const its of [
      { changing },
      {
        cloudflare: {
          ...cloudflare,
          work: { what: "update" as const, cloud: null, since: now, lines: [], ended: null },
        },
      },
    ]) {
      const text = page(router(both), { ...its, change: "change-over" });
      expect(cards(text).match(/<h3>/g)).toHaveLength(2);
      expect(text).not.toContain("over-title");
    }
    const later = page(router(both), { changing: { ...changing, ended: well } });
    expect(cards(later).match(/<h3>/g)).toHaveLength(3);
  });
});

describe("the machine that hosts the standby, in the list", () => {
  const list = (asked: Asked = {}, its = router(onMini)) => part(page(its, asked), "list");

  it("says so, and stays one that may run every project", () => {
    expect(words(list())).toContain("mini Linux x64 Connected , hosts your standby");
    expect(words(list({}, router(onCloudflare)))).not.toContain("hosts your standby");
    const edits = list({ machine: "mini", repositories: ["https://github.com/acme/web.git"] });
    expect(words(edits)).toContain("May run Every project, as it hosts your standby: that one hears them all.");
    expect(edits).not.toContain('role="group" aria-labelledby="machine-may"');
    const others = list({ machine: "mini", repositories: ["https://github.com/acme/web.git"] }, router(onCloudflare));
    expect(others).toContain('role="group" aria-labelledby="machine-may"');
  });

  it("isn't removed before its standby is", () => {
    const text = list({ machine: "mini", change: "remove" });
    expect(words(text)).toContain("It hosts your standby. Remove that one first: what it did is brought here then.");
    expect(text).toContain('<a class="b" href="#/router?do=remove-there">Remove the standby…</a>');
    expect(text).not.toContain('<button class="b red"');
    expect(list({ machine: "mini", change: "remove" }, router(onCloudflare))).toContain('<button class="b red"');
  });
});

describe("which standby there is, as the dashboard is asked to change it", () => {
  const [PORT, KEY] = [4321, "ab".repeat(32)];
  let calls: unknown[][] = [];
  let wrong: Error | undefined;
  const does =
    (name: string) =>
    (...given: unknown[]) => {
      calls.push([name, ...given]);
      if (wrong !== undefined) throw wrong;
    };
  const its = {
    begin: does("begin"),
    seen: does("seen"),
    stop: async (since: number) => does("stop")(since),
    view: () => null,
  };
  const source = (more: object = { standby: () => its }) =>
    ({
      ...{ router: async () => router(both), machines: () => ({ schema: 1, machines: all }), pauses: true },
      ...{ queue: { list: () => [], history: () => [], get: () => undefined }, logs: undefined, now: () => now },
      ...{
        ls: () => ({ ...info, targets: [] }),
        cloudflare: () => ({ view: () => cloudflare, ...{ opened: () => {}, seen: () => {} } }),
      },
      ...{ configure: () => {}, settings: () => settings, timeZone: "UTC", ...more },
    }) as unknown as DashboardSource;
  const settings = {
    config: { targets: { value: [], set: true, running: null }, targetsOver: null, most: {}, size: {} },
    targets: [],
  };
  const origin = `http://127.0.0.1:${PORT}`;
  const ask = async (path: string, init: RequestInit = {}, of = source()) => {
    const headers = { host: `127.0.0.1:${PORT}`, authorization: `Bearer ${KEY}`, ...init.headers };
    const res = await serve(new Request(`${origin}${path}`, { ...init, headers }), of, new Access(KEY), PORT);
    return [res.status, await res.text()] as const;
  };
  const post = (what: string, body: unknown = {}, headers: Record<string, string> = { origin }, of = source()) => {
    calls = [];
    const text = typeof body === "string" ? body : JSON.stringify(body);
    return ask(`/api/standby/${what}`, { method: "POST", body: text, headers }, of);
  };

  it("does each thing that its page asks", async () => {
    for (const [what, body, call] of [
      ["add", { on: "mini" }, ["begin", { what: "add", on: "mini" }]],
      ["use", { on: "mini" }, ["begin", { what: "use", on: "mini" }]],
      ["use", { on: null }, ["begin", { what: "use", on: null }]],
      ["remove", { on: "mini" }, ["begin", { what: "remove", on: "mini" }]],
      ["remove", { on: "mini", force: true }, ["begin", { what: "remove", on: "mini", force: true }]],
      // What it is asked is the address's to say.
      ["add", { on: "mini", what: "remove" }, ["begin", { what: "add", on: "mini" }]],
      ["stop", { since: 5 }, ["stop", 5]],
      ["seen", { since: 5 }, ["seen", 5]],
    ] as [string, unknown, unknown[]][]) {
      expect(await post(what, body)).toEqual([200, "{}"]);
      expect(calls).toEqual([call]);
    }
  });

  it("puts away what ended before it on Cloudflare too, once how it ended was read", async () => {
    const both = source({ standby: () => its, cloudflare: () => ({ seen: does("seen there") }) });
    for (const path of ["/api/standby/seen", "/api/cloudflare/seen"]) {
      calls = [];
      const asks = { method: "POST", body: JSON.stringify({ since: 5 }), headers: { origin } };
      expect(await ask(path, asks, both)).toEqual([200, "{}"]);
      expect(calls).toEqual([
        ["seen", 5],
        ["seen there", 5],
      ]);
    }
  });

  it("is changed with its key, from its own page alone", async () => {
    const body = { on: "mini" };
    expect((await post("add", body, { origin, authorization: "Bearer 00" }))[0]).toBe(401);
    for (const other of ["https://evil.example", "null"])
      expect((await post("add", body, { origin: other }))[0]).toBe(403);
    expect((await post("add", body, {}))[0]).toBe(403);
    expect((await post("add", body, { origin }, source({})))[0]).toBe(404);
    expect((await ask("/api/standby/add"))[0]).toBe(405);
    expect((await post("other"))[0]).toBe(405);
    for (const [what, given] of [
      ["add", "{"],
      ["add", {}],
      ["add", { on: null }],
      ["add", { on: 1 }],
      ["use", {}],
      ["remove", { on: "mini", force: "yes" }],
      ["remove", { on: null }],
      ["stop", ""],
      ["seen", { since: 1.5 }],
    ] as [string, unknown][])
      expect([what, given, (await post(what, given))[0]]).toEqual([what, given, 400]);
    expect(calls).toEqual([]);
    // Why nothing was begun, as whatever does it says.
    for (const what of ["add", "stop"]) {
      wrong = new Error("mini isn't connected now");
      expect(await post(what, { ...body, since: 5 })).toEqual([409, "mini isn't connected now"]);
      wrong = undefined;
    }
  });

  it("is shown there, unless the dashboard only shows", async () => {
    expect((await ask("/api/router"))[1]).toContain("Change over…");
    const changing: ChangeView = { what: "add", on: "mini", since: now, lines: [], ended: null };
    const goes = source({ standby: () => ({ ...its, view: () => changing }) });
    expect((await ask("/api/router", {}, goes))[1]).toContain("Setting it up on mini…");
    expect((await ask("/api/router", {}, source({})))[1]).not.toContain("Change over…");
  });
});
