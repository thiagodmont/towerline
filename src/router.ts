import type { RouterView, StandbyView } from "./beats.ts";
import { EXIT, type Io } from "./cli.ts";
import { addCloudflare, type Made, readMade, removeCloudflare, type SetUpOptions } from "./cloudflare/setup.ts";
import { ago } from "./history.ts";
import { folder, paths } from "./paths.ts";
import { printable } from "./printable.ts";
import { pauses, routerView } from "./routerview.ts";
import type { System } from "./system.ts";
import { VERSION } from "./version.ts";

/*
 * `towerline router` (docs/plan/cloudflare.md › Setting it up): how the pushes of the watched branches are routed, by this
 * machine or, while it is away, by its standby.
 */

const USAGE = [
  "usage: towerline router [status] [--json] | router pause | router resume",
  "router add cloudflare [--account <id>] [--yes] | router remove cloudflare [--force]",
].join(" | ");

/** What was asked, or nothing when it isn't one of these. */
type Asked =
  | { what: "status"; json: boolean }
  | { what: "pause" | "resume" }
  | { what: "add"; account?: string; yes: boolean }
  | { what: "remove"; force: boolean };

function parse(args: readonly string[]): Asked | undefined {
  const [what = "status", ...rest] = args[0] === "--json" ? ["status", ...args] : args;
  const flags = what === "add" || what === "remove" ? rest.slice(1) : rest;
  // Cloudflare is the one place there is.
  if (flags.length < rest.length ? rest[0] !== "cloudflare" : what === "add" || what === "remove") return undefined;
  const isOnly = (flag: string) => flags.every((one) => one === flag) && flags.length <= 1;
  if (what === "status" && isOnly("--json")) return { what, json: flags.length === 1 };
  if ((what === "pause" || what === "resume") && flags.length === 0) return { what };
  if (what === "remove" && isOnly("--force")) return { what, force: flags.length === 1 };
  if (what !== "add") return undefined;
  const at = flags.indexOf("--account");
  const [, account] = at < 0 ? [] : flags.splice(at, 2);
  if ((at >= 0 && !/^[0-9a-f]{32}$/.test(account ?? "")) || !isOnly("--yes")) return undefined;
  return { what, yes: flags.length === 1, ...(account === undefined ? {} : { account }) };
}

export async function router(
  args: readonly string[],
  io: Io,
  sys: System,
  now: () => number = Date.now,
  options: SetUpOptions = {},
): Promise<number> {
  const asked = parse(args);
  if (asked === undefined) {
    io.err(`towerline router: ${USAGE}\n`);
    return EXIT.usage;
  }
  const dir = folder(sys.env, sys.platform, sys.home);
  try {
    if (asked.what === "add") return (await addCloudflare(io, sys, { ...asked, ...options })) ? EXIT.ok : EXIT.error;
    if (asked.what === "remove") await removeCloudflare(io, sys, { ...asked, ...options });
    else if (asked.what === "status") {
      let view = await routerView(dir, sys);
      // It may have been set up a moment ago, or the agent has just started: it hasn't heard of it yet.
      const { standby } = view;
      if (standby === null || (standby.heard === null && standby.wrong === null))
        view = await routerView(dir, sys, true);
      const made = readMade(paths(dir).cloudflare);
      io.out(asked.json ? `${JSON.stringify(view)}\n` : routerText(view, now(), made));
    } else {
      const paused = asked.what === "pause";
      pauses(paths(dir), paused);
      const { standby } = await routerView(dir, sys, true);
      if (standby !== null && standby.wrong !== null)
        throw new Error(`its starter doesn't know yet, and is told once it answers: ${printable(standby.wrong)}`);
      const coming = standby?.owes === true ? ", and what it did comes back once none of its jobs runs" : "";
      io.err(
        paused
          ? `✓ The standby takes over no more, until \`towerline router resume\`${coming}\n`
          : "✓ The standby takes over again while this machine is away\n",
      );
    }
    return EXIT.ok;
  } catch (error) {
    io.err(`towerline router: ${(error as Error).message}\n`);
    return EXIT.error;
  }
}

/** Whose the pushes are now, how the standby is, and which projects it doesn't hear. */
export function routerText({ takes, standby, hears, missing }: RouterView, now: number, made?: Made): string {
  if (standby === null) {
    const left = "one was cut short: `towerline router add cloudflare` goes on, `router remove cloudflare` deletes it";
    return `pushes: this machine's\nstandby: ${made === undefined ? "none is set up" : left}\n`;
  }
  const { address, heard, wrong, stands, tokenEnds } = standby;
  const lines = [
    `pushes: ${
      takes
        ? "this machine's"
        : wrong !== null
          ? "this machine's once its starter answers, or a minute after it doesn't"
          : stands !== null
            ? "its standby's, and this machine's again in a minute"
            : "this machine's in a moment"
    }`,
    `standby: ${standbyText(standby, now, hears.length === 0)}`,
    ...(address === null
      ? []
      : [`starter: ${address}${heard === null ? "" : `, which answered ${ago(now - heard)} ago`}`]),
    ...(hears.length === 0
      ? []
      : [`hears: the pushes of ${hears.map(({ project }) => printable(project)).join(", ")}`]),
    ...missing.map(({ project, why }) => `doesn't hear: those of ${printable(project)}: ${printable(why)}`),
    ...(tokenEnds === null ? [] : [tokenText(tokenEnds - now)]),
  ];
  if (made !== undefined && made.version !== VERSION)
    lines.push(
      `its starter is Towerline ${printable(made.version)}'s: \`towerline router add cloudflare\` sends this one's`,
    );
  return `${lines.join("\n")}\n`;
}

/** How long before its GitHub token ends it is said what to do. */
const SOON_MS = 14 * 24 * 3600_000;

function tokenText(left: number): string {
  const when = left <= 0 ? "has ended" : `ends in ${ago(left)}`;
  const next = left < SOON_MS ? ": make another, and `towerline router add cloudflare` takes it" : "";
  return `its GitHub token ${when}${next}`;
}

function standbyText({ wrong, paused, stands, owes, prepared }: StandbyView, now: number, isDeaf: boolean): string {
  if (wrong !== null) return `not known: its starter doesn't answer (${printable(wrong)})`;
  if (stands !== null) {
    const there = `there for ${ago(now - stands.since)}`;
    return stands.why === null ? there : `${there}, and it doesn't work: ${printable(stands.why)}`;
  }
  const gives = owes ? "; what it did is on its way here" : "";
  if (paused) return `paused: it takes over no more, until \`towerline router resume\`${gives}`;
  if (prepared === null) return `not ready yet: it is being prepared${gives}`;
  if (prepared.why !== null) return `it can't start: ${printable(prepared.why)}${gives}`;
  return `ready, with Towerline ${printable(prepared.version)}${isDeaf ? ", but it hears no push" : ""}${gives}`;
}
