import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeCertificate } from "../src/certificate.ts";
import { drops, isSame, keeps, lends, pauses, readStarter, setUpOn, swaps } from "../src/starterfile.ts";

const KEY = "k".repeat(43);
const PHONE = "0123456789abcdef".repeat(2);
const AT = "https://192.168.1.10:7433";
const ON_PHONE = { address: AT, cert: makeCertificate().cert, addresses: [AT], key: "p".repeat(43), machine: PHONE };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-starter-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("where a starter is", () => {
  const written = (text: string) => {
    const file = join(dir, "starter.json");
    writeFileSync(file, text);
    return readStarter(file);
  };

  it("is read from its file, and is nowhere without one", () => {
    expect(readStarter(join(dir, "none.json"))).toBeUndefined();
    expect(() => readStarter(dir)).toThrow("EISDIR");
    expect(written(JSON.stringify({ address: "https://its.example/", key: KEY }))).toEqual({
      ...{ address: "https://its.example", key: KEY, paused: false },
    });
    const here = { address: "http://127.0.0.1:8787", key: KEY, paused: true, celesto: ["0123456789ab"] };
    expect(written(JSON.stringify(here))).toEqual(here);
  });

  it("keeps that the pushes are lent, or that its standby is paused: never both", () => {
    const file = join(dir, "starter.json");
    expect(() => lends(file, 5)).toThrow("no standby is set up from this machine");
    expect(() => pauses(file, true)).toThrow("no standby is set up from this machine");
    const its = { address: "https://its.example", key: KEY, paused: false, celesto: ["0123456789ab"] };
    written(JSON.stringify(its));
    lends(file, 5);
    expect(readStarter(file)).toEqual({ ...its, lent: 5 });
    pauses(file, false);
    expect(readStarter(file)).toEqual({ ...its, lent: 5 });
    pauses(file, true);
    expect(readStarter(file)).toEqual({ ...its, paused: true });
    expect(() => lends(file, 6)).toThrow("the standby is paused: `towerline router resume` first");
    lends(file, undefined);
    pauses(file, false);
    lends(file, 7);
    lends(file, undefined);
    expect(readStarter(file)).toEqual(its);
    // That this router goes on running jobs is so for as long as they are lent, and no longer.
    lends(file, 8, true);
    pauses(file, false);
    expect(readStarter(file)).toEqual({ ...its, lent: 8, works: true });
    lends(file, 8);
    expect(readStarter(file)).toEqual({ ...its, lent: 8 });
    lends(file, 9, true);
    lends(file, undefined);
    expect(readFileSync(file, "utf8")).not.toContain("works");
    lends(file, 9, true);
    pauses(file, true);
    expect(readFileSync(file, "utf8")).not.toContain("works");
    pauses(file, false);
    expect(readStarter(file)).toEqual(its);
    written(JSON.stringify({ ...its, works: true }));
    expect(readStarter(file)).toEqual(its);
  });

  it("is over https, with a key, or refused", () => {
    const its = { address: "https://its.example", key: KEY };
    for (const [change, why] of [
      [{ address: "http://its.example" }, "over https"],
      [{ address: "https://its.example/a/path" }, "over https"],
      [{ address: 1 }, "over https"],
      [{ key: "short" }, "`key`"],
      [{ key: `${KEY}\n` }, "`key`"],
      [{ paused: "yes" }, "`paused`"],
      [{ lent: true }, "`lent`"],
      [{ lent: 5, works: false }, "`works`"],
      [{ celesto: 5 }, "`celesto`"],
      [{ celesto: [5] }, "`celesto`"],
      [{ machine: PHONE }, "`cert`"],
      [{ ...ON_PHONE, machine: undefined }, "`cert`"],
      [{ ...ON_PHONE, machine: "phone" }, "`machine`"],
      [{ ...ON_PHONE, addresses: undefined }, "`addresses`"],
      [{ ...ON_PHONE, cert: "x" }, "`cert`"],
      [{ aside: {} }, "`aside`: `address`"],
      [{ aside: { ...its, address: "https://other.example" } }, "`aside` is the one on something else"],
    ] as const)
      expect(() => written(JSON.stringify({ ...its, ...change }))).toThrow(why);
    expect(() => written("{")).toThrow("isn't JSON");
  });
});

describe("two starters", () => {
  const cloud = { address: "https://its.example", key: KEY, celesto: ["0123456789ab"] };
  const file = () => join(dir, "starter.json");
  const at = () => readStarter(file());

  it("are kept in one file, one of them in use and the other aside", () => {
    keeps(file(), cloud);
    expect(at()).toEqual({ ...cloud, paused: false });
    lends(file(), 5, true);
    keeps(file(), ON_PHONE);
    expect(at()).toEqual({ ...cloud, paused: false, lent: 5, works: true, aside: ON_PHONE });
    expect([setUpOn(at(), "cloudflare")?.key, setUpOn(at(), "machine")?.key]).toEqual([KEY, ON_PHONE.key]);
    // What is found of either is kept where that one is, and what its user asked for stays.
    const moved = { ...ON_PHONE, address: "https://100.64.0.1:7433", addresses: ["https://100.64.0.1:7433", AT] };
    keeps(file(), moved);
    keeps(file(), { ...cloud, address: "https://again.example" });
    const all = { ...cloud, address: "https://again.example", paused: false, lent: 5, works: true, aside: moved };
    expect(at()).toEqual(all as never);
    pauses(file(), true);
    expect(at()?.aside).toEqual(moved);
    swaps(file());
    expect(at()).toEqual({ ...moved, paused: false, aside: { ...cloud, address: "https://again.example" } });
    keeps(file(), ON_PHONE);
    expect(at()?.address).toBe(AT);
  });

  it("change over only when there are two, and one that is forgotten leaves the other in use", () => {
    expect([drops(file(), "machine"), setUpOn(undefined, "machine")]).toEqual([undefined, undefined]);
    expect(() => swaps(file())).toThrow("no standby is set up");
    keeps(file(), cloud);
    swaps(file());
    expect(at()).toEqual({ ...cloud, paused: false });
    expect(drops(file(), "machine")?.key).toBe(KEY);
    keeps(file(), ON_PHONE);
    pauses(file(), true);
    expect(drops(file(), "machine")).toEqual({ ...cloud, paused: true });
    keeps(file(), ON_PHONE);
    expect(drops(file(), "cloudflare")).toEqual({ ...ON_PHONE, paused: false });
    expect([drops(file(), "machine"), existsSync(file())]).toEqual([undefined, false]);
  });

  it("are the same by the key and the certificate, or by the address of one that has none", () => {
    const other = { ...ON_PHONE, address: "https://100.64.0.1:7433" };
    expect([isSame(ON_PHONE, other), isSame(cloud, { ...cloud, celesto: [] }), isSame(undefined, undefined)]).toEqual([
      ...[true, true, true],
    ]);
    for (const [one, another] of [
      [cloud, { ...cloud, address: "https://other.example" }],
      [cloud, { ...cloud, key: "x".repeat(43) }],
      [ON_PHONE, { ...ON_PHONE, cert: makeCertificate().cert }],
      [cloud, undefined],
    ] as const)
      expect(isSame(one, another)).toBe(false);
  });
});
