import { createHash } from "node:crypto";
import type { ToldRepository } from "./ownjob.ts";
import { isObject, parseHeard } from "./standby.ts";
import { hashOf, machineKey } from "./starterapi.ts";
import { pinnedOf, type StarterPlace } from "./starterlink.ts";

/*
 * What a router tells one of its machines of its standby (docs/plan/standby-machines.md › Two routers for a machine), over the
 * connection that both have checked: all that the machine goes by while its router is away. Nothing of it comes from the standby.
 */

/** What a router knows of its standby, for its machines. */
export interface StandbyThere extends StarterPlace {
  /** The key that its starter knows this router by. */
  key: string;
  repositories: readonly ToldRepository[];
}

/** The same as it is now: nothing with none. `lent`: whether the pushes are that one's though its router is there. */
export type There = (StandbyThere & { lent: boolean }) | "unknown" | undefined;

export interface ToldStandby extends StarterPlace {
  /** Another for anything else that is said here: the machine says which it has. */
  id: string;
  /** What the starter knows this machine by, and the key that says so. */
  machine: string;
  key: string;
  /** Those whose jobs the machine may be given, and the branches that the router watches there. */
  repositories: ToldRepository[];
}

/** The certificate and the addresses of a starter that is on a machine of the user's: neither, of any other. */
export const pinning = ({ cert, addresses }: Pick<StarterPlace, "cert" | "addresses">) =>
  cert === undefined || addresses === undefined ? {} : { cert, addresses };

/** What there is to tell a machine, by what the starter knows it by. `may`: whether it may have a repository's jobs. */
export async function toldTo(
  there: StandbyThere,
  machine: string,
  may: (repo: string) => boolean,
): Promise<ToldStandby> {
  const its = {
    ...{ address: there.address, ...pinning(there), machine, key: await machineKey(await hashOf(there.key), machine) },
    // In one order always: another would be news to the machine.
    repositories: there.repositories.filter(({ repo }) => may(repo)).toSorted((a, b) => (a.repo < b.repo ? -1 : 1)),
  };
  return { id: createHash("sha256").update(JSON.stringify(its)).digest("hex").slice(0, 32), ...its };
}

/** What a starter knows the router itself by, when that asks its standby for jobs too: from the key that both have. */
export const ownId = (key: string): string => createHash("sha256").update(`own ${key}`).digest("hex").slice(0, 32);

/** The same as it is told the others, for the router itself: once it was worked out, and until `there` says anything else. */
export class ToldSelf {
  readonly #there: () => There;
  #of: string | undefined;
  #told: ToldStandby | undefined;

  constructor(there: () => There) {
    this.#there = there;
  }

  get told(): ToldStandby | undefined {
    const there = this.#there();
    if (there === undefined || there === "unknown") return undefined;
    const { address, cert, addresses, key, repositories } = there;
    const of = JSON.stringify([address, cert, addresses, key, repositories]);
    if (of !== this.#of) {
      this.#of = of;
      this.#told = undefined;
      void toldTo(there, ownId(key), () => true).then((told) => {
        if (this.#of === of) this.#told = told;
      });
    }
    return this.#told;
  }
}

const HEX = (length: number) => new RegExp(`^[0-9a-f]{${length}}$`);

/** What a router told of its standby, or nothing when it isn't what this Towerline knows. */
export function parseTold(value: unknown): ToldStandby | undefined {
  if (!isObject(value) || !Array.isArray(value.repositories)) return undefined;
  const { id, address, machine, key } = value;
  const pinned = pinnedOf(value);
  if (typeof pinned === "string") return undefined;
  if (![id, machine].every((word) => typeof word === "string" && HEX(32).test(word))) return undefined;
  if (typeof key !== "string" || !HEX(64).test(key) || !isStarter(address)) return undefined;
  const repositories: ToldRepository[] = [];
  for (const one of value.repositories) {
    const heard = parseHeard({ ...Object(one), heads: {} });
    if (typeof heard === "string") return undefined;
    const { project, repo, watch } = heard;
    repositories.push({ project, repo, watch });
  }
  return { id: id as string, address, ...pinned, machine: machine as string, key, repositories };
}

/** Whether this is a starter's address: a key goes there with each request, so over nothing that others can read. */
export function isStarter(address: unknown): address is string {
  const url = typeof address === "string" && URL.canParse(address) ? new URL(address) : undefined;
  if (url === undefined || url.origin !== address) return false;
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
  );
}
