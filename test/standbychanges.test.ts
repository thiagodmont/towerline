import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RouterView, StandbyView } from "../src/beats.ts";
import { makeCertificate } from "../src/certificate.ts";
import { Hosted } from "../src/hosted.ts";
import { type Paths, paths } from "../src/paths.ts";
import { alone, type ChangeAsked, parseChange, StandbyChanges } from "../src/standbychanges.ts";
import { keeps, lends, pauses, readStarter } from "../src/starterfile.ts";
import { VERSION } from "../src/version.ts";
import { routed } from "./fixtures/jobs.ts";
import { until } from "./until.ts";

const PHONE = "0123456789abcdef".repeat(2);
const AT = "https://192.168.1.10:7433";
const cert = makeCertificate().cert;
const CLOUDFLARE = { address: "https://its.example", key: "c".repeat(43) };

let p: Paths;
let hosted: Hosted;
/** What the agent says besides what is in its folder, and how it answers for a machine's name. */
let view: Partial<RouterView>;
let standby: Partial<StandbyView>;
let names: Record<string, string>;
/** Whether that machine begins as it is told, and what it says else. */
let begins: boolean;
let its: StandbyChanges;
let asked: number;
/** What happens as the agent is asked how its standby is. */
let meanwhile: (() => void) | undefined;

beforeEach(() => {
  p = paths(mkdtempSync(join(tmpdir(), "tl-changes-")));
  hosted = new Hosted({ p, say: () => {}, changed: () => {} });
  [view, standby, names, begins, asked, meanwhile] = [{}, {}, { phone: PHONE }, true, 0, undefined];
  its = make();
});
afterEach(async () => {
  await its.close();
  rmSync(p.dir, { recursive: true, force: true });
});

const says = (more: object = {}) =>
  hosted.hears(PHONE, { hash: hosted.wants(PHONE)?.hash, cert, addresses: [AT], ...more });
const router = async (): Promise<RouterView> => {
  asked++;
  meanwhile?.();
  const at = readStarter(p.starter);
  const its = { ...(routed.standby as StandbyView), prepared: { version: VERSION, sent: "s", why: null }, ...standby };
  return { ...routed, missing: [], standby: at === undefined ? null : { ...its, paused: at.paused }, ...view };
};
const make = (options = {}, answers = router) =>
  new StandbyChanges({
    ...{ p, router: answers, hosted: () => hosted.state },
    nameOf: (id) => Object.keys(names).find((name) => names[name] === id),
    host: (name, on) => {
      if (!on) return hosted.ends();
      const id = names[name.toLowerCase()];
      if (id === undefined) throw new Error(`no machine is called \`${name}\``);
      hosted.begins(id);
      if (begins) says();
    },
    options: { pollMs: 1, waitMs: 40, hostMs: 40, ...options },
  });

/** Begins it, and what was said once it ended. */
async function does(what: ChangeAsked["what"], on: string | null, force = false) {
  its.begin({ what, on, ...(force ? { force } : {}) });
  await ended();
  const { lines, ended: how } = its.view() ?? {};
  return { lines: lines ?? [], ...how };
}
const ended = () => until("it to end", () => !its.busy);

describe("what is asked of a router's standby", () => {
  it("is to have one on a machine, to change over, or to have it no more", () => {
    expect(parseChange({ what: "add", on: "phone" })).toEqual({ what: "add", on: "phone" });
    expect(parseChange({ what: "use", on: null, force: false })).toEqual({ what: "use", on: null });
    expect(parseChange({ what: "remove", on: "phone", force: true })).toEqual({
      ...{ what: "remove", on: "phone", force: true },
    });
    const wrong: [unknown, string][] = [
      [undefined, "`what` is add, use or remove"],
      [{ what: "stop", on: "phone" }, "`what` is add, use or remove"],
      [{ what: "add" }, "`on` is a machine's name, or null for Cloudflare"],
      [{ what: "use", on: "" }, "`on` is a machine's name, or null for Cloudflare"],
      [{ what: "add", on: null }, "Cloudflare's is set up and deleted by a command of its own"],
      [{ what: "remove", on: null }, "Cloudflare's is set up and deleted by a command of its own"],
      [{ what: "remove", on: "phone", force: "yes" }, "`force` is true or false"],
    ];
    for (const [value, why] of wrong) expect([value, parseChange(value)]).toEqual([value, why]);
  });
});

describe("a standby on one of a router's machines", () => {
  it("is asked for, waited for and said, and what was done is shown until it was read", async () => {
    expect([its.view(), its.busy]).toEqual([null, false]);
    its.begin({ what: "add", on: "phone" });
    expect(its.busy).toBe(true);
    its.seen();
    expect(its.view()).toMatchObject({ what: "add", on: "phone", since: expect.any(Number), ended: null });
    expect(() => its.begin({ what: "use", on: null })).toThrow("something is being changed already");
    await ended();
    expect(its.view()).toEqual({
      ...{
        what: "add",
        on: "phone",
        since: expect.any(Number),
        ended: { ok: true, why: null, at: expect.any(Number) },
      },
      lines: [
        "Waiting for phone to begin…",
        `✓ phone hosts it, at ${AT}`,
        "Trying its sign-ins…",
        "✓ It is ready: it takes over once this machine is away for 2 minutes, and gives back what it did when it returns",
        "`towerline router` says how it is. `router pause` has it take over no more, and `router remove phone` deletes it",
      ],
    });
    // Whoever read of one before that is late: this one is shown still.
    const since = its.view()?.since as number;
    its.seen(since - 1);
    expect(its.view()?.since).toBe(since);
    its.seen(since);
    expect(its.view()).toBeNull();
    its.seen(since);
  });

  it("isn't asked for when it would hear no push, or another machine hosts one", async () => {
    view = { hears: [], missing: [{ project: "docs", why: "it has no address" }] };
    expect((await does("add", "phone")).why).toBe("a standby would have nothing to run: docs: it has no address");
    view = { hears: [], missing: [] };
    expect((await does("add", "phone")).why).toContain("no project of this machine watches a branch");
    view = {};
    expect((await does("add", "tablet")).why).toBe("no machine is called `tablet`");
    expect((await does("add", "phone")).ok).toBe(true);
    names.tablet = "f".repeat(32);
    expect((await does("add", "tablet")).why).toBe("phone hosts it: `towerline router remove phone` first");
    // One that isn't known here any more hosts it still.
    names = { tablet: "f".repeat(32) };
    expect((await does("add", "tablet")).why).toBe(
      "another machine hosts it: `towerline router remove 'another machine'` first",
    );
    // There is no other that it could be, whatever its user calls it.
    expect((await does("remove", "phone")).ok).toBe(true);
    expect(hosted.state).toBeUndefined();
  });

  it("isn't asked for once that is stopped before anything was asked", async () => {
    const answers = Promise.withResolvers<void>();
    its = make({}, async () => {
      await answers.promise;
      return router();
    });
    its.begin({ what: "add", on: "phone" });
    await its.stop();
    answers.resolve();
    await Bun.sleep(5);
    expect([its.view()?.ended?.why, hosted.state]).toEqual(["stopped", undefined]);
  });

  it("isn't asked for any more once that is stopped, unless it hosted it before", async () => {
    begins = false;
    its = make({ hostMs: 60_000 });
    const stops = async () => {
      its.begin({ what: "add", on: "phone" });
      await until("it to wait", () => (its.view()?.lines.length ?? 0) > 0);
      await its.stop();
      return its.view()?.ended?.why;
    };
    expect([await stops(), hosted.state]).toEqual(["stopped", undefined]);
    // Asked for before, and tried on.
    hosted.begins(PHONE);
    expect([await stops(), hosted.state?.machine]).toEqual(["stopped", PHONE]);
  });

  it("is there all the same when the wait for its sign-ins is stopped", async () => {
    standby = { prepared: null };
    its = make({ waitMs: 60_000 });
    its.begin({ what: "add", on: "phone" });
    await until("it to wait", () => its.view()?.lines.at(-1) === "Trying its sign-ins…");
    await its.stop();
    expect(its.view()).toMatchObject({ ended: { ok: false, why: null } });
    expect(its.view()?.lines.at(-1)).toBe(
      "Stopped waiting: this machine's standby is the one on phone all the same. `towerline router` says how it is",
    );
    expect(readStarter(p.starter)?.machine).toBe(PHONE);
    // What fails by itself is no such stop.
    meanwhile = () => {
      if (its.view()?.lines.at(-1) === "Trying its sign-ins…") throw new Error("no answer");
    };
    expect((await does("add", "phone")).why).toBe("no answer");
  });

  it("isn't said to take over while its user has it paused, or it has the pushes", async () => {
    await does("add", "phone");
    pauses(p.starter, true);
    const again = await does("add", "phone");
    expect([again.ok, again.lines.slice(2)]).toEqual([
      true,
      ["It is paused, as it was: `towerline router resume` has it take over again"],
    ]);
    pauses(p.starter, false);
    lends(p.starter, 5);
    const lent = await does("add", "phone");
    expect([lent.ok, lent.lines.slice(2).join(" ")]).toEqual([
      true,
      "It has your new pushes still, as you asked, and runs them as it was. Once `towerline router take-back` has given them back, it is made ready to take over with this Towerline",
    ]);
  });

  it("isn't there yet while that machine says nothing, or why it can't: it goes on trying", async () => {
    begins = false;
    expect(await does("add", "phone")).toEqual({
      ...{ ok: false, why: null, at: expect.any(Number) },
      lines: [
        "Waiting for phone to begin…",
        "It isn't there yet: it wasn't heard yet",
        "It goes on trying. `towerline router` says how it is, and `router remove phone` ends it",
      ],
    });
    says({ addresses: [], cert: "", why: "its port is taken" });
    expect((await does("add", "phone")).lines[1]).toBe("It isn't there yet: its port is taken");
    says();
    expect((await does("add", "phone")).ok).toBe(true);
  });

  it("isn't ready while a sign-in isn't enough: that is said, by whose it is", async () => {
    const [web, api] = [routed.hears[0] as (typeof routed.hears)[0], { project: "api", repo: "x", why: "not enough" }];
    view = { hears: [], missing: [{ ...api, project: "web" }, api] };
    expect(await does("add", "phone")).toEqual({
      ...{ ok: false, why: null, at: expect.any(Number) },
      lines: [
        ...["Waiting for phone to begin…", `✓ phone hosts it, at ${AT}`, "Trying its sign-ins…"],
        "It hears no push, so it takes over nothing: phone's sign-in to GitHub isn't enough for it (`gh auth login` there)",
        ...["It doesn't hear those of web: not enough", "It doesn't hear those of api: not enough"],
      ],
    });
    view = { hears: [web], missing: [api, { project: "docs", why: "it watches none" }] };
    const { ok, lines } = await does("add", "phone");
    expect([ok, lines.at(-1)]).toEqual([true, "It doesn't hear those of api: not enough"]);
    view = {};
    standby = { prepared: { version: VERSION, sent: "s", why: "no room" } };
    expect((await does("add", "phone")).lines.slice(-2)).toEqual([
      "It isn't ready: no room",
      "Its starter goes on trying. `towerline router` says how it is, and `towerline router remove phone` deletes it",
    ]);
    // What was prepared for another version is no word of this one.
    standby = { prepared: { version: "0.1.0", sent: "s", why: null }, wrong: "it doesn't answer" };
    expect(await does("add", "phone")).toMatchObject({
      ...{ ok: false, lines: expect.arrayContaining(["It isn't ready: it doesn't answer"]) },
    });
    standby = { prepared: null };
    expect((await does("add", "phone")).lines.at(-2)).toBe("It isn't ready: its starter doesn't say why");
  });
});

describe("changing over between two standbys", () => {
  beforeEach(async () => {
    keeps(p.starter, CLOUDFLARE);
    expect((await does("add", "phone")).lines.at(-1)).toBe(
      "This machine's standby is the one on Cloudflare still: `towerline router use phone` changes over",
    );
  });
  const inUse = () => readStarter(p.starter)?.machine ?? null;

  it("waits until nothing is left with the one before, and goes there and back", async () => {
    standby = { owes: true };
    its.begin({ what: "use", on: "phone" });
    await until("it to wait", () => asked > 5);
    // It is told that it stands in no more, first.
    expect([inUse(), readStarter(p.starter)?.paused]).toEqual([null, true]);
    standby = {};
    await ended();
    expect(its.view()).toMatchObject({
      ended: { ok: true, why: null },
      lines: [
        "Waiting for the standby to end its jobs, and to give back what it did (`towerline router remove cloudflare --force` doesn't wait)…",
        "✓ The standby is the one on phone now. The one on Cloudflare stays set up, and takes over nothing",
        ...["Trying its sign-ins…", expect.stringContaining("✓ It is ready: "), expect.any(String)],
      ],
    });
    expect(readStarter(p.starter)).toMatchObject({ machine: PHONE, paused: false, aside: CLOUDFLARE });
    expect((await does("use", "PHONE")).lines).toEqual(["✓ The standby is the one on PHONE already"]);
    const back = await does("use", null);
    expect(back.lines).toContain("Making it ready there (about a minute)…");
    expect(back.lines).toContain(
      "✓ The standby is the one on Cloudflare now. The one on phone stays set up, and takes over nothing",
    );
    expect([back.ok, inUse()]).toEqual([true, null]);
  });

  it("leaves it as it was when it is stopped, when it can't be asked, or when it is resumed meanwhile", async () => {
    standby = { owes: true };
    its.begin({ what: "use", on: "phone" });
    await until("it to wait", () => asked > 5);
    await its.stop();
    expect(its.view()?.ended).toEqual({ ok: false, why: "stopped", at: expect.any(Number) });
    const same = { ...CLOUDFLARE, paused: false };
    expect(readStarter(p.starter)).toMatchObject(same);

    standby = { wrong: "no way there" };
    expect((await does("use", "phone")).why).toBe(
      "its starter doesn't answer (no way there): what its standby did last may not be here yet. `towerline router remove cloudflare --force` deletes it all the same",
    );
    expect(readStarter(p.starter)).toMatchObject(same);

    standby = {};
    meanwhile = () => {
      if (readStarter(p.starter)?.paused === true) pauses(p.starter, false);
    };
    expect((await does("use", "phone")).why).toBe("it was resumed, or removed, meanwhile");
    expect(readStarter(p.starter)).toMatchObject(same);
  });

  it("isn't done once it was stopped, or the other is gone, as the last word of the one before comes", async () => {
    const same = { ...CLOUDFLARE, paused: false };
    // The agent's answer that nothing is left is on its way.
    its = make({}, async () => {
      await Bun.sleep(1);
      void its.stop();
      return router();
    });
    expect((await does("use", "phone")).why).toBe("stopped");
    expect(readStarter(p.starter)).toMatchObject({ ...same, aside: { machine: PHONE } });
    // Nor is an answer waited for that doesn't come.
    its = make({}, () => new Promise(() => {}));
    its.begin({ what: "use", on: "phone" });
    await its.stop();
    expect([its.view()?.ended?.why, readStarter(p.starter)?.paused]).toEqual(["stopped", false]);
    its = make();
    // All machines are removed meanwhile, which waits for nothing.
    meanwhile = () => hosted.ends();
    expect((await does("use", "phone")).why).toBe("the other standby isn't set up any more");
    expect(readStarter(p.starter)).toEqual(same);
  });

  it("is stopped by whom it was asked, and not what somebody asked for after that", async () => {
    standby = { owes: true };
    its.begin({ what: "use", on: "phone" });
    const since = its.view()?.since as number;
    await its.stop(since - 1);
    expect(its.busy).toBe(true);
    await its.stop(since);
    expect(its.view()?.ended?.why).toBe("stopped");
  });

  it("is refused with none there, and while it is paused or has the pushes: neither is over unsaid", async () => {
    expect((await does("use", "tablet")).why).toBe(
      "no standby is set up on tablet: `towerline router add tablet` does",
    );
    pauses(p.starter, true);
    expect((await does("use", "phone")).why).toBe("the standby is paused: `towerline router resume` first");
    pauses(p.starter, false);
    lends(p.starter, 5);
    expect((await does("use", "phone")).why).toBe(
      "your new pushes are handed over to the one on Cloudflare: `towerline router take-back` first",
    );
    expect(readStarter(p.starter)).toMatchObject({ ...CLOUDFLARE, lent: 5 });
    rmSync(p.starter);
    expect((await does("use", "phone")).why).toBe("no standby is set up from this machine");
    says();
    expect((await does("use", null)).why).toBe(
      "no standby is set up on Cloudflare: `towerline router add cloudflare` does",
    );
  });
});

describe("a machine that is to host the standby no more", () => {
  it("is waited for when its standby is in use, and then none is left", async () => {
    expect((await does("remove", "phone")).why).toBe("phone hosts no standby of this machine's");
    await does("add", "phone");
    expect((await does("remove", "tablet")).why).toBe("tablet hosts no standby of this machine's");
    standby = { owes: true };
    [asked] = [0];
    its.begin({ what: "remove", on: "Phone" });
    await until("it to wait", () => asked > 5);
    expect([hosted.state?.isThere, readStarter(p.starter)?.paused]).toEqual([true, true]);
    standby = {};
    await ended();
    expect(its.view()).toMatchObject({
      ended: { ok: true, why: null },
      lines: [
        "Waiting for the standby to end its jobs, and to give back what it did (`--force` doesn't wait)…",
        "✓ Phone hosts it no more, and deletes what there is of it once it hears so",
        "Nothing takes over while this machine is away now",
      ],
    });
    expect([hosted.state, existsSync(p.starter)]).toEqual([undefined, false]);
  });

  it("isn't waited for with `--force`, nor when it isn't in use: the one on Cloudflare is, then", async () => {
    await does("add", "phone");
    standby = { wrong: "it is lost" };
    expect((await does("remove", "phone")).why).toContain("`--force` deletes it all the same");
    expect(readStarter(p.starter)?.paused).toBe(false);
    expect(await does("remove", "phone", true)).toMatchObject({ ok: true });

    keeps(p.starter, CLOUDFLARE);
    await does("add", "phone");
    expect(await does("remove", "phone")).toMatchObject({
      ok: true,
      lines: [
        expect.any(String),
        "This machine's standby is the one on Cloudflare now: `towerline router` says how it is",
      ],
    });
    expect(readStarter(p.starter)).toEqual({ ...CLOUDFLARE, paused: false });
  });

  it("leaves the one on Cloudflare paused when its user paused the one before", async () => {
    await does("add", "phone");
    keeps(p.starter, CLOUDFLARE);
    pauses(p.starter, true);
    expect((await does("remove", "phone")).lines.at(-1)).toBe(
      "It is paused, as it was: `towerline router resume` has it take over again",
    );
    expect(readStarter(p.starter)).toEqual({ ...CLOUDFLARE, paused: true });
  });

  it("keeps what its user asked for when it is cut short: a pause, or the pushes that are handed over", async () => {
    await does("add", "phone");
    standby = { owes: true };
    const stops = async () => {
      its.begin({ what: "remove", on: "phone" });
      await until("it to wait", () => (its.view()?.lines.length ?? 0) > 0);
      const meanwhile = readStarter(p.starter);
      await its.stop();
      expect(its.view()?.ended?.why).toBe("stopped");
      const { paused, lent, works } = readStarter(p.starter) ?? {};
      return [
        [meanwhile?.paused, meanwhile?.lent],
        [paused, lent, works],
      ];
    };
    pauses(p.starter, true);
    expect(await stops()).toEqual([
      [true, undefined],
      [true, undefined, undefined],
    ]);
    pauses(p.starter, false);
    lends(p.starter, 5, true);
    expect(await stops()).toEqual([
      [true, undefined],
      [false, 5, true],
    ]);
  });

  it("is let go when which one it is can't be read: by the name that is known, or else as its user says", async () => {
    await does("add", "phone");
    const broken = () => {
      writeFileSync(p.host, "{");
      hosted = new Hosted({ p, say: () => {}, changed: () => {} });
    };
    broken();
    expect((await does("add", "phone")).why).toEndWith("`towerline router remove` with that machine's name first");
    expect((await does("remove", "tablet")).why).toBe("tablet hosts no standby of this machine's");
    expect((await does("remove", "phone")).ok).toBe(true);
    expect([hosted.state, existsSync(p.host), existsSync(p.starter)]).toEqual([undefined, false, false]);
    broken();
    expect((await does("add", "phone")).why).toStartWith("another machine hosts it");
    expect(await does("remove", "phone")).toMatchObject({ ok: true });
    expect((await does("add", "phone")).ok).toBe(true);
  });
});

describe("a change that goes on in the agent", () => {
  it("is the only one, wherever another is asked for", async () => {
    await alone(p, async () => {
      expect((await does("add", "phone")).why).toBe(
        "the standby is being set up or changed already, in another terminal or on the dashboard",
      );
    });
    expect(hosted.state).toBeUndefined();
  });

  it("is ended as the agent stops, and none begins after that", async () => {
    begins = false;
    its = make({ hostMs: 60_000 });
    its.begin({ what: "add", on: "phone" });
    await until("it to wait", () => (its.view()?.lines.length ?? 0) > 0);
    await its.close();
    expect(its.view()?.ended).toEqual({ ok: false, why: "the agent stopped", at: expect.any(Number) });
    // The next one goes on with it.
    expect(hosted.state?.machine).toBe(PHONE);
    expect(() => its.begin({ what: "add", on: "phone" })).toThrow("the agent stopped");
    // Nothing goes on: there is nothing to stop.
    await new StandbyChanges({ p, router, hosted: () => undefined, nameOf: () => undefined, host: () => {} }).stop();
  });
});
