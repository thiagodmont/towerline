import { networkInterfaces } from "node:os";
import { type Certificate, keptCertificate } from "./certificate.ts";
import { Link, lineOf, readRouter } from "./link.ts";
import { type About, Machines, type MachinesView, viewOf } from "./machines.ts";
import type { Paths } from "./paths.ts";
import { roleOf } from "./role.ts";
import { type RunnersServer, serveRunners } from "./runners.ts";

/** How this machine is with the others, as the agent says it (`AgentInfo`): only what its settings ask for. */
export interface NetworkStatus {
  /** Where it listens for runners; `why`: it can't now. */
  listen?: { address: string; why?: string } | undefined;
  /** The router it runs jobs for. */
  router?: { address: string; connected: boolean; name?: string; why?: string } | undefined;
}

/** The settings it follows (`config.json`). */
export interface NetworkConfig {
  listen?: string;
  router?: string;
}

/** The port of an address that says none. */
export const DEFAULT_PORT = 7433;

/** This machine's first address on a network, for a line other machines can reach it by. */
export function ownAddress(interfaces = networkInterfaces()): string | undefined {
  return Object.values(interfaces)
    .flat()
    .find((i) => i !== undefined && i.family === "IPv4" && !i.internal)?.address;
}

/** A setting's host and port: "0.0.0.0:7433", "[::1]:7433". */
export function hostPort(address: string): { host: string; port: number } {
  const at = address.lastIndexOf(":");
  return { host: address.slice(0, at), port: Number(address.slice(at + 1)) };
}

/**
 * This machine among others (docs/PLAN.md › Router and runner): as a router it listens for its runners, as a runner it
 * keeps a connection to its router. It follows the settings as they change; an address it can't listen on now is tried
 * again, and the agent serves everything else meanwhile.
 */
export class Network {
  readonly #p: Paths;
  readonly #name: string;
  readonly #about: () => About;
  readonly #say: (line: string) => void;
  readonly #options: { holdMs?: number; retryMs?: number; listenAgainMs: number };
  #config: NetworkConfig = {};
  #machines: Machines | undefined;
  #certificate: Certificate | undefined;
  #server: RunnersServer | undefined;
  #listenWhy: string | undefined;
  #again: ReturnType<typeof setTimeout> | undefined;
  #link: Link | undefined;

  constructor(options: {
    paths: Paths;
    name: string;
    about: () => About;
    say: (line: string) => void;
    holdMs?: number;
    retryMs?: number;
    listenAgainMs?: number;
  }) {
    const { paths, name, about, say, listenAgainMs = 30_000, ...rest } = options;
    this.#p = paths;
    this.#name = name;
    this.#about = about;
    this.#say = say;
    this.#options = { ...rest, listenAgainMs };
  }

  /** Follows these settings from now. `again`: the router's file changed, though its address may not have. */
  async follow({ listen, router }: NetworkConfig, again = false): Promise<void> {
    const before = this.#config;
    this.#config = { ...(listen === undefined ? {} : { listen }), ...(router === undefined ? {} : { router }) };
    if (before.listen !== listen) {
      await this.#unlisten();
      if (listen !== undefined) this.#listen(listen);
    }
    if (before.router !== router || again) {
      const link = this.#link;
      this.#link = undefined;
      await link?.stop();
      const kept = readRouter(this.#p.router);
      if (router !== undefined && kept?.address === router) {
        const { retryMs } = this.#options;
        this.#link = new Link({
          router: kept,
          about: this.#about,
          say: this.#say,
          ...(retryMs === undefined ? {} : { retryMs }),
        });
      }
    }
  }

  #listen(address: string): void {
    const { host, port } = hostPort(address);
    try {
      this.#machines ??= new Machines(this.#p.machines);
      this.#certificate ??= keptCertificate(this.#p.certificate);
      const { holdMs } = this.#options;
      this.#server = serveRunners({
        hostname: host.replace(/^\[|\]$/g, ""),
        port,
        certificate: this.#certificate,
        machines: this.#machines,
        router: () => ({ name: this.#name, about: this.#about() }),
        ...(holdMs === undefined ? {} : { holdMs }),
      });
      this.#listenWhy = undefined;
      this.#say(`listening on ${address} for other machines`);
    } catch (error) {
      const why = (error as Error).message;
      if (this.#listenWhy !== why) this.#say(`can't listen on ${address} for other machines: ${why}; trying again`);
      this.#listenWhy = why;
      this.#again = setTimeout(() => this.#listen(address), this.#options.listenAgainMs);
      this.#again.unref?.();
    }
  }

  async #unlisten(): Promise<void> {
    clearTimeout(this.#again);
    const server = this.#server;
    this.#server = undefined;
    this.#listenWhy = undefined;
    await server?.stop();
  }

  status(): NetworkStatus {
    const { listen, router } = this.#config;
    const link = this.#link?.state;
    return {
      ...(listen === undefined
        ? {}
        : { listen: { address: listen, ...(this.#listenWhy === undefined ? {} : { why: this.#listenWhy }) } }),
      ...(router === undefined
        ? {}
        : {
            router: {
              address: router,
              connected: link?.connected === true,
              ...(link?.router === undefined ? {} : { name: link.router.name }),
              ...(link === undefined
                ? { why: "this machine has no key for it: join it with the line `towerline machines add` prints there" }
                : link.why === undefined
                  ? {}
                  : { why: link.why }),
            },
          }),
    };
  }

  /** Every machine it knows: the router first. A runner knows its router and itself. */
  view(): MachinesView {
    const { router } = this.#config;
    const about = this.#about();
    const here = viewOf(
      this.#config.router === undefined ? this.#name : (readRouter(this.#p.router)?.name ?? this.#name),
      roleOf(about.slots, router),
      { here: true, connected: true, seenAt: null },
      about,
    );
    if (router === undefined) {
      // Those it knows are listed even while it listens nowhere.
      this.#machines ??= new Machines(this.#p.machines);
      return { schema: 1, machines: [here, ...this.#machines.views()] };
    }
    const link = this.#link?.state;
    const said = link?.router;
    const its = viewOf(
      said?.name ?? router,
      { router: true, runner: said === undefined || said.about.slots > 0 },
      { connected: link?.connected === true, seenAt: link?.seenAt ?? null },
      said?.about ?? null,
    );
    return { schema: 1, machines: [its, here] };
  }

  /** A line for another machine to join this one with, as `name`. */
  add(name: string): { line: string; until: number } {
    const { listen, router } = this.#config;
    if (router !== undefined) throw new Error(`this machine runs jobs for ${router}: add the other one there`);
    if (listen === undefined) {
      throw new Error(
        `this machine doesn't listen for others yet: \`towerline config set listen ${ownAddress() ?? "192.168.1.10"}:${DEFAULT_PORT}\` first`,
      );
    }
    if (this.#server === undefined || this.#certificate === undefined || this.#machines === undefined) {
      throw new Error(`can't listen on ${listen} now: ${this.#listenWhy}`);
    }
    if (name.toLowerCase() === this.#name.toLowerCase()) throw new Error(`\`${name}\` is this machine's own name`);
    const { code, until } = this.#machines.code(name);
    const { host, port } = hostPort(listen);
    // Every network's address is no address to reach it by: one of this machine's own is.
    const reach = host === "0.0.0.0" || host === "[::]" ? (ownAddress() ?? host) : host;
    return { line: lineOf(`https://${reach}:${port}`, this.#certificate.fingerprint, code), until };
  }

  /** Forgets a machine: its key opens nothing more. */
  remove(name: string): boolean {
    this.#machines ??= new Machines(this.#p.machines);
    return this.#machines.remove(name);
  }

  async stop(): Promise<void> {
    await Promise.all([this.#unlisten(), this.#link?.stop()]);
  }
}

/** How this machine is with the others, a line each. */
export function networkText({ listen, router }: NetworkStatus): string[] {
  return [
    ...(listen === undefined
      ? []
      : [
          listen.why === undefined
            ? `listening on ${listen.address} for other machines`
            : `can't listen on ${listen.address} now: ${listen.why}`,
        ]),
    ...(router === undefined
      ? []
      : [
          router.connected
            ? `connected to the router ${router.name}, at ${router.address}`
            : `not connected to the router at ${router.address}: ${router.why}`,
        ]),
  ];
}
