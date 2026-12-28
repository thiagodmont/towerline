import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentOptions } from "../../src/agent.ts";
import { hashOf } from "../../src/starterapi.ts";
import { until } from "../until.ts";
import { FolderHost } from "./folderhost.ts";
import { type Computer, Place } from "./place.ts";

/** How many of its minutes one of this computer's is. */
export const PACE = 60;
const KEY = "k".repeat(43);
const HASH = await hashOf(KEY);

type Watch = Parameters<Place["router"]>[2];

/**
 * A router and its standby on one computer: two folders with an agent each, a starter whose host is a third, and what
 * they say to each other over http. The cloud and the code host are the test's. Two minutes are two seconds here.
 */
export class Pair {
  readonly place = new Place();
  readonly host: FolderHost;
  /** The standbys that were started, the last of them the one there is. */
  readonly standbys: Computer[] = [];
  router: Computer | undefined;
  /** What a machine asked a standby, by way of the starter. */
  readonly asked: string[] = [];
  /** The time on the router's clock, when that stands still. */
  stands: number | undefined;
  /**
   * The time, which goes on only while this process does: one that a busy computer held up for two seconds would have been
   * silent for two minutes, and another standby would take over.
   */
  #time = 10_000_000;
  #ticked = performance.now();
  readonly #ticks: ReturnType<typeof setInterval>;

  constructor(options: Partial<AgentOptions> = {}) {
    this.#ticks = setInterval(() => {
      const at = performance.now();
      this.#time += Math.min(at - this.#ticked, 50) * PACE;
      this.#ticked = at;
    }, 5);
    const { now, place, standbys, asked } = this;
    this.host = new FolderHost({
      ...{ folder: join(place.root, "kept"), hash: HASH, now, pace: PACE },
      make: async () => {
        let its: Computer | undefined;
        let load = "";
        return {
          run: async (args, input) => {
            const [, what] = args;
            if (what === "machine") asked.push(input);
            if (what !== "load")
              return JSON.stringify(await (its as Computer).asks(`standby/${what}`, JSON.parse(input)));
            load = input;
            return "";
          },
          serve: async () => {
            its = place.standby(JSON.parse(load), {
              ...{ lookMs: 200, heartbeatMs: 100, starterTimes: { now } },
              ...options,
            });
            standbys.push(its);
          },
          end: async () => its?.crash(),
        };
      },
    });
  }

  readonly now = () => this.#time;

  async close(): Promise<void> {
    await this.host.close();
    await this.place.close();
    clearInterval(this.#ticks);
  }

  /** The computer has a standby, by its starter. */
  has(): void {
    writeFileSync(this.place.laptop().starter, JSON.stringify({ address: this.host.address, key: KEY }), {
      mode: 0o600,
    });
  }

  /** The computer is on, as it was left. */
  wakes(watch?: Watch, options: Partial<AgentOptions> = {}): Computer {
    this.has();
    const starterTimes = { now: () => this.stands ?? this.now(), pace: PACE };
    this.router = this.place.router(undefined, { starterTimes, ...options }, watch);
    return this.router;
  }

  /** The starter knows this head, as its router says it dealt with. */
  async knows(head: string): Promise<void> {
    await until("the starter to know its head", async () => (await this.host.read("router"))?.includes(head));
  }

  async sleeps(): Promise<void> {
    await this.router?.crash();
    this.router = undefined;
  }

  async said(text: string): Promise<void> {
    await until(`"${text}"`, () => this.place.said.some((line) => line.includes(text)));
  }
}
