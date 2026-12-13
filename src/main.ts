#!/usr/bin/env bun
import { cli } from "./cli.ts";

const code = await cli(Bun.argv.slice(2), {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
});
process.exit(code);
