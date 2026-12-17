import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Git, gitWith } from "./checkout.ts";
import { type Exec, execWith } from "./codehost.ts";
import {
  type Job,
  type JobRequest,
  type Remote,
  StartCanceled,
  type Started,
  type Status,
  type Target,
} from "./model.ts";
import { resultIn } from "./remote.ts";
import { INSTABOX } from "./routing.ts";

export { INSTABOX };

/** The systems its boxes run: Linux only (Debian, x86-64). */
export const INSTABOX_SYSTEMS: readonly string[] = Object.freeze(["linux"]);

/** The metadata every box of a job carries: the job's id. Only a box with it, for that job, is ever deleted. */
export const JOB_TAG = "towerline-job";

/** Where a job's files are on its box (the box user's home is `/data/home`). */
export const BOX_DIR = "/data/home/towerline";

/** The states of a box that runs nothing: its job's script can't be asked. */
const STOPPED = ["stopped", "stopping", "suspended", "paused"];

/** No such box (the CLI's exit code 4): deleted, or never made. */
export class NoBox extends Error {}

/**
 * Instabox's boxes, as the target asks for them: through the `instabox` CLI, with its user's own sign-in (as the
 * GitHub target uses `gh`). Never with a credential from a repository. Each throws when the CLI can't do it.
 */
export interface Boxes {
  /** Why boxes can't be made now (no `instabox`, nobody signed in), or nothing when they can. */
  ready(): Promise<string | undefined>;
  /** How many boxes its plan runs at once (`maxMachines`), or nothing when it doesn't say. */
  plan(): Promise<number | undefined>;
  /** Makes a box for a job, with none of its user's credentials (`--no-vault --secrets none`): its id. */
  create(name: string, job: string, deleteAfter: string): Promise<string>;
  /** The boxes tagged with a job. */
  tagged(job: string): Promise<string[]>;
  /** A box's job (the one it is tagged with, if any) and state (`running`, `stopped`…), or `null` when there is none. */
  info(box: string): Promise<{ job?: string; state: string } | null>;
  /** Copies a folder's files into a folder of the box, made when missing. */
  push(box: string, folder: string, into: string): Promise<void>;
  /** Runs a short shell script there: its exit code and output. Throws `NoBox` when there is no such box. */
  run(box: string, script: string): Promise<{ code: number; out: string }>;
  /** Starts a command there in the background, which outlives the call. */
  start(box: string, command: string): Promise<void>;
  /** Copies one of its files here: false when the box or the file isn't there. */
  pull(box: string, file: string, to: string): Promise<boolean>;
  /** Deletes a box; one that isn't there is gone already. */
  remove(box: string): Promise<void>;
}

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
export function instaboxCli(exec: Exec): Boxes {
  const cli = async (args: string[]) => {
    const said = await exec(["instabox", ...args]);
    if (said.code === 127) throw new Error("`instabox` isn't installed");
    return said;
  };
  /** What a failed command said (`{"error": {"message"}}`), or its exit code. */
  const failure = (what: string, said: { code: number; out: string }) => {
    const message = (parse(said.out) as { error?: { message?: unknown } } | undefined)?.error?.message;
    const why = typeof message === "string" ? message : `exit ${said.code}`;
    if (said.code === 3) return new Error(`Instabox refused the sign-in (${why}): \`instabox login\``);
    return new Error(`\`instabox ${what}\` failed: ${why}`);
  };
  return {
    async ready() {
      const said = await exec(["instabox", "whoami", "--json"]);
      if (said.code === 127) return "`instabox` isn't installed (https://instabox.sh)";
      if (said.code === 3) return "`instabox` isn't signed in (`instabox login`)";
      return said.code === 0 ? undefined : `\`instabox whoami\` failed (exit ${said.code})`;
    },
    async plan() {
      const said = await cli(["usage", "--json"]);
      if (said.code !== 0) throw failure("usage", said);
      const most = (parse(said.out) as { limits?: { maxMachines?: unknown } } | undefined)?.limits?.maxMachines;
      return typeof most === "number" && Number.isInteger(most) && most >= 1 ? most : undefined;
    },
    async create(name, job, deleteAfter) {
      const said = await cli([
        "create",
        "--name",
        name,
        "--no-vault",
        "--secrets",
        "none",
        "--delete-after",
        deleteAfter,
        "--meta",
        `${JOB_TAG}=${job}`,
        "--json",
      ]);
      const id = (parse(said.out) as { id?: unknown } | undefined)?.id;
      if (said.code !== 0) throw failure("create", said);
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
    async pull(box, file, to) {
      const said = await cli(["pull", box, file, to, "--json"]);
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

/** A command's answer as JSON, or nothing. */
function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A job's commit, as a git bundle a box can read without any credential. */
export interface Commits {
  /**
   * Writes `job.bundle` into `into`: the commit (under `refs/towerline/<name>`) with its history and its repository's
   * branches as `refs/remotes/origin/*`, as a checkout with its whole history has them. False when its repository's
   * remote hasn't the commit (yet).
   */
  bundle(repo: string, commit: string, name: string, into: string): Promise<boolean>;
}

/**
 * Commits sent from mirrors of their repositories, kept in `mirrors` (one bare repository by URL): each fetched from
 * its remote with this machine's own git access, as `git fetch` in the project would. One repository is fetched once
 * at a time.
 */
export function mirrorCommits(mirrors: string, git: Git): Commits {
  const busy = new Map<string, Promise<unknown>>();
  const fails = async (args: readonly string[], cwd: string) => {
    const said = await git(args, cwd);
    if (said.code !== 0)
      throw new Error(`\`git ${args[0]}\` failed: ${said.err.split("\n").at(-1) || `exit ${said.code}`}`);
  };
  const bundle = async (repo: string, commit: string, name: string, into: string) => {
    const dir = join(mirrors, `${createHash("sha256").update(repo).digest("hex").slice(0, 16)}.git`);
    if (!existsSync(join(dir, "HEAD"))) {
      mkdirSync(mirrors, { recursive: true, mode: 0o700 });
      await fails(["init", "-q", "--bare", dir], mirrors);
    }
    const fetch = ["fetch", "-q", "--no-write-fetch-head", "--prune", "--end-of-options", repo];
    await fails([...fetch, "+refs/heads/*:refs/remotes/origin/*"], dir);
    const has = async () => (await git(["cat-file", "-e", `${commit}^{commit}`], dir)).code === 0;
    // A commit on no branch (a pull request's) is asked for by its id; a remote may refuse that.
    if (!(await has())) await git([...fetch, commit], dir);
    if (!(await has())) return false;
    const ref = `refs/towerline/${name}`;
    await fails(["update-ref", ref, commit], dir);
    try {
      await fails(["bundle", "create", "-q", join(into, "job.bundle"), ref, "--remotes"], dir);
    } finally {
      await git(["update-ref", "-d", ref], dir);
    }
    return true;
  };
  return {
    bundle(repo, commit, name, into) {
      const after = busy.get(repo) ?? Promise.resolve();
      const mine = after.catch(() => {}).then(() => bundle(repo, commit, name, into));
      busy.set(repo, mine);
      void mine.finally(() => busy.get(repo) === mine && busy.delete(repo)).catch(() => {});
      return mine;
    },
  };
}

/**
 * What runs on a job's box, in the background (`exec` is at most 10 minutes): its commit from the bundle, Towerline at
 * the agent's version (checked against the release's checksums), then its steps, as the dispatcher runs them on
 * GitHub's machines. Its values are files beside it, never its words. Its log ends with the result line, and `done`
 * says it ended, however it ended; `pid` is the script's (whether it runs), `pgid` what a cancel stops.
 */
export const JOB_SCRIPT = `#!/bin/bash
set -u
base=${BOX_DIR}
cd "$base" || exit 1
echo $$ > pid
ps -o pgid= -p $$ | tr -d ' ' > pgid
finish() {
  # What isn't JSON says nothing: the line is always one the agent reads.
  result=$(jq -ce 'objects' "$base/result.json" 2>/dev/null) || result='{}'
  # Steps stopped at the run's limit failed, whatever they said as they stopped.
  [ -f "$base/timedout" ] && result=$(jq -c 'if .result then .result = "failure" else . end' <<<"$result")
  code=$(cat "$base/exit" 2>/dev/null)
  [[ "$code" =~ ^[0-9]+$ ]] || code=null
  echo "towerline-result: $(jq -cn --argjson ended "$result" --argjson code "$code" '{v: 1, exitCode: $code} + $ended')"
  touch "$base/done"
}
trap finish EXIT
trap 'exit 143' TERM INT
exec >>"$base/log" 2>&1
# The watchdog. The agent asks how the job is every 10 seconds (and writes the time in \`seen\`): when it hasn't for
# 10 minutes, no one follows the job any more (an agent stopped that didn't come back), so its steps are stopped and
# the box powered off, which only its delete time ends then. A run past its limit (120 minutes, as on GitHub's
# machines) is stopped, and fails.
date +%s > seen
started=$(date +%s)
idle=$(cat idle-limit 2>/dev/null || echo 600)
limit=$(cat run-limit 2>/dev/null || echo 7200)
main=$$
(
  trap '' TERM
  while sleep $(( idle < 120 ? 1 : 60 )); do
    kill -0 "$main" 2>/dev/null || exit 0
    now=$(date +%s)
    if [ $(( now - $(cat seen 2>/dev/null || echo 0) )) -ge "$idle" ]; then
      echo "towerline: no agent asked for $idle seconds: its steps stopped, and the box powered off"
      kill -TERM -- "-$(cat pgid)" 2>/dev/null
      for _ in $(seq 1 30); do [ -f done ] && break; sleep 1; done
      sudo -n poweroff
      exit 0
    fi
    if [ ! -f timedout ] && [ $(( now - started )) -ge "$limit" ]; then
      echo "towerline: it ran $limit seconds, its limit: stopped"
      touch timedout
      kill -TERM -- "-$(cat pgid)" 2>/dev/null
    fi
  done
) &
[ -f cancel ] && { echo "towerline: canceled before it began"; exit 143; }
version=$(cat version)
commit=$(cat commit)
[[ "$version" =~ ^[0-9A-Za-z.+-]+$ ]] || { echo "towerline: not a version: $version"; exit 1; }
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || { echo "towerline: the commit is a full id (40 hex digits): not $commit"; exit 1; }
echo "towerline: on Instabox, $(uname -sm), commit $commit"
# The whole history and every branch, as a local checkout has: a job's steps may ask git for them.
git init -q job &&
  git -C job remote add origin "$(cat repo)" &&
  git -C job fetch -q "$base/job.bundle" 'refs/*:refs/*' &&
  git -C job for-each-ref --format='delete %(refname)' refs/towerline | git -C job update-ref --stdin &&
  git -C job -c advice.detachedHead=false checkout -q --detach "$commit" ||
  { echo "towerline: couldn't check out its commit"; exit 1; }
rm -f job.bundle
# The tools its setup steps ask for are the box's own: Instabox installs none (yet).
jq -r 'to_entries[] | "\\(.key) \\(.value.version // .value.file // "")"' tools.json | while read -r tool asked; do
  case "$tool" in
    go) have=$(go version 2>/dev/null) ;;
    java) have=$(java -version 2>&1 | head -n 1) ;;
    *) have=$("$tool" --version 2>/dev/null | head -n 1) ;;
  esac
  echo "towerline: $tool \${asked:-(any)} asked for; the box has \${have:-none}"
done
case "$(uname -m)" in
  x86_64) arch=x64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) echo "towerline: no Towerline for $(uname -sm)"; exit 1 ;;
esac
archive="towerline-$version-linux-$arch.tar.gz"
url="https://github.com/thiagodmont/towerline/releases/download/v$version"
curl -fsSL --retry 3 -o "$archive" "$url/$archive" &&
  curl -fsSL --retry 3 -o checksums.txt "$url/checksums.txt" &&
  grep -F "  $archive" checksums.txt | sha256sum -c --quiet - &&
  mkdir -p bin && tar -xzf "$archive" -C bin ||
  { echo "towerline: couldn't install Towerline $version"; exit 1; }
[ -f cancel ] && { echo "towerline: canceled before its steps"; exit 143; }
cd job
TOWERLINE_TARGET=${INSTABOX} "$base/bin/towerline" steps "$base/spec.json"
code=$?
# Their exit code only when they ran (wrote how they ended): otherwise the line says null.
[ -f "$base/result.json" ] && echo "$code" > "$base/exit"
exit "$code"
`;

/**
 * How a job's box is: `done` (it ended), `running`, or `gone` (its script isn't running and never ended). Each ask is
 * written down (`seen`): the box's watchdog stops a job no one asks after.
 */
export const STATUS_SCRIPT = `cd ${BOX_DIR} 2>/dev/null || { echo gone; exit 0; }
date +%s > seen
if [ -f done ]; then echo done
elif [ ! -f pid ] || kill -0 "$(cat pid)" 2>/dev/null; then echo running
else echo gone; fi`;

/** Stops a job's script, which then says how it ended; one that hasn't begun won't. */
export const CANCEL_SCRIPT = `cd ${BOX_DIR} 2>/dev/null || exit 0
touch cancel
[ -f pgid ] && kill -TERM -- "-$(cat pgid)" 2>/dev/null
exit 0`;

/** What the Instabox target is given: its boxes, its commits, the Towerline version a box installs, and its limits. */
export interface InstaboxOptions {
  boxes: Boxes;
  commits: Commits;
  /** The Towerline release a box installs: this agent's own. */
  version: string;
  /**
   * How many of its jobs run at once, at most: as many boxes as its plan runs at once (`maxMachines`, asked as it is
   * checked: one on Instabox's Free plan), or this when it is fewer. One until the plan is known.
   */
  room?: number;
  /**
   * When a box is deleted whatever happens: past a job's run limit (120 minutes, which the box keeps) and its setup.
   * Only the last word: the agent deletes its boxes, and a box no agent asks after powers off.
   */
  deleteAfter?: string;
  /** How long a start waits for its commit to reach its repository's remote (a push in progress), and how often. */
  pushWaitMs?: number;
  pushPollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Ended jobs, once their box said so: their log, and whether their script never said how it ended. */
interface Ended {
  log: string | null;
  gone: boolean;
}

/**
 * Instabox's boxes (docs/PLAN.md › Cloud targets): each job gets a new box, with none of its user's credentials, tagged
 * with the job. Its commit is sent from a mirror of its repository (a git bundle), Towerline is installed, its steps
 * run in the background, and the box is asked how it is doing; when it ended, its log is kept and the box deleted. Only
 * a workflow job of a commit that is (or is about to be) on its repository's remote, from a clean tree, goes there.
 */
export class InstaboxTarget implements Target {
  readonly name = INSTABOX;
  readonly runsJobs = true;
  readonly systems = [...INSTABOX_SYSTEMS];
  readonly #boxes: Boxes;
  readonly #commits: Commits;
  readonly #version: string;
  readonly #most: number;
  #room = 1;
  readonly #deleteAfter: string;
  readonly #pushWaitMs: number;
  readonly #pushPollMs: number;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  #why: string | undefined = "not checked yet";
  readonly #ended = new Map<string, Ended>();

  constructor({
    boxes,
    commits,
    version,
    room = Number.POSITIVE_INFINITY,
    deleteAfter = "130m",
    pushWaitMs = 10 * 60_000,
    pushPollMs = 5_000,
    now = Date.now,
    sleep = Bun.sleep,
  }: InstaboxOptions) {
    this.#boxes = boxes;
    this.#commits = commits;
    this.#version = version;
    this.#most = room;
    this.#deleteAfter = deleteAfter;
    this.#pushWaitMs = pushWaitMs;
    this.#pushPollMs = pushPollMs;
    this.#now = now;
    this.#sleep = sleep;
  }

  unavailable(): string | undefined {
    return this.#why;
  }

  async check(): Promise<void> {
    try {
      this.#why = await this.#boxes.ready();
      // Its plan says how many boxes run at once: a plan that changes is seen at the next check.
      if (this.#why === undefined) this.#room = Math.min(this.#most, (await this.#boxes.plan()) ?? 1);
    } catch (error) {
      this.#why = `Instabox couldn't be asked: ${(error as Error).message}`;
    }
  }

  /** How many of its jobs run at once now. */
  get room(): number {
    return this.#room;
  }

  refuses(job: JobRequest): string | undefined {
    if (job.commit === undefined) return "it has no commit: Instabox runs a commit";
    if (job.dirty === true) return "its working tree has changes: only a commit runs on Instabox";
    if (job.repo === undefined) return "it has no repository to send its commit from";
    // A run in the foreground of a pre-push hook holds the push: its commit won't be there while it waits.
    if (job.background !== true && job.steps?.pushed !== true) return "its commit isn't pushed yet";
    return undefined;
  }

  fits(): boolean {
    return true;
  }

  hasRoom(_job: Pick<Job, "weight">, running: readonly Pick<Job, "weight">[]): boolean {
    return running.length < this.#room;
  }

  async start(job: Job): Promise<Started> {
    const steps = job.steps;
    if (steps === undefined) throw new Error("it isn't a workflow job");
    const staged = mkdtempSync(join(tmpdir(), "towerline-box-"));
    try {
      await this.#bundle(job, staged);
      const files: Record<string, string> = {
        "job.sh": JOB_SCRIPT,
        "spec.json": JSON.stringify({ ...steps.spec, result: `${BOX_DIR}/result.json` }),
        "tools.json": JSON.stringify(steps.tools ?? {}),
        version: this.#version,
        commit: job.commit as string,
        repo: job.repo as string,
      };
      for (const [name, text] of Object.entries(files)) writeFileSync(join(staged, name), text, { mode: 0o600 });
      let box: string;
      try {
        box = await this.#boxes.create(boxName(job.id), job.id, this.#deleteAfter);
      } catch (error) {
        // It may have made one all the same (an answer lost): none is left behind.
        await this.#sweep(job.id).catch(() => {});
        throw error;
      }
      try {
        await this.#boxes.push(box, staged, BOX_DIR);
        await this.#boxes.start(box, `bash ${BOX_DIR}/job.sh`);
      } catch (error) {
        await this.#remove(box, job.id).catch(() => {});
        throw error;
      }
      const remote: Remote = { id: box };
      return { log: null, remote };
    } finally {
      rmSync(staged, { recursive: true, force: true });
    }
  }

  async status(job: Job): Promise<Status> {
    const box = (job.remote as Remote).id;
    let ended = this.#ended.get(job.id);
    if (ended === undefined) {
      let said: { code: number; out: string };
      try {
        said = await this.#boxes.run(box, STATUS_SCRIPT);
      } catch (error) {
        if (error instanceof NoBox) return { state: "lost", exitCode: null };
        // A box that stopped (its watchdog powered it off while no agent asked): its job is lost, and it goes.
        const info = await this.#boxes.info(box).catch(() => undefined);
        if (info === null) return { state: "lost", exitCode: null };
        if (info === undefined || !STOPPED.includes(info.state)) throw error;
        this.#ended.set(job.id, { log: null, gone: true });
        return this.status(job);
      }
      const word = said.out.trim();
      if (word === "running") return { state: "running" };
      if (word !== "done" && word !== "gone") {
        throw new Error(`its box didn't say how it is (exit ${said.code}): ${word.slice(0, 200)}`);
      }
      ended = { log: await this.#log(box), gone: word === "gone" };
      this.#ended.set(job.id, ended);
    }
    // Its log is kept: the box goes. One that can't be deleted now is asked again (its delete time is the last word).
    await this.#remove(box, job.id);
    if (ended.gone) return { state: "lost", exitCode: null };
    const end = ended.log === null ? undefined : resultIn(ended.log);
    // Steps that didn't say how they ended passed nothing: their outputs are unknown.
    if (end?.result === undefined) return { state: "failed", exitCode: end?.exitCode ?? null };
    const state =
      end.result.result === "success" && end.exitCode === 0
        ? "passed"
        : end.result.result === "cancelled"
          ? "canceled"
          : "failed";
    return { state, exitCode: end.exitCode, result: end.result };
  }

  async logs(job: Job): Promise<string | null> {
    const ended = this.#ended.get(job.id);
    this.#ended.delete(job.id);
    if (ended !== undefined) return ended.log;
    // One that didn't end here (canceled before its box said so): what its box has, while it is there.
    return this.#log((job.remote as Remote).id).catch(() => null);
  }

  async cancel(job: Job): Promise<void> {
    try {
      await this.#boxes.run((job.remote as Remote).id, CANCEL_SCRIPT);
    } catch (error) {
      // No box: nothing runs.
      if (!(error instanceof NoBox)) throw error;
    }
  }

  /** A job no one will follow (the agent stops, or starts again after a crash): its box is deleted, its steps with it. */
  async abandon(job: Job): Promise<void> {
    this.#ended.delete(job.id);
    await this.#remove((job.remote as Remote).id, job.id);
  }

  /**
   * Bundles the job's commit: a run in the background is queued as its push goes, so its commit is waited for. One
   * that never comes means the push didn't happen: the job is canceled. A run in the foreground was pushed before it
   * ran: a commit not there went to another remote, and fails the job at once.
   */
  async #bundle(job: Job, into: string): Promise<void> {
    const background = job.background === true;
    const until = this.#now() + (background ? this.#pushWaitMs : 0);
    for (;;) {
      if (await this.#commits.bundle(job.repo as string, job.commit as string, `job/${job.id}`, into)) return;
      if (!background) throw new Error(`its commit isn't on ${job.repo}: pushed to another remote?`);
      if (this.#now() >= until) throw new StartCanceled("its commit never reached its remote: the push didn't happen");
      await this.#sleep(this.#pushPollMs);
    }
  }

  /** A box's log, or nothing when it has none. */
  async #log(box: string): Promise<string | null> {
    const here = mkdtempSync(join(tmpdir(), "towerline-log-"));
    try {
      const to = join(here, "log");
      return (await this.#boxes.pull(box, `${BOX_DIR}/log`, to)) ? readFileSync(to, "utf8") : null;
    } finally {
      rmSync(here, { recursive: true, force: true });
    }
  }

  /** Deletes a job's box: only one tagged with that job (a box someone else made is never touched). */
  async #remove(box: string, job: string): Promise<void> {
    const info = await this.#boxes.info(box);
    if (info === null) return;
    if (info.job !== job) throw new Error(`box ${box} isn't job ${job}'s: left as it is`);
    await this.#boxes.remove(box);
  }

  /** Deletes the boxes tagged with a job. */
  async #sweep(job: string): Promise<void> {
    for (const box of await this.#boxes.tagged(job)) await this.#remove(box, job);
  }
}

/** A box's name for a job: `tl-` and its id (letters and digits, lowercase), at most 63 characters. */
export function boxName(id: string): string {
  return `tl-${id.toLowerCase().replace(/[^a-z0-9-]/g, "-")}`.slice(0, 63);
}

/** The target for an agent: the `instabox` CLI with its user's sign-in, and mirrors in Towerline's folder. */
export function instaboxTarget({
  env,
  version,
  mirrors,
}: {
  env: Readonly<Record<string, string | undefined>>;
  version: string;
  mirrors: string;
}): InstaboxTarget {
  const exec = execWith(instaboxPath(env), CLI_MS, { INSTABOX_NO_UPDATE_CHECK: "1", INSTABOX_QUIET: "1" });
  const git = gitWith({ ...env, GIT_TERMINAL_PROMPT: "0" });
  return new InstaboxTarget({ boxes: instaboxCli(exec), commits: mirrorCommits(mirrors, git), version });
}
