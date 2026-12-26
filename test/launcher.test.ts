import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { keepLauncher, LAUNCHER, launcherPath, removeLauncher } from "../src/launcher.ts";
import { paths } from "../src/paths.ts";
import { realSystem } from "../src/system.ts";
import { until } from "./until.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-launcher-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A program that says it is a launcher as one of version `says` would, or fails. */
function program(name: string, says: string, more = ""): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\necho '${says}' ${more}\n`, { mode: 0o755 });
  return path;
}

describe("the launcher in Towerline's folder", () => {
  const p = () => paths(join(dir, "home"));
  const sys = (launcher?: string) => ({
    ...realSystem(),
    env: launcher === undefined ? {} : { TOWERLINE_LAUNCHER: launcher },
    self: [join(dir, "none")],
  });

  it("is put there once, for its user alone, and stays the same file while it works", async () => {
    const first = program("first", "towerline-launcher 1");
    expect(await keepLauncher(sys(first), p())).toBe(p().launcher);
    expect(p().launcher).toBe(join(dir, "home", "service", "towerline"));
    expect(statSync(p().launcher).mode & 0o777).toBe(0o700);
    const [was, { ino }] = [readFileSync(p().launcher, "utf8"), statSync(p().launcher)];
    // The next version ships another: macOS would ask about that one again.
    const second = program("second", "towerline-launcher 1", "# built again");
    expect(await keepLauncher(sys(second), p())).toBe(p().launcher);
    expect(readFileSync(p().launcher, "utf8")).toBe(was);
    expect(statSync(p().launcher).ino).toBe(ino);
    // Nor does one that ships none take it away.
    expect(await keepLauncher(sys(), p())).toBe(p().launcher);
    expect(readdirSync(dirname(p().launcher))).toEqual(["towerline"]);
  });

  it("is replaced when it doesn't work, or is one this Towerline doesn't know", async () => {
    await keepLauncher(sys(program("old", "towerline-launcher 1")), p());
    const next = program("next", "towerline-launcher 1", "# next");
    writeFileSync(p().launcher, "#!/bin/sh\necho towerline-launcher 0\n");
    await keepLauncher(sys(next), p());
    expect(readFileSync(p().launcher, "utf8")).toContain("# next");
    chmodSync(p().launcher, 0o600);
    await keepLauncher(sys(next), p());
    expect(statSync(p().launcher).mode & 0o777).toBe(0o700);
  });

  it("isn't put there by a towerline without one, or with one that doesn't run", async () => {
    expect(await keepLauncher(sys(), p())).toBeUndefined();
    expect(await keepLauncher(sys(join(dir, "gone")), p())).toBeUndefined();
    expect(await keepLauncher(sys(program("odd", "something else")), p())).toBeUndefined();
    expect(existsSync(p().launcher)).toBe(false);
  });

  it("goes with its folder", async () => {
    await keepLauncher(sys(program("one", "towerline-launcher 1")), p());
    removeLauncher(p());
    expect(existsSync(dirname(p().launcher))).toBe(false);
    expect(existsSync(p().dir)).toBe(true);
  });

  it("comes beside the binary or in its keg's libexec, or from the source's build", () => {
    const bin = join(dir, "keg", "bin");
    const libexec = join(dir, "keg", "libexec");
    for (const folder of [bin, libexec]) mkdirSync(folder, { recursive: true });
    const self = [join(bin, "towerline")];
    writeFileSync(self[0] as string, "");
    expect(launcherPath({ env: {}, self })).toBeUndefined();
    writeFileSync(join(libexec, LAUNCHER), "");
    expect(launcherPath({ env: {}, self })).toEndWith(join("libexec", LAUNCHER));
    expect(launcherPath({ env: { TOWERLINE_LAUNCHER: self[0] as string }, self })).toBe(self[0] as string);
    // Named, and not there: none, rather than another than the one named.
    expect(launcherPath({ env: { TOWERLINE_LAUNCHER: "/x" }, self })).toBeUndefined();
  });
});

// What launchd runs, for real: built here unless `launcher/build.sh --check` says where it built it.
describe.skipIf(process.platform !== "darwin")("the launcher", () => {
  let launcher = process.env.TOWERLINE_LAUNCHER ?? "";
  let out: string | undefined;
  const started: Bun.Subprocess[] = [];
  beforeAll(async () => {
    if (launcher !== "") return;
    out = mkdtempSync(join(tmpdir(), "tl-launcher-build-"));
    const built = Bun.spawn([join(import.meta.dir, "..", "launcher", "build.sh")], {
      env: { ...process.env, OUT: out },
      stderr: "pipe",
    });
    if ((await built.exited) !== 0) throw new Error(await new Response(built.stderr).text());
    launcher = join(out, LAUNCHER);
  }, 60_000);
  afterAll(() => {
    if (out !== undefined) rmSync(out, { recursive: true, force: true });
  });
  // One that a failed test left, with its program: each is the leader of a group of its own.
  afterEach(() => {
    for (const { pid, exitCode } of started.splice(0)) {
      if (exitCode === null) process.kill(-pid, "SIGKILL");
    }
  });

  /** Starts it on a script, which writes to `log`; `lines` is what it wrote. */
  function start(script: string) {
    const [agent, log] = [join(dir, "agent.sh"), join(dir, "log")];
    writeFileSync(agent, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    const proc = Bun.spawn([launcher, agent, "agent", "two words"], {
      env: { PATH: "/usr/bin:/bin", LOG: log, DIR: dir },
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
    started.push(proc);
    // Whole lines alone: a file just made is empty, and the pid 0 would be this test's own group.
    const lines = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").slice(0, -1) : []);
    const wrote = async (count: number) => {
      await until(() => lines().length >= count);
      expect(lines().length).toBeGreaterThanOrEqual(count);
    };
    return { proc, lines, wrote, agent };
  }
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("says which one it is, and how it is used", async () => {
    const check = Bun.spawnSync([launcher, "--check"]);
    expect([check.exitCode, check.stdout.toString()]).toEqual([0, "towerline-launcher 1\n"]);
    // A name isn't looked up: launchd is given whole paths.
    for (const args of [[], ["sleep", "1"], ["--help"]]) {
      const usage = Bun.spawnSync([launcher, ...args]);
      expect(usage.exitCode).toBe(2);
      expect(usage.stderr.toString()).toContain("usage: towerline-launcher");
    }
  });

  it("starts the program with its arguments and environment, and ends with it when it ends well", async () => {
    const { proc, lines } = start('echo "$1,$2,$PPID" >> "$LOG"');
    expect(await proc.exited).toBe(0);
    expect(lines()).toEqual([`agent,two words,${proc.pid}`]);
  });

  it("starts it again when it fails, is killed, or asks to be, and stays the same process meanwhile", async () => {
    const { proc, lines, wrote } = start(`trap 'echo stopped >> "$LOG"; exit 0' TERM
echo "$PPID" >> "$LOG"
case $(grep -c . "$LOG") in 1) exit 1 ;; 2) kill -9 $$ ;; 3) sleep 2.1; : > "$DIR/left"; exit 75 ;; esac
: > "$DIR/back"
while :; do sleep 0.05; done`);
    await wrote(4);
    expect(lines()).toEqual(Array.from({ length: 4 }, () => String(proc.pid)));
    // At once when it asked to be: runs wait for it. A second goes by after a failure.
    await until(() => existsSync(join(dir, "back")));
    const at = (file: string) => statSync(join(dir, file)).mtimeMs;
    expect(at("back") - at("left")).toBeLessThan(900);
    proc.kill("SIGTERM");
    expect(await proc.exited).toBe(0);
    expect(lines().at(-1)).toBe("stopped");
  });

  it("asks the program to stop when it is, and ends only once it did, however that ends", async () => {
    const { proc, lines, wrote } = start(`trap 'echo stopping >> "$LOG"; sleep 0.3; echo stopped >> "$LOG"; exit 3' INT
echo $$ >> "$LOG"
while :; do sleep 0.05; done`);
    await wrote(1);
    const pid = Number(lines()[0]);
    proc.kill("SIGINT");
    expect(await proc.exited).toBe(0);
    expect(lines().slice(1)).toEqual(["stopping", "stopped"]);
    expect(alive(pid)).toBe(false);
  });

  it("gives the program the signals as launchd would, not as it has them", async () => {
    // One that ignored SIGTERM from its start couldn't trap it: a shell keeps what it was given.
    const { proc, wrote, lines } = start('trap "exit 0" TERM\necho "$$" >> "$LOG"\nwhile :; do sleep 0.05; done');
    await wrote(1);
    process.kill(Number(lines()[0]), "SIGTERM");
    expect(await proc.exited).toBe(0);
  });

  it("waits for a program an upgrade is replacing, and can be stopped meanwhile", async () => {
    const { proc, wrote, lines, agent } = start('echo "$0" >> "$LOG"; sleep 0.2; exit 1');
    await wrote(1);
    rmSync(agent);
    let said = "";
    const reading = proc.stderr.pipeTo(
      new WritableStream({ write: (chunk) => void (said += new TextDecoder().decode(chunk)) }),
    );
    // It looks for it again and again meanwhile.
    const gone = `towerline launcher: ${agent}: No such file or directory`;
    await until(() => said.includes(gone));
    expect(proc.exitCode).toBeNull();
    writeFileSync(agent, '#!/bin/sh\necho back >> "$LOG"\nexit 1\n', { mode: 0o755 });
    await until(() => lines().includes("back"));
    expect(lines()).toContain("back");
    rmSync(agent);
    said = "";
    await until(() => said.includes(gone));
    proc.kill("SIGTERM");
    expect(await proc.exited).toBe(0);
    await reading;
  });
});
