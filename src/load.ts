import { existsSync } from "node:fs";
import { writeSecret } from "./certificate.ts";
import type { Io } from "./cli.ts";
import { AgentClient } from "./client.ts";
import { type Copy, putBack, putHeads } from "./copy.ts";
import type { Asked } from "./made.ts";
import { folder, ownFolder, type Paths, paths } from "./paths.ts";
import { headsOf, isObject, parseStandsFor, type StandsFor } from "./standby.ts";
import type { System } from "./system.ts";

/*
 * What whoever keeps a standby runs beside its agent (docs/plan/standby.md › Three parts), with JSON on stdin and stdout:
 * `towerline standby load` fills its folder before the agent starts, `towerline standby look` asks the agent for its
 * copies, and `towerline standby machine` gives it what a machine of the router's asks (docs/plan/standby-machines.md). Not for
 * people to run.
 */

/** What a folder is filled with: whom its agent stands in for, and the last copy there is of the one before it. */
export interface Load {
  standsFor: StandsFor;
  copy?: Copy;
}

/** A copy as a look gave it, checked, or what is wrong with it. */
export function parseCopy(value: unknown): Copy | string {
  if (!isObject(value) || typeof value.state !== "string") return "a copy has the queue's `state`";
  const { state, heads, asked } = value;
  if (!isObject(heads) || !Object.values(heads).every((its) => headsOf(its) !== undefined))
    return "a copy's `heads` says each repository's branches";
  const isAsked = (one: unknown): one is Asked => isObject(one) && typeof one.key === "string";
  if (!Array.isArray(asked) || !asked.every(isAsked)) return "a copy's `asked` is a list of computers";
  return { state, heads: heads as Copy["heads"], asked };
}

export function parseLoad(value: unknown): Load | string {
  if (!isObject(value)) return "it isn't a JSON object";
  const standsFor = parseStandsFor(value.standsFor);
  if (typeof standsFor === "string") return `\`standsFor\`: ${standsFor}`;
  if (value.copy === undefined) return { standsFor };
  const copy = parseCopy(value.copy);
  return typeof copy === "string" ? copy : { standsFor, copy };
}

/**
 * Git reads over https there, signed in with the token of the agent's environment: it has no key for ssh, whatever a
 * project's address says.
 */
const GITCONFIG = `[credential "https://github.com"]
	helper =
	helper = "!f() { echo username=x-access-token; echo \\"password=$GH_TOKEN\\"; }; f"
[url "https://github.com/"]
	insteadOf = git@github.com:
	insteadOf = ssh://git@github.com/
`;

/** Fills a folder that has no queue yet, for a standby's agent to start in. Throws when it can't. */
export function load(p: Paths, { standsFor, copy }: Load): void {
  ownFolder(p);
  if (existsSync(p.state)) throw new Error(`\`${p.dir}\` has a queue already: a standby's folder starts empty`);
  // The router's clouds, limited as they are there: such a limit is often there to spend less.
  const { targets, most, size } = standsFor;
  writeSecret(p.config, `${JSON.stringify({ slots: 0, targets, most, size })}\n`);
  writeSecret(p.gitconfig, GITCONFIG);
  if (copy !== undefined) putBack(p, copy);
  // What the router dealt with, but where the standby before went on from there.
  const each = standsFor.repositories.map(({ repo, heads }) => [repo, { ...heads, ...copy?.heads[repo] }] as const);
  putHeads(p, Object.fromEntries(each));
  // The last: what makes its agent a standby.
  writeSecret(p.standby, `${JSON.stringify(standsFor)}\n`);
}

/** How long a look waits for the agent, which may be starting still. */
const STARTS_MS = 10_000;

/** Fills the standby's folder (`load`), or asks its agent (`look`, `machine`): what that says. Throws when it can't, saying why. */
export async function standbySays(p: Paths, sub: string, said: unknown, signal?: AbortSignal): Promise<string> {
  if (sub === "load") {
    const asked = parseLoad(said);
    if (typeof asked === "string") throw new Error(asked);
    load(p, asked);
    return "";
  }
  const agent = new AgentClient(p.socket);
  const until = performance.now() + STARTS_MS;
  while ((await agent.probe()) === "absent" && performance.now() < until) await Bun.sleep(50);
  const res = await agent.request("POST", `/v1/standby/${sub}`, said, signal);
  const text = await res.text();
  if (!res.ok) throw new Error(res.status === 404 ? "the agent here is no standby" : text);
  return text;
}

const USAGE = "usage: towerline standby load | look | machine, with JSON on its input\n";

export async function standby(args: readonly string[], io: Io, sys: System): Promise<number> {
  const [sub, ...rest] = args;
  if ((sub !== "load" && sub !== "look" && sub !== "machine") || rest.length > 0) {
    io.err(USAGE);
    return 2;
  }
  const p = paths(folder(sys.env, sys.platform, sys.home));
  try {
    const text = await standbySays(p, sub, JSON.parse(await sys.input()));
    if (sub !== "load") io.out(`${text}\n`);
    return 0;
  } catch (error) {
    io.err(`towerline standby ${sub}: ${(error as Error).message}\n`);
    return 1;
  }
}
