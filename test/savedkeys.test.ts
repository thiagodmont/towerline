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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, startAgent } from "../src/agent.ts";
import { cli, cloudTargets, EXIT } from "../src/cli.ts";
import { AgentClient } from "../src/client.ts";
import type { ProviderKey } from "../src/keys.ts";
import { paths } from "../src/paths.ts";
import { Keys, keyProblem, SavedKeys, type Vault } from "../src/savedkeys.ts";
import { realSystem } from "../src/system.ts";
import { savedIn } from "../src/targets.ts";
import { until } from "./until.ts";

const KEY = "bk_live_0123456789abcdef7f3a";
const NEXT = "bk_live_fedcba98765432109e1c";

let dir: string;
let agent: Agent | undefined;
const { HOME } = process.env;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-saved-"));
});
afterEach(async () => {
  await agent?.stop();
  agent = undefined;
  process.env.HOME = HOME;
  rmSync(dir, { recursive: true, force: true });
});

const file = () => paths(dir).keys;
const none: ProviderKey = { variable: "CI_BOAT_KEY" };
const given: ProviderKey = { variable: "CI_BOAT_KEY", value: "of-the-variable" };

/** A vault that says no while `wrong` says why. */
class FakeVault implements Vault {
  readonly keys = new Map<string, string>();
  wrong: string | undefined;
  #or<T>(value: T): Promise<T> {
    return this.wrong === undefined ? Promise.resolve(value) : Promise.reject(new Error(this.wrong));
  }
  read(name: string) {
    return this.#or(this.keys.get(name));
  }
  async keep(name: string, key: string) {
    await this.#or(undefined);
    this.keys.set(name, key);
  }
  async forget(name: string) {
    await this.#or(undefined);
    this.keys.delete(name);
  }
}

describe("the keys saved here", () => {
  it("are in a file that only its user can read, where there is no vault", async () => {
    const saved = new SavedKeys(file(), { now: () => 1000 });
    await saved.load();
    const boat = saved.of("boat", given);
    expect([boat.value, boat.saved]).toEqual(["of-the-variable", undefined]);
    expect(existsSync(file())).toBe(false);
    await saved.save("boat", KEY);
    // The same one, from now: nothing has to start again.
    expect([boat.value, boat.saved]).toEqual([KEY, { at: 1000, ends: "7f3a" }]);
    expect(statSync(file()).mode & 0o777).toBe(0o600);
    await saved.save("celesto", "short");
    expect(saved.saved("celesto")).toEqual({ at: 1000, ends: null });
    // An agent that starts has them.
    const again = new SavedKeys(file());
    await again.load();
    expect(again.of("boat", none).value).toBe(KEY);
    expect(await again.remove("boat")).toBe(true);
    expect(again.of("boat", given).value).toBe("of-the-variable");
    expect(await again.remove("boat")).toBe(false);
    expect(readFileSync(file(), "utf8")).not.toContain(KEY);
    expect(again.of("celesto", none).value).toBe("short");
  });

  it("are in the vault where there is one, and the file says only which", async () => {
    const vault = new FakeVault();
    const saved = new SavedKeys(file(), { vault, now: () => 1000 });
    await saved.load();
    await saved.save("boat", KEY);
    expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({ boat: { at: 1000 } });
    expect(vault.keys.get("boat")).toBe(KEY);
    const again = new SavedKeys(file(), { vault });
    await again.load();
    expect(again.of("boat", none).value).toBe(KEY);
    // One that the vault doesn't keep changes nothing.
    vault.wrong = "it is locked";
    await expect(again.save("boat", NEXT)).rejects.toThrow("it is locked");
    expect(again.of("boat", none).value).toBe(KEY);
    // Not deleted there, it is used no more here all the same, and said.
    await expect(again.remove("boat")).rejects.toThrow(
      'it isn\'t used any more, but it is in the Keychain still ("Towerline: the API key of boat"): it is locked',
    );
    expect(again.of("boat", given).value).toBe("of-the-variable");
    expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({});
  });

  it("have nothing in their place while one can't be read, until it can", async () => {
    const vault = new FakeVault();
    writeFileSync(file(), JSON.stringify({ boat: { at: 1000 } }));
    vault.wrong = "it is locked";
    const saved = new SavedKeys(file(), { vault });
    await saved.load();
    const boat = saved.of("boat", given);
    expect(() => boat.value).toThrow("the key saved here can't be read: it is locked");
    expect(boat.saved).toEqual({ at: 1000, ends: null, why: "it is locked" });
    expect(await boat.look?.()).toBe("the key saved here can't be read: it is locked");
    // The others are as they were.
    expect(saved.of("celesto", given).value).toBe("of-the-variable");
    // Not there any more: a folder that was copied from another Mac.
    vault.wrong = undefined;
    expect(await boat.look?.()).toBe(
      "the key saved here can't be read: it isn't on this machine any more: `towerline keys set boat` saves it again",
    );
    vault.keys.set("boat", KEY);
    expect(await boat.look?.()).toBeUndefined();
    expect(boat.value).toBe(KEY);
    // With nothing wrong, it isn't read again.
    vault.wrong = "it is locked";
    expect(await boat.look?.()).toBeUndefined();
    expect(await saved.of("celesto", given).look?.()).toBeUndefined();
  });

  it("aren't what was read before one was saved, or removed, meanwhile", async () => {
    for (const change of ["save", "remove"] as const) {
      const vault = new FakeVault();
      writeFileSync(file(), JSON.stringify({ boat: { at: 1000 } }));
      vault.wrong = "it is locked";
      const saved = new SavedKeys(file(), { vault });
      await saved.load();
      vault.wrong = undefined;
      const read = Promise.withResolvers<string>();
      vault.read = () => read.promise;
      const boat = saved.of("boat", none);
      const looks = boat.look?.();
      await (change === "save" ? saved.save("boat", NEXT) : saved.remove("boat"));
      read.resolve(KEY);
      expect(await looks).toBeUndefined();
      expect(boat.value).toBe(change === "save" ? NEXT : undefined);
    }
  });

  it("are never as if none were saved, while they are being read", async () => {
    const vault = new FakeVault();
    writeFileSync(file(), "{");
    const saved = new SavedKeys(file(), { vault });
    await saved.load();
    // The file is put right, and one cloud's target looks: another's asks meanwhile, before the Keychain answers.
    writeFileSync(file(), JSON.stringify({ boat: { at: 1000 }, celesto: { at: 1000 } }));
    const read = Promise.withResolvers<string>();
    vault.read = () => read.promise;
    const celesto = saved.of("celesto", given);
    const looks = saved.of("boat", given).look?.();
    expect(() => celesto.value).toThrow("the key saved here can't be read: the Keychain didn't answer yet");
    read.resolve(KEY);
    expect(await looks).toBeUndefined();
    expect(celesto.value).toBe(KEY);
  });

  it("hold up the agent that starts for a moment only, when the vault doesn't answer", async () => {
    const vault = new FakeVault();
    writeFileSync(file(), JSON.stringify({ boat: { at: 1000 } }));
    const read = Promise.withResolvers<string>();
    vault.read = () => read.promise;
    const { keyOf } = await savedIn({ env: { CI_BOAT_KEY: NEXT }, version: "1", dir }, vault, 5);
    expect(() => keyOf("boat").value).toThrow("the Keychain didn't answer yet");
    read.resolve(KEY);
    await Bun.sleep(0);
    expect(keyOf("boat").value).toBe(KEY);
  });

  it("are all read again once one is saved in a file that couldn't be read, and was put right", async () => {
    writeFileSync(file(), "{");
    const saved = new SavedKeys(file(), { now: () => 1000 });
    await saved.load();
    writeFileSync(file(), JSON.stringify({ celesto: { at: 1, key: NEXT } }));
    await saved.save("boat", KEY);
    expect(["boat", "celesto", "instabox"].map((name) => saved.saved(name))).toEqual([
      { at: 1000, ends: "7f3a" },
      { at: 1, ends: "9e1c" },
      undefined,
    ]);
  });

  it("are in the vault as they were, when the file can't be written", async () => {
    const vault = new FakeVault();
    const saved = new SavedKeys(file(), { vault });
    await saved.load();
    const cant = async (name: string) => {
      chmodSync(dir, 0o500);
      try {
        await expect(saved.save(name, NEXT)).rejects.toThrow("EACCES");
      } finally {
        chmodSync(dir, 0o700);
      }
    };
    await cant("boat");
    expect(vault.keys.has("boat")).toBe(false);
    await saved.save("boat", KEY);
    await cant("boat");
    expect([vault.keys.get("boat"), saved.of("boat", none).value]).toEqual([KEY, KEY]);
    // What is said is why it wasn't saved, whatever comes of putting it back.
    vault.keep = () => Promise.reject(new Error("no more room"));
    vault.forget = () => Promise.reject(new Error("no such one"));
    await expect(saved.save("celesto", NEXT)).rejects.toThrow("no more room");
  });

  it("are changed one at a time, and one that is refused holds up none after it", async () => {
    const saved = new SavedKeys(file());
    await saved.load();
    const said: string[] = [];
    const keys = new Keys({
      saved,
      given: (name) => ({ variable: name }),
      tries: async (_, key) => {
        said.push(`tries ${key}`);
        await Bun.sleep(5);
        said.push(`tried ${key}`);
        return key === "two" ? "it isn't taken: two" : undefined;
      },
    });
    const [one, two, three, gone] = await Promise.allSettled([
      ...[keys.set("boat", "one"), keys.set("boat", "two"), keys.set("boat", "three")],
      keys.remove("boat"),
    ]);
    expect(said).toEqual(["one", "two", "three"].flatMap((key) => [`tries ${key}`, `tried ${key}`]));
    const how = [one, two, three, gone].map((its) => its?.status);
    expect(how).toEqual(["fulfilled", "rejected", "fulfilled", "fulfilled"]);
    expect((two as PromiseRejectedResult).reason.message).toBe("it isn't taken: …");
    expect(saved.saved("boat")).toBeUndefined();
  });

  it("are tried again as they are, and say why no job could run with one, never the key", async () => {
    const vault = new FakeVault();
    const saved = new SavedKeys(file(), { vault });
    await saved.load();
    let why: string | undefined;
    const keys = new Keys({ saved, given: () => given, tries: async (_, key) => why?.replace("it", key) });
    expect([keys.kept, new SavedKeys(file()).kept]).toEqual(["keychain", "file"]);
    // The variable's isn't one that is saved here.
    await expect(keys.test("boat")).rejects.toThrow("no key is saved here for `boat`");
    await keys.set("boat", KEY);
    expect(await keys.test("boat")).toBeUndefined();
    why = "it was revoked";
    expect(await keys.test("boat")).toBe("… was revoked");
    // Nor is it in what fails.
    const fails = new Keys({ saved, given: () => given, tries: (_, key) => Promise.reject(new Error(`no ${key}`)) });
    await expect(fails.test("boat")).rejects.toThrow("no …");
    await expect(fails.set("boat", NEXT)).rejects.toThrow("no …");
    // One that can't be read is tried with no other in its place.
    vault.wrong = "it is locked";
    const again = new SavedKeys(file(), { vault });
    await again.load();
    const none = new Keys({ saved: again, given: () => given, tries: () => Promise.reject(new Error("asked")) });
    expect(await none.test("boat")).toBe("the key saved here can't be read: it is locked");
    // A file that couldn't be read, and is gone: there is none to try, and the variable's isn't tried for it.
    writeFileSync(file(), "[]");
    const broken = new SavedKeys(file());
    await broken.load();
    rmSync(file());
    const gone = new Keys({ saved: broken, given: () => given, tries: () => Promise.reject(new Error("asked")) });
    await expect(gone.test("boat")).rejects.toThrow("no key is saved here for `boat`");
  });

  it("says that a file it can't read is wrong, repeats nothing of it, and never writes over it", async () => {
    for (const text of [
      `{"boat": {"at": 1, "key": "${KEY}"`,
      "[]",
      "null",
      '{"boat":{"key":"x"}}',
      '{"boat":{"at":1,"key":""}}',
    ]) {
      writeFileSync(file(), text);
      const saved = new SavedKeys(file());
      await saved.load();
      const boat = saved.of("boat", given);
      expect(() => boat.value).toThrow(
        `the key saved here can't be read: \`${file()}\` isn't as Towerline writes it: delete it, and save the keys again`,
      );
      expect(boat.saved?.at).toBeNull();
      await expect(saved.save("boat", NEXT)).rejects.toThrow("isn't as Towerline writes it");
      await expect(saved.remove("boat")).rejects.toThrow("isn't as Towerline writes it");
      expect(readFileSync(file(), "utf8")).toBe(text);
      // Put right, it is read again.
      writeFileSync(file(), JSON.stringify({ boat: { at: 1, key: KEY } }));
      expect(await boat.look?.()).toBeUndefined();
      expect(boat.value).toBe(KEY);
    }
    rmSync(file());
    mkdirSync(file());
    const saved = new SavedKeys(file());
    await saved.load();
    expect(saved.saved("boat")?.why).toBe(`\`${file()}\`: EISDIR`);
  });

  it("are a word of plain letters, and what isn't one is never repeated", () => {
    expect(keyProblem(KEY)).toBeUndefined();
    expect(keyProblem("x".repeat(1024))).toBeUndefined();
    for (const wrong of [undefined, null, 7, "", {}]) expect(keyProblem(wrong)).toBe("the key is a text");
    for (const wrong of [`${KEY} x`, `${KEY}\n`, "clé", `"${KEY}\u0000`]) {
      expect(keyProblem(wrong)).toStartWith("that isn't a key: one has no space");
      expect(keyProblem(wrong)).not.toContain(KEY);
    }
    expect(keyProblem("x".repeat(1025))).toBe("that isn't a key: it is over 1024 letters long");
  });
});

/**
 * Boat's program for an agent, whose account takes the keys in `takes`: it keeps its sign-in in the home it runs in, as the
 * real one does, and writes down what it was asked, with which sign-in.
 */
function boat(...takes: string[]) {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const [said, good] = [join(dir, "boat.said"), join(dir, "boat.good")];
  writeFileSync(said, "");
  const takesOnly = (...keys: string[]) => writeFileSync(good, `${["own", ...keys].join("\n")}\n`);
  takesOnly(...takes);
  // The user's own home, signed in by hand: the program runs there when it is given no key.
  const me = join(dir, "me");
  process.env.HOME = me;
  mkdirSync(me);
  writeFileSync(join(me, "key"), "own\n");
  writeFileSync(
    join(bin, "boat"),
    `#!/bin/sh
if [ "$1" = login ]; then
  read -r key
  echo "login $key" >> '${said}'
  if grep -qxF "$key" '${good}'; then echo "$key" > "$HOME/key"; echo '{}'; exit 0; fi
  echo "{\\"code\\":\\"unauthorized\\",\\"error\\":\\"no such key: $key\\"}"; exit 1
fi
key=$(cat "$HOME/key" 2>/dev/null)
echo "$1 $key" >> '${said}'
if grep -qxF "\${key:-nobody}" '${good}'; then echo '{"canStart":true,"currentLimits":{"activeSandboxes":2}}'; exit 0; fi
echo '{"code":"unauthorized","error":"not signed in"}'; exit 1
`,
    { mode: 0o755 },
  );
  const asked = () => readFileSync(said, "utf8").trim().split("\n");
  return { takesOnly, asked, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: me, TOWERLINE_HOME: dir } };
}

const io = { out: () => {}, err: () => {} };

/** An agent with Boat on, and what its keys are saved in. */
async function serves(env: Record<string, string>, vault?: Vault, targets = "boat") {
  const { keyOf, keys } = await savedIn({ env, version: "1", dir }, vault);
  const on = await cloudTargets({ ...env, TOWERLINE_TARGETS: targets }, io, dir, { keyOf });
  agent = startAgent({ dir, targets: on, keys });
  return agent;
}

/** `towerline keys` as it is run: in a terminal where `typed` is typed, or with it on stdin. */
async function keys(args: string[], { typed, piped }: { typed?: string; piped?: string } = {}) {
  let [out, err] = ["", ""];
  const sys = {
    ...realSystem(),
    env: { TOWERLINE_HOME: dir },
    terminal: () => piped === undefined,
    secret: async () => typed,
    line: async () => piped,
  };
  const code = await cli(["keys", ...args], { out: (t) => (out += t), err: (t) => (err += t) }, sys);
  for (const key of [KEY, NEXT]) expect(out + err).not.toContain(key);
  return { code, out, err };
}

const info = async () => (await new AgentClient(paths(dir).socket).info())?.targets?.find((t) => t.name === "boat");

describe("towerline keys", () => {
  it("saves one that is typed, once its provider takes it, and it is used at once", async () => {
    const { env, asked } = boat(KEY, NEXT);
    // Nobody is signed in.
    rmSync(join(env.HOME, "key"));
    await serves(env);
    expect((await info())?.unavailable).toStartWith(
      "it isn't signed in: save its API key with `towerline keys set boat`",
    );
    expect(await keys([])).toEqual({
      ...{ code: EXIT.ok, err: "" },
      out: ["instabox", "boat", "celesto"]
        .map(
          (name) =>
            `${name.padEnd(9)} none: its CLI's own sign-in is used, when there is one (\`towerline keys set ${name}\` saves one)${name === "boat" ? "" : "; not turned on"}\n`,
        )
        .join(""),
    });
    expect(await keys(["set", "boat"], { typed: ` ${KEY} ` })).toEqual({
      ...{ code: EXIT.ok, out: "" },
      err: "The API key of boat. It isn't shown as you type or paste it: \nTrying it with boat…\n✓ boat takes it, and it is saved here (it ends in 7f3a)\n",
    });
    // Ready with no restart, and it says where the key is.
    const { unavailable, room, key } = (await info()) ?? {};
    expect([unavailable, room, key?.saved?.ends]).toEqual([undefined, 2, "7f3a"]);
    expect((await keys([])).out).toContain("boat      saved here, which ends in 7f3a\n");
    const all = JSON.parse((await keys(["--json"])).out);
    expect(all).toMatchObject({ schema: 1, keys: [{ name: "instabox" }, { name: "boat", on: true }, { on: false }] });
    expect(all.keys[1].saved).toEqual({ at: expect.any(Number), ends: "7f3a" });
    // Another in its place, from a pipe: it signs in again before it asks anything.
    const before = asked().length;
    expect((await keys(["set", "boat"], { piped: `${NEXT}\n` })).err).toBe(
      "Trying it with boat…\n✓ boat takes it, and it is saved here (it ends in 9e1c), in place of the one before\n",
    );
    expect(
      asked()
        .slice(before)
        .filter((line) => line.endsWith(KEY)),
    ).toEqual([]);
    expect((await info())?.key?.saved?.ends).toBe("9e1c");
    // The trials leave nothing: one home is there, the agent's own.
    expect([...new Bun.Glob("*/key").scanSync({ cwd: paths(dir).boat })]).toEqual([`${process.pid}/key`]);
  });

  it("changes nothing when its provider refuses it, or can't be asked", async () => {
    const { env, takesOnly } = boat(KEY);
    await serves(env);
    await keys(["set", "boat"], { typed: KEY });
    const kept = readFileSync(file(), "utf8");
    const refused = await keys(["set", "boat"], { typed: NEXT });
    expect(refused).toMatchObject({ code: EXIT.error, out: "" });
    expect(refused.err).toEndWith(
      "\ntowerline keys: nothing was saved: Boat refused this key: it is mistyped, revoked or expired\n",
    );
    expect(readFileSync(file(), "utf8")).toBe(kept);
    // The target goes on, signed in as it was.
    await agent?.queue.rekeyed("boat");
    expect(await info()).toMatchObject({ room: 2, key: { saved: { ends: "7f3a" } } });
    expect((await info())?.unavailable).toBeUndefined();
    // Nothing typed, or no key: nothing is asked of it.
    for (const [typed, why] of [
      [undefined, "nothing was saved"],
      [" ", "nothing was saved"],
      ["two words", "nothing was saved: that isn't a key: one has no space"],
    ] as const)
      expect((await keys(["set", "boat"], typed === undefined ? {} : { typed })).err).toContain(
        `\ntowerline keys: ${why}`,
      );
    rmSync(join(dir, "bin", "boat"));
    expect((await keys(["set", "boat"], { typed: NEXT })).err).toContain(
      "nothing was saved: its CLI, `boat`, isn't installed",
    );
    expect(readFileSync(file(), "utf8")).toBe(kept);
    takesOnly();
  });

  it("goes back to the variable's, or the CLI's own sign-in, once it is removed", async () => {
    const { env, asked } = boat(KEY, NEXT);
    await serves({ ...env, CI_BOAT_KEY: NEXT });
    expect((await keys([])).out).toContain("boat      in `CI_BOAT_KEY`\n");
    // Saved here, it is the one that is used.
    expect((await keys(["set", "boat"], { typed: KEY })).err).toContain(
      "\n  `CI_BOAT_KEY` is set where the agent started too: it isn't used while one is saved here\n",
    );
    expect(asked().at(-1)).toBe(`limits ${KEY}`);
    expect((await keys([])).out).toContain("boat      saved here, which ends in 7f3a (`CI_BOAT_KEY` isn't used)\n");
    expect(await keys(["remove", "boat"])).toEqual({
      ...{ code: EXIT.ok, out: "" },
      err: "✓ The key of boat is forgotten here. The one in `CI_BOAT_KEY` is used now\n",
    });
    expect(asked().at(-1)).toBe(`limits ${NEXT}`);
    expect(await keys(["remove", "boat"])).toEqual({
      ...{ code: EXIT.error, out: "", err: "towerline keys: no key is saved here for `boat`\n" },
    });
    await agent?.stop();
    // With no variable, the user's own, and nothing of the key is left.
    await serves(env);
    await keys(["set", "boat"], { typed: KEY });
    expect((await keys(["remove", "boat"])).err).toEndWith("`boat`'s own sign-in is used now, when there is one\n");
    expect(asked().at(-1)).toBe("limits own");
    expect(existsSync(join(paths(dir).boat, `${process.pid}`))).toBe(false);
  });

  it("waits for the jobs that run with one before it is removed", async () => {
    const { env } = boat(KEY);
    const { queue } = await serves(env);
    await keys(["set", "boat"], { typed: KEY });
    const running = (n: number) => {
      queue.list = () => Array(n).fill({ target: "boat" }) as never;
    };
    const { list } = queue;
    running(1);
    expect((await keys(["remove", "boat"])).err).toBe(
      "towerline keys: a job runs on `boat` with it: wait until it ends, or cancel it\n",
    );
    running(2);
    expect((await keys(["remove", "boat"])).err).toBe(
      "towerline keys: 2 jobs run on `boat` with it: wait until they end, or cancel them\n",
    );
    queue.list = list;
    expect((await keys(["remove", "boat"])).code).toBe(EXIT.ok);
  });

  it("tries the one saved again, and its target is as that says", async () => {
    const { env, takesOnly } = boat(KEY);
    await serves(env);
    const none = "towerline keys: no key is saved here for `boat`\n";
    expect(await keys(["test", "boat"])).toEqual({ code: EXIT.error, out: "", err: none });
    await keys(["set", "boat"], { typed: KEY });
    const works = "✓ boat takes the key saved here, and a job could run there\n";
    expect(await keys(["test", "boat"])).toEqual({ code: EXIT.ok, out: "", err: works });
    takesOnly();
    const { code, err } = await keys(["test", "boat"]);
    expect([code, err]).toEqual([
      EXIT.error,
      "towerline keys: Boat refused this key: it is mistyped, revoked or expired\n",
    ]);
    expect((await info())?.unavailable).toStartWith("Boat refused the key saved here");
  });

  it("looks for those jobs as it removes one, not before it waited for another change", async () => {
    const { env } = boat(KEY);
    const vault = new FakeVault();
    const { queue } = await serves(env, vault);
    await keys(["set", "boat"], { typed: KEY });
    const [keeps, kept] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    vault.keep = () => {
      keeps.resolve();
      return kept.promise;
    };
    const set = keys(["set", "boat"], { typed: KEY });
    await keeps.promise;
    const remove = keys(["remove", "boat"]);
    // It is asked, and waits; then a job starts there.
    await Bun.sleep(50);
    const { list } = queue;
    queue.list = () => [{ target: "boat" }] as never;
    kept.resolve();
    expect((await remove).err).toContain("a job runs on `boat` with it");
    queue.list = list;
    expect((await set).code).toBe(EXIT.ok);
    expect((await info())?.key?.saved?.ends).toBe("7f3a");
  });

  it("goes on with what there is when the Keychain couldn't delete the one removed", async () => {
    const { env, asked } = boat(KEY, NEXT);
    const vault = new FakeVault();
    await serves({ ...env, CI_BOAT_KEY: NEXT }, vault);
    await keys(["set", "boat"], { typed: KEY });
    vault.wrong = "it is locked";
    expect((await keys(["remove", "boat"])).err).toStartWith(
      "towerline keys: it isn't used any more, but it is in the Keychain still",
    );
    expect(asked().at(-1)).toBe(`limits ${NEXT}`);
    expect((await info())?.key).toEqual({ variable: "CI_BOAT_KEY", set: true });
  });

  it("saves none for one who left before it was tried", async () => {
    const { env } = boat(KEY, NEXT);
    // The program is held until the file is there.
    const go = join(dir, "go");
    const program = join(dir, "bin", "boat");
    writeFileSync(
      program,
      readFileSync(program, "utf8").replace("#!/bin/sh\n", `#!/bin/sh\nwhile [ ! -e '${go}' ]; do sleep 0.02; done\n`),
    );
    writeFileSync(go, "");
    await serves(env);
    await keys(["set", "boat"], { typed: KEY });
    rmSync(go);
    const gone = new AbortController();
    const client = new AgentClient(paths(dir).socket);
    const set = client.request("POST", "/v1/keys/boat", { key: NEXT }, gone.signal);
    await until("it to be tried", () => readdirSync(paths(dir).boat).some((name) => name.includes("-")));
    gone.abort();
    await expect(set).rejects.toThrow();
    // It is in line already, and is told first that nobody waits.
    writeFileSync(go, "");
    const removed = await client.request("POST", "/v1/keys/celesto/remove");
    expect(removed.status).toBe(409);
    expect((await info())?.key?.saved?.ends).toBe("7f3a");
    expect(readFileSync(file(), "utf8")).not.toContain(NEXT);
  });

  it("says that it isn't known whether one was saved, when the agent doesn't answer", async () => {
    const { env } = boat(KEY);
    await serves(env);
    const { request } = AgentClient.prototype;
    AgentClient.prototype.request = function (method, path, ...rest) {
      if (path === "/v1/keys/boat") return Promise.reject(new DOMException("The operation timed out", "TimeoutError"));
      return request.call(this, method, path, ...rest);
    };
    try {
      expect((await keys(["set", "boat"], { typed: KEY })).err).toEndWith(
        "\ntowerline keys: the agent didn't answer in 3 minutes: it may save it still, and `towerline keys` says whether it did\n",
      );
    } finally {
      AgentClient.prototype.request = request;
    }
  });

  it("says when what it saved is for a target that isn't on, or that can run no job yet", async () => {
    const { env, takesOnly } = boat(KEY);
    await serves(env, undefined, "");
    expect((await keys(["set", "boat"], { typed: KEY })).err).toEndWith(
      "\n  boat isn't on here yet: `towerline config add targets boat`, then `towerline agent restart`\n",
    );
    expect((await keys([])).out).toContain("boat      saved here, which ends in 7f3a; not turned on\n");
    await agent?.stop();
    // Revoked since: whoever asks hears which one it is, never all of it.
    takesOnly();
    await serves(env);
    expect((await info())?.unavailable).toBe(
      "Boat refused the key saved here, which ends in 7f3a: it is mistyped, revoked or expired",
    );
  });

  it("runs nothing with another sign-in while the one saved can't be read", async () => {
    const { env, asked } = boat(KEY);
    const vault = new FakeVault();
    writeFileSync(file(), JSON.stringify({ boat: { at: 1000 } }));
    vault.wrong = "this Mac's keychain is locked";
    await serves({ ...env, CI_BOAT_KEY: NEXT }, vault);
    expect((await info())?.unavailable).toBe("the key saved here can't be read: this Mac's keychain is locked");
    expect(asked()).toEqual([""]);
    expect((await keys([])).out).toContain("boat      saved here, and can't be read: this Mac's keychain is locked\n");
    // Unlocked, it is read at the next look.
    vault.wrong = undefined;
    vault.keys.set("boat", KEY);
    await agent?.queue.rekeyed("boat");
    expect((await info())?.unavailable).toBeUndefined();
    expect(asked().at(-1)).toBe(`limits ${KEY}`);
  });

  it("takes no key as an argument, nor another provider's, and repeats none of it", async () => {
    for (const args of [["set", "boat", KEY], ["set", KEY], ["set"], ["get", "boat"], ["remove"], ["--json", "x"]]) {
      const { code, out, err } = await keys(args);
      expect([code, out]).toEqual([EXIT.usage, ""]);
      expect(err).toContain("towerline keys: usage: towerline keys [--json] | keys set <instabox|boat|celesto>");
    }
    expect((await keys(["set", "boat", KEY])).err).toStartWith("towerline keys: a key is never an argument");
  });

  it("is answered on the agent's own socket, with nothing of a key in what it says", async () => {
    const { env } = boat(KEY);
    const said: string[] = [];
    const { error } = console;
    console.error = (...words: unknown[]) => said.push(words.join(" "));
    try {
      await serves(env);
      const client = new AgentClient(paths(dir).socket);
      const ask = async (method: string, path: string, body?: unknown) => {
        const res = await client.request(method, path, body);
        const text = await res.text();
        for (const key of [KEY, NEXT]) expect(text).not.toContain(key);
        return [res.status, JSON.parse(text)] as [number, unknown];
      };
      expect(await ask("POST", "/v1/keys/boat", { key: `${KEY} ` })).toMatchObject([400, {}]);
      expect(await ask("POST", "/v1/keys/boat", [KEY])).toEqual([400, { error: "the key is a text" }]);
      const nowhere = { error: "no key is kept for that: instabox, boat, celesto" };
      expect(await ask("POST", "/v1/keys/github", { key: KEY })).toEqual([404, nowhere]);
      expect((await ask("POST", "/v1/keys/boat", { key: NEXT }))[0]).toBe(409);
      expect((await ask("POST", "/v1/keys/boat", { key: KEY }))[1]).toMatchObject({
        saved: { ends: "7f3a" },
        on: true,
      });
      expect((await ask("GET", "/v1/keys/boat"))[0]).toBe(405);
      expect((await ask("POST", "/v1/keys"))[0]).toBe(405);
      expect((await ask("GET", "/v1/keys"))[0]).toBe(200);
      expect(JSON.stringify(await client.info())).not.toContain(KEY);
      expect((await ask("POST", "/v1/keys/boat/remove"))[1]).toMatchObject({ saved: null });
    } finally {
      console.error = error;
    }
    expect(said.join("\n")).toContain("the key of `boat` was saved here");
    for (const key of [KEY, NEXT, "7f3a"]) expect(said.join("\n")).not.toContain(key);
  });

  it("is told by an agent that keeps none, or is from before, what to do", async () => {
    // A standby's: its folder is lost whenever it stops.
    agent = startAgent({ dir, targets: [] });
    const { code, err } = await keys([]);
    expect([code, err]).toEqual([
      ...[EXIT.error, "towerline keys: the agent is from before this: `towerline agent restart`\n"],
    ]);
    // Before anything is typed.
    expect((await keys(["set", "boat"], { typed: KEY })).err).not.toContain("The API key of");
  });
});
