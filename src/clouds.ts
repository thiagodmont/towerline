import type { Config } from "./config.ts";
import { cloudTargetNames } from "./routing.ts";

/**
 * What this machine's settings say of its clouds (docs/plan/targets.md › A cloud's settings), as they are at each moment: the
 * agent has a target for each cloud that Towerline has, on or off, and each asks here at each use. So a change counts at once.
 */
export class CloudSettings {
  readonly #env: Readonly<Record<string, string | undefined>>;
  readonly #file: string;
  #config: Pick<Config, "targets" | "most" | "size">;

  /** `file`: where `config` was read. */
  constructor(
    env: Readonly<Record<string, string | undefined>>,
    config: Pick<Config, "targets" | "most" | "size">,
    file: string,
  ) {
    this.#env = env;
    this.#config = config;
    this.#file = file;
  }

  /** Goes by these settings from now on. */
  take(config: Pick<Config, "targets" | "most" | "size">): void {
    this.#config = config;
  }

  /** Those that are on, by name: also one that Towerline has no target of, as a file written by hand may say. */
  names(): string[] {
    return cloudTargetNames(this.#env, this.#config.targets);
  }

  /** Where those names come from (`AgentInfo.targetsFrom`): the variable, the file, or neither. */
  get from(): string {
    if (this.#env[TARGETS_VAR] !== undefined) return TARGETS_VAR;
    return this.#config.targets === undefined ? "default" : this.#file;
  }

  isOn(name: string): boolean {
    return this.names().includes(name);
  }

  /** How many of its jobs run at once at most, when they say. */
  most(name: string): number | undefined {
    return this.#config.most?.[name];
  }

  /** The size of its machines, when they say (`SIZE`). */
  size(name: string): string | undefined {
    return this.#config.size?.[name];
  }

  /** Every cloud's limit and size that they say: a standby goes by the same. */
  get limits(): Pick<Config, "most" | "size"> {
    const { most, size } = this.#config;
    return { ...(most === undefined ? {} : { most }), ...(size === undefined ? {} : { size }) };
  }
}

/** The variable that names the clouds that are on, in the agent's environment: over its `config.json`. */
export const TARGETS_VAR = "TOWERLINE_TARGETS";

/** What is asked of one cloud: what isn't named stays. */
export interface CloudChange {
  on?: boolean;
  /** As it is turned off: the jobs that run there are ended, rather than left to their end. */
  end?: boolean;
  /** Its own limit, and the size of its machines; null: none, its plan's. */
  most?: number | null;
  size?: string | null;
}

/** The most jobs at once that a cloud's own limit may say. */
export const MOST = 1000;

/** How long the agent waits to know whether a cloud that is on can run jobs: it checks again later. */
export const CHECK_MS = 5000;

/** A machine's size as it is written: its processors, and its memory in GB (`4x8`). */
export const SIZE = /^([1-9][0-9]{0,2})x([1-9][0-9]{0,3})$/;

/** Why a plan has no machine of a size, given those it has; nothing when it has it, or they aren't known. */
export function noSuchSize(size: string, sizes: readonly string[] | undefined): string | undefined {
  if (sizes === undefined || sizes.includes(size)) return undefined;
  return `its plan has no box of ${sizeText(size)}: it has ${sizes.join(", ")}`;
}

/** A size in words: "4 processors, 8 GB". */
export function sizeText(size: string): string {
  const [, processors, gb] = SIZE.exec(size) ?? [];
  return processors === undefined ? size : `${processors} processor${processors === "1" ? "" : "s"}, ${gb} GB`;
}
