import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LogCopy, PackCopy } from "./boxfiles.ts";
import type { Git } from "./checkout.ts";
import { sizeText } from "./clouds.ts";
import { type KeyPlace, type ProviderKey, placeOfKey } from "./keys.ts";
import {
  ARCHIVE_LINK,
  type Archives,
  curlSettings,
  LARGE_LIST,
  LARGE_SCRIPT,
  largeFiles,
  largeScript,
  without,
} from "./large.ts";
import { cutText, keptOf, LOG_CAP } from "./logs.ts";
import {
  type Job,
  type JobRequest,
  NotNow,
  type Packed,
  type Remote,
  StartCanceled,
  type Started,
  StartRefused,
  type StartTurn,
  type Status,
  type Target,
} from "./model.ts";
import { printable } from "./printable.ts";
import { endOf, resultIn } from "./remote.ts";
import { onGitHub } from "./repositories.ts";
import { TOOLS_VAR } from "./tools.ts";

/*
 * What every target that runs a job on a box of its own shares (docs/plan/targets.md › Cloud targets): the box's client
 * (`Boxes`, one per provider), the job's commit as a git bundle, the script a box runs, and the target itself.
 */

/** The metadata every box of a job carries: the job's id. Only a box with it, for that job, is ever deleted. */
export const JOB_TAG = "towerline-job";

/** The most a provider's CLI may say, in bytes: its answers are short, and what a box prints is in some of them. */
export const CLI_MOST = 8 * 1024 ** 2;

/** The states of a box that runs nothing: its job's script can't be asked. */
const STOPPED = ["stopped", "stopping", "suspended", "paused"];

/** No such box: deleted, or never made. */
export class NoBox extends Error {}

/** No box was made, as the provider's plan has none of the size asked for. */
export class NoSize extends StartRefused {}

/** How long a provider says to wait before the next start, in ms, from the seconds it gives; or nothing. */
export const waitOf = (seconds: unknown): number | undefined =>
  typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;

/**
 * A provider's boxes, as a box target asks for them: through its CLI, with its user's own sign-in (as the GitHub
 * target uses `gh`). Never with a credential from a repository. Each throws when the CLI can't do it.
 */
/** What a provider says of its plan, as far as it does. */
export interface Plan {
  /** How many boxes run at once. */
  boxes?: number;
  /** The sizes there are (`SIZE`), the provider's own first: with none said, there is no choice. */
  sizes?: readonly string[];
  /** Whether it is a paid one, where that makes a box another. */
  isPaid?: boolean;
}

export interface Boxes {
  /** Why boxes can't be made now (no `instabox`, nobody signed in), or nothing when they can. */
  ready(): Promise<string | undefined>;
  plan(): Promise<Plan>;
  /**
   * Makes a box for a job, with none of its user's credentials (`--no-vault --secrets none`): its id. Of `size`, if any. `plan`:
   * what was said of it last.
   */
  create(name: string, job: string, deleteAfter: string, size?: string, plan?: Plan): Promise<string>;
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
  /** Copies one of its files here, until `signal` stops it: false when the box or the file isn't there. */
  pull(box: string, file: string, to: string, signal?: AbortSignal): Promise<boolean>;
  /** Deletes a box; one that isn't there is gone already. */
  remove(box: string): Promise<void>;
  /**
   * Gives a box `lifetime` more from now: a provider whose boxes live only as long as they are kept has it, and
   * `deleteAfter` is then their lifetime (an agent that stops asking leaves its boxes only that long).
   */
  keep?(box: string, lifetime: string): Promise<void>;
  /**
   * Deletes the boxes made for jobs that aren't `followed` (`Target.tidy`): a provider that never deletes one by itself
   * has it.
   */
  tidy?(followed: (job: string) => boolean): Promise<void>;
}

/** A job's commit, as a git bundle a box can read without any credential. */
export interface Commits {
  /**
   * Writes `job.bundle` into `into`: the commit (under `refs/towerline/<name>`) with its history and its repository's
   * branches as `refs/remotes/origin/*`, as a checkout with its whole history has them. False when its repository's
   * remote hasn't the commit (yet).
   *
   * `hasArchive` says whether the box can get the commit's large files elsewhere, and is asked only when that is worth it:
   * the bundle is then without those, and `LARGE_LIST` beside it says which they are.
   */
  bundle(
    repo: string,
    commit: string,
    name: string,
    into: string,
    signal?: AbortSignal,
    hasArchive?: () => Promise<boolean>,
  ): Promise<boolean>;
}

/**
 * Commits sent from mirrors of their repositories, kept in `mirrors` (one bare repository by URL): each fetched from
 * its remote with this machine's own git access, as `git fetch` in the project would. One repository is fetched once
 * at a time.
 *
 * `exact`: whether only a repository's own address may answer for it, now. Git follows an address that sends it on to
 * another, signed in there as this machine's user: a machine limited to the first would be sent the second's code
 * (docs/plan/limits.md › Limiting a machine to some projects). GitHub's own only send a renamed repository's on to
 * itself.
 */
/**
 * What each mirror is doing, by its folder: one thing at a time, whoever asks. Every box target of an agent sends
 * commits from the same mirrors (two jobs on two providers at once would make one mirror twice).
 */
const busy = new Map<string, Promise<unknown>>();

export function mirrorCommits(mirrors: string, gitHere: Git, exact: () => boolean = () => false): Commits {
  // What came by another address before stays out of the mirrors of those that are exact.
  const mirrorOf = (repo: string, only: boolean) =>
    join(mirrors, `${createHash("sha256").update(repo).digest("hex").slice(0, 16)}${only ? "-exact" : ""}.git`);
  const bundle = async (
    [dir, only]: [string, boolean],
    [repo, commit, name, into]: [string, string, string, string],
    signal: AbortSignal | undefined,
    hasArchive: (() => Promise<boolean>) | undefined,
  ) => {
    const git = (args: readonly string[], cwd: string) => gitHere(args, cwd, signal);
    const fails = async (args: readonly string[], cwd: string, settings: readonly string[] = []) => {
      const said = await git([...settings, ...args], cwd);
      if (said.code !== 0)
        throw new Error(`\`git ${args[0]}\` failed: ${said.err.split("\n").at(-1) || `exit ${said.code}`}`);
    };
    if (!existsSync(join(dir, "HEAD"))) {
      mkdirSync(mirrors, { recursive: true, mode: 0o700 });
      await fails(["init", "-q", "--bare", dir], mirrors);
    }
    if (only) {
      // For this address by itself too: a user's setting for its host goes before one for all.
      for (const of of ["http", ...(/^https?:/i.test(repo) ? [`http.${repo}`] : [])]) {
        await fails(["config", `${of}.followRedirects`, "false"], dir);
      }
    }
    const fetch = ["fetch", "-q", "--no-write-fetch-head", "--prune", "--end-of-options", repo];
    await fails([...fetch, "+refs/heads/*:refs/remotes/origin/*"], dir);
    const has = async () => (await git(["cat-file", "-e", `${commit}^{commit}`], dir)).code === 0;
    // A commit on no branch (a pull request's) is asked for by its id; a remote may refuse that.
    if (!(await has())) await git([...fetch, commit], dir);
    if (!(await has())) return false;
    const listed = hasArchive === undefined ? undefined : await largeFiles(git, dir, commit);
    const large = listed !== undefined && (await hasArchive?.()) ? listed : undefined;
    if (large !== undefined) writeFileSync(join(into, LARGE_LIST), large, { mode: 0o600 });
    const but = large === undefined ? [] : without(large);
    const ref = `refs/towerline/${name}`;
    await fails(["update-ref", ref, commit], dir);
    try {
      // With a bitmap of the mirror, git would send an old version as what changed in a file that is left out: the box
      // couldn't read it.
      const settings = but.length === 0 ? [] : ["-c", "pack.useBitmaps=false"];
      await fails(["bundle", "create", "-q", join(into, "job.bundle"), ref, "--remotes", ...but], dir, settings);
    } finally {
      await gitHere(["update-ref", "-d", ref], dir);
    }
    return true;
  };
  return {
    bundle(repo, commit, name, into, signal, hasArchive) {
      const only = exact() && onGitHub(repo) === undefined;
      const dir = mirrorOf(repo, only);
      const after = busy.get(dir) ?? Promise.resolve();
      const mine = after
        .catch(() => {})
        .then(() => bundle([dir, only], [repo, commit, name, into], signal, hasArchive));
      busy.set(dir, mine);
      void mine.finally(() => busy.get(dir) === mine && busy.delete(dir)).catch(() => {});
      return mine;
    },
  };
}

/** How long a start waits for its commit to reach its repository's remote, and how often it looks. */
const PUSH_WAIT_MS = 10 * 60_000;
const PUSH_POLL_MS = 5_000;

/** How often a host is asked for the address of a commit's large files, and how long between. */
const LINK_TRIES = 5;
const LINK_POLL_MS = 5_000;

/** Why a job can't run from its commit alone, in a clone made elsewhere (`where`), or nothing when it can. */
export function notACommit(job: JobRequest, where: string): string | undefined {
  if (job.commit === undefined) return `it has no commit: ${where} runs a commit`;
  if (job.dirty === true) return `its working tree has changes: only a commit runs on ${where}`;
  if (job.repo === undefined) return "it has no repository to send its commit from";
  // A run in the foreground of a pre-push hook holds the push: its commit won't be there while it waits.
  if (job.background !== true && job.steps?.pushed !== true) return "its commit isn't pushed yet";
  return undefined;
}

/**
 * Bundles a job's commit into a folder: a run in the background is queued as its push goes, so its commit is waited for.
 * One that never comes means the push didn't happen: the job is canceled. A run in the foreground was pushed before it
 * ran: a commit not there went to another remote, and fails the job at once. `turn` is told when it is waited for, and
 * when it came.
 */
export async function commitInto(
  commits: Commits,
  job: Job,
  into: string,
  options: { pushWaitMs?: number; pushPollMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> },
  turn?: StartTurn,
  hasArchive?: () => Promise<boolean>,
): Promise<void> {
  const { pushWaitMs = PUSH_WAIT_MS, pushPollMs = PUSH_POLL_MS, now = Date.now, sleep = Bun.sleep } = options;
  const background = job.background === true;
  const until = now() + (background ? pushWaitMs : 0);
  for (let tries = 0; ; tries++) {
    const ref = `job/${job.id}`;
    if (await commits.bundle(job.repo as string, job.commit as string, ref, into, undefined, hasArchive)) {
      if (tries > 0) turn?.asks();
      return;
    }
    if (!background) throw new Error(`its commit isn't on ${job.repo}: pushed to another remote?`);
    if (now() >= until) throw new StartCanceled("its commit never reached its remote: the push didn't happen");
    if (tries === 0) turn?.waits();
    await sleep(pushPollMs);
  }
}

/**
 * What runs on a job's box, in the background (`exec` is at most 10 minutes): its commit from the bundle, Towerline at
 * the agent's version (checked against the release's checksums), then its steps, as the dispatcher runs them on
 * GitHub's machines. Its values are files beside it, never its words. Its log ends with the result line, and `done`
 * says it ended, however it ended; `pid` is the script's (whether it runs), `pgid` what a cancel stops. `powerOff` is
 * how a box of the provider's is powered off from inside. What a provider's boxes need before anything of the commit is
 * there is beside it (`first.sh`): where that fails, none of it comes there.
 */
export function jobScript(dir: string, target: string, provider: string, powerOff = "sudo -n poweroff"): string {
  return `#!/bin/bash
set -u
base=${dir}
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
      ${powerOff}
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
echo "towerline: on ${provider}, $(uname -sm), commit $commit"
[ ! -f first.sh ] || bash first.sh || exit 1
# The whole history and every branch, as a local checkout has: a job's steps may ask git for them.
git init -q job &&
  git -C job remote add origin "$(cat repo)" &&
  { if [ -f ${LARGE_SCRIPT} ]; then bash ${LARGE_SCRIPT}; else git -C job fetch -q "$base/job.bundle" 'refs/*:refs/*'; fi; } &&
  git -C job for-each-ref --format='delete %(refname)' refs/towerline | git -C job update-ref --stdin &&
  git -C job -c advice.detachedHead=false checkout -q --detach "$commit" ||
  { echo "towerline: couldn't check out its commit"; exit 1; }
rm -f job.bundle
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
# The box is this job's alone: its setup steps install there the versions they ask for (src/tools.ts).
TOWERLINE_TARGET=${target} ${TOOLS_VAR}="$base/tools" "$base/bin/towerline" steps "$base/spec.json"
code=$?
# Their exit code only when they ran (wrote how they ended): otherwise the line says null.
[ -f "$base/result.json" ] && echo "$code" > "$base/exit"
exit "$code"
`;
}

/** Where a job's steps pack the files they keep, in its folder on its box. */
const PACK = "files.pack";

/** What is kept of a box's log: a log is `LOG_CAP` at most, with the line Towerline writes before it. */
const LOG_MOST = LOG_CAP - 1024;

/**
 * Leaves the end of a long log on its box, in the log's place: how its job ended is on its last line. Only a box that
 * does as it is told does it, so what comes here is limited here too (`LogCopy`).
 */
const cutLog = (most: number) => `if [ "$(( $(wc -c < log || echo 0) ))" -gt ${most} ]; then
  { echo "${cutText(most)}"; tail -c ${keptOf(most)} log; } > "log.$$" && mv "log.$$" log || rm -f "log.$$"
fi 2>/dev/null`;

/**
 * How a job's box is: `done` (it ended; `done files` when its steps packed files), `running`, or `gone` (its script isn't
 * running and never ended). Each ask is written down (`seen`): the box's watchdog stops a job no one asks after. The log
 * of one that ended is cut to its last `most` bytes.
 */
export function statusScript(dir: string, most: number = LOG_MOST): string {
  return `cd ${dir} 2>/dev/null || { echo gone; exit 0; }
date +%s > seen
if [ -f done ]; then how=done; [ -f ${PACK} ] && how="done files"
elif [ ! -f pid ] || kill -0 "$(cat pid)" 2>/dev/null; then echo running; exit 0
else how=gone; fi
${cutLog(most)}
echo "$how"`;
}

/** Cuts the log of a job that isn't waited for any more, to its last `most` bytes. */
export function cutScript(dir: string, most: number = LOG_MOST): string {
  return `cd ${dir} 2>/dev/null || exit 0
${cutLog(most)}
exit 0`;
}

/**
 * Stops a job's script, which then says how it ended; one that hasn't begun won't. In `kill -s TERM`'s words: a
 * provider may run it with a `sh` that takes no `--` after `-TERM` (Celesto's, dash).
 */
export function cancelScript(dir: string): string {
  return `cd ${dir} 2>/dev/null || exit 0
touch cancel
[ -f pgid ] && kill -s TERM -- "-$(cat pgid)" 2>/dev/null
exit 0`;
}

/** What a box target is given: what it is, its boxes, its commits, the Towerline version a box installs, its limits. */
export interface BoxTargetOptions {
  /** Its name, as `TOWERLINE_TARGETS` and a job's `targets` say it. */
  name: string;
  /** Its provider's name, in words. */
  provider: string;
  /** The systems its boxes run. */
  systems: readonly string[];
  /** Where a job's files are on its box. */
  dir: string;
  /** How its box is powered off from inside, when `sudo poweroff` isn't there. */
  powerOff?: string;
  /** What its box runs before anything of a job's commit is there: the job doesn't run where this fails, and says why. */
  first?: string;
  /** Its provider's key, when it can have one from the environment. */
  key?: ProviderKey;
  boxes: Boxes;
  commits: Commits;
  /** Where its box gets a commit's large files: without it, all of the commit is sent from here. */
  archives?: Archives | undefined;
  /** The Towerline release a box installs: this agent's own. */
  version: string;
  /** The folder the files of jobs are kept in (`src/files.ts`): without it, none are brought from a box. */
  files?: string;
  /** How long a job's log, or its files, may take to come, and how long one ask about the job waits for them. */
  copyMs?: number;
  copyWaitMs?: number;
  /** How much of a job's log is kept: its end. */
  logMost?: number;
  /**
   * When a job its box still says is running isn't waited for any more, from when the queue gave it its place, and from
   * its cancel: its box is deleted then. The box has a limit of its own (120 minutes), which its job could take away.
   */
  mostMs?: number;
  cancelMs?: number;
  /**
   * How many of its jobs run at once, at most: as many boxes as its plan runs at once (`Boxes.plan`, asked as it is
   * checked), or this, as it is now, when it is fewer. One until the plan is known.
   */
  room?: (() => number | undefined) | undefined;
  /** The size of the boxes to come, as it is now (`SIZE`); the provider's own with none. */
  size?: (() => string | undefined) | undefined;
  /**
   * When a box is deleted whatever happens: past a job's run limit (120 minutes, which the box keeps) and its setup.
   * Only the last word: the agent deletes its boxes, and a box no agent asks after powers off. With boxes that are
   * kept (`Boxes.keep`), how long one lives past the last time it was kept.
   */
  deleteAfter?: string;
  /** How often a running job's box is kept, at most (`Boxes.keep`): it is when its job is asked after. */
  keepEveryMs?: number;
  /** How long a start waits for its commit to reach its repository's remote (a push in progress), and how often. */
  pushWaitMs?: number;
  pushPollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** How long an ask waits for a job's log, and for its files: most come within it, so the job ends at that ask. */
const COPY_WAIT_MS = 5_000;

/**
 * How long a job has on a box: its run limit (120 minutes, which its box keeps), and what comes before its steps: its
 * push (waited for up to 10 minutes), its box, its commit's way there and Towerline's install.
 */
const MOST_MS = 155 * 60_000;

/** How long a job may take to stop once it is canceled: as long as GitHub gives one. */
const CANCEL_MS = 5 * 60_000;

/** How a job ended, once nothing runs there. */
type End = Exclude<Status, { state: "running" }>;

const LOST: End = { state: "lost", exitCode: null };

/** An ended job: its log, and how it ended. */
interface Ended {
  log: string | null;
  how: End;
}

/** A job that ends, its log on its way: what its box said, and why it isn't waited for any more though it runs there. */
interface Ending {
  copy: LogCopy;
  word: string;
  past?: Past | undefined;
}

/** Why a job is given up, and how it ends then, whatever its box says. */
interface Past {
  why: string;
  how: End;
}

/**
 * A provider's boxes as a target (docs/plan/targets.md › Cloud targets): each job gets a new box, with none of its
 * user's credentials, tagged with the job. Its commit is sent from a mirror of its repository (a git bundle), Towerline
 * is installed, its steps run in the background, and the box is asked how it is doing; when it ended, its log and its
 * files are kept and the box deleted. Only a workflow job of a commit that is (or is about to be) on its repository's
 * remote, from a clean tree, goes there.
 */
export class BoxTarget implements Target {
  readonly name: string;
  readonly runsJobs = true;
  readonly systems: readonly string[];
  readonly #provider: string;
  readonly #dir: string;
  readonly #powerOff: string | undefined;
  readonly #first: string | undefined;
  readonly #boxes: Boxes;
  readonly #commits: Commits;
  readonly #archives: Archives | undefined;
  readonly #version: string;
  readonly #files: string | undefined;
  readonly #copyMs: number | undefined;
  readonly #copyWaitMs: number;
  readonly #logMost: number;
  readonly #mostMs: number;
  readonly #cancelMs: number;
  readonly #most: () => number | undefined;
  readonly #size: () => string | undefined;
  /** Its plan, once a check has heard it. */
  #plan: Plan | undefined;
  /** The sizes that its provider refused since, for a job that asked for one of its own. */
  readonly #lacks = new Set<string>();
  readonly #deleteAfter: string;
  readonly #keepEveryMs: number;
  readonly #pushWaitMs: number;
  readonly #pushPollMs: number;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #key: ProviderKey | undefined;
  #why: string | undefined = "not checked yet";
  /** Counts the checks, and has the last that answered: one that began before it says nothing any more, as the key may have changed since. */
  #checks = 0;
  #answered = 0;
  /** The jobs whose log is on its way: one copy of it at a time, however often they are asked after. */
  readonly #ending = new Map<string, Ending>();
  readonly #ended = new Map<string, Ended>();
  /** The files of ended jobs, on their way here or here. */
  readonly #copies = new Map<string, PackCopy>();
  /** The jobs started here whose end isn't kept yet; and those that start. */
  readonly #followed = new Set<string>();
  readonly #starting = new Set<string>();
  /** Those of them that another agent started, until their box is known to be theirs: nothing is run in it before. */
  readonly #unproven = new Set<string>();
  /** The agent stops: no one would follow a box made from here on (`tidy`). */
  #stopped = false;
  /** The jobs asked to stop, and when first: their files aren't brought, though their steps had ended by then. */
  readonly #canceled = new Map<string, number>();
  /** When the box of each job first said that it ended, while its log isn't here: that is tried again for a while. */
  readonly #done = new Map<string, number>();
  /** When each running job's box was last kept. */
  readonly #kept = new Map<string, number>();

  constructor({
    name,
    provider,
    systems,
    dir,
    powerOff,
    first,
    key,
    boxes,
    commits,
    archives,
    version,
    files,
    copyMs,
    copyWaitMs = COPY_WAIT_MS,
    logMost = LOG_MOST,
    mostMs = MOST_MS,
    cancelMs = CANCEL_MS,
    room = () => undefined,
    size = () => undefined,
    deleteAfter = "130m",
    keepEveryMs = 60_000,
    pushWaitMs = PUSH_WAIT_MS,
    pushPollMs = PUSH_POLL_MS,
    now = Date.now,
    sleep = Bun.sleep,
  }: BoxTargetOptions) {
    this.name = name;
    this.#provider = provider;
    this.systems = [...systems];
    this.#dir = dir;
    this.#powerOff = powerOff;
    this.#first = first;
    this.#key = key;
    this.#boxes = boxes;
    this.#commits = commits;
    this.#archives = archives;
    this.#version = version;
    this.#files = files;
    this.#copyMs = copyMs;
    this.#copyWaitMs = copyWaitMs;
    this.#logMost = logMost;
    this.#mostMs = mostMs;
    this.#cancelMs = cancelMs;
    this.#most = room;
    this.#size = size;
    this.#deleteAfter = deleteAfter;
    this.#keepEveryMs = keepEveryMs;
    this.#pushWaitMs = pushWaitMs;
    this.#pushPollMs = pushPollMs;
    this.#now = now;
    this.#sleep = sleep;
  }

  unavailable(): string | undefined {
    if (this.#why !== undefined) return this.#why;
    const [size, sizes] = [this.size, this.sizes];
    // A plan that changed, or a setting written by hand: each start would be refused.
    if (size === undefined || sizes === undefined || sizes.includes(size)) return undefined;
    return `its plan has no box of ${sizeText(size)}: choose another size (\`towerline config set size.${this.name} ${sizes[0]}\`), or unset it`;
  }

  async check(): Promise<void> {
    const nth = ++this.#checks;
    let plan = this.#plan;
    let why: string | undefined;
    try {
      why = (await this.#key?.look?.()) ?? (await this.#boxes.ready());
      // Its plan says how many boxes run at once: a plan that changes is seen at the next check.
      if (why === undefined) plan = await this.#boxes.plan();
    } catch (error) {
      why = `${this.#provider} couldn't be asked: ${(error as Error).message}`;
    }
    if (nth < this.#answered) return;
    this.#answered = nth;
    this.#why = why;
    this.#plan = plan;
    this.#lacks.clear();
  }

  /** Where its provider's key is now, when it can have one. */
  get key(): KeyPlace | undefined {
    return this.#key === undefined ? undefined : placeOfKey(this.#key);
  }

  async tidy(all = false): Promise<void> {
    this.#stopped ||= all;
    // Those that run stay, as the agent stops: the next one follows them on.
    await this.#boxes.tidy?.((job) => this.#followed.has(job) || (!all && this.#starting.has(job)));
  }

  /** How many of its jobs run at once now. */
  get room(): number {
    if (this.#plan === undefined) return 1;
    // A plan that doesn't say runs what its user says, or one: what is refused then waits.
    const { boxes } = this.#plan;
    return boxes === undefined ? (this.most ?? 1) : Math.min(this.most ?? boxes, boxes);
  }

  get most(): number | undefined {
    return this.#most();
  }

  get plan(): number | undefined {
    return this.#plan?.boxes;
  }

  get sizes(): readonly string[] | undefined {
    return this.#plan?.sizes;
  }

  get size(): string | undefined {
    return this.#size();
  }

  refuses(job: JobRequest): string | undefined {
    const size = this.#sizeFor(job);
    // Not by what its plan is known to have: a run looks at that before it queues a job, and one that waits would wait on.
    return (
      notACommit(job, this.#provider) ??
      (size !== undefined && this.#lacks.has(size) ? `its plan has no box of ${sizeText(size)}` : undefined)
    );
  }

  /** The size of box that a job asks for itself: over the one its user chose. */
  #sizeFor(job: Pick<JobRequest, "steps">): string | undefined {
    return job.steps?.sizes?.[this.name];
  }

  fits(): boolean {
    return true;
  }

  hasRoom(_job: Pick<Job, "weight">, running: readonly Pick<Job, "weight">[]): boolean {
    return running.length < this.room;
  }

  async start(job: Job, turn?: StartTurn): Promise<Started> {
    const steps = job.steps;
    if (steps === undefined) throw new Error("it isn't a workflow job");
    const staged = mkdtempSync(join(tmpdir(), "towerline-box-"));
    this.#starting.add(job.id);
    try {
      const times = { pushWaitMs: this.#pushWaitMs, pushPollMs: this.#pushPollMs, now: this.#now, sleep: this.#sleep };
      const archive = async () => await this.#archives?.(job.repo as string, job.commit as string);
      await commitInto(this.#commits, job, staged, times, turn, async () => (await archive()) !== undefined);
      const isSplit = existsSync(join(staged, LARGE_LIST));
      const spec = {
        ...steps.spec,
        result: `${this.#dir}/result.json`,
        ...(this.#files === undefined ? {} : { files: `${this.#dir}/${PACK}` }),
      };
      const files: Record<string, string> = {
        "job.sh": jobScript(this.#dir, this.name, this.#provider, this.#powerOff),
        ...(this.#first === undefined ? {} : { "first.sh": this.#first }),
        ...(isSplit ? { [LARGE_SCRIPT]: largeScript(this.#dir) } : {}),
        "spec.json": JSON.stringify(spec),
        version: this.#version,
        commit: job.commit as string,
        repo: job.repo as string,
      };
      for (const [name, text] of Object.entries(files)) writeFileSync(join(staged, name), text, { mode: 0o600 });
      let box: string;
      if (this.#stopped) throw new Error("the agent is stopping");
      try {
        const size = this.#sizeFor(job) ?? this.size;
        box = await this.#boxes.create(boxName(job.id), job.id, this.#deleteAfter, size, this.#plan);
      } catch (error) {
        // It may have made one all the same (an answer lost): none is left behind.
        const swept = await this.#sweep(job.id).then(
          () => true,
          () => false,
        );
        // Refused, and yet it can't be seen that there is none: not surely.
        if (error instanceof StartRefused && !swept) throw new Error(error.message);
        const own = this.#sizeFor(job);
        if (!(error instanceof NoSize) || own === undefined) throw error;
        // It is the job that asked for this size: it goes to its next target, and those that don't still start here.
        this.#lacks.add(own);
        throw job.targets.length > 1 ? new NotNow(error.message) : new Error(error.message);
      }
      try {
        await this.#boxes.push(box, staged, this.#dir);
        // Asked for only now: it is good for minutes, which a slow push may take.
        if (isSplit) await this.#pushLink(box, archive);
        // A box that lives only as long as it is kept is kept once its files are there (a large commit takes a while).
        await this.#keep(box, job.id);
        await this.#boxes.start(box, `bash ${this.#dir}/job.sh`);
      } catch (error) {
        await this.#remove(box, job.id).catch(() => {});
        throw error;
      }
      this.#followed.add(job.id);
      const remote: Remote = { id: box };
      return { log: null, remote };
    } finally {
      this.#starting.delete(job.id);
      rmSync(staged, { recursive: true, force: true });
    }
  }

  /** Tells a box where its commit's large files are, in a file: a provider may keep its commands. */
  async #pushLink(box: string, ask: () => Promise<string | undefined>): Promise<void> {
    let archive = await ask();
    // It gave one a moment ago: one answer that doesn't come is no reason for a job to fail.
    for (let tries = 1; archive === undefined && tries < LINK_TRIES; tries++) {
      await this.#sleep(LINK_POLL_MS);
      archive = await ask();
    }
    if (archive === undefined) throw new Error("its repository's host gave no address of its large files");
    const folder = mkdtempSync(join(tmpdir(), "towerline-box-"));
    try {
      writeFileSync(join(folder, ARCHIVE_LINK), curlSettings(archive), { mode: 0o600 });
      await this.#boxes.push(box, folder, this.#dir);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }

  follow(job: Job): void {
    this.#followed.add(job.id);
    this.#unproven.add(job.id);
  }

  /** Whether the box that a job is said to run in is its own: a standby's copy may name any. Throws when it can't be told. */
  async #isIts(job: Job): Promise<boolean> {
    if (!this.#unproven.has(job.id)) return true;
    const info = await this.#boxes.info((job.remote as Remote).id);
    if (info?.job !== job.id) return false;
    this.#unproven.delete(job.id);
    return true;
  }

  async status(job: Job): Promise<Status> {
    const box = (job.remote as Remote).id;
    if (!this.#ended.has(job.id) && !(await this.#isIts(job))) {
      this.#ended.set(job.id, {
        log: withNotes(null, ["there is no box of its own where it is said to run"]),
        how: LOST,
      });
      return LOST;
    }
    if (!this.#ended.has(job.id)) {
      if (!this.#ending.has(job.id)) {
        const over = this.#past(job);
        const word = await this.#ask(box, over !== undefined);
        if (word === "none") return LOST;
        const past = word === "running" || word === "silent" ? over : undefined;
        if (word === "running" && past === undefined) {
          await this.#keep(box, job.id);
          return { state: "running" };
        }
        // It took so long that the job was asked after again, and has ended since: nothing of it is begun anew.
        if (!this.#followed.has(job.id)) return LOST;
        if (!this.#ended.has(job.id) && !this.#ending.has(job.id)) {
          if (past === undefined && !this.#done.has(job.id)) this.#done.set(job.id, this.#now());
          if (word === "stopped") this.#ended.set(job.id, { log: null, how: LOST });
          else this.#ending.set(job.id, { copy: this.#copyLog(box, past !== undefined), word, past });
        }
      }
      if (!(await this.#logHere(job))) {
        await this.#keep(box, job.id);
        return { state: "running" };
      }
    }
    const how = this.#ended.get(job.id)?.how ?? LOST;
    // Its box stays while its files come from it: the job runs until then.
    if (await this.#coming(job.id)) {
      await this.#keep(box, job.id);
      return { state: "running" };
    }
    return how;
  }

  /** Its log and its files are here: the box goes. One that can't be deleted now is asked again (its delete time is the last word). */
  async clear(job: Job): Promise<void> {
    await this.#remove((job.remote as Remote).id, job.id).catch((error) => {
      // Another's: this job has nothing there.
      if (!(error instanceof NotItsBox)) throw error;
    });
  }

  /**
   * What a box says of its job (`statusScript`): `stopped` for a box that runs nothing (its watchdog powered it off while
   * no agent asked), and `none` for one that isn't there. One that runs, and says nothing of it, is asked again: `silent`
   * when its job isn't waited for any more (`over`). A provider that can't be asked (no network) says neither.
   */
  async #ask(box: string, over: boolean): Promise<string> {
    let said: { code: number; out: string };
    try {
      said = await this.#boxes.run(box, statusScript(this.#dir, this.#logMost));
    } catch (error) {
      if (error instanceof NoBox) return "none";
      const info = await this.#boxes.info(box).catch(() => undefined);
      if (info === null) return "none";
      if (info !== undefined && STOPPED.includes(info.state)) return "stopped";
      if (info !== undefined && over) return "silent";
      throw error;
    }
    const word = said.out.trim();
    if (["running", "done", "done files", "gone"].includes(word)) return word;
    if (over) return "silent";
    throw new Error(`its box didn't say how it is (exit ${said.code}): ${printable(word.slice(0, 200))}`);
  }

  /** Why a job isn't waited for any more, whatever its box says, or nothing while it is. */
  #past(job: Job): Past | undefined {
    const [now, canceled] = [this.#now(), this.#canceled.get(job.id)];
    const over = (ms: number) => `${Math.round(ms / 60_000)} minutes`;
    if (canceled !== undefined && now - canceled >= this.#cancelMs) {
      const why = `it ran still ${over(this.#cancelMs)} after it was canceled: its box is deleted`;
      return { why, how: { state: "canceled", exitCode: null } };
    }
    if (job.startedAt !== null && now - job.startedAt >= this.#mostMs) {
      const why = `it ran still ${over(this.#mostMs)} after it began, past its limit: its box is deleted`;
      return { why, how: { state: "failed", exitCode: null } };
    }
    return undefined;
  }

  /** Begins to bring a box's log. `cut`: its box hasn't left only the end of a long one yet, as its job runs still. */
  #copyLog(box: string, cut = false): LogCopy {
    const limit = this.#copyMs === undefined ? {} : { ms: this.#copyMs };
    const pull = async (to: string, signal: AbortSignal) => {
      if (cut) await this.#boxes.run(box, cutScript(this.#dir, this.#logMost)).catch(() => {});
      return this.#boxes.pull(box, `${this.#dir}/log`, to, signal);
    };
    return new LogCopy(this.#logMost, pull, limit);
  }

  /**
   * Whether the log of a job that ends is here (`#ended` has it then), after a moment's wait for it. One that didn't
   * come as the provider's CLI failed is asked for again, while the job is waited for, and for a few minutes at least
   * when it ended by itself: this machine may have slept until long after, and have no network yet. One stopped at a
   * limit isn't.
   */
  async #logHere(job: Job): Promise<boolean> {
    const ending = this.#ending.get(job.id);
    if (ending === undefined) return this.#ended.has(job.id);
    const { copy, word } = ending;
    if (copy.came === undefined) await Promise.race([copy.ended, this.#sleep(this.#copyWaitMs)]);
    if (copy.came === undefined) return false;
    // Another ask waited for it too, and has it.
    if (this.#ending.get(job.id) !== ending) return this.#ended.has(job.id);
    this.#ending.delete(job.id);
    const came = copy.take();
    const tried = this.#now() - (this.#done.get(job.id) ?? this.#now());
    const again = ending.past === undefined && (this.#past(job) === undefined || tried < this.#cancelMs);
    if ("why" in came && came.how === "failed" && again) throw new Error(came.why);
    const text = "text" in came ? came.text : null;
    const how = ending.past?.how ?? (word === "gone" ? LOST : endOf(text === null ? undefined : resultIn(text)));
    const notes = [
      ...("why" in came ? [`its log couldn't be brought from its box: ${came.why}`] : []),
      ...(ending.past === undefined ? [] : [ending.past.why]),
    ];
    this.#ended.set(job.id, { log: withNotes(text, notes), how });
    // A job that was canceled keeps none.
    if (word === "done files" && how.state !== "canceled") this.#bring((job.remote as Remote).id, job.id);
    return true;
  }

  /** Begins to bring the files a job packed on its box. */
  #bring(box: string, job: string): void {
    if (this.#files === undefined || this.#copies.has(job) || this.#canceled.has(job)) return;
    const pull = (to: string, signal: AbortSignal) => this.#boxes.pull(box, `${this.#dir}/${PACK}`, to, signal);
    const limit = this.#copyMs === undefined ? {} : { ms: this.#copyMs };
    this.#copies.set(job, new PackCopy(join(this.#files, `${job}.pack`), pull, limit));
  }

  /** Whether a job's files are still on their way, after a moment's wait for them. */
  async #coming(job: string): Promise<boolean> {
    const copy = this.#copies.get(job);
    if (copy === undefined || copy.packed !== undefined) return false;
    await Promise.race([copy.ended, this.#sleep(this.#copyWaitMs)]);
    return copy.packed === undefined;
  }

  files(job: Pick<Job, "id">): Packed | undefined {
    return this.#copies.get(job.id)?.packed;
  }

  kept(job: Pick<Job, "id">): void {
    this.#ending.get(job.id)?.copy.remove();
    this.#ending.delete(job.id);
    this.#ended.delete(job.id);
    this.#copies.get(job.id)?.remove();
    this.#copies.delete(job.id);
    this.#canceled.delete(job.id);
    this.#done.delete(job.id);
    this.#followed.delete(job.id);
    this.#unproven.delete(job.id);
  }

  async logs(job: Job): Promise<string | null> {
    const ended = this.#ended.get(job.id);
    this.#ended.delete(job.id);
    if (ended !== undefined) return ended.log;
    if (!(await this.#isIts(job))) return null;
    // One that didn't end here (canceled before its box said so): what its box has, while it is there.
    const copy = this.#copyLog((job.remote as Remote).id);
    await copy.ended;
    const came = copy.take();
    return "text" in came ? came.text : null;
  }

  async cancel(job: Job): Promise<void> {
    if (!this.#canceled.has(job.id)) this.#canceled.set(job.id, this.#now());
    this.#copies.get(job.id)?.stop("it was canceled");
    if (!(await this.#isIts(job))) return;
    try {
      await this.#boxes.run((job.remote as Remote).id, cancelScript(this.#dir));
    } catch (error) {
      // No box: nothing runs.
      if (!(error instanceof NoBox)) throw error;
    }
  }

  /** A job no one will follow (the agent stops, or starts again after a crash): its box is deleted, its steps with it. */
  async abandon(job: Job): Promise<void> {
    this.kept(job);
    await this.#remove((job.remote as Remote).id, job.id);
  }

  /**
   * Keeps a running job's box (`Boxes.keep`), at most every `keepEveryMs`. One that can't be kept now is kept at a later
   * ask: its lifetime outlasts a few.
   */
  async #keep(box: string, job: string): Promise<void> {
    const keep = this.#boxes.keep;
    if (keep === undefined) return;
    const now = this.#now();
    if (now - (this.#kept.get(job) ?? Number.NEGATIVE_INFINITY) < this.#keepEveryMs) return;
    try {
      await keep.call(this.#boxes, box, this.#deleteAfter);
      this.#kept.set(job, now);
    } catch {
      // Asked again at the next ask.
    }
  }

  /** Deletes a job's box: only one tagged with that job (a box someone else made is never touched). */
  async #remove(box: string, job: string): Promise<void> {
    this.#kept.delete(job);
    const info = await this.#boxes.info(box);
    if (info === null) return;
    if (info.job !== job) throw new NotItsBox(`box ${box} isn't job ${job}'s: left as it is`);
    await this.#boxes.remove(box);
  }

  /** Deletes the boxes tagged with a job. */
  async #sweep(job: string): Promise<void> {
    for (const box of await this.#boxes.tagged(job)) await this.#remove(box, job);
  }
}

/** A box that isn't a job's, though that one says so. */
class NotItsBox extends Error {}

/** A log with lines of Towerline's own after it; null when there is neither. */
function withNotes(text: string | null, notes: readonly string[]): string | null {
  if (notes.length === 0) return text;
  const before = text === null || text === "" || text.endsWith("\n") ? (text ?? "") : `${text}\n`;
  return before + notes.map((note) => `towerline: ${note}\n`).join("");
}

/** A box's name for a job: `tl-` and its id (letters and digits, lowercase), at most 63 characters. */
export function boxName(id: string): string {
  return `tl-${id.toLowerCase().replace(/[^a-z0-9-]/g, "-")}`.slice(0, 63);
}
