import {
  copyFileSync,
  existsSync,
  constants as fs,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { paths } from "./paths.ts";
import type { System } from "./system.ts";
import { VERSION } from "./version.ts";

/*
 * Towerline's program for Linux, which a job's container is given: this machine's own there, and on a Mac the one of
 * the same release.
 */

/** The checksum of this release's Linux archive, which the release puts in the Mac's program as it is built. */
declare const TOWERLINE_LINUX_ARM64_SHA256: string;
const RELEASED = typeof TOWERLINE_LINUX_ARM64_SHA256 === "undefined" ? undefined : TOWERLINE_LINUX_ARM64_SHA256;

/** What `path` is on disk now (the file it leads to, and that file's identity), or nothing when it isn't there. */
export function identity(path: string): string | undefined {
  try {
    const real = realpathSync(path);
    const { ino, size, mtimeMs } = statSync(real);
    return `${real}:${ino}:${size}:${mtimeMs}`;
  } catch {
    return undefined;
  }
}

/** Where a file of a released version is: this repository's Releases, and nowhere else. */
export function releaseUrl(version: string, file: string): string {
  return `https://github.com/thiagodmont/towerline/releases/download/v${version}/${file}`;
}

/** A program to use instead, for Towerline run from its source. */
export const LINUX_VAR = "TOWERLINE_LINUX";

export interface ProgramOptions {
  sha256?: string | undefined;
  download?: (url: string, signal: AbortSignal) => Promise<Uint8Array>;
}

/** Copies Towerline's program for Linux to `to`: a copy of its own for each job, which no other can change. */
export async function linuxProgram(
  sys: Pick<System, "env" | "platform" | "self" | "exec">,
  dir: string,
  to: string,
  signal: AbortSignal,
  { sha256 = RELEASED, download = get }: ProgramOptions = {},
): Promise<void> {
  const copy = (from: string) => copyFileSync(from, to, fs.COPYFILE_FICLONE);
  const given = sys.env[LINUX_VAR];
  if (given) return copy(given);
  // Compiled, it is one program; run from its source, it is Bun and a file.
  if (sys.platform === "linux" && sys.self.length === 1) return copy(sys.self[0] as string);
  if (sys.platform === "linux" || sha256 === undefined) {
    throw new Error(
      `a container needs a released Towerline: this one runs from its source (\`${LINUX_VAR}\` names a program built for Linux)`,
    );
  }
  const { linux } = paths(dir);
  const kept = join(linux, `towerline-${VERSION}-${sha256.slice(0, 12)}`);
  if (!existsSync(kept)) {
    const archive = await download(releaseUrl(VERSION, `towerline-${VERSION}-linux-arm64.tar.gz`), signal);
    const is = new Bun.CryptoHasher("sha256").update(archive).digest("hex");
    if (is !== sha256) throw new Error(`Towerline's program for Linux isn't the one released: its checksum is ${is}`);
    // Made aside, and put there whole: two jobs may ask for it at once.
    const aside = join(linux, `new-${crypto.randomUUID()}`);
    mkdirSync(aside, { recursive: true, mode: 0o700 });
    try {
      writeFileSync(join(aside, "archive.tar.gz"), archive);
      const { code, err } = await sys.exec(["tar", "-xzf", join(aside, "archive.tar.gz"), "-C", aside, "towerline"]);
      if (code !== 0) throw new Error(`couldn't open Towerline's program for Linux: ${err.trim()}`);
      renameSync(join(aside, "towerline"), kept);
    } finally {
      rmSync(aside, { recursive: true, force: true });
    }
    // Those of the releases before.
    for (const name of readdirSync(linux)) {
      if (name.startsWith("towerline-") && join(linux, name) !== kept) rmSync(join(linux, name), { force: true });
    }
  }
  copy(kept);
}

/** What an address answers with: `what`, as its error says it. */
export async function get(
  url: string,
  signal: AbortSignal,
  what = "Towerline's program for Linux",
): Promise<Uint8Array> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`couldn't download ${what}: ${url} answered ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}
