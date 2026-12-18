import { rmSync } from "node:fs";
import type { AgentInfo } from "./api.ts";
import { writeSecret } from "./certificate.ts";
import { EXIT, type Io } from "./cli.ts";
import { AgentClient } from "./client.ts";
import { BadChange, type Config, type ConfigChange, changeConfig, readConfig } from "./config.ts";
import { join, parseLine } from "./link.ts";
import { type About, runningJobs } from "./machines.ts";
import { systemsOf } from "./model.ts";
import { folder, ownFolder, type Paths, paths } from "./paths.ts";
import { type Role, roleOf, roleText } from "./role.ts";
import { CLOUD_NAMES, cloudTargetNames, KEY_VARS, LOCAL, MACHINE } from "./routing.ts";
import type { System } from "./system.ts";
import { VERSION } from "./version.ts";

/** One setting: its value, whether `config.json` says it (else its default), and the one the agent runs with. */
export interface Setting<T> {
  value: T;
  set: boolean;
  /** Null when no agent runs, or it doesn't say. */
  running: T | null;
}

/** This machine's settings, as `towerline config --json` says them. */
export interface ConfigView {
  schema: 1;
  /** Where `config.json` is, there or not. */
  file: string;
  /** What this machine is now: by the slots its agent runs with, or the file's when none runs. */
  role: Role;
  slots: Setting<number>;
  targets: Setting<string[]>;
  /** The variable each provider's key is in, by provider: its name, never the key. */
  keys: Record<string, Setting<string>>;
  /** Where it listens for other machines; null: nowhere. */
  listen: Setting<string | null>;
  /** The router it runs jobs for; null: none. */
  router: Setting<string | null>;
  /** The variable that says the agent's targets over the file, when one does (`TOWERLINE_TARGETS`). */
  targetsOver: string | null;
  /** Whether the agent runs with other settings than these, and takes these once restarted. */
  restart: boolean;
}

/** The settings in `config.json`, beside those the agent `info` is of runs with. A file that is wrong is thrown. */
export function configView(p: Paths, info?: AgentInfo): ConfigView {
  const config = readConfig(p);
  const known = info?.targets;
  const targets: Setting<string[]> = {
    value: cloudTargetNames({}, config.targets),
    set: config.targets !== undefined,
    running: known?.map((t) => t.name).filter((name) => name !== LOCAL && name !== MACHINE) ?? null,
  };
  const keys = Object.fromEntries(
    Object.entries(KEY_VARS).map(([name, variable]): [string, Setting<string>] => [
      name,
      {
        value: config.keys?.[name] ?? variable,
        set: config.keys?.[name] !== undefined,
        running: known?.find((t) => t.name === name)?.key?.variable ?? null,
      },
    ]),
  );
  const slots = { value: config.slots, set: config.slotsFrom !== "default", running: info?.slots ?? null };
  // Null is a value here (none): with no agent, or one from before these, what runs is the same as what is set.
  const among = (name: "listen" | "router"): Setting<string | null> => ({
    value: config[name] ?? null,
    set: config[name] !== undefined,
    running: info === undefined ? null : (info[name]?.address ?? null),
  });
  const [listen, router] = [among("listen"), among("router")];
  const targetsOver = info?.targetsFrom === "TOWERLINE_TARGETS" ? info.targetsFrom : null;
  // A name Towerline has no target of is left out by every agent: a restart changes nothing about it.
  const wanted = targets.value.filter((name) => CLOUD_NAMES.includes(name));
  const restart =
    differs(slots) ||
    (targetsOver === null && targets.running !== null && !sameNames(wanted, targets.running)) ||
    Object.values(keys).some(differs) ||
    (info !== undefined && (listen.value !== listen.running || router.value !== router.running));
  return {
    schema: 1,
    file: p.config,
    role: info?.role ?? roleOf(slots.running ?? slots.value, router.value ?? undefined),
    slots,
    targets,
    keys,
    listen,
    router,
    targetsOver,
    restart,
  };
}

function differs<T>({ value, running }: Setting<T>): boolean {
  return running !== null && running !== value;
}

function sameNames(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((name) => b.includes(name));
}

/** The settings in words, a line each. */
export function configText(view: ConfigView): string {
  const line = <T>(name: string, { value, set, running }: Setting<T>, say: (v: T) => string, over = false) => {
    const now = running !== null && say(running) !== say(value) ? `; the agent runs with ${say(running)}` : "";
    return `${name}: ${say(value)}${set ? "" : " (the default)"}${now}${over ? ", as TOWERLINE_TARGETS said where it started" : ""}\n`;
  };
  const none = (name: string, { value, set }: Setting<string | null>) =>
    `${name}: ${value ?? "none"}${set ? "" : " (the default)"}\n`;
  const names = (list: string[]) => (list.length === 0 ? "none" : list.join(","));
  return (
    `role: ${roleText(view.role)}\n` +
    line("slots", view.slots, String) +
    line("targets", view.targets, names, view.targetsOver !== null) +
    Object.entries(view.keys)
      .map(([name, key]) => line(`keys.${name}`, key, String))
      .join("") +
    none("listen", view.listen) +
    none("router", view.router) +
    `file: ${view.file}\n`
  );
}

const USAGE = "usage: towerline config [--json] | config set <setting> <value> | config unset <setting>";
const SETTINGS = ["slots", "targets", ...Object.keys(KEY_VARS).map((name) => `keys.${name}`), "listen", "router"];

/** The change `set <setting> <value>` or `unset <setting>` asks for (`value` undefined), or what is wrong with it. */
function changeOf(setting: string, value: string | undefined): ConfigChange | string {
  if (!SETTINGS.includes(setting)) return `no setting is called \`${setting}\` (${SETTINGS.join(", ")})`;
  if (setting === "slots") {
    if (value === undefined) return { slots: null };
    return /^[0-9]+$/.test(value) ? { slots: Number(value) } : "`slots` is a whole number, 0 or more";
  }
  if (setting === "targets") {
    if (value === undefined) return { targets: null };
    const names = value.split(",").map((name) => name.trim());
    return { targets: value.trim() === "none" ? [] : names };
  }
  if (setting === "listen" || setting === "router") return { [setting]: value?.trim() ?? null };
  return { keys: { [setting.slice("keys.".length)]: value ?? null } };
}

/** `towerline config`: says this machine's settings, or changes one of them. It starts no agent. */
export async function configure(args: readonly string[], io: Io, sys: System): Promise<number> {
  const p = paths(folder(sys.env, sys.platform, sys.home));
  const json = args.includes("--json");
  const [what, ...rest] = args.filter((arg) => arg !== "--json");
  const usage = (why: string) => {
    io.err(`towerline config: ${why}\n`);
    return EXIT.usage;
  };
  const client = new AgentClient(p.socket);
  const show = (view: ConfigView) => io.out(json ? `${JSON.stringify(view)}\n` : configText(view));
  const restart = (view: ConfigView) => {
    if (view.restart) {
      io.err("towerline config: the agent takes them once restarted: `towerline agent restart` (after its jobs end)\n");
    }
  };
  try {
    if (what === undefined) {
      const view = configView(p, await client.info());
      show(view);
      restart(view);
      return EXIT.ok;
    }
    const expected = what === "set" ? 2 : what === "unset" ? 1 : undefined;
    if (expected === undefined || rest.length !== expected) return usage(USAGE);
    const change = changeOf(rest[0] as string, rest[1]);
    if (typeof change === "string") return usage(change);
    const view = await apply(p, client, change);
    show(view);
    restart(view);
    if (rest[0] === "router" && what === "set" && view.router.running === null && !view.restart) {
      io.err(
        "towerline config: joined. No agent runs here yet: `towerline agent install` keeps one running (macOS), or run `towerline agent`\n",
      );
    }
    return EXIT.ok;
  } catch (error) {
    io.err(`towerline config: ${(error as Error).message}\n`);
    return EXIT.error;
  }
}

/** Makes a change through the agent that runs, which takes what it can at once; with none, in the file. */
async function apply(p: Paths, client: AgentClient, change: ConfigChange): Promise<ConfigView> {
  const agent = await client.probe();
  if (agent === "unknown") throw new Error("the agent doesn't answer: nothing was changed; try again");
  if (agent !== "absent") {
    const res = await client.request("POST", "/v1/config", change, AbortSignal.timeout(30_000));
    const body = (await res.json()) as ConfigView & { error?: string };
    if (res.ok) return body;
    // An agent from before this: the file is changed here, and it takes it once restarted.
    if (res.status !== 404) throw new Error(body.error ?? `the agent answered ${res.status}`);
  }
  const { change: checked, keep } = await joining(p, change, aboutNow({ slots: readConfig(p).slots }));
  changeConfig(p, checked).write();
  keep();
  return configView(p, agent === "absent" ? undefined : agent);
}

/**
 * A change whose `router` is a line to join one, made ready: the router is joined with it, and the change then names its
 * address alone, for `config.json`. `keep` writes the key it gave, or forgets the one of a router unset. Checked before
 * the router is asked (`check` too, what the agent has against it): a line is good once, and isn't used for a change that
 * can't be made.
 */
export async function joining(
  p: Paths,
  change: unknown,
  about: About,
  check: (next: Config) => void = () => {},
  ask: typeof join = join,
): Promise<{ change: unknown; keep: () => void }> {
  const router = (change as { router?: unknown } | undefined | null)?.router;
  if (router === null) return { change, keep: () => rmSync(p.router, { force: true }) };
  if (typeof router !== "string") return { change, keep: () => {} };
  const line = parseLine(router);
  if (line === undefined) {
    throw new BadChange("`router` takes the whole line that `towerline machines add <name>` prints on the router");
  }
  const named = { ...(change as object), router: line.address };
  check(changeConfig(p, named).config);
  ownFolder(p);
  const kept = await ask(router, about);
  return { change: named, keep: () => writeSecret(p.router, `${JSON.stringify(kept, null, 2)}\n`) };
}

/** What this machine says of itself to another. */
export function aboutNow({ slots, used = 0, running = [] }: Pick<About, "slots"> & Partial<About>): About {
  const system = systemsOf(process.platform)[0] ?? process.platform;
  return { version: VERSION, system, arch: process.arch, slots, used, running: runningJobs(running) };
}
