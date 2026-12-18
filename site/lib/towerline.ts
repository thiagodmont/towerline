import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The repository's root: the site lives in its `site/` folder, and builds from there. */
const root = join(process.cwd(), "..");

/** Towerline's version, from the CLI's package.json, read at build time. */
export function towerlineVersion(): string {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
  return pkg.version;
}

/** CHANGELOG.md, without its title and preamble: the releases, newest first. */
export function changelog(): string {
  const text = readFileSync(join(root, "CHANGELOG.md"), "utf8");
  const first = text.indexOf("\n## ");
  return first === -1 ? text : text.slice(first + 1);
}
