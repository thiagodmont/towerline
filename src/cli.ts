import { VERSION } from "./version.ts";

/** Where a command writes: results to `out`, messages to `err`. */
export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
}

/** Exit codes: 0 ok, 1 an error, 2 a mistake in how it was called. */
export const EXIT = { ok: 0, error: 1, usage: 2 } as const;

const HELP = `towerline: one queue for every project's CI jobs

Usage:
  towerline run [--name N] [--weight W] -- <command>   wait for a slot, run it, exit with its code
  towerline ls [--json]                                 what runs and waits
  towerline --version                                   this version

Not built yet: run and ls are being built (docs/PLAN.md).
`;

/** Runs the command line \`args\` (without the program's name) and says the exit code. */
export async function cli(args: readonly string[], io: Io): Promise<number> {
  const [first] = args;
  if (first === undefined || first === "--help" || first === "-h" || first === "help") {
    io.out(HELP);
    return EXIT.ok;
  }
  if (first === "--version" || first === "-v") {
    io.out(`${VERSION}\n`);
    return EXIT.ok;
  }
  if (first === "run" || first === "ls") {
    io.err(`towerline: \`${first}\` isn't built yet (docs/PLAN.md)\n`);
    return EXIT.error;
  }
  io.err(`towerline: unknown command \`${first}\`: see \`towerline --help\`\n`);
  return EXIT.usage;
}
