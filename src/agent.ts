import { Database } from "bun:sqlite";
import { chmodSync, rmSync } from "node:fs";
import { type AgentInfo, API, type Event, parseEnd, parseRequest } from "./api.ts";
import { readConfig } from "./config.ts";
import { type Job, type JobState, STATES } from "./model.ts";
import { ownFolder, paths, socketTooLong } from "./paths.ts";
import { NotYours, Queue, Refused } from "./queue.ts";
import { MoveRefused, Store } from "./store.ts";
import { VERSION } from "./version.ts";

/** Another agent holds Towerline's folder. */
export class AlreadyRunning extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AlreadyRunning";
  }
}

export interface AgentOptions {
  /** Towerline's folder (`folder()`). */
  dir: string;
  /** The local target's slots; by default, what `config.json` in the folder says (`readConfig`). */
  slots?: number;
  /**
   * How often a waiting or running job's stream says it's alive, in milliseconds. Keep it well under the time a
   * client gives up on a silent stream: Bun's `fetch` does after about 5 minutes of silence (heartbeats keep a stream
   * open for as long as the job runs).
   */
  heartbeatMs?: number;
}

/** A running agent. */
export interface Agent {
  socket: string;
  queue: Queue;
  /** The jobs from before it started that it ended (`Store.abandon`). */
  abandoned: Job[];
  /** Stops serving, ends the runs still connected, and lets go of the folder. */
  stop(): Promise<void>;
}

/**
 * Takes the agent's lock: an exclusive SQLite lock on its own file, held while the agent runs and freed by the
 * system when its process ends, however it ends. Nothing when another agent holds it; any other failure (a lock file
 * that isn't one) is thrown, so it isn't mistaken for an agent that runs.
 */
function takeLock(path: string): Database | undefined {
  const db = new Database(path, { create: true });
  try {
    db.run("pragma busy_timeout = 0");
    db.run("pragma locking_mode = exclusive");
    db.run("begin exclusive");
    return db;
  } catch (error) {
    db.close();
    if ((error as { code?: unknown }).code === "SQLITE_BUSY") return undefined;
    throw new Error(
      `can't take the agent's lock \`${path}\` (remove it if no agent runs): ${(error as Error).message}`,
    );
  }
}

/** Starts the agent on Towerline's folder: the one process that owns the queue (docs/PLAN.md › The local agent). */
export function startAgent({ dir, slots, heartbeatMs = 15_000 }: AgentOptions): Agent {
  const p = paths(dir);
  const tooLong = socketTooLong(p.socket);
  if (tooLong !== undefined) throw new Error(tooLong);
  ownFolder(p);
  const lock = takeLock(p.lock);
  // Another agent serves the folder: that is all a second one needs to know, whatever the configuration says now.
  if (lock === undefined) throw new AlreadyRunning(`an agent already serves \`${p.dir}\``);
  let store: Store | undefined;
  try {
    // A configuration it can't follow, and the agent doesn't start: it lets go of the lock (below) and says why.
    const config = slots === undefined ? readConfig(p) : { slots, slotsFrom: "option" };
    // A socket left by an agent that ended without removing it: only the lock's holder may remove it.
    rmSync(p.socket, { force: true });
    store = new Store(p.state);
    const queue = new Queue(store, { slots: config.slots });
    const abandoned = queue.recover();
    const startedAt = Date.now();
    const streams = new Set<() => void>();
    let stopping = false;
    const info = (): AgentInfo => {
      const jobs = queue.list();
      return {
        api: API,
        version: VERSION,
        pid: process.pid,
        startedAt,
        slots: queue.local.slots,
        slotsFrom: config.slotsFrom,
        running: jobs.filter((j) => j.state === "running").length,
        queued: jobs.filter((j) => j.state === "queued").length,
      };
    };
    const server = Bun.serve({
      unix: p.socket,
      // A run holds its stream open, silent, for as long as its job waits and runs: no idle timeout (10 s by
      // default). Bun's types leave `idleTimeout` out of a Unix socket's options, but Bun applies it there too.
      ...({ idleTimeout: 0 } as object),
      fetch: (req) => route(req, { queue, info, heartbeatMs, streams, stopping: () => stopping }),
      error: (error) => json(500, { error: error.message }),
    });
    chmodSync(p.socket, 0o600);
    const opened = store;
    return {
      socket: p.socket,
      queue,
      abandoned,
      async stop() {
        stopping = true;
        await queue.close();
        // The runs still connected are about to lose their connection: end their jobs now, as their leaving would
        // (queued ones canceled, running ones lost), rather than at the next start, which may never come here.
        try {
          opened.abandon();
        } catch (error) {
          console.error(`towerline agent: couldn't end the jobs still connected: ${(error as Error).message}`);
        }
        // End each run's stream cleanly, then let the server finish what it was sending before it closes, but not
        // wait on a request that never ends (a body that never comes): those are cut after a second.
        for (const end of streams) end();
        await Promise.race([server.stop(), Bun.sleep(1000)]);
        await server.stop(true);
        opened.close();
        rmSync(p.socket, { force: true });
        lock.close();
      },
    };
  } catch (error) {
    store?.close();
    lock.close();
    throw error;
  }
}

interface Context {
  queue: Queue;
  info: () => AgentInfo;
  heartbeatMs: number;
  /** How to end each open stream, for `stop`. */
  streams: Set<() => void>;
  /** Whether `stop` has begun: no job is taken then. */
  stopping: () => boolean;
}

const JOB = /^\/v1\/jobs\/([^/]+)$/;
const END = /^\/v1\/jobs\/([^/]+)\/end$/;
const CANCEL = /^\/v1\/jobs\/([^/]+)\/cancel$/;

async function route(req: Request, ctx: Context): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;
  if (path === "/v1/agent") return method === "GET" ? json(200, ctx.info()) : notAllowed("GET");
  if (path === "/v1/jobs") {
    if (method === "GET") {
      // `?state=queued,running`: only those (what runs and waits), not every job there was.
      const states = url.searchParams.get("state")?.split(",") ?? [];
      const unknown = states.find((s) => !(STATES as readonly string[]).includes(s));
      if (unknown !== undefined) return json(400, { error: `no state is called \`${unknown}\`` });
      return json(200, { jobs: ctx.queue.list(...(states as JobState[])) });
    }
    if (method === "POST") return submit(req, ctx);
    return notAllowed("GET, POST");
  }
  const job = JOB.exec(path);
  if (job !== null) {
    if (method !== "GET") return notAllowed("GET");
    const found = ctx.queue.get(decodeURIComponent(job[1] as string));
    return found === undefined ? json(404, { error: "no such job" }) : json(200, { job: found });
  }
  const end = END.exec(path);
  if (end !== null) {
    if (method !== "POST") return notAllowed("POST");
    const report = parseEnd(await body(req));
    if (typeof report === "string") return json(400, { error: report });
    const id = decodeURIComponent(end[1] as string);
    if (ctx.queue.get(id) === undefined) return json(404, { error: "no such job" });
    try {
      return json(200, { job: ctx.queue.end(id, report.exitCode, report.token) });
    } catch (error) {
      if (error instanceof NotYours) return json(403, { error: error.message });
      if (error instanceof MoveRefused) return json(409, { error: error.message });
      throw error;
    }
  }
  const cancel = CANCEL.exec(path);
  if (cancel !== null) {
    if (method !== "POST") return notAllowed("POST");
    const id = decodeURIComponent(cancel[1] as string);
    if (ctx.queue.get(id) === undefined) return json(404, { error: "no such job" });
    try {
      return json(200, { job: await ctx.queue.cancel(id) });
    } catch (error) {
      if (error instanceof MoveRefused) return json(409, { error: error.message });
      throw error;
    }
  }
  return json(404, { error: `no such endpoint: ${method} ${path} (this agent serves API v${API})` });
}

/** `POST /v1/jobs`: queues the job and streams its events while the connection holds it (`Event`). */
async function submit(req: Request, ctx: Context): Promise<Response> {
  const request = parseRequest(await body(req));
  if (typeof request === "string") return json(400, { error: request });
  if (ctx.stopping()) return json(503, { error: "the agent is stopping: try again" });
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let id: string | undefined;
  let beat: ReturnType<typeof setInterval> | undefined;
  const finish = () => {
    clearInterval(beat);
    ctx.streams.delete(close);
  };
  const close = () => {
    finish();
    try {
      controller.close();
    } catch {
      // Already closed.
    }
  };
  const send = (event: Event) => {
    try {
      controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
    } catch {
      // The run is gone: `cancel` says so.
      return;
    }
    // The job is over for its run: nothing more comes.
    if (event.event === "ended" || event.event === "canceled") close();
  };
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
    cancel() {
      finish();
      if (id !== undefined) ctx.queue.leave(id);
    },
  });
  try {
    id = ctx.queue.submit(request, send).id;
  } catch (error) {
    if (error instanceof Refused) return json(400, { error: error.message });
    throw error;
  }
  beat = setInterval(() => send({ event: "heartbeat" }), ctx.heartbeatMs);
  ctx.streams.add(close);
  return new Response(stream, { headers: { "content-type": "application/x-ndjson" } });
}

async function body(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return undefined;
  }
}

function json(status: number, value: unknown): Response {
  return Response.json(value, { status });
}

function notAllowed(allow: string): Response {
  return Response.json({ error: `use ${allow}` }, { status: 405, headers: { allow } });
}
