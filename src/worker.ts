import { spawn } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statfsSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Event } from "./api.ts";
import { NO_LOG } from "./checkout.ts";
import { agentEnv } from "./client.ts";
import type { ContainSpec } from "./container.ts";
import { morePath } from "./exec.ts";
import { keepIts, removeTree } from "./files.ts";
import { LOG_CAP } from "./logs.ts";
import type { Answer, Ask, GivenJob, SaidEnd } from "./machine.ts";
import type { JobRequest } from "./model.ts";
import { paths } from "./paths.ts";
import type { Queue } from "./queue.ts";
import { endOf, isStepsResult } from "./remote.ts";
import { LOCAL, MACHINE, TARGET_VAR } from "./routing.ts";
import { MIN_FREE_BYTES } from "./run.ts";

/*
 * A runner's side of the jobs its router gives it (docs/plan/machines.md › A job there): each takes its turn in this
 * machine's own queue, runs in a folder of its own from its commit, and is reported on until the router has its end.
 */

/** How often a job is reported on. */
export const REPORT_MS = 10_000;
/** How long the router may not answer before the job is stopped: sooner than the router gives it up (`LOST_MS`). */
export const ALONE_MS = 10 * 60_000;
/** The longest a job runs, as everywhere. */
export const LIMIT_MS = 120 * 60_000;
/** How long a job asked to stop has before it is killed. */
const GRACE_MS = 10_000;
/** The most of a log one report has, in bytes. */
const CHUNK = 128 * 1024;
/** The largest outputs a job may give. */
const MOST_OUTPUTS = 1024 * 1024;

/** A job that isn't run here, however often it is tried, and why. `state`: how it ends then, when it didn't fail. */
export class Refusal extends Error {
  constructor(
    message: string,
    readonly state?: "canceled",
  ) {
    super(message);
  }
}

/**
 * An id is a folder's name here: with no capital, as Towerline's own are, since a Mac's disk takes two that differ by that alone for
 * one folder.
 */
export const isJobId = (id: string): boolean => /^[a-z0-9-]{1,64}$/.test(id);

/** What a worker asks its router for a job it has. */
export interface RouterSide {
  /** Reports on a job. Throws when the router doesn't answer, or not as one would. */
  report(id: string, body: { at: number; log: string; ended?: SaidEnd }): Promise<Answer>;
  /** Writes a job's commit, as a git bundle, to a file. */
  bundle(id: string, to: string, signal: AbortSignal): Promise<void>;
  /**
   * What to run for it, worked out from its commit's checkout, `work`, when what was said with the job isn't to be gone by (a
   * standby's, `src/ownjob.ts`).
   */
  recipe?(id: string, work: string): Promise<Pick<GivenJob, "spec" | "container">>;
}

export interface WorkerOptions {
  /** Where its jobs' folders are (`Paths.runs`). */
  runs: string;
  /** Towerline's folder. */
  dir: string;
  queue: Pick<Queue, "submit" | "end" | "cancel" | "leave">;
  /** How to start Towerline (`selfCommand`). */
  self: readonly string[];
  env: Readonly<Record<string, string | undefined>>;
  /** This machine's name at its router. */
  name: () => string;
  router: RouterSide;
  say: (line: string) => void;
  /** This machine's slots: a job's container has its share of them. */
  slots: () => number;
  /** Hears that it has one job fewer. */
  onIdle?: () => void;
  reportMs?: number;
  aloneMs?: number;
  limitMs?: number;
  graceMs?: number;
  freeBytes?: (path: string) => number;
  /** Its router's name, for the jobs it gives. */
  from?: () => string;
  /** Who gives them, in words: "the router". */
  giver?: string;
  /** Which target this machine is to them (`TOWERLINE_TARGET`): the router's `machine`, or `local` to its own standby. */
  target?: string;
}

/** A job it has, until the router has its end. */
class Run {
  /** Stops it: before its steps, or them. */
  readonly stopping = new AbortController();
  /** Asks for a report now, not at the next turn. */
  wake: () => void = () => {};
  sent = 0;
  /** Whether it was stopped for its limit. */
  late = false;
  ended: SaidEnd | undefined;
  /** Its id in this machine's queue, until its end is kept there. */
  here: string | undefined;
  constructor(
    readonly job: GivenJob,
    readonly folder: string,
  ) {}
  get log(): string {
    return join(this.folder, "log");
  }
}

export class Worker {
  readonly #o: Required<Omit<WorkerOptions, "onIdle">> & Pick<WorkerOptions, "onIdle">;
  readonly #runs = new Map<string, Run>();
  readonly #done = new Set<Promise<void>>();
  #left = false;

  constructor(options: WorkerOptions) {
    this.#o = {
      reportMs: REPORT_MS,
      aloneMs: ALONE_MS,
      limitMs: LIMIT_MS,
      graceMs: GRACE_MS,
      from: () => "its router",
      giver: "the router",
      target: MACHINE,
      freeBytes: (path) => {
        const { bavail, bsize } = statfsSync(path);
        return Number(bavail) * Number(bsize);
      },
      ...options,
    };
  }

  /** A job's environment: what an agent is started with, and no more. None of this machine's keys. */
  #env(): Record<string, string> {
    const env = agentEnv(this.#o.dir, this.#o.env);
    // An agent launchd started has a short PATH, without the folders a Mac's tools are in.
    return { ...env, PATH: morePath(env.PATH), [TARGET_VAR]: this.#o.target };
  }

  /** The jobs it has, as its router is told. */
  get jobs(): Ask["jobs"] {
    return [...this.#runs.keys()];
  }

  get weight(): number {
    return [...this.#runs.values()].reduce((sum, { job }) => sum + job.weight, 0);
  }

  get weightOver(): number {
    return [...this.#runs.values()].reduce((sum, { job, here }) => sum + (here === undefined ? job.weight : 0), 0);
  }

  /** Takes a job, once. */
  take(job: GivenJob): void {
    if (this.#left || this.#runs.has(job.id) || !isJobId(job.id)) return;
    const run = new Run(job, join(this.#o.runs, job.id));
    this.#runs.set(job.id, run);
    const reported = this.#report(run);
    const done = this.#run(run)
      .catch((error: unknown): SaidEnd => {
        const { message } = error as Error;
        if (!(error instanceof Refusal)) this.#say(run, `it couldn't run on ${this.#o.name()}: ${message}`);
        else this.#say(run, `${this.#o.name()} doesn't run it: ${message}`);
        return { exitCode: null, ...(error instanceof Refusal && error.state ? { state: error.state } : {}) };
      })
      .then(async (ended) => {
        run.ended = ended;
        run.wake();
        await reported;
      })
      .finally(() => {
        try {
          removeTree(run.folder);
        } catch (error) {
          this.#o.say(`couldn't delete \`${run.folder}\`, tried again at the next start: ${(error as Error).message}`);
        }
        this.#runs.delete(job.id);
        this.#done.delete(done);
        this.#o.onIdle?.();
      });
    this.#done.add(done);
  }

  /** A line of Towerline's own in a job's log. */
  #say(run: Run, text: string): void {
    try {
      writeFileSync(run.log, `towerline: ${text}\n`, { flag: "a", mode: 0o600 });
    } catch {
      // No folder to write it in: what stopped the job is all there is to say.
    }
  }

  /** Runs a job in its turn: how it ended, kept in this machine's queue too. */
  async #run(run: Run): Promise<SaidEnd> {
    const { job, folder, stopping } = run;
    // Left by one before it of the same id: never.
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const free = this.#o.freeBytes(folder);
    if (free < MIN_FREE_BYTES) {
      throw new Error(`its disk is nearly full (${Math.floor(free / 1024 ** 2)} MB free, at least 1024 needed)`);
    }
    let token = "";
    const turn = Promise.withResolvers<boolean>();
    const listen = (event: Event) => {
      if (event.event === "queued") token = event.token as string;
      else if (event.event === "started") turn.resolve(true);
      // Stopped here (`towerline cancel`, or the router through `#stop`).
      else if (event.event === "canceled") {
        run.here = undefined;
        stopping.abort();
        turn.resolve(false);
      } else if (event.event === "cancel") stopping.abort();
    };
    const request: JobRequest = {
      project: job.project,
      name: job.name,
      commit: job.commit,
      ...(job.branch === undefined ? {} : { branch: job.branch }),
      command: ["towerline", "steps", job.name],
      weight: job.weight,
      targets: [LOCAL],
      ...(job.locks === undefined ? {} : { locks: [...job.locks] }),
      given: this.#o.from(),
      givenAs: job.id,
    };
    const here = this.#o.queue.submit(request, listen);
    run.here = here.id;
    if (stopping.signal.aborted) this.#stop(run);
    if (!(await turn.promise)) return { exitCode: null, state: this.#left ? "lost" : "canceled" };
    let ended: SaidEnd = { exitCode: null };
    const { limitMs } = this.#o;
    const limit = setTimeout(() => {
      run.late = true;
      this.#say(run, `it ran ${Math.round(limitMs / 60_000)} minutes, its limit: stopped`);
      stopping.abort();
    }, limitMs);
    try {
      ended = await this.#steps(run, here.id, () => clearTimeout(limit));
    } catch (error) {
      // In this machine's own list too it is one that was canceled, and didn't fail.
      if (error instanceof Refusal && error.state === "canceled") this.#stop(run);
      throw error;
    } finally {
      clearTimeout(limit);
      run.here = undefined;
      try {
        // As its router takes it: steps that ended with 0 may have failed all the same (the limit, their outputs).
        this.#o.queue.end(here.id, endOf(ended).state === "passed" ? 0 : ended.exitCode || 1, token);
      } catch {
        // Its end couldn't be kept: its slot is let go all the same.
        this.#o.queue.leave(here.id);
      }
    }
    return ended;
  }

  /** Checks the commit out in the job's folder and runs its steps there; `ran` hears that they ended, however they did. */
  async #steps(run: Run, here: string, ran: () => void): Promise<SaidEnd> {
    const { job, folder, stopping } = run;
    const { signal } = stopping;
    const over = (): SaidEnd =>
      run.late ? { exitCode: null } : { exitCode: null, state: this.#left ? "lost" : "canceled" };
    this.#say(run, `on ${this.#o.name()}, ${process.platform} ${process.arch}, commit ${job.commit}`);
    if (!/^[0-9a-f]{40}$/.test(job.commit)) throw new Error(`a commit is a full id, not ${job.commit}`);
    const bundle = join(folder, "job.bundle");
    for (let tries = 1; !signal.aborted; tries++) {
      try {
        await this.#o.router.bundle(job.id, bundle, signal);
        break;
      } catch (error) {
        if (error instanceof Refusal && !signal.aborted) throw error;
        if (tries === 3 && !signal.aborted) throw new Error(`its commit didn't come: ${(error as Error).message}`);
        await this.#wait(Math.min(1000, this.#o.reportMs), signal);
      }
    }
    const work = join(folder, "job");
    const setUp: string[][] = [
      ["init", "-q", work],
      ["-C", work, "remote", "add", "origin", job.repo],
      ["-C", work, "fetch", "-q", bundle, "refs/*:refs/*"],
      ["-C", work, "update-ref", "-d", `refs/towerline/job/${job.id}`],
      ["-C", work, "-c", "advice.detachedHead=false", "checkout", "-q", "--detach", job.commit],
    ];
    for (const args of setUp) {
      if (signal.aborted) return over();
      const code = await this.#spawn(run, ["git", ...NO_LOG, ...args], folder, here);
      // What git said is in the log.
      if (code !== 0 && !signal.aborted) throw new Error(`couldn't check out its commit: git ended with ${code}`);
    }
    rmSync(bundle, { force: true });
    // Git says there where the commit came from, a path of this machine: nothing to a job.
    rmSync(join(work, ".git", "FETCH_HEAD"), { force: true });
    const { spec: steps, container } = (await this.#o.router.recipe?.(job.id, work)) ?? job;
    const [spec, result, files] = ["spec.json", "result.json", "files"].map((name) => join(folder, name)) as [
      string,
      string,
      string,
    ];
    // In a container when it asks for one, which is made and removed there: there is no other way for it.
    const contained: ContainSpec | undefined = container && {
      container,
      share: job.weight / Math.max(1, this.#o.slots()),
      folder: work,
      steps,
      result,
      files,
    };
    writeFileSync(spec, JSON.stringify(contained ?? { ...steps, result, files }), { mode: 0o600 });
    if (signal.aborted) return over();
    const how = contained === undefined ? "steps" : "contain";
    const code = await this.#spawn(run, [...this.#o.self, how, spec], work, here);
    // What is left to do is Towerline's, and isn't counted in how long the job ran.
    ran();
    if (this.#left) return { exitCode: code, state: "lost" };
    let said: unknown;
    try {
      said = JSON.parse(readFileSync(result, "utf8"));
    } catch {
      // Killed, or it never began.
    }
    if (signal.aborted && !run.late) return { exitCode: code, state: "canceled" };
    // Its files stay on this machine, as its own queue's job: its router has its log alone.
    const wanted = () => run.late || !signal.aborted;
    await keepIts(files, paths(this.#o.dir).files, here, (line) => this.#say(run, line), {
      on: this.#o.name(),
      wanted,
    });
    // Canceled, or left, meanwhile.
    if (!wanted()) return over();
    if (!isStepsResult(said)) return { exitCode: code };
    if (JSON.stringify(said.outputs).length > MOST_OUTPUTS) {
      this.#say(run, "its outputs are over 1 MB, more than a job may give: it failed");
      return { exitCode: code };
    }
    // Steps stopped at the limit failed, whatever they said as they stopped.
    return { exitCode: code, result: run.late ? { ...said, result: "failure" } : said };
  }

  /**
   * Runs a command of a job in a process group of its own, to its end: stopped when the job is, and what it left running
   * killed with it. Its exit code.
   */
  async #spawn(run: Run, command: string[], cwd: string, here: string): Promise<number | null> {
    const log = openSync(run.log, "a", 0o600);
    const [program, ...args] = command as [string, ...string[]];
    const { signal } = run.stopping;
    let killing: ReturnType<typeof setTimeout> | undefined;
    let stop = () => {};
    try {
      const child = spawn(program, args, {
        cwd,
        detached: true,
        stdio: ["ignore", log, log],
        env: { ...this.#env(), TOWERLINE_JOB: here },
      });
      const exited = new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (code, by) => resolve(code ?? (by === "SIGKILL" ? 137 : by === null ? null : 143)));
      });
      const group = child.pid;
      if (group === undefined) return await exited;
      stop = () => {
        signalGroup(group, "SIGTERM");
        killing ??= setTimeout(() => signalGroup(group, "SIGKILL"), this.#o.graceMs);
      };
      signal.addEventListener("abort", stop);
      if (signal.aborted) stop();
      try {
        writeFileSync(join(run.folder, "group"), String(group), { mode: 0o600 });
        return await exited;
      } finally {
        signalGroup(group, "SIGKILL");
        await exited;
      }
    } finally {
      signal.removeEventListener("abort", stop);
      clearTimeout(killing);
      closeSync(log);
    }
  }

  /** Stops a job, through this machine's queue once it is in it: `towerline ls` here says so too. */
  #stop(run: Run): void {
    if (run.here === undefined) run.stopping.abort();
    else
      void this.#o.queue.cancel(run.here).catch(() => {
        run.stopping.abort();
      });
  }

  /** Reports on a job until the router has its end, or hasn't answered for `aloneMs`. */
  async #report(run: Run): Promise<void> {
    const { reportMs, aloneMs, router, giver } = this.#o;
    let [alone, asked, vain] = [0, Date.now(), 0];
    const giveUp = () => {
      if (run.ended === undefined) {
        this.#say(run, `${giver} didn't answer for ${Math.round(aloneMs / 60_000)} minutes: stopped`);
        this.#stop(run);
      }
      this.#o.say(`${giver} never heard how job \`${run.job.id}\` ended: it didn't answer`);
    };
    for (;;) {
      const { bytes, more } = this.#unsent(run);
      const { ended } = run;
      const body = {
        at: run.sent,
        log: Buffer.from(bytes).toString("base64"),
        ...(ended === undefined || more ? {} : { ended }),
      };
      try {
        const answer = await router.report(run.job.id, body);
        const { sent } = run;
        if (answer.ended) {
          if (run.ended === undefined) this.#stop(run);
          return;
        }
        run.sent = answer.received;
        if (answer.stop) this.#stop(run);
        [alone, asked] = [0, Date.now()];
        // One that takes nothing of what there is, or not how it ended, isn't told of it for good: each such answer counts as a turn
        // in which it said nothing, and whatever it takes in between makes up for none.
        const stuck = more ? answer.received <= sent : ended !== undefined;
        if (stuck) vain += reportMs;
        if (vain >= aloneMs) return giveUp();
        // It has the next part at once, also when it only said where to go on from: an answer was lost, or it is another now.
        if (answer.received !== sent && (more || ended !== undefined)) continue;
        if (stuck && this.#left) return;
      } catch {
        // Counted by the tick, never by the clock alone: a machine that slept asks again before it gives up.
        const now = Date.now();
        alone += Math.min(now - asked, reportMs * 3);
        asked = now;
        if (alone >= aloneMs) return giveUp();
        if (this.#left) return;
      }
      // Its end is told as it comes.
      if (run.ended !== undefined && ended === undefined) continue;
      const woken = Promise.withResolvers<void>();
      run.wake = woken.resolve;
      const timer = setTimeout(woken.resolve, reportMs);
      await woken.promise;
      clearTimeout(timer);
    }
  }

  /** The next bytes of its log to send, and whether there are more. What goes past the cap is cut from its file. */
  #unsent(run: Run): { bytes: Uint8Array; more: boolean } {
    const none = { bytes: new Uint8Array(), more: false };
    try {
      const { size } = statSync(run.log);
      if (size > LOG_CAP) truncateSync(run.log, LOG_CAP);
      const left = Math.min(size, LOG_CAP) - run.sent;
      if (left <= 0) return none;
      const bytes = new Uint8Array(Math.min(left, CHUNK));
      const fd = openSync(run.log, "r");
      try {
        const read = readSync(fd, bytes, 0, bytes.length, run.sent);
        return { bytes: bytes.subarray(0, read), more: left > read && read > 0 };
      } finally {
        closeSync(fd);
      }
    } catch {
      return none;
    }
  }

  async #wait(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => resolve(), { once: true });
    await promise;
    clearTimeout(timer);
  }

  /** Stops what it runs, tells the router once, and waits for it all. */
  async stop(): Promise<void> {
    this.#left = true;
    for (const run of this.#runs.values()) this.#stop(run);
    await Promise.all(this.#done);
  }
}

/** Signals a group of processes: one with none left is done. */
function signalGroup(group: number, signal: "SIGTERM" | "SIGKILL"): void {
  try {
    process.kill(-group, signal);
  } catch {
    // None left.
  }
}

/**
 * Clears what the jobs of an agent that ended at once left (a crash, a machine switched off): their folders, and the
 * processes that still run in one. A group is killed only while its first process is still that folder's job: its number
 * may be another's by now.
 */
export function clearRuns(runs: string, say: (line: string) => void): void {
  let left: string[];
  try {
    left = readdirSync(runs);
  } catch {
    return;
  }
  for (const id of left) {
    const folder = join(runs, id);
    try {
      const group = Number(readFileSync(join(folder, "group"), "utf8"));
      const { stdout } = Bun.spawnSync(["ps", "-ww", "-o", "command=", "-p", String(group)], { stderr: "ignore" });
      if (Number.isSafeInteger(group) && group > 1 && stdout.toString().includes(`${folder}/`)) {
        signalGroup(group, "SIGKILL");
      }
    } catch {
      // It never began, or there is no `ps`.
    }
    try {
      removeTree(folder);
    } catch (error) {
      say(`couldn't delete \`${folder}\`, left by a job: ${(error as Error).message}`);
    }
  }
}
