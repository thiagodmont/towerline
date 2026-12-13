import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** The longest path a Unix socket can have, in bytes, on macOS (104 with its final zero) and Linux (108). */
const SOCKET_PATH_MAX = 103;

/**
 * Towerline's own folder, as an absolute path: its state, its socket and the agent's log. `TOWERLINE_HOME` puts it
 * elsewhere (a relative one from the current folder, so launchd, which starts in `/`, gets the same one); otherwise
 * it is `~/Library/Application Support/towerline` on macOS and `$XDG_STATE_HOME/towerline` elsewhere
 * (docs/PLAN.md › The local agent).
 */
export function folder(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: string = process.platform,
  home: string = homedir(),
): string {
  if (env.TOWERLINE_HOME) return resolve(env.TOWERLINE_HOME);
  if (platform === "darwin") return join(home, "Library", "Application Support", "towerline");
  return join(env.XDG_STATE_HOME || join(home, ".local", "state"), "towerline");
}

/** The files in Towerline's folder. */
export interface Paths {
  dir: string;
  /** Where the agent serves the queue. */
  socket: string;
  /** The queue's state (SQLite). */
  state: string;
  /** Held by the one agent that runs. */
  lock: string;
  /** What the agent says, when it was started on demand or by launchd. */
  log: string;
}

export function paths(dir: string): Paths {
  return {
    dir,
    socket: join(dir, "agent.sock"),
    state: join(dir, "state.db"),
    lock: join(dir, "agent.lock"),
    log: join(dir, "agent.log"),
  };
}

/** Why a socket can't be at `path`, or nothing when it can. */
export function socketTooLong(path: string): string | undefined {
  const bytes = Buffer.byteLength(path);
  if (bytes <= SOCKET_PATH_MAX) return undefined;
  return `the agent's socket path is ${bytes} bytes, past the ${SOCKET_PATH_MAX} a socket allows: \`${path}\` (set TOWERLINE_HOME to a shorter folder)`;
}
