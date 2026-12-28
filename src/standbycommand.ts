import type { RouterView } from "./beats.ts";
import type { Io } from "./cli.ts";
import { AgentClient } from "./client.ts";
import { DEFAULT_PORT } from "./config.ts";
import { folder, paths } from "./paths.ts";
import { printable } from "./printable.ts";
import { routerView } from "./routerview.ts";
import type { ChangeAsked, ChangeView } from "./standbychanges.ts";
import type { System } from "./system.ts";

/*
 * `towerline router add <machine>`, `use` and `remove <machine>` (docs/plan/machine-host.md › How it is asked for): what a person is
 * told and asked in a terminal. The agent does it, and says how it goes.
 */

/** How long the agent has to answer, and how often it is asked how it goes. */
const ASK_MS = 30_000;
const POLL_MS = 300;

export interface ChangeOptions {
  /** Says yes to what is about to be done, where nobody can be asked. */
  yes?: boolean;
  pollMs?: number;
}

/** Asks for it, and says each of its lines until it ended. Whether a standby is ready to take over then. */
export async function changeStandby(
  io: Io,
  sys: System,
  asked: ChangeAsked,
  { yes = false, pollMs = POLL_MS }: ChangeOptions,
): Promise<boolean> {
  const dir = folder(sys.env, sys.platform, sys.home);
  const view = await routerView(dir, sys);
  if (asked.what === "add") {
    io.err(`${plan(asked.on as string, view)}\n`);
    if (!yes) {
      if (!sys.terminal("stdin")) throw new Error("`--yes` says yes to that, where nobody can be asked");
      io.err("Go on? [y/N] ");
      if (!/^\s*y(es)?\s*$/i.test((await sys.line()) ?? "")) throw new Error("nothing was changed");
    }
  }
  const client = new AgentClient(paths(dir).socket);
  const ask = async (method: "GET" | "POST", body?: object): Promise<ChangeView> => {
    const res = await client.request(method, "/v1/router/standby", body, AbortSignal.timeout(ASK_MS));
    if (res.status === 404) throw new Error("the agent is from before this: `towerline agent restart`");
    const { change, error } = (await res.json()) as { change?: ChangeView; error?: string };
    if (change == null) throw new Error(error ?? `the agent answered ${res.status}`);
    return change;
  };
  // As with any command that is stopped, nothing goes on: the agent leaves it as it was. Only what was asked for here is stopped.
  let [since, isOver]: [number | undefined, boolean] = [undefined, false];
  const stops = () => void ask("POST", { what: "stop", since }).catch(() => {});
  const unheard = sys.onSignal(() => {
    isOver = true;
    if (since !== undefined) stops();
  });
  try {
    let change = await ask("POST", asked);
    since = change.since;
    if (isOver) stops();
    for (let said = 0; ; change = await ask("GET")) {
      if (change.since !== since) throw new Error("something else is changed meanwhile, from another place");
      for (const line of change.lines.slice(said)) io.err(`${line}\n`);
      said = change.lines.length;
      if (change.ended !== null) break;
      await Bun.sleep(pollMs);
    }
    const { ok, why } = change.ended;
    if (why !== null) throw new Error(why);
    return ok;
  } finally {
    unheard();
  }
}

/** What is about to be, for a person to say yes to. */
function plan(name: string, { hears, missing }: RouterView): string {
  const all = [...hears, ...missing.filter(({ repo }) => repo !== undefined)].map(({ project }) => printable(project));
  return [
    `This machine's standby is to be on ${name}: a second agent there, which starts while this machine is away`,
    `  It listens on the networks of ${name}, at port ${DEFAULT_PORT}, for this machine and those that ask it for jobs`,
    `  It uses the sign-ins that ${name} has, to GitHub and to your clouds: no key is sent there, and nothing is asked there`,
    `  It hears the pushes of ${all.length === 0 ? "no project yet" : all.join(", ")}`,
    ...missing
      .filter(({ repo }) => repo === undefined)
      .map(({ project, why }) => `  not those of ${printable(project)}: ${printable(why)}`),
    `This machine believes how the standby's jobs ended and what they gave: whoever may use ${name} can change that`,
    `While ${name} sleeps or is off, nothing takes over`,
  ].join("\n");
}
