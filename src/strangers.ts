import { printable } from "./run.ts";

/*
 * What a machine with no key may ask of a router (docs/plan/joining.md › What protects it): to join, with a code,
 * checked before anything else it sends is read, and then a small body that comes at once. A code has 128 random bits,
 * so failed tries aren't counted against a place, where a neighbour's would keep the owner's own machine out.
 */

/** The largest body of a join with a good code, and how long it has to come. */
export const JOIN_BYTES = 16 * 1024;
export const JOIN_MS = 5_000;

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

/** What the log says of the places that were refused. */
export class Strangers {
  readonly #say: (line: string) => void;
  readonly #now: () => number;
  /** When each place was last said, for each reason. */
  readonly #said = new Map<string, number>();
  #lines = { n: 0, since: Number.NEGATIVE_INFINITY };

  constructor(say: (line: string) => void, now: () => number = Date.now) {
    this.#say = say;
    this.#now = now;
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

/** A request's body as text, when it is a small one that comes in time (`smallBytes`). */
export async function smallBody(req: Request, ms = JOIN_MS, most = JOIN_BYTES): Promise<string | undefined> {
  return (await smallBytes(req, ms, most))?.toString("utf8");
}

/**
 * The body of a request or an answer, when it is `most` bytes at most and comes whole within `ms`; else nothing, and the
 * rest isn't read: one that hung up halfway too.
 */
export async function smallBytes(
  from: Pick<Request | Response, "headers" | "body">,
  ms: number,
  most: number,
): Promise<Buffer | undefined> {
  if (Number(from.headers.get("content-length") ?? 0) > most) return undefined;
  const reader = from.body?.getReader();
  if (reader === undefined) return Buffer.alloc(0);
  const late = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => late.resolve(undefined), ms);
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await Promise.race([reader.read().catch(() => undefined), late.promise]);
      if (part?.done) return Buffer.concat(parts);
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
