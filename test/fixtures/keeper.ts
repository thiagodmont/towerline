import type { Copy } from "../../src/copy.ts";
import type { Looked } from "../../src/look.ts";

type Asked = { take?: boolean; hand?: boolean; lies?: boolean };

/** Whoever keeps what a standby gives: it looks again and again, each time saying what it has. */
export class Keeper {
  copy: Copy | undefined;
  readonly logs: Record<string, string> = {};
  has: { boot: string; at: number } | undefined;
  last: Looked | undefined;
  /** Its looks while this is off: none. */
  #on = false;
  #going: Promise<void> = Promise.resolve();
  readonly #look: (ask: unknown) => Promise<Looked>;

  constructor(look: (ask: unknown) => Promise<Looked>) {
    this.#look = look;
  }

  /** One look, and what came of it is kept. */
  async once(ask: Asked = {}): Promise<Looked> {
    const { take = true, hand = false, lies = false } = ask;
    const has = this.has === undefined ? {} : { has: this.has };
    const said = await this.#look({ ...has, ...(take ? { take: 1 } : {}), ...(lies ? { lies } : {}), hand });
    if (said.copy !== undefined) this.copy = said.copy;
    Object.assign(this.logs, said.logs);
    this.has = { boot: said.boot, at: said.at };
    this.last = said;
    return said;
  }

  /** Looks until it is stopped; a look that fails (its agent is gone) ends it. */
  start(ask: Asked = {}): void {
    this.#on = true;
    this.#going = (async () => {
      try {
        while (this.#on) await this.once(ask);
      } catch {}
    })();
  }

  async stop(): Promise<void> {
    this.#on = false;
    await this.#going;
  }
}
