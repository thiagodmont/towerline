import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { askedAbout, Folders, unopenedText } from "../src/folders.ts";
import { SETTINGS_FILE } from "../src/settings.ts";
import { gated } from "./gate.ts";

let dir: string;
let home: string;
let folders: Folders | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-folders-"));
  home = join(dir, "home");
});
afterEach(() => {
  folders?.stop();
  folders = undefined;
  rmSync(dir, { recursive: true, force: true });
});

/** A project at `path`, in the user's home, with these settings. */
function project(path: string, settings?: string): { project: string; root: string } {
  const root = join(home, path);
  const file = join(root, SETTINGS_FILE);
  mkdirSync(dirname(file), { recursive: true });
  if (settings !== undefined) writeFileSync(file, settings);
  return { project: path.split("/").at(-1) as string, root };
}

function opened(cat?: readonly string[], openMs = 100) {
  const said: string[] = [];
  folders = new Folders({
    say: (line) => said.push(line),
    ...(cat === undefined ? {} : { cat }),
    openMs,
    home,
    platform: "darwin",
  });
  return { folders, said };
}

describe("a watched project's folder", () => {
  it("is read by a process of its own, which prints the settings", async () => {
    const { folders, said } = opened(undefined, 5000);
    const files = await folders.settings(project("web", "watch:\n  main: é\n"));
    expect(files?.read(SETTINGS_FILE)).toBe("watch:\n  main: é\n");
    expect(files?.read("another")).toBeUndefined();
    expect(files?.list(".towerline")).toEqual([]);
    expect(folders.unopened()).toEqual([]);
    expect(said).toEqual([]);
  });

  it("has no settings without their file, and isn't opened to know", async () => {
    const { folders } = opened([join(dir, "nothing-runs-this")]);
    const files = await folders.settings(project("web"));
    expect(files?.read(SETTINGS_FILE)).toBeUndefined();
    expect((await folders.settings({ project: "gone", root: join(dir, "gone") }))?.read(SETTINGS_FILE)).toBeUndefined();
  });

  it("that doesn't open isn't waited for, and is asked for once for all in it, until it opens", async () => {
    const gate = await gated(dir, "Documents");
    const { folders, said } = opened(gate.cat);
    const [web, api, other] = [
      project("Documents/web", "a"),
      project("Documents/x/api", "b"),
      project("code/other", "c"),
    ];
    const before = Date.now();
    expect(await folders.settings(web)).toBeUndefined();
    expect(await folders.settings(api)).toBeUndefined();
    // One elsewhere is read meanwhile.
    expect((await folders.settings(other))?.read(SETTINGS_FILE)).toBe("c");
    const folder = join(home, "Documents");
    const [held, ...more] = folders.unopened();
    expect(more).toEqual([]);
    expect(held).toMatchObject({ folder, projects: ["web", "api"] });
    expect(held).not.toHaveProperty("refused");
    expect(held?.since).toBeGreaterThanOrEqual(before);
    // The next look neither starts another process for it nor says it again.
    expect(await folders.settings(web)).toBeUndefined();
    expect(gate.started().filter((path) => path.includes("Documents"))).toHaveLength(1);
    expect(folders.unopened()[0]?.since).toBe(held?.since);
    expect(said).toEqual([
      `web: its watched branches aren't looked at: \`${folder}\` doesn't open yet: macOS may be asking whether Towerline may use it. Click Allow, or allow it in System Settings › Privacy & Security › Files and Folders`,
    ]);

    await gate.open();
    for (let i = 0; i < 200 && folders.unopened().length > 0; i++) await Bun.sleep(10);
    // Said open by the agent as soon as it is, and by the log once all in it were looked at.
    expect(folders.unopened()).toEqual([]);
    expect((await folders.settings(web))?.read(SETTINGS_FILE)).toBe("a");
    expect((await folders.settings(api))?.read(SETTINGS_FILE)).toBe("b");
    expect(said.slice(1)).toEqual([`\`${folder}\` opens now`]);
  });

  it("the user didn't allow is said once, for all in it, and what to do", async () => {
    const no = join(dir, "no.sh");
    writeFileSync(no, 'echo "cat: $1: Operation not permitted" >&2; exit 1\n');
    const { folders, said } = opened(["/bin/sh", no], 5000);
    const [web, api] = [project("Documents/web", "a"), project("Documents/api", "b")];
    for (const one of [web, api, web, api]) expect(await folders.settings(one)).toBeUndefined();
    const folder = join(home, "Documents");
    expect(folders.unopened()).toMatchObject([
      { folder, projects: ["web", "api"], refused: "Operation not permitted" },
    ]);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(`macOS doesn't let Towerline use \`${folder}\`: allow it in System Settings`);
    // Its settings deleted, or the project: nothing to open any more.
    rmSync(web.root, { recursive: true });
    await folders.settings(web);
    expect(folders.unopened()).toMatchObject([{ projects: ["api"] }]);
  });

  it("with a file that can't be read is that project's own trouble, not its neighbors'", async () => {
    const some = join(dir, "some.sh");
    writeFileSync(
      some,
      `case "$1" in *web*) [ -e '${dir}/right' ] || { echo "cat: $1: Permission denied" >&2; exit 1; };; esac; exec cat "$1"\n`,
    );
    const { folders, said } = opened(["/bin/sh", some], 5000);
    const [web, api] = [project("Documents/web", "a"), project("Documents/api", "b")];
    for (let look = 0; look < 2; look++) {
      expect(await folders.settings(web)).toBeUndefined();
      expect((await folders.settings(api))?.read(SETTINGS_FILE)).toBe("b");
    }
    expect(folders.unopened()).toMatchObject([{ folder: web.root, projects: ["web"], refused: "Permission denied" }]);
    const why = `web: its watched branches aren't looked at: \`${web.root}\`: Permission denied`;
    expect(said).toEqual([why]);
    // Put right, then wrong again: said again.
    writeFileSync(join(dir, "right"), "");
    expect((await folders.settings(web))?.read(SETTINGS_FILE)).toBe("a");
    rmSync(join(dir, "right"));
    await folders.settings(web);
    expect(said).toEqual([why, `\`${web.root}\` opens now`, why]);
  });

  it("says how its reader ended when that says nothing", async () => {
    const { folders } = opened(["/bin/sh", "-c", "exit 3"], 5000);
    await folders.settings(project("web", "a"));
    expect(folders.unopened()[0]?.refused).toBe("cat ended with 3");
  });

  it("leaves no process waiting for it once the agent stops, nor starts another", async () => {
    const gate = await gated(dir, "Documents");
    const { folders, said } = opened(gate.cat, 5000);
    const web = project("Documents/web", "a");
    // Stopped while a look waits for it: its reader's end says nothing of the folder.
    const look = folders.settings(web);
    for (let i = 0; i < 200 && gate.pids().length === 0; i++) await Bun.sleep(10);
    const pid = gate.pids()[0] as number;
    expect(() => process.kill(pid, 0)).not.toThrow();
    folders.stop();
    expect(await look).toBeUndefined();
    expect(await folders.settings(web)).toBeUndefined();
    expect(await folders.settings(project("code/other", "b"))).toBeUndefined();
    expect(gate.started()).toHaveLength(1);
    expect(said).toEqual([]);
    let gone = false;
    for (let i = 0; i < 200 && !gone; i++) {
      await Bun.sleep(10);
      try {
        process.kill(pid, 0);
      } catch {
        gone = true;
      }
    }
    expect(gone).toBe(true);
    expect(existsSync(gate.path)).toBe(true);
  });
});

describe("the folder the system asks about", () => {
  it("is the one macOS protects, for all that is in it, and the project's own elsewhere", () => {
    const at = (root: string, platform = "darwin") => askedAbout(root, "/Users/a", platform);
    expect(at("/Users/a/Documents/projects/web")).toBe("/Users/a/Documents");
    expect(at("/Users/a/Documents")).toBe("/Users/a/Documents");
    expect(at("/Users/a/Desktop/web")).toBe("/Users/a/Desktop");
    expect(at("/Users/a/Downloads/web")).toBe("/Users/a/Downloads");
    expect(at("/Users/a/Library/Mobile Documents/com~apple~CloudDocs/web")).toBe("/Users/a/Library/Mobile Documents");
    expect(at("/Volumes/Work/code/web")).toBe("/Volumes/Work");
    expect(at("/Users/a/Documents2/web")).toBe("/Users/a/Documents2/web");
    expect(at("/Users/a/code/web")).toBe("/Users/a/code/web");
    expect(at("/Users/a/Documents/web", "linux")).toBe("/Users/a/Documents/web");
  });

  it("is said with what to do on macOS, and with what the system says elsewhere", () => {
    const one = { folder: "/w", projects: ["web"], since: 0 };
    expect(unopenedText(one, "linux")).toBe("`/w` doesn't open: its disk may not answer");
    expect(unopenedText({ ...one, refused: "Permission denied" }, "linux")).toBe("`/w`: Permission denied");
    expect(unopenedText(one, "darwin")).toContain("Click Allow");
  });
});
