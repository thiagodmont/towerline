import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashOfKey } from "../src/celesto.ts";
import type { Exec } from "../src/exec.ts";
import { signInsHere } from "../src/signins.ts";

let home: string;
let said: string[];
let asked: string[][];
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "tl-signins-"));
  [said, asked] = [[], []];
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** `gh`, as it answers what it has. */
const gh =
  (code: number, out: string): Exec =>
  async (args) => {
    asked.push([...args]);
    return { code, out, err: "" };
  };
const read = (
  keys: Record<string, string | Error>,
  { env = {}, exec = gh(1, "") }: { env?: Record<string, string>; exec?: Exec } = {},
) =>
  signInsHere({
    ...{ env: { HOME: home, ...env }, exec, say: (line) => said.push(line) },
    keyOf: (cloud) => {
      const value = keys[cloud];
      if (value instanceof Error) throw value;
      return { variable: "", value };
    },
  });

describe("what a machine signs in with, for the standby that it hosts", () => {
  it("is GitHub's token of its agent's environment, or else the one that `gh` has", async () => {
    const exec = gh(0, "of-gh\n");
    expect((await read({}, { exec, env: { GH_TOKEN: "one", GITHUB_TOKEN: "two" } })).github).toBe("one");
    expect((await read({}, { exec, env: { GH_TOKEN: "", GITHUB_TOKEN: "two" } })).github).toBe("two");
    expect(asked).toEqual([]);
    expect((await read({}, { exec })).github).toBe("of-gh");
    expect(asked).toEqual([["gh", "auth", "token"]]);
    expect((await read({})).github).toBeUndefined();
    expect((await read({}, { exec: gh(0, " \n") })).github).toBeUndefined();
  });

  it("is each cloud's key, by the name that its command line reads it by, but for one that can't be read", async () => {
    const its = await read({ instabox: "ibk", boat: new Error("the keychain is locked"), celesto: "cel" });
    expect(its).toEqual({
      github: undefined,
      ...{ clouds: { CI_INSTABOX_KEY: "ibk", CI_CELESTO_KEY: "cel" }, lost: ["boat"] },
      celesto: hashOfKey("cel"),
    });
    expect(said).toEqual(["the standby that this machine hosts has no key of boat: the keychain is locked"]);
  });

  it("knows Celesto by its command line's sign-in, with no key", async () => {
    expect(await read({})).toEqual({ github: undefined, clouds: {}, lost: [] });
    mkdirSync(join(home, ".celesto"));
    writeFileSync(join(home, ".celesto", "credentials"), JSON.stringify({ api_key: "of-its-cli" }));
    expect(await read({})).toEqual({ github: undefined, clouds: {}, lost: [], celesto: hashOfKey("of-its-cli") });
    // Not when one is saved here that can't be read: its command line may be signed in to another account.
    expect(await read({ celesto: new Error("it is locked") })).toEqual({
      ...{ github: undefined, clouds: {}, lost: ["celesto"] },
    });
  });
});
