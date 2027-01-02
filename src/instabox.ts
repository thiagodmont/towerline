import { join } from "node:path";
import {
  type Boxes,
  BoxTarget,
  type BoxTargetOptions,
  CLI_MOST,
  cancelScript,
  JOB_TAG,
  jobScript,
  mirrorCommits,
  NoBox,
  NoSize,
  statusScript,
  waitOf,
} from "./boxes.ts";
import { gitWith } from "./checkout.ts";
import { SIZE } from "./clouds.ts";
import { type Exec, execWith } from "./exec.ts";
import { type ProviderKey, providerKey, signedOut, unsaid } from "./keys.ts";
import { StartRefused } from "./model.ts";
import { INSTABOX, KEY_VARS } from "./routing.ts";

export { INSTABOX };

/** The systems its boxes run: Linux only (Debian, x86-64). */
export const INSTABOX_SYSTEMS: readonly string[] = Object.freeze(["linux"]);

/** Where a job's files are on its box (the box user's home is `/data/home`). */
export const BOX_DIR = "/data/home/towerline";

/** What runs on an Instabox box, and how it is asked after (`boxes.ts`). */
export const JOB_SCRIPT = jobScript(BOX_DIR, INSTABOX, "Instabox");
export const STATUS_SCRIPT = statusScript(BOX_DIR);
export const CANCEL_SCRIPT = cancelScript(BOX_DIR);

/**
 * Takes the workspace's shared folder off a box, before anything of a job's commit is there (docs/plan/boxes.md): on a
 * paid plan each box has it, to read and to write, and `create` has no way to leave it out. First the program
 * that mounts it, so that nothing does from then on, as it may come a moment after the box; then the folder; and it is
 * looked at until it stays gone. It never deletes what is in it. `root` is where a test has all of these.
 */
export const folderOff = (
  root = "",
) => `there() { awk '$2 ~ "^${root}/insta_" || $3 ~ /^fuse\\.(volume|drive)$/ { print $2 }' ${root}/proc/mounts; }
program='[/]instabox (volume|drive) '
gone=0
for _ in $(seq 1 50); do
  sudo -n rm -f ${root}/usr/local/bin/instabox
  if [ ! -e ${root}/usr/local/bin/instabox ] && [ -z "$(there)" ] && ! pgrep -f "$program" >/dev/null; then
    gone=$(( gone + 1 ))
    [ "$gone" -lt 3 ] || break
  else
    gone=0
    there | while read -r at; do sudo -n umount -l "$at"; done
    sudo -n pkill -KILL -f "$program"
  fi
  sleep 0.2
done
if [ "$gone" -lt 3 ]; then
  echo "towerline: your workspace's shared folder couldn't be taken off this box, so the job doesn't run on it"
  exit 1
fi
# Where it was: a job that looks for it finds nothing, not an empty folder of the box's own.
{ sudo -n rm -f ${root}/insta_drive; sudo -n rmdir ${root}/insta_volume; } 2>/dev/null
exit 0
`;

/**
 * What `instabox create` answers when it made no box (its `error.code`, https://instabox.sh/docs/errors), and whether
 * that ends by itself: no host has room, too many starts, or as many boxes as the plan has (`concurrency_limit` for
 * those that run at once, `quota_exceeded` for all there are). By code, never by exit code: 75 is also an answer that
 * was lost on the way, whose box may be there.
 */
const REFUSED: Readonly<Record<string, boolean>> = {
  no_capacity: true,
  rate_limited: true,
  concurrency_limit: true,
  quota_exceeded: true,
  credit_exhausted: false,
  spend_limit_reached: false,
  spec_not_allowed: false,
};

/** How long one `instabox` command may take: a push of a large repository's commit included. */
const CLI_MS = 10 * 60_000;

/**
 * The folders `instabox` is looked for in besides `PATH`: its installer's (`~/.local/bin`), and Homebrew's (an agent
 * that launchd started has a short `PATH`).
 */
export function instaboxPath(env: Readonly<Record<string, string | undefined>>): string {
  const home = env.HOME === undefined || env.HOME === "" ? [] : [join(env.HOME, ".local", "bin")];
  return [env.PATH ?? "", ...home].filter((p) => p !== "").join(":");
}

/** The boxes through the `instabox` CLI: its answers read as JSON (`--json`), its exit codes as it documents them. */
export function instaboxCli(given: Exec, key: ProviderKey = providerKey(KEY_VARS.instabox as string, {})): Boxes {
  const exec: Exec = async (command, input, signal) => {
    const { value } = key;
    const said = await given(command, input, signal);
    return { ...said, out: unsaid(said.out, value) };
  };
  const cli = async (args: string[], signal?: AbortSignal) => {
    const said = await exec(["instabox", ...args], undefined, signal);
    if (said.code === 127) throw new Error("`instabox` isn't installed");
    return said;
  };
  /** What a failed command said (`{"error": {"message"}}`), or its exit code. */
  const failure = (what: string, said: { code: number; out: string }) => {
    const message = (parse(said.out) as { error?: { message?: unknown } } | undefined)?.error?.message;
    const why = typeof message === "string" ? message : `exit ${said.code}`;
    if (said.code === 3) return new Error(signedOut("Instabox", "instabox login", key));
    return new Error(`\`instabox ${what}\` failed: ${why}`);
  };
  /** The refusal a failed `create` said, which made nothing; or nothing when it failed in any other way. */
  const refusal = (said: { code: number; out: string }) => {
    const error = (parse(said.out) as { error?: Record<string, unknown> } | undefined)?.error;
    if (typeof error?.code !== "string" || !Object.hasOwn(REFUSED, error.code)) return undefined;
    // `no_capacity` that isn't `retryable` is an account no host is for: it stays so.
    const ends = REFUSED[error.code] === true && !(error.code === "no_capacity" && error.retryable === false);
    // Its plan had the size when it was last looked at.
    if (error.code === "spec_not_allowed") return new NoSize(failure("create", said).message, { ends });
    return new StartRefused(failure("create", said).message, { afterMs: waitOf(error.retryAfterSeconds), ends });
  };
  return {
    async ready() {
      const said = await exec(["instabox", "whoami", "--json"]);
      if (said.code === 127) return "its CLI, `instabox`, isn't installed (https://instabox.sh)";
      return said.code === 0 ? undefined : failure("whoami", said).message;
    },
    async plan() {
      const [usage, whoami] = await Promise.all([cli(["usage", "--json"]), cli(["whoami", "--json"])]);
      if (usage.code !== 0) throw failure("usage", usage);
      if (whoami.code !== 0) throw failure("whoami", whoami);
      const { limits } = Object(parse(usage.out)) as { limits?: { maxMachines?: unknown } };
      const its = Object(parse(whoami.out)) as { org?: { tier?: unknown }; plans?: unknown; allowedSpecs?: unknown };
      const { org, plans } = its;
      const sizes = sizesIn(its.allowedSpecs);
      // `usage` says how many boxes there may be, stopped ones too; the plans, how many may run. Neither says 0 for none.
      const plan = Array.isArray(plans) ? plans.find((one) => one?.tier === org?.tier) : undefined;
      const known = [limits?.maxMachines, plan?.maxRunning].filter((n) => Number.isInteger(n) && n >= 1);
      return {
        ...(known.length === 0 ? {} : { boxes: Math.min(...known) }),
        ...(sizes === undefined ? {} : { sizes }),
        ...(typeof org?.tier === "string" ? { isPaid: org.tier !== "free" } : {}),
      };
    },
    async create(name, job, deleteAfter, size, plan) {
      const [, processors, gb] = SIZE.exec(size ?? "") ?? [];
      const said = await cli([
        "create",
        "--name",
        name,
        "--no-vault",
        "--secrets",
        "none",
        // It never pauses by itself (docs/plan/boxes.md). The free plan has no choice of that.
        ...(plan?.isPaid === true ? ["--auto-suspend", "0"] : []),
        "--delete-after",
        deleteAfter,
        ...(processors === undefined ? [] : ["--vcpus", processors, "--mem-mib", String(Number(gb) * MIB)]),
        "--meta",
        `${JOB_TAG}=${job}`,
        "--json",
      ]);
      const id = (parse(said.out) as { id?: unknown } | undefined)?.id;
      if (said.code !== 0) throw refusal(said) ?? failure("create", said);
      if (typeof id !== "string") throw new Error("`instabox create` didn't say which box it made");
      return id;
    },
    async tagged(job) {
      const said = await cli(["ls", "--meta", `${JOB_TAG}=${job}`, "--json"]);
      if (said.code !== 0) throw failure("ls", said);
      const boxes = parse(said.out);
      if (!Array.isArray(boxes)) throw new Error("`instabox ls` didn't list boxes");
      // The server filters; each is checked again all the same.
      return boxes.flatMap((b: { id?: unknown; metadata?: Record<string, unknown> }) =>
        typeof b?.id === "string" && b.metadata?.[JOB_TAG] === job ? [b.id] : [],
      );
    },
    async info(box) {
      const said = await cli(["get", box, "--json"]);
      if (said.code === 4) return null;
      if (said.code !== 0) throw failure("get", said);
      const got = parse(said.out) as { state?: unknown; metadata?: Record<string, unknown> } | undefined;
      const tag = got?.metadata?.[JOB_TAG];
      const state = typeof got?.state === "string" ? got.state : "unknown";
      return typeof tag === "string" ? { job: tag, state } : { state };
    },
    async push(box, folder, into) {
      // A folder's files into the box's folder itself (the trailing `/`), which is made when missing.
      const said = await cli(["push", "-p", box, `${folder.replace(/\/+$/, "")}/`, into, "--json"]);
      if (said.code === 4) throw new NoBox(`no box ${box}`);
      if (said.code !== 0) throw failure("push", said);
    },
    async run(box, script) {
      const said = await cli(["exec", box, "--timeout", "60", "--json", "--", script]);
      const answer = parse(said.out) as
        | { exitCode?: unknown; stdout?: unknown; error?: { code?: unknown; message?: unknown } }
        | undefined;
      if (answer?.error?.code === "not_found") throw new NoBox(`no box ${box}`);
      if (typeof answer?.exitCode !== "number") throw failure("exec", said);
      return { code: answer.exitCode, out: typeof answer.stdout === "string" ? answer.stdout : "" };
    },
    async start(box, command) {
      const said = await cli(["exec", "--background", box, "--json", "--", command]);
      if (said.code === 4) throw new NoBox(`no box ${box}`);
      if (said.code !== 0) throw failure("exec --background", said);
    },
    async pull(box, file, to, signal) {
      const said = await cli(["pull", box, file, to, "--json"], signal);
      if (said.code === 4) return false;
      if (said.code !== 0) throw failure("pull", said);
      return true;
    },
    async remove(box) {
      const said = await cli(["rm", "--yes", box, "--json"]);
      if (said.code !== 0 && said.code !== 4) throw failure("rm", said);
    },
  };
}

const MIB = 1024;

/** The sizes an account may have, as `whoami` says them (`{"vcpus": 4, "memMiB": 8192}`), its default first; or nothing. */
function sizesIn(specs: unknown): string[] | undefined {
  if (!Array.isArray(specs)) return undefined;
  const sizes = specs.map((spec) => `${spec?.vcpus}x${Number(spec?.memMiB) / MIB}`).filter((size) => SIZE.test(size));
  return sizes.length === 0 ? undefined : [...new Set(sizes)];
}

/** A command's answer as JSON, or nothing. */
function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Instabox's boxes as a target: as many at once as its plan runs (one on the Free plan). */
export class InstaboxTarget extends BoxTarget {
  constructor(options: Omit<BoxTargetOptions, "name" | "provider" | "systems" | "dir" | "first">) {
    const its = { name: INSTABOX, provider: "Instabox", systems: INSTABOX_SYSTEMS, dir: BOX_DIR, first: folderOff() };
    super({ ...options, ...its });
  }
}

/** The target for an agent: the `instabox` CLI with its user's sign-in, and mirrors in Towerline's folder. */
export function instaboxTarget({
  env,
  version,
  mirrors,
  archives,
  files,
  key,
  room,
  size,
}: {
  env: Readonly<Record<string, string | undefined>>;
  version: string;
  mirrors: string;
  /** Where the files of its jobs are kept. */
  files: string;
  key: ProviderKey;
} & Pick<BoxTargetOptions, "archives" | "room" | "size">): InstaboxTarget {
  const more = () => {
    const { value } = key;
    return {
      INSTABOX_NO_UPDATE_CHECK: "1",
      INSTABOX_QUIET: "1",
      // The CLI's own variable for a key, which comes before its sign-in.
      ...(value === undefined ? {} : { INSTABOX_API_KEY: value }),
    };
  };
  const exec = execWith(instaboxPath(env), CLI_MS, more, CLI_MOST);
  const git = gitWith({ ...env, GIT_TERMINAL_PROMPT: "0" });
  const [boxes, commits] = [instaboxCli(exec, key), mirrorCommits(mirrors, git)];
  return new InstaboxTarget({ boxes, commits, archives, version, files, key, room, size });
}
