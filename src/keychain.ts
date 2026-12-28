import { createHash } from "node:crypto";
import { type Exec, execWith } from "./exec.ts";
import type { Vault } from "./savedkeys.ts";

/*
 * The providers' keys in a Mac's Keychain (docs/plan/targets.md › Providers' keys). Asked through the system's own
 * programs, never by Towerline itself: an item is given without a question to the program that made it, and Towerline's
 * is another one after each upgrade.
 */

const SECURITY = "/usr/bin/security";
const OSASCRIPT = "/usr/bin/osascript";
const SERVICE = "towerline";
/** How long one of them may take: a window that nobody answers would hold it for good. */
const TAKES_MS = 10_000;
/** What `security` ends with when there is no such item. */
const NO_ITEM = 44;

/**
 * Says how the default keychain is, as its bits. `security` has no way to ask that opens no window: on one that is locked,
 * whatever it is asked opens one for its user's password, and that stays there though nobody waits for it any more.
 */
const STATUS = `ObjC.import("Security");
ObjC.bindFunction("SecKeychainGetStatus", ["int", ["void *", "void *"]]);
const its = $.NSMutableData.dataWithLength(4);
const code = $.SecKeychainGetStatus(null, its.mutableBytes);
code + " " + ObjC.unwrap(its.base64EncodedStringWithOptions(0));`;
const UNLOCKED = 1;

/** The keys that the agent of the folder `dir` keeps, an item of the Keychain each. */
export function keychain(dir: string, exec: Exec = execWith(undefined, TAKES_MS)): Vault {
  // Another folder's agent has its own. A path may have any letter, and `security` reads its commands as a shell does.
  const its = createHash("sha256").update(dir).digest("hex").slice(0, 12);
  const item = (name: string) => ["-a", `${name}-${its}`, "-s", SERVICE];

  /** Throws when it is surely locked, or when there is none. Not known, it is asked all the same. */
  const isOpen = async () => {
    const { code, out } = await exec([OSASCRIPT, "-l", "JavaScript", "-e", STATUS]);
    const said = code === 0 ? /^(-?\d+) ([A-Za-z0-9+/]{6}==)\n?$/.exec(out) : null;
    if (said === null) return;
    if (said[1] !== "0") throw new Error("this Mac has no keychain to keep it in, or it can't be asked");
    if ((Buffer.from(said[2] as string, "base64").readUInt32LE(0) & UNLOCKED) === 0)
      throw new Error("this Mac's keychain is locked: unlock it in Keychain Access, or log in to the Mac again");
  };

  const find = async (name: string): Promise<string | undefined> => {
    const { code, out } = await exec([SECURITY, "find-generic-password", ...item(name), "-w"]);
    if (code === NO_ITEM) return undefined;
    // What it said is never repeated: a key may be in it.
    if (code !== 0) throw new Error(`the Keychain didn't give it (\`security\` ended with ${code})`);
    const key = out.replace(/\n$/, "");
    // Nothing is no key: with an empty one, a provider's CLI may go on with its own sign-in.
    if (key === "") throw new Error("the Keychain gave nothing");
    return key;
  };

  return {
    async read(name) {
      await isOpen();
      return find(name);
    },
    async keep(name, key) {
      await isOpen();
      // Over stdin, and in hex: never an argument, that `ps` shows, nor with a letter that means something there.
      const hex = Buffer.from(key, "utf8").toString("hex");
      const label = `Towerline: the API key of ${name}`;
      await exec([SECURITY, "-i"], `add-generic-password -U ${item(name).join(" ")} -l "${label}" -X ${hex}\n`);
      // It ends with 0 whatever became of it: what is there says it.
      if ((await find(name)) !== key) throw new Error("the Keychain didn't keep it");
    },
    async forget(name) {
      await isOpen();
      const { code } = await exec([SECURITY, "delete-generic-password", ...item(name)]);
      if (code !== 0 && code !== NO_ITEM)
        throw new Error(`the Keychain didn't delete it (\`security\` ended with ${code})`);
    },
  };
}
