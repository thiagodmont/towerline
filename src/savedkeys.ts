import { readFileSync } from "node:fs";
import { writeSecret } from "./certificate.ts";
import { endOf, type ProviderKey, type SavedKey, unsaid } from "./keys.ts";
import { KEY_VARS } from "./routing.ts";

/*
 * The providers' keys that are saved here (`towerline keys`, docs/plan/targets.md › Providers' keys). The agent alone reads
 * and writes them, and never gives one back: only its end, to tell it from another.
 */

/** Where keys are kept apart from the file that says which there are: a Mac's Keychain. */
export interface Vault {
  /** The key kept by this name, or nothing when there is none. Throws, saying why, when that can't be known. */
  read(name: string): Promise<string | undefined>;
  /** Keeps it, in place of the one there. Throws when it isn't surely there then. */
  keep(name: string, key: string): Promise<void>;
  forget(name: string): Promise<void>;
}

/** What `keys.json` has of each: when it was saved and, with no vault, the key. */
type Kept = Record<string, { at: number; key?: string }>;

interface Entry {
  at: number | null;
  key?: string;
  /** Why there is no `key`. */
  why?: string;
}

/** The keys saved in one Towerline folder. */
export class SavedKeys {
  readonly #path: string;
  readonly #vault: Vault | undefined;
  readonly #now: () => number;
  #entries = new Map<string, Entry>();
  /** Why the file can't be read, when it can't: which keys there are isn't known then, so none has another in its place. */
  #broken: string | undefined;

  constructor(path: string, { vault, now = Date.now }: { vault?: Vault | undefined; now?: () => number } = {}) {
    this.#path = path;
    this.#vault = vault;
    this.#now = now;
  }

  /**
   * Reads which there are, at once, then each of them: one that can't be read says why. Until it was, it is one that can't be:
   * none has another in its place meanwhile.
   */
  async load(): Promise<void> {
    let kept: Kept;
    try {
      kept = readKept(this.#path);
    } catch (error) {
      this.#broken = (error as Error).message;
      this.#entries = new Map();
      return;
    }
    const entry = ({ at, key }: Kept[string]): Entry =>
      key === undefined ? { at, why: "the Keychain didn't answer yet" } : { at, key };
    this.#entries = new Map(Object.entries(kept).map(([name, one]) => [name, entry(one)]));
    this.#broken = undefined;
    await Promise.all(Object.keys(kept).map((name) => this.#readAgain(name)));
  }

  /** Reads one that there is no key of yet. */
  async #readAgain(name: string): Promise<void> {
    const its = this.#entries.get(name);
    if (its?.why === undefined || its.at === null) return;
    const again = await this.#read(name, { at: its.at });
    // Unless it was saved again, or removed, meanwhile.
    if (this.#entries.get(name) === its) this.#entries.set(name, again);
  }

  async #read(name: string, { at, key }: Kept[string]): Promise<Entry> {
    if (key !== undefined) return { at, key };
    try {
      const its = await this.#vault?.read(name);
      if (its !== undefined) return { at, key: its };
      return { at, why: `it isn't on this machine any more: \`towerline keys set ${name}\` saves it again` };
    } catch (error) {
      return { at, why: (error as Error).message };
    }
  }

  /** Where they are kept. */
  get kept(): KeysView["kept"] {
    return this.#vault === undefined ? "file" : "keychain";
  }

  /** What there is to tell of the key saved for a provider; nothing when none is. */
  saved(name: string): SavedKey | undefined {
    const its = this.#broken === undefined ? this.#entries.get(name) : { at: null, why: this.#broken };
    if (its === undefined) return undefined;
    const { at, key, why } = its as Entry;
    return key === undefined ? { at, ends: null, ...(why === undefined ? {} : { why }) } : { at, ends: endOf(key) };
  }

  /**
   * A provider's key as it is at each moment: the one saved here, else `given`, its variable's. While one is saved that
   * can't be read, asking for it throws: with another in its place, or with the CLI's own sign-in, the jobs that run there
   * would be looked for in another account.
   */
  of(name: string, given: ProviderKey): ProviderKey {
    const saved = () => this.saved(name);
    const key = () => {
      const its = saved();
      if (its === undefined) return given.value;
      if (its.why !== undefined) throw new Error(cantRead(its.why));
      return this.#entries.get(name)?.key;
    };
    return {
      variable: given.variable,
      get value() {
        return key();
      },
      get saved() {
        return saved();
      },
      look: () => this.#look(name),
    };
  }

  /** Reads again one that couldn't be, and says why it still can't. */
  async #look(name: string): Promise<string | undefined> {
    await (this.#broken === undefined ? this.#readAgain(name) : this.load());
    const why = this.saved(name)?.why;
    return why === undefined ? undefined : cantRead(why);
  }

  /** Keeps a provider's key, in place of the one it had. */
  async save(name: string, key: string): Promise<void> {
    const kept = readKept(this.#path);
    const at = this.#now();
    try {
      await this.#vault?.keep(name, key);
      writeKept(this.#path, { ...kept, [name]: this.#vault === undefined ? { at, key } : { at } });
    } catch (error) {
      // Nothing is changed: the vault has the one before again, or none.
      const before = this.#entries.get(name)?.key;
      await (before === undefined ? this.#vault?.forget(name) : this.#vault?.keep(name, before))?.catch(() => {});
      throw error;
    }
    this.#entries.set(name, { at, key });
    // The file couldn't be read before, and can be now: whatever else it has counts too.
    if (this.#broken !== undefined) await this.load();
  }

  /** Forgets a provider's key. Whether there was one. */
  async remove(name: string): Promise<boolean> {
    const { [name]: its, ...others } = readKept(this.#path);
    if (its === undefined) return false;
    // It is used no more from here, whatever becomes of the vault's.
    writeKept(this.#path, others);
    this.#entries.delete(name);
    try {
      await this.#vault?.forget(name);
    } catch (error) {
      throw new Error(
        `it isn't used any more, but it is in the Keychain still ("Towerline: the API key of ${name}"): ${(error as Error).message}`,
      );
    }
    return true;
  }
}

const cantRead = (why: string) => `the key saved here can't be read: ${why}`;

function readKept(path: string): Kept {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return {};
    throw new Error(`\`${path}\`: ${(error as { code?: string }).code ?? "it can't be read"}`);
  }
  let kept: unknown;
  try {
    kept = JSON.parse(text);
  } catch {
    // What is wrong with it isn't said: the parser's words may have a part of a key.
  }
  const isKept = (one: unknown) => {
    const { at, key } = Object(one) as Record<string, unknown>;
    return typeof at === "number" && (key === undefined || (typeof key === "string" && key !== ""));
  };
  if (kept === null || typeof kept !== "object" || Array.isArray(kept) || !Object.values(kept).every(isKept))
    throw new Error(`\`${path}\` isn't as Towerline writes it: delete it, and save the keys again`);
  return kept as Kept;
}

/** Has whoever reads the keys at `path`, with no vault, find that one is saved for each of these and can't be read, and none else. */
export const keepsLost = (path: string, names: readonly string[]): void =>
  writeKept(path, Object.fromEntries(names.map((name) => [name, { at: Date.now() }])));

const writeKept = (path: string, kept: Kept) => writeSecret(path, `${JSON.stringify(kept, null, 2)}\n`);

/** The providers whose key may be saved here, in their order. */
export const KEY_NAMES: readonly string[] = Object.freeze(Object.keys(KEY_VARS));

/** A key's length at most: the Keychain's program reads a command of 4096 letters, and it is twice as long there. */
const KEY_MOST = 1024;

export const noneSaved = (name: string): string => `no key is saved here for \`${name}\``;

/** Why this can't be a key, or nothing when it may be one. It is never repeated. */
export function keyProblem(key: unknown): string | undefined {
  if (typeof key !== "string" || key === "") return "the key is a text";
  if (!/^[\x21-\x7e]+$/.test(key))
    return "that isn't a key: one has no space, and only plain letters, digits and signs";
  if (key.length > KEY_MOST) return `that isn't a key: it is over ${KEY_MOST} letters long`;
  return undefined;
}

/** A provider's key, as `towerline keys --json` tells it. */
export interface KeyView {
  /** The provider: `instabox`, `boat`, `celesto`. */
  name: string;
  /** The variable that its key may be in instead, and whether the agent has it there. */
  variable: string;
  set: boolean;
  /** The one saved here, which is used whatever the variable has; or null when there is none. */
  saved: SavedKey | null;
  /** Whether it is one of this machine's targets. */
  on: boolean;
  /** Why no job can run there now, when none can. */
  unavailable?: string;
}

export interface KeysView {
  schema: 1;
  /** Where one is kept that is saved here: the Mac's Keychain, or a file that only its user can read. */
  kept: "keychain" | "file";
  keys: KeyView[];
}

/** The providers' keys as the agent changes them (`/v1/keys`, the dashboard): what is changed counts at once. */
export interface KeysHere {
  view(): KeysView;
  /** Each throws when it can't, with nothing changed. */
  /** With `signal`, only for as long as whoever asked is there. */
  set(name: string, key: string, signal?: AbortSignal): Promise<KeyView>;
  /** Why no job could run now with the one saved, as its provider says; or null when one could. */
  test(name: string): Promise<{ why: string | null }>;
  remove(name: string): Promise<KeyView>;
}

/** What the agent does with the keys saved here: tries one before it is saved, and one change at a time. */
export class Keys {
  readonly #saved: SavedKeys;
  readonly #given: (name: string) => ProviderKey;
  /** Why no job could run with this key now, as its provider says, or nothing when one could: it isn't saved. */
  readonly tries: (name: string, key: string) => Promise<string | undefined>;
  #turn: Promise<unknown> = Promise.resolve();

  constructor({
    saved,
    given,
    tries,
  }: {
    saved: SavedKeys;
    /** The key that the agent's environment has for one. */
    given: (name: string) => ProviderKey;
    /** Why no job could run with this key now, as its provider says, or nothing when one could. */
    tries: (name: string, key: string) => Promise<string | undefined>;
  }) {
    this.#saved = saved;
    this.#given = given;
    this.tries = tries;
  }

  get kept(): KeysView["kept"] {
    return this.#saved.kept;
  }

  /** Each provider's key, with nothing of its target yet. */
  view(): Omit<KeyView, "on" | "unavailable">[] {
    return KEY_NAMES.map((name) => {
      const { variable, value } = this.#given(name);
      return { name, variable, set: value !== undefined, saved: this.#saved.saved(name) ?? null };
    });
  }

  /**
   * Saves one, once a job could run with it. Throws, with nothing changed, when none could, or when whoever asked is gone
   * by then (`signal`): they were told that nothing was saved, or left before they knew.
   */
  set(name: string, key: string, signal?: AbortSignal): Promise<void> {
    return this.#inTurn(async () => {
      const why = await this.#asks(name, key);
      if (why !== undefined) throw new Error(why);
      if (signal?.aborted) throw new Error("nobody waits for it any more");
      await this.#saved.save(name, key);
    });
  }

  /** Why no job could run now with the one saved here; nothing when one could. Throws when none is saved. */
  test(name: string): Promise<string | undefined> {
    return this.#inTurn(async () => {
      const its = this.#saved.of(name, this.#given(name));
      if (its.saved === undefined) throw new Error(noneSaved(name));
      const why = await its.look?.();
      if (why !== undefined) return why;
      // The file is read again when it couldn't be, and may have none for it: the variable's isn't one that is saved here.
      if (its.saved === undefined) throw new Error(noneSaved(name));
      const key = its.value as string;
      return this.#asks(name, key);
    });
  }

  /** Why no job could run with a key now, in words that never have it: neither what its provider says, nor what fails. */
  async #asks(name: string, key: string): Promise<string | undefined> {
    try {
      const why = await this.tries(name, key);
      return why === undefined ? undefined : unsaid(why, key);
    } catch (error) {
      throw new Error(unsaid((error as Error).message, key));
    }
  }

  /** Forgets one: whether there was one. What `may` throws then, once it is its turn, keeps it. */
  remove(name: string, may: () => void = () => {}): Promise<boolean> {
    return this.#inTurn(() => {
      may();
      return this.#saved.remove(name);
    });
  }

  #inTurn<T>(does: () => Promise<T>): Promise<T> {
    const its = this.#turn.then(does);
    this.#turn = its.catch(() => {});
    return its;
  }
}
