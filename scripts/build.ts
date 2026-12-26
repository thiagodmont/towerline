/**
 * Builds a release in dist/release: each target's standalone binary in an archive, their checksums, the Homebrew
 * formula and the release notes. `pnpm build:release`; the release workflow runs it.
 */

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { $ } from "bun";
import pkg from "../package.json" with { type: "json" };
import { LAUNCHER } from "../src/launcher.ts";
import {
  APART,
  archive,
  checksums,
  formula,
  notes,
  npmMain,
  npmPackage,
  npmPlatform,
  TARGETS,
  type Target,
} from "./release.ts";

const root = join(import.meta.dir, "..");
const dist = join(root, "dist");
const version = pkg.version;
// Before anything is built: a release without notes stops here.
const releaseNotes = notes(readFileSync(join(root, "CHANGELOG.md"), "utf8"), version);

// The same commit, with the same tools (Bun, and on a Mac its swiftc), builds the same archives, byte for byte: their
// files dated by the commit, owned by no one in particular, and gzip without a date. A release run again then
// publishes what the formula's checksums say.
const epoch = Number((await $`git log -1 --format=%ct`.cwd(root).text()).trim());
const owner =
  process.platform === "darwin"
    ? ["--uid", "0", "--gid", "0", "--uname", "root", "--gname", "root", "--no-xattrs", "--no-mac-metadata"]
    : ["--owner=0", "--group=0", "--numeric-owner"];

rmSync(dist, { recursive: true, force: true });
mkdirSync(join(dist, "release"), { recursive: true });

// The menu bar icon's helper (menubar/): one universal binary, in both macOS archives. Only a Mac has swiftc: the
// release workflow builds there.
const helper = join(dist, "menubar", "towerline-menubar");
// What launchd starts, and starts the agent (launcher/): built the same way.
const launcher = join(dist, "launcher", LAUNCHER);
if (process.platform === "darwin") {
  await $`${join(root, "menubar", "build.sh")} --universal`.env({ ...process.env, OUT: join(dist, "menubar") }).quiet();
  await $`${join(root, "launcher", "build.sh")} --universal`
    .env({ ...process.env, OUT: join(dist, "launcher") })
    .quiet();
} else console.warn("no menu bar helper and no launcher (no Xcode tools here): don't release this build");

const sums = {} as Record<Target, string>;
// Linux first: a Mac's program is told the checksum of the Linux one its containers run (src/program.ts).
for (const target of [...TARGETS].sort((a, b) => Number(b.startsWith("linux")) - Number(a.startsWith("linux")))) {
  const dir = join(dist, "bin", target);
  mkdirSync(dir, { recursive: true });
  const told = target.startsWith("darwin")
    ? ["--define", `TOWERLINE_LINUX_ARM64_SHA256=${JSON.stringify(sums["linux-arm64"])}`]
    : [];
  await $`${process.execPath} build --compile ${APART} --target=bun-${target} ${told} ${join(root, "src", "main.ts")} --outfile ${join(dir, "towerline")}`.quiet();
  if (target.startsWith("darwin")) {
    // Signed again, ad hoc: a binary built for the other architecture carries a signature Bun's payload broke, and
    // Apple silicon runs no binary without a valid one. Only a Mac has codesign: the release workflow builds there.
    if (process.platform === "darwin") {
      await $`codesign --force --sign - --identifier towerline ${join(dir, "towerline")}`.quiet();
      await $`codesign --verify --strict ${join(dir, "towerline")}`;
    } else console.warn(`${target}: not signed again (no codesign here): don't release this build`);
  }
  copyFileSync(join(root, "LICENSE"), join(dir, "LICENSE"));
  const files = ["towerline", "LICENSE"];
  if (target.startsWith("darwin") && existsSync(helper)) {
    copyFileSync(helper, join(dir, "towerline-menubar"));
    files.push("towerline-menubar");
  }
  if (target.startsWith("darwin") && existsSync(launcher)) {
    copyFileSync(launcher, join(dir, LAUNCHER));
    files.push(LAUNCHER);
  }
  for (const name of files) utimesSync(join(dir, name), epoch, epoch);
  // Its npm package: the same files, and its package.json (the release workflow packs and publishes it).
  const npm = join(dist, "npm", npmPackage(target).replace("/", "-").replace(/^@/, ""));
  mkdirSync(npm, { recursive: true });
  for (const name of files) copyFileSync(join(dir, name), join(npm, name));
  writeFileSync(join(npm, "package.json"), `${JSON.stringify(npmPlatform(version, target), null, 2)}\n`);
  const file = join(dist, "release", archive(version, target));
  await $`tar --format ustar ${owner} -cf - -C ${dir} ${files} | gzip -n -9 > ${file}`;
  sums[target] = new Bun.CryptoHasher("sha256").update(readFileSync(file)).digest("hex");
  console.log(`${archive(version, target)}  ${sums[target]}`);
}
// `towerline` on npm: the launcher, which runs the binary of the target's package npm installed beside it.
const main = join(dist, "npm", "towerline");
mkdirSync(join(main, "bin"), { recursive: true });
copyFileSync(join(root, "npm", "towerline.js"), join(main, "bin", "towerline.js"));
chmodSync(join(main, "bin", "towerline.js"), 0o755);
copyFileSync(join(root, "LICENSE"), join(main, "LICENSE"));
// Its page on npm: how to install it from there, and where the rest is.
copyFileSync(join(root, "npm", "README.md"), join(main, "README.md"));
writeFileSync(join(main, "package.json"), `${JSON.stringify(npmMain(version, pkg.description), null, 2)}\n`);
writeFileSync(join(dist, "release", "checksums.txt"), checksums(version, sums));
writeFileSync(join(dist, "release", "towerline.rb"), formula(version, sums));
writeFileSync(join(dist, "notes.md"), releaseNotes);
