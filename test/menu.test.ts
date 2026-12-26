import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELPER, helperPath, menu, spawnHelper } from "../src/menu.ts";
import { paths } from "../src/paths.ts";
import { realSystem, type System } from "../src/system.ts";
import { VERSION } from "../src/version.ts";
import { until } from "./until.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-menu-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The processes `ps` knows on the made-up Mac, by pid: what each is. */
let procs: Map<number, string>;

/**
 * A Mac on Towerline's folder `dir`, whose `ps` says pid 7 is `comm` (the helper `menubar.json` may name). A started
 * helper is pid 4242, and stays unless `stays` is false; a killed one goes.
 */
function mac(comm = HELPER, change: Partial<System> = {}): System {
  procs = new Map(comm === "" ? [] : [[7, comm]]);
  return {
    ...realSystem(),
    platform: "darwin",
    env: { TOWERLINE_HOME: dir, TOWERLINE_MENUBAR: "/opt/helper", PATH: "/bin" },
    self: ["/usr/local/bin/towerline"],
    exec: async (command) => {
      const found = procs.get(Number(command[2]));
      return { code: found === undefined ? 1 : 0, out: found === undefined ? "" : `${found}\n`, err: "" };
    },
    ...change,
  };
}

async function towerline(
  sys: System,
  args: string[],
  started: unknown[][] = [],
  killed: number[] = [],
  { stays = true } = {},
) {
  const said = { out: "", err: "" };
  const code = await menu(args, { out: (t) => (said.out += t), err: (t) => (said.err += t) }, sys, {
    start: async (...given) => {
      started.push(given);
      // The helper that gets the lock says so.
      if (stays) {
        procs.set(4242, `/opt/${HELPER}`);
        writeFileSync(paths(dir).menubar, JSON.stringify({ pid: 4242, version: VERSION, path: `/opt/${HELPER}` }));
      }
      return 4242;
    },
    kill: (pid) => {
      killed.push(pid);
      procs.delete(pid);
    },
    waitMs: 100,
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
    expect(args).toEqual(["--folder", dir, "--version", VERSION, "--", "/usr/local/bin/towerline"]);
    expect(env).toEqual({ TOWERLINE_HOME: dir, PATH: "/bin", TOWERLINE_MENUBAR: "/opt/helper" });
    expect(shown()).toEqual({ pid: 4242, version: VERSION, path: `/opt/${HELPER}` });
  });

  it("leaves one of this version there, and replaces another version's", async () => {
    writeFileSync(paths(dir).menubar, JSON.stringify({ pid: 7, version: VERSION }));
    const started: unknown[][] = [];
    expect((await towerline(mac(), [], started)).err).toBe("towerline menu: the icon is in the menu bar already\n");
    expect(started).toEqual([]);
    writeFileSync(paths(dir).menubar, JSON.stringify({ pid: 7, version: "0.0.1" }));
    // Not stopped here: the new one stops it once it runs, so one that doesn't start leaves it drawing.
    const killed: number[] = [];
    const { err } = await towerline(mac(`/x/${HELPER}`), [], started, killed);
    expect(err).toStartWith("towerline menu: replacing the icon of Towerline 0.0.1\n");
    expect(killed).toEqual([]);
    expect(started).toHaveLength(1);
    expect((started[0] as [string, string[]])[1]).toEqual([
      "--folder",
      dir,
      "--version",
      VERSION,
      "--replacing",
      "7",
      "--",
      "/usr/local/bin/towerline",
    ]);
  });

  it("says when the new one doesn't come, and that the one it replaces draws meanwhile", async () => {
    writeFileSync(paths(dir).menubar, JSON.stringify({ pid: 7, version: "0.0.1" }));
    const started: unknown[][] = [];
    expect(await towerline(mac(), [], started, [], { stays: false })).toMatchObject({
      code: 1,
      err: expect.stringContaining(
        "the icon didn't come to the menu bar (if it didn't start, the icon of Towerline 0.0.1 still draws): see",
      ),
    });
    expect(started).toHaveLength(1);
    expect(await towerline(mac(""), [], started, [], { stays: false })).toMatchObject({
      code: 1,
      err: expect.stringContaining("the icon didn't come to the menu bar: see"),
    });
    expect(shown()).toEqual({ pid: 7, version: "0.0.1" });
    // Another `towerline menu` put one there meanwhile.
    const sys = mac("");
    const io = { out: () => {}, err: () => {} };
    const raced = await menu([], io, sys, {
      start: async () => {
        procs.set(9, HELPER);
        writeFileSync(paths(dir).menubar, JSON.stringify({ pid: 9, version: VERSION }));
        return 4242;
      },
      waitMs: 100,
    });
    expect(raced).toBe(0);
    expect(shown()).toEqual({ pid: 9, version: VERSION });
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

  it("refuses its files when one is a link, before reading or starting anything", async () => {
    for (const file of [paths(dir).menubar, paths(dir).menubarLog, paths(dir).menubarLock]) {
      symlinkSync(join(dir, "elsewhere"), file);
      const started: unknown[][] = [];
      expect(await towerline(mac(), [], started)).toMatchObject({
        code: 1,
        err: `towerline menu: \`${file}\` isn't a file of yours (a link, or another user's): remove it\n`,
      });
      expect(started).toEqual([]);
      rmSync(file);
    }
  });
});

describe("towerline menu, with a real process (`ps` made up)", () => {
  it("starts a helper on its own and stops it", async () => {
    // A stand-in: it says it draws as the helper does (`--folder DIR --version V`), then waits.
    const helper = join(dir, "helper");
    writeFileSync(
      helper,
      '#!/bin/sh\nprintf \'{"pid":%s,"version":"%s"}\' $$ "$4" > "$2/menubar.json"\nexec sleep 30\n',
      { mode: 0o755 },
    );
    // `ps` names any pid the helper: the stand-in is a script.
    const sys = mac(HELPER, {
      env: { TOWERLINE_HOME: dir, TOWERLINE_MENUBAR: helper, PATH: "/bin:/usr/bin" },
      exec: async () => ({ code: 0, out: `${HELPER}\n`, err: "" }),
    });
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

describe("towerline menu --stop, with a helper that went meanwhile", () => {
  it("takes it out all the same; a process it may not stop is said", async () => {
    const gone = Bun.spawn(["true"]);
    await gone.exited;
    const sys = mac(HELPER, { exec: async () => ({ code: 0, out: `${HELPER}\n`, err: "" }) });
    const said = { out: "", err: "" };
    const io = { out: (t: string) => (said.out += t), err: (t: string) => (said.err += t) };
    writeFileSync(paths(dir).menubar, JSON.stringify({ pid: gone.pid, version: VERSION }));
    expect(await menu(["--stop"], io, sys)).toBe(0);
    expect(existsSync(paths(dir).menubar)).toBe(false);
    // A process not this user's to stop: said, and no signal is sent for real.
    const kill = spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("kill() failed: EPERM: operation not permitted"), { code: "EPERM" });
    });
    try {
      writeFileSync(paths(dir).menubar, JSON.stringify({ pid: 4243, version: VERSION }));
      expect(await menu(["--stop"], io, sys)).toBe(1);
      expect(said.err).toContain("EPERM");
      expect(kill).toHaveBeenCalledWith(4243, "SIGTERM");
    } finally {
      kill.mockRestore();
    }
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
    await until(() => readFileSync(p.menubarLog, "utf8").includes("started"));
    expect(readFileSync(p.menubarLog, "utf8")).toBe("started\n");
    await expect(spawnHelper(join(dir, "none"), [], {}, p)).rejects.toThrow("couldn't start");
  });
});
