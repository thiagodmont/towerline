import { EXIT, type Io } from "./cli.ts";
import { AgentClient, ensureAgent } from "./client.ts";
import { savedText } from "./keys.ts";
import { folder, paths } from "./paths.ts";
import { printable } from "./printable.ts";
import { KEY_NAMES, type KeysView, type KeyView, keyProblem } from "./savedkeys.ts";
import { starter } from "./service.ts";
import type { System } from "./system.ts";

/*
 * `towerline keys` (docs/plan/targets.md › Providers' keys): the API keys that this machine's agent keeps for its cloud
 * targets. One is typed, or comes from a pipe: never an argument, which `ps` and a shell's history show.
 */

const USAGE = `usage: towerline keys [--json] | keys set <${KEY_NAMES.join("|")}> | keys test <…> | keys remove <…>`;

/** How long the agent has: it asks the provider with a key before it saves it, and its target again after. */
const TRIES_MS = 180_000;

/** The agent said nothing: what was asked of it may be done, or be done yet. */
class Unanswered extends Error {}

export async function keys(args: readonly string[], io: Io, sys: System): Promise<number> {
  const [what, name = "", ...rest] = args;
  const list = what === undefined || (what === "--json" && args.length === 1);
  if (!list && (!["set", "test", "remove"].includes(what) || !KEY_NAMES.includes(name) || rest.length > 0)) {
    // What was typed isn't repeated: it may be the key.
    const typed = what === "set" && rest.length > 0 ? "a key is never an argument: it is asked for\n" : "";
    io.err(`${typed === "" ? "" : `towerline keys: ${typed}`}towerline keys: ${USAGE}\n`);
    return EXIT.usage;
  }
  const dir = folder(sys.env, sys.platform, sys.home);
  try {
    await ensureAgent(dir, { self: sys.self, start: starter(sys) });
    const client = new AgentClient(paths(dir).socket);
    const ask = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
      const res = await client.request(method, path, body, AbortSignal.timeout(TRIES_MS)).catch((error: Error) => {
        throw new Unanswered(
          error.name === "TimeoutError" ? `the agent didn't answer in ${TRIES_MS / 60_000} minutes` : error.message,
        );
      });
      const said = (await res.json()) as T & { error?: string };
      if (res.ok) return said;
      throw new Error(
        res.status === 404 && said.error?.startsWith("no such endpoint")
          ? "the agent is from before this: `towerline agent restart`"
          : (said.error ?? `the agent answered ${res.status}`),
      );
    };
    if (list) {
      const view = await ask<KeysView>("GET", "/v1/keys");
      io.out(what === "--json" ? `${JSON.stringify(view)}\n` : keysText(view));
      return EXIT.ok;
    }
    if (what === "remove") {
      const its = await ask<KeyView>("POST", `/v1/keys/${name}/remove`);
      io.err(`✓ The key of ${name} is forgotten here. ${nowText(its)}\n`);
      return EXIT.ok;
    }
    if (what === "test") {
      const { why } = await ask<{ why: string | null }>("POST", `/v1/keys/${name}/test`);
      if (why !== null) throw new Error(printable(why));
      io.err(`✓ ${name} takes the key saved here, and a job could run there\n`);
      return EXIT.ok;
    }
    // Asked first: an agent that keeps none is known before anything is typed.
    const { keys: all } = await ask<KeysView>("GET", "/v1/keys");
    const before = all.find((one) => one.name === name)?.saved;
    const key = await typed(name, io, sys);
    if (key === undefined) throw new Error("nothing was saved");
    const wrong = keyProblem(key);
    if (wrong !== undefined) throw new Error(`nothing was saved: ${wrong}`);
    io.err(`Trying it with ${name}…\n`);
    const its = await ask<KeyView>("POST", `/v1/keys/${name}`, { key }).catch((error: Error) => {
      throw new Error(
        error instanceof Unanswered
          ? `${error.message}: it may save it still, and \`towerline keys\` says whether it did`
          : `nothing was saved: ${printable(error.message)}`,
      );
    });
    const ends = its.saved?.ends == null ? "" : ` (it ends in ${its.saved.ends})`;
    io.err(`✓ ${name} takes it, and it is saved here${ends}${before == null ? "" : ", in place of the one before"}\n`);
    if (its.set)
      io.err(`  \`${its.variable}\` is set where the agent started too: it isn't used while one is saved here\n`);
    if (!its.on)
      io.err(
        `  ${name} isn't on here yet: \`towerline config add targets ${name}\`, then \`towerline agent restart\`\n`,
      );
    else if (its.unavailable !== undefined) io.err(`  But no job can run there now: ${printable(its.unavailable)}\n`);
    return EXIT.ok;
  } catch (error) {
    io.err(`towerline keys: ${(error as Error).message}\n`);
    return EXIT.error;
  }
}

/** The key that is typed, not shown, or that a pipe gives; nothing when there is none. */
async function typed(name: string, io: Io, sys: System): Promise<string | undefined> {
  if (!sys.terminal("stdin")) return (await sys.line())?.trim() || undefined;
  io.err(`The API key of ${name}. It isn't shown as you type or paste it: `);
  const key = (await sys.secret())?.trim();
  io.err("\n");
  return key || undefined;
}

/** What is used once none is saved here. */
function nowText({ name, variable, set }: KeyView): string {
  return set ? `The one in \`${variable}\` is used now` : `\`${name}\`'s own sign-in is used now, when there is one`;
}

/** Each provider's key, a line each. */
export function keysText({ keys: all }: KeysView): string {
  const lines = all.map((key): string => {
    const { name, variable, set, saved, on } = key;
    const where =
      saved === null
        ? set
          ? `in \`${variable}\``
          : `none: its CLI's own sign-in is used, when there is one (\`towerline keys set ${name}\` saves one)`
        : saved.why !== undefined
          ? `saved here, and can't be read: ${printable(saved.why)}`
          : `${savedText(saved).replace("the key ", "")}${set ? ` (\`${variable}\` isn't used)` : ""}`;
    return `${name.padEnd(9)} ${where}${on ? "" : "; not turned on"}\n`;
  });
  return lines.join("");
}
