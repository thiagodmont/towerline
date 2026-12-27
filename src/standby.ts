import { readFileSync } from "node:fs";
import { labelList, labelsProblem } from "./labels.ts";
import type { MachineView } from "./machines.ts";
import { MACHINE_NAME } from "./routing.ts";

/*
 * A standby (docs/plan/standby.md): an agent that stands in for a router that is away. The router's machine, and the
 * others that run its jobs, are known to it and never there, so what only they may run waits for them.
 */

/** One of the user's machines, as the router says it: what a job is placed by. */
export interface Machine {
  name: string;
  system: string;
  arch: string;
  slots: number;
  /** Whether it can make a container for a job, as it last said. */
  containers: boolean;
  labels: string[];
}

/** Another machine of the router's: with the repositories whose jobs it may run, by their addresses, when not any. */
export interface OtherMachine extends Machine {
  projects: string[] | null;
}

/** What a standby knows of the router it stands in for: `standby.json` in its folder makes its agent one. */
export interface StandsFor {
  router: Machine;
  machines: OtherMachine[];
}

/** How many machines a router says at most. */
const MOST_MACHINES = 100;

/** A system or a processor, as a machine says its own. */
const A_KIND = /^[a-z0-9_]{1,20}$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** One machine as it is said, checked, or what is wrong with it. */
function parseMachine(value: unknown): Machine | string {
  if (!isObject(value)) return "a machine is said as an object";
  const { name, system, arch, slots, containers, labels } = value;
  if (typeof name !== "string" || !MACHINE_NAME.test(name)) return "a machine's `name` is letters, digits and `-`";
  if (![system, arch].every((word) => typeof word === "string" && A_KIND.test(word)))
    return `\`${name}\` says its \`system\` and its \`arch\``;
  if (!Number.isSafeInteger(slots) || (slots as number) < 0) return `\`${name}\` says its \`slots\`, 0 or more`;
  if (typeof containers !== "boolean") return `\`${name}\` says whether it makes \`containers\``;
  const wrong = labelsProblem(labels);
  if (wrong !== undefined) return `\`${name}\`: ${wrong}`;
  return {
    name,
    system: system as string,
    arch: arch as string,
    slots: slots as number,
    containers,
    labels: labelList(labels as string[]),
  };
}

/** What a router says of itself and its machines, checked, or what is wrong with it. */
export function parseStandsFor(value: unknown): StandsFor | string {
  if (!isObject(value)) return "it isn't an object";
  const router = parseMachine(value.router);
  if (typeof router === "string") return `\`router\`: ${router}`;
  const { machines: said } = value;
  if (!Array.isArray(said) || said.length > MOST_MACHINES) return `\`machines\` is a list of ${MOST_MACHINES} at most`;
  const machines: OtherMachine[] = [];
  for (const one of said) {
    const machine = parseMachine(one);
    if (typeof machine === "string") return `\`machines\`: ${machine}`;
    const projects = (one as Record<string, unknown>).projects ?? null;
    if (projects !== null && !(Array.isArray(projects) && projects.every((repo) => typeof repo === "string")))
      return `\`machines\`: \`${machine.name}\`: \`projects\` is a list of repositories' addresses`;
    machines.push({ ...machine, projects });
  }
  return { router, machines };
}

/** Whom the agent of this folder stands in for (`Paths.standby`): no one, unless the file is there. Throws when it can't be read. */
export function readStandsFor(file: string): StandsFor | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return undefined;
    throw error;
  }
  let said: StandsFor | string;
  try {
    said = parseStandsFor(JSON.parse(text));
  } catch (error) {
    said = (error as Error).message;
  }
  if (typeof said === "string") throw new Error(`\`${file}\` doesn't say whom this standby stands in for: ${said}`);
  return said;
}

/** The router's other machines as its own list has them, none of them there. */
export function machinesAway({ machines }: StandsFor, version: string): MachineView[] {
  return machines.map(({ name, system, arch, slots, containers, labels, projects }) => ({
    ...{ name, system, arch, slots, containers, labels, projects, version },
    role: { router: false, runner: true },
    here: false,
    connected: false,
    seenAt: null,
    used: null,
    running: [],
    mayPush: null,
    upgrade: null,
  }));
}
