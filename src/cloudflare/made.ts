import { readFileSync } from "node:fs";
import { GITHUB, KEY_VARS } from "../routing.ts";
import { isObject } from "../standby.ts";
import { KEYS } from "./host.ts";

/** What is known here of a key that was sent there: never more of it than its end (`endOf`), and when that was. */
export interface Sent {
  ends: string | null;
  at: number | null;
}

/** What is in an account for this machine's standby (`cloudflare.json`). */
export interface Made {
  account: string;
  worker: string;
  /** The Towerline that sent it there. */
  version: string;
  /** What Cloudflare calls its containers, once that was asked: its snapshots are found by it. */
  application?: string;
  /** Which keys of Celesto's were sent there (`StarterAt.celesto`), or were about to be. */
  celesto?: readonly string[];
  /** The keys that it has, by their secrets' names. None are said by a Towerline before 0.33.0. */
  keys?: Readonly<Record<string, Sent>>;
  /** Whether it was sent to start jobs on GitHub's machines too. Not said before 0.33.0. */
  starts?: boolean;
}

/** One of those, by the cloud it is for. */
export interface SentKey extends Sent {
  cloud: string;
}

/** What there is on Cloudflare from this machine, or none. Throws when the file that says it can't be read. */
export function readMade(file: string): Made | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return undefined;
    throw error;
  }
  const said: unknown = JSON.parse(text);
  const { account, worker, version, application, celesto = [], keys = {} } = Object(said) as Record<string, unknown>;
  const words = [account, worker, version, application ?? "", ...[celesto].flat()];
  if (!words.every((its) => typeof its === "string") || !isObject(keys) || !Object.values(keys).every(isSent))
    throw new Error(`\`${file}\` doesn't say what is on Cloudflare`);
  return said as Made;
}

function isSent(said: unknown): said is Sent {
  if (!isObject(said)) return false;
  const { ends, at } = said;
  return (ends === null || typeof ends === "string") && (at === null || typeof at === "number");
}

/** The cloud that each secret is the key of. */
const CLOUD_OF: Readonly<Record<string, string>> = {
  GH_TOKEN: GITHUB,
  ...Object.fromEntries(Object.entries(KEY_VARS).map(([cloud, name]) => [name, cloud])),
};

/** The keys that the standby has, as they were sent from here, or null when that isn't known. */
export function sentKeys(file: string): SentKey[] | null {
  let made: Made | undefined;
  try {
    made = readMade(file);
  } catch {
    // The command that changes it says why it can't be read.
    return null;
  }
  const { keys } = made ?? {};
  if (keys === undefined) return null;
  return KEYS.flatMap((name) => {
    const its = keys[name];
    return its === undefined ? [] : [{ cloud: CLOUD_OF[name] as string, ends: its.ends, at: its.at }];
  });
}
