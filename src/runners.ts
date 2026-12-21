import { type Certificate, TLS_1_3 } from "./certificate.ts";
import { parseAsk, parseReport, type RunnersWork } from "./machine.ts";
import { type About, MACHINE_NAME, type Machines, parseAbout } from "./machines.ts";
import { type Push, parsePush } from "./pushes.ts";
import { printable } from "./run.ts";
import { JOIN_MS, type Strangers, smallBody, sourceOf } from "./strangers.ts";

/*
 * What the router's runners ask it (docs/PLAN.md › Your machines): a server of its own, on the address the user chose,
 * with TLS 1.3 only. It has these few paths and no other: the agent's API stays on its socket. One with no key can only
 * try to join (`Strangers`).
 */

/** The paths' version: a change that breaks a runner gets a new one. */
export const RUNNER_API = "/runner/v1";

/** How long an ask waits for a job before it is answered with none. */
export const HOLD_MS = 25_000;

/** The largest body it reads: a part of a job's log, and its outputs. */
const MOST_BYTES = 4 * 1024 * 1024;

/** What a runner asks of a job it was given. */
const JOB = new RegExp(`^${RUNNER_API}/jobs/([A-Za-z0-9-]{1,64})/(report|bundle)$`);

/** What the router answers: who it is, as a runner's list of machines shows it. */
export interface RouterSays {
  name: string;
  about: About;
}

export interface RunnersServer {
  port: number;
  stop(): Promise<void>;
}

/** Serves the runners on `hostname` and `port`. Throws when it can't listen there. */
export function serveRunners(options: {
  hostname: string;
  port: number;
  certificate: Certificate;
  machines: Machines;
  /** The jobs it gives them. */
  work: RunnersWork;
  /** Takes a push of a machine that may: whether it did. */
  push: (name: string, push: Push) => boolean;
  /** The router itself. */
  router: () => RouterSays;
  /** The agent's log: who joined. Never a code or a key. */
  say: (line: string) => void;
  /** Who was refused: for all the addresses the router listens on together. */
  strangers: Strangers;
  holdMs?: number;
  joinMs?: number;
}): RunnersServer {
  const {
    hostname,
    port,
    certificate,
    machines,
    work,
    push,
    router,
    say,
    strangers,
    holdMs = HOLD_MS,
    joinMs = JOIN_MS,
  } = options;
  const ending = new AbortController();
  /** A machine that asks to join: its code first, and nothing more of it is read when that isn't good. */
  const joining = async (req: Request, address: string): Promise<Response> => {
    const source = sourceOf(address);
    const no = (status: number, error: string, why = error) => {
      strangers.refused(source, why);
      return refused(status, error);
    };
    const code = /^Join ([0-9a-f]{32})$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
    if (!machines.takes(code)) return no(401, "no such code", "its code to join is used, too old or another router's");
    const text = await smallBody(req, joinMs);
    if (text === undefined) return no(413, "the body is too long, or didn't come whole in time");
    let body: Record<string, unknown>;
    try {
      body = Object(JSON.parse(text)) as Record<string, unknown>;
    } catch {
      return no(400, "the body is JSON");
    }
    const about = parseAbout(body.about);
    if (typeof about === "string") return no(400, about, "what it says of itself isn't right");
    // What it calls itself is never repeated: only one that is a name goes further.
    if (typeof body.name !== "string" || !MACHINE_NAME.test(body.name)) {
      return no(400, "a machine's name is 1 to 32 letters, digits and `-`", "what it calls itself isn't a name");
    }
    const joined = machines.join(code, about, body.name, router().name);
    // Used by another while this one's body came.
    if (joined === undefined) return no(401, "no such code", "its code to join was used meanwhile");
    say(`${joined.name} joined, from ${printable(address)}: ${about.system} ${about.arch}`);
    return says(200, { ...joined, router: router() });
  };
  const server = Bun.serve({
    hostname,
    port,
    tls: { cert: certificate.cert, key: certificate.key, ...TLS_1_3 },
    maxRequestBodySize: MOST_BYTES,
    // An ask is held silent for `holdMs`; a connection that never says anything is let go.
    idleTimeout: Math.ceil(holdMs / 1000) + 15,
    async fetch(req, server) {
      const { pathname } = new URL(req.url);
      const [join, next, pushes] = ["join", "next", "push"].map((path) => pathname === `${RUNNER_API}/${path}`);
      const [, id, what] = JOB.exec(pathname) ?? [];
      if (!join && !next && !pushes && id === undefined) return refused(404, "no such path");
      if (req.method !== "POST") return refused(405, "use POST");
      const address = server.requestIP(req)?.address ?? "an unknown address";
      if (join) return joining(req, address);
      // Its key first: whoever has none is told nothing of what a body should be, and none is read.
      const key = /^Bearer ([0-9a-f]{1,128})$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
      const name = machines.of(key);
      if (name === undefined) {
        strangers.refused(sourceOf(address), "its key is no machine's (removed?)");
        return refused(401, "no machine has this key");
      }
      // One that may not push is told of no such path.
      if (pushes && !machines.mayPush(name)) return says(404, { error: "no such path" });
      // A job that isn't this machine's is one there isn't, as far as it is told.
      if (what === "bundle") {
        const file = work.bundle(name, id as string);
        return file === undefined ? says(404, { error: "no such job" }) : new Response(Bun.file(file));
      }
      let body: Record<string, unknown>;
      try {
        body = Object(await req.json()) as Record<string, unknown>;
      } catch {
        return says(400, { error: "the body is JSON" });
      }
      // Removed while its body came: its name may be another machine's by now.
      if (machines.of(key) !== name) return refused(401, "no machine has this key");
      if (what === "report") {
        const report = parseReport(body);
        if (typeof report === "string") return says(400, { error: report });
        return says(200, work.report(name, id as string, report));
      }
      if (pushes) {
        const asked = parsePush(body);
        if (typeof asked === "string") return says(400, { error: asked });
        return push(name, asked) ? says(202, {}) : says(503, { error: "its agent is stopping" });
      }
      const about = parseAbout(body.about);
      if (typeof about === "string") return says(400, { error: about });
      const ask = parseAsk(body);
      if (typeof ask === "string") return says(400, { error: ask });
      machines.heard(name, about);
      // Its first ask is answered at once: it learns that it is connected.
      const over =
        body.wait === false ? undefined : AbortSignal.any([req.signal, ending.signal, AbortSignal.timeout(holdMs)]);
      // Never more than it has: the one with the most free slots is given a job first.
      const free = Math.min(ask.free, about.slots);
      const job = await work.next(name, { ...ask, free }, over);
      // Removed while it waited.
      if (machines.of(key) === undefined) return refused(401, "no machine has this key");
      return says(200, {
        router: router(),
        mayPush: machines.mayPush(name),
        ...(job === undefined ? {} : { job }),
      });
    },
    error: () => says(500, { error: "the router failed" }),
  });
  return {
    port: server.port as number,
    async stop() {
      ending.abort();
      await server.stop(true);
    },
  };
}

function says(status: number, value: unknown): Response {
  return Response.json(value, { status });
}

/** A no to one with no key: its connection ends with it, and what it was still sending isn't read. */
function refused(status: number, error: string): Response {
  return Response.json({ error }, { status, headers: { connection: "close" } });
}
