import { spawn } from "node:child_process";
import { closeSync, existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Io } from "./cli.ts";
import { agentEnv } from "./client.ts";
import { folder, openLog, ownFiles, ownFolder, type Paths, paths } from "./paths.ts";
import type { System } from "./system.ts";
import { VERSION } from "./version.ts";

/** The menu bar helper's program (menubar/): it draws `towerline ls --json` (docs/PLAN.md › The menu bar). */
export const HELPER = "towerline-menubar";

/**
 * Where this towerline's menu bar helper is: `TOWERLINE_MENUBAR`; else beside the binary (an archive's), or in its
 * Homebrew keg's `libexec` (the formula's); from the source, `menubar/.build` (`menubar/build.sh`). Nothing when it
 * isn't there.
 */
export function helperPath(
  sys: Pick<System, "env" | "self">,
  exists: (path: string) => boolean = existsSync,
  real: (path: string) => string = realpathSync,
): string | undefined {
  if (sys.env.TOWERLINE_MENUBAR) return sys.env.TOWERLINE_MENUBAR;
  const program = sys.self[0] as string;
  const main = sys.self.length > 1 ? sys.self.at(-1) : undefined;
  let places: string[];
  if (main === undefined) {
    let bin: string;
    try {
      // The keg's own folder, not the link's (`opt`, `bin`) that led to it.
      bin = dirname(real(program));
    } catch {
      return undefined;
    }
    places = [join(bin, HELPER), join(bin, "..", "libexec", HELPER)];
  } else places = [join(dirname(main), "..", "menubar", ".build", HELPER)];
  return places.find((place) => exists(place));
}

/**
 * The helper that draws, as it says in `menubar.json` once it holds the folder's lock: its pid, the version of the
 * Towerline that started it, and its program.
 */
interface Shown {
  pid: number;
  version: string;
  path?: string;
}

/** Starts the helper, detached: says its pid. */
export type StartHelper = (
  helper: string,
  args: readonly string[],
  env: Record<string, string>,
  p: Paths,
) => Promise<number>;

export interface MenuOptions {
  start: StartHelper;
  kill: (pid: number) => void;
  /** How long a new helper has to say it draws (one macOS checks on its first start takes a few seconds). */
  waitMs: number;
}

/**
 * `towerline menu`: puts Towerline's icon in the macOS menu bar (or `--stop`s it). One helper per Towerline folder:
 * one already there is left, or replaced when it is another version's.
 */
export async function menu(
  args: readonly string[],
  io: Io,
  sys: System,
  { start = spawnHelper, kill = stopProcess, waitMs = 10_000 }: Partial<MenuOptions> = {},
): Promise<number> {
  const stop = args[0] === "--stop";
  if (args.length > (stop ? 1 : 0)) {
    io.err("towerline menu: usage: towerline menu [--stop]\n");
    return 2;
  }
  if (sys.platform !== "darwin") {
    io.err("towerline menu: the menu bar icon is macOS only\n");
    return 1;
  }
  const dir = folder(sys.env, sys.platform, sys.home);
  const p = paths(dir);
  try {
    ownFolder(p);
    ownFiles([p.menubar, p.menubarLog, p.menubarLock]);
    const running = await shownNow(p, sys);
    if (stop) {
      if (running === undefined) io.err("towerline menu: no icon is in the menu bar\n");
      else {
        kill(running.pid);
        io.err("towerline menu: the icon is out of the menu bar\n");
      }
      rmSync(p.menubar, { force: true });
      return 0;
    }
    if (running?.version === VERSION) {
      io.err("towerline menu: the icon is in the menu bar already\n");
      return 0;
    }
    const helper = helperPath(sys);
    if (helper === undefined) {
      io.err(`towerline menu: this towerline has no menu bar helper (\`${HELPER}\` beside it, or TOWERLINE_MENUBAR)\n`);
      return 1;
    }
    if (running !== undefined) io.err(`towerline menu: replacing the icon of Towerline ${running.version}\n`);
    // The new one stops the one it replaces once it runs (`--replacing`), then takes the folder's lock: one that
    // doesn't start, or not yet, leaves the old one drawing.
    const pid = await start(
      helper,
      [
        "--folder",
        dir,
        "--version",
        VERSION,
        ...(running === undefined ? [] : ["--replacing", String(running.pid)]),
        "--",
        ...sys.self,
      ],
      // With the helper chosen by hand, if one was: its `towerline menu`, after an upgrade, starts that one.
      {
        ...agentEnv(dir, sys.env),
        ...(sys.env.TOWERLINE_MENUBAR ? { TOWERLINE_MENUBAR: sys.env.TOWERLINE_MENUBAR } : {}),
      },
      p,
    );
    // The helper that gets the folder's lock says so in `menubar.json`: this one, or one another `towerline menu`
    // started at the same time (then this one leaves at once).
    let drawing: Shown | undefined;
    await until(async () => {
      drawing = await shownNow(p, sys);
      return drawing?.version === VERSION;
    }, waitMs);
    if (drawing?.version !== VERSION) {
      io.err(
        `towerline menu: the icon didn't come to the menu bar${
          running === undefined ? "" : ` (if it didn't start, the icon of Towerline ${running.version} still draws)`
        }: see \`${p.menubarLog}\`\n`,
      );
      return 1;
    }
    io.err(
      drawing.pid === pid
        ? "towerline menu: the icon is in the menu bar (its menu quits it)\n"
        : "towerline menu: the icon is in the menu bar already\n",
    );
    return 0;
  } catch (error) {
    io.err(`towerline menu: ${(error as Error).message}\n`);
    return 1;
  }
}

/** The helper `towerline menu` started, when it runs still: its pid is a helper's (not another process's since). */
async function shownNow(p: Paths, sys: System): Promise<Shown | undefined> {
  let shown: Shown;
  try {
    shown = JSON.parse(readFileSync(p.menubar, "utf8")) as Shown;
  } catch {
    return undefined;
  }
  if (!Number.isInteger(shown.pid) || typeof shown.version !== "string") return undefined;
  return (await isHelper(shown, sys)) ? shown : undefined;
}

/** Whether the helper's pid is its program's now (not another process's since, a pid being used again). */
async function isHelper({ pid, path }: Shown, sys: System): Promise<boolean> {
  const { code, out } = await sys.exec(["/bin/ps", "-p", String(pid), "-o", "comm="]);
  return code === 0 && out.trim().endsWith(typeof path === "string" ? basename(path) : HELPER);
}

/** Asks a process to stop; one gone already is stopped. */
function stopProcess(pid: number): void {
  try {
    process.kill(pid, "SIGTERM");
  } catch (error) {
    if ((error as { code?: unknown }).code !== "ESRCH") throw error;
  }
}

/** Whether `check` comes true within `ms`, asked every 50 ms. */
async function until(check: () => Promise<boolean>, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; ; await Bun.sleep(50)) {
    if (await check()) return true;
    if (Date.now() >= end) return false;
  }
}

/**
 * Starts the helper on its own: detached from this process's session and terminal, its output to `menubar.log`, so
 * the terminal that ran `towerline menu` can close. Says its pid; rejects when it couldn't start.
 */
export function spawnHelper(
  helper: string,
  args: readonly string[],
  env: Record<string, string>,
  p: Paths,
): Promise<number> {
  const log = openLog(p, p.menubarLog);
  const child = spawn(helper, [...args], { detached: true, stdio: ["ignore", log, log], env });
  child.unref();
  return new Promise((resolve, reject) => {
    child.once("spawn", () => {
      closeSync(log);
      resolve(child.pid as number);
    });
    child.once("error", (error) => {
      closeSync(log);
      reject(new Error(`couldn't start \`${helper}\`: ${error.message}`));
    });
  });
}
