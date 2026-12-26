import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";

/** A reader of files that waits, for those whose path has `held` in it, as macOS makes a program wait for its user. */
export interface Gate {
  /** The reader, for `FoldersOptions.cat`. */
  cat: string[];
  /** The named pipe it waits to open. */
  path: string;
  /** The files it was asked for, and its processes' ids, in order. */
  started(): string[];
  pids(): number[];
  /** Lets what waits go on, and what comes later through. */
  open(): Promise<void>;
}

/** Makes one in `dir`: opening a named pipe nobody writes to blocks as opening a file macOS asks about does. */
export async function gated(dir: string, held: string): Promise<Gate> {
  const [path, log, script] = [join(dir, "gate"), join(dir, "gate.log"), join(dir, "gate.sh")];
  if ((await Bun.spawn(["mkfifo", path]).exited) !== 0) throw new Error("no named pipe");
  writeFileSync(
    script,
    `echo "$$ $1" >> '${log}'
case "$1" in *'${held}'*) [ -e '${path}.open' ] || read -r line < '${path}' ;; esac
exec cat "$1"
`,
  );
  // Whole lines alone: the file is there, empty, before its first one is.
  const lines = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").slice(0, -1) : []);
  return {
    cat: ["/bin/sh", script],
    path,
    started: () => lines().map((line) => line.slice(line.indexOf(" ") + 1)),
    pids: () => lines().map((line) => Number.parseInt(line, 10)),
    open: async () => {
      writeFileSync(`${path}.open`, "");
      // Both ways, so this doesn't wait for a reader itself.
      const pipe = await open(path, "r+");
      await pipe.write("go\n");
      await Bun.sleep(100);
      await pipe.close();
    },
  };
}
