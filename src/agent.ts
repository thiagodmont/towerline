import { Database } from "bun:sqlite";
import { chmodSync, lstatSync, mkdirSync, rmSync, statSync } from "node:fs";
import { type AgentInfo, API, type Event, parseEnd, parseRequest } from "./api.ts";
import type { Job } from "./model.ts";
import { type Paths, paths, socketTooLong } from "./paths.ts";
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
  /** The local target's slots. */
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

/**
 * Makes Towerline's folder, or checks the one there: the socket's permissions guard the queue only in a folder that
 * is its user's alone. One of another user's is refused, and so is one that others can write to (what is in it can't
 * be trusted: a file could be another's, or a link elsewhere); one that others can only read is closed to them. The
 * files the agent opens there must be the user's own, and not links.
 */
function ownFolder(p: Paths): void {
  mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  const { uid, mode } = statSync(p.dir);
  const me = process.getuid?.();
  if (uid !== me) throw new Error(`\`${p.dir}\` belongs to another user: Towerline's folder must be yours`);
  if ((mode & 0o022) !== 0) {
    throw new Error(
      `\`${p.dir}\` can be written by other users, so what is in it can't be trusted: check its files, then \`chmod 700\` it`,
    );
  }
  if ((mode & 0o077) !== 0) chmodSync(p.dir, 0o700);
  for (const file of [p.state, `${p.state}-wal`, `${p.state}-shm`, p.lock, p.log]) {
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (st !== undefined && (!st.isFile() || st.uid !== me)) {
      throw new Error(`\`${file}\` isn't a file of yours (a link, or another user's): remove it`);
    }
  }
}

/** Starts the agent on Towerline's folder: the one process that owns the queue (docs/PLAN.md › The local agent). */
export function startAgent({ dir, slots = 1, heartbeatMs = 15_000 }: AgentOptions): Agent {
  const p = paths(dir);
  const tooLong = socketTooLong(p.socket);
  if (tooLong !== undefined) throw new Error(tooLong);
  ownFolder(p);
  const lock = takeLock(p.lock);
  if (lock === undefined) throw new AlreadyRunning(`an agent already serves \`${p.dir}\``);
  let store: Store | undefined;
  try {
    // A socket left by an agent that ended without removing it: only the lock's holder may remove it.
    rmSync(p.socket, { force: true });
    store = new Store(p.state);
    const queue = new Queue(store, { slots });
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

async function route(req: Request, ctx: Context): Promise<Response> {
  const path = new URL(req.url).pathname;
  const method = req.method;
  if (path === "/v1/agent") return method === "GET" ? json(200, ctx.info()) : notAllowed("GET");
  if (path === "/v1/jobs") {
    if (method === "GET") return json(200, { jobs: ctx.queue.list() });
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
    if (event.event === "ended") close();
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
