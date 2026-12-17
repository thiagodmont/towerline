import { BOAT_SYSTEMS, boatTarget } from "./boat.ts";
import { GITHUB_SYSTEMS, GitHubTarget, githubApi } from "./github.ts";
import { INSTABOX_SYSTEMS, instaboxTarget } from "./instabox.ts";
import type { Target } from "./model.ts";
import { paths } from "./paths.ts";
import { BOAT, GITHUB, INSTABOX } from "./routing.ts";

/** What an agent makes its targets for: its environment, its version, and Towerline's folder. */
export interface ForAgent {
  env: Readonly<Record<string, string | undefined>>;
  version: string;
  dir: string;
}

/** A kind of cloud target an agent may have (`TOWERLINE_TARGETS` names it): what it is, before one is made. */
export interface CloudTargetKind {
  /** The systems it runs, as `Target.systems` (a job's `runs-on` goes where its system is run). */
  readonly systems: readonly string[];
  /** One of it, for an agent. */
  make(agent: ForAgent): Target;
}

/**
 * The cloud targets Towerline has, by name: the agent makes its targets from this table, and `towerline jobs` reads their
 * systems here (docs/PLAN.md › Cloud targets).
 */
export const CLOUD_TARGETS: Readonly<Record<string, CloudTargetKind>> = Object.freeze({
  [GITHUB]: {
    systems: GITHUB_SYSTEMS,
    make: ({ env, version }) => new GitHubTarget({ api: githubApi({ ...env }), version }),
  },
  [INSTABOX]: {
    systems: INSTABOX_SYSTEMS,
    make: ({ env, version, dir }) => instaboxTarget({ env, version, mirrors: paths(dir).mirrors }),
  },
  [BOAT]: {
    systems: BOAT_SYSTEMS,
    make: ({ env, version, dir }) => boatTarget({ env, version, mirrors: paths(dir).mirrors }),
  },
});

/** The kind of cloud target a name is, or nothing when Towerline has none of that name. */
export function cloudTargetKind(
  name: string,
  kinds: Readonly<Record<string, CloudTargetKind>> = CLOUD_TARGETS,
): CloudTargetKind | undefined {
  return Object.hasOwn(kinds, name) ? kinds[name] : undefined;
}
