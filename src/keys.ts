import { readConfig } from "./config.ts";
import { type Paths, paths } from "./paths.ts";
import { KEY_VARS, type KeyVars } from "./routing.ts";

/** A provider's key, as an agent has it: the variable it comes from, and its value when that is set. */
export interface ProviderKey {
  variable: string;
  value?: string;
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

/** Why a provider's CLI can't be used, when it has no sign-in: its key refused, or none, with what to do. */
export function signedOut(provider: string, login: string, key: ProviderKey): string {
  return key.value === undefined
    ? `it isn't signed in: set \`${key.variable}\` to its API key where the agent starts, or run \`${login}\``
    : `${provider} refused the key in \`${key.variable}\`: it is mistyped, revoked or expired`;
}

/** What a program said, without a key it may have repeated. */
export function unsaid(text: string, key: ProviderKey): string {
  return key.value === undefined ? text : text.replaceAll(key.value, "…");
}
