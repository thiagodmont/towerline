import { type RouterView, readStarter, type StandbyView } from "./beats.ts";
import { writeSecret } from "./certificate.ts";
import { EXIT, type Io } from "./cli.ts";
import { AgentClient, ensureAgent } from "./client.ts";
import { ago } from "./history.ts";
import { folder, type Paths, paths } from "./paths.ts";
import { printable } from "./printable.ts";
import { starter } from "./service.ts";
import type { System } from "./system.ts";

/*
 * `towerline router` (docs/plan/cloudflare.md › Setting it up): how the pushes of the watched branches are routed, by this
 * machine or, while it is away, by its standby.
 */

const USAGE = "usage: towerline router [status] [--json] | router pause | router resume";

/** How long the agent has to ask its starter: a beat's answer, and what goes with it. */
const ASK_MS = 30_000;

export async function router(
  args: readonly string[],
  io: Io,
  sys: System,
  now: () => number = Date.now,
): Promise<number> {
  const words = args.filter((word) => word !== "--json");
  const [what = "status"] = words;
  const json = args.length > words.length;
  if (words.length > 1 || !["status", "pause", "resume"].includes(what) || (json && what !== "status")) {
    io.err(`towerline router: ${USAGE}\n`);
    return EXIT.usage;
  }
  const dir = folder(sys.env, sys.platform, sys.home);
  try {
    if (what === "status") {
      let view = await routerView(dir, sys);
      // It may have been set up a moment ago, or the agent has just started: it hasn't heard of it yet.
      const { standby } = view;
      if (standby === null || (standby.heard === null && standby.wrong === null))
        view = await routerView(dir, sys, true);
      io.out(json ? `${JSON.stringify(view)}\n` : routerText(view, now()));
      return EXIT.ok;
    }
    const paused = what === "pause";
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
    return EXIT.ok;
  } catch (error) {
    io.err(`towerline router: ${(error as Error).message}\n`);
    return EXIT.error;
  }
}

/** What the agent says of its standby; once it asked its starter now, with `ask`. */
export async function routerView(dir: string, sys: System, ask = false): Promise<RouterView> {
  await ensureAgent(dir, { self: sys.self, start: starter(sys) });
  const client = new AgentClient(paths(dir).socket);
  const res = await client.request(ask ? "POST" : "GET", "/v1/router", undefined, AbortSignal.timeout(ASK_MS));
  if (res.status === 404) throw new Error("the agent is from before this: `towerline agent restart`");
  if (!res.ok) throw new Error(((await res.json()) as { error?: string }).error ?? `the agent answered ${res.status}`);
  return (await res.json()) as RouterView;
}

/** Keeps whether its standby is to take over: said to the starter with the next beat. */
export function pauses(p: Paths, paused: boolean): void {
  const at = readStarter(p.starter);
  if (at === undefined) throw new Error("no standby is set up from this machine");
  writeSecret(p.starter, `${JSON.stringify({ ...at, paused })}\n`);
}

/** Whose the pushes are now, how the standby is, and which projects it doesn't hear. */
export function routerText({ takes, standby, hears, missing }: RouterView, now: number): string {
  if (standby === null) return "pushes: this machine's\nstandby: none is set up\n";
  const { address, heard, wrong, stands } = standby;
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
    `standby: ${standbyText(standby, now)}`,
    ...(address === null
      ? []
      : [`starter: ${address}${heard === null ? "" : `, which answered ${ago(now - heard)} ago`}`]),
    ...(hears.length === 0
      ? []
      : [`hears: the pushes of ${hears.map(({ project }) => printable(project)).join(", ")}`]),
    ...missing.map(({ project, why }) => `doesn't hear: those of ${printable(project)}: ${why}`),
  ];
  return `${lines.join("\n")}\n`;
}

function standbyText({ wrong, paused, stands, owes, prepared }: StandbyView, now: number): string {
  if (wrong !== null) return `not known: its starter doesn't answer (${printable(wrong)})`;
  if (stands !== null) {
    const there = `there for ${ago(now - stands.since)}`;
    return stands.why === null ? there : `${there}, and it doesn't work: ${printable(stands.why)}`;
  }
  const gives = owes ? "; what it did is on its way here" : "";
  if (paused) return `paused: it takes over no more, until \`towerline router resume\`${gives}`;
  if (prepared === null) return `not ready yet: it is being prepared${gives}`;
  if (prepared.why !== null) return `it can't start: ${printable(prepared.why)}${gives}`;
  return `ready, with Towerline ${printable(prepared.version)}${gives}`;
}
