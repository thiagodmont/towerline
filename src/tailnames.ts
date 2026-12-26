import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";
import { inTailscale, isHost, tailscaleAddress } from "./address.ts";

/*
 * The names Tailscale gives its machines (docs/plan/joining.md › Joining by name), asked of its own name server, which
 * every machine on Tailscale has: a system may not know them (a Debian on a phone asks another server). What it says is
 * a hint, as what a network answers is: what it leads to is trusted for nothing but the number a person compares
 * (`byname.ts`).
 */

/** Tailscale's name server, on each of its machines. */
const SERVER = "100.100.100.100";

/** How long it has to answer: it is on this machine, so only one that isn't there takes any time. */
const ANSWER_MS = 1000;

/** What asks a name server, as `Resolver` does. */
export type Names = Pick<Resolver, "resolve4" | "reverse">;

function names(): Names {
  const resolver = new Resolver({ timeout: ANSWER_MS, tries: 1 });
  resolver.setServers([SERVER]);
  return resolver;
}

/** What it answered, or nothing: when this machine isn't on Tailscale (never asked then), or it has no answer in time. */
async function asked(
  own: string | null,
  ask: (server: Names) => Promise<string[]>,
  server: Names | undefined,
): Promise<string[]> {
  if (own === null) return [];
  const answer = ask(server ?? names()).catch(() => []);
  return Promise.race([answer, Bun.sleep(2 * ANSWER_MS).then(() => [])]);
}

/** The Tailscale address of the machine it calls `name`, when this one is on Tailscale too. Nothing for an address. */
export async function tailscaleHost(
  name: string,
  { own = tailscaleAddress() ?? null, server }: { own?: string | null; server?: Names } = {},
): Promise<string | undefined> {
  if (isIP(name.replace(/^\[|\]$/g, "")) !== 0) return undefined;
  // Another name's address is the system's to say: this one leads to machines on Tailscale only.
  return (await asked(own, (its) => its.resolve4(name), server)).find(inTailscale);
}

/**
 * What Tailscale calls this machine, whose address there is `own`: its short name, when `join` takes it. Nothing when
 * that address is another network's, which may use the same range: its name server would choose what is shown here.
 */
export async function tailscaleName(
  own: string,
  { on = tailscaleAddress(), server }: { on?: string | undefined; server?: Names } = {},
): Promise<string | undefined> {
  const [whole] = await asked(own === on ? own : null, (its) => its.reverse(own), server);
  if (whole === undefined) return undefined;
  const [short] = whole.split(".") as [string];
  // One word that is long may be a code that lost its beginning (`parseName`).
  const name = short.length <= 32 ? short : whole.replace(/\.$/, "");
  return /^[A-Za-z0-9]/.test(name) && isHost(name) ? name : undefined;
}
