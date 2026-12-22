/**
 * Stands in for Docker, and for Apple's `container`: `engine.ts <folder> <its arguments>`. It says each command in the
 * folder's `asked`, doesn't run while a file `down` is there, and runs a container's program on this machine, from the
 * folders it is given and with the environment it is given alone.
 */
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Puts both programs in a new folder `bin` of `dir`, for `PATH`. */
export function fakeEngines(dir: string): string {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["docker", "container"]) {
    writeFileSync(join(bin, name), `#!/bin/sh\nexec '${process.execPath}' '${import.meta.path}' '${dir}' "$@"\n`);
    chmodSync(join(bin, name), 0o755);
  }
  return bin;
}

if (import.meta.main) {
  const [dir, ...args] = process.argv.slice(2) as [string, ...string[]];
  appendFileSync(join(dir, "asked"), `${args.join(" ")}\n`);
  if (existsSync(join(dir, "down"))) process.exit(1);
  if (args[0] === "info") console.log("linux []");
  if (args[0] === "image" && args[1] === "inspect") process.exit(1);
  if (args[0] === "run") {
    const given = (flag: string) => args.flatMap((arg, i) => (arg === flag ? [args[i + 1] as string] : []));
    const folder = (name: string) => {
      const mount = given("--mount").find((m) => m.includes(`target=/towerline/${name}`)) as string;
      return /source=([^,]*)/.exec(mount)?.[1] as string;
    };
    const spec = JSON.parse(readFileSync(join(folder("run"), "steps.json"), "utf8"));
    const here = join(folder("run"), "here.json");
    writeFileSync(here, JSON.stringify({ ...spec, result: join(folder("run"), "result.json") }));
    const { exitCode } = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "..", "..", "src", "main.ts"), "steps", here],
      {
        cwd: folder("job"),
        env: { PATH: process.env.PATH, ...Object.fromEntries(given("--env").map((e) => e.split(/=(.*)/s))) },
        stdio: ["ignore", "inherit", "inherit"],
      },
    );
    process.exit(exitCode);
  }
}
