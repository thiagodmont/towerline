import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isGone, ownAddresses } from "./address.ts";
import { type Certificate, keptCertificate, TLS_1_3, writeSecret } from "./certificate.ts";
import { MOST_ADDRESSES } from "./code.ts";
import { DEFAULT_PORT } from "./config.ts";
import { ownKept } from "./logs.ts";
import { MachineHost, type MachineHostOptions, type SignIns } from "./machinehost.ts";
import { endPrograms } from "./programs.ts";
import { Starter } from "./starter.ts";
import { MOST_BEAT, starterApi } from "./starterapi.ts";
import { type Strangers, sourceOf } from "./strangers.ts";

/*
 * What a machine does that hosts its router's standby (docs/plan/machine-host.md › What the machine that hosts it has): it listens
 * for that router and its machines, and has a starter start and end the standby here. For as long as that router wants it, and
 * also while that one is away: so it is kept in a folder of its own.
 */

/** How often its addresses are looked at, and one that couldn't be listened at is tried again. */
const ADDRESSES_MS = 30_000;

/** A machine's ask is held for a while, and a connection that never says anything is let go. */
const IDLE_S = 75;

/** What a machine says of the standby that it hosts, to its router. */
export interface Hosts {
  /** The hash of that router's key (`hashOf`): for whom it is. */
  hash: string;
  /** Where its starter is, `https://…`: none yet, when `why` says so. */
  addresses: string[];
  /** The certificate that it shows there (PEM). */
  cert: string;
  /** Why it can't, or not at each of its addresses. */
  why?: string;
  /** Which keys of Celesto's its standby has had (`hashOfKey`), if any: what computers that one asked for. */
  celesto?: readonly string[];
}

/** Those keys, as they are said or kept; nothing with none that is one. */
export function celestoKeys(value: unknown): { celesto?: readonly string[] } {
  const all = Array.isArray(value) ? value : [];
  const celesto = all.filter((one): one is string => typeof one === "string" && /^[0-9a-f]{12}$/.test(one));
  return celesto.length === 0 ? {} : { celesto };
}

/** What is kept of it: for whom, and which hosting this is. */
interface Kept {
  schema: 1;
  hash: string;
  /** The hash of the key that this machine has at that router: with another, it left that one, and can't be told so by it. */
  by: string;
  sent: string;
  /** Each that a standby there may have asked with, until this hosting is over: its router may not have heard of one yet. */
  celesto?: readonly string[];
}

export interface HostingOptions
  extends Pick<MachineHostOptions, "version" | "self" | "say" | "now" | "pace" | "api" | "env"> {
  /** Where all of it is: made as it begins, and gone once it is over. */
  folder: string;
  signIns: () => Promise<SignIns>;
  strangers: Pick<Strangers, "refused">;
  /** Hears that `said` is another now. */
  changed?: () => void;
  port?: number;
  addresses?: () => Promise<string[]>;
  /** Whether it hasn't one of those any more. */
  gone?: (host: string) => boolean;
  addressesMs?: number;
}

const files = (folder: string) => ({
  kept: join(folder, "hosting.json"),
  certificate: join(folder, "certificate.pem"),
});

/**
 * For whom this folder hosts, or nothing when there is none. Throws when it can't be read: what a standby did may be there, and
 * nowhere else yet.
 */
function readKept(folder: string): Kept | undefined {
  const file = files(folder).kept;
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return undefined;
    throw error;
  }
  let said: unknown;
  try {
    said = JSON.parse(text);
  } catch {
    // Said below.
  }
  const { schema, hash, by, sent, celesto } = Object(said) as Partial<Kept>;
  if (schema !== 1 || ![hash, by].every((one) => /^[0-9a-f]{64}$/.test(String(one))) || typeof sent !== "string")
    throw new Error(
      `\`${file}\` doesn't say for whom: a standby may have left work in that folder, so it isn't deleted`,
    );
  return { schema, hash: hash as string, by: by as string, sent, ...celestoKeys(celesto) };
}

/** On the disk by then: a standby has what it says next, and without this file nobody hosts from that folder. */
const keep = (folder: string, kept: Kept) => writeSecret(files(folder).kept, `${JSON.stringify(kept)}\n`, true);

const hashOf = (key: string) => createHash("sha256").update(key).digest("hex");

/** Those of `all` that are told, of which there may be only so many: the ones that it has `now` first. */
export const toldFirst = (now: readonly string[], all: readonly string[]): string[] =>
  [...new Set([...now.filter((at) => all.includes(at)), ...all])].slice(0, MOST_ADDRESSES);

/** One hosting, for one router: it begins at once. */
class Its {
  readonly #o: HostingOptions;
  #kept: Kept;
  readonly #certificate: Certificate;
  readonly #host: MachineHost;
  readonly #api: (request: Request) => Promise<Response>;
  /** Those that it listens at, by their address, and why it can't at others. */
  readonly #servers = new Map<string, ReturnType<typeof Bun.serve>>();
  readonly #cant = new Map<string, string>();
  /** Those that this machine was last said to have: told first, as there may be more of them in time than are told. */
  #now: string[] = [];
  #looks: ReturnType<typeof setInterval> | undefined;
  #looking: Promise<void> | undefined;
  /** What was said last, in JSON: another is news. */
  #said = "";
  #closed = false;

  constructor(options: HostingOptions, kept: Kept) {
    const { hash, sent } = kept;
    this.#o = options;
    this.#kept = kept;
    this.#certificate = keptCertificate(files(options.folder).certificate);
    const signIns = async () => {
      const its = await options.signIns();
      const { celesto = [] } = this.#kept;
      if (its.celesto !== undefined && !celesto.includes(its.celesto)) {
        const now = { ...this.#kept, celesto: [...celesto, its.celesto] };
        // Before a standby has that key.
        if (!this.#closed) keep(options.folder, now);
        this.#kept = now;
      }
      this.#tells();
      return its;
    };
    this.#host = new MachineHost({ ...options, signIns, sent, step: () => starter.tick() });
    const starter = new Starter(this.#host);
    this.#api = starterApi(starter, hash);
    this.#looks = setInterval(() => this.#look(), options.addressesMs ?? ADDRESSES_MS);
    this.#looks.unref?.();
    this.#look();
    // Known before a standby is there: what it asks for is given back to a router that heard of it.
    void signIns().catch(() => {});
    // What it was about to do as this machine's agent ended, or this machine did.
    void this.#host.wake(this.#host.now());
  }

  get said(): Hosts {
    const all = [...this.#servers.keys()];
    const addresses = toldFirst(this.#now, all);
    const why = [...new Set(this.#cant.values())].join("; ");
    const { cert } = this.#certificate;
    const { hash, celesto } = this.#kept;
    return { hash, addresses, cert, ...celestoKeys(celesto), ...(why === "" ? {} : { why }) };
  }

  /** Has its router hear what it says now, once that is something else. */
  #tells(): void {
    const said = JSON.stringify(this.said);
    if (this.#closed || said === this.#said) return;
    this.#said = said;
    this.#o.changed?.();
  }

  /** Listens at each address that this machine has now, and at none that it had. */
  #look(): void {
    this.#looking ??= this.#listens()
      .catch((error) => void this.#cant.set("", (error as Error).message))
      .finally(() => {
        this.#looking = undefined;
        this.#tells();
      });
  }

  async #listens(): Promise<void> {
    const { port = DEFAULT_PORT, addresses = ownAddresses, gone = isGone, say } = this.#o;
    const now = await addresses();
    if (this.#closed) return;
    const placeOf = (host: string) => new URL(`https://${host}:${port}`).origin;
    this.#now = now.map(placeOf);
    for (const [at, server] of this.#servers) {
      if (!gone(new URL(at).hostname)) continue;
      this.#servers.delete(at);
      void server.stop(true);
    }
    this.#cant.clear();
    if (now.length === 0) this.#cant.set("", "it is on no network now");
    for (const host of now) {
      const at = placeOf(host);
      if (this.#servers.has(at)) continue;
      try {
        this.#servers.set(at, this.#serves(host, port));
        say(`listening on ${host}:${port} for the router whose standby this machine hosts`);
      } catch (error) {
        const inUse = (error as { code?: unknown }).code === "EADDRINUSE";
        this.#cant.set(at, inUse ? `another program has port ${port} there` : (error as Error).message);
      }
    }
  }

  #serves(hostname: string, port: number): ReturnType<typeof Bun.serve> {
    const { cert, key } = this.#certificate;
    const { strangers } = this.#o;
    return Bun.serve({
      ...{ hostname, port, tls: { cert, key, ...TLS_1_3 }, maxRequestBodySize: MOST_BEAT, idleTimeout: IDLE_S },
      fetch: async (request, server) => {
        const answer = await this.#api(request);
        if (answer.status !== 404) return answer;
        // One that isn't its router nor one of that one's machines: what it was still sending isn't read.
        const from = server.requestIP(request)?.address ?? "an unknown address";
        strangers.refused(sourceOf(from), "it has no key of the standby's that this machine hosts");
        return new Response(answer.body, { status: 404, headers: { connection: "close" } });
      },
      error: () => new Response("the standby's starter failed\n", { status: 500 }),
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    clearInterval(this.#looks);
    await this.#looking;
    await Promise.all([...this.#servers.values()].map((server) => server.stop(true)));
    await this.#host.close();
  }
}

/** The standby that this machine hosts for its router: none, until that one wants it. */
export class Hosting {
  readonly #o: HostingOptions;
  #its: Its | undefined;
  /** For whom, as its router said last. */
  #hash: string | undefined;
  /** This machine's key there, as `Kept` has it. */
  #by = "";
  /** Why it can't begin, or end. */
  #why: string | undefined;
  /** Whether it is being tried now, though why it couldn't is still said. */
  #tries = false;
  /** What is done about it, one after the other. */
  #doing: Promise<void>;

  constructor(options: HostingOptions) {
    this.#o = options;
    let kept: Kept | undefined;
    try {
      kept = readKept(options.folder);
    } catch (error) {
      // Its router hears it with the first ask.
      this.#why = (error as Error).message;
      options.say(`can't host its router's standby: ${this.#why}`);
    }
    [this.#hash, this.#by] = [kept?.hash, kept?.by ?? ""];
    // What this machine's agent left as it was ended, with no time for more: nothing, where there is no such folder.
    this.#doing = (existsSync(options.folder) ? endPrograms(join(options.folder, "home")) : Promise.resolve())
      .then(() => {
        if (kept !== undefined) this.#begins(kept);
        // For nobody, as it was being made or deleted: what can't be read is another thing.
        else if (this.#why === undefined && this.#hash === undefined)
          rmSync(options.folder, { recursive: true, force: true });
      })
      .catch((error) => this.#cant(error));
  }

  /** What its router hears of it: nothing, while it wants none. */
  get said(): Hosts | undefined {
    if (this.#hash === undefined) return undefined;
    return this.#its?.said ?? { hash: this.#hash, addresses: [], cert: "", why: this.#why ?? "it is just beginning" };
  }

  get hash(): string | undefined {
    return this.#hash;
  }

  /** Whether the router that it hosts for knows this machine by this key; nothing while it hosts for none. */
  isBy(key: string): boolean | undefined {
    return this.#hash === undefined ? undefined : this.#by === hashOf(key);
  }

  /**
   * Its router wants it to host its standby, by the hash of its key, and knows this machine by `key`; or no more. Nothing, when that
   * is so already.
   */
  wants(hash: string, key: string): void;
  wants(hash: undefined): void;
  wants(hash: string | undefined, key = ""): void {
    // Asked for again as it is tried, nothing more is done.
    if (hash === this.#hash && (this.#its !== undefined || this.#why === undefined || this.#tries)) return;
    // Why another one's couldn't begin is nothing of this one's.
    const isOther = hash !== this.#hash;
    if (isOther) this.#why = undefined;
    const by = hash === undefined ? "" : hashOf(key);
    [this.#hash, this.#by] = [hash, by];
    this.#tries = true;
    this.#doing = this.#doing
      .then(() => this.#changes(hash, by))
      .catch((error) => {
        if (hash === this.#hash) this.#cant(error);
      });
    // Whether this machine asks that standby for jobs goes with it.
    if (isOther) this.#o.changed?.();
  }

  async #changes(hash: string | undefined, by: string): Promise<void> {
    // Another is to be tried after this one.
    if (hash !== this.#hash) return;
    await this.#ends();
    const { folder } = this.#o;
    // Wanted no more, all of it goes, whatever it says.
    const before = hash === undefined ? undefined : readKept(folder);
    await endPrograms(join(folder, "home"));
    // What a standby did for this one, and couldn't be gone on with before, is all here still.
    if (before !== undefined && before.hash === hash) return this.#begins(before);
    rmSync(folder, { recursive: true, force: true });
    if (hash === undefined) {
      [this.#why, this.#tries] = [undefined, false];
      return;
    }
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const kept: Kept = { schema: 1, hash, by, sent: crypto.randomUUID() };
    keep(folder, kept);
    this.#begins(kept);
  }

  #begins(kept: Kept): void {
    ownKept(this.#o.folder);
    this.#its = new Its(this.#o, kept);
    [this.#why, this.#tries] = [undefined, false];
  }

  async #ends(): Promise<void> {
    const its = this.#its;
    this.#its = undefined;
    await its?.close();
  }

  #cant(error: unknown): void {
    const why = (error as Error).message;
    this.#tries = false;
    if (this.#why === why) return;
    this.#why = why;
    this.#o.say(`can't host its router's standby: ${why}`);
    this.#o.changed?.();
  }

  /** This machine's agent stops: the standby ends with it, and goes on with the next from what is kept. */
  async stop(): Promise<void> {
    await this.#doing;
    await this.#ends();
  }
}
