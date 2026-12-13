#!/usr/bin/env bun
import { cli } from "./cli.ts";

/**
 * The streams a pipe hasn't taken everything from yet, and when it will have: exiting before would lose what is left
 * (`ls --json | jq`). One wait a stream: a drain means it took all it was given.
 */
const waits = new Map<NodeJS.WriteStream, Promise<void>>();
function write(stream: NodeJS.WriteStream, text: string): void {
  if (stream.write(text) || waits.has(stream)) return;
  waits.set(
    stream,
    new Promise((resolve) => {
      // A reader that went away (`| head`) takes nothing more: that ends the wait too.
      const settle = () => {
        for (const event of ["drain", "close", "error"]) stream.off(event, settle);
        waits.delete(stream);
        resolve();
      };
      for (const event of ["drain", "close", "error"]) stream.once(event, settle);
    }),
  );
}

const code = await cli(Bun.argv.slice(2), {
  out: (text) => write(process.stdout, text),
  err: (text) => write(process.stderr, text),
});
await Promise.all(waits.values());
process.exit(code);
