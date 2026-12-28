import { createHash, randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { type StandbyPlace, UNNAMED } from "./beats.ts";
import { writeSecret } from "./certificate.ts";
import { celestoKeys, type Hosts } from "./hosting.ts";
import type { Paths } from "./paths.ts";
import { printable } from "./printable.ts";
import { isObject } from "./standby.ts";
import {
  forgets,
  idles,
  isOn,
  keeps,
  type On,
  readStarter,
  type SetUp,
  type StarterAt,
  setUpOn,
} from "./starterfile.ts";
import { pinnedOf } from "./starterlink.ts";

/*
 * A router's side of having one of its machines host its standby (docs/plan/machine-host.md › How it is asked for): which one,
 * and by which key. The machine hears so as it asks for jobs, and says there where the standby's starter is.
 */

/** Which machine is to host it (`host.json`), by what doesn't change with its name (`Machines.standbyId`). */
interface Kept {
  schema: 1;
  machine: string;
  /** The key that the starter there knows this router by. */
  key: string;
}

const hashOf = (key: string) => createHash("sha256").update(key).digest("hex");

/** The most of a reason that a machine gives, in characters. */
const WHY_MOST = 500;

/** What a machine says that it hosts: nothing, when it isn't said as this Towerline knows it. */
export function parseHosts(value: unknown): Hosts | undefined {
  if (!isObject(value) || typeof value.hash !== "string" || !/^[0-9a-f]{64}$/.test(value.hash)) return undefined;
  const { hash, cert, addresses, why, celesto } = value;
  if (why !== undefined && typeof why !== "string") return undefined;
  const said = why === undefined ? {} : { why: printable(why.slice(0, WHY_MOST)) };
  if (Array.isArray(addresses) && addresses.length === 0) return { hash, addresses: [], cert: "", ...said };
  const pinned = pinnedOf({ address: Object(addresses)[0], cert, addresses });
  if (typeof pinned === "string" || pinned.cert === undefined || pinned.addresses === undefined) return undefined;
  return { hash, addresses: [...pinned.addresses], cert: pinned.cert, ...celestoKeys(celesto), ...said };
}

/** How it is with the machine that is to host the standby. */
export interface HostState {
  /** By its id (`Machines.standbyId`); undefined when it isn't known which one is to (`why`). */
  machine: string | undefined;
  /** Whether it is known where the starter there is. */
  isThere: boolean;
  /** Why it isn't, or not at each of that machine's addresses; or what else is wrong. Nothing when all is well. */
  why?: string;
}

export interface HostedOptions {
  /** Where `host.json` is, and `starter.json`. */
  p: Pick<Paths, "host" | "starter" | "told" | "back">;
  say: (line: string) => void;
  /** Hears that `starter.json` says something else now. */
  changed: () => void;
}

export class Hosted {
  readonly #o: HostedOptions;
  #kept: Kept | undefined;
  /** Why `host.json` can't be read, when it can't: whether a machine is to host it isn't known then. */
  #broken: string | undefined;
  /** What that machine said last; `nothing`, when it is one from before this. */
  #said: Hosts | "nothing" | undefined;
  /** Why that couldn't be kept. */
  #cant: string | undefined;
  /** The machines that said last that they host one: also one that is to no more, until it says so. */
  readonly #hosts = new Set<string>();

  constructor(options: HostedOptions) {
    this.#o = options;
    const { p, say } = options;
    const cant = (error: unknown) => {
      const why = (error as Error).message;
      say(`can't say which machine hosts its standby: ${why}`);
      return why;
    };
    try {
      this.#kept = readKept(p.host);
    } catch (error) {
      this.#broken = cant(error);
    }
    try {
      const at = readStarter(p.starter);
      // The agent before was ended as it waited for the one in use: that one is as its user left it.
      if (at?.idle) idles(p.starter, false);
      const its = setUpOn(at, "machine");
      const isKept = its?.machine === this.#kept?.machine && its?.key === this.#kept?.key;
      // It was to end, or another was to have it, and this agent was ended in between.
      if (its !== undefined && this.#broken === undefined && !isKept) forgets(p, "machine");
    } catch (error) {
      cant(error);
    }
  }

  /** Which machine it is, and how that goes: none, when none is to. As the starter's file says it, when its own can't be read. */
  get state(): HostState | undefined {
    if (this.#kept === undefined && this.#broken === undefined) return undefined;
    const said = this.#said;
    let its: SetUp | undefined;
    let why =
      this.#broken ?? this.#cant ?? (said === "nothing" ? "its Towerline is from before this: upgrade it" : said?.why);
    try {
      its = setUpOn(readStarter(this.#o.p.starter), "machine");
    } catch (error) {
      why ??= (error as Error).message;
    }
    const isThere = its !== undefined;
    if (!isThere && said === undefined) why ??= "it wasn't heard yet";
    return { machine: this.#kept?.machine ?? its?.machine, isThere, ...(why === undefined ? {} : { why }) };
  }

  /**
   * What a machine is told as it asks: for whom it is to host, or null, for nobody. Nothing when that isn't known: one that is told
   * null deletes all that a standby did there.
   */
  wants(id: string | undefined): { hash: string } | null | undefined {
    if (this.#broken !== undefined) return undefined;
    return id === undefined || this.#kept?.machine !== id ? null : { hash: hashOf(this.#kept.key) };
  }

  /** A machine asked, and said this of what it hosts. */
  hears(id: string | undefined, said: unknown): void {
    if (id !== undefined && isObject(said)) this.#hosts.add(id);
    else if (id !== undefined) this.#hosts.delete(id);
    const kept = this.#kept;
    if (kept === undefined || id !== kept.machine) return;
    const its = said === undefined ? "nothing" : parseHosts(said);
    // It hosts nothing yet, or for a router from before: it is told as this is answered.
    if (its !== "nothing" && its?.hash !== hashOf(kept.key)) return;
    this.#said = its;
    if (its === "nothing" || its.addresses.length === 0) return;
    try {
      this.#keeps(kept, its);
      this.#cant = undefined;
    } catch (error) {
      const why = `where it is couldn't be kept: ${(error as Error).message}`;
      if (this.#cant !== why) this.#o.say(`the machine that hosts its standby: ${why}`);
      this.#cant = why;
    }
  }

  /** Whether a machine may host one still, by what it said last. */
  mayHost(id: string | undefined): boolean {
    return id !== undefined && this.#hosts.has(id);
  }

  /** Keeps where the starter there is, when that is news. */
  #keeps({ machine, key }: Kept, { cert, addresses, celesto = [] }: Hosts): void {
    const { p, say, changed } = this.#o;
    const before = setUpOn(readStarter(p.starter), "machine");
    // The address that is kept is as good as another while it has it.
    const address = addresses.find((one) => one === before?.address) ?? (addresses[0] as string);
    // What was asked for with a key that it had before may run still.
    const keys = [...new Set([...(before?.celesto ?? []), ...celesto])];
    const now: SetUp = {
      ...{ address, cert, addresses, key, machine },
      ...(keys.length === 0 ? {} : { celesto: keys }),
    };
    if (Bun.deepEquals(before, now)) return;
    keeps(p.starter, now);
    if (before === undefined) say(`its standby can be on another machine now, at ${address}`);
    changed();
  }

  /** That machine is to host it from now on. Throws when another does, or that isn't known. */
  begins(machine: string): void {
    if (this.#broken !== undefined)
      throw new Error(`${this.#broken}: \`towerline router remove\` with that machine's name first`);
    if (this.#kept?.machine === machine) return;
    if (this.#kept !== undefined) throw new Error("another machine hosts this one's standby");
    const kept: Kept = { schema: 1, machine, key: randomBytes(32).toString("base64url") };
    writeSecret(this.#o.p.host, `${JSON.stringify(kept)}\n`, true);
    this.#kept = kept;
  }

  /** None is to host it any more. Whoever asks sees to it that nothing of what a standby did is there only. */
  ends(): void {
    const { p, changed } = this.#o;
    rmSync(p.host, { force: true });
    [this.#kept, this.#broken, this.#said, this.#cant] = [undefined, undefined, undefined, undefined];
    // Cut short here, the next agent does it.
    forgets(p, "machine");
    changed();
  }
}

/** Which machine is to host the standby, or none. Throws when the file that says it can't be read. */
function readKept(file: string): Kept | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return undefined;
    throw error;
  }
  let said: unknown;
  try {
    said = JSON.parse(text);
  } catch {
    // Said below.
  }
  const { schema, machine, key } = Object(said) as Record<string, unknown>;
  if (
    schema !== 1 ||
    typeof machine !== "string" ||
    !/^[0-9a-f]{32}$/.test(machine) ||
    typeof key !== "string" ||
    key === ""
  )
    throw new Error(`\`${file}\` doesn't say which machine hosts the standby`);
  return { schema, machine, key };
}

/** What the machine that hosts it is called here: one that isn't known, or no more, has a name still. */
export const nameOfHost = (machine: string | undefined, nameOf: (standbyId: string) => string | undefined): string =>
  (machine === undefined ? undefined : nameOf(machine)) ?? UNNAMED;

/** Where a standby is set up, or is to be, the one in use first: `state`, as the machine's is by `Hosted`. */
export function placesOf(
  starter: string,
  state: HostState | undefined,
  nameOf: (standbyId: string) => string | undefined,
): StandbyPlace[] {
  let at: StarterAt | undefined;
  try {
    at = readStarter(starter);
  } catch {
    // The standby's own view says why.
  }
  const inUse = (on: On) => at !== undefined && isOn(at) === on;
  const all: StandbyPlace[] = [];
  if (state !== undefined) {
    const { machine, isThere, why = null } = state;
    all.push({ machine: nameOfHost(machine, nameOf), inUse: inUse("machine"), isThere, why });
  }
  if (setUpOn(at, "cloudflare") !== undefined)
    all.push({ machine: null, inUse: inUse("cloudflare"), isThere: true, why: null });
  return all.toSorted((a, b) => Number(b.inUse) - Number(a.inUse));
}
