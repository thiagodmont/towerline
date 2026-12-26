import { lastLine, type Ran, startCommand } from "./watch.ts";

/*
 * A job run again from the dashboard (docs/plan/commits.md › Running a job again): by `towerline rerun`, started as a
 * watched branch's run is, so that it does and refuses what the command does, in the same words.
 */

export interface AgainOptions {
  /** How to start Towerline again. */
  self: readonly string[];
  /** Towerline's folder. */
  dir: string;
  /** The agent's environment, without the providers' keys: it is not a terminal's. */
  env: Readonly<Record<string, string | undefined>>;
  start?: (command: readonly string[], cwd: string, env: AgainOptions["env"]) => Promise<Ran>;
}

/** Runs a job again by its id, or throws why it can't. Asked twice at once, it is run once. */
export function runsAgain({ self, dir, env, start = startCommand }: AgainOptions): (id: string) => Promise<void> {
  const going = new Map<string, Promise<void>>();
  const run = async (id: string) => {
    const { code, err } = await start([...self, "rerun", id], dir, { ...env, TOWERLINE_HOME: dir });
    if (code === 0) return;
    throw new Error(lastLine(err).replace(/^towerline \w+: /, "") || `\`towerline rerun ${id}\` ended with ${code}`);
  };
  return (id) => {
    const its = going.get(id) ?? run(id).finally(() => going.delete(id));
    going.set(id, its);
    return its;
  };
}
