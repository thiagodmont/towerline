import { existsSync } from "node:fs";
import { writeSecret } from "./certificate.ts";
import type { Io } from "./cli.ts";
import { AgentClient } from "./client.ts";
import { type Copy, putBack, putHeads } from "./copy.ts";
import type { Asked } from "./made.ts";
import { folder, ownFolder, type Paths, paths } from "./paths.ts";
import { byBranch, isHead, isObject, parseStandsFor, type StandsFor } from "./standby.ts";
import type { System } from "./system.ts";

/*
 * What whoever keeps a standby runs beside its agent (docs/plan/standby.md › Three parts), with JSON on stdin and stdout:
 * `towerline standby load` fills its folder before the agent starts, and `towerline standby look` asks the agent for its
 * copies. Not for people to run.
 */

/** What a folder is filled with: whom its agent stands in for, and the last copy there is of the one before it. */
export interface Load {
  standsFor: StandsFor;
  copy?: Copy;
  /** The logs of its jobs, by their ids (`Looked.logs`). */
  logs: Record<string, string>;
}

const isTexts = (value: unknown): value is Record<string, string> =>
  isObject(value) && Object.values(value).every((text) => typeof text === "string");

/** A copy as a look gave it, checked, or what is wrong with it. */
export function parseCopy(value: unknown): Copy | string {
  if (!isObject(value) || typeof value.state !== "string") return "a copy has the queue's `state`";
  const { state, heads, asked } = value;
  if (!isObject(heads) || !Object.values(heads).every((its) => byBranch(its, isHead) !== undefined))
    return "a copy's `heads` says each repository's branches";
  const isAsked = (one: unknown): one is Asked => isObject(one) && typeof one.key === "string";
  if (!Array.isArray(asked) || !asked.every(isAsked)) return "a copy's `asked` is a list of computers";
  return { state, heads: heads as Copy["heads"], asked };
}

export function parseLoad(value: unknown): Load | string {
  if (!isObject(value)) return "it isn't a JSON object";
  const standsFor = parseStandsFor(value.standsFor);
  if (typeof standsFor === "string") return `\`standsFor\`: ${standsFor}`;
  const { logs = {} } = value;
  if (!isTexts(logs)) return "`logs` says each job's log";
  if (value.copy === undefined) return { standsFor, logs };
  const copy = parseCopy(value.copy);
  return typeof copy === "string" ? copy : { standsFor, copy, logs };
}

/** Git reads and writes over https there, signed in as `gh` is: it has no key for ssh, whatever a project's address says. */
const GITCONFIG = `[credential "https://github.com"]
	helper =
	helper = !gh auth git-credential
[url "https://github.com/"]
	insteadOf = git@github.com:
	insteadOf = ssh://git@github.com/
`;

/** Fills a folder that has no queue yet, for a standby's agent to start in. Throws when it can't. */
export function load(p: Paths, { standsFor, copy, logs }: Load): void {
  ownFolder(p);
  if (existsSync(p.state)) throw new Error(`\`${p.dir}\` has a queue already: a standby's folder starts empty`);
  writeSecret(p.config, `${JSON.stringify({ slots: 0, targets: standsFor.targets })}\n`);
  writeSecret(p.gitconfig, GITCONFIG);
  if (copy !== undefined) putBack(p, copy, logs);
  // What the router dealt with, but where the standby before went on from there.
  putHeads(p, {
    ...Object.fromEntries(standsFor.repositories.map(({ repo, heads }) => [repo, heads])),
    ...copy?.heads,
  });
  // The last: what makes its agent a standby.
  writeSecret(p.standby, `${JSON.stringify(standsFor)}\n`);
}

const USAGE = "usage: towerline standby load | look, with JSON on its input\n";

export async function standby(args: readonly string[], io: Io, sys: System): Promise<number> {
  const [sub, ...rest] = args;
  if ((sub !== "load" && sub !== "look") || rest.length > 0) {
    io.err(USAGE);
    return 2;
  }
  const p = paths(folder(sys.env, sys.platform, sys.home));
  try {
    const said = JSON.parse(await sys.input()) as unknown;
    if (sub === "load") {
      const asked = parseLoad(said);
      if (typeof asked === "string") throw new Error(asked);
      load(p, asked);
      return 0;
    }
    const res = await new AgentClient(p.socket).request("POST", "/v1/standby/look", said);
    const text = await res.text();
    if (!res.ok) throw new Error(res.status === 404 ? "the agent here is no standby" : text);
    io.out(`${text}\n`);
    return 0;
  } catch (error) {
    io.err(`towerline standby ${sub}: ${(error as Error).message}\n`);
    return 1;
  }
}
