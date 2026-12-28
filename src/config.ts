import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { addressesOf, isAddress } from "./address.ts";
import { MOST, SIZE } from "./clouds.ts";
import { labelList, labelsProblem } from "./labels.ts";
import { ownFolder, type Paths } from "./paths.ts";
import { CLOUD_NAMES, GITHUB, KEY_VARS, LOCAL, MACHINE, MACHINE_NAME, SIZED } from "./routing.ts";

/** The port of an address that says none. */
export const DEFAULT_PORT = 7433;

/** This machine's settings, from `config.json` in Towerline's folder, and where each came from. */
export interface Config {
  /** The local target's slots: how many weight-1 jobs run here at once. With 0, this machine only routes (`role.ts`). */
  slots: number;
  /** Where `slots` came from: the config file's path, or "default". */
  slotsFrom: string;
  /**
   * The cloud targets the agent has, by name (`["github", "instabox"]`; `[]`: none), when the file says: what
   * `TOWERLINE_TARGETS` says instead when it is set, and `github` when neither does.
   */
  targets?: string[];
  /** The variable a provider's API key is in, by target, where it isn't the default one (`KEY_VARS`). */
  keys?: Record<string, string>;
  /** How many jobs run at once at most on a cloud, by its name, where that is to be fewer than its plan runs. */
  most?: Record<string, number>;
  /** The size of a cloud's machines, by its name (`SIZED`), as processors and GB: `4x8`. Its provider's own when not said. */
  size?: Record<string, string>;
  /**
   * Where this machine listens for others that run its jobs, as a host and a port, or several with commas (its network's
   * and Tailscale's); nowhere when the file doesn't say.
   */
  listen?: string;
  /** The router this machine runs jobs for (`https://192.168.1.10:7433`); none when the file doesn't say. */
  router?: string;
  /** Whether it upgrades itself: to its router's version (`router`), or never, when the file doesn't say. */
  upgrade?: typeof TO_ROUTER;
  /** Whether it runs jobs for its router's standby too, while that router is away; not, when the file doesn't say. */
  standby?: true;
  /** This machine's name among the user's others; when the file doesn't say, one made from its host's (`machineName`). */
  name?: string;
  /** What this machine has, for the jobs that need it (`src/labels.ts`); a runner's are its router's to say. */
  labels?: string[];
}

/** What `upgrade` may be. */
export const TO_ROUTER = "router";

const DEFAULTS: Config = { slots: 1, slotsFrom: "default" };

/**
 * Reads `config.json` (`{"slots": 2, "targets": ["github", "boat"], "keys": {"boat": "MY_BOAT_KEY"}}`). No file, or
 * no setting in it, is the default. A file that can't be read, isn't JSON, or has a setting Towerline doesn't know (a
 * typo) or a wrong value is refused, saying why: the agent doesn't start on a configuration it can't follow.
 */
export function readConfig(p: Paths): Config {
  return checked(readFile(p), p);
}

/** What `config.json` holds, not checked yet: no setting when there is no file. */
function readFile(p: Paths): unknown {
  let text: string;
  try {
    text = readFileSync(p.config, "utf8");
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return {};
    throw new Error(`can't read \`${p.config}\`: ${(error as Error).message}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`\`${p.config}\` isn't JSON: ${(error as Error).message}`);
  }
}

/** The settings `value` gives, or what is wrong with them, thrown. */
function checked(value: unknown, p: Paths): Config {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`\`${p.config}\` is a JSON object, such as {"slots": 2}`);
  }
  const { slots, targets, keys, most, size, listen, router, name, labels, upgrade, standby, ...rest } = value as Record<
    string,
    unknown
  >;
  const unknown = Object.keys(rest)[0];
  if (unknown !== undefined) throw new Error(`\`${p.config}\` has a setting Towerline doesn't know: \`${unknown}\``);
  if (
    targets !== undefined &&
    (!Array.isArray(targets) ||
      !targets.every((t) => typeof t === "string" && /^[a-z0-9-]+$/.test(t)) ||
      new Set(targets).size !== targets.length)
  ) {
    throw new Error(
      `\`${p.config}\`: \`targets\` is a list of target names, each once, such as ["github", "instabox"]`,
    );
  }
  const wrong = keysProblem(keys) ?? mostProblem(most) ?? sizeProblem(size);
  if (wrong !== undefined) throw new Error(`\`${p.config}\`: ${wrong}`);
  const among = networkProblem(slots, listen, router);
  if (among !== undefined) throw new Error(`\`${p.config}\`: ${among}`);
  if (name !== undefined && (typeof name !== "string" || !MACHINE_NAME.test(name))) {
    throw new Error(`\`${p.config}\`: \`name\` is 1 to 32 letters, digits and \`-\``);
  }
  const unlabelled = labels === undefined ? undefined : labelsProblem(labels);
  if (unlabelled !== undefined) throw new Error(`\`${p.config}\`: ${unlabelled}`);
  if (upgrade !== undefined && upgrade !== TO_ROUTER) {
    throw new Error(
      `\`${p.config}\`: \`upgrade\` is \`${TO_ROUTER}\` (to its router's version, by itself), or not there`,
    );
  }
  if (standby !== undefined && standby !== true) {
    throw new Error(`\`${p.config}\`: \`standby\` is true (it runs its router's standby's jobs too), or not there`);
  }
  const named = {
    ...(name === undefined ? {} : { name }),
    ...(labels === undefined ? {} : { labels: labelList(labels as string[]) }),
    ...(listen === undefined ? {} : { listen: listen as string }),
    ...(router === undefined ? {} : { router: router as string }),
    ...(upgrade === undefined ? {} : { upgrade: TO_ROUTER as typeof TO_ROUTER }),
    ...(standby === undefined ? {} : { standby: true as const }),
    ...(targets === undefined ? {} : { targets: [...(targets as string[])] }),
    ...(keys === undefined ? {} : { keys: { ...(keys as Record<string, string>) } }),
    ...(most === undefined ? {} : { most: { ...(most as Record<string, number>) } }),
    ...(size === undefined ? {} : { size: { ...(size as Record<string, string>) } }),
  };
  if (slots === undefined) return { ...DEFAULTS, ...named };
  if (typeof slots !== "number" || !Number.isInteger(slots) || slots < 0) {
    throw new Error(`\`${p.config}\`: \`slots\` is a whole number, 0 or more`);
  }
  return { slots, slotsFrom: p.config, ...named };
}

/** What is wrong with `listen` and `router`, or with one beside another setting, or nothing. */
function networkProblem(slots: unknown, listen: unknown, router: unknown): string | undefined {
  if (listen !== undefined) {
    const all = typeof listen === "string" ? addressesOf(listen) : [];
    if (all.length === 0 || !all.every(isAddress) || new Set(all).size !== all.length) {
      return '`listen` is this machine\'s address as others reach it, and a port, such as "192.168.1.10:7433" (several, each once, with commas)';
    }
  }
  if (router === undefined) return undefined;
  if (typeof router !== "string" || !router.startsWith("https://") || !isAddress(router.slice("https://".length)))
    return '`router` is the router\'s address, such as "https://192.168.1.10:7433"';
  if (listen !== undefined) {
    return "`router` and `listen` don't go together: a machine that runs another's jobs has none run its own (unset one of them)";
  }
  if (slots === 0) return "`router` with 0 slots: a machine that only runs jobs needs a slot";
  return undefined;
}

/** What is wrong with `keys`, or nothing. A value is never repeated: it may be a key, put where its variable's name goes. */
function keysProblem(keys: unknown): string | undefined {
  if (keys === undefined) return undefined;
  const example = `{"boat": "${KEY_VARS.boat}"}`;
  if (typeof keys !== "object" || keys === null || Array.isArray(keys)) {
    return `\`keys\` names the variable each provider's API key is in, such as ${example}`;
  }
  for (const [name, variable] of Object.entries(keys)) {
    if (name === GITHUB) return "`keys: github`: GitHub's token is in `GH_TOKEN` or `GITHUB_TOKEN`";
    if (!Object.hasOwn(KEY_VARS, name)) {
      return `\`keys: ${name}\`: no provider with a key is called that (${Object.keys(KEY_VARS).join(", ")})`;
    }
    if (typeof variable !== "string" || !/^[A-Z_][A-Z0-9_]*$/.test(variable)) {
      return `\`keys: ${name}\` is the name of the variable its API key is in (capitals, digits and \`_\`), never the key itself: such as ${example}`;
    }
  }
  return undefined;
}

/** What is wrong with `most`, or nothing. */
function mostProblem(most: unknown): string | undefined {
  if (most === undefined) return undefined;
  if (!isObject(most)) return '`most` says how many jobs run at once at most on a cloud, such as {"instabox": 5}';
  for (const [name, n] of Object.entries(most)) {
    if (!CLOUD_NAMES.includes(name)) return `\`most: ${name}\`: no cloud is called that (${CLOUD_NAMES.join(", ")})`;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > MOST) {
      return `\`most: ${name}\` is a whole number, 1 to ${MOST}`;
    }
  }
  return undefined;
}

/** What is wrong with `size`, or nothing. */
function sizeProblem(size: unknown): string | undefined {
  if (size === undefined) return undefined;
  if (!isObject(size)) return '`size` says the size of a cloud\'s machines, such as {"instabox": "8x16"}';
  for (const [name, its] of Object.entries(size)) {
    if (!SIZED.includes(name)) {
      return `\`size: ${name}\`: Towerline chooses the size of no such cloud's machines (only of: ${SIZED.join(", ")})`;
    }
    if (typeof its !== "string" || !SIZE.test(its)) {
      return `\`size: ${name}\` is a number of processors and of GB of memory, such as "8x16"`;
    }
  }
  return undefined;
}

/**
 * How a machine limits its clouds, as another says it: `most` and `size`, each cloud's when this Towerline can go by it. What it
 * can't is left out, as of a cloud that it doesn't have yet.
 */
export function limitsOf({ most, size }: Record<string, unknown>): Pick<Config, "most" | "size"> {
  const good = (its: unknown, wrong: (one: unknown) => string | undefined) =>
    Object.entries(isObject(its) ? its : {}).filter(([name, one]) => wrong({ [name]: one }) === undefined);
  const [atMost, sizes] = [good(most, mostProblem), good(size, sizeProblem)];
  return {
    ...(atMost.length === 0 ? {} : { most: Object.fromEntries(atMost) as Record<string, number> }),
    ...(sizes.length === 0 ? {} : { size: Object.fromEntries(sizes) as Record<string, string> }),
  };
}

/** The settings that are by cloud: a change to one names those that it changes, and the others stay. */
const BY_CLOUD: readonly string[] = ["keys", "most", "size"];

/**
 * A change to `config.json`: each setting it names takes its value, or goes back to its default with null. `keys`, `most`
 * and `size` are by cloud; the settings it doesn't name stay as they are.
 */
export interface ConfigChange {
  slots?: number | null;
  targets?: string[] | null;
  keys?: Record<string, string | null> | null;
  most?: Record<string, number | null> | null;
  size?: Record<string, string | null> | null;
  /** One or several, with commas; each without a port has `DEFAULT_PORT`. */
  listen?: string | null;
  /** The code `towerline machines add` makes on the router (`joining`). */
  router?: string | null;
  upgrade?: string | null;
  /** Null, or false: not. */
  standby?: boolean | null;
  /** This machine's name (`machines rename`, which says first when another has it). */
  name?: string;
  /** This machine's labels, all of them (`machines label`). */
  labels?: string[] | null;
}

/** Refuses a name that is no cloud target of Towerline's, so none this machine can turn on or off. */
export function checkCloudName(name: string): void {
  if (CLOUD_NAMES.includes(name)) return;
  if (name === LOCAL) throw new BadChange("`targets` names the cloud targets: `local`, this machine, is always on");
  if (name === MACHINE) {
    throw new BadChange("`targets` names the cloud targets: `machine` is on while this machine listens (`listen`)");
  }
  throw new BadChange(`no cloud target is called \`${name}\` (${CLOUD_NAMES.join(", ")})`);
}

/** A change that can't be made, as asked: nothing was written. */
export class BadChange extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BadChange";
  }
}

/** Fewer slots than a waiting job needs: the change isn't made. */
export class Stranded extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Stranded";
  }
}

/** The HTTP status that says a change failed so: as asked, for a job that waits, or here (the file). */
export function changeStatus(error: unknown): 400 | 409 | 500 {
  return error instanceof BadChange ? 400 : error instanceof Stranded ? 409 : 500;
}

/**
 * The settings `config.json` would have with `change`, checked as the agent checks them, and the function that writes
 * them: the whole file, or nothing of it. A file that is wrong already is refused, never written over. A cloud target
 * must be one Towerline has: a typo in the file is only left out by the agent, but one asked for here is said.
 */
export function changeConfig(p: Paths, change: unknown): { config: Config; write: () => void } {
  if (!isObject(change)) throw new BadChange('a change is a JSON object, such as {"slots": 2}');
  const before = readFile(p);
  checked(before, p);
  const after: Record<string, unknown> = { ...(before as Record<string, unknown>) };
  for (const [name, value] of Object.entries(change)) {
    if (value === null || (name === "standby" && value === false)) delete after[name];
    else if (BY_CLOUD.includes(name) && isObject(value)) {
      const all = { ...(after[name] as Record<string, unknown> | undefined), ...value };
      const left = Object.entries(all).filter(([, its]) => its !== null);
      if (left.length === 0) delete after[name];
      else after[name] = Object.fromEntries(left);
    } else if (name === "listen" && typeof value === "string") {
      const all = addressesOf(value).map((address) => address.trim());
      after.listen = all.map((a) => (/:[0-9]+$/.test(a) || a === "" ? a : `${a}:${DEFAULT_PORT}`)).join(",");
    } else after[name] = value;
  }
  let config: Config;
  try {
    config = checked(after, p);
  } catch (error) {
    throw new BadChange((error as Error).message);
  }
  // One the file has already, written by hand, isn't this change's: the agent leaves it out, and says so.
  const had = (before as { targets?: string[] }).targets ?? [];
  if (change.targets != null) for (const name of config.targets ?? []) if (!had.includes(name)) checkCloudName(name);
  return { config, write: () => writeConfig(p, after) };
}

/** Writes `config.json` beside itself, then puts it in place: a reader finds the old one or the new one, whole. */
function writeConfig(p: Paths, value: Record<string, unknown>): void {
  ownFolder(p);
  const temporary = `${p.config}.${crypto.randomUUID()}`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temporary, p.config);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw new Error(`can't write \`${p.config}\`: ${(error as Error).message}`);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
