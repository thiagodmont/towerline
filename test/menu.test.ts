import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELPER, helperPath, menu, spawnHelper } from "../src/menu.ts";
import { paths } from "../src/paths.ts";
import { realSystem, type System } from "../src/system.ts";
import { VERSION } from "../src/version.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-menu-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A Mac on Towerline's folder `dir`, whose `ps` says `comm` runs for any pid. */
function mac(comm = HELPER, change: Partial<System> = {}): System {
  return {
    ...realSystem(),
    platform: "darwin",
    env: { TOWERLINE_HOME: dir, TOWERLINE_MENUBAR: "/opt/helper", PATH: "/bin" },
    self: ["/usr/local/bin/towerline"],
    exec: async () => ({ code: comm === "" ? 1 : 0, out: `${comm}\n`, err: "" }),
    ...change,
  };
}

async function towerline(sys: System, args: string[], started: unknown[][] = [], killed: number[] = []) {
  const said = { out: "", err: "" };
  const code = await menu(args, { out: (t) => (said.out += t), err: (t) => (said.err += t) }, sys, {
    start: async (...given) => {
      started.push(given);
      return 4242;
    },
    kill: (pid) => void killed.push(pid),
  });
  return { code, ...said };
}

const shown = () => JSON.parse(readFileSync(paths(dir).menubar, "utf8"));

describe("towerline menu", () => {
  it("starts the helper on this folder, calling this towerline, and keeps its pid", async () => {
    const started: unknown[][] = [];
    expect(await towerline(mac(""), [], started)).toEqual({
      code: 0,
      out: "",
      err: "towerline menu: the icon is in the menu bar (its menu quits it)\n",
    });
    expect(started).toHaveLength(1);
    const [helper, args, env] = started[0] as [string, string[], Record<string, string>];
    expect(helper).toBe("/opt/helper");
    expect(args).toEqual(["--folder", dir, "--", "/usr/local/bin/towerline"]);
    expect(env).toEqual({ TOWERLINE_HOME: dir, PATH: "/bin" });
    expect(shown()).toEqual({ pid: 4242, version: VERSION });
  });

  it("leaves one of this version there, and replaces another version's", async () => {
    writeFileSync(paths(dir).menubar, JSON.stringify({ pid: 7, version: VERSION }));
    const started: unknown[][] = [];
    expect((await towerline(mac(), [], started)).err).toBe("towerline menu: the icon is in the menu bar already\n");
    expect(started).toEqual([]);
    writeFileSync(paths(dir).menubar, JSON.stringify({ pid: 7, version: "0.0.1" }));
    const killed: number[] = [];
    const { err } = await towerline(mac(`/x/${HELPER}`), [], started, killed);
    expect(err).toStartWith("towerline menu: replacing the icon of Towerline 0.0.1\n");
    expect(killed).toEqual([7]);
    expect(started).toHaveLength(1);
  });

  it("starts one again when the pid it kept is no helper's any more, or unreadable", async () => {
    writeFileSync(paths(dir).menubar, JSON.stringify({ pid: 7, version: VERSION }));
    const started: unknown[][] = [];
    await towerline(mac("zsh"), [], started);
    writeFileSync(paths(dir).menubar, JSON.stringify({ pid: "7" }));
    await towerline(mac(), [], started);
    expect(started).toHaveLength(2);
  });

  it("takes the icon out, with --stop", async () => {
    writeFileSync(paths(dir).menubar, JSON.stringify({ pid: 7, version: VERSION }));
    const killed: number[] = [];
    expect(await towerline(mac(), ["--stop"], [], killed)).toMatchObject({
      code: 0,
      err: "towerline menu: the icon is out of the menu bar\n",
    });
    expect(killed).toEqual([7]);
    expect(existsSync(paths(dir).menubar)).toBe(false);
    expect((await towerline(mac(), ["--stop"])).err).toBe("towerline menu: no icon is in the menu bar\n");
  });

  it("says what it can't do: another system, other options, no helper, a helper that doesn't start", async () => {
    expect(await towerline({ ...mac(), platform: "linux" }, [])).toMatchObject({
      code: 1,
      err: "towerline menu: the menu bar icon is macOS only\n",
    });
    expect((await towerline(mac(), ["--json"])).code).toBe(2);
    const none = mac("", { env: { TOWERLINE_HOME: dir }, self: [join(dir, "towerline")] });
    writeFileSync(join(dir, "towerline"), "");
    expect(await towerline(none, [])).toMatchObject({
      code: 1,
      err: expect.stringContaining("has no menu bar helper"),
    });
    const said = { out: "", err: "" };
    const io = { out: (t: string) => (said.out += t), err: (t: string) => (said.err += t) };
    const failing = await menu([], io, mac(""), {
      start: () => Promise.reject(new Error("no such file")),
      kill: () => {},
    });
    expect(failing).toBe(1);
    expect(said.err).toBe("towerline menu: no such file\n");
  });
});

describe("towerline menu, for real", () => {
  it("starts a helper on its own and stops it", async () => {
    const helper = join(dir, "helper");
    writeFileSync(helper, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
    const sys = mac(HELPER, { env: { TOWERLINE_HOME: dir, TOWERLINE_MENUBAR: helper, PATH: "/bin:/usr/bin" } });
    const io = { out: () => {}, err: () => {} };
    expect(await menu([], io, sys)).toBe(0);
    const { pid } = shown();
    expect(() => process.kill(pid, 0)).not.toThrow();
    expect(await menu(["--stop"], io, sys)).toBe(0);
    for (let i = 0; i < 100; i++) {
      try {
        process.kill(pid, 0);
        await Bun.sleep(10);
      } catch {
        break;
      }
    }
    expect(() => process.kill(pid, 0)).toThrow();
  });
});

describe("the menu bar helper", () => {
  it("is TOWERLINE_MENUBAR, else beside the binary, in its keg's libexec, or the source's build", () => {
    const at =
      (...found: string[]) =>
      (path: string) =>
        found.includes(path);
    const real = (path: string) => path.replace("/opt/homebrew/opt/towerline", "/opt/homebrew/Cellar/towerline/0.2.0");
    expect(helperPath({ env: { TOWERLINE_MENUBAR: "/x" }, self: ["/y"] })).toBe("/x");
    const brew = { env: {}, self: ["/opt/homebrew/opt/towerline/bin/towerline"] };
    expect(helperPath(brew, at(`/opt/homebrew/Cellar/towerline/0.2.0/libexec/${HELPER}`), real)).toBe(
      `/opt/homebrew/Cellar/towerline/0.2.0/libexec/${HELPER}`,
    );
    expect(helperPath({ env: {}, self: ["/d/towerline"] }, at(`/d/${HELPER}`), (p) => p)).toBe(`/d/${HELPER}`);
    expect(helperPath({ env: {}, self: ["/bun", "/r/src/main.ts"] }, at(`/r/menubar/.build/${HELPER}`))).toBe(
      `/r/menubar/.build/${HELPER}`,
    );
    expect(helperPath(brew, at(), real)).toBeUndefined();
    const gone = () => {
      throw new Error("ENOENT");
    };
    expect(helperPath(brew, at(), gone)).toBeUndefined();
  });

  it("is started on its own, its output to menubar.log, and says its pid; or why it didn't start", async () => {
    const p = paths(dir);
    const pid = await spawnHelper("/bin/sh", ["-c", "echo started"], { PATH: "/bin" }, p);
    expect(pid).toBeGreaterThan(0);
    for (let i = 0; i < 100 && !readFileSync(p.menubarLog, "utf8").includes("started"); i++) await Bun.sleep(10);
    expect(readFileSync(p.menubarLog, "utf8")).toBe("started\n");
    await expect(spawnHelper(join(dir, "none"), [], {}, p)).rejects.toThrow("couldn't start");
  });
});
