import { createHash } from "node:crypto";
import { isIPv4 } from "node:net";
import { hostPort, isHost } from "./address.ts";

/*
 * The code that joins a machine to its router (docs/PLAN.md › Your machines), `tl_…`: where the router may be reached,
 * its certificate's fingerprint, and a secret that works once. In one word, which a double click selects and a shell
 * takes as it is; its last bytes tell one that was cut or mistyped before anything is asked of the network.
 */

export interface Code {
  /** Where the router listens, each a host and a port. */
  addresses: string[];
  /** The SHA-256 of its certificate, in hex, whole. */
  fingerprint: string;
  /** 128 random bits, in hex. */
  secret: string;
}

/** How each begins: no name or address has a `_`. */
export const PREFIX = "tl_";
/** The format's version: the first byte, never 0. */
const FORMAT = 1;
/** Letters and digits, but for those that look alike (0, O, I and l). */
const LETTERS = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** The longest one read: a few addresses take a hundred letters or two. */
const MOST = 1000;
const CHECK_BYTES = 4;
/** How many addresses one has at most: a runner asks them all at once. */
export const MOST_ADDRESSES = 8;

const check = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest().subarray(0, CHECK_BYTES);

/** An address in bytes: an IPv4 one as 0 and its four, any other host as its length and its letters; then the port. */
function addressBytes(address: string): number[] {
  const { host, port } = hostPort(address);
  const its = isIPv4(host) ? [0, ...host.split(".").map(Number)] : [host.length, ...Buffer.from(host, "latin1")];
  return [...its, port >> 8, port & 255];
}

/** The addresses in these bytes, or nothing when they aren't some. */
function readAddresses(bytes: Uint8Array): string[] | undefined {
  const found: string[] = [];
  for (let at = 0; at < bytes.length; ) {
    const size = bytes[at] as number;
    const end = at + 1 + (size === 0 ? 4 : size);
    if (end + 2 > bytes.length) return undefined;
    const its = bytes.subarray(at + 1, end);
    const host = size === 0 ? its.join(".") : Buffer.from(its).toString("latin1");
    const port = ((bytes[end] as number) << 8) | (bytes[end + 1] as number);
    if (!isHost(host) || port === 0 || found.length === MOST_ADDRESSES) return undefined;
    found.push(`${host}:${port}`);
    at = end + 2;
  }
  return found.length === 0 ? undefined : found;
}

export function codeText({ addresses, fingerprint, secret }: Code): string {
  const body = Buffer.concat([
    Buffer.from([FORMAT]),
    // First, so that the end of a code, given alone and taken for a name, has none of it.
    Buffer.from(secret, "hex"),
    Buffer.from(fingerprint, "hex"),
    Buffer.from(addresses.flatMap(addressBytes)),
  ]);
  let rest = BigInt(`0x${Buffer.concat([body, check(body)]).toString("hex")}`);
  let text = "";
  for (; rest > 0n; rest /= 58n) text = LETTERS[Number(rest % 58n)] + text;
  return PREFIX + text;
}

/** A code, read; or what is wrong with it. Never repeated there: it may be a good one but for a letter. */
export function parseCode(text: string): Code | string {
  // Wrapped by a narrow screen, it may have come with line ends.
  const word = text.replace(/\s+/g, "");
  if (!word.startsWith(PREFIX)) {
    return `that isn't a code: \`towerline machines add\` on the router makes one, which starts with \`${PREFIX}\``;
  }
  const cut = "that code isn't whole, or has a letter wrong: copy it again";
  const letters = word.slice(PREFIX.length);
  if (letters === "" || letters.length > MOST) return cut;
  let value = 0n;
  for (const letter of letters) {
    const digit = LETTERS.indexOf(letter);
    if (digit < 0) return cut;
    value = value * 58n + BigInt(digit);
  }
  const hex = value.toString(16);
  const bytes = Buffer.from(hex.length % 2 === 0 ? hex : `0${hex}`, "hex");
  const body = bytes.subarray(0, Math.max(0, bytes.length - CHECK_BYTES));
  if (!check(body).equals(bytes.subarray(body.length))) return cut;
  const addresses = body[0] === FORMAT && body.length > 49 ? readAddresses(body.subarray(49)) : undefined;
  if (addresses === undefined) {
    return "that code is another version's of Towerline: put the same version on both machines, and make another";
  }
  return {
    addresses,
    fingerprint: body.subarray(17, 49).toString("hex"),
    secret: body.subarray(1, 17).toString("hex"),
  };
}
