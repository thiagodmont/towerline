import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { type Files, SETTINGS_FILE } from "./settings.ts";

/** How long a project's folder has to open before it is said not to: the system may be asking the user about it. */
const OPEN_MS = 2000;

/** The program that opens a file for the agent: by its path, as a service's `PATH` may be short. */
const CAT = ["/bin/cat", "/usr/bin/cat"].find((path) => existsSync(path)) ?? "cat";

/** A folder the agent can't open now, with the projects in it whose branches it watches (`AgentInfo.folders`). */
export interface Unopened {
  /** The folder the system asks about (`~/Documents` on macOS), or the project's own. */
  folder: string;
  projects: string[];
  /** Since when it doesn't open (ms since the epoch). */
  since: number;
  /** Why it was refused, as the system says it; nothing while it doesn't answer at all. */
  refused?: string;
}

/** What macOS says of a file the user didn't let a program use. */
const NOT_ALLOWED = "Operation not permitted";

/** What reading a file came to: its text, or why it can't be read. */
type Got = { text: string } | { refused: string };

/** A file being read, in a process of its own. */
interface Reading {
  got: Promise<Got>;
  ended: boolean;
  stop(): void;
}

export interface FoldersOptions {
  say: (line: string) => void;
  /** The program that prints a file, which it is given last (`cat`). */
  cat?: readonly string[];
  /** How long a folder has to open before it is said not to. */
  openMs?: number;
  home?: string;
  platform?: string;
}

/**
 * The watched projects' folders, opened for the agent. macOS asks the user before a program may read what is in
 * Documents, Desktop or Downloads, on another disk or in iCloud, and the program that opens a file there stops until
 * they answer: minutes, or hours with nobody at the Mac. So the agent never opens one itself, or it would answer nobody
 * meanwhile (docs/plan/agent.md › The local agent): a process does, and one that doesn't end is left waiting for its
 * answer while the agent goes on. One at a time for all that is in a folder macOS asks about, so it is asked about
 * once.
 */
export class Folders {
  readonly #say: (line: string) => void;
  readonly #cat: readonly string[];
  readonly #openMs: number;
  readonly #home: string;
  readonly #platform: string;
  /** What is being read, by the folder the system asks about. */
  readonly #readings = new Map<string, Reading>();
  /** The projects whose folder didn't open when last looked at, by their root. */
  readonly #unopened = new Map<string, { project: string; folder: string; since: number; refused?: string }>();
  /** What was said of a folder: once, not on every look. */
  readonly #said = new Map<string, string>();
  #stopped = false;

  constructor({ say, cat = [CAT], openMs = OPEN_MS, home = homedir(), platform = process.platform }: FoldersOptions) {
    this.#say = say;
    this.#cat = cat;
    this.#openMs = openMs;
    this.#home = home;
    this.#platform = platform;
  }

  /** The settings file of the project at `root`, for `readSettings`; nothing while its folder doesn't open, or once stopped. */
  async settings({ project, root }: { project: string; root: string }): Promise<Files | undefined> {
    if (this.#stopped) return undefined;
    const path = join(root, SETTINGS_FILE);
    // That it is there, the system says without asking anyone.
    if (!isFile(path)) {
      this.#unopened.delete(root);
      return only(undefined);
    }
    const folder = askedAbout(root, this.#home, this.#platform);
    const before = this.#readings.get(folder);
    if (before !== undefined && !before.ended) return this.#not(root, { project, folder });
    const reading = this.#read(path);
    this.#readings.set(folder, reading);
    const got = await within(reading.got, this.#openMs);
    // Its reader was stopped with the others: that says nothing of the folder.
    if (this.#stopped) return undefined;
    if (got === undefined) return this.#not(root, { project, folder });
    this.#readings.delete(folder);
    if ("refused" in got) {
      // Another reason than the user's answer is the file's own, not its neighbors'.
      const its = got.refused === NOT_ALLOWED ? folder : root;
      return this.#not(root, { project, folder: its, refused: got.refused });
    }
    this.#unopened.delete(root);
    const others = [...this.#unopened.values()].some((one) => one.folder === folder);
    // What was said of all that is in it, and of this project's own file.
    for (const one of new Set(others ? [root] : [folder, root])) {
      if (this.#said.delete(one)) this.#say(`\`${one}\` opens now`);
    }
    return only(got.text);
  }

  /** The folders that don't open, each with its projects. */
  unopened(): Unopened[] {
    const all = new Map<string, Unopened>();
    for (const { project, folder, since, refused } of this.#unopened.values()) {
      // It opened since: the next look says how that went.
      if (refused === undefined && this.#readings.get(folder)?.ended !== false) continue;
      const key = `${folder}\n${refused ?? ""}`;
      const one = all.get(key) ?? { folder, projects: [], since, ...(refused === undefined ? {} : { refused }) };
      if (!one.projects.includes(project)) one.projects.push(project);
      one.since = Math.min(one.since, since);
      all.set(key, one);
    }
    return [...all.values()];
  }

  /** Leaves no process behind that waits for a folder, and starts no other. */
  stop(): void {
    this.#stopped = true;
    for (const reading of this.#readings.values()) reading.stop();
    this.#readings.clear();
  }

  /** Keeps, and says once, that the project's folder doesn't open. */
  #not(root: string, now: { project: string; folder: string; refused?: string }): undefined {
    const before = this.#unopened.get(root);
    const since = before !== undefined && before.refused === now.refused ? before.since : Date.now();
    this.#unopened.set(root, { ...now, since });
    const text = unopenedText({ ...now, projects: [now.project], since }, this.#platform);
    // By the folder and why: its other projects wait for the same answer.
    const said = now.refused ?? "";
    if (this.#said.get(now.folder) !== said)
      this.#say(`${now.project}: its watched branches aren't looked at: ${text}`);
    this.#said.set(now.folder, said);
    return undefined;
  }

  #read(path: string): Reading {
    const proc = Bun.spawn([...this.#cat, path], {
      // The words of an error, whatever the user's language.
      env: { ...process.env, LC_ALL: "C" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    // One that waits for its answer doesn't keep an agent that stops.
    proc.unref();
    const reading: Reading = {
      ended: false,
      stop: () => proc.kill("SIGKILL"),
      got: Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]).then(
        ([text, err, code]) => {
          reading.ended = true;
          // `cat: /path: Operation not permitted`: only why.
          return code === 0 ? { text } : { refused: err.trim().split(": ").at(-1) || `cat ended with ${code}` };
        },
      ),
    };
    return reading;
  }
}

/** Why a folder doesn't open and what to do, in words. */
export function unopenedText({ folder, refused }: Unopened, platform: string = process.platform): string {
  const allow = "System Settings › Privacy & Security › Files and Folders";
  if (platform !== "darwin") {
    return refused === undefined ? `\`${folder}\` doesn't open: its disk may not answer` : `\`${folder}\`: ${refused}`;
  }
  if (refused === undefined) {
    return `\`${folder}\` doesn't open yet: macOS may be asking whether Towerline may use it. Click Allow, or allow it in ${allow}`;
  }
  if (refused !== NOT_ALLOWED) return `\`${folder}\`: ${refused}`;
  return `macOS doesn't let Towerline use \`${folder}\`: allow it in ${allow}`;
}

/**
 * The folder the system asks the user about, for all that is in it: on macOS, the ones it protects. Elsewhere, the
 * project's own.
 */
export function askedAbout(root: string, home: string, platform: string): string {
  if (platform !== "darwin") return root;
  const asked = ["Documents", "Desktop", "Downloads", join("Library", "Mobile Documents")].map((name) =>
    join(home, name),
  );
  const disk = /^\/Volumes\/[^/]+/.exec(root)?.[0];
  return asked.find((folder) => root === folder || root.startsWith(folder + sep)) ?? disk ?? root;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** A project's files with only its settings in them. */
function only(settings: string | undefined): Files {
  return { list: () => [], read: (file) => (file === SETTINGS_FILE ? settings : undefined) };
}

/** What `promise` comes to within `ms`, or nothing. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
