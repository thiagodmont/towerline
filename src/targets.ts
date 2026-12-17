import { GITHUB_SYSTEMS, GitHubTarget, githubApi } from "./github.ts";
import type { Target } from "./model.ts";
import { GITHUB } from "./routing.ts";

/** A kind of cloud target an agent may have (`TOWERLINE_TARGETS` names it): what it is, before one is made. */
export interface CloudTargetKind {
  /** The systems it runs, as `Target.systems` (a job's `runs-on` goes where its system is run). */
  readonly systems: readonly string[];
  /** One of it, for an agent with this environment and version. */
  make(env: Readonly<Record<string, string | undefined>>, version: string): Target;
}

/**
 * The cloud targets Towerline has, by name: the agent makes its targets from this table, and `towerline jobs` reads their
 * systems here (docs/PLAN.md › Cloud targets).
 */
export const CLOUD_TARGETS: Readonly<Record<string, CloudTargetKind>> = Object.freeze({
  [GITHUB]: {
    systems: GITHUB_SYSTEMS,
    make: (env, version) => new GitHubTarget({ api: githubApi({ ...env }), version }),
  },
});

/** The kind of cloud target a name is, or nothing when Towerline has none of that name. */
export function cloudTargetKind(
  name: string,
  kinds: Readonly<Record<string, CloudTargetKind>> = CLOUD_TARGETS,
): CloudTargetKind | undefined {
  return Object.hasOwn(kinds, name) ? kinds[name] : undefined;
}
