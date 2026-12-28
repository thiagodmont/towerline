import { X509Certificate } from "node:crypto";
import { fingerprintOf, trusting } from "./certificate.ts";
import { MOST_ADDRESSES } from "./code.ts";
import { reach } from "./link.ts";

/*
 * How a starter is asked, wherever it is: on Cloudflare by its address, as any site, and on a machine of the user's
 * (docs/plan/machine-host.md) at one of several, by the certificate that it alone has.
 */

/** Where a starter is. */
export interface StarterPlace {
  /** `https://…`, with no path. */
  address: string;
  /** The certificate (PEM) of the machine that it is on: the only one trusted then, and by no name. */
  cert?: string;
  /** Every address that this machine may be reached at, that one too. */
  addresses?: readonly string[];
}

/** The address that showed a machine's certificate last, by its fingerprint: asked first, and alone while it answers. */
const last = new Map<string, string>();

/** Asks a starter: `path` begins with a slash. No redirection is followed, and no certificate trusted but the one it is to have. */
export async function askStarter(
  { address, cert, addresses = [address] }: StarterPlace,
  path: string,
  init: Omit<RequestInit, "redirect" | "signal"> & { signal: AbortSignal },
): Promise<Response> {
  init.signal.throwIfAborted();
  // NODE_TLS_REJECT_UNAUTHORIZED=0 in the environment would have any certificate do.
  if (cert === undefined)
    return fetch(`${address}${path}`, { ...init, redirect: "error", tls: { rejectUnauthorized: true } });
  const fingerprint = fingerprintOf(new X509Certificate(cert).raw);
  const before = last.get(fingerprint);
  const at =
    before !== undefined && addresses.includes(before)
      ? before
      : (await reach(addresses, fingerprint, { signal: init.signal })).address;
  last.set(fingerprint, at);
  try {
    return await fetch(`${at}${path}`, { ...init, redirect: "error", keepalive: false, tls: trusting(cert) });
  } catch (error) {
    // Not asked again here: what was asked may have been heard. The next one looks at all of them.
    last.delete(fingerprint);
    throw error;
  }
}

/** What a file or a router says of a machine's certificate and addresses, checked, or what is wrong with it. */
export function pinnedOf({
  address,
  cert,
  addresses,
}: Record<string, unknown>): Omit<StarterPlace, "address"> | string {
  if (cert === undefined) return addresses === undefined ? {} : "`addresses` are of a machine with a `cert`";
  try {
    new X509Certificate(cert as string);
  } catch {
    return "`cert` is the starter's certificate";
  }
  const isOne = (one: unknown) => typeof one === "string" && URL.canParse(one) && new URL(one).origin === one;
  if (!Array.isArray(addresses) || addresses.length > MOST_ADDRESSES || !addresses.includes(address))
    return `\`addresses\` says where the starter may be, ${MOST_ADDRESSES} at most, \`address\` too`;
  if (!addresses.every((one) => isOne(one) && (one as string).startsWith("https://")))
    return "`addresses` are over https";
  return { cert: cert as string, addresses: addresses as string[] };
}
