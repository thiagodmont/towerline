import { spawn } from "node:child_process";
import { closeSync, existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Io } from "./cli.ts";
import { agentEnv } from "./client.ts";
import { folder, openLog, ownFolder, type Paths, paths } from "./paths.ts";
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
  const [program, main] = sys.self as [string, string?];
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

/** The helper that runs, as `towerline menu` left it: its pid and Towerline version. */
interface Shown {
  pid: number;
  version: string;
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
  /** How long a replaced helper has to go. */
  waitMs: number;
  /** How long a new helper has to find it is the only one, before it is taken to be. */
  settleMs: number;
}

/**
 * `towerline menu`: puts Towerline's icon in the macOS menu bar (or `--stop`s it). One helper per Towerline folder:
 * one already there is left, or replaced when it is another version's.
 */
export async function menu(
  args: readonly string[],
  io: Io,
  sys: System,
  {
    start = spawnHelper,
    kill = (pid) => process.kill(pid, "SIGTERM"),
    waitMs = 3000,
    settleMs = 500,
  }: Partial<MenuOptions> = {},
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
    if (running !== undefined) {
      io.err(`towerline menu: replacing the icon of Towerline ${running.version}\n`);
      kill(running.pid);
      // Gone first: while it holds the folder's lock, the new one would leave at once.
      if (!(await until(async () => !(await isHelper(running.pid, sys)), waitMs))) {
        io.err(`towerline menu: the icon of Towerline ${running.version} didn't go (pid ${running.pid})\n`);
        return 1;
      }
    }
    const pid = await start(helper, ["--folder", dir, "--", ...sys.self], agentEnv(dir, sys.env), p);
    // A helper that finds another drawing for this folder (another `towerline menu` at the same time) leaves at once.
    await Bun.sleep(settleMs);
    if (!(await isHelper(pid, sys))) {
      // Another `towerline menu` put one there meanwhile: that is what was asked.
      if ((await shownNow(p, sys)) !== undefined) {
        io.err("towerline menu: the icon is in the menu bar already\n");
        return 0;
      }
      io.err(`towerline menu: the icon didn't stay in the menu bar: see \`${p.menubarLog}\`\n`);
      return 1;
    }
    writeFileSync(p.menubar, `${JSON.stringify({ pid, version: VERSION } satisfies Shown)}\n`, { mode: 0o600 });
    io.err("towerline menu: the icon is in the menu bar (its menu quits it)\n");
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
  return (await isHelper(shown.pid, sys)) ? shown : undefined;
}

/** Whether `pid` is a helper's now (not another process's since, a pid being used again). */
async function isHelper(pid: number, sys: System): Promise<boolean> {
  const { code, out } = await sys.exec(["/bin/ps", "-p", String(pid), "-o", "comm="]);
  return code === 0 && out.trim().endsWith(HELPER);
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
