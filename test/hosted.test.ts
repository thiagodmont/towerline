import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeCertificate } from "../src/certificate.ts";
import { Hosted, parseHosts, placesOf } from "../src/hosted.ts";
import { type Paths, paths } from "../src/paths.ts";
import { idles, keeps, lends, readStarter } from "../src/starterfile.ts";

const [PHONE, OTHER] = ["0123456789abcdef".repeat(2), "f".repeat(32)];
const [HOME, WORK] = ["https://192.168.1.10:7433", "https://10.0.0.7:7433"];
const cert = makeCertificate().cert;
const KEY = "k".repeat(43);
const hash = "a".repeat(64);
const hashOf = (key: string) => createHash("sha256").update(key).digest("hex");
const CLOUDFLARE = { address: "https://its.example", key: "c".repeat(43) };

let p: Paths;
let said: string[];
let changes: number;
beforeEach(() => {
  p = paths(mkdtempSync(join(tmpdir(), "tl-hosted-")));
  [said, changes] = [[], 0];
});
afterEach(() => rmSync(p.dir, { recursive: true, force: true }));

const make = () => new Hosted({ p, say: (line) => said.push(line), changed: () => void changes++ });
const kept = () => JSON.parse(readFileSync(p.host, "utf8")) as { machine: string; key: string };
/** What that machine says, of the router that it was told of last. */
const says = (its: Hosted, more: object = {}) => ({
  ...{ hash: its.wants(PHONE)?.hash, cert, addresses: [HOME, WORK], ...more },
});

describe("what a machine says that it hosts", () => {
  it("is where its starter is, with which certificate, and what is wrong", () => {
    const all = { hash, cert, addresses: [HOME, WORK] };
    expect(parseHosts(all)).toEqual(all);
    const celesto = ["0123456789ab", "ba9876543210"];
    expect(parseHosts({ ...all, celesto, why: "the port\u001b[2J is taken" })).toEqual({
      ...{ ...all, celesto, why: "the port?[2J is taken" },
    });
    expect(parseHosts({ hash, addresses: [], cert: "", why: "x".repeat(600) })).toEqual({
      ...{ hash, addresses: [], cert: "", why: "x".repeat(500) },
    });
    for (const none of ["0123456789ab", [], ["not one", 5]]) expect(parseHosts({ ...all, celesto: none })).toEqual(all);
    expect(parseHosts({ ...all, celesto: ["not one", ...celesto] })).toEqual({ ...all, celesto });
  });

  it("is nothing when it isn't said as this Towerline knows it", () => {
    const all = { hash, cert, addresses: [HOME] };
    for (const one of [
      ...[undefined, null, "x", [], {}, { ...all, hash: "A".repeat(64) }, { ...all, why: 5 }, { ...all, cert: "x" }],
      ...[
        { ...all, addresses: undefined },
        { ...all, addresses: "https://x" },
        { ...all, cert: undefined },
      ],
      ...[
        { ...all, addresses: ["http://192.168.1.10:7433"] },
        { ...all, addresses: [`${HOME}/path`] },
      ],
      { ...all, addresses: Array.from({ length: 100 }, (_, i) => `https://10.0.0.${i}:7433`) },
    ])
      expect([one, parseHosts(one)]).toEqual([one, undefined]);
  });
});

describe("the machine that hosts a router's standby", () => {
  it("is told for whom, by a hash of the key, and says where the starter is", () => {
    const its = make();
    expect([its.state, its.wants(PHONE), its.wants(undefined)]).toEqual([undefined, null, null]);
    its.begins(PHONE);
    expect(kept().machine).toBe(PHONE);
    expect(kept().key).toMatch(/^[\w-]{43}$/);
    expect(statSync(p.host).mode & 0o777).toBe(0o600);
    expect(its.wants(PHONE)).toEqual({ hash: hashOf(kept().key) });
    expect([its.wants(OTHER), its.wants(undefined)]).toEqual([null, null]);
    expect(its.state).toEqual({ machine: PHONE, isThere: false, why: "it wasn't heard yet" });

    // Another's word of it is nothing, and so is its own for another router.
    its.hears(OTHER, says(its));
    its.hears(undefined, says(its));
    its.hears(PHONE, null);
    its.hears(PHONE, says(its, { hash }));
    expect([readStarter(p.starter), changes]).toEqual([undefined, 0]);
    its.hears(PHONE, says(its, { addresses: [], cert: "", why: "it has no address yet" }));
    expect(its.state).toEqual({ machine: PHONE, isThere: false, why: "it has no address yet" });

    its.hears(PHONE, says(its));
    const at = { address: HOME, cert, addresses: [HOME, WORK], key: kept().key, machine: PHONE };
    expect(readStarter(p.starter)).toEqual({ ...at, paused: false });
    expect(its.state).toEqual({ machine: PHONE, isThere: true });
    expect([changes, said]).toEqual([1, [`its standby can be on another machine now, at ${HOME}`]]);
    // The same again is no news, and what is wrong there is said though it is there.
    its.hears(PHONE, says(its, { why: "one of its addresses is taken" }));
    expect([changes, its.state?.why]).toEqual([1, "one of its addresses is taken"]);
    // An address that it still has stays the one that is used.
    its.hears(PHONE, says(its, { addresses: [WORK, HOME] }));
    expect(readStarter(p.starter)?.address).toBe(HOME);
    its.hears(PHONE, says(its, { addresses: [WORK] }));
    expect(readStarter(p.starter)).toEqual({ ...at, address: WORK, addresses: [WORK], paused: false });
    expect([changes, said.length]).toEqual([3, 1]);
  });

  it("is the same one after the agent was started again, and asked for twice", () => {
    make().begins(PHONE);
    const { key } = kept();
    const again = make();
    again.begins(PHONE);
    expect(kept().key).toBe(key);
    expect(() => again.begins(OTHER)).toThrow("another machine hosts this one's standby");
    again.hears(PHONE, says(again));
    expect(make().state).toEqual({ machine: PHONE, isThere: true, why: undefined as never });
    expect(readStarter(p.starter)?.key).toBe(key);
  });

  it("keeps each key of Celesto's that it asked with: what one asked for before may run still", () => {
    const its = make();
    its.begins(PHONE);
    for (const celesto of ["0123456789ab", "ba9876543210", "0123456789ab"])
      its.hears(PHONE, says(its, { celesto: [celesto] }));
    expect(readStarter(p.starter)?.celesto).toEqual(["0123456789ab", "ba9876543210"]);
    expect(changes).toBe(2);
    its.hears(PHONE, says(its));
    expect(readStarter(p.starter)?.celesto).toEqual(["0123456789ab", "ba9876543210"]);
  });

  it("is said to be from before this, when it says nothing of it", () => {
    const its = make();
    its.begins(PHONE);
    its.hears(PHONE, undefined);
    expect(its.state).toEqual({
      ...{ machine: PHONE, isThere: false, why: "its Towerline is from before this: upgrade it" },
    });
  });

  it("is beside one on Cloudflare, which stays in use, and that one alone is left once it ends", () => {
    keeps(p.starter, CLOUDFLARE);
    for (const file of [p.told, p.back]) writeFileSync(file, "{}");
    const its = make();
    its.begins(PHONE);
    its.hears(PHONE, says(its));
    expect(readStarter(p.starter)).toMatchObject({ ...CLOUDFLARE, aside: { machine: PHONE } });
    its.ends();
    expect(readStarter(p.starter)).toEqual({ ...CLOUDFLARE, paused: false });
    expect([its.state, its.wants(PHONE), existsSync(p.host), existsSync(p.told)]).toEqual([
      ...[undefined, null, false, true],
    ]);
    // With none left, what was heard of a standby goes too.
    its.begins(PHONE);
    rmSync(p.starter);
    its.hears(PHONE, says(its));
    its.ends();
    expect([p.starter, p.told, p.back].filter(existsSync)).toEqual([]);
  });

  it("ends as the next agent starts, when the one before was ended in the middle of it", () => {
    const its = make();
    its.begins(PHONE);
    its.hears(PHONE, says(its));
    rmSync(p.host);
    expect(make().state).toBeUndefined();
    expect(readStarter(p.starter)).toBeUndefined();
    // Neither is one that isn't by the key that it has now.
    keeps(p.starter, { address: HOME, cert, addresses: [HOME], key: "o".repeat(43), machine: PHONE });
    make().begins(PHONE);
    expect(make().state).toEqual({ machine: PHONE, isThere: false, why: "it wasn't heard yet" });
    expect(readStarter(p.starter)).toBeUndefined();
    expect(said).toEqual([`its standby can be on another machine now, at ${HOME}`]);
  });

  it("is as its user left it as the next agent starts, when the one before was ended as it waited for it", () => {
    keeps(p.starter, CLOUDFLARE);
    lends(p.starter, 5, true);
    idles(p.starter, true);
    make();
    const lent = { ...CLOUDFLARE, paused: false, lent: 5, works: true as const };
    expect(readStarter(p.starter)).toEqual(lent);
    // Also when it isn't known which machine is to host one.
    writeFileSync(p.host, "{");
    idles(p.starter, true);
    make();
    expect(readStarter(p.starter)).toEqual(lent);
  });

  it("is none when only the starter's file can't be read, and is known as soon as that can be", () => {
    writeFileSync(p.starter, "{");
    const its = make();
    expect(said).toEqual([`can't say which machine hosts its standby: \`${p.starter}\`: it isn't JSON`]);
    expect([its.state, its.wants(PHONE)]).toEqual([undefined, null]);
    rmSync(p.starter);
    its.begins(PHONE);
    expect(its.state?.machine).toBe(PHONE);
  });

  it("isn't known when that can't be read: no machine is told that it hosts none, which deletes all of it", () => {
    keeps(p.starter, { address: HOME, cert, addresses: [HOME], key: KEY, machine: PHONE });
    for (const text of ["{", "5", JSON.stringify({ schema: 1, machine: PHONE }), '{"schema":2}']) {
      said = [];
      writeFileSync(p.host, text);
      const its = make();
      const why = `\`${p.host}\` doesn't say which machine hosts the standby`;
      expect(said).toEqual([`can't say which machine hosts its standby: ${why}`]);
      expect([its.wants(PHONE), its.wants(OTHER)]).toEqual([undefined, undefined]);
      // Which one it is, the starter's own file says still.
      expect(its.state).toEqual({ machine: PHONE, isThere: true, why });
      expect(() => its.begins(PHONE)).toThrow(`${why}: \`towerline router remove\` with that machine's name first`);
      its.hears(PHONE, { hash, cert, addresses: [WORK] });
      expect(readStarter(p.starter)?.address).toBe(HOME);
    }
    rmSync(p.host);
    mkdirSync(p.host);
    expect(make().wants(PHONE)).toBeUndefined();
    rmSync(p.host, { recursive: true });
    // Ended all the same when its user says so, it is known again: none does.
    writeFileSync(p.host, "{");
    const its = make();
    its.ends();
    expect([its.wants(PHONE), its.state, readStarter(p.starter)]).toEqual([null, undefined, undefined]);
    // With nothing that says which one it is, that one is to host it is known all the same.
    writeFileSync(p.host, "{");
    expect(make().state).toMatchObject({ machine: undefined, isThere: false, why: expect.stringContaining(p.host) });
    expect(placesOf(p.starter, make().state, () => "phone")).toMatchObject([{ machine: "another machine" }]);
  });

  it("goes on when what it says can't be kept, and says so once", () => {
    const its = make();
    its.begins(PHONE);
    writeFileSync(p.starter, "{");
    its.hears(PHONE, says(its));
    its.hears(PHONE, says(its));
    const why = `where it is couldn't be kept: \`${p.starter}\`: it isn't JSON`;
    expect(said).toEqual([`the machine that hosts its standby: ${why}`]);
    expect(its.state).toEqual({ machine: PHONE, isThere: false, why });
    // Which machine it is is known all the same, also by the next agent.
    const next = make();
    expect(next.wants(PHONE)).toEqual({ hash: hashOf(kept().key) });
    expect(next.state?.why).toBe(`\`${p.starter}\`: it isn't JSON`);
    rmSync(p.starter);
    its.hears(PHONE, says(its));
    expect(its.state).toEqual({ machine: PHONE, isThere: true });
  });

  it("isn't asked to when that can't be kept", () => {
    const its = make();
    chmodSync(p.dir, 0o500);
    try {
      if (process.getuid?.() !== 0) expect(() => its.begins(PHONE)).toThrow("EACCES");
    } finally {
      chmodSync(p.dir, 0o700);
    }
    if (process.getuid?.() !== 0) expect(its.wants(PHONE)).toBeNull();
  });
});

describe("where a standby is set up", () => {
  const nameOf = (id: string) => (id === PHONE ? "phone" : undefined);
  const phone = { address: HOME, cert, addresses: [HOME], key: KEY, machine: PHONE };

  it("is each place, the one in use first", () => {
    expect(placesOf(p.starter, undefined, nameOf)).toEqual([]);
    const asked = { machine: PHONE, isThere: false, why: "it wasn't heard yet" };
    const waits = { machine: "phone", inUse: false, isThere: false, why: "it wasn't heard yet" };
    expect(placesOf(p.starter, asked, nameOf)).toEqual([waits]);
    keeps(p.starter, CLOUDFLARE);
    const cloudflare = { machine: null, inUse: true, isThere: true, why: null };
    expect(placesOf(p.starter, asked, nameOf)).toEqual([cloudflare, waits]);
    rmSync(p.starter);
    keeps(p.starter, phone);
    keeps(p.starter, CLOUDFLARE);
    const there = { machine: PHONE, isThere: true };
    expect(placesOf(p.starter, there, nameOf)).toEqual([
      ...[{ machine: "phone", inUse: true, isThere: true, why: null }],
      { ...cloudflare, inUse: false },
    ]);
    // One that has no name here any more is said to be one all the same.
    expect(placesOf(p.starter, { ...there, machine: OTHER }, nameOf)[0]?.machine).toBe("another machine");
  });

  it("is the machine's alone when the starter's file can't be read", () => {
    writeFileSync(p.starter, "{");
    expect(placesOf(p.starter, { machine: PHONE, isThere: false }, nameOf)).toEqual([
      { machine: "phone", inUse: false, isThere: false, why: null },
    ]);
  });
});
