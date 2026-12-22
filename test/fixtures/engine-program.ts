/**
 * Stands in for Docker, and for Apple's `container`: `engine-program.ts <folder> <its arguments>` (`fakeEngines`). It
 * says each command in the folder's `asked`, doesn't run while a file `down` is there, and runs a container's program on
 * this machine, from the folders it is given and with the environment it is given alone.
 */
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [dir, ...args] = process.argv.slice(2) as [string, ...string[]];
appendFileSync(join(dir, "asked"), `${args.join(" ")}\n`);
if (existsSync(join(dir, "down"))) process.exit(1);
if (args[0] === "version") console.log("linux");
if (args[0] === "info") console.log("[]");
if (args[0] === "image") {
  // It has those it downloaded, by one id.
  const has = existsSync(join(dir, "image"));
  if (args[1] === "inspect" && !has) process.exit(1);
  if (args[1] === "inspect") console.log('[{"Id":"sha256:aa","id":"aa"}]');
  if (args[1] === "ls") console.log(process.platform === "darwin" ? "[]" : "");
  if (args[1] === "rm") rmSync(join(dir, "image"));
}
if (args[0] === "pull" || args[1] === "pull") writeFileSync(join(dir, "image"), "");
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
