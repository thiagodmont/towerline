import { printable } from "./run.ts";

/*
 * What a machine with no key may ask of a router (docs/PLAN.md › Your machines): to join, with a small body, a few
 * times. A code has 128 random bits, so this guards the router's memory, time and log, not the code. One with a key is
 * never held up by it.
 */

/** How many joins that fail one source has a minute. */
export const MOST_TRIES = 10;
const TRIES_MS = 60_000;

/** The largest body of a join, and how long it has to come. */
export const JOIN_BYTES = 16 * 1024;
export const JOIN_MS = 10_000;

/** How many joins are read at once, from all sources. */
export const MOST_JOINS = 16;

/** How many sources are remembered: past them, the one heard the longest ago is forgotten. */
export const MOST_SOURCES = 1000;

/** How often one source is said in the log, and how many are in an hour. */
const SAID_MS = 3600_000;
export const MOST_SAID = 20;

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

/** The sources that were refused, and what the log says of them. */
export class Strangers {
  readonly #say: (line: string) => void;
  readonly #now: () => number;
  readonly #sources = new Map<string, { tries: number; since: number; said: number }>();
  #lines = { n: 0, since: Number.NEGATIVE_INFINITY };

  constructor(say: (line: string) => void, now: () => number = Date.now) {
    this.#say = say;
    this.#now = now;
  }

  /** Whether this source may try to join: it hasn't failed too often lately. */
  may(source: string): boolean {
    const found = this.#sources.get(source);
    return found === undefined || found.tries < MOST_TRIES || this.#now() - found.since >= TRIES_MS;
  }

  /** A join from this source failed. */
  failed(source: string, why: string): void {
    const found = this.#refused(source, why);
    const now = this.#now();
    if (now - found.since >= TRIES_MS) Object.assign(found, { tries: 0, since: now });
    found.tries++;
  }

  /** A request from this source had a key no machine has: only said, since a removed machine goes on asking. */
  unknown(source: string): void {
    this.#refused(source, "its key is no machine's (removed?)");
  }

  #refused(source: string, why: string) {
    const now = this.#now();
    const found = this.#sources.get(source) ?? { tries: 0, since: now, said: Number.NEGATIVE_INFINITY };
    // Last in the map's order: the first is the one heard the longest ago.
    this.#sources.delete(source);
    this.#sources.set(source, found);
    if (this.#sources.size > MOST_SOURCES) this.#sources.delete(this.#sources.keys().next().value as string);
    if (now - this.#lines.since >= SAID_MS) this.#lines = { n: 0, since: now };
    if (now - found.said >= SAID_MS && this.#lines.n < MOST_SAID) {
      found.said = now;
      this.#lines.n++;
      this.#say(`refused a machine at ${printable(source)}: ${why}`);
    }
    return found;
  }
}

/** A request's body, when it is `most` bytes at most and comes within `ms`; else nothing, and the rest isn't read. */
export async function smallBody(req: Request, most = JOIN_BYTES, ms = JOIN_MS): Promise<string | undefined> {
  if (Number(req.headers.get("content-length") ?? 0) > most) return undefined;
  const reader = req.body?.getReader();
  if (reader === undefined) return "";
  const late = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => late.resolve(undefined), ms);
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await Promise.race([reader.read(), late.promise]);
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
