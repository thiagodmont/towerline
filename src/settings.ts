import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { type ActionUse, parseActions } from "./actions.ts";

/** The project's Towerline folder, beside its workflows and settings. */
export const TOWERLINE_DIR = ".towerline";
/** The project's settings for its jobs (docs/PLAN.md › Workflow jobs), committed with it. */
export const SETTINGS_FILE = join(TOWERLINE_DIR, "towerline.yml");

/** What `.towerline/towerline.yml` says. */
export interface Settings {
  /** The project's own action table, over Towerline's (`ACTIONS`). */
  actions: Record<string, ActionUse>;
}

/** The settings of the project at `root`: none when it has no file; what is wrong with them, by key. */
export function readSettings(root: string): Settings | string {
  const path = join(root, SETTINGS_FILE);
  if (!existsSync(path)) return { actions: {} };
  let said: unknown;
  try {
    said = parse(readFileSync(path, "utf8"));
  } catch (error) {
    return `${SETTINGS_FILE}: ${(error as Error).message.split("\n")[0]}`;
  }
  if (said === null || said === undefined) return { actions: {} };
  if (typeof said !== "object" || Array.isArray(said)) return `${SETTINGS_FILE}: settings are a mapping of keys`;
  const { actions, ...rest } = said as Record<string, unknown>;
  const unknown = Object.keys(rest);
  if (unknown.length > 0) return `${SETTINGS_FILE}: unknown key \`${unknown[0]}\``;
  const table = parseActions(actions);
  if (typeof table === "string") return `${SETTINGS_FILE}: ${table}`;
  return { actions: table };
}
