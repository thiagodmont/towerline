import { describe, expect, it } from "bun:test";
import { type RouterView, WATCHES_NONE } from "../src/beats.ts";
import type { CloudflareView } from "../src/cloudflare/onpage.ts";
import type { MachineView } from "../src/machines.ts";
import { cloudsThere, routesThere, type WhoAsked, whoPart } from "../src/whoroutes.ts";
import { routed } from "./fixtures/jobs.ts";

const mac: MachineView = {
  ...{ name: "mac", role: { router: true, runner: true }, here: true, connected: true, seenAt: null, system: "macos" },
  ...{ arch: "arm64", version: "1.2.3", slots: 2, containers: null, used: 0, running: [], mayPush: null },
  ...{ projects: null, labels: [], paused: false, most: null, upgrade: null },
};
const phone: MachineView = {
  ...{ ...mac, name: "phone", role: { router: false, runner: true }, here: false, system: "linux", slots: 1 },
};
type Its = NonNullable<RouterView["standby"]>;
const its = (more: Partial<Its> = {}, router: Partial<RouterView> = {}): RouterView => ({
  ...{ ...routed, missing: [] },
  ...{ standby: { ...(routed.standby as Its), lent: null, works: false, brings: false, ...more }, ...router },
});
const there = { lent: 1, works: true };

/** The part as it is read, each of its texts apart. */
const read = (asked: WhoAsked, machines = [mac], ls = { running: 0, queued: 0 }) =>
  whoPart({ schema: 1, machines }, ls, { pauses: true, ...asked })
    .text.split(/<[^>]*>/)
    .map((words) => words.replaceAll("&#39;", "'").trim())
    .filter((words) => words !== "");
const html = (asked: WhoAsked) =>
  whoPart({ schema: 1, machines: [mac] }, { running: 0, queued: 0 }, { pauses: true, ...asked }).text;
const picked = (asked: WhoAsked) => /<li class="picked"><h3>(?:<[^>]*>)?(\w+)/.exec(html(asked))?.[1];
/** What the question says will be, by what each line is of. */
const says = (asked: WhoAsked, ...more: [MachineView[]?, { running: number; queued: number }?]) => {
  const words = whoPart({ schema: 1, machines: more[0] ?? [mac] }, more[1] ?? { running: 0, queued: 0 }, {
    ...{ pauses: true, change: "route-there", ...asked },
  }).text;
  const lines = [...words.matchAll(/<dt>(.*?)<\/dt><dd>(.*?)<\/dd>/g)];
  return Object.fromEntries(lines.map(([, of, what]) => [of, what?.replaceAll("&#39;", "'")])) as Record<
    string,
    string
  >;
};

describe("who routes, on the page", () => {
  it("is this machine or its standby, as it was chosen, and the other leads to its question", () => {
    expect(read({ router: its() }).slice(0, 5)).toEqual([
      ...["mac", ", which routes now", "It has the queue, and says where each job goes. It runs jobs too."],
      ...["Cloudflare", "It never sleeps. mac is then one of the machines that it sends jobs to."],
    ]);
    expect(html({ router: its() })).toContain('<a href="#/router?do=route-there">Cloudflare</a>');
    expect(html({ router: its() })).not.toContain("route-here");
    const chosen = { router: its(there, { takes: false }) };
    expect(read(chosen)).toEqual([
      ...["mac", "It would have the queue again, and Cloudflare would take over only while it is away."],
      ...["Cloudflare", ", which routes now"],
      "It never sleeps, and has the queue. mac is one of the machines that it sends jobs to.",
      "While Cloudflare can't be reached, mac takes the new pushes. When it can't run for 10 minutes, mac is the router again by itself.",
    ]);
    expect(html(chosen)).toContain('<a href="#/router?do=route-here">mac</a>');
    const mine = { schema: 1 as const, machines: [mac] };
    expect([its(), its(there), its({ lent: 1 }), undefined].map((one) => routesThere(one, mine))).toEqual([
      ...[false, true, false, false],
    ]);
    // Handed over for now, this machine is the router still, and nothing here says otherwise.
    expect(read({ router: its({ lent: 1 }) })[2]).toEndWith(
      "It runs jobs too. Its new pushes are handed over for now.",
    );
    // One that isn't on Cloudflare has no name that is known.
    expect(read({ router: its({ address: "https://its.example" }) })[3]).toBe("Your standby");
    // Only shown, by a dashboard that changes nothing.
    const shown = { pauses: false, change: "route-there" };
    expect(read({ ...shown, router: its() }).slice(0, 2)).toEqual([
      ...["mac", "has the queue, and says where each job goes. It runs jobs too."],
    ]);
    expect(read({ ...shown, router: its(there) })).toEqual([
      ...[
        "Cloudflare",
        "has the queue, and says where each job goes. mac is one of the machines that it sends jobs to.",
      ],
    ]);
  });

  it("asks for sure, and picks what it asks of: not what is so already", () => {
    const [now, then] = [its(), its(there, { takes: false })];
    expect([picked({ router: now }), picked({ router: now, change: "route-there" })]).toEqual(["mac", "Cloudflare"]);
    expect([picked({ router: then }), picked({ router: then, change: "route-here" })]).toEqual(["Cloudflare", "mac"]);
    for (const [router, change] of [
      [now, "route-here"],
      [then, "route-there"],
      [now, "hand-over"],
      [now, undefined],
    ] as const)
      expect(html({ router, change })).not.toContain('data-machines="route"');
    const asks = html({ router: now, change: "route-there" });
    // The one asked for has the question in its link's place, where the keyboard goes; and the other leads back.
    expect(asks).not.toContain("route-there");
    expect(asks).toContain('<a href="#/router">mac</a><span class="sr">, which routes now</span>');
    expect(asks).toContain(
      '<form class="panel changes" data-machines="route" data-to="there" aria-labelledby="route-title"><h2 id="route-title" data-first tabindex="-1">Make Cloudflare the router?</h2>',
    );
    expect(asks).toContain('<p class="said" id="route-said" role="status"></p>');
    expect(html({ router: then, change: "route-here" })).toContain('data-to="here"');
    expect(says({ router: then, change: "route-here" })).toEqual({
      "The queue": "New pushes are mac's again in under two minutes.",
      Cloudflare: "What runs there goes on to its end. What waits there comes here, with all that it did.",
      "While mac is away": "Cloudflare takes over after 2 minutes, and gives everything back.",
    });
    // One that can't be says why, for as long as that is so.
    expect(html({ router: its({ wrong: "a<b" }), change: "route-there" })).toContain(
      `<p class="said refused" id="route-said" data-own role="status">Its starter doesn&#39;t answer: a&lt;b.</p>`,
    );
    // Not where the pushes are handed over for now: that they stay so for good is this machine's own matter.
    expect(html({ router: its({ lent: 1, wrong: "no" }), change: "route-there" })).toContain(
      '<p class="said" id="route-said" role="status"></p>',
    );
  });

  it("says what becomes of the queue, of each machine and of the clouds", () => {
    const all = says({ router: its() });
    expect(Object.keys(all)).toEqual(["The queue", "mac", "What it did", "If it fails", "Whom you trust", "Cost"]);
    expect(all["Whom you trust"]).toStartWith(
      "Whoever may change what runs in your Cloudflare account can then have mac run",
    );
    expect(says({ router: its({ address: "https://its.example" }) })["Whom you trust"]).toContain(
      "what runs there can",
    );
    expect(all["The queue"]).toBe("New pushes go to Cloudflare from now on.");
    expect(all.mac).toStartWith("Becomes one of its machines, with its 2 slots. What you start in a terminal,");
    expect(all.Cost).toContain('<a href="https://developers.cloudflare.com/');
    expect(says({ router: its() }, [{ ...mac, slots: 0 }]).mac).toStartWith("Has no slots, so it is given no job.");
    // On another machine it costs nothing, sleeps as that one does, and is believed as whoever uses that one is.
    const onPhone = { machine: "phone", address: "https://192.168.1.10:7433" };
    const there = says({ router: its(onPhone) });
    expect(there).not.toHaveProperty("Cost");
    expect(there["Whom you trust"]).toStartWith(
      "Whoever may use phone can then have mac run the jobs of your branches",
    );
    expect(read({ router: its(onPhone) }).slice(3, 5)).toEqual([
      ...["phone", "It is another of your machines. mac is then one of the machines that it sends jobs to."],
    ]);
    expect(read({ router: its({ ...onPhone, lent: 1, works: true }, { takes: false }) }).join(" ")).toContain(
      "It is another of your machines, and has the queue.",
    );
    // What others charge isn't known.
    expect(says({ router: its({ address: "https://its.example" }) })).not.toHaveProperty("Cost");
    const queue = (running: number, queued: number) =>
      says({ router: its() }, [mac], { running, queued })["The queue"]?.replace(/^.*from now on\. /, "");
    expect([queue(1, 0), queue(0, 1), queue(6, 2), queue(2, 1)]).toEqual([
      "1 job runs here: it goes on to its end from here.",
      "1 job waits here: it goes on to its end from here.",
      "6 jobs run and 2 wait here: they go on to their end from here.",
      "2 jobs run and 1 waits here: they go on to their end from here.",
    ]);

    const asks: MachineView = { ...phone, standby: true };
    const off = "until <code>towerline config set standby on</code> is run there.";
    expect(says({ router: its() }, [mac, asks, { ...phone, name: "mini" }])).toMatchObject({
      ...{ phone: "Gets jobs from it too.", mini: `Gets no job from it ${off}` },
    });
    const many = [mac, asks, { ...asks, name: "desk" }, { ...phone, name: "mini" }, { ...phone, name: "pi" }];
    expect(says({ router: its() }, many)).toMatchObject({
      ...{ "phone and desk": "Get jobs from it too.", "mini and pi": `Get no job from it ${off}` },
    });

    // What is set here of each counts there too.
    const rest = [
      { ...asks, paused: true },
      { ...asks, name: "mini", projects: [] },
      { ...asks, name: "pi", projects: ["https://github.com/acme/web.git"] },
    ];
    expect(says({ router: its() }, [mac, ...rest])).toMatchObject({
      phone: "Paused, so no job goes there either.",
      ...{ mini: "May run no project yet, so no job goes there.", pi: "Gets jobs from it too." },
    });

    const sent = (...clouds: string[]) => its({}, { keys: clouds.map((cloud) => ({ cloud, ends: null, at: null })) });
    const clouds = (router: RouterView, on: string[], cloudflare?: Partial<CloudflareView>) =>
      says({ router, clouds: on, ...(cloudflare && { cloudflare: cloudflare as CloudflareView }) })["Your clouds"];
    const three = ["boat", "instabox", "github"];
    expect(clouds(sent("instabox", "github"), three)).toBe(
      "GitHub and Instabox get jobs from it. Boat doesn't, as it isn't set up for that: what only runs there waits.",
    );
    expect(clouds(sent("instabox"), three.slice(0, 2))).toStartWith("Instabox gets jobs from it. Boat doesn't");
    expect(clouds(sent(), three.slice(0, 2))).toBe(
      "Instabox and Boat don't, as it isn't set up for those: what only runs there waits.",
    );
    // Its token is there for the statuses too: whether it starts jobs on GitHub's machines is said apart.
    const made = { version: "1.2.3", isThis: true, starts: false };
    expect(clouds(sent("github"), ["github"], { made })).toStartWith("GitHub doesn't, as it isn't set up for that");
    expect(clouds(sent("github"), ["github"], { made: { ...made, starts: true } })).toBe("GitHub gets jobs from it.");
    // Not known, or none is on: nothing is said.
    expect([clouds(its({}, { keys: null }), three), clouds(sent("boat"), [])]).toEqual([undefined, undefined]);
    expect(cloudsThere(its({}, { keys: null }), undefined)).toBeUndefined();

    const why = "its token may not write to it";
    const missing = [
      { project: "web", why },
      { project: "api", why },
    ];
    const none = { project: "docs", why: WATCHES_NONE };
    expect(says({ router: its({}, { missing }) })["Not heard there"]).toBe(
      "The pushes of web and api wait until mac is the router again.",
    );
    expect(says({ router: its({}, { missing: [none] }) })).not.toHaveProperty("Not heard there");
  });
});
