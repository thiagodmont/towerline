import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { httpApi } from "../../src/githubtoken.ts";
import type { HostingOptions } from "../../src/hosting.ts";
import { PACE } from "./pair.ts";
import type { Place } from "./place.ts";

/*
 * What a machine hosts its router's standby with in a test (docs/plan/machine-host.md): the starter, its server and the way to it
 * are the real ones, and so is the standby, a program of its own with its own runs. The code host doesn't answer.
 */

const program = [
  ...[process.execPath, "--preload", join(import.meta.dir, "github.preload.ts")],
  join(import.meta.dir, "..", "..", "src", "main.ts"),
];

/** GitHub, as it answers a token that may do all of it. */
const github = (() => ({
  request: async (method: string, path: string) => {
    if (method === "POST") return { status: 422, body: "" };
    return { status: 200, body: path.startsWith("repos/") ? '{"permissions":{"push":true}}' : "{}" };
  },
})) as unknown as typeof httpApi;

/** A clock that is `PACE` times faster, and goes on only while this process does (`Pair`). */
export class Clock {
  #now = 10_000_000;
  readonly #ticks: ReturnType<typeof setInterval>;

  constructor() {
    let ticked = performance.now();
    this.#ticks = setInterval(() => {
      const at = performance.now();
      this.#now += Math.min(at - ticked, 50) * PACE;
      ticked = at;
    }, 5);
  }

  readonly now = (): number => this.#now;

  stop(): void {
    clearInterval(this.#ticks);
  }
}

/** With what it hosts one at `port`, in that place. */
export function hostsWith(place: Pick<Place, "root" | "gitconfig">, { now }: Clock, port: number) {
  const bin = join(place.root, "bin");
  mkdirSync(bin, { recursive: true });
  // No cloud's program is there, but one that fails.
  writeFileSync(join(bin, "instabox"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  return {
    ...{ self: program, now, pace: PACE, api: github, port },
    signIns: async () => ({ github: "token", clouds: {} }),
    addresses: async () => ["127.0.0.1"],
    // The project's address leads to the folder that stands for it, and nothing else is reached.
    env: {
      ...{ GIT_CONFIG_SYSTEM: place.gitconfig, HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9" },
      PATH: `${bin}:${process.env.PATH}`,
    },
  } satisfies Partial<HostingOptions>;
}
