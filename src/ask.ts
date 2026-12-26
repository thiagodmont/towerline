import { X509Certificate } from "node:crypto";
import { hostPort, isHost } from "./address.ts";
import { ASK_MS, NONCE, nonce, numberOf, sealOf } from "./byname.ts";
import { fingerprintOf } from "./certificate.ts";
import { codeText, MOST_ADDRESSES, parseCode } from "./code.ts";
import { DEFAULT_PORT } from "./config.ts";
import { findRouters, MOST_FOUND } from "./find.ts";
import { ask, reason, saidIn, shown } from "./link.ts";
import type { About } from "./machines.ts";
import { printable } from "./run.ts";
import { HOLD_MS } from "./runners.ts";
import { tailscaleHost } from "./tailnames.ts";

/*
 * Joining a router by its name, with no code (docs/plan/joining.md › Joining by name): the new machine's side of
 * `byname.ts`. What is found by a name may be anyone's: it is told this machine's name and system, and nothing else,
 * until a person has seen this machine's number taken on the router's own screen.
 */

/** A router as a person names it: its name on this network, or its address, with a port when it isn't the usual one. */
export function parseName(word: string): { host: string; port: number } | string {
  const { host, port } = /:[0-9]{1,5}$/.test(word) ? hostPort(word) : { host: word, port: DEFAULT_PORT };
  // Never looked up: a code that lost its beginning is one long word, and would be told to whoever answers for names.
  const whole = host.split(".").some((part) => part.length > 63) || (!host.includes(".") && host.length > 32);
  if (!isHost(host) || (whole && !host.startsWith("[")) || port < 1 || port > 65_535) {
    return "that isn't a code, nor a machine's name or address: `towerline machines add` on the router says what to give here";
  }
  return { host, port };
}

/** How long an address has to show its certificate. */
const SHOW_MS = 4_000;

/** Where a router with this name is, and its certificate. Throws, saying why, when there is none, or more than one. */
export async function findByName(
  { host, port }: { host: string; port: number },
  find: typeof findRouters = findRouters,
  onTailscale: (name: string) => Promise<string | undefined> = tailscaleHost,
): Promise<{ address: string; raw: Buffer }> {
  const name = host.replace(/\.local$/i, "");
  const bare = /^[A-Za-z0-9-]+$/.test(name);
  const over = new AbortController();
  const why = new Set<string>();
  const show = async (address: string) => {
    try {
      return { address, raw: await shown(address, SHOW_MS, over.signal) };
    } catch (error) {
      why.add(reason(error as Error));
      return undefined;
    }
  };
  const several = () =>
    new Error(
      `more than one machine answers as \`${host}\`: use the code that \`towerline machines add\` prints on yours`,
    );
  const there = bare ? await find(name, port) : [];
  // Not all of them are here: which one isn't is for whoever answered first to choose.
  if (there.length > MOST_FOUND) throw several();
  const shows = async (addresses: string[]) =>
    (await Promise.all(addresses.map((at) => show(`https://${at}`)))).filter((one) => one !== undefined);
  let all = await shows(there);
  if (there.length === 0) {
    // With no answer on the network, Tailscale may know the name; then the system, whose answer may be that of the
    // network it is on (a café's).
    const its = await onTailscale(host);
    if (its !== undefined) all = await shows([`${its}:${port}`]);
    if (all.length === 0) all = await shows([`${host}:${port}`]);
  }
  const [first] = all;
  if (first === undefined) {
    throw new Error(
      `found no machine called \`${host}\` that waits for one${bare ? " on this network, or on Tailscale" : `: ${[...why].join("; ")}`}.\n` +
        "Run `towerline machines add` there first, and leave it open. On another network, or when that isn't enough, use the code it prints.",
    );
  }
  if (new Set(all.map(({ raw }) => fingerprintOf(raw))).size > 1) {
    throw several();
  }
  return first;
}

/** An ask to join that a router took. */
export interface Asked {
  /** The number to type on the router. */
  number: string;
  /** How long it goes on, in ms. */
  left(): number;
  /** Resolves once the router says it was typed there. Throws when it was refused, or the time is over. */
  right(): Promise<void>;
  /** A person saw it taken there: the code to join with, which is for this router alone. */
  yes(): Promise<string>;
  no(): Promise<void>;
}

/** Asks the router with this certificate to join it, as `name`. Throws, saying why, when it doesn't take the ask. */
export async function askToJoin(
  { address, raw }: { address: string; raw: Buffer },
  name: string,
  about: About,
  { holdMs = HOLD_MS, now = Date.now }: { holdMs?: number; now?: () => number } = {},
): Promise<Asked> {
  const router = { address, cert: new X509Certificate(raw).toString() };
  const fingerprint = fingerprintOf(raw);
  const random = nonce();
  const asked = { name, about, seal: sealOf(random) };
  const until = now() + ASK_MS;
  const say = async (path: string, body: unknown, ms = 10_000) => {
    const res = await ask(router, `/ask${path}`, body, AbortSignal.timeout(ms)).catch((error: Error) => {
      throw new Error(`can't reach the router at ${address}: ${reason(error)}`);
    });
    return { res, said: await saidIn(res) };
  };
  const { res, said } = await say("", asked);
  if (res.status === 404) {
    throw new Error("it isn't waiting for a machine: run `towerline machines add` there, and leave it open");
  }
  if (!res.ok) throw new Error(`the router refused: ${printable(String(said.error ?? res.status).slice(0, 200))}`);
  const { id, router: its } = said;
  if (!/^[0-9a-f]{32}$/.test(String(id)) || typeof its !== "string" || !NONCE.test(its)) {
    throw new Error("the router's answer isn't one this Towerline knows: are both the same version?");
  }
  const over = () => new Error("the router refused it, or 2 minutes went by: nothing was joined");
  return {
    number: numberOf({ fingerprint, asked: JSON.stringify(asked), machine: random, router: its }),
    left: () => Math.max(0, until - now()),
    async right() {
      while (now() < until) {
        const heard = await say(`/${id}`, { random }, holdMs + 10_000).catch(() => undefined);
        // Not reached for a moment: the ask is there still.
        if (heard === undefined) await Bun.sleep(500);
        else if (heard.res.ok && heard.said.state === "right") return;
        else if (!heard.res.ok || heard.said.state !== "waits") throw over();
      }
      throw over();
    },
    async yes() {
      const { res, said } = await say(`/${id}`, { random, yes: true });
      if (!res.ok) throw over();
      const code = typeof said.code === "string" ? parseCode(said.code) : "";
      // Whatever it says, it is joined as the one whose number was compared, and where it was found.
      if (typeof code === "string" || code.fingerprint !== fingerprint) {
        throw new Error("the router's answer isn't one this Towerline knows: are both the same version?");
      }
      const at = address.slice("https://".length);
      return codeText({
        ...code,
        addresses: [at, ...code.addresses.filter((one) => one !== at)].slice(0, MOST_ADDRESSES),
      });
    },
    async no() {
      await say(`/${id}`, { random, yes: false }).catch(() => {});
    },
  };
}
