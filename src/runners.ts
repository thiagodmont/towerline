import type { Certificate } from "./certificate.ts";
import { parseAsk, parseReport, type RunnersWork } from "./machine.ts";
import { type About, type Machines, parseAbout } from "./machines.ts";
import { type Push, parsePush } from "./pushes.ts";

/*
 * What the router's runners ask it (docs/PLAN.md › Your machines): a server of its own, on the address the user chose,
 * with TLS only. It has these few paths and no other: the agent's API stays on its socket.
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
  holdMs?: number;
}): RunnersServer {
  const { hostname, port, certificate, machines, work, push, router, holdMs = HOLD_MS } = options;
  const ending = new AbortController();
  const server = Bun.serve({
    hostname,
    port,
    tls: { cert: certificate.cert, key: certificate.key },
    maxRequestBodySize: MOST_BYTES,
    // An ask is held silent for `holdMs`; a connection that never says anything is let go.
    idleTimeout: Math.ceil(holdMs / 1000) + 15,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      const [join, next, pushes] = ["join", "next", "push"].map((path) => pathname === `${RUNNER_API}/${path}`);
      const [, id, what] = JOB.exec(pathname) ?? [];
      if (!join && !next && !pushes && id === undefined) return says(404, { error: "no such path" });
      if (req.method !== "POST") return says(405, { error: "use POST" });
      // Its key first: whoever has none is told nothing of what a body should be.
      const key = /^Bearer ([0-9a-f]{1,128})$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
      const name = join ? undefined : machines.of(key);
      if (!join && name === undefined) return says(401, { error: "no machine has this key" });
      // One that may not push is told of no such path.
      if (pushes && !machines.mayPush(name as string)) return says(404, { error: "no such path" });
      // A job that isn't this machine's is one there isn't, as far as it is told.
      if (what === "bundle") {
        const file = work.bundle(name as string, id as string);
        return file === undefined ? says(404, { error: "no such job" }) : new Response(Bun.file(file));
      }
      let body: Record<string, unknown>;
      try {
        body = Object(await req.json()) as Record<string, unknown>;
      } catch {
        return says(400, { error: "the body is JSON" });
      }
      // Removed while its body came: its name may be another machine's by now.
      if (!join && machines.of(key) !== name) return says(401, { error: "no machine has this key" });
      if (what === "report") {
        const report = parseReport(body);
        if (typeof report === "string") return says(400, { error: report });
        return says(200, work.report(name as string, id as string, report));
      }
      if (pushes) {
        const asked = parsePush(body);
        if (typeof asked === "string") return says(400, { error: asked });
        return push(name as string, asked) ? says(202, {}) : says(503, { error: "its agent is stopping" });
      }
      const about = parseAbout(body.about);
      if (join) {
        if (typeof body.code !== "string") return says(401, { error: "no such code" });
        if (typeof about === "string") return says(400, { error: about });
        const joined = machines.join(body.code, about);
        return joined === undefined ? says(401, { error: "no such code" }) : says(200, { ...joined, router: router() });
      }
      if (typeof about === "string") return says(400, { error: about });
      const ask = parseAsk(body);
      if (typeof ask === "string") return says(400, { error: ask });
      machines.heard(name as string, about);
      // Its first ask is answered at once: it learns that it is connected.
      const over =
        body.wait === false ? undefined : AbortSignal.any([req.signal, ending.signal, AbortSignal.timeout(holdMs)]);
      const job = await work.next(name as string, ask, over);
      // Removed while it waited.
      if (machines.of(key) === undefined) return says(401, { error: "no machine has this key" });
      return says(200, {
        router: router(),
        mayPush: machines.mayPush(name as string),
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
