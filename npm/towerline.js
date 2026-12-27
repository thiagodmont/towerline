#!/usr/bin/env node
// Towerline on npm: runs this platform's binary, from the package npm installed for it (`@towerline/<os>-<cpu>`, an
// optional dependency of `towerline`). As `towerline run` itself: its exit code is the binary's, SIGTERM and SIGHUP
// are passed on, and Ctrl-C is left to the terminal, which sends it to the binary too. The binary starts its agent
// from its own path, which an upgrade keeps.
"use strict";

const { spawn } = require("node:child_process");

const target = `${process.platform}-${process.arch}`;
let binary;
try {
  binary = require.resolve(`@towerline/${target}/towerline`);
} catch {
  process.stderr.write(
    `towerline: no binary for ${target}: the package @towerline/${target} isn't installed (npm installs it with ` +
      "towerline where there is one: macOS and Linux, on arm64 and x64; installing with --omit=optional leaves it out)\n",
  );
  process.exit(125);
}

// Before the binary starts: a signal that came in between would end this process alone and leave the binary running.
// (A signal's listener only runs after all of this file did, so `child` is there.)
for (const signal of ["SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
// The terminal sends Ctrl-C to the whole group: the binary has it already, and says how it ended.
process.on("SIGINT", () => {});
const child = spawn(binary, process.argv.slice(2), { stdio: "inherit" });
child.on("error", (error) => {
  // The binary is there: on Linux what isn't is what starts it, glibc's own loader.
  const why = error.code === "ENOENT" && process.platform === "linux";
  process.stderr.write(
    `towerline: can't run ${binary}: ${why ? "it needs glibc, as Debian and Ubuntu have, and Alpine doesn't" : error.message}\n`,
  );
  process.exit(125);
});
child.on("exit", (code, signal) => {
  if (signal === null) process.exit(code ?? 125);
  // Ended by a signal: this process ends by it too, so whoever started it sees the same.
  process.removeAllListeners(signal);
  process.kill(process.pid, signal);
});
