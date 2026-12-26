import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { paths } from "../src/paths.ts";
import { notReplaceable, Upgrader, type UpgraderOptions } from "../src/selfupgrade.ts";
import { realSystem } from "../src/system.ts";
import { until } from "./until.ts";

const KIND = "linux-arm64";
let root: string;
let program: string;
/** What each address answers: a file of the release, or a status. */
let answers: Record<string, Uint8Array | string | number>;
let asked: string[];
let idle: boolean;
let said: string[];
let changes: number;
let upgrader: Upgrader | undefined;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tl-up-")));
  mkdirSync(join(root, "bin"));
  mkdirSync(join(root, "home"));
  program = join(root, "bin", "towerline");
  writeFileSync(program, "the old one", { mode: 0o755 });
  answers = {};
  asked = [];
  idle = true;
  said = [];
  changes = 0;
});
afterEach(async () => {
  await upgrader?.stop();
  upgrader = undefined;
  rmSync(root, { recursive: true, force: true });
});

const home = () => paths(join(root, "home"));
const url = (version: string, file: string) =>
  `https://github.com/thiagodmont/towerline/releases/download/v${version}/${file}`;
const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

/** A release as GitHub has it: its archive, with a program that says this version, and its checksums. */
function release(
  version: string,
  {
    says = version,
    config = "exit 0",
    shell = "/bin/sh",
    sum,
    more = {} as Record<string, string>,
  }: Record<string, unknown> & {
    more?: Record<string, string>;
  } = {},
): void {
  const from = mkdtempSync(join(root, "release-"));
  const script = `#!${shell}\ncase "$1" in --version) echo ${says} ;; config) ${config} ;; esac\n`;
  for (const [name, text] of Object.entries({ towerline: script, ...more })) {
    writeFileSync(join(from, name), text, { mode: 0o755 });
  }
  const { stdout } = Bun.spawnSync(["tar", "-czf", "-", "-C", from, ...readdirSync(from)]);
  const name = `towerline-${version}-${KIND}.tar.gz`;
  answers[url(version, name)] = stdout;
  answers[url(version, "checksums.txt")] =
    `${"0".repeat(64)}  towerline-${version}-darwin-x64.tar.gz\n${sum ?? sha256(stdout)}  ${name}\n`;
}

function make(more: Partial<UpgraderOptions> = {}): Upgrader {
  upgrader = new Upgrader({
    program,
    paths: home(),
    env: process.env,
    exec: realSystem().exec,
    idle: () => idle,
    changed: () => changes++,
    say: (line) => said.push(line),
    own: "0.30.0",
    kind: KIND,
    retryMs: 60_000,
    fetch: async (address, { tls }) => {
      expect(tls).toEqual({ rejectUnauthorized: true });
      asked.push(address);
      const its = answers[address] ?? 404;
      return typeof its === "number" ? new Response(null, { status: its }) : new Response(its as unknown as Blob);
    },
    ...more,
  });
  return upgrader;
}
const kept = () => (existsSync(home().upgrades) ? readdirSync(home().upgrades) : []);
const why = (of: Upgrader) => until("it to say why", () => of.state?.why);

describe("a runner that upgrades itself", () => {
  it("puts its router's version in place of its program, checked, and keeps the one before", async () => {
    release("0.31.0");
    const its = make();
    its.look("0.31.0");
    expect(its.state).toEqual({ to: "0.31.0" });
    await until("its program to be the new one", () => readFileSync(program, "utf8").includes("echo 0.31.0"));
    expect(asked).toEqual([url("0.31.0", "checksums.txt"), url("0.31.0", `towerline-0.31.0-${KIND}.tar.gz`)]);
    expect(statSync(program).mode & 0o777).toBe(0o755);
    expect(readdirSync(dirname(program))).toEqual(["towerline"]);
    await until("the download to be gone", () => kept().length === 1);
    expect(readFileSync(join(home().upgrades, "towerline-0.30.0"), "utf8")).toBe("the old one");
    expect(said).toEqual([
      "its router has Towerline 0.31.0: downloading it",
      "upgraded itself to 0.31.0, its router's version",
    ]);
    // It restarts into it now: nothing is asked again, nor goes over it, whatever its router has meanwhile.
    release("0.32.0");
    its.look("0.32.0");
    its.look("0.31.0");
    await Bun.sleep(20);
    expect(asked).toHaveLength(2);
    expect(its.state).toEqual({ to: "0.31.0" });
  });

  it("follows the link its program is, and takes what comes with it only where it was", async () => {
    const link = join(root, "towerline");
    symlinkSync(program, link);
    writeFileSync(join(root, "bin", "towerline-menubar"), "old helper", { mode: 0o755 });
    release("0.31.0", { more: { "towerline-menubar": "new helper", "towerline-launcher": "a launcher" } });
    make({ program: link }).look("0.31.0");
    await until("its program to be the new one", () => readFileSync(link, "utf8").includes("echo 0.31.0"));
    expect(realpathSync(link)).toBe(program);
    expect(readFileSync(join(root, "bin", "towerline-menubar"), "utf8")).toBe("new helper");
    expect(readdirSync(dirname(program)).sort()).toEqual(["towerline", "towerline-menubar"]);
  });

  it("waits until nothing runs, with what it downloaded", async () => {
    release("0.31.0");
    idle = false;
    const its = make();
    its.look("0.31.0");
    await until("it to be downloaded", () => asked.length === 2 && kept().some((name) => name.startsWith("new-")));
    await Bun.sleep(50);
    its.look("0.31.0");
    await Bun.sleep(50);
    expect(readFileSync(program, "utf8")).toBe("the old one");
    // Its router away meanwhile: what was downloaded is still good once it is back.
    its.look(undefined);
    expect(its.state).toBeUndefined();
    idle = true;
    await until("its program to be the new one", () => {
      its.look("0.31.0");
      return readFileSync(program, "utf8").includes("echo 0.31.0");
    });
    expect(asked).toHaveLength(2);
  });

  it("leaves a program that its user put there meanwhile, which may be newer", async () => {
    release("0.31.0");
    idle = false;
    const its = make();
    its.look("0.31.0");
    await until("it to be downloaded", () => kept().some((name) => name.startsWith("new-")));
    await Bun.sleep(50);
    writeFileSync(program, "one put there by hand", { mode: 0o755 });
    idle = true;
    its.look("0.31.0");
    expect(await why(its)).toContain("its program was replaced since the agent started");
    expect(readFileSync(program, "utf8")).toBe("one put there by hand");
    expect(kept()).toEqual([]);
  });

  it("deletes what one that was killed left beside its program, and no other file", async () => {
    const beside = join(root, "bin", `towerline.new-${crypto.randomUUID()}`);
    symlinkSync(join(root, "elsewhere"), beside);
    writeFileSync(join(root, "bin", "towerline.new-notes"), "");
    release("0.31.0");
    make().look("0.31.0");
    await until("its program to be the new one", () => readFileSync(program, "utf8").includes("echo 0.31.0"));
    expect(readdirSync(dirname(program)).sort()).toEqual(["towerline", "towerline.new-notes"]);
    expect(existsSync(join(root, "elsewhere"))).toBe(false);
  });

  it("leaves what is downloaded in a folder that isn't its agent's any more", async () => {
    const theirs = join(home().upgrades, "new-theirs");
    const its = make();
    mkdirSync(theirs, { recursive: true });
    await its.stop(() => false);
    expect(existsSync(theirs)).toBe(true);
    await its.stop();
    expect(existsSync(theirs)).toBe(false);
  });

  it("starts, and stops, when what it downloaded can't be deleted", async () => {
    writeFileSync(home().upgrades, "not a folder");
    await make().stop();
    expect(said).toHaveLength(2);
    expect(said[0]).toContain("what it downloaded can't be deleted: ENOTDIR");
  });

  it("never goes to an older version, its own, or what isn't a release's", async () => {
    const its = make();
    for (const version of ["0.29.9", "0.30.0", "0.31.0-rc.1", "0.31", "../0.31.0", "https://x/0.31.0", "", undefined]) {
      its.look(version);
      expect(its.state).toBeUndefined();
    }
    await Bun.sleep(20);
    expect([asked, changes]).toEqual([[], 0]);
  });

  it("stays as it is, and says why, when the release isn't what it should be", async () => {
    const wrong: [string, () => void][] = [
      ["there is no release 0.31.0 with checksums.txt", () => {}],
      ["GitHub answered 503 for checksums.txt", () => (answers[url("0.31.0", "checksums.txt")] = 503)],
      [
        `the release 0.31.0 has no checksum for ${KIND}`,
        () => (answers[url("0.31.0", "checksums.txt")] = `${"0".repeat(64)}  another.tar.gz\n`),
      ],
      ["too large to be a release", () => (answers[url("0.31.0", "checksums.txt")] = "0".repeat(65 * 1024))],
      ["its checksum is another", () => release("0.31.0", { sum: "0".repeat(64) })],
      ["the release 0.31.0 doesn't run here", () => release("0.31.0", { says: "0.31.1" })],
      ["the release 0.31.0 doesn't run here", () => release("0.31.0", { shell: "/none/sh" })],
      [
        "0.31.0 can't start with this machine's settings: unknown setting",
        () => release("0.31.0", { config: "echo unknown setting >&2; exit 1" }),
      ],
      [
        "the release 0.31.0 can't be opened",
        () => {
          const name = `towerline-0.31.0-${KIND}.tar.gz`;
          const text = new TextEncoder().encode("not an archive");
          answers[url("0.31.0", name)] = text;
          answers[url("0.31.0", "checksums.txt")] = `${sha256(text)}  ${name}\n`;
        },
      ],
    ];
    for (const [reason, prepare] of wrong) {
      answers = {};
      prepare();
      const its = make();
      its.look("0.31.0");
      expect(await why(its)).toContain(reason);
      expect(readFileSync(program, "utf8")).toBe("the old one");
      expect(kept()).toEqual([]);
      expect(readdirSync(dirname(program))).toEqual(["towerline"]);
      await its.stop();
    }
    const elsewhere = make({ kind: "linux-riscv64" });
    elsewhere.look("0.31.0");
    expect(await why(elsewhere)).toBe("Towerline has no release for linux-riscv64");
  });

  it("tries again later, not at each look, though its router comes and goes, or has another version", async () => {
    const its = make({ retryMs: 100 });
    its.look("0.31.0");
    await why(its);
    for (const version of ["0.31.0", undefined, "0.31.0"]) its.look(version);
    expect(its.state).toEqual({ to: "0.31.0", why: "there is no release 0.31.0 with checksums.txt" });
    expect(asked).toHaveLength(1);
    release("0.32.0");
    its.look("0.32.0");
    expect(its.state).toEqual({ to: "0.32.0" });
    expect(asked).toHaveLength(1);
    await until("its program to be the new one", () => {
      its.look("0.32.0");
      return readFileSync(program, "utf8").includes("echo 0.32.0");
    });
    // The same reason again is said once in the log.
    await its.stop();
    said = [];
    const again = make({ retryMs: 5 });
    await until("three tries", () => {
      again.look("0.33.0");
      return asked.filter((one) => one === url("0.33.0", "checksums.txt")).length >= 3;
    });
    expect(said.filter((line) => line.startsWith("couldn't"))).toHaveLength(1);
  });

  it("no longer says why it couldn't once it has the release, which waits for what runs", async () => {
    idle = false;
    const its = make({ retryMs: 5 });
    its.look("0.31.0");
    await why(its);
    release("0.31.0");
    await until("it to say no reason", () => {
      its.look("0.31.0");
      return its.state !== undefined && its.state.why === undefined;
    });
    its.look("0.31.0");
    expect(its.state).toEqual({ to: "0.31.0" });
    expect(readFileSync(program, "utf8")).toBe("the old one");
  });

  it("leaves an installer's program to it, and one that isn't this user's", async () => {
    const at = (path: string) => {
      const its = join(root, path);
      mkdirSync(dirname(its), { recursive: true });
      writeFileSync(its, "");
      return its;
    };
    expect(notReplaceable(program)).toBeUndefined();
    const keg = at("Cellar/towerline/0.30.0/bin/towerline");
    symlinkSync(keg, join(root, "opt"));
    expect(notReplaceable(join(root, "opt"))).toContain("brew upgrade towerline");
    expect(notReplaceable(at("lib/node_modules/@towerline/linux-arm64/towerline"))).toContain(
      "npm install -g towerline",
    );
    expect(notReplaceable(program, -1)).toContain("another user's");
    expect(notReplaceable(join(root, "gone"))).toBe("its program can't be read: ENOENT");
    const its = make({ program: keg });
    its.look("0.31.0");
    expect(await why(its)).toContain("Homebrew installed it");
    expect(asked).toEqual([]);
    if (process.getuid?.() === 0) return;
    chmodSync(dirname(program), 0o555);
    expect(notReplaceable(program)).toBe("the folder its program is in can't be written to");
    chmodSync(dirname(program), 0o755);
  });

  it("deletes what one that was killed left, and stops as it downloads", async () => {
    mkdirSync(join(home().upgrades, "new-1"), { recursive: true });
    writeFileSync(join(home().upgrades, "towerline-0.29.0"), "");
    const its = make({
      fetch: (_, { signal }) =>
        new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    });
    expect(kept()).toEqual(["towerline-0.29.0"]);
    its.look("0.31.0");
    await its.stop();
    expect(its.state).toEqual({ to: "0.31.0" });
    expect(readFileSync(program, "utf8")).toBe("the old one");
  });
});
