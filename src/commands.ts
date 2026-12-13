import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { EXIT, type Io } from "./cli.ts";
import { AgentClient } from "./client.ts";
import { FINAL, type Job } from "./model.ts";
import { folder, paths } from "./paths.ts";
import type { System } from "./system.ts";
import { lsText, lsView, statusText, statusView } from "./views.ts";

/** What a command needs: its words, where it writes, and the agent to ask. */
interface Call {
  args: readonly string[];
  io: Io;
  client: AgentClient;
}

/** Runs `towerline <name> args`, with its arguments checked and its errors said. */
export async function command(
  name: "ls" | "status" | "logs" | "cancel",
  args: readonly string[],
  io: Io,
  sys: System,
  /** How long `cancel` waits for a running job to stop. */
  cancelWaitMs = 10_000,
): Promise<number> {
  const allowed: readonly string[] = { ls: ["--json"], status: ["--json"], logs: ["--follow", "-f"], cancel: [] }[name];
  const flags = args.filter((a) => a.startsWith("-"));
  const words = args.filter((a) => !a.startsWith("-"));
  const unknown = flags.find((f) => !allowed.includes(f));
  const wanted = name === "ls" ? 0 : 1;
  if (unknown !== undefined || words.length !== wanted) {
    const usage = {
      ls: "ls [--json]",
      status: "status <job> [--json]",
      logs: "logs <job> [--follow]",
      cancel: "cancel <job>",
    };
    io.err(
      `towerline ${name}: ${unknown === undefined ? "" : `unknown option \`${unknown}\`; `}usage: towerline ${usage[name]}\n`,
    );
    return EXIT.usage;
  }
  const call: Call = { args, io, client: new AgentClient(paths(folder(sys.env, sys.platform, sys.home)).socket) };
  try {
    if (name === "ls") return await ls(call);
    const job = await findJob(call, words[0] as string);
    if (typeof job === "number") return job;
    if (name === "status") return status(call, job);
    if (name === "logs") return await logs(call, job);
    return await cancel(call, job, cancelWaitMs);
  } catch (error) {
    io.err(`towerline ${name}: ${(error as Error).message}\n`);
    return EXIT.error;
  }
}

/** `towerline ls`: what runs and waits. With no agent, nothing does: it doesn't start one to say so. */
async function ls({ args, io, client }: Call): Promise<number> {
  const info = await client.info();
  const jobs =
    info === undefined ? [] : (await answer<{ jobs: Job[] }>(client, "GET", "/v1/jobs?state=queued,running")).jobs;
  const view = lsView(info, jobs);
  io.out(args.includes("--json") ? `${JSON.stringify(view)}\n` : lsText(view, Date.now()));
  return EXIT.ok;
}

function status({ args, io }: Call, job: Job): number {
  io.out(args.includes("--json") ? `${JSON.stringify(statusView(job))}\n` : statusText(job, Date.now()));
  return EXIT.ok;
}

/**
 * `towerline logs <job>`: the log its target keeps: a file's contents (followed until the job ends, with
 * `--follow`), or where it is. A local job keeps none: its output went to the terminal that ran it.
 */
async function logs({ args, io, client }: Call, job: Job): Promise<number> {
  if (job.log === null) {
    io.err(`towerline logs: job \`${job.id}\` keeps no log: a local job's output stays in the terminal that ran it\n`);
    return EXIT.error;
  }
  if (!job.log.startsWith("/")) {
    io.out(`${job.log}\n`);
    return EXIT.ok;
  }
  if (!existsSync(job.log)) {
    io.err(`towerline logs: job \`${job.id}\`'s log \`${job.log}\` isn't there\n`);
    return EXIT.error;
  }
  const follow = args.includes("--follow") || args.includes("-f");
  let at = 0;
  // One decoder throughout: a character the writer had only partly written when read is finished by the next read.
  const decoder = new TextDecoder();
  for (let current = job; ; ) {
    at = copy(job.log, at, io, decoder);
    if (!follow || FINAL.has(current.state)) {
      const rest = decoder.decode();
      if (rest !== "") io.out(rest);
      return EXIT.ok;
    }
    await Bun.sleep(250);
    current = (await answer<{ job: Job }>(client, "GET", `/v1/jobs/${encodeURIComponent(job.id)}`)).job;
  }
}

/** Writes what `path` holds from byte `from` on; says where it ended. */
function copy(path: string, from: number, io: Io, decoder: TextDecoder): number {
  const size = statSync(path).size;
  if (size <= from) return from;
  const fd = openSync(path, "r");
  try {
    const bytes = Buffer.alloc(size - from);
    readSync(fd, bytes, 0, bytes.length, from);
    const text = decoder.decode(bytes, { stream: true });
    if (text !== "") io.out(text);
  } finally {
    closeSync(fd);
  }
  return size;
}

/**
 * `towerline cancel <job>`: a waiting job is canceled at once; a running one is asked to stop (its run stops the
 * command), and this waits a little to say how it ended.
 */
async function cancel({ io, client }: Call, job: Job, waitMs: number): Promise<number> {
  const res = await client.request("POST", `/v1/jobs/${encodeURIComponent(job.id)}/cancel`);
  const body = (await res.json()) as { job?: Job; error?: string };
  if (res.status === 404 && body.error?.startsWith("no such endpoint")) {
    throw new Error("this agent can't cancel a job: it is from an older Towerline (restart it)");
  }
  if (!res.ok) {
    io.err(`towerline cancel: ${body.error}\n`);
    return EXIT.error;
  }
  let current = body.job as Job;
  if (current.state === "canceled") {
    io.out(`canceled ${job.id} (it was waiting)\n`);
    return EXIT.ok;
  }
  io.err(`towerline cancel: asked ${job.id} to stop\n`);
  for (const until = Date.now() + waitMs; !FINAL.has(current.state) && Date.now() < until; ) {
    await Bun.sleep(100);
    current = (await answer<{ job: Job }>(client, "GET", `/v1/jobs/${encodeURIComponent(job.id)}`)).job;
  }
  if (!FINAL.has(current.state)) {
    io.out(`${job.id} is still stopping\n`);
    return EXIT.error;
  }
  io.out(`${current.state} ${job.id}\n`);
  return EXIT.ok;
}

/**
 * The job `ref` names: its id, or the start of one id (the agent's jobs are asked). Or the exit code, said: an error
 * when there is none (or no agent), a usage mistake when the start names several.
 */
async function findJob({ io, client }: Call, ref: string): Promise<Job | number> {
  if ((await client.info()) === undefined) {
    io.err(`towerline: no agent runs, so there is no job \`${ref}\`\n`);
    return EXIT.error;
  }
  const { jobs } = await answer<{ jobs: Job[] }>(client, "GET", "/v1/jobs");
  const exact = jobs.find((j) => j.id === ref);
  if (exact !== undefined) return exact;
  const matching = jobs.filter((j) => j.id.startsWith(ref));
  if (matching.length === 1) return matching[0] as Job;
  if (matching.length === 0) {
    io.err(`towerline: no job \`${ref}\`\n`);
    return EXIT.error;
  }
  io.err(`towerline: \`${ref}\` starts ${matching.length} jobs' ids: give more of it\n`);
  return EXIT.usage;
}

/** Asks the agent, and says its answer; throws its error. */
async function answer<T>(client: AgentClient, method: string, path: string): Promise<T> {
  const res = await client.request(method, path, undefined, AbortSignal.timeout(5000));
  const body = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(body.error ?? `the agent answered ${res.status}`);
  return body;
}
