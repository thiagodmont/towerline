import { BOAT_SYSTEMS, boatTarget, signInHome } from "./boat.ts";
import { CELESTO_SYSTEMS, celestoTarget } from "./celesto.ts";
import { GITHUB_SYSTEMS, GitHubTarget } from "./github.ts";
import { githubApi } from "./githubapi.ts";
import { INSTABOX_SYSTEMS, instaboxTarget } from "./instabox.ts";
import { providerKey } from "./keys.ts";
import type { Target } from "./model.ts";
import { paths } from "./paths.ts";
import { BOAT, CELESTO, GITHUB, INSTABOX, type KeyVars } from "./routing.ts";

/** What an agent makes its targets for: its environment, its version, and Towerline's folder. */
export interface ForAgent {
  env: Readonly<Record<string, string | undefined>>;
  version: string;
  dir: string;
  /** The variable each provider's key is in (`keyVars`). */
  keys: KeyVars;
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

/**
 * The cloud targets Towerline has, by name: the agent makes its targets from this table, and `towerline jobs` reads
 * their systems here (docs/plan/targets.md › Cloud targets).
 */
export const CLOUD_TARGETS: Readonly<Record<string, CloudTargetKind>> = Object.freeze({
  [GITHUB]: {
    systems: GITHUB_SYSTEMS,
    make: ({ env, version }) => new GitHubTarget({ api: githubApi({ ...env }), version }),
  },
  [INSTABOX]: {
    systems: INSTABOX_SYSTEMS,
    make: ({ env, version, dir, keys }) => {
      const { mirrors, files } = paths(dir);
      return instaboxTarget({ env, version, mirrors, files, key: providerKey(keys[INSTABOX] as string, env) });
    },
  },
  [BOAT]: {
    systems: BOAT_SYSTEMS,
    make: ({ env, version, dir, keys }) => {
      const { mirrors, files, boat } = paths(dir);
      const key = providerKey(keys[BOAT] as string, env);
      return boatTarget({ env, version, mirrors, files, home: signInHome(boat), key });
    },
  },
  [CELESTO]: {
    systems: CELESTO_SYSTEMS,
    make: ({ env, version, dir, keys, saved }) => {
      const { mirrors, files, celesto } = paths(dir);
      const key = providerKey(keys[CELESTO] as string, env);
      return celestoTarget({ env, version, mirrors, files, folder: celesto, key, saved });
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
