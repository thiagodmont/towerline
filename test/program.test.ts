import { afterEach, beforeEach, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { get, LINUX_VAR, linuxProgram, type ProgramOptions } from "../src/program.ts";
import { realSystem } from "../src/system.ts";
import { VERSION } from "../src/version.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-prog-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const signal = new AbortController().signal;
function program(platform: string, env: Record<string, string>, self: string[], options?: ProgramOptions) {
  return linuxProgram({ ...realSystem(), platform, env, self }, dir, join(dir, "out"), signal, options);
}
const out = () => readFileSync(join(dir, "out"), "utf8");

it("is this machine's own on Linux, or the one named", async () => {
  writeFileSync(join(dir, "own"), "own");
  await program("linux", {}, [join(dir, "own")]);
  expect(out()).toBe("own");
  writeFileSync(join(dir, "named"), "named");
  await program("darwin", { [LINUX_VAR]: join(dir, "named") }, ["bun", "main.ts"]);
  expect(out()).toBe("named");
});

it("isn't one of a Towerline run from its source", async () => {
  await expect(program("linux", {}, ["bun", "main.ts"])).rejects.toThrow("runs from its source");
  await expect(program("darwin", {}, ["towerline"])).rejects.toThrow(LINUX_VAR);
});

it("is the release's on a Mac: downloaded once, and only the one the Mac's program knows", async () => {
  const from = join(dir, "from");
  mkdirSync(from);
  writeFileSync(join(from, "towerline"), "for Linux");
  Bun.spawnSync(["tar", "-czf", join(dir, "a.tar.gz"), "-C", from, "towerline"]);
  const archive = new Uint8Array(readFileSync(join(dir, "a.tar.gz")));
  const sha256 = new Bun.CryptoHasher("sha256").update(archive).digest("hex");
  const asked: string[] = [];
  const download = async (url: string) => {
    asked.push(url);
    return archive;
  };
  mkdirSync(join(dir, "linux"));
  writeFileSync(join(dir, "linux", "towerline-0.1.0-abc"), "old");
  await expect(program("darwin", {}, ["towerline"], { sha256: "0".repeat(64), download })).rejects.toThrow(
    "isn't the one released",
  );
  expect(existsSync(join(dir, "out"))).toBe(false);
  await program("darwin", {}, ["towerline"], { sha256, download });
  await program("darwin", {}, ["towerline"], { sha256, download });
  expect(out()).toBe("for Linux");
  expect(asked).toHaveLength(2);
  expect(asked[0]).toEndWith(`/v${VERSION}/towerline-${VERSION}-linux-arm64.tar.gz`);
  expect(readdirSync(join(dir, "linux"))).toEqual([`towerline-${VERSION}-${sha256.slice(0, 12)}`]);
});

it("says what is wrong with an archive or an answer", async () => {
  const archive = new TextEncoder().encode("no archive");
  const sha256 = new Bun.CryptoHasher("sha256").update(archive).digest("hex");
  await expect(program("darwin", {}, ["towerline"], { sha256, download: async () => archive })).rejects.toThrow(
    "couldn't open",
  );
  const server = Bun.serve({
    port: 0,
    fetch: (req) => (req.url.endsWith("/ok") ? new Response("yes") : new Response("", { status: 404 })),
  });
  expect(new TextDecoder().decode(await get(`${server.url}ok`, signal))).toBe("yes");
  await expect(get(`${server.url}no`, signal)).rejects.toThrow("answered 404");
  await server.stop(true);
});
