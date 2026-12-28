import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { connect } from "node:tls";
import { hostPort, isAddress } from "./address.ts";
import { fingerprintOf, trusting } from "./certificate.ts";
import { type Code, MOST_ADDRESSES } from "./code.ts";
import { findRouterAgain } from "./find.ts";
import type { Hosting } from "./hosting.ts";
import { labelsProblem, labelsText } from "./labels.ts";
import type { Answer, Ask, GivenJob } from "./machine.ts";
import { type About, keyHash, parseAbout } from "./machines.ts";
import type { Push } from "./pushes.ts";
import { MACHINE_NAME } from "./routing.ts";
import { printable } from "./run.ts";
import { HOLD_MS, type RouterSays, RUNNER_API } from "./runners.ts";
import { smallBytes } from "./strangers.ts";
import { parseTold, type ToldStandby } from "./toldstandby.ts";
import type { RouterSide } from "./worker.ts";

/*
 * A runner's side of its router (docs/plan/joining.md › Connecting them): how it joins, and the connection it keeps. It
 * trusts one certificate, the router's, and sends nothing to any other.
 */

/** What a runner keeps of its router, in a file only its user can read. */
export interface RouterFile {
  /** `https://192.168.1.10:7433`: where it was reached as this machine joined it. */
  address: string;
  /** Every address it may be reached at, that one too; from before 0.22.0, that one alone. */
  addresses?: string[];
  /** This machine's name there. */
  name: string;
  /** The router's certificate (PEM): the only one trusted. */
  cert: string;
  key: string;
  /** Whether the router runs what this machine pushes, as it said last: known while it is away too. */
  mayPush?: boolean;
  /** What the router's user says this machine has, as it said last (`src/labels.ts`): known while it is away too. */
  labels?: string[];
  /** What it said last of its standby, on a machine that asks that one too: what it goes by while its router is away. */
  standby?: ToldStandby;
  /** Whether it has this machine rest, as it said last: it asks that standby for nothing either then. */
  paused?: true;
  /** What the router said of itself as this machine joined it; nothing when Towerline 0.18.0 did. */
  router?: { name: string; version: string };
}

/** How long an address of the router has to show its certificate. */
const REACH_MS = 5_000;

/** The certificate a server shows, before anything is sent to it. */
export function shown(address: string, timeoutMs: number, over: AbortSignal): Promise<Buffer> {
  const { host, port } = hostPort(address.slice("https://".length));
  return new Promise((resolve, reject) => {
    // Whose it is, is for the caller to check: nothing is sent on this connection.
    const socket = connect({
      host: host.replace(/^\[|\]$/g, ""),
      port,
      rejectUnauthorized: false,
      minVersion: "TLSv1.3",
    });
    const end = (error: Error) => {
      clearTimeout(timer);
      over.removeEventListener("abort", left);
      socket.destroy();
      reject(error);
    };
    const left = () => end(new Error("another address answered"));
    const timer = setTimeout(() => end(new Error("no answer")), timeoutMs);
    over.addEventListener("abort", left);
    socket.once("secureConnect", () => {
      const { raw } = socket.getPeerCertificate();
      resolve(raw);
      left();
    });
    socket.once("error", end);
  });
}

/** None of a router's addresses showed its certificate. `other`: one that showed another's. */
export class Unreached extends Error {
  readonly other: string | undefined;
  constructor(message: string, other?: string) {
    super(message);
    this.name = "Unreached";
    this.other = other;
  }
}

/**
 * The first of a router's addresses to show the certificate with this fingerprint, all asked at once. Nothing is sent to
 * any of them: on another network, one may be someone else's machine.
 */
export async function reach(
  addresses: readonly string[],
  fingerprint: string,
  { timeoutMs = REACH_MS, signal }: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<{ address: string; raw: Buffer }> {
  const found = new AbortController();
  const over = signal === undefined ? found.signal : AbortSignal.any([found.signal, signal]);
  const whys = new Map<string, string>();
  let other: string | undefined;
  try {
    return await Promise.any(
      addresses.map(async (address) => {
        try {
          const raw = await shown(address, timeoutMs, over);
          if (fingerprintOf(raw) === fingerprint) return { address, raw };
          other ??= address;
          throw new Error("another machine answers there");
        } catch (error) {
          whys.set(address, reason(error as Error));
          throw error;
        }
      }),
    );
  } catch {
    // Each address with its own reason, but for a reason they share.
    const same = new Set(whys.values()).size === 1;
    const all = [...whys].map(([address, why]) => (same ? address : `${address}: ${why}`));
    throw new Unreached(same ? `${all.join(" or ")}: ${[...whys.values()][0]}` : all.join("; "), other);
  } finally {
    found.abort();
  }
}

/** What a connection fails with when the way to the other machine is cut: it is off, or on another network. */
const AWAY: ReadonlySet<string> = new Set(["EHOSTUNREACH", "ENETUNREACH", "EHOSTDOWN", "ENETDOWN", "ETIMEDOUT"]);

/** Why a connection failed, in words of ours: Bun's go on with advice for a program's author. */
export function reason(error: Error & { code?: unknown }): string {
  if (error.code === "ECONNREFUSED") return "nothing listens there";
  if (error.code === "ECONNRESET") return "the connection was closed";
  if (AWAY.has(String(error.code))) return "it can't be reached from here";
  return error.message.split(". For more information")[0] as string;
}

/** Asks the router, trusting its certificate alone. */
export function ask(
  router: Pick<RouterFile, "address" | "cert">,
  path: string,
  body: unknown,
  signal: AbortSignal,
  authorization?: string,
) {
  return fetch(`${router.address}${RUNNER_API}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(authorization === undefined ? {} : { authorization }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal,
    redirect: "error",
    // A connection kept open isn't checked again: each ask makes its own.
    keepalive: false,
    tls: trusting(router.cert),
  });
}

const bearer = (router: RouterFile) => `Bearer ${router.key}`;

/** How long the router has to answer a join. */
const JOIN_WAIT_MS = 10_000;
/** How long the router has to answer a report. */
const REPORT_WAIT_MS = 10_000;
/** How long the router has to take a push: what pushes waits for it. */
export const PUSH_WAIT_MS = 5_000;
/** How long a job's commit has to come: a whole repository, over a slow network. */
const BUNDLE_WAIT_MS = 10 * 60_000;

/** What a runner asks its router about the jobs it has, at the address the router has as it asks (`Link`). */
export function routerSide(router: RouterFile): RouterSide {
  const path = (id: string, what: string) => `/jobs/${encodeURIComponent(id)}/${what}`;
  return {
    async report(id, body) {
      const signal = AbortSignal.timeout(REPORT_WAIT_MS);
      const res = await ask(router, path(id, "report"), body, signal, bearer(router));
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
      const res = await ask(router, path(id, "bundle"), undefined, both, bearer(router));
      if (!res.ok) throw new Error(`the router answered ${res.status}`);
      await Bun.write(to, res);
    },
  };
}

/** What an answer says: nothing, when it isn't JSON. */
export async function saidIn(res: Response): Promise<Record<string, unknown>> {
  return Object(await res.json().catch(() => undefined));
}

/** Asks the router to run what was pushed. Throws, saying why, when it didn't take it. */
export async function pushTo(router: RouterFile, push: Push, signal: AbortSignal): Promise<void> {
  const res = await ask(router, "/push", push, signal, bearer(router)).catch((error: Error) => {
    throw new Error(signal.aborted ? "it doesn't answer" : reason(error));
  });
  if (res.status === 202) return;
  const { error } = await saidIn(res);
  throw new Error(printable(String(error ?? `it answered ${res.status}`).slice(0, 200)));
}

/** How long the router has to say how the jobs pushed from here go: a list waits for it. */
export const PUSHED_WAIT_MS = 2_000;

/** The most of an answer about them that is read: a part of a log is a quarter of it. */
const PUSHED_BYTES = 1024 * 1024;

/** Asks the router about the jobs pushed from here (`PushedJobs`). Throws, saying why, when it can't be asked. */
export async function askPushed(router: RouterFile, path: string, body: unknown, ms: number): Promise<Response> {
  const signal = AbortSignal.timeout(ms);
  const res = await ask(router, `/pushed${path}`, body, signal, bearer(router)).catch((error: Error) => {
    throw new Error(signal.aborted ? "it doesn't answer" : reason(error));
  });
  if (res.status === 401) throw new Error("it doesn't know this machine any more (removed there?): join it again");
  const bytes = await smallBytes(res, ms, PUSHED_BYTES);
  if (bytes === undefined) throw new Error("its answer is too long, or didn't come whole in time");
  const headers = [...res.headers].filter(([name]) => name.startsWith("x-log-"));
  return new Response(new Uint8Array(bytes), { status: res.status, headers });
}

/**
 * Joins the router a code is of, as `name` when the router's user chose no other: finds it at one of the code's
 * addresses by its certificate's fingerprint, then gives the code's secret for a key. Throws, saying why, when it can't.
 */
export async function join(code: Code, about: About, name: string, timeoutMs?: number): Promise<RouterFile> {
  const addresses = code.addresses.map((address) => `https://${address}`);
  const options = timeoutMs === undefined ? {} : { timeoutMs };
  const { address, raw } = await reach(addresses, code.fingerprint, options).catch((error: Unreached) => {
    if (error.other !== undefined) {
      throw new Error(
        `the machine at ${error.other} isn't the router that made this code (its certificate is another): nothing was sent to it`,
      );
    }
    throw new Error(
      `can't reach the router at ${error.message}\n` +
        "Check that both machines are on the same network, or both on Tailscale, and that the router is awake, its " +
        "agent running (`towerline agent status` there) and its firewall letting Towerline in.\n" +
        "The code wasn't used: it is good until 15 minutes after it was made.",
    );
  });
  const cert = new X509Certificate(raw).toString();
  const signal = AbortSignal.timeout(timeoutMs ?? JOIN_WAIT_MS);
  const res = await ask({ address, cert }, "/join", { about, name }, signal, `Join ${code.secret}`).catch(
    (error: Error) => {
      throw new Error(`can't reach the router at ${address}: ${reason(error)}`);
    },
  );
  if (res.status === 401) {
    throw new Error("the router doesn't take this code any more: it works once, for 15 minutes. Make another there");
  }
  const said = await saidIn(res);
  if (!res.ok) throw new Error(`the router refused: ${printable(String(said.error ?? res.status).slice(0, 200))}`);
  if (typeof said.name !== "string" || !MACHINE_NAME.test(said.name) || !/^[0-9a-f]{64}$/.test(String(said.key))) {
    throw new Error("the router's answer isn't one this Towerline knows: are both the same version?");
  }
  const { name: called, about: its } = Object(said.router) as { name?: unknown; about?: unknown };
  const says = parseAbout(its);
  const router =
    typeof called === "string" && MACHINE_NAME.test(called) && typeof says !== "string"
      ? { router: { name: called, version: says.version } }
      : {};
  return { address, addresses, name: said.name, cert, key: String(said.key), ...router };
}

/** What is kept of a router, as its file has it. */
export const routerText = (router: RouterFile): string => `${JSON.stringify(router, null, 2)}\n`;

/** What a runner keeps of its router, or nothing when it has none, or a file that isn't one. */
export function readRouter(path: string): RouterFile | undefined {
  try {
    const kept = JSON.parse(readFileSync(path, "utf8")) as RouterFile;
    const { addresses = [] } = kept;
    const words = [kept.address, kept.name, kept.cert, kept.key, ...addresses];
    new X509Certificate(kept.cert);
    // Labels that can't be read aren't known: the router says them again with its next answer.
    if (kept.labels !== undefined && labelsProblem(kept.labels) !== undefined) delete kept.labels;
    if (kept.standby !== undefined && parseTold(kept.standby) === undefined) delete kept.standby;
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
  /** Whether the router runs what this machine pushes, as it last said; and whether it gives it no new job. */
  mayPush?: boolean;
  paused?: boolean;
  /** Whether the router lends its pushes to its standby now, which may have jobs then for this machine too. */
  lent?: boolean;
  seenAt: number | null;
}

/** What a runner does with the jobs it is given: what it says as it asks, and how it takes one. */
export interface LinkWork {
  ask(): Ask;
  take(job: GivenJob): void;
}

/**
 * The connection a runner keeps to its router: it asks, again and again, and says when that starts or stops working. Each
 * time it isn't connected, it looks for the router at all its addresses, and `router.address` becomes the one found.
 */
export class Link {
  readonly #router: RouterFile;
  readonly #fingerprint: string;
  readonly #about: () => About;
  readonly #say: (line: string) => void;
  readonly #kept: ((router: RouterFile) => void) | undefined;
  readonly #asksStandby: () => boolean;
  readonly #hosting: Pick<Hosting, "said" | "wants"> | undefined;
  readonly #find: (keyHash: string, ports: readonly number[]) => Promise<string[]>;
  readonly #retryMs: number;
  readonly #work: LinkWork;
  /** The labels its router said last, as it said them, also when they aren't ones that this Towerline knows. */
  #heard: unknown;
  /** The same of what it said of its standby: the id of that, or nothing. */
  #heardOf: string;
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
    /** Keeps what the router said of this machine's name, and of where it is: `router` has them. */
    kept?: (router: RouterFile) => void;
    /** Where the router says it is, asked on this machine's networks, when none of its addresses answers (`findRouterAgain`). */
    find?: (keyHash: string, ports: readonly number[]) => Promise<string[]>;
    /** Whether this machine asks its router's standby for jobs too: then it hears of it, and else it forgets what it heard. */
    asksStandby?: () => boolean;
    /** The standby that this machine hosts for its router, as that one wants it (`Hosting`). */
    hosting?: Pick<Hosting, "said" | "wants">;
    retryMs?: number;
  }) {
    this.#router = options.router;
    this.#fingerprint = fingerprintOf(new X509Certificate(options.router.cert).raw);
    this.#about = options.about;
    this.#say = options.say;
    this.#work = options.work;
    this.#kept = options.kept;
    this.#find = options.find ?? findRouterAgain;
    this.#asksStandby = options.asksStandby ?? (() => false);
    this.#hosting = options.hosting;
    this.#heardOf = options.router.standby?.id ?? "";
    if (options.router.paused === true) this.#state.paused = true;
    this.#retryMs = options.retryMs ?? 1000;
    this.#ended = this.#run();
  }

  get state(): LinkState {
    return this.#state;
  }

  /** What this machine runs, or has room for, may have changed: an ask that says otherwise is ended, and made again. */
  changed(): void {
    // What it knows of the standby goes as its user has it ask none, also while its router doesn't answer.
    if (!this.#asksStandby() && this.#standsBy(undefined)) this.#kept?.(this.#router);
    if (this.#held !== undefined && this.#held.said !== this.#says()) this.#held.end.abort();
  }

  /** What it says as it asks. Its labels, and whether it is paused, are only what it heard: both are its router's to say. */
  #says(): string {
    const { connected, paused = false, lent = false } = this.#state;
    const heard = { labels: this.#heard, ...(connected ? { paused } : {}) };
    const standby = this.#asksStandby() ? { standby: this.#heardOf, lent } : {};
    const hosts = this.#hosting === undefined ? {} : { hosts: this.#hosting.said ?? null };
    return JSON.stringify({ about: this.#about(), ...this.#work.ask(), ...heard, ...standby, ...hosts });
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
      if (this.#state.why !== why) this.#say(`not connected to the router: ${why}`);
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

  /**
   * The first of the router's addresses that shows its certificate; when none does, one its networks say it is at now,
   * kept first among them. Throws, saying why, when there is none.
   */
  async #reach(addresses: readonly string[]): Promise<string> {
    const { signal } = this.#left;
    try {
      return (await reach(addresses, this.#fingerprint, { signal })).address;
    } catch (error) {
      const ports = [...new Set(addresses.map((address) => hostPort(address.slice("https://".length)).port))];
      const hinted = (await this.#find(keyHash(this.#router.key), ports)).map((at) => `https://${at}`);
      const found =
        hinted.length === 0 ? undefined : await reach(hinted, this.#fingerprint, { signal }).catch(() => undefined);
      if (found === undefined) throw error;
      this.#say(`found the router again at ${found.address}`);
      this.#router.addresses = [found.address, ...addresses.filter((one) => one !== found.address)].slice(
        0,
        MOST_ADDRESSES,
      );
      this.#kept?.(this.#router);
      return found.address;
    }
  }

  /** Takes the addresses the router says it has now, first, before those kept: whether that changed them. */
  #told(told: unknown): boolean {
    if (!Array.isArray(told) || told.length > MOST_ADDRESSES) return false;
    const fresh = told
      .filter((one): one is string => typeof one === "string" && isAddress(one))
      .map((one) => `https://${one}`);
    const { address, addresses = [address] } = this.#router;
    const next = [...new Set([...fresh, ...addresses])].slice(0, MOST_ADDRESSES);
    if (fresh.length === 0 || next.join() === addresses.join()) return false;
    this.#router.addresses = next;
    return true;
  }

  /** Takes the labels the router says this machine has: whether they changed. */
  #labelled(labels: unknown): boolean {
    this.#heard = labels;
    if (labelsProblem(labels) !== undefined) return false;
    const [before, now] = [this.#router.labels, labels as string[]];
    if (before?.join() === now.join()) return false;
    // None, heard for the first time, is nothing to say.
    if (before !== undefined || now.length > 0) this.#say(`the router says this machine has ${labelsText(now)} now`);
    this.#router.labels = now;
    return true;
  }

  /** Takes what the router says of its standby: whether that changed. Not said: it is as it was, unless none is asked any more. */
  #standsBy(said: unknown): boolean {
    const { standby: before } = this.#router;
    if (!this.#asksStandby()) {
      this.#heardOf = "";
      delete this.#router.standby;
    } else if (said !== undefined) {
      const told = parseTold(said);
      this.#heardOf = String(Object(said).id ?? "");
      if (told === undefined) delete this.#router.standby;
      else this.#router.standby = told;
    }
    return before?.id !== this.#router.standby?.id;
  }

  /** Its router says for whom this machine is to host a standby, by the hash of that one's key; or for nobody. */
  #hosts(said: unknown): void {
    const hash = Object(said).hash as unknown;
    if (said === null) this.#hosting?.wants(undefined);
    else if (typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash)) this.#hosting?.wants(hash, this.#router.key);
  }

  /** One ask: why it failed, or nothing. `wait`: it may be held until there is a job. */
  async #ask(wait: boolean): Promise<string | undefined> {
    const timeout = AbortSignal.timeout(HOLD_MS + 10_000);
    const held = { said: this.#says(), end: new AbortController() };
    const signal = AbortSignal.any([this.#left.signal, timeout, held.end.signal]);
    this.#held = held;
    try {
      const { address, addresses = [address] } = this.#router;
      if (!wait) this.#router.address = await this.#reach(addresses);
      const res = await ask(this.#router, "/next", { ...JSON.parse(held.said), wait }, signal, bearer(this.#router));
      if (res.status === 401) {
        // Nobody could tell it that its standby isn't wanted any more.
        this.#hosting?.wants(undefined);
        return "it doesn't know this machine any more (removed there?): join it again";
      }
      const {
        host,
        router,
        job,
        mayPush,
        paused,
        lent,
        standby,
        labels,
        name: its,
        addresses: told,
      } = (await res.json()) as {
        host?: unknown;
        name?: unknown;
        addresses?: unknown;
        router?: { name?: unknown; about?: unknown };
        job?: GivenJob;
        mayPush?: unknown;
        paused?: unknown;
        lent?: unknown;
        standby?: unknown;
        labels?: unknown;
      };
      const about = parseAbout(router?.about);
      if (!res.ok || typeof about === "string" || !MACHINE_NAME.test(String(router?.name))) {
        return "its answer isn't one this Towerline knows: are both the same version?";
      }
      const name = String(router?.name);
      if (!this.#state.connected) this.#say(`connected to the router ${name}, at ${this.#router.address}`);
      this.#hosts(host);
      const rests = paused === true;
      if (rests !== (this.#state.paused === true))
        this.#say(
          rests
            ? "the router gives this machine no new job: it is paused there"
            : "the router gives this machine jobs again",
        );
      this.#state = {
        ...{ connected: true, router: { name, about }, mayPush: mayPush === true, paused: rests, seenAt: Date.now() },
        lent: lent === true,
      };
      const renamed = typeof its === "string" && its !== this.#router.name && MACHINE_NAME.test(its);
      if (renamed) {
        this.#say(`the router calls this machine ${its} now`);
        this.#router.name = its;
      }
      const allowed = this.#router.mayPush !== (mayPush === true);
      this.#router.mayPush = mayPush === true;
      const labelled = this.#labelled(labels);
      const stands = this.#standsBy(standby);
      const isNew = rests !== (this.#router.paused === true);
      if (rests) this.#router.paused = true;
      else delete this.#router.paused;
      if (this.#told(told) || renamed || allowed || labelled || stands || isNew) this.#kept?.(this.#router);
      if (job !== undefined) this.#work.take(job);
      return undefined;
    } catch (error) {
      if (held.end.signal.aborted) return undefined;
      if (error instanceof Unreached) {
        return error.other === undefined
          ? error.message
          : `the machine at ${error.other} isn't it (its certificate is another): join it again if its machines were all removed`;
      }
      if (timeout.aborted) return "it doesn't answer";
      return reason(error as Error);
    } finally {
      this.#held = undefined;
    }
  }
}
