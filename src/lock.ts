import { Database } from "bun:sqlite";

/**
 * Takes a lock: an exclusive SQLite lock on a file of its own, held until it is closed and freed by the system when the process
 * ends, however it ends. Nothing when another has it, also in this process; any other failure (a lock file that isn't one) is
 * thrown, so it isn't mistaken for one that is held. `whose`: as the failure names it, and `rest`: when it may be removed.
 */
export function takeLock(path: string, ms: number, whose: string, rest: string): Database | undefined {
  const db = new Database(path, { create: true });
  try {
    db.run(`pragma busy_timeout = ${ms}`);
    db.run("pragma locking_mode = exclusive");
    db.run("begin exclusive");
    return db;
  } catch (error) {
    db.close();
    if ((error as { code?: unknown }).code === "SQLITE_BUSY") return undefined;
    throw new Error(`can't take ${whose} lock \`${path}\` (remove it if ${rest}): ${(error as Error).message}`);
  }
}
