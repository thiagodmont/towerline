import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Puts programs that stand in for Docker and Apple's `container` in a new folder `bin` of `dir`, for `PATH`. */
export function fakeEngines(dir: string): string {
  const bin = join(dir, "bin");
  const program = join(import.meta.dir, "engine-program.ts");
  const quoted = [process.execPath, program, dir].map((path) => `'${path.replaceAll("'", "'\\''")}'`).join(" ");
  mkdirSync(bin, { recursive: true });
  for (const name of ["docker", "container"]) {
    writeFileSync(join(bin, name), `#!/bin/sh\nexec ${quoted} "$@"\n`);
    chmodSync(join(bin, name), 0o755);
  }
  return bin;
}
