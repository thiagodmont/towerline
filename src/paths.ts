import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** The longest path a Unix socket can have, in bytes, on macOS (104 with its final zero) and Linux (108). */
const SOCKET_PATH_MAX = 103;

/**
 * Towerline's own folder, as an absolute path: its state, its socket and the agent's log. `TOWERLINE_HOME` puts it
 * elsewhere (a relative one from the current folder, so launchd, which starts in `/`, gets the same one); otherwise
 * it is `~/Library/Application Support/towerline` on macOS and `$XDG_STATE_HOME/towerline` elsewhere
 * (docs/plan/agent.md › The local agent).
 */
export function folder(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: string = process.platform,
  home: string = homedir(),
): string {
  if (env.TOWERLINE_HOME) return resolve(env.TOWERLINE_HOME);
  if (platform === "darwin") return join(home, "Library", "Application Support", "towerline");
  return resolve(env.XDG_STATE_HOME || join(home, ".local", "state"), "towerline");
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
  /** The process id of the agent that runs, for when it doesn't answer. */
  pid: string;
  /** What launchd starts, and starts the agent: the same file from version to version (`keepLauncher`). */
  launcher: string;
  /** What the agent says, when it was started on demand or by launchd. */
  log: string;
  /** This machine's settings (`config.json`). */
  config: string;
  /** The jobs' logs, one file each (`towerline run --log`). */
  logs: string;
  /** The files the jobs' steps kept, a folder each (`Pack`). */
  files: string;
  /** The menu bar helper that runs: its pid and version (`towerline menu`). */
  menubar: string;
  /** What the menu bar helper says. */
  menubarLog: string;
  /** Held by the one menu bar helper that runs. */
  menubarLock: string;
  /** The checkouts the background runs of `run --detach` run their commands in, by project. */
  checkouts: string;
  /** The repositories cloud targets send a job's commit from (`instabox`), each fetched from its remote, by URL. */
  mirrors: string;
  /** The homes `boat` runs in when the agent has its key: its sign-in, apart from the user's own (`signInHome`). */
  boat: string;
  /** The providers' keys that are saved here, or which there are when a Mac's Keychain has them (`SavedKeys`). */
  keys: string;
  /** The computers asked of Celesto that aren't gone yet, a file each: what says whose each is (`src/made.ts`). */
  celesto: string;
  /** What the background runs of `run --detach` say. */
  detachedLog: string;
  /** The background runs of the project's jobs that go on: each holds a lock there (`holdOf`). */
  going: string;
  /** What tells the state from a backup of it put back (`KeptIn.mark`). */
  mark: string;
  /** The heads the agent saw of the watched branches (`watch:`). */
  watched: string;
  /** A router's certificate, with its private key (`listen`). */
  certificate: string;
  /** The machines a router knows, each key only as a hash. */
  machines: string;
  /** The folders of the jobs a runner runs for its router, one each, for as long as it runs. */
  runs: string;
  /** The same for its router's standby: jobs of its own, whose ids are that one's. */
  standbyRuns: string;
  /** The jobs that run in a container, a folder each, and the images downloaded for them (`contain`). */
  containers: string;
  /** Towerline's program for Linux, on a Mac: what a job's container runs. */
  linux: string;
  /** On a runner that upgrades itself: a release as it is downloaded, and the program it replaced (`Upgrader`). */
  upgrades: string;
  /** On a router: its clones of what its runners push (`Pushes`). */
  pushed: string;
  /** What a runner keeps of its router: its address, its certificate and this machine's key there. */
  router: string;
  /** On a router: its home network, as it knows it again (`home.ts`). */
  home: string;
  /** What makes its agent a standby: the router it stands in for (`src/standby.ts`). */
  standby: string;
  /** On a router that has a standby: where the starter of that one is, and its key (`readStarter`). */
  starter: string;
  /** On a router: which of its machines hosts its standby (`Hosted`). */
  host: string;
  /** On a machine that hosts its router's standby: all of it (`Hosting`). */
  hosting: string;
  /** On a router: the repositories that its standby was told of (`readTold`). */
  told: string;
  /** On a router: which jobs its standby ran the last time that this machine was away (`readBack`). */
  back: string;
  /** On a router: what of its standby is on Cloudflare (`readMade`). */
  cloudflare: string;
  /** Held by the one that changes that. */
  cloudflareLock: string;
  /** Git's settings on a standby, in place of a user's: how it signs in to the repositories' host. */
  gitconfig: string;
}

export function paths(dir: string): Paths {
  return {
    dir,
    socket: join(dir, "agent.sock"),
    state: join(dir, "state.db"),
    lock: join(dir, "agent.lock"),
    pid: join(dir, "agent.pid"),
    launcher: join(dir, "service", "towerline"),
    log: join(dir, "agent.log"),
    config: join(dir, "config.json"),
    logs: join(dir, "logs"),
    files: join(dir, "files"),
    menubar: join(dir, "menubar.json"),
    menubarLog: join(dir, "menubar.log"),
    menubarLock: join(dir, "menubar.lock"),
    checkouts: join(dir, "checkouts"),
    mirrors: join(dir, "mirrors"),
    boat: join(dir, "boat"),
    keys: join(dir, "keys.json"),
    celesto: join(dir, "celesto"),
    detachedLog: join(dir, "detached.log"),
    going: join(dir, "going"),
    mark: join(dir, "state.mark"),
    watched: join(dir, "watched.json"),
    certificate: join(dir, "certificate.pem"),
    machines: join(dir, "machines.json"),
    runs: join(dir, "runs"),
    standbyRuns: join(dir, "standby-runs"),
    containers: join(dir, "containers"),
    linux: join(dir, "linux"),
    upgrades: join(dir, "upgrades"),
    pushed: join(dir, "pushed"),
    router: join(dir, "router.json"),
    home: join(dir, "home.json"),
    standby: join(dir, "standby.json"),
    starter: join(dir, "starter.json"),
    host: join(dir, "host.json"),
    hosting: join(dir, "hosting"),
    told: join(dir, "told.json"),
    back: join(dir, "back.json"),
    cloudflare: join(dir, "cloudflare.json"),
    cloudflareLock: join(dir, "cloudflare.lock"),
    gitconfig: join(dir, "gitconfig"),
  };
}

/** A file's or folder's number on its disk: a crash or a move keeps it, and a copy has another. */
export const inodeOf = (path: string): string => String(statSync(path, { bigint: true }).ino);

/** Why a socket can't be at `path`, or nothing when it can. */
export function socketTooLong(path: string): string | undefined {
  const bytes = Buffer.byteLength(path);
  if (bytes <= SOCKET_PATH_MAX) return undefined;
  return `the agent's socket path is ${bytes} bytes, past the ${SOCKET_PATH_MAX} a socket allows: \`${path}\` (set TOWERLINE_HOME to a shorter folder)`;
}

/**
 * Makes Towerline's folder, or checks the one there: the socket's permissions guard the queue only in a folder that
 * is its user's alone. One of another user's is refused, and so is one that others can write to (what is in it can't
 * be trusted: a file could be another's, or a link elsewhere); one that others can only read is closed to them. The
 * files the agent opens there must be the user's own, and not links.
 */
export function ownFolder(p: Paths): void {
  mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  const { uid, mode } = statSync(p.dir);
  const me = process.getuid?.();
  if (uid !== me) throw new Error(`\`${p.dir}\` belongs to another user: Towerline's folder must be yours`);
  if ((mode & 0o022) !== 0) {
    throw new Error(
      `\`${p.dir}\` can be written by other users, so what is in it can't be trusted: check its files, then \`chmod 700\` it`,
    );
  }
  if ((mode & 0o077) !== 0) chmodSync(p.dir, 0o700);
  ownFiles([p.state, `${p.state}-wal`, `${p.state}-shm`, p.lock, p.pid, p.log, p.config, p.mark, p.watched]);
  ownFiles([p.certificate, p.machines, p.router, p.cloudflareLock]);
}

/** Checks that each of `files` there is a file of the user's, and not a link: it may be opened. */
export function ownFiles(files: readonly string[]): void {
  const me = process.getuid?.();
  for (const file of files) {
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (st !== undefined && (!st.isFile() || st.uid !== me)) {
      throw new Error(`\`${file}\` isn't a file of yours (a link, or another user's): remove it`);
    }
  }
}

/**
 * Opens the agent's log (or another of its folder's, `path`) to append to, in a folder `ownFolder` checked: not
 * through a link, and only when it is a file of the user's. Says the file descriptor.
 */
export function openLog(p: Paths, path: string = p.log): number {
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  const st = fstatSync(fd);
  if (!st.isFile() || st.uid !== process.getuid?.()) {
    closeSync(fd);
    throw new Error(`\`${path}\` isn't a file of yours: remove it`);
  }
  return fd;
}
