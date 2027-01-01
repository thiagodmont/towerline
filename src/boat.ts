import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  type Boxes,
  BoxTarget,
  type BoxTargetOptions,
  CLI_MOST,
  JOB_TAG,
  mirrorCommits,
  NoBox,
  waitOf,
} from "./boxes.ts";
import { gitWith } from "./checkout.ts";
import { type Exec, execWith } from "./exec.ts";
import { type ProviderKey, providerKey, signedOut, unsaid } from "./keys.ts";
import { StartRefused } from "./model.ts";
import { BOAT, KEY_VARS } from "./routing.ts";

export { BOAT };

/** The systems its boxes run: Linux only (Ubuntu, x86-64). */
export const BOAT_SYSTEMS: readonly string[] = Object.freeze(["linux"]);

/** Where a job's files are on its box (the box user's home is `/home/user`). */
export const BOAT_DIR = "/home/user/towerline";

/**
 * How long a box lives past the last time its agent asked after its job: an agent that stops or crashes leaves it no
 * longer. Its job asks every few seconds, and keeps it every minute.
 */
export const BOAT_LIFETIME = "10m";

/** How long one `boat` command may take: a send of a large repository's commit included. */
const CLI_MS = 10 * 60_000;

/**
 * The folders `boat` is looked for in besides `PATH`: its installer's (`~/.local/bin`; an agent that launchd started has
 * a short `PATH`).
 */
export function boatPath(env: Readonly<Record<string, string | undefined>>): string {
  const home = env.HOME === undefined || env.HOME === "" ? [] : [join(env.HOME, ".local", "bin")];
  return [env.PATH ?? "", ...home].filter((p) => p !== "").join(":");
}

const NOT_INSTALLED = "its CLI, `boat`, isn't installed (https://boat.dev)";

/**
 * Where an agent's `boat` keeps its sign-in with a key, in Towerline's folder (`root`, its `boat/`): a home for each
 * agent process, so one that starts beside another (and leaves, finding it there) never touches the other's.
 */
export function signInHome(root: string, pid: number = process.pid): string {
  return join(root, String(pid));
}

/**
 * Deletes the sign-ins in `root` but `keep` (the agent's own, when it has one): those of agents gone, and of one that
 * had a key before. Only the agent that serves the folder does this. With `only`, that one alone, and those of the keys it was
 * trying: an agent's own, as it leaves (or finds another serving).
 */
export function forgetSignIns(root: string, keep?: string, only?: string): void {
  if (!existsSync(root)) return;
  for (const name of readdirSync(root)) {
    const home = join(root, name);
    const its = only === undefined || home === only || home.startsWith(`${only}-`);
    if (home !== keep && its) rmSync(home, { recursive: true, force: true });
  }
}

/** A lifetime (`10m`, `90s`, `2h`) in seconds. */
export function seconds(lifetime: string): number {
  const match = /^(\d+)([smh])$/.exec(lifetime);
  if (match === null) throw new Error(`not a lifetime: ${lifetime} (such as 10m)`);
  return Number(match[1]) * { s: 1, m: 60, h: 3600 }[match[2] as "s" | "m" | "h"];
}

/** The JSON lines a command printed, in order; a line that isn't JSON is left out. */
function lines(text: string): Record<string, unknown>[] {
  return text.split("\n").flatMap((line) => {
    try {
      const value: unknown = JSON.parse(line);
      return value !== null && typeof value === "object" && !Array.isArray(value)
        ? [value as Record<string, unknown>]
        : [];
    } catch {
      return [];
    }
  });
}

/** A command's last JSON line, or nothing. */
function last(text: string): Record<string, unknown> | undefined {
  return lines(text).at(-1);
}

/** Whether a command said there is no such box (or file): `boat` exits 1 for every error, and says which in `code`. */
function notFound(said: { out: string }): boolean {
  return last(said.out)?.code === "not_found";
}

/**
 * What Boat answers when it made no box (https://docs.boat.dev/limits.md), and whether that ends by itself: too many
 * starts, as many boxes as the plan or the organization runs at once, no machine ready. Its `service_unavailable`
 * ("your box could not start") doesn't say that there is none.
 */
const REFUSED: Readonly<Record<string, boolean>> = {
  rate_limited: true,
  limit_reached: true,
  member_limit_reached: true,
  IP_RATE_LIMIT_EXCEEDED: true,
  no_ready_machine: true,
  trial_compute_limit_reached: false,
  billing_required: false,
  team_member_cap_reached: false,
};

/** What to do about a reason Boat gives for starting no box, for those known: the others are said as Boat says them. */
const BLOCKED: Readonly<Record<string, string>> = {
  subscription_required: "its account needs a subscription (https://boat.dev/pricing)",
};

/**
 * Why its account can't start a box, from `boat limits`, or nothing when it can or doesn't say (an older CLI). A limit
 * that ends by itself is none of these: with as many boxes as it may have at once, or as many starts as fit in an hour,
 * a job waits or goes on as before, and a target that can't run jobs would have it refused.
 */
function blocked(limits: Record<string, unknown> | undefined): string | undefined {
  if (limits?.canStart !== false) return undefined;
  const why = [limits.startBlockedReason, limits.blockedReason].find((w) => typeof w === "string" && w !== "");
  if (typeof why === "string" && Object.hasOwn(BLOCKED, why)) return BLOCKED[why];
  const most = (limits.currentLimits as { activeSandboxes?: unknown } | null | undefined)?.activeSandboxes;
  const now = limits.activeSandboxes;
  // An account that may have none isn't full: no box ends to make room.
  const full = typeof most === "number" && most > 0 && typeof now === "number" && now >= most;
  if (full || (limits.startWindowFull ?? null) !== null) return undefined;
  return `Boat starts no box for its account: ${why ?? "it doesn't say why"} (\`boat limits\`)`;
}

/** A box's labels, from `info` or `list`. */
function labels(box: unknown): Record<string, unknown> {
  const got = (box as { labels?: unknown } | null)?.labels;
  return got !== null && typeof got === "object" ? (got as Record<string, unknown>) : {};
}

/**
 * Boat's boxes, through the `boat` CLI with its user's own sign-in (`boat login`), never with a credential from a
 * repository. A box is made with none of its user's stored secrets or snapshots (`--no-env --no-snapshots`), labeled
 * with its job, and lives only as long as it is kept (`--ttl`, `extend`): when that runs out it is erased.
 *
 * With a `key`, it signs in with that first, over stdin: `boat` reads no variable for it, and keeps its sign-in under the
 * home it runs in (`boatTarget` gives it one of its own). When the key is another, or there is none any more, that sign-in
 * is deleted (`forget`), and it signs in again before anything else is asked.
 */
export function boatCli(
  given: Exec,
  key: ProviderKey = providerKey(KEY_VARS.boat as string, {}),
  forget: () => void = () => {},
): Boxes {
  const exec: Exec = async (command, input, signal) => {
    const { value } = key;
    const said = await given(command, input, signal);
    return { ...said, out: unsaid(said.out, value) };
  };
  /** The key it is signed in with, and the last one it tried to. */
  let signed: string | undefined;
  let tried: string | undefined;
  let signing: Promise<string | undefined> | undefined;
  /** Signs in with the key there is now, unless it is, and says why it can't. */
  const signIn = async (): Promise<string | undefined> => {
    // One at a time: whoever comes meanwhile looks again whether that was with the key there is then.
    while (signing !== undefined) await signing;
    const { value } = key;
    // The sign-in with another key goes first, one that an agent of this number left too: were this one's to fail, what is
    // asked next would be asked with that.
    if (tried !== value) {
      forget();
      signed = undefined;
    }
    tried = value;
    if (value === undefined || value === signed) return undefined;
    signing = (async () => {
      const said = await exec(["boat", "login", "--key-stdin", "--json"], `${value}\n`);
      if (said.code === 127) return NOT_INSTALLED;
      if (said.code !== 0) return failure("login", said).message;
      signed = value;
      return undefined;
    })().finally(() => {
      signing = undefined;
    });
    return signing;
  };
  /** Whether a command said nobody is signed in, or the key isn't taken. */
  const refused = (said: { out: string }) => last(said.out)?.code === "unauthorized";
  const cli = async (args: string[], signal?: AbortSignal) => {
    // Another key since: with the sign-in of the one before, it would look in what may be another account. One that was
    // refused is tried again by `ready` alone.
    while (signing !== undefined || key.value !== tried) {
      const why = await (signing ?? signIn());
      if (why !== undefined) throw new Error(why);
    }
    // `--json` is boat's own: before a command's `--`, which ends boat's flags.
    const end = args.includes("--") ? args.indexOf("--") : args.length;
    const said = await exec(["boat", ...args.slice(0, end), "--json", ...args.slice(end)], undefined, signal);
    if (said.code === 127) throw new Error("`boat` isn't installed");
    return said;
  };
  /** What a failed command said (`{"error": "…"}`), or its exit code. */
  const failure = (what: string, said: { code: number; out: string }) => {
    if (refused(said)) {
      signed = undefined;
      return new Error(signedOut("Boat", "boat login", key));
    }
    const error = last(said.out)?.error;
    return new Error(`\`boat ${what}\` failed: ${typeof error === "string" ? error : `exit ${said.code}`}`);
  };
  /** The refusal a failed `new` said, which made nothing; or nothing when it failed in any other way. */
  const refusal = (said: { code: number; out: string }) => {
    const line = last(said.out);
    // Its API has the code as the `error` and the words as the `message`; its CLI has a `code` beside the words.
    const code = [line?.code, line?.error].find((w) => typeof w === "string" && Object.hasOwn(REFUSED, w));
    if (code === undefined) return undefined;
    const why = [line?.message, line?.error, code].find((w) => typeof w === "string" && w !== "");
    const afterMs = waitOf(line?.retryAfterSeconds ?? line?.retryAfter);
    return new StartRefused(`\`boat new\` failed: ${why}`, { afterMs, ends: REFUSED[code as string] === true });
  };
  return {
    async ready() {
      const why = await signIn();
      if (why !== undefined) return why;
      const said = await exec(["boat", "limits", "--json"]);
      if (said.code === 127) return NOT_INSTALLED;
      return said.code === 0 ? blocked(last(said.out)) : failure("limits", said).message;
    },
    async plan() {
      const said = await cli(["limits"]);
      if (said.code !== 0) throw failure("limits", said);
      const most = (last(said.out)?.currentLimits as { activeSandboxes?: unknown } | undefined)?.activeSandboxes;
      return typeof most === "number" && Number.isInteger(most) && most >= 1 ? { boxes: most } : {};
    },
    async create(name, job, lifetime) {
      const said = await cli([
        "new",
        "--name",
        name,
        "--no-env",
        "--no-snapshots",
        "--ttl",
        String(seconds(lifetime)),
        "--label",
        `${JOB_TAG}=${job}`,
      ]);
      if (said.code !== 0) throw refusal(said) ?? failure("new", said);
      // It prints what happens, a line each: the box is there once it is ready.
      const ready = lines(said.out).find((line) => line.event === "ready");
      if (typeof ready?.id !== "string") throw new Error("`boat new` didn't say its box is ready");
      return ready.id;
    },
    async tagged(job) {
      const said = await cli(["list", "--label", `${JOB_TAG}=${job}`]);
      if (said.code !== 0) throw failure("list", said);
      const boxes = last(said.out)?.sandboxes;
      if (!Array.isArray(boxes)) throw new Error("`boat list` didn't list boxes");
      // The server filters; each is checked again all the same.
      return boxes.flatMap((b: { id?: unknown }) =>
        typeof b?.id === "string" && labels(b)[JOB_TAG] === job ? [b.id] : [],
      );
    },
    async info(box) {
      const said = await cli(["info", box]);
      if (notFound(said)) return null;
      if (said.code !== 0) throw failure("info", said);
      const got = last(said.out)?.sandbox as { state?: unknown } | undefined;
      const tag = labels(got)[JOB_TAG];
      const state = typeof got?.state === "string" ? got.state : "unknown";
      return typeof tag === "string" ? { job: tag, state } : { state };
    },
    async push(box, folder, into) {
      // Through Boat's API a file at a time (`boat push` goes over SSH, with a key of its own made on this machine).
      const made = await cli(["files", "mkdir", box, into]);
      if (notFound(made)) throw new NoBox(`no box ${box}`);
      if (made.code !== 0) throw failure("files mkdir", made);
      for (const name of readdirSync(folder)) {
        const said = await cli(["files", "put", box, join(folder, name), `${into}/${name}`]);
        if (notFound(said)) throw new NoBox(`no box ${box}`);
        if (said.code !== 0) throw failure("files put", said);
      }
    },
    async run(box, script) {
      const said = await cli(["exec", box, "--timeout", "60", "--", script]);
      if (notFound(said)) throw new NoBox(`no box ${box}`);
      const answer = last(said.out);
      if (typeof answer?.exitCode !== "number") throw failure("exec", said);
      return { code: answer.exitCode, out: typeof answer.stdout === "string" ? answer.stdout : "" };
    },
    async start(box, command) {
      const said = await cli(["exec", box, "--detach", "--", command]);
      if (notFound(said)) throw new NoBox(`no box ${box}`);
      if (said.code !== 0) throw failure("exec --detach", said);
    },
    async pull(box, file, to, signal) {
      const said = await cli(["files", "get", box, file, to], signal);
      if (said.code === 0) return true;
      // A box that isn't there says `not_found`; a file that isn't, a 404 in its message.
      if (notFound(said) || / 404 /.test(String(last(said.out)?.error ?? ""))) return false;
      throw failure("files get", said);
    },
    async remove(box) {
      const said = await cli(["delete", box, "--yes"]);
      if (said.code !== 0 && !notFound(said)) throw failure("delete", said);
    },
    async keep(box, lifetime) {
      const said = await cli(["extend", box, "--ttl", String(seconds(lifetime))]);
      if (notFound(said)) throw new NoBox(`no box ${box}`);
      if (said.code !== 0) throw failure("extend", said);
    },
  };
}

/** Boat's boxes as a target: as many at once as its plan runs (`activeSandboxes`; two on the trial). */
export class BoatTarget extends BoxTarget {
  constructor(options: Omit<BoxTargetOptions, "name" | "provider" | "systems" | "dir">) {
    super({
      deleteAfter: BOAT_LIFETIME,
      ...options,
      name: BOAT,
      provider: "Boat",
      systems: BOAT_SYSTEMS,
      dir: BOAT_DIR,
    });
  }
}

/**
 * The Boat target of an agent: `boat` found on its `PATH` (or where its installer puts it), never updating itself. With
 * a key, it runs in a home of its own (`home`, this agent's alone: `signInHome`), so neither the user's own sign-in nor
 * another agent's is its.
 */
export function boatTarget({
  env,
  version,
  mirrors,
  archives,
  files,
  home,
  key,
  room,
}: {
  env: Readonly<Record<string, string | undefined>>;
  version: string;
  mirrors: string;
  /** Where the files of its jobs are kept. */
  files: string;
  home: string;
  key: ProviderKey;
} & Pick<BoxTargetOptions, "archives" | "room">): BoatTarget {
  const more = () => {
    if (key.value === undefined) return { BOAT_NO_UPDATE: "1" };
    mkdirSync(home, { recursive: true, mode: 0o700 });
    return { BOAT_NO_UPDATE: "1", HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
  };
  const exec = execWith(boatPath(env), CLI_MS, more, CLI_MOST);
  const git = gitWith({ ...env, GIT_TERMINAL_PROMPT: "0" });
  const [boxes, commits] = [
    boatCli(exec, key, () => rmSync(home, { recursive: true, force: true })),
    mirrorCommits(mirrors, git),
  ];
  return new BoatTarget({ boxes, commits, archives, version, files, key, room });
}
