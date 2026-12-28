import { Starter } from "../starter.ts";
import { isFor, machineOf, starterApi } from "../starterapi.ts";
import { CloudflareHost, type Env, type State } from "./host.ts";

/*
 * What Cloudflare runs (docs/plan/cloudflare.md › What runs there): a Worker, which hears the router, and the one
 * Durable Object that it asks. `towerline router add cloudflare` sends both there as they are here, with what they import:
 * wrangler makes one file of them.
 */

/** A Durable Object's address, as far as it is used. */
interface Objects {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

export class StandbyStarter {
  readonly #host: CloudflareHost;
  readonly #starter: Starter;
  readonly #api: (request: Request) => Promise<Response>;

  constructor(state: State, env: Env) {
    this.#host = new CloudflareHost(state, env);
    this.#starter = new Starter(this.#host);
    this.#api = starterApi(this.#starter, env.KEY_HASH);
  }

  fetch(request: Request): Promise<Response> {
    return this.#api(request);
  }

  async alarm(): Promise<void> {
    await this.#host.rang(() => this.#starter.tick());
  }
}

export default {
  /** The object is woken for its router and that one's machines alone: whoever else asks costs nothing. */
  async fetch(request: Request, env: Env & { STARTER: Objects }): Promise<Response> {
    const isKnown = (await isFor(request, env.KEY_HASH)) || (await machineOf(request, env.KEY_HASH)) !== undefined;
    if (!isKnown) return new Response("not found\n", { status: 404 });
    return env.STARTER.get(env.STARTER.idFromName("starter")).fetch(request);
  },
};
