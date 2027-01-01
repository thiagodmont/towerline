import { rmSync } from "node:fs";
import { BOAT_SYSTEMS, boatTarget, signInHome } from "./boat.ts";
import { CELESTO_SYSTEMS, celestoTarget } from "./celesto.ts";
import type { CloudSettings } from "./clouds.ts";
import { GITHUB_SYSTEMS, GitHubTarget } from "./github.ts";
import { githubApi } from "./githubapi.ts";
import { INSTABOX_SYSTEMS, instaboxTarget } from "./instabox.ts";
import { keysOf, type ProviderKey } from "./keys.ts";
import { githubArchives } from "./large.ts";
import type { Target } from "./model.ts";
import { paths } from "./paths.ts";
import { BOAT, CELESTO, GITHUB, INSTABOX } from "./routing.ts";
import { Keys, SavedKeys, type Vault } from "./savedkeys.ts";

/** What an agent makes its targets for: its environment, its version, and Towerline's folder. */
export interface ForAgent {
  env: Readonly<Record<string, string | undefined>>;
  version: string;
  dir: string;
  /** Each provider's key, by name. */
  keyOf: (name: string) => ProviderKey;
  /** Where `boat` keeps its sign-in with a key (`signInHome`, by default). */
  home?: string;
  /** What this machine's settings say of each cloud, as they are at each moment; nothing by default. */
  clouds?: Pick<CloudSettings, "most" | "size">;
  /** Waits until what is written down here is saved elsewhere too (`Saving`), for a standby. */
  saved?: (() => Promise<void>) | undefined;
}

/** A kind of cloud target an agent may have (`TOWERLINE_TARGETS` names it): what it is, before one is made. */
export interface CloudTargetKind {
  /** The systems it runs, as `Target.systems` (a job's `runs-on` goes where its system is run). */
  readonly systems: readonly string[];
  /** One of it, for an agent. */
  make(agent: ForAgent): Target;
}

/** Where a box gets a commit's large files: GitHub is the one host that Towerline asks for them. */
const archivesFor = (env: ForAgent["env"]) => githubArchives(githubApi({ ...env }));

/**
 * The cloud targets Towerline has, by name: the agent makes its targets from this table, and `towerline jobs` reads
 * their systems here (docs/plan/targets.md › Cloud targets).
 */
export const CLOUD_TARGETS: Readonly<Record<string, CloudTargetKind>> = Object.freeze({
  [GITHUB]: {
    systems: GITHUB_SYSTEMS,
    make: ({ env, version, clouds }) =>
      new GitHubTarget({ api: githubApi({ ...env }), version, room: () => clouds?.most(GITHUB) }),
  },
  [INSTABOX]: {
    systems: INSTABOX_SYSTEMS,
    make: ({ env, version, dir, keyOf, clouds }) => {
      const { mirrors, files } = paths(dir);
      const its = { room: () => clouds?.most(INSTABOX), size: () => clouds?.size(INSTABOX) };
      return instaboxTarget({ env, version, mirrors, files, key: keyOf(INSTABOX), archives: archivesFor(env), ...its });
    },
  },
  [BOAT]: {
    systems: BOAT_SYSTEMS,
    make: ({ env, version, dir, keyOf, clouds, home = signInHome(paths(dir).boat) }) => {
      const { mirrors, files } = paths(dir);
      const its = { archives: archivesFor(env), room: () => clouds?.most(BOAT) };
      return boatTarget({ env, version, mirrors, files, home, key: keyOf(BOAT), ...its });
    },
  },
  [CELESTO]: {
    systems: CELESTO_SYSTEMS,
    make: ({ env, version, dir, keyOf, clouds, saved }) => {
      const { mirrors, files, celesto } = paths(dir);
      const its = { key: keyOf(CELESTO), archives: archivesFor(env), saved, room: () => clouds?.most(CELESTO) };
      return celestoTarget({ env, version, mirrors, files, folder: celesto, ...its });
    },
  },
});

/** The kind of cloud target a name is, or nothing when Towerline has none of that name. */
export function cloudTargetKind(
  name: string,
  kinds: Readonly<Record<string, CloudTargetKind>> = CLOUD_TARGETS,
): CloudTargetKind | undefined {
  return Object.hasOwn(kinds, name) ? kinds[name] : undefined;
}

/**
 * Why no job could run on a cloud with this key now, as its provider says; nothing when one could. It is asked beside the
 * target that runs, which keeps the key and the sign-in it has.
 */
export async function tryKey(
  name: string,
  key: string,
  agent: Pick<ForAgent, "env" | "version" | "dir">,
  kinds: Readonly<Record<string, CloudTargetKind>> = CLOUD_TARGETS,
): Promise<string | undefined> {
  // By this agent's own, so that it goes with that if the agent leaves meanwhile (`forgetSignIns`).
  const home = `${signInHome(paths(agent.dir).boat)}-${crypto.randomUUID()}`;
  const its: ProviderKey = { variable: "", value: key, called: "this key" };
  try {
    const target = (kinds[name] as CloudTargetKind).make({ ...agent, keyOf: () => its, home });
    await target.check?.();
    return target.unavailable?.();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** How long the agent waits for the saved keys as it starts: with its targets' first checks, less than it has to start. */
const READ_MS = 5000;

/**
 * The providers' keys that an agent has: those saved in its folder, or in the vault, and its environment's for the others;
 * and what changes the saved ones.
 */
export async function savedIn(
  agent: Pick<ForAgent, "env" | "version" | "dir">,
  vault?: Vault,
  readMs = READ_MS,
): Promise<{ keyOf: (name: string) => ProviderKey; keys: Keys }> {
  const given = keysOf(agent.env, agent.dir);
  const saved = new SavedKeys(paths(agent.dir).keys, { vault });
  // Whoever starts the agent waits for it: a Keychain that doesn't answer keeps it from nothing else.
  await Promise.race([saved.load(), Bun.sleep(readMs)]);
  return {
    keyOf: (name) => saved.of(name, given(name)),
    keys: new Keys({ saved, given, tries: (name, key) => tryKey(name, key, agent) }),
  };
}
