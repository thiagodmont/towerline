import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ownFiles, type Paths } from "./paths.ts";
import { shippedPath } from "./shipped.ts";
import type { System } from "./system.ts";

/** The program that starts the agent for launchd (launcher/launcher.c), as it is shipped. */
export const LAUNCHER = "towerline-launcher";

/** What one that this Towerline can use says to `--check`: another answer has it replaced. */
const KNOWN = "towerline-launcher 1";

/** Where the launcher that comes with this towerline is: `TOWERLINE_LAUNCHER`, else where it is shipped; if it is there. */
export function launcherPath(sys: Pick<System, "env" | "self">): string | undefined {
  const said = sys.env.TOWERLINE_LAUNCHER;
  if (said) return existsSync(said) ? said : undefined;
  return shippedPath(sys.self, LAUNCHER, "launcher");
}

/**
 * The launcher in Towerline's folder, put there if it isn't: where it is, or nothing when this towerline came without
 * one that runs. One that works is kept as it is, whatever this version ships: macOS asks the user about Documents once
 * for each different file (docs/plan/agent.md › The local agent). It is named `towerline`, which is how macOS names it
 * as it asks.
 */
export async function keepLauncher(sys: Pick<System, "env" | "self" | "exec">, p: Paths): Promise<string | undefined> {
  const its = p.launcher;
  ownFiles([its]);
  if (existsSync(its) && (await works(sys, its))) return its;
  const shipped = launcherPath(sys);
  if (shipped === undefined) return undefined;
  mkdirSync(dirname(its), { recursive: true, mode: 0o700 });
  const next = `${its}.${process.pid}.tmp`;
  try {
    // Written, not copied: a copy of a downloaded file keeps the mark that has macOS refuse to run it.
    writeFileSync(next, readFileSync(shipped), { mode: 0o700 });
    chmodSync(next, 0o700);
    if (!(await works(sys, next))) return undefined;
    renameSync(next, its);
  } finally {
    rmSync(next, { force: true });
  }
  return its;
}

/** Takes the launcher out, with its folder. */
export function removeLauncher(p: Paths): void {
  rmSync(dirname(p.launcher), { recursive: true, force: true });
}

async function works(sys: Pick<System, "exec">, path: string): Promise<boolean> {
  try {
    const { code, out } = await sys.exec([path, "--check"]);
    return code === 0 && out.trim() === KNOWN;
  } catch {
    // Not one this machine can run.
    return false;
  }
}
