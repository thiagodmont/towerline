import { printable } from "./run.ts";

/*
 * What a machine with no key may ask of a router (docs/PLAN.md › Your machines): to join, with a small body that comes
 * at once. A code has 128 random bits, so this guards the router's memory and log, not the code: failed tries aren't
 * counted against a place, where a neighbour's would keep the owner's own machine out.
 */

/** The largest body of a join, and how long it has to come. */
export const JOIN_BYTES = 16 * 1024;
export const JOIN_MS = 5_000;

/** How many joins are read at once, from one place and from all. */
export const MOST_FROM_ONE = 2;
export const MOST_JOINS = 64;

/** How often one place is said in the log for one reason, how many lines an hour has, and how many are remembered. */
const SAID_MS = 3600_000;
export const MOST_SAID = 20;
export const MOST_KNOWN = 1000;

/** Where a request comes from, as it is counted: an IPv4 address, or the network (/64) of an IPv6 one, which has them all. */
export function sourceOf(address: string): string {
  const bare = address.replace(/%.*$/, "").toLowerCase();
  const mapped = /^::ffff:([0-9.]+)$/.exec(bare)?.[1];
  if (mapped !== undefined || !bare.includes(":")) return mapped ?? bare;
  const [before = "", after] = bare.split("::");
  const groups = (text: string | undefined) => (text ? text.split(":") : []);
  const [head, tail] = [groups(before), groups(after)];
  const zeros = after === undefined ? 0 : Math.max(0, 8 - head.length - tail.length);
  const all = [...head, ...Array<string>(zeros).fill("0"), ...tail];
  return `${all
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

/** The joins being read, and what the log says of the places that were refused. */
export class Strangers {
  readonly #say: (line: string) => void;
  readonly #now: () => number;
  /** The joins being read, the oldest first. */
  readonly #reading = new Set<{ source: string; over: AbortController }>();
  /** When each place was last said, for each reason. */
  readonly #said = new Map<string, number>();
  #lines = { n: 0, since: Number.NEGATIVE_INFINITY };

  constructor(say: (line: string) => void, now: () => number = Date.now) {
    this.#say = say;
    this.#now = now;
  }

  /**
   * Reads a join. When its place, or all of them, have as many as may be read, the oldest one is ended for it: a real one
   * comes within moments, so one that is still unfinished is the one to go, and none keeps a new machine out.
   */
  async reading<T>(source: string, read: (over: AbortSignal) => Promise<T>): Promise<T> {
    const its = [...this.#reading].filter((other) => other.source === source);
    const ended =
      its.length >= MOST_FROM_ONE ? its[0] : this.#reading.size >= MOST_JOINS ? [...this.#reading][0] : undefined;
    if (ended !== undefined) {
      this.#reading.delete(ended);
      ended.over.abort();
    }
    const one = { source, over: new AbortController() };
    this.#reading.add(one);
    try {
      return await read(one.over.signal);
    } finally {
      this.#reading.delete(one);
    }
  }

  /** A request from this place was refused: said once an hour for each reason, and a few places an hour. */
  refused(source: string, why: string): void {
    const now = this.#now();
    const key = `${source} ${why}`;
    if (now - (this.#said.get(key) ?? Number.NEGATIVE_INFINITY) < SAID_MS) return;
    if (now - this.#lines.since >= SAID_MS) this.#lines = { n: 0, since: now };
    if (this.#lines.n >= MOST_SAID) return;
    this.#lines.n++;
    this.#said.delete(key);
    this.#said.set(key, now);
    if (this.#said.size > MOST_KNOWN) this.#said.delete(this.#said.keys().next().value as string);
    this.#say(`refused a machine at ${printable(source)}: ${why}`);
    if (this.#lines.n === MOST_SAID) this.#say("any other refused within the hour isn't said");
  }
}

/**
 * A request's body, when it is `most` bytes at most and comes whole within `ms`, before `over`; else nothing, and the
 * rest isn't read: one that hung up halfway too.
 */
export async function smallBody(
  req: Request,
  { most = JOIN_BYTES, ms = JOIN_MS, over }: { most?: number; ms?: number; over?: AbortSignal } = {},
): Promise<string | undefined> {
  if (Number(req.headers.get("content-length") ?? 0) > most) return undefined;
  const reader = req.body?.getReader();
  if (reader === undefined) return "";
  const late = Promise.withResolvers<undefined>();
  const end = () => late.resolve(undefined);
  const timer = setTimeout(end, ms);
  over?.addEventListener("abort", end, { once: true });
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await Promise.race([reader.read().catch(() => undefined), late.promise]);
      if (part?.done) return Buffer.concat(parts).toString("utf8");
      size += part?.value.length ?? 0;
      if (part === undefined || size > most) break;
      parts.push(part.value);
    }
  } finally {
    clearTimeout(timer);
  }
  reader.cancel().catch(() => {});
  return undefined;
}
