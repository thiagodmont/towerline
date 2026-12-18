import type { Certificate } from "./certificate.ts";
import { type About, type Machines, parseAbout } from "./machines.ts";

/*
 * What the router's runners ask it (docs/PLAN.md › Your machines): a server of its own, on the address the user chose,
 * with TLS only. It has these few paths and no other: the agent's API stays on its socket.
 */

/** The paths' version: a change that breaks a runner gets a new one. */
export const RUNNER_API = "/runner/v1";

/** How long an ask waits for a job before it is answered with none. */
export const HOLD_MS = 25_000;

/** The largest body it reads: what a runner says of itself. */
const MOST_BYTES = 256 * 1024;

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
  /** The router itself. */
  router: () => RouterSays;
  holdMs?: number;
}): RunnersServer {
  const { hostname, port, certificate, machines, router, holdMs = HOLD_MS } = options;
  const ending = Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname,
    port,
    tls: { cert: certificate.cert, key: certificate.key },
    maxRequestBodySize: MOST_BYTES,
    // An ask is held silent for `holdMs`; a connection that never says anything is let go.
    idleTimeout: Math.ceil(holdMs / 1000) + 15,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      const [join, next] = [pathname === `${RUNNER_API}/join`, pathname === `${RUNNER_API}/next`];
      if (!join && !next) return says(404, { error: "no such path" });
      if (req.method !== "POST") return says(405, { error: "use POST" });
      // Its key first: whoever has none is told nothing of what a body should be.
      const key = /^Bearer ([0-9a-f]{1,128})$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
      const name = next ? machines.of(key) : undefined;
      if (next && name === undefined) return says(401, { error: "no machine has this key" });
      let body: Record<string, unknown>;
      try {
        body = Object(await req.json()) as Record<string, unknown>;
      } catch {
        return says(400, { error: "the body is JSON" });
      }
      const about = parseAbout(body.about);
      if (join) {
        if (typeof body.code !== "string") return says(401, { error: "no such code" });
        if (typeof about === "string") return says(400, { error: about });
        const joined = machines.join(body.code, about);
        return joined === undefined ? says(401, { error: "no such code" }) : says(200, { ...joined, router: router() });
      }
      if (typeof about === "string") return says(400, { error: about });
      machines.heard(name as string, about);
      // Its first ask is answered at once: it learns that it is connected.
      if (body.wait !== false) {
        const gone = new Promise<void>((resolve) =>
          req.signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        const held = Promise.withResolvers<void>();
        const timer = setTimeout(held.resolve, holdMs);
        await Promise.race([held.promise, gone, ending.promise]);
        clearTimeout(timer);
        // Removed while it waited.
        if (machines.of(key) === undefined) return says(401, { error: "no machine has this key" });
      }
      return says(200, { router: router() });
    },
    error: () => says(500, { error: "the router failed" }),
  });
  return {
    port: server.port as number,
    async stop() {
      ending.resolve();
      await server.stop(true);
    },
  };
}

function says(status: number, value: unknown): Response {
  return Response.json(value, { status });
}
