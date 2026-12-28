import { existsSync, readdirSync, readFileSync } from "node:fs";
import { PS } from "./system.ts";

/*
 * The programs of one Towerline folder: its agent, the runs that it started, and what those started. Each of Towerline's own is told
 * its folder by its environment (`TOWERLINE_HOME`), which the system says of its user's programs.
 */

/** One program, as the system says it: which one started it, and whether it was given this folder. */
export interface Program {
  pid: number;
  parent: number;
  isIts: boolean;
}

/** Linux says each program's environment in a folder of files. */
const PROC = "/proc";

/** What Linux says there. `given`: the folder, as an environment has it. */
export function saidByProc(given: string, proc = PROC): Program[] {
  const its = `\0${Buffer.from(given).toString("latin1")}\0`;
  return readdirSync(proc)
    .filter((name) => /^[0-9]+$/.test(name))
    .flatMap((name) => {
      try {
        const isIts = `\0${readFileSync(`${proc}/${name}/environ`, "latin1")}\0`.includes(its);
        // Its own name is in brackets, and may have any other in it.
        const [, , parent] = (readFileSync(`${proc}/${name}/stat`, "latin1").split(")").at(-1) as string).split(" ");
        return [{ pid: Number(name), parent: Number(parent), isIts }];
      } catch {
        // Another user's, or gone meanwhile.
        return [];
      }
    });
}

/**
 * What a Mac's `ps` says of this user's programs, which has each one's environment after its command. Throws when it says nothing:
 * that isn't that none runs.
 */
export function saidByPs(given: string, ps: readonly string[] = [PS, "-Exww", "-o", "pid=,ppid=,command="]): Program[] {
  const all = Bun.spawnSync([...ps], { env: {}, stderr: "ignore" });
  if (all.exitCode !== 0) throw new Error("`ps` doesn't say which programs run there");
  return all.stdout
    .toString()
    .split("\n")
    .flatMap((line) => {
      const [, pid, parent, rest] = /^\s*([0-9]+)\s+([0-9]+)\s(.*)$/.exec(line) ?? [];
      if (pid === undefined) return [];
      return [{ pid: Number(pid), parent: Number(parent), isIts: `${rest} `.includes(` ${given} `) }];
    });
}

/**
 * The programs of the folder `dir` that run now: those that were given it, and all that those started, as a Mac doesn't say the
 * environment of the system's own (its `git`, its `sh`). Neither this one nor what it descends from.
 */
export function programsOf(dir: string): number[] {
  const given = `TOWERLINE_HOME=${dir}`;
  const all = existsSync(`${PROC}/self/environ`) ? saidByProc(given) : saidByPs(given);
  const parents = new Map(all.map(({ pid, parent }) => [pid, parent]));
  const above = (pid: number): number[] => {
    const its: number[] = [];
    for (let at = parents.get(pid); at !== undefined && at > 1 && !its.includes(at); at = parents.get(at)) its.push(at);
    return its;
  };
  const own = new Set([process.pid, ...above(process.pid)]);
  const its = new Set(all.filter(({ pid, isIts }) => isIts && !own.has(pid)).map(({ pid }) => pid));
  return all.map(({ pid }) => pid).filter((pid) => its.has(pid) || above(pid).some((at) => its.has(at)));
}

/** How long they have to be gone: a program that waits for a disk that doesn't answer is only ended after that. */
const GONE_MS = 10_000;

/**
 * Ends all of them, at once, and resolves when none is left: one that is ended may just have started another, as a run that finds
 * no agent does. Throws when some stay.
 */
export async function endPrograms(dir: string, ms = GONE_MS): Promise<void> {
  // One that is just being started isn't said for a moment.
  for (let [none, until] = [0, performance.now() + ms]; none < 2; await Bun.sleep(20)) {
    const left = programsOf(dir);
    none = left.length === 0 ? none + 1 : 0;
    for (const pid of left) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // It ended meanwhile.
      }
    }
    if (left.length > 0 && performance.now() > until)
      throw new Error(`${left.length} of its programs can't be ended (process ${left.join(", ")})`);
  }
}
