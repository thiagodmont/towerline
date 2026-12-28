import { AgentClient, ensureAgent } from "./client.ts";
import type { MachinesView } from "./machines.ts";
import { paths } from "./paths.ts";
import { printable } from "./printable.ts";
import { HERE, MACHINE, TARGET_NAMES } from "./routing.ts";
import { starter } from "./service.ts";
import type { System } from "./system.ts";

/*
 * A run on one machine of the user's, by its name (docs/plan/machines.md › One run on one machine): a name is only ever said on a
 * command line, never in a project's settings.
 */

/** The target that `--on` says, and the one machine it is for when it says a machine's name; or why it says nothing there is. */
export type On = { on: string; onMachine?: string } | { why: string; code: 2 | 125 };

/** What `--on` says, by the machines that this one's agent knows. A target's name is that target, whatever a machine is called. */
export async function onMachine(on: string, sys: System, dir: string): Promise<On> {
  if (on === HERE || TARGET_NAMES.includes(on)) return { on };
  const called = `\`${printable(on)}\``;
  let machines: MachinesView["machines"];
  try {
    const { targets = [] } = await ensureAgent(dir, { self: sys.self, start: starter(sys) });
    // One that this version doesn't know is the agent's to know.
    if (targets.some(({ name }) => name === on)) return { on };
    const client = new AgentClient(paths(dir).socket);
    const res = await client.request("GET", "/v1/machines", undefined, AbortSignal.timeout(10_000));
    const said = (await res.json()) as Partial<MachinesView> & { error?: string };
    if (said.machines === undefined) throw new Error(said.error ?? `it answered ${res.status}`);
    machines = said.machines;
  } catch (error) {
    const why = printable((error as Error).message);
    return { why: `couldn't ask the agent whether ${called} is one of your machines: ${why}`, code: 125 };
  }
  const its = machines.find(({ name }) => name.toLowerCase() === on.toLowerCase());
  if (its?.here === true) return { on: HERE };
  // Where a job goes is its router's to say, and a run here is in this machine's own queue.
  const router = machines.find(({ role }) => role.router);
  if (router?.here === false) {
    const why = `this machine runs jobs for ${router.name}, which knows the machines: \`--on ${printable(on)}\` is for a run there`;
    return { why, code: 2 };
  }
  if (its !== undefined) return { on: MACHINE, onMachine: its.name };
  const names = machines.map(({ name }) => name).join(", ");
  const there = `targets: ${[HERE, ...TARGET_NAMES].join(", ")}; machines: ${names}`;
  return { why: `no target and no machine is called ${called} (${there})`, code: 2 };
}
