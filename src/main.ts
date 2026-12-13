#!/usr/bin/env bun
import { cli } from "./cli.ts";

/** Writes that a pipe hasn't taken yet: exiting before they are taken would lose them (`ls --json | jq`). */
const pending: Promise<unknown>[] = [];
function write(stream: NodeJS.WriteStream, text: string): void {
  if (stream.write(text)) return;
  // Taken once it drains; a reader that went away (`| head`) takes nothing more, so that ends the wait too.
  pending.push(
    new Promise((resolve) => {
      stream.once("drain", resolve);
      stream.once("close", resolve);
      stream.once("error", resolve);
    }),
  );
}

const code = await cli(Bun.argv.slice(2), {
  out: (text) => write(process.stdout, text),
  err: (text) => write(process.stderr, text),
});
await Promise.all(pending);
process.exit(code);
