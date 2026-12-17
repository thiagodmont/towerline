import { readFileSync } from "node:fs";
import type { Paths } from "./paths.ts";
import { GITHUB, KEY_VARS } from "./routing.ts";

/** This machine's settings, from `config.json` in Towerline's folder, and where each came from. */
export interface Config {
  /** The local target's slots: how many weight-1 jobs run here at once. */
  slots: number;
  /** Where `slots` came from: the config file's path, or "default". */
  slotsFrom: string;
  /**
   * The cloud targets the agent has, by name (`["github", "instabox"]`; `[]`: none), when the file says: what
   * `TOWERLINE_TARGETS` says instead when it is set, and `github` when neither does.
   */
  targets?: string[];
  /** The variable a provider's API key is in, by target, where it isn't the default one (`KEY_VARS`). */
  keys?: Record<string, string>;
}

const DEFAULTS: Config = { slots: 1, slotsFrom: "default" };

/**
 * Reads `config.json` (`{"slots": 2, "targets": ["github", "boat"], "keys": {"boat": "MY_BOAT_KEY"}}`). No file, or
 * no setting in it, is the default. A file that can't be read, isn't JSON, or has a setting Towerline doesn't know (a
 * typo) or a wrong value is refused, saying why: the agent doesn't start on a configuration it can't follow.
 */
export function readConfig(p: Paths): Config {
  let text: string;
  try {
    text = readFileSync(p.config, "utf8");
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return DEFAULTS;
    throw new Error(`can't read \`${p.config}\`: ${(error as Error).message}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`\`${p.config}\` isn't JSON: ${(error as Error).message}`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`\`${p.config}\` is a JSON object, such as {"slots": 2}`);
  }
  const { slots, targets, keys, ...rest } = value as Record<string, unknown>;
  const unknown = Object.keys(rest)[0];
  if (unknown !== undefined) throw new Error(`\`${p.config}\` has a setting Towerline doesn't know: \`${unknown}\``);
  if (
    targets !== undefined &&
    (!Array.isArray(targets) ||
      !targets.every((t) => typeof t === "string" && /^[a-z0-9-]+$/.test(t)) ||
      new Set(targets).size !== targets.length)
  ) {
    throw new Error(
      `\`${p.config}\`: \`targets\` is a list of target names, each once, such as ["github", "instabox"]`,
    );
  }
  const wrong = keysProblem(keys);
  if (wrong !== undefined) throw new Error(`\`${p.config}\`: ${wrong}`);
  const named = {
    ...(targets === undefined ? {} : { targets: [...(targets as string[])] }),
    ...(keys === undefined ? {} : { keys: { ...(keys as Record<string, string>) } }),
  };
  if (slots === undefined) return { ...DEFAULTS, ...named };
  if (typeof slots !== "number" || !Number.isInteger(slots) || slots < 1) {
    throw new Error(`\`${p.config}\`: \`slots\` is a whole number, at least 1`);
  }
  return { slots, slotsFrom: p.config, ...named };
}

/** What is wrong with `keys`, or nothing. A value is never repeated: it may be a key, put where its variable's name goes. */
function keysProblem(keys: unknown): string | undefined {
  if (keys === undefined) return undefined;
  const example = `{"boat": "${KEY_VARS.boat}"}`;
  if (typeof keys !== "object" || keys === null || Array.isArray(keys)) {
    return `\`keys\` names the variable each provider's API key is in, such as ${example}`;
  }
  for (const [name, variable] of Object.entries(keys)) {
    if (name === GITHUB) return "`keys: github`: GitHub's token is in `GH_TOKEN` or `GITHUB_TOKEN`";
    if (!Object.hasOwn(KEY_VARS, name)) {
      return `\`keys: ${name}\`: no provider with a key is called that (${Object.keys(KEY_VARS).join(", ")})`;
    }
    if (typeof variable !== "string" || !/^[A-Z_][A-Z0-9_]*$/.test(variable)) {
      return `\`keys: ${name}\` is the name of the variable its API key is in (capitals, digits and \`_\`), never the key itself: such as ${example}`;
    }
  }
  return undefined;
}
