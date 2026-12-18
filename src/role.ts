/**
 * What a machine is to Towerline (docs/PLAN.md › Router and runner): a router decides where each job goes, a runner runs
 * some of them. Its settings say it, not an election: its slots say whether it runs jobs.
 */
export interface Role {
  router: boolean;
  runner: boolean;
}

/** The role of a machine with these slots. Every agent routes its own queue. */
export function roleOf(slots: number): Role {
  return { router: true, runner: slots > 0 };
}

/** A role in words. */
export function roleText({ runner }: Role): string {
  return runner
    ? "router and runner: it decides where jobs go, and runs some itself"
    : "router only: it decides where jobs go, and runs none itself";
}

/** Why a machine with no slots takes no job. */
export const NO_SLOTS =
  "this machine runs no jobs itself: it has 0 slots (`towerline config set slots 1` gives it one)";
