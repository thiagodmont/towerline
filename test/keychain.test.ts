import { describe, expect, it } from "bun:test";
import type { Exec } from "../src/exec.ts";
import { keychain } from "../src/keychain.ts";

const KEY = "bk_live_0123456789abcdef7f3a";
const status = (code: number, bits: number) => {
  const its = Buffer.alloc(4);
  its.writeUInt32LE(bits);
  return { code: 0, out: `${code} ${its.toString("base64")}\n` };
};

/**
 * A Mac's two programs, with a keychain of their own: the real one is never asked by a test, as it may open a window. What
 * they are asked is kept, and `odd` answers in their place.
 */
function mac(
  odd: (command: readonly string[], input?: string) => { code: number; out?: string } | undefined = () => undefined,
) {
  const items = new Map<string, string>();
  const asked: { command: readonly string[]; input: string | undefined }[] = [];
  const exec: Exec = async (command, input) => {
    asked.push({ command, input });
    const its = odd(command, input);
    if (its !== undefined) return { out: "", ...its };
    const [program, what] = command as [string, string];
    // Unlocked, to be read and written.
    if (program === "/usr/bin/osascript") return status(0, 7);
    if (program !== "/usr/bin/security") return { code: 127, out: "" };
    const nameIn = (words: readonly string[]) => `${words[words.indexOf("-s") + 1]}/${words[words.indexOf("-a") + 1]}`;
    if (what === "-i") {
      const words = (input as string).trim().split(" ");
      const said = Buffer.from(words[words.indexOf("-X") + 1] as string, "hex").toString();
      items.set(nameIn(words), said);
      return { code: 0, out: "" };
    }
    const name = nameIn(command);
    if (!items.has(name)) return { code: 44, out: "" };
    if (what === "delete-generic-password") items.delete(name);
    return { code: 0, out: what === "find-generic-password" ? `${items.get(name)}\n` : "" };
  };
  return { items, asked, exec };
}

describe("a Mac's Keychain", () => {
  it("keeps a key, gives it back, has another in its place, and forgets it", async () => {
    const { items, exec } = mac();
    const its = keychain("/Users/me/.towerline", exec);
    expect(await its.read("boat")).toBeUndefined();
    await its.keep("boat", KEY);
    expect(await its.read("boat")).toBe(KEY);
    expect(await its.read("celesto")).toBeUndefined();
    await its.keep("boat", `${KEY}2`);
    expect(await its.read("boat")).toBe(`${KEY}2`);
    // Another folder's agent has its own.
    const other = keychain("/tmp/a 'folder\" of its own", exec);
    expect(await other.read("boat")).toBeUndefined();
    await other.keep("boat", "x");
    expect([...items.keys()]).toHaveLength(2);
    for (const name of items.keys()) expect(name).toMatch(/^towerline\/boat-[0-9a-f]{12}$/);
    await its.forget("boat");
    expect(await its.read("boat")).toBeUndefined();
    expect(await other.read("boat")).toBe("x");
    // Gone already: nothing to say.
    await its.forget("boat");
  });

  it("is asked by the system's own programs, and never has a key as an argument", async () => {
    const { asked, exec } = mac();
    const its = keychain("/d", exec);
    await its.keep("boat", KEY);
    await its.read("boat");
    await its.forget("boat");
    const hex = Buffer.from(KEY).toString("hex");
    for (const { command } of asked) {
      expect(["/usr/bin/security", "/usr/bin/osascript"]).toContain(command[0] as string);
      expect(command.join(" ")).not.toContain(KEY);
      expect(command.join(" ")).not.toContain(hex);
    }
    const [typed, ...more] = asked.filter(({ input }) => input !== undefined);
    expect(more).toEqual([]);
    expect(typed?.command).toEqual(["/usr/bin/security", "-i"]);
    expect(typed?.input).toMatch(
      new RegExp(
        `^add-generic-password -U -a boat-[0-9a-f]{12} -s towerline -l "Towerline: the API key of boat" -X ${hex}\n$`,
      ),
    );
  });

  it("is never asked for one while it is locked, as that opens a window for its user's password", async () => {
    const { asked, exec } = mac((command) => (command[0] === "/usr/bin/osascript" ? status(0, 6) : undefined));
    const its = keychain("/d", exec);
    for (const does of [() => its.read("boat"), () => its.keep("boat", KEY), () => its.forget("boat")])
      await expect(does()).rejects.toThrow("this Mac's keychain is locked: unlock it in Keychain Access");
    expect(asked.map(({ command }) => command[0])).toEqual(Array(3).fill("/usr/bin/osascript"));
    // Nor when there is none, which opens one too.
    const none = mac((command) => (command[0] === "/usr/bin/osascript" ? status(-25307, 0) : undefined));
    await expect(keychain("/d", none.exec).read("boat")).rejects.toThrow("this Mac has no keychain to keep it in");
    expect(none.asked).toHaveLength(1);
  });

  it("is asked all the same when it can't be known whether it is locked", async () => {
    for (const answer of [{ code: 127 }, { code: 1, out: "0 BgAAAA==" }, { code: 0, out: "undefined" }]) {
      const { exec } = mac((command) => (command[0] === "/usr/bin/osascript" ? answer : undefined));
      const its = keychain("/d", exec);
      await its.keep("boat", KEY);
      expect(await its.read("boat")).toBe(KEY);
    }
  });

  it("says why it doesn't give, keep or delete one, and never the key", async () => {
    const says = async (does: Promise<unknown>) => {
      const error = await does.then(
        () => undefined,
        (e: Error) => e.message,
      );
      expect(error).toBeDefined();
      expect(error).not.toContain(KEY);
      expect(error).not.toContain(Buffer.from(KEY).toString("hex"));
      return error;
    };
    // Stopped, as it took too long; or refused where no window can be opened.
    const mute = mac((command) => (command[1] === "find-generic-password" ? { code: 143, out: KEY } : undefined));
    expect(await says(keychain("/d", mute.exec).read("boat"))).toBe(
      "the Keychain didn't give it (`security` ended with 143)",
    );
    // Nothing is no key.
    const blank = mac((command) => (command[1] === "find-generic-password" ? { code: 0, out: "\n" } : undefined));
    expect(await says(keychain("/d", blank.exec).read("boat"))).toBe("the Keychain gave nothing");
    // `security -i` ends with 0 whatever it did, and may repeat what it was told.
    const full = mac((command, input) => (command[1] === "-i" ? { code: 0, out: `error: ${input}` } : undefined));
    expect(await says(keychain("/d", full.exec).keep("boat", KEY))).toBe("the Keychain didn't keep it");
    // Nor is it kept while the one before is there still.
    const stuck = mac((command) => (command[1] === "find-generic-password" ? { code: 0, out: "before\n" } : undefined));
    expect(await says(keychain("/d", stuck.exec).keep("boat", KEY))).toBe("the Keychain didn't keep it");
    const held = mac((command) => (command[1] === "delete-generic-password" ? { code: 36 } : undefined));
    expect(await says(keychain("/d", held.exec).forget("boat"))).toBe(
      "the Keychain didn't delete it (`security` ended with 36)",
    );
  });
});
