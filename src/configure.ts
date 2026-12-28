import { rmSync } from "node:fs";
import { addressesOf, hostPort, inWords, NO_ADDRESS } from "./address.ts";
import type { AgentInfo } from "./api.ts";
import { writeSecret } from "./certificate.ts";
import { cloudText, EXIT, type Io } from "./cli.ts";
import { AgentClient } from "./client.ts";
import { TARGETS_VAR } from "./clouds.ts";
import { parseCode } from "./code.ts";
import {
  BadChange,
  type Config,
  type ConfigChange,
  changeConfig,
  checkCloudName,
  DEFAULT_PORT,
  readConfig,
  TO_ROUTER,
} from "./config.ts";
import { join, type RouterFile, readRouter, routerText } from "./link.ts";
import { type About, atOnce, isBefore, type MachinesView, olderOf, ownName, runningJobs } from "./machines.ts";
import { type Job, systemsOf } from "./model.ts";
import { working } from "./network.ts";
import { folder, ownFolder, type Paths, paths } from "./paths.ts";
import { printable } from "./printable.ts";
import { type Role, roleOf, roleText } from "./role.ts";
import { CLOUD_NAMES, cloudTargetNames, KEY_VARS, type KnownTarget, LOCAL, MACHINE, SIZED } from "./routing.ts";
import { notReplaceable } from "./selfupgrade.ts";
import { installed } from "./service.ts";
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
  /** How many jobs run at once at most on each cloud, and the size of its machines, where one can be chosen; null: not said. */
  most: Record<string, Setting<number | null>>;
  size: Record<string, Setting<string | null>>;
  /** Where it listens for other machines (several with commas); null: nowhere. */
  listen: Setting<string | null>;
  /** The router it runs jobs for; null: none. */
  router: Setting<string | null>;
  /** `router`: it upgrades itself to its router's version; null: by hand. The agent goes by the file as it is. */
  upgrade: Setting<string | null>;
  /** Whether it runs jobs for its router's standby too, while that router is away. */
  standby: Setting<boolean>;
  /** The variable that says the agent's targets over the file, when one does (`TOWERLINE_TARGETS`). */
  targetsOver: string | null;
  /** Whether the agent runs with other settings than these, and takes these once restarted. */
  restart: boolean;
}

/** A job that a change says something of. */
export type Waiting = Pick<Job, "id" | "project" | "name">;

/** The settings once they were changed, and the jobs that it changes something for. */
export interface ConfigChanged extends ConfigView {
  /** Those that run on a cloud that was turned off: they go on to their end. */
  goesOn?: Waiting[];
  /** Those waiting that no target would ever start now. */
  waiting?: Waiting[];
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
  const byCloud = <T>(names: readonly string[], file: Record<string, T> | undefined, what: "most" | "size") =>
    Object.fromEntries(
      names.map((name): [string, Setting<T | null>] => {
        const running = (known?.find((t) => t.name === name)?.[what] as T | undefined) ?? null;
        return [name, { value: file?.[name] ?? null, set: file?.[name] !== undefined, running }];
      }),
    );
  const most = byCloud(CLOUD_NAMES, config.most, "most");
  const size = byCloud(SIZED, config.size, "size");
  // Only of one that the agent has: null is a value here too.
  const otherwise = (its: Record<string, Setting<unknown>>) =>
    Object.entries(its).some(([name, one]) => known?.some((t) => t.name === name) && one.value !== one.running);
  const slots = { value: config.slots, set: config.slotsFrom !== "default", running: info?.slots ?? null };
  // Null is a value here (none): with no agent, or one from before these, what runs is the same as what is set.
  const among = (name: "listen" | "router"): Setting<string | null> => ({
    value: config[name] ?? null,
    set: config[name] !== undefined,
    running: info === undefined ? null : (info[name]?.address ?? null),
  });
  const [listen, router] = [among("listen"), among("router")];
  const targetsOver = info?.targetsFrom === TARGETS_VAR ? info.targetsFrom : null;
  // A name Towerline has no target of is left out by every agent: a restart changes nothing about it.
  const wanted = targets.value.filter((name) => CLOUD_NAMES.includes(name));
  const restart =
    differs(slots) ||
    (targetsOver === null && targets.running !== null && !sameNames(wanted, targets.running)) ||
    Object.values(keys).some(differs) ||
    otherwise(most) ||
    otherwise(size) ||
    (info !== undefined && (listen.value !== listen.running || router.value !== router.running));
  return {
    schema: 1,
    file: p.config,
    role: info?.role ?? roleOf(slots.running ?? slots.value, router.value ?? undefined),
    slots,
    targets,
    keys,
    most,
    size,
    listen,
    router,
    upgrade: { value: config.upgrade ?? null, set: config.upgrade !== undefined, running: null },
    standby: { value: config.standby === true, set: config.standby !== undefined, running: null },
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
  const none = (name: string, { value, set }: Setting<string | null>, other = "none") =>
    `${name}: ${value ?? other}${set ? "" : " (the default)"}\n`;
  const names = (list: string[]) => (list.length === 0 ? "none" : list.join(","));
  // Only those that are set: an agent from before them says none.
  const given = (what: string, its: Record<string, Setting<unknown>> = {}) =>
    Object.entries(its)
      .map(([name, { value, set }]) => (set ? `${what}.${name}: ${value}\n` : ""))
      .join("");
  return (
    `role: ${roleText(view.role)}\n` +
    line("slots", view.slots, String) +
    line("targets", view.targets, names, view.targetsOver !== null) +
    Object.entries(view.keys)
      .map(([name, key]) => line(`keys.${name}`, key, String))
      .join("") +
    given("most", view.most) +
    given("size", view.size) +
    none("listen", view.listen) +
    none("router", view.router) +
    // An agent from before it doesn't say it.
    (view.upgrade === undefined ? "" : none("upgrade", view.upgrade, "by hand")) +
    (view.standby === undefined ? "" : line("standby", view.standby, (on) => (on ? "on" : "off"))) +
    `file: ${view.file}\n`
  );
}

const USAGE =
  "usage: towerline config [--json] | config set <setting> <value> | config set listen [address] | config unset <setting> | config add targets <name> | config remove targets <name>";
const SETTINGS = [
  "slots",
  "targets",
  ...Object.keys(KEY_VARS).map((name) => `keys.${name}`),
  ...CLOUD_NAMES.map((name) => `most.${name}`),
  ...SIZED.map((name) => `size.${name}`),
  "listen",
  "router",
  "upgrade",
  "standby",
];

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
  if (setting === "upgrade") {
    if (value === undefined) return { upgrade: null };
    return value.trim() === TO_ROUTER
      ? { upgrade: TO_ROUTER }
      : `\`upgrade\` is \`${TO_ROUTER}\`: this machine then goes to its router's version by itself (\`config unset upgrade\`: by hand)`;
  }
  if (setting === "standby") {
    if (value === undefined) return { standby: null };
    const said = value.trim();
    if (said === "on" || said === "off") return { standby: said === "on" ? true : null };
    return "`standby` is `on` (this machine runs jobs for its router's standby too, while that router is away) or `off`";
  }
  if (setting === "listen" || setting === "router") return { [setting]: value?.trim() ?? null };
  const [what, name] = setting.split(".") as [string, string];
  if (what === "most" && value !== undefined) {
    return /^[0-9]+$/.test(value) ? { most: { [name]: Number(value) } } : `\`${setting}\` is a whole number, 1 or more`;
  }
  return { [what]: { [name]: value ?? null } };
}

/**
 * Turns the cloud targets `asked` on, or off, leaving the others as the file has them (`github`, when it says none).
 * Those that were so already are said, and a change of nothing isn't written.
 */
async function turn(p: Paths, client: AgentClient, asked: string[], on: boolean, io: Io): Promise<ConfigChanged> {
  const now = cloudTargetNames({}, readConfig(p).targets);
  // One the file names though Towerline has no such target (written by hand) can be taken out.
  for (const name of asked) if (on || !now.includes(name)) checkCloudName(name);
  const already = asked.filter((name) => now.includes(name) === on);
  const others = now.filter((name) => !asked.includes(name));
  const view =
    already.length === asked.length
      ? configView(p, await client.info())
      : await apply(p, client, { targets: on ? [...new Set([...now, ...asked])] : others });
  if (already.length > 0) {
    io.err(
      `towerline config: ${already.join(", ")} ${already.length === 1 ? "is" : "are"} ${on ? "on" : "off"} already\n`,
    );
  }
  return view;
}

/** What a change does to the jobs there are, and whether a cloud turned on by it (`on`) can run some: nothing to say, mostly. */
function changedText({ goesOn = [], waiting = [] }: ConfigChanged, on: readonly KnownTarget[]): string {
  const title = ({ project, name }: Waiting) => `${project} › ${name}`;
  return [
    ...on.map(cloudText),
    ...goesOn.map((job) => `${title(job)} runs there still, to its end: \`towerline cancel ${job.id}\` stops it`),
    ...waiting.map((job) => `${title(job)} waits, and can run nowhere now: \`towerline cancel ${job.id}\``),
  ]
    .map((line) => `towerline config: ${printable(line)}\n`)
    .join("");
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
  /** What came of a change, beside the settings: `before` are the targets the agent had. */
  const said = async (view: ConfigChanged, before: AgentInfo | undefined) => {
    const now = (await client.info())?.targets ?? [];
    const had = before?.targets?.map((t) => t.name);
    // An agent that was started for it has said so already.
    const on = now.filter((t) => CLOUD_NAMES.includes(t.name) && had?.includes(t.name) === false);
    io.err(changedText(view, on));
    restart(view);
  };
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
    const [setting, value] = rest;
    if (what === "add" || what === "remove") {
      const names = cloudTargetNames({}, value?.split(","));
      if (rest.length !== 2 || names.length === 0) return usage(USAGE);
      if (setting !== "targets") return usage(`\`${what}\` is for \`targets\`: \`set\` changes the other settings`);
      const before = await client.info();
      const view = await turn(p, client, names, what === "add", io);
      show(view);
      await said(view, before);
      return EXIT.ok;
    }
    const set = what === "set";
    const find = set && setting === "listen" && rest.length === 1;
    const expected = set ? 2 : what === "unset" ? 1 : undefined;
    if (!find && (expected === undefined || rest.length !== expected)) return usage(USAGE);
    const before = set && setting === "listen" ? readConfig(p).listen : undefined;
    const change = changeOf(setting as string, find ? await found(sys, before) : value);
    if (typeof change === "string") return usage(change);
    if (change.upgrade === TO_ROUTER) {
      const why = sys.self.length > 1 ? "it runs from its source here" : notReplaceable(sys.self[0] as string);
      if (why !== undefined) throw new Error(`Towerline can't upgrade itself on this machine: ${why}`);
    }
    const had = await client.info();
    const view = await apply(p, client, change);
    if (change.upgrade === TO_ROUTER) io.err(upgradeNotes(view, installed(sys) !== undefined));
    // These two are the start of something: what came of it and what is next, in place of every setting.
    if (!json && set && setting === "listen") io.out(await listenText(view, client, { found: find, before }));
    else if (!json && set && setting === "router") io.out(joinedText(view, p, sys));
    else show(view);
    await said(view, had);
    return EXIT.ok;
  } catch (error) {
    io.err(`towerline config: ${(error as Error).message}\n`);
    return EXIT.error;
  }
}

/** This machine's addresses, to listen on: with the port it listens on already, if it does. */
async function found(sys: System, before: string | undefined): Promise<string> {
  const addresses = await sys.addresses();
  if (addresses.length === 0) throw new Error(NO_ADDRESS);
  const port = before === undefined ? DEFAULT_PORT : hostPort(before).port;
  return addresses.map((address) => `${address}:${port}`).join(",");
}

/** What came of `config set listen`, and what is next. `before`: where it listened until now. */
async function listenText(
  view: ConfigView,
  client: AgentClient,
  { found, before }: { found: boolean; before: string | undefined },
): Promise<string> {
  const address = view.listen.value as string;
  const info = await client.info();
  const { why, except = [] } = info?.listen ?? {};
  const its = why === undefined ? working({ address, except }) : address;
  const where = `${inWords(its)}${found ? " (found by itself)" : ""}`;
  const now =
    info === undefined
      ? `will listen on ${where} for your other machines, once the agent runs`
      : why === undefined
        ? `listening on ${where} for your other machines`
        : `can't listen on ${where} now, and tries again: ${why}`;
  const next =
    except.map((not) => `can't listen on ${not.address} now, and tries again: ${not.why}\n`).join("") +
    "Next: `towerline machines add`, which says what to do on the other machine\n";
  // Those that joined know the addresses there were: one that is gone may be all that one of them knows.
  const gone = before === undefined ? [] : addressesOf(before).filter((one) => !addressesOf(address).includes(one));
  if (info === undefined || gone.length === 0) return `${now}\n${next}`;
  const res = await client.request("GET", "/v1/machines", undefined, AbortSignal.timeout(10_000));
  const names = ((await res.json()) as MachinesView).machines.filter((m) => !m.here).map((m) => m.name);
  if (names.length === 0) return `${now}\n${next}`;
  return (
    `${now}\nWhat joined at ${inWords(gone.join(","))} alone has to join again (${names.join(", ")}: ` +
    "`towerline machines` says which don't connect; for each, `towerline machines remove <name>`, then `towerline machines add`)\n"
  );
}

/** What a machine that upgrades itself from now needs, when it lacks it. */
function upgradeNotes({ router }: ConfigView, service: boolean): string {
  const lines = [
    ...(router.value === null ? ["it has no router yet: it upgrades itself once it joined one"] : []),
    ...(service
      ? []
      : ["its agent stops to start again upgraded: that takes a service (`towerline agent install`, or your own)"]),
  ];
  return lines.map((line) => `towerline config: ${line}\n`).join("");
}

/** Which to upgrade, when a router just joined has another version than this machine; else nothing. `itself`: it does so. */
export function upgradeText({ router }: RouterFile, itself: boolean): string | undefined {
  if (router === undefined || router.version === VERSION) return undefined;
  if (itself && isBefore(VERSION, router.version))
    return `This machine has Towerline ${VERSION}: it upgrades itself to the router's, ${router.version}, and gets no job until then`;
  return `This machine has Towerline ${VERSION}, the router ${router.version}: it gets no job until you upgrade ${olderOf(VERSION, router.version, "this one")}`;
}

/** What came of `config set router`, and what is left to do on this machine. */
export function joinedText(view: ConfigView, p: Paths, sys: System): string {
  const its = readRouter(p.router) as RouterFile;
  const lines = [`joined ${its.router?.name ?? its.address} as ${its.name}: it takes ${atOnce(view.slots.value)}`];
  const upgrade = upgradeText(its, view.upgrade?.value === TO_ROUTER);
  if (upgrade !== undefined) lines.push(upgrade);
  const next = [
    // An agent runs here, perhaps, but it ends with this machine's session unless it is a service.
    ...(view.router.running === null || installed(sys) === undefined
      ? [
          "`towerline agent install` keeps it running (where there is no service, as on a phone: `towerline agent`, left open)",
        ]
      : []),
    "`towerline config set slots 2` has it take more jobs at a time",
  ];
  return `${lines.join("\n")}\nNext:\n${next.map((line) => `  ${line}\n`).join("")}`;
}

/** Makes a change through the agent that runs, which takes what it can at once; with none, in the file. */
export async function apply(p: Paths, client: AgentClient, change: ConfigChange): Promise<ConfigChanged> {
  const agent = await client.probe();
  if (agent === "unknown") throw new Error("the agent doesn't answer: nothing was changed; try again");
  if (agent !== "absent") {
    const res = await client.request("POST", "/v1/config", change, AbortSignal.timeout(30_000));
    const body = (await res.json()) as ConfigChanged & { error?: string };
    if (res.ok) return body;
    // An agent from before this: the file is changed here, and it takes it once restarted.
    if (res.status !== 404) throw new Error(body.error ?? `the agent answered ${res.status}`);
  }
  const { change: checked, keep } = await joining(
    p,
    change,
    aboutNow({ slots: readConfig(p).slots }),
    ownName(readConfig(p)),
  );
  changeConfig(p, checked).write();
  keep();
  return configView(p, agent === "absent" ? undefined : agent);
}

/**
 * A change whose `router` is a code to join one, made ready: the router is joined with it, as `name` when the code is for
 * no other, and the change then names its address alone, for `config.json`. `keep` writes the key it gave, or forgets the
 * one of a router unset. Checked before the router is asked (`check` too, what the agent has against it): a code is good
 * once, and isn't used for a change that can't be made.
 */
export async function joining(
  p: Paths,
  change: unknown,
  about: About,
  name: string,
  check: (next: Config) => void = () => {},
  ask: typeof join = join,
): Promise<{ change: unknown; keep: () => void }> {
  const router = (change as { router?: unknown } | undefined | null)?.router;
  if (router === null) return { change, keep: () => rmSync(p.router, { force: true }) };
  if (typeof router !== "string") return { change, keep: () => {} };
  const code = parseCode(router);
  if (typeof code === "string") throw new BadChange(code);
  const named = (address: string) => ({ ...(change as object), router: address });
  check(changeConfig(p, named(`https://${code.addresses[0]}`)).config);
  ownFolder(p);
  const kept = await ask(code, about, name);
  return { change: named(kept.address), keep: () => writeSecret(p.router, routerText(kept)) };
}

/** What this machine says of itself to another. */
export function aboutNow({
  slots,
  used = 0,
  running = [],
  containers,
  standby,
  upgrade,
}: Pick<About, "slots"> & Partial<About>): About {
  const system = systemsOf(process.platform)[0] ?? process.platform;
  return {
    version: VERSION,
    system,
    arch: process.arch,
    slots,
    used,
    running: runningJobs(running),
    ...(containers === true ? { containers } : {}),
    ...(standby === true ? { standby } : {}),
    ...(upgrade === undefined ? {} : { upgrade }),
  };
}
