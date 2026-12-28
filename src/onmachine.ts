import type { AgentInfo } from "./api.ts";
import { AgentClient, ensureAgent } from "./client.ts";
import type { MachinesView } from "./machines.ts";
import { paths } from "./paths.ts";
import { printable } from "./printable.ts";
import { asMachine, HERE, MACHINE, sameName, TARGET_NAMES } from "./routing.ts";
import { starter } from "./service.ts";
import type { System } from "./system.ts";

/*
 * A run on one machine of the user's, by its name (docs/plan/machines.md › One run on one machine): a name is only ever said on a
 * command line, never in a project's settings.
 */

/** The target that `--on` says, and the one machine it is for when it says a machine's name; or why it says nothing there is. */
export type On = { on: string; onMachine?: string } | { why: string; code: 2 | 125 };

/**
 * What `--on` says, by the machines that this one's agent knows. A target's name is that target, whatever a machine is called:
 * `machine:github` is the machine.
 */
export async function onMachine(on: string, sys: System, dir: string): Promise<On> {
  const alone = on.startsWith(asMachine(""));
  if (!alone && (on === HERE || TARGET_NAMES.includes(on))) return { on };
  const name = alone ? on.slice(asMachine("").length) : on;
  const called = `\`${printable(name)}\``;
  let machines: MachinesView["machines"];
  /** Its agent's version, when that one doesn't know jobs for one machine. */
  let old: string | undefined;
  try {
    const { targets = [], version } = await ensureAgent(dir, { self: sys.self, start: starter(sys) });
    // One that this version doesn't know is the agent's to know.
    if (!alone && targets.some((target) => target.name === on)) return { on };
    const client = new AgentClient(paths(dir).socket);
    const ask = async <T>(path: string) => {
      const res = await client.request("GET", path, undefined, AbortSignal.timeout(10_000));
      const said = (await res.json()) as Partial<T> & { error?: string };
      if (!res.ok) throw new Error(said.error ?? `it answered ${res.status}`);
      return said;
    };
    machines = (await ask<MachinesView>("/v1/machines")).machines ?? [];
    // Asked before anything is queued: it would drop the name, and have started the job on any machine by when that is seen.
    const knows = await ask<AgentInfo>(`/v1/agent?${new URLSearchParams({ machine: name })}`);
    if (knows.onMachine === undefined) old = version;
  } catch (error) {
    const why = printable((error as Error).message);
    return { why: `couldn't ask the agent whether ${called} is one of your machines: ${why}`, code: 125 };
  }
  const its = machines.find((m) => sameName(m.name, name));
  if (its?.here === true) return { on: HERE };
  // Where a job goes is its router's to say, and a run here is in this machine's own queue.
  const router = machines.find(({ role }) => role.router);
  if (router?.here === false) {
    const why = `this machine runs jobs for ${router.name}, which knows the machines: \`--on ${printable(on)}\` is for a run there`;
    return { why, code: 2 };
  }
  const names = `machines: ${machines.map((m) => m.name).join(", ")}`;
  if (its === undefined && alone) return { why: `no machine is called ${called} (${names})`, code: 2 };
  if (its === undefined) {
    const there = `targets: ${[HERE, ...TARGET_NAMES].join(", ")}; ${names}`;
    return { why: `no target and no machine is called ${called} (${there})`, code: 2 };
  }
  if (old !== undefined) {
    const until = "restart it into this version once nothing runs or waits (`towerline agent restart`)";
    const why = `the agent (Towerline ${old}) doesn't know jobs for one machine, and would run it on any: ${until}`;
    return { why, code: 125 };
  }
  return { on: MACHINE, onMachine: its.name };
}
