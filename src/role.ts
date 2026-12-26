/**
 * What a machine is to Towerline (docs/plan/agent.md › Router and runner): a router decides where each job goes, a
 * runner runs some of them. Its settings say it, not an election: its slots say whether it runs jobs, and `router`
 * whose.
 */
export interface Role {
  router: boolean;
  runner: boolean;
}

/** The role of a machine with these slots, and the router it runs jobs for, when it has one. */
export function roleOf(slots: number, router?: string): Role {
  return { router: router === undefined, runner: slots > 0 };
}

/** A role in words. */
export function roleText({ router, runner }: Role): string {
  if (!router) return "runner: it runs jobs for its router, and those asked for here";
  return runner
    ? "router and runner: it decides where jobs go, and runs some itself"
    : "router only: it decides where jobs go, and runs none itself";
}

/** Why a machine with no slots takes no job. */
export const NO_SLOTS =
  "this machine runs no jobs itself: it has 0 slots (`towerline config set slots 1` gives it one)";
