import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boatCli, boatTarget, forgetSignIns, signInHome } from "../src/boat.ts";
import { instaboxTarget } from "../src/instabox.ts";
import {
  keysIn,
  keyVars,
  keyVarsOf,
  type ProviderKey,
  providerKey,
  signedOut,
  unsaid,
  withoutKeys,
} from "../src/keys.ts";
import { paths } from "../src/paths.ts";
import { awayNotes, type KnownTarget, keysHere } from "../src/routing.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-keys-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const config = (value: unknown) => writeFileSync(paths(dir).config, JSON.stringify(value));

describe("the providers' keys", () => {
  it("are in their default variables, unless config.json names others", () => {
    expect(keyVars()).toEqual({
      instabox: "CI_INSTABOX_KEY",
      boat: "CI_BOAT_KEY",
      celesto: "CI_CELESTO_KEY",
    });
    expect(keyVarsOf(paths(dir))).toEqual(keyVars());
    config({ keys: { boat: "MY_BOAT" } });
    expect(keyVarsOf(paths(dir))).toEqual({
      instabox: "CI_INSTABOX_KEY",
      boat: "MY_BOAT",
      celesto: "CI_CELESTO_KEY",
    });
    // One the agent refuses: it says why when it starts.
    writeFileSync(paths(dir).config, "{");
    expect(keyVarsOf(paths(dir))).toEqual(keyVars());
  });

  it("are read without a line end, a blank one as none", () => {
    expect(providerKey("K", { K: "abc\n" })).toEqual({ variable: "K", value: "abc" });
    expect(providerKey("K", { K: " " })).toEqual({ variable: "K" });
    expect(providerKey("K", {})).toEqual({ variable: "K" });
  });

  it("go to the agent a run starts, and nothing else does", () => {
    config({ keys: { boat: "MY_BOAT" } });
    const env = { CI_INSTABOX_KEY: "i", MY_BOAT: "b", CI_BOAT_KEY: "old", GITHUB_TOKEN: "secret" };
    expect(keysIn(dir, env)).toEqual({ CI_INSTABOX_KEY: "i", MY_BOAT: "b" });
    expect(keysIn(dir, { HOME: "/h" })).toEqual({});
  });

  it("are never a job's, under any of their names", () => {
    config({ keys: { boat: "MY_BOAT" } });
    const env = { CI_INSTABOX_KEY: "i", MY_BOAT: "b", CI_BOAT_KEY: "old", PATH: "/bin" };
    expect(withoutKeys(dir, env)).toEqual({ PATH: "/bin" });
  });

  it("say what to do without one, name the variable of one refused, and are never repeated", () => {
    expect(signedOut("Boat", "boat login", { variable: "CI_BOAT_KEY" })).toBe(
      "it isn't signed in: save its API key with `towerline keys set boat`, set `CI_BOAT_KEY` to it where the agent starts, or run `boat login`",
    );
    expect(signedOut("Boat", "boat login", { variable: "CI_BOAT_KEY", value: "k3y" })).toBe(
      "Boat refused the key in `CI_BOAT_KEY`: it is mistyped, revoked or expired",
    );
    const saved = { at: 1, ends: null };
    expect(signedOut("Boat", "boat login", { variable: "CI_BOAT_KEY", value: "k3y", saved })).toBe(
      "Boat refused the key saved here: it is mistyped, revoked or expired",
    );
    expect(unsaid("bad token k3y (k3y)", "k3y")).toBe("bad token … (…)");
    expect(unsaid("bad token", undefined)).toBe("bad token");
  });
});

describe("a target that can't run jobs", () => {
  const away = (key?: KnownTarget["key"]): KnownTarget => ({
    name: "boat",
    unavailable: "it isn't signed in",
    ...(key === undefined ? {} : { key }),
  });

  it("says when its key is set here and the agent started without it", () => {
    const unset = away({ variable: "CI_BOAT_KEY", set: false });
    const env = { CI_BOAT_KEY: "k" };
    expect(keysHere([unset], env, undefined)[0]?.unavailable).toBe(
      "it isn't signed in (`CI_BOAT_KEY` is set here, but the agent started without it: `towerline agent restart` gives it)",
    );
    expect(keysHere([unset], env, "launchd")[0]?.unavailable).toBe(
      "it isn't signed in (`CI_BOAT_KEY` is set here, but launchd starts the agent, without it: `towerline keys set boat` saves it here)",
    );
    // Nothing to add: not set here, the agent's already, a target with no key, or one that is ready.
    const same: [KnownTarget, Record<string, string>][] = [
      [unset, {}],
      [unset, { CI_BOAT_KEY: " " }],
      [away({ variable: "CI_BOAT_KEY", set: true }), env],
      [away(), env],
      [{ name: "boat", key: { variable: "CI_BOAT_KEY", set: false } }, env],
    ];
    for (const [target, given] of same) expect(keysHere([target], given, undefined)).toEqual([target]);
  });

  it("is warned of while another takes the job, and not when none does or it isn't turned on", () => {
    const local = { name: "local", slots: 1 };
    expect(awayNotes(["boat", "local"], [local, away()])).toEqual([
      "warning: `boat` is passed over: it can't run jobs now: it isn't signed in",
    ]);
    expect(awayNotes(["boat"], [local, away()])).toEqual([]);
    expect(awayNotes(["instabox", "local"], [local, away()])).toEqual([]);
    expect(awayNotes(["local"], [local, away()])).toEqual([]);
  });
});

/** A program that writes what it was given, and answers as its provider's CLI does to an account with two boxes. */
function program(name: string, answer: string) {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const record = join(dir, `${name}.said`);
  writeFileSync(
    join(bin, name),
    `#!/bin/sh
printf '%s|%s|%s\\n' "$*" "$HOME" "\${INSTABOX_API_KEY-none}" >> '${record}'
[ "$1" = login ] && cat > "$HOME/key"
echo '${answer}'
`,
    { mode: 0o755 },
  );
  return { PATH: `${bin}:/usr/bin:/bin`, said: () => readFileSync(record, "utf8").trim().split("\n") };
}

describe("a provider's CLI", () => {
  it("gets Boat's key over stdin, in a home of its own that only its user can read", async () => {
    const { PATH, said } = program("boat", '{"currentLimits":{"activeSandboxes":2}}');
    const home = join(dir, "boat");
    const env = { PATH, HOME: "/h" };
    const given = { env, version: "1", mirrors: join(dir, "mirrors"), files: join(dir, "files"), home };
    const target = boatTarget({ ...given, key: { variable: "CI_BOAT_KEY", value: "k3y" } });
    await target.check();
    expect(target.unavailable()).toBeUndefined();
    expect(target.room).toBe(2);
    expect(target.key).toEqual({ variable: "CI_BOAT_KEY", set: true });
    expect(said()[0]).toBe(`login --key-stdin --json|${home}|none`);
    expect(said().join("\n")).not.toContain("k3y");
    expect(readFileSync(join(home, "key"), "utf8")).toBe("k3y\n");
    expect(statSync(home).mode & 0o777).toBe(0o700);
    // It signs in once.
    await target.check();
    expect(said().filter((line) => line.startsWith("login"))).toHaveLength(1);
    // With no key, the user's own sign-in is used (and nothing is made).
    rmSync(home, { recursive: true });
    const own = boatTarget({ ...given, key: { variable: "CI_BOAT_KEY" } });
    expect(existsSync(home)).toBe(false);
    await own.check();
    expect(own.key).toEqual({ variable: "CI_BOAT_KEY", set: false });
    expect(said().at(-1)).toStartWith("limits --json|");
    expect(said().at(-1)).not.toContain(home);
  });

  it("keeps an agent's Boat sign-in its own: the serving agent deletes the others, one leaving its own alone", () => {
    const root = join(dir, "boat");
    expect(signInHome(root, 42)).toBe(join(root, "42"));
    forgetSignIns(root);
    const [mine, gone, other] = [7, 8, 9].map((pid) => signInHome(root, pid)) as [string, string, string];
    // And of a key that the last was trying.
    for (const home of [mine, gone, other, `${other}-a1`]) mkdirSync(home, { recursive: true });
    // One that leaves (or finds another agent serving): its own only.
    forgetSignIns(root, undefined, other);
    expect(readdirSync(root).sort()).toEqual(["7", "8"]);
    // The one serving: all but its own.
    forgetSignIns(root, mine);
    expect(readdirSync(root)).toEqual(["7"]);
  });

  it("signs in to Boat once, however much is asked of it at once, and never again with a key it was refused", async () => {
    const asked: string[] = [];
    let key: { variable: string; value?: string } = { variable: "K", value: "one" };
    const its: ProviderKey = {
      variable: "K",
      get value() {
        return key.value;
      },
    };
    const cli = boatCli(
      async (command, input) => {
        asked.push(command[1] === "login" ? `login ${input?.trim()}` : (command[1] as string));
        await Bun.sleep(1);
        const no = { code: 1, out: '{"code":"unauthorized","error":"no"}' };
        if (command[1] === "login") {
          asked.push("in");
          return input === "bad\n" ? no : { code: 0, out: "{}" };
        }
        return key.value === "bad" ? no : { code: 0, out: '{"sandboxes":[]}' };
      },
      its,
      () => asked.push("forget"),
    );
    await Promise.all([cli.tagged("a"), cli.tagged("b"), cli.tagged("c")]);
    // What an agent of the same number left there goes first.
    expect(asked).toEqual(["forget", "login one", "in", "list", "list", "list"]);
    key = { variable: "K", value: "two" };
    asked.length = 0;
    await Promise.all([cli.tagged("a"), cli.tagged("b")]);
    // Before anything else is asked, and with nothing left of the one before.
    expect(asked).toEqual(["forget", "login two", "in", "list", "list"]);
    // Refused: what looks after the jobs doesn't try it at each of its asks, only a check of the target does.
    key = { variable: "K", value: "bad" };
    asked.length = 0;
    const why = "Boat refused the key in `K`: it is mistyped, revoked or expired";
    for (let i = 0; i < 3; i++) await expect(cli.tagged("a")).rejects.toThrow(why);
    expect(asked.filter((what) => what.startsWith("login"))).toHaveLength(1);
    expect(await cli.ready()).toBe(why);
    expect(asked.filter((what) => what.startsWith("login"))).toHaveLength(2);
    // None any more: its sign-in goes, once, before the user's own is used.
    key = { variable: "K" };
    asked.length = 0;
    await cli.tagged("a");
    await cli.ready();
    expect(asked).toEqual(["forget", "list", "limits"]);
  });

  it("never has its key repeated, however its JSON writes it", () => {
    const key = 'ab"c\\d/e&f+K';
    const all = JSON.stringify({ error: `no such key: ${key}!` });
    const ways = [
      all,
      all.replace("/", "\\/"),
      all.replace("&", "\\u0026").replace("+", "\\u002B"),
      `${key}!`,
      `"${key}!"`,
    ];
    ways.push(`"${[...key].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")}!"`);
    for (const said of ways) {
      const without = unsaid(said, key);
      expect(without).toContain("…!");
      expect(without).not.toContain("ab");
      if (said.startsWith("{")) expect(JSON.parse(without)).toEqual({ error: "no such key: …!" });
    }
    // Another isn't one, whatever signs a key has.
    expect(unsaid("a.c abc", "a.c")).toBe("… abc");
    expect([unsaid("abc", undefined), unsaid("abc", "")]).toEqual(["abc", "abc"]);
  });

  it("gets Instabox's key in the variable its CLI reads", async () => {
    const { PATH, said } = program("instabox", '{"limits":{"maxMachines":3}}');
    const [mirrors, files] = [join(dir, "mirrors"), join(dir, "files")];
    const given = { env: { PATH, HOME: "/h" }, version: "1", mirrors, files };
    const target = instaboxTarget({ ...given, key: { variable: "CI_INSTABOX_KEY", value: "k3y" } });
    await target.check();
    expect(target.room).toBe(3);
    expect(target.key).toEqual({ variable: "CI_INSTABOX_KEY", set: true });
    expect(said()[0]).toEndWith("|k3y");
    expect(said()[0]).toStartWith("whoami --json|");
  });
});
