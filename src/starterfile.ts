import { readFileSync, rmSync } from "node:fs";
import { writeSecret } from "./certificate.ts";
import type { Paths } from "./paths.ts";
import { pinnedOf, type StarterPlace } from "./starterlink.ts";

/*
 * What a router keeps of its standby's starter (`starter.json`): where it is, its key, and what its user asked of it. A router may
 * have two set up, on Cloudflare and on one of its machines (docs/plan/machine-host.md › One mechanism, another host). One of them
 * is in use, and the other waits aside in the same file: so changing over is one write, and never leaves two in use, nor none.
 */

/** A starter that is set up: where it is, and the key that it knows this router by. */
export interface SetUp extends StarterPlace {
  key: string;
  /** Which of this router's machines it is on (`Machines.standbyId`); none, on Cloudflare. */
  machine?: string;
  /** Which keys of Celesto's the standby was given (`hashOfKey`): what it says it asked for with another isn't its own. */
  celesto?: readonly string[];
}

/** The one in use. */
export interface StarterAt extends SetUp {
  /** Whether a standby is to stand in for it no more, until it is told to again. */
  paused: boolean;
  /** Since when this router lends it its pushes though it is there (ms since 1970), until it takes them back. */
  lent?: number;
  /** Whether this router goes on running jobs meanwhile, which its standby gives it (docs/plan/cloud-router.md). */
  works?: true;
  /**
   * Whether it stands in for nobody for now, as this router's agent waits until nothing of what it did is there only: read as paused
   * and not lent, and beside both, as its user asked for neither. An agent that starts ends it.
   */
  idle?: true;
  /** The one that is set up too: it was told that it stands in for nobody, and had nothing left, before it was put there. */
  aside?: SetUp;
}

/** What one can be on. */
export type On = "cloudflare" | "machine";
export const isOn = ({ machine }: SetUp): On => (machine === undefined ? "cloudflare" : "machine");

export const NO_STANDBY = "no standby is set up from this machine";
export const PAUSED = "the standby is paused: `towerline router resume` first";

/** The starter that `file` says, as it is to be now, or none when there is no such file. Throws when it can't be read, or says none. */
export function readStarter(file: string): StarterAt | undefined {
  const at = keptIn(file);
  if (at?.idle !== true) return at;
  const { lent: _, works: __, ...its } = at;
  return { ...its, paused: true };
}

/** The same, with what its user asked of it as they left it: what is written again. */
function keptIn(file: string): StarterAt | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return undefined;
    throw error;
  }
  const said = parseStarter(text);
  if (typeof said === "string") throw new Error(`\`${file}\`: ${said}`);
  return said;
}

const write = (file: string, at: StarterAt) => writeSecret(file, `${JSON.stringify(at)}\n`);

/** What is so of a starter whoever uses it. */
function only({ address, cert, addresses, key, machine, celesto }: SetUp): SetUp {
  return {
    ...{ address, key },
    ...(cert === undefined || addresses === undefined ? {} : { cert, addresses }),
    ...(machine === undefined ? {} : { machine }),
    ...(celesto === undefined ? {} : { celesto }),
  };
}

/** Of the two, the one that is there, in use or aside: only what is so of it either way. */
export function setUpOn(at: StarterAt | undefined, on: On): SetUp | undefined {
  const its = [at, at?.aside].find((one) => one !== undefined && isOn(one) === on);
  return its === undefined ? undefined : only(its);
}

/**
 * Keeps in `file` whether its standby is to take over: said to the starter with the next beat. A paused one is lent nothing, and one
 * that is resumed is waited for no more (`idles`).
 */
export function pauses(file: string, paused: boolean): void {
  const { lent, works, idle, ...at } = starterIn(file);
  const rest = paused ? (idle ? { idle } : {}) : lent === undefined ? {} : { lent, ...(works ? { works } : {}) };
  write(file, { ...at, paused, ...rest });
}

/** Has it stand in for nobody while what it did is waited for, or be again as its user left it. */
export function idles(file: string, on: boolean): void {
  const { idle: _, ...at } = starterIn(file);
  write(file, { ...at, ...(on ? { idle: true } : {}) });
}

/**
 * Keeps in `file` that the pushes are lent to its standby since then, or are this router's again: said with the next beat. `works`:
 * whether that one gives this router jobs meanwhile.
 */
export function lends(file: string, since: number | undefined, works = false): void {
  const { works: _, lent: __, ...at } = starterIn(file);
  if (since !== undefined && (at.paused || at.idle)) throw new Error(PAUSED);
  write(file, { ...at, ...(since === undefined ? {} : { lent: since }), ...(works ? { works } : {}) });
}

/** Keeps where a starter is, and what else was found of it: in use when there is none, and else as the one on the same was. */
export function keeps(file: string, its: SetUp): void {
  const at = keptIn(file);
  if (at === undefined) write(file, { ...only(its), paused: false });
  else if (isOn(at) !== isOn(its)) write(file, { ...at, aside: only(its) });
  else {
    const { paused, lent, works, idle, aside } = at;
    const rest = { ...(lent === undefined ? {} : { lent }), ...(works ? { works } : {}), ...(idle ? { idle } : {}) };
    write(file, { ...only(its), paused, ...rest, ...(aside === undefined ? {} : { aside }) });
  }
}

/**
 * The one aside is in use from now on, and the other is aside. Whoever asks sees to it that this one has nothing left. A pause is of
 * whichever is in use. Throws with none aside.
 */
export function swaps(file: string): void {
  const at = starterIn(file);
  if (at.aside === undefined) throw new Error("the other standby isn't set up any more");
  write(file, { ...at.aside, paused: at.paused, aside: only(at) });
}

/** Forgets the one there: the other, when there is one, is in use from now on, paused if this one was. The one that is in use then, or none. */
export function drops(file: string, on: On): StarterAt | undefined {
  const at = keptIn(file);
  if (at === undefined || setUpOn(at, on) === undefined) return at;
  const { aside, ...rest } = at;
  if (isOn(at) !== on) write(file, rest);
  else if (aside !== undefined) write(file, { ...aside, paused: at.paused });
  else rmSync(file, { force: true });
  return readStarter(file);
}

/** The same for a router's folder: with none left, what is kept of what a standby heard and did goes too. */
export function forgets(p: Pick<Paths, "starter" | "told" | "back">, on: On): StarterAt | undefined {
  const left = drops(p.starter, on);
  if (left === undefined) for (const file of [p.told, p.back]) rmSync(file, { force: true });
  return left;
}

function starterIn(file: string): StarterAt {
  const at = keptIn(file);
  if (at === undefined) throw new Error(NO_STANDBY);
  return at;
}

/** Whether two are the same starter: one on a machine is at another of its addresses too, by its certificate. */
export const isSame = (one: SetUp | undefined, other: SetUp | undefined): boolean =>
  one?.key === other?.key && one?.cert === other?.cert && (one?.cert !== undefined || one?.address === other?.address);

function parseStarter(text: string): StarterAt | string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return "it isn't JSON";
  }
  const its = parseSetUp(value);
  if (typeof its === "string") return its;
  const { paused = false, lent, works, idle, aside: other } = Object(value) as Record<string, unknown>;
  if (typeof paused !== "boolean") return "`paused` is true or false";
  if (lent !== undefined && !Number.isSafeInteger(lent)) return "`lent` says since when the pushes are its standby's";
  if (works !== undefined && works !== true) return "`works` is true, or not there";
  if (idle !== undefined && idle !== true) return "`idle` is true, or not there";
  const aside = other === undefined ? undefined : parseSetUp(other);
  if (typeof aside === "string") return `\`aside\`: ${aside}`;
  if (aside !== undefined && isOn(aside) === isOn(its)) return "`aside` is the one on something else";
  return {
    ...{ ...its, paused },
    ...(lent === undefined ? {} : { lent: lent as number, ...(works === true ? { works } : {}) }),
    ...(idle === true ? { idle } : {}),
    ...(aside === undefined ? {} : { aside }),
  };
}

function parseSetUp(value: unknown): SetUp | string {
  const { address, cert, addresses, key, machine, celesto } = Object(value) as Record<string, unknown>;
  const url = typeof address === "string" && URL.canParse(address) ? new URL(address) : undefined;
  // Its key goes with each request: over nothing that others can read.
  const here = url?.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url === undefined || (url.protocol !== "https:" && !here) || url.pathname !== "/")
    return "`address` is the starter's, over https";
  if (typeof key !== "string" || !/^[\w-]{32,200}$/.test(key)) return "`key` is what the starter knows this router by";
  if (celesto !== undefined && !(Array.isArray(celesto) && celesto.every((hash) => typeof hash === "string")))
    return "`celesto` says which keys its standby was given";
  if (machine !== undefined && !(typeof machine === "string" && /^[0-9a-f]{32}$/.test(machine)))
    return "`machine` says which of its machines it is on";
  const pinned = pinnedOf({ address: url.origin, cert, addresses });
  if (typeof pinned === "string") return pinned;
  if ((machine === undefined) !== (cert === undefined)) return "`cert` is of one on a machine";
  return only({
    ...{ address: url.origin, ...pinned, key },
    ...(machine === undefined ? {} : { machine }),
    ...(celesto === undefined ? {} : { celesto }),
  } as SetUp);
}
