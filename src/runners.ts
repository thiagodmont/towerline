import { type ByName, NONCE } from "./byname.ts";
import { type Certificate, TLS_1_3 } from "./certificate.ts";
import type { Hosted } from "./hosted.ts";
import { parseAsk, parseReport, type RunnersWork } from "./machine.ts";
import { type About, type Machines, parseAbout } from "./machines.ts";
import { answerPushed, type PushedJobs, type Pusher } from "./pushed.ts";
import { type Push, parsePush } from "./pushes.ts";
import { MACHINE_NAME } from "./routing.ts";
import { printable } from "./run.ts";
import { JOIN_MS, type Strangers, smallBody, sourceOf } from "./strangers.ts";
import type { ToldStandby } from "./toldstandby.ts";

/*
 * What the router's runners ask it (docs/plan/joining.md › What protects it): a server of its own, on the address the
 * user chose, with TLS 1.3 only. It has these few paths and no other: the agent's API stays on its socket. One with no
 * key can only try to join (`Strangers`).
 */

/** The paths' version: a change that breaks a runner gets a new one. */
export const RUNNER_API = "/runner/v1";

/** How long an ask waits for a job before it is answered with none. */
export const HOLD_MS = 25_000;

/** The largest body it reads: a part of a job's log, and its outputs. */
const MOST_BYTES = 4 * 1024 * 1024;

/** What a runner asks of a job it was given. */
const JOB = new RegExp(`^${RUNNER_API}/jobs/([A-Za-z0-9-]{1,64})/(report|bundle)$`);

/** What a machine that may push asks of what it pushed: all of it, a job by its id or the start of it, its log, or its end. */
const PUSHED = new RegExp(`^${RUNNER_API}/pushed(?:/([A-Za-z0-9-]{1,64})(?:/(log|cancel))?)?$`);

/** What a machine with no code asks: to join by the router's name, then how that is. */
const ASK = new RegExp(`^${RUNNER_API}/ask(?:/([0-9a-f]{32}))?$`);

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
  /** Takes a push of a machine that may, by its id (`Pusher`): whether it did. */
  push: (name: string, by: string, push: Push) => boolean;
  /** What a machine may ask of the jobs it pushed. */
  pushed: PushedJobs;
  /** This router's name now: no machine that joins gets it. */
  own: () => string;
  /** What this router says of itself to a machine: of its jobs, only those that one may run. */
  router: (to: string) => RouterSays;
  /** Where it may be reached now, told to each runner as it asks: one that comes back to none finds it so. */
  addresses?: () => readonly string[];
  /** The agent's log: who joined. Never a code or a key. */
  say: (line: string) => void;
  /** Who was refused: for all the addresses the router listens on together. */
  strangers: Strangers;
  /** The machines that ask to join by name, while it waits for one. */
  byName: ByName;
  /**
   * What a machine that asks its router's standby too is told of that one, and whether it may ask now though its router is there:
   * the pushes are lent. Nothing with no standby to ask, and what it has holds while that isn't known.
   */
  standby?: (name: string) => Promise<{ told: ToldStandby; lent: boolean } | "unknown" | undefined>;
  /** Which machine is to host this router's standby: that one hears so as it asks, and says there where it is. */
  hosted?: Pick<Hosted, "hears" | "wants">;
  /** A code for the machine that joins by name, for the `machines add` of this `id`. */
  codeFor: (id: string) => Promise<string | undefined>;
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
    pushed,
    router,
    say,
    strangers,
    byName,
    codeFor,
    holdMs = HOLD_MS,
    joinMs = JOIN_MS,
  } = options;
  const ending = new AbortController();
  /** For whom a machine is to host a standby, when that is known (`Hosted.wants`). */
  const host = (name: string) => options.hosted?.wants(machines.standbyId(name));
  /** A no to one with no key, said in the log. */
  const refuses =
    (address: string) =>
    (status: number, error: string, why = error) => {
      strangers.refused(sourceOf(address), why);
      return refused(status, error);
    };
  /** A machine that asks to join: its code first, and nothing more of it is read when that isn't good. */
  const joining = async (req: Request, address: string): Promise<Response> => {
    const no = refuses(address);
    const code = /^Join ([0-9a-f]{32})$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
    if (!machines.takes(code)) return no(401, "no such code", "its code to join is used, too old or another router's");
    const it = await introduced(req, joinMs);
    if ("status" in it) return no(it.status, it.error, it.why);
    const { about, name } = it;
    const joined = machines.join(code, about, name, options.own());
    // Used by another while this one's body came.
    if (joined === undefined) return no(401, "no such code", "its code to join was used meanwhile");
    say(`${joined.name} joined, from ${printable(address)}: ${about.system} ${about.arch}`);
    return says(200, { ...joined, router: router(joined.name) });
  };
  /** A machine that asks to join by name (`ByName`): one at a time, and nothing is read of any other. */
  const asking = async (req: Request, address: string): Promise<Response> => {
    const no = refuses(address);
    const place = byName.place();
    if (place === undefined) return no(409, "another machine asks to join now: try again in a moment, or use a code");
    try {
      const it = await introduced(req, joinMs);
      if ("status" in it) return no(it.status, it.error, it.why);
      const { seal } = it.body;
      if (typeof seal !== "string" || !NONCE.test(seal)) return no(400, "`seal` is a hash, in hex");
      place.free();
      const asked = place.mine() ? byName.ask(it.text, seal, it.name, it.about, address) : undefined;
      // The one that waited is gone.
      if (asked === undefined) return refused(404, "no such path");
      say(`${it.name} asks to join by name, from ${printable(address)}: ${it.about.system} ${it.about.arch}`);
      return says(200, asked);
    } finally {
      place.free();
    }
  };
  /** A machine that asked: it opens its seal and waits for its number to be typed here, then says yes or no. */
  const hearing = async (req: Request, id: string, address: string): Promise<Response> => {
    const no = refuses(address);
    const over = "its ask to join by name was refused, or its time is over";
    if (!byName.has(id)) return no(410, over);
    const text = await smallBody(req, joinMs);
    const { random, yes } = Object(parsed(text)) as { random?: unknown; yes?: unknown };
    if (typeof random !== "string" || !NONCE.test(random)) return no(400, "`random` is 256 bits, in hex");
    if (typeof yes === "boolean") {
      const add = byName.said(id, random, yes);
      if (!yes) return says(200, {});
      const code = add === undefined ? undefined : await codeFor(add);
      return code === undefined ? no(410, over) : says(200, { code });
    }
    const state = await byName.hear(
      id,
      random,
      AbortSignal.any([req.signal, ending.signal, AbortSignal.timeout(holdMs)]),
    );
    return state === undefined ? no(410, over) : says(200, { state });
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
      const its = PUSHED.exec(pathname);
      // While it waits for none, there is no such path.
      const byNameAsk = byName.waiting ? ASK.exec(pathname) : null;
      if (!join && !next && !pushes && its === null && id === undefined && byNameAsk === null)
        return refused(404, "no such path");
      if (req.method !== "POST") return refused(405, "use POST");
      const address = server.requestIP(req)?.address ?? "an unknown address";
      if (join) return joining(req, address);
      if (byNameAsk !== null) {
        const [, its] = byNameAsk;
        return its === undefined ? asking(req, address) : hearing(req, its, address);
      }
      // Its key first: whoever has none is told nothing of what a body should be, and none is read.
      const key = /^Bearer ([0-9a-f]{1,128})$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
      let name = machines.of(key);
      if (name === undefined) {
        strangers.refused(sourceOf(address), "its key is no machine's (removed?)");
        return refused(401, "no machine has this key");
      }
      // One that may not push is told of no such path.
      if ((pushes || its !== null) && !machines.mayPush(name)) return refused(404, "no such path");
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
      // While its body came, it may have been removed, and its name given to another; or it has another name.
      name = machines.of(key);
      if (name === undefined) return refused(401, "no machine has this key");
      if (what === "report") {
        const report = parseReport(body);
        if (typeof report === "string") return says(400, { error: report });
        return says(200, work.report(name, id as string, report));
      }
      // What it may do now, as its body came: nothing, for one that joined again without it.
      const pusher = pushes || its !== null ? machines.pusher(name) : undefined;
      if ((pushes || its !== null) && pusher === undefined) return refused(404, "no such path");
      if (its !== null) {
        const [, ref, what] = its;
        const { from, commit } = body;
        return answerPushed(pushed, pusher as Pusher, { ref, what, from, commit }, (job) =>
          say(`${name} canceled ${printable(`${job.project} ${job.name}`)} (${job.id}), which it pushed`),
        );
      }
      if (pushes) {
        const asked = parsePush(body);
        if (typeof asked === "string") return says(400, { error: asked });
        if (!machines.mayRun(name, asked.repo)) {
          return says(403, { error: "it runs only some projects for this machine, and not this one" });
        }
        return push(name, (pusher as Pusher).by, asked) ? says(202, {}) : says(503, { error: "its agent is stopping" });
      }
      const about = parseAbout(body.about);
      if (typeof about === "string") return says(400, { error: about });
      const ask = parseAsk(body);
      if (typeof ask === "string") return says(400, { error: ask });
      machines.heard(name, about);
      options.hosted?.hears(machines.standbyId(name), body.hosts);
      // What it has of its standby, by its id, as it says itself: only one that asks that one too.
      const { standby: has, lent = false } = body;
      const itsStandby = async (name: string) => {
        const there = typeof has === "string" ? await options.standby?.(name) : "unknown";
        const standby = there === "unknown" ? undefined : there;
        const isOther = there !== "unknown" && has !== (standby?.told.id ?? "");
        return { standby, isOther, isNews: isOther || (there !== "unknown" && lent !== (standby?.lent ?? false)) };
      };
      let stands = await itsStandby(name);
      // Meanwhile too it may have been removed, or named otherwise.
      name = machines.of(key);
      if (name === undefined) return refused(401, "no machine has this key");
      const wants = host(name);
      // It heard otherwise last: that changed between two of its asks, or the answer that said so was lost.
      const isNews =
        (body.labels !== undefined && !Bun.deepEquals(body.labels, machines.labels(name))) ||
        (body.paused !== undefined && body.paused !== machines.isPaused(name)) ||
        stands.isNews ||
        // One from before this says nothing of what it hosts, and can't be told.
        (body.hosts !== undefined && wants !== undefined && wants?.hash !== Object(body.hosts).hash);
      // That is answered at once, and so is its first ask: it learns that it is connected.
      const over =
        body.wait === false || isNews
          ? undefined
          : AbortSignal.any([req.signal, ending.signal, AbortSignal.timeout(holdMs)]);
      // Never more than it has: the one with the most free slots is given a job first.
      const free = Math.min(ask.free, about.slots);
      const job = await work.next(name, { ...ask, free }, over);
      // Its standby may be what ended the wait, or its name, by which that is looked up. One that is given a job is answered at once:
      // it asks again then.
      name = machines.of(key) ?? name;
      if (job === undefined && !isNews) stands = await itsStandby(name);
      // Removed while it waited, or named otherwise: it is told its name each time.
      name = machines.of(key);
      if (name === undefined) return refused(401, "no machine has this key");
      // As it is by now: it may be what ended the wait.
      const hosts = body.hosts === undefined ? undefined : host(name);
      return says(200, {
        name,
        router: router(name),
        addresses: options.addresses?.() ?? [],
        mayPush: machines.mayPush(name),
        labels: machines.labels(name),
        ...(machines.isPaused(name) ? { paused: true } : {}),
        ...(stands.isOther ? { standby: stands.standby?.told ?? null } : {}),
        ...(stands.standby?.lent === true ? { lent: true } : {}),
        ...(hosts === undefined ? {} : { host: hosts }),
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

/** What a text says in JSON: nothing, when it isn't. */
function parsed(text: string | undefined): unknown {
  try {
    return JSON.parse(text ?? "");
  } catch {
    return undefined;
  }
}

/** What a machine that asks to join says of itself, or what is wrong with it; `why`: for the log. */
async function introduced(
  req: Request,
  ms: number,
): Promise<
  | { text: string; body: Record<string, unknown>; about: About; name: string }
  | { status: number; error: string; why?: string }
> {
  const text = await smallBody(req, ms);
  if (text === undefined) return { status: 413, error: "the body is too long, or didn't come whole in time" };
  const body = parsed(text);
  if (body === undefined) return { status: 400, error: "the body is JSON" };
  const { about: its, name, ...rest } = Object(body) as Record<string, unknown>;
  const about = parseAbout(its);
  if (typeof about === "string") return { status: 400, error: about, why: "what it says of itself isn't right" };
  // What it calls itself is never repeated: only one that is a name goes further.
  if (typeof name !== "string" || !MACHINE_NAME.test(name)) {
    const error = "a machine's name is 1 to 32 letters, digits and `-`";
    return { status: 400, error, why: "what it calls itself isn't a name" };
  }
  return { text, body: rest, about, name };
}

function says(status: number, value: unknown): Response {
  return Response.json(value, { status });
}

/** A no to one with no key: its connection ends with it, and what it was still sending isn't read. */
function refused(status: number, error: string): Response {
  return Response.json({ error }, { status, headers: { connection: "close" } });
}
