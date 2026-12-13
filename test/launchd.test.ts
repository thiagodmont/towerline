import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { install, installed, LABEL, plist, plistPath, Unsupported, uninstall } from "../src/launchd.ts";
import { realSystem, type System } from "../src/system.ts";

let home: string;
/** Towerline's folder, not made yet. */
const folder = () => join(home, "towerline");
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "tl-home-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** A made-up macOS whose launchctl answers `code` to bootstrap, and which remembers what was run. */
function mac(code = 0, env: Record<string, string> = {}) {
  const ran: string[][] = [];
  const sys: System = {
    ...realSystem(),
    env,
    platform: "darwin",
    home,
    uid: 501,
    self: ["/opt/towerline/bin/towerline"],
    async exec(command) {
      ran.push([...command]);
      return command[1] === "bootstrap"
        ? { code, out: "", err: code ? "Bootstrap failed: 5: Input/output error" : "" }
        : { code: 3, out: "", err: "not loaded" };
    },
    stopped: () => Promise.resolve(),
  };
  return { sys, ran };
}

describe("the launchd service", () => {
  it("runs `towerline agent`, from the session's start, again only after a crash, logging to the agent's log", () => {
    const text = plist(["/bin/bun", "/a & b/main.ts"], "/d/agent.log");
    expect(text).toContain(`<string>${LABEL}</string>`);
    expect(text).toContain(
      "<string>/bin/bun</string>\n    <string>/a &amp; b/main.ts</string>\n    <string>agent</string>",
    );
    expect(text).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(text).toContain("<key>SuccessfulExit</key>\n    <false/>");
    expect(text).toContain("<key>StandardErrorPath</key>\n  <string>/d/agent.log</string>");
    expect(text).not.toContain("EnvironmentVariables");
    expect(plist(["/t"], "/l", { TOWERLINE_HOME: "/x<y" })).toContain(
      "<key>EnvironmentVariables</key>\n  <dict>\n    <key>TOWERLINE_HOME</key>\n    <string>/x&lt;y</string>",
    );
  });

  it("is installed in the user's LaunchAgents and loaded into their session", async () => {
    const { sys, ran } = mac();
    expect(installed(sys)).toBe(false);
    expect(await install(sys, folder())).toContain("installed: the agent starts with your session");
    // launchd opens the agent's log there before starting it.
    expect(statSync(folder()).mode & 0o777).toBe(0o700);
    expect(installed(sys)).toBe(true);
    expect(plistPath(home)).toBe(join(home, "Library", "LaunchAgents", "dev.towerline.agent.plist"));
    expect(readFileSync(plistPath(home), "utf8")).toContain("<string>/opt/towerline/bin/towerline</string>");
    expect(ran).toEqual([
      ["launchctl", "bootout", "gui/501/dev.towerline.agent"],
      ["launchctl", "bootstrap", "gui/501", plistPath(home)],
    ]);
  });

  it("carries TOWERLINE_HOME when it was set", async () => {
    const elsewhere = join(home, "elsewhere");
    const { sys } = mac(0, { TOWERLINE_HOME: elsewhere });
    await install(sys, elsewhere);
    expect(readFileSync(plistPath(home), "utf8")).toContain(`<string>${elsewhere}</string>`);
  });

  it("tries loading again while launchd is still taking out the old one", async () => {
    const { sys, ran } = mac();
    let refusals = 2;
    const busy: System = {
      ...sys,
      async exec(command) {
        ran.push([...command]);
        if (command[1] === "bootstrap" && refusals-- > 0) return { code: 5, out: "", err: "Bootstrap failed: 5" };
        return { code: 0, out: "", err: "" };
      },
    };
    expect(await install(busy, folder(), 1)).toContain("installed");
    expect(ran.filter((c) => c[1] === "bootstrap")).toHaveLength(3);
  });

  it("says why launchctl refused it, and leaves nothing behind", async () => {
    const { sys, ran } = mac(5);
    await expect(install(sys, folder(), 1)).rejects.toThrow("launchctl couldn't load it: Bootstrap failed: 5");
    expect(ran.filter((c) => c[1] === "bootstrap")).toHaveLength(4);
    expect(existsSync(plistPath(home))).toBe(false);
    const silent: System = { ...sys, exec: async () => ({ code: 9, out: "", err: "" }) };
    await expect(install(silent, folder(), 1)).rejects.toThrow("launchctl couldn't load it: exit code 9");
  });

  it("is uninstalled: unloaded and removed, or nothing to do", async () => {
    const { sys, ran } = mac();
    expect(await uninstall(sys)).toBe("not installed: nothing to do");
    await install(sys, folder());
    ran.length = 0;
    // This launchctl says bootout failed (the service wasn't loaded), and print finds nothing: removed all the same.
    expect(await uninstall(sys)).toContain("uninstalled");
    expect(ran).toEqual([
      ["launchctl", "bootout", "gui/501/dev.towerline.agent"],
      ["launchctl", "print", "gui/501/dev.towerline.agent"],
    ]);
    expect(existsSync(plistPath(home))).toBe(false);
  });

  it("stays installed, saying so, when launchd won't unload it", async () => {
    const { sys } = mac();
    await install(sys, folder());
    const stuck: System = {
      ...sys,
      exec: async (command) =>
        command[1] === "bootout" ? { code: 5, out: "", err: "Boot-out failed: 5" } : { code: 0, out: "", err: "" },
    };
    await expect(uninstall(stuck)).rejects.toThrow(
      "launchctl couldn't unload it: Boot-out failed: 5; it is still installed",
    );
    expect(existsSync(plistPath(home))).toBe(true);
  });

  it("puts back the service installed before when the new one won't load", async () => {
    const { sys } = mac();
    await install(sys, folder());
    const before = readFileSync(plistPath(home), "utf8");
    let bootstraps = 0;
    const refusing: System = {
      ...sys,
      self: ["/elsewhere/towerline"],
      async exec(command) {
        // The new one is refused four times; the one put back loads.
        if (command[1] === "bootstrap" && ++bootstraps <= 4) return { code: 5, out: "", err: "Bootstrap failed: 5" };
        return { code: 0, out: "", err: "" };
      },
    };
    await expect(install(refusing, folder(), 1)).rejects.toThrow(
      "Bootstrap failed: 5; the one installed before is back",
    );
    expect(readFileSync(plistPath(home), "utf8")).toBe(before);
    const never: System = { ...refusing, exec: async () => ({ code: 5, out: "", err: "no" }) };
    await expect(install(never, folder(), 1)).rejects.toThrow("no; nor the one installed before: no");
  });

  it("refuses a folder whose agent couldn't serve, before touching what is installed", async () => {
    const { sys, ran } = mac();
    await expect(install(sys, join(home, "x".repeat(120)))).rejects.toThrow("past the 103 a socket allows");
    expect(ran).toEqual([]);
    expect(existsSync(plistPath(home))).toBe(false);
  });

  it("refuses a folder others can write to, where launchd would open the log", async () => {
    const { sys, ran } = mac();
    mkdirSync(folder(), { mode: 0o700 });
    chmodSync(folder(), 0o777);
    await expect(install(sys, folder())).rejects.toThrow("can be written by other users");
    expect(ran).toEqual([]);
  });

  it("refuses a configuration the agent would refuse, before touching what is installed", async () => {
    const { sys, ran } = mac();
    mkdirSync(folder(), { mode: 0o700 });
    writeFileSync(join(folder(), "config.json"), '{"slot": 2}');
    await expect(install(sys, folder())).rejects.toThrow("has a setting Towerline doesn't know: `slot`");
    expect(ran).toEqual([]);
    expect(existsSync(plistPath(home))).toBe(false);
  });

  it("is macOS's only", async () => {
    const { sys } = mac();
    const linux = { ...sys, platform: "linux" };
    await expect(install(linux, folder())).rejects.toThrow(Unsupported);
    await expect(uninstall(linux)).rejects.toThrow("which is macOS's");
    expect(installed(linux)).toBe(false);
  });
});
