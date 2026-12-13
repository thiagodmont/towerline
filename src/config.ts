import { readFileSync } from "node:fs";
import type { Paths } from "./paths.ts";

/** This machine's settings, from `config.json` in Towerline's folder, and where each came from. */
export interface Config {
  /** The local target's slots: how many weight-1 jobs run here at once. */
  slots: number;
  /** Where `slots` came from: the config file's path, or "default". */
  slotsFrom: string;
}

const DEFAULTS: Config = { slots: 1, slotsFrom: "default" };

/**
 * Reads `config.json` (`{"slots": 2}`). No file, or no setting in it, is the default. A file that can't be read, isn't
 * JSON, or has a setting Towerline doesn't know (a typo) or a wrong value is refused, saying why: the agent doesn't
 * start on a configuration it can't follow.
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
  const { slots, ...rest } = value as Record<string, unknown>;
  const unknown = Object.keys(rest)[0];
  if (unknown !== undefined) throw new Error(`\`${p.config}\` has a setting Towerline doesn't know: \`${unknown}\``);
  if (slots === undefined) return DEFAULTS;
  if (typeof slots !== "number" || !Number.isInteger(slots) || slots < 1) {
    throw new Error(`\`${p.config}\`: \`slots\` is a whole number, at least 1`);
  }
  return { slots, slotsFrom: p.config };
}
