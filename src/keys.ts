import { readConfig } from "./config.ts";
import { type Paths, paths } from "./paths.ts";
import { KEY_VARS, type KeyVars } from "./routing.ts";

/** A provider's key, as an agent has it: it may change while the agent runs, so it is asked for each time it is used. */
export interface ProviderKey {
  /** The variable it comes from, when it isn't one saved here. */
  readonly variable: string;
  /** Its value; nothing when there is none, and its CLI's own sign-in is used. Throws when it can't be read (`saved`). */
  readonly value?: string | undefined;
  /** The one saved here (`towerline keys`), which is used whatever the variable has. */
  readonly saved?: SavedKey | undefined;
  /** What it is called where its provider refuses it, when it is neither its variable's nor saved: one that is tried. */
  readonly called?: string;
  /** Reads it again when it couldn't be, and says why it still can't. */
  look?(): Promise<string | undefined>;
}

/** What is told of a key saved here: never more of it than its end. */
export interface SavedKey {
  /** When it was saved (ms since 1970), when that is known. */
  at: number | null;
  /** Its last letters (`endOf`), when it has any to show and can be read. */
  ends: string | null;
  /** Why it can't be read now, when it can't: nothing else is used in its place. */
  why?: string;
}

/** The last four letters of a key, to tell it from another; nothing for one so short that they would give it away. */
export function endOf(key: string): string | null {
  return key.length < 16 ? null : key.slice(-4);
}

/** What a target says of its key: where it is, and whether there is one (else its CLI's own sign-in is used). */
export interface KeyPlace {
  variable: string;
  set: boolean;
  saved?: SavedKey;
}

export function placeOfKey(key: ProviderKey): KeyPlace {
  const { variable, saved } = key;
  return saved === undefined ? { variable, set: key.value !== undefined } : { variable, set: true, saved };
}

type Env = Readonly<Record<string, string | undefined>>;

/** The variable each provider's key is in: what `config.json`'s `keys` says, else its default. */
export function keyVars(configured: KeyVars = {}): KeyVars {
  return { ...KEY_VARS, ...configured };
}

/** The variables of a Towerline folder. A `config.json` that can't be read says none: the agent says why it can't. */
export function keyVarsOf(p: Paths): KeyVars {
  try {
    return keyVars(readConfig(p).keys);
  } catch {
    return keyVars();
  }
}

/** A provider's key in an environment, without the line end a file's has. A blank one isn't set. */
export function providerKey(variable: string, env: Env): ProviderKey {
  const value = env[variable]?.trim();
  return value ? { variable, value } : { variable };
}

/** The key an environment has for each provider, by the provider's name, in the variables of a Towerline folder. */
export function keysOf(env: Env, dir: string): (name: string) => ProviderKey {
  const vars = keyVarsOf(paths(dir));
  return (name) => providerKey(vars[name] as string, env);
}

/** The keys an environment has, by variable: what an agent started from it is given (`spawnAgent`). */
export function keysIn(dir: string, env: Env): Record<string, string> {
  return Object.fromEntries(
    Object.values(keyVarsOf(paths(dir))).flatMap((variable) => {
      const { value } = providerKey(variable, env);
      return value === undefined ? [] : [[variable, value]];
    }),
  );
}

/** An environment without the providers' keys, the defaults' variables too: a job is never given one. */
export function withoutKeys(dir: string, env: Env): Record<string, string | undefined> {
  const gone = new Set([...Object.values(KEY_VARS), ...Object.values(keyVarsOf(paths(dir)))]);
  return Object.fromEntries(Object.entries(env).filter(([variable]) => !gone.has(variable)));
}

/** A saved key in words: "the key saved here, which ends in 7f3a". */
export const savedText = ({ ends }: Pick<SavedKey, "ends">): string =>
  `the key saved here${ends === null ? "" : `, which ends in ${ends}`}`;

/** Why a provider's CLI can't be used, when it has no sign-in: its key refused, or none, with what to do. */
export function signedOut(provider: string, login: string, key: ProviderKey): string {
  const { variable, value, saved, called } = key;
  if (value === undefined) {
    const set = `\`towerline keys set ${provider.toLowerCase()}\``;
    return `it isn't signed in: save its API key with ${set}, set \`${variable}\` to it where the agent starts, or run \`${login}\``;
  }
  const its = called ?? (saved === undefined ? `the key in \`${variable}\`` : savedText(saved));
  return `${provider} refused ${its}: it is mistyped, revoked or expired`;
}

/** One letter of a key, as itself or as JSON may write it: `"` is `\"` there, and any letter may be `\u0022`. */
function asWritten(letter: string): string {
  const hex = letter.charCodeAt(0).toString(16).padStart(4, "0");
  const either = hex.replace(/[a-f]/g, (digit) => `[${digit}${digit.toUpperCase()}]`);
  return `(?:\\\\?\\u${hex}|\\\\u${either})`;
}

/** What a program said, without a key (its value) it may have repeated: as it is, or as it is in the program's JSON. */
export function unsaid(text: string, key: string | undefined): string {
  if (!key) return text;
  return text.replace(new RegExp(key.split("").map(asWritten).join(""), "g"), "…");
}
