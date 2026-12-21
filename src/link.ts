import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { connect } from "node:tls";
import { fingerprintOf, TLS_1_3 } from "./certificate.ts";
import type { Answer, Ask, GivenJob } from "./machine.ts";
import { type About, MACHINE_NAME, parseAbout } from "./machines.ts";
import type { Push } from "./pushes.ts";
import { HOLD_MS, type RouterSays, RUNNER_API } from "./runners.ts";
import type { RouterSide } from "./worker.ts";

/*
 * A runner's side of its router (docs/PLAN.md › Your machines): the line that joins it, and the connection it keeps. It
 * trusts one certificate, the router's, and sends nothing to any other.
 */

/** What a runner keeps of its router, in a file only its user can read. */
export interface RouterFile {
  /** `https://192.168.1.10:7433`. */
  address: string;
  /** This machine's name there. */
  name: string;
  /** The router's certificate (PEM): the only one trusted. */
  cert: string;
  key: string;
  /** What the router said of itself as this machine joined it; nothing when Towerline 0.18.0 did. */
  router?: { name: string; version: string };
}

const LINE = /^(https:\/\/(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+):([0-9]{1,5}))\/#([0-9a-f]{64})\.([0-9a-f]{32})$/;

/** The line that joins a machine: the router's address, its certificate's fingerprint and the code, after `#`. */
export function lineOf(address: string, fingerprint: string, code: string): string {
  return `${address}/#${fingerprint}.${code}`;
}

/** Such a line, read, or nothing. */
export function parseLine(
  line: string,
): { address: string; host: string; port: number; fingerprint: string; code: string } | undefined {
  const [, address, host, port, fingerprint, code] = LINE.exec(line.trim()) ?? [];
  if (address === undefined || Number(port) < 1 || Number(port) > 65_535) return undefined;
  return {
    address,
    host: (host as string).replace(/^\[|\]$/g, ""),
    port: Number(port),
    fingerprint: fingerprint as string,
    code: code as string,
  };
}

/** The certificate a server shows, before anything is sent to it. */
function shown(host: string, port: number, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // Whose it is, is for the caller to check: nothing is sent on this connection.
    const socket = connect({ host, port, rejectUnauthorized: false, minVersion: "TLSv1.3", timeout: timeoutMs });
    const fail = (error: Error) => {
      socket.destroy();
      reject(error);
    };
    socket.once("secureConnect", () => {
      const { raw } = socket.getPeerCertificate();
      socket.destroy();
      resolve(raw);
    });
    socket.once("timeout", () => fail(new Error("no answer")));
    socket.once("error", fail);
  });
}

/** Why a connection failed, in words of ours: Bun's go on with advice for a program's author. */
function reason(error: Error & { code?: unknown }): string {
  if (error.code === "ConnectionRefused" || error.code === "ECONNREFUSED") return "nothing listens there";
  if (error.code === "ECONNRESET") return "the connection was closed";
  return error.message.split(". For more information")[0] as string;
}

/** Asks the router, trusting its certificate alone. */
function ask(
  router: Pick<RouterFile, "address" | "cert">,
  path: string,
  body: unknown,
  signal: AbortSignal,
  key?: string,
) {
  return fetch(`${router.address}${RUNNER_API}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key === undefined ? {} : { authorization: `Bearer ${key}` }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal,
    redirect: "error",
    // A connection kept open isn't checked again: each ask makes its own.
    keepalive: false,
    // With `ca`, no other authority is trusted. Its name isn't checked: the fingerprint says whose it is, and it has none.
    // `rejectUnauthorized` is said: NODE_TLS_REJECT_UNAUTHORIZED=0 in the environment would have any certificate do.
    tls: { ca: router.cert, checkServerIdentity: () => undefined, rejectUnauthorized: true, ...TLS_1_3 },
  });
}

/** How long the router has to answer a report. */
const REPORT_WAIT_MS = 10_000;
/** How long the router has to take a push: what pushes waits for it. */
export const PUSH_WAIT_MS = 5_000;
/** How long a job's commit has to come: a whole repository, over a slow network. */
const BUNDLE_WAIT_MS = 10 * 60_000;

/** What a runner asks its router about the jobs it has. */
export function routerSide(router: RouterFile): RouterSide {
  const path = (id: string, what: string) => `/jobs/${encodeURIComponent(id)}/${what}`;
  return {
    async report(id, body) {
      const signal = AbortSignal.timeout(REPORT_WAIT_MS);
      const res = await ask(router, path(id, "report"), body, signal, router.key);
      // Removed there: nothing of it is its router's any more.
      if (res.status === 401) return { received: body.at, stop: true, ended: true };
      const { received, stop, ended } = (await res.json()) as Partial<Answer>;
      if (!res.ok || !Number.isSafeInteger(received) || typeof stop !== "boolean" || typeof ended !== "boolean") {
        throw new Error(`the router answered ${res.status}`);
      }
      return { received: received as number, stop, ended };
    },
    async bundle(id, to, signal) {
      const both = AbortSignal.any([signal, AbortSignal.timeout(BUNDLE_WAIT_MS)]);
      const res = await ask(router, path(id, "bundle"), undefined, both, router.key);
      if (!res.ok) throw new Error(`the router answered ${res.status}`);
      await Bun.write(to, res);
    },
  };
}

/** What an answer says: nothing, when it isn't JSON. */
async function saidIn(res: Response): Promise<{ name?: unknown; key?: unknown; router?: unknown; error?: unknown }> {
  return Object(await res.json().catch(() => undefined));
}

/** Asks the router to run what was pushed. Throws, saying why, when it didn't take it. */
export async function pushTo(router: RouterFile, push: Push, signal: AbortSignal): Promise<void> {
  const res = await ask(router, "/push", push, signal, router.key).catch((error: Error) => {
    throw new Error(signal.aborted ? "it doesn't answer" : reason(error));
  });
  if (res.status === 202) return;
  const { error } = await saidIn(res);
  throw new Error(String(error ?? `it answered ${res.status}`).slice(0, 200));
}

/**
 * Joins the router a line names: checks its certificate against the line's fingerprint, then gives the code for a key.
 * Throws, saying why, when it can't.
 */
export async function join(line: string, about: About, timeoutMs = 10_000): Promise<RouterFile> {
  const asked = parseLine(line);
  if (asked === undefined) throw new Error("that isn't the line `towerline machines add` prints");
  const { address, host, port, fingerprint, code } = asked;
  let raw: Buffer;
  try {
    raw = await shown(host, port, timeoutMs);
  } catch (error) {
    throw new Error(
      `can't reach the router at ${address}: ${reason(error as Error)}\n` +
        "Check that both machines are on the same network, and that the router is awake, its agent running " +
        "(`towerline agent status` there) and its firewall letting Towerline in.\n" +
        "The line wasn't used: it is good until 15 minutes after it was made.",
    );
  }
  if (fingerprintOf(raw) !== fingerprint) {
    throw new Error(
      `the machine at ${address} isn't the router that made this line (its certificate is another): nothing was sent to it`,
    );
  }
  const cert = new X509Certificate(raw).toString();
  const res = await ask({ address, cert }, "/join", { code, about }, AbortSignal.timeout(timeoutMs)).catch(
    (error: Error) => {
      throw new Error(`can't reach the router at ${address}: ${reason(error)}`);
    },
  );
  if (res.status === 401) {
    throw new Error("the router doesn't take this line any more: it works once, for 15 minutes. Make another there");
  }
  const said = await saidIn(res);
  if (!res.ok) throw new Error(`the router refused: ${String(said.error ?? res.status).slice(0, 200)}`);
  if (typeof said.name !== "string" || !MACHINE_NAME.test(said.name) || !/^[0-9a-f]{64}$/.test(String(said.key))) {
    throw new Error("the router's answer isn't one this Towerline knows: are both the same version?");
  }
  const { name: called, about: its } = Object(said.router) as { name?: unknown; about?: unknown };
  const says = parseAbout(its);
  const router =
    typeof called === "string" && MACHINE_NAME.test(called) && typeof says !== "string"
      ? { router: { name: called, version: says.version } }
      : {};
  return { address, name: said.name, cert, key: String(said.key), ...router };
}

/** What a runner keeps of its router, or nothing when it has none, or a file that isn't one. */
export function readRouter(path: string): RouterFile | undefined {
  try {
    const kept = JSON.parse(readFileSync(path, "utf8")) as RouterFile;
    const words = [kept.address, kept.name, kept.cert, kept.key];
    return words.every((word) => typeof word === "string" && word !== "") ? kept : undefined;
  } catch {
    return undefined;
  }
}

/** How a runner's connection is. */
export interface LinkState {
  connected: boolean;
  /** Why it isn't, in words. */
  why?: string;
  /** What the router last said of itself, and when. */
  router?: RouterSays;
  /** Whether the router runs what this machine pushes, as it last said. */
  mayPush?: boolean;
  seenAt: number | null;
}

/** What a runner does with the jobs it is given: what it says as it asks, and how it takes one. */
export interface LinkWork {
  ask(): Ask;
  take(job: GivenJob): void;
}

/** The connection a runner keeps to its router: it asks, again and again, and says when that starts or stops working. */
export class Link {
  readonly #router: RouterFile;
  readonly #about: () => About;
  readonly #say: (line: string) => void;
  readonly #retryMs: number;
  readonly #work: LinkWork;
  /** What the ask held now said, and how to end it. */
  #held: { said: string; end: AbortController } | undefined;
  readonly #left = new AbortController();
  #state: LinkState = { connected: false, why: "connecting", seenAt: null };
  readonly #ended: Promise<void>;

  constructor(options: {
    router: RouterFile;
    about: () => About;
    say: (line: string) => void;
    work: LinkWork;
    retryMs?: number;
  }) {
    this.#router = options.router;
    this.#about = options.about;
    this.#say = options.say;
    this.#work = options.work;
    this.#retryMs = options.retryMs ?? 1000;
    this.#ended = this.#run();
  }

  get state(): LinkState {
    return this.#state;
  }

  /** What this machine runs, or has room for, may have changed: an ask that says otherwise is ended, and made again. */
  changed(): void {
    if (this.#held !== undefined && this.#held.said !== this.#says()) this.#held.end.abort();
  }

  /** What it says as it asks. */
  #says(): string {
    return JSON.stringify({ about: this.#about(), ...this.#work.ask() });
  }

  async stop(): Promise<void> {
    this.#left.abort();
    await this.#ended;
  }

  async #run(): Promise<void> {
    const { signal } = this.#left;
    let retry = this.#retryMs;
    while (!signal.aborted) {
      const why = await this.#ask(this.#state.connected);
      if (signal.aborted) return;
      if (why === undefined) {
        retry = this.#retryMs;
        continue;
      }
      if (this.#state.why !== why) this.#say(`not connected to the router at ${this.#router.address}: ${why}`);
      this.#state = { ...this.#state, connected: false, why };
      await new Promise<void>((resolve) => {
        const over = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", over);
          resolve();
        };
        const timer = setTimeout(over, retry);
        signal.addEventListener("abort", over);
      });
      // Up to 30 times the first wait (30 s): a router asleep isn't asked every second all night.
      retry = Math.min(retry * 2, this.#retryMs * 30);
    }
  }

  /** One ask: why it failed, or nothing. `wait`: it may be held until there is a job. */
  async #ask(wait: boolean): Promise<string | undefined> {
    const timeout = AbortSignal.timeout(HOLD_MS + 10_000);
    const held = { said: this.#says(), end: new AbortController() };
    const signal = AbortSignal.any([this.#left.signal, timeout, held.end.signal]);
    this.#held = held;
    try {
      const res = await ask(this.#router, "/next", { ...JSON.parse(held.said), wait }, signal, this.#router.key);
      if (res.status === 401) return "it doesn't know this machine any more (removed there?): join it again";
      const { router, job, mayPush } = (await res.json()) as {
        router?: { name?: unknown; about?: unknown };
        job?: GivenJob;
        mayPush?: unknown;
      };
      const about = parseAbout(router?.about);
      if (!res.ok || typeof about === "string" || !MACHINE_NAME.test(String(router?.name))) {
        return "its answer isn't one this Towerline knows: are both the same version?";
      }
      const name = String(router?.name);
      if (!this.#state.connected) this.#say(`connected to the router ${name}, at ${this.#router.address}`);
      this.#state = { connected: true, router: { name, about }, mayPush: mayPush === true, seenAt: Date.now() };
      if (job !== undefined) this.#work.take(job);
      return undefined;
    } catch (error) {
      if (held.end.signal.aborted) return undefined;
      if (timeout.aborted) return "it doesn't answer";
      return reason(error as Error);
    } finally {
      this.#held = undefined;
    }
  }
}
