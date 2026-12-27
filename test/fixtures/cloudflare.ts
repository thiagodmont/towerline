import { Database } from "bun:sqlite";
import type { Container, Ended, State } from "../../src/cloudflare/host.ts";

/** How a program fails. */
interface Failed {
  code: number;
  err: string;
}

/** What a program does in a container of `Cloudflare`: what it writes, or how it fails. */
export type Program = (
  command: string[],
  its: { input: string; env: Record<string, string>; signal: AbortSignal },
) => string | Failed | Promise<string | Failed>;

type Started = Parameters<Container["start"]>[0];

/** What Cloudflare gives a Durable Object, as strict as its documentation says: a database, an alarm and a container. */
export class Cloudflare {
  readonly state: State & { container: Container };
  readonly db = new Database(":memory:");
  /** When the alarm rings. */
  alarm: number | undefined;
  /** What was done with the container, in order. */
  readonly did: string[] = [];
  /** What the container that is there, or was last, was started with. */
  started: Started | undefined;
  /** The snapshots there are: each has the command that was run last in the container it is of. */
  readonly snapshots = new Map<string, string>();
  idle: number | undefined;
  /** What its programs do: nothing, and well. */
  program: Program = () => "";
  /** How many commands a container refuses as it starts. */
  slow = 0;
  /** How many times what was written was waited for. */
  synced = 0;
  running = false;
  #last = "";

  constructor() {
    const { db } = this;
    const its = this;
    this.state = {
      storage: {
        sql: {
          exec: (query, ...values) => {
            for (const value of values)
              if (ArrayBuffer.isView(value) || value === undefined) throw new Error("it takes an ArrayBuffer");
            const given = values.map((value) => (value instanceof ArrayBuffer ? new Uint8Array(value) : value));
            const rows = db.query(query).all(...(given as string[])) as Record<string, unknown>[];
            const theirs = (value: unknown) => (value instanceof Uint8Array ? value.slice().buffer : value);
            return {
              toArray: () => rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, theirs(v)]))),
            };
          },
        },
        transactionSync: (work) => db.transaction(work)(),
        sync: async () => void this.synced++,
        setAlarm: async (at) => void (this.alarm = at),
        deleteAlarm: async () => void (this.alarm = undefined),
      },
      container: {
        get running() {
          return its.running;
        },
        start: (options) => this.#start(options),
        exec: async (command, options) => {
          if (!this.running) throw new Error("the container isn't running");
          if (this.slow > 0) {
            this.slow--;
            throw new Error("the container isn't ready");
          }
          const input = options.stdin === undefined ? "" : await new Response(options.stdin).text();
          this.#last = command.join(" ");
          return { output: () => this.#ended(command, { input, env: options.env, signal: options.signal }) };
        },
        destroy: async () => {
          this.did.push("destroy");
          this.running = false;
        },
        setInactivityTimeout: async (ms) => void (this.idle = ms),
        snapshotContainer: async ({ name }) => {
          const id = `${name}-${this.snapshots.size}`;
          this.snapshots.set(id, this.#last);
          this.did.push(`snapshot ${id}`);
          return { id };
        },
      },
    };
  }

  #start(options: Started): void {
    if (this.running) throw new Error("the container is running already");
    this.started = options;
    this.did.push(`start ${options.image ?? options.containerSnapshot?.id} ${options.instance}`);
    // Nothing says of a snapshot that it is gone: the container isn't there, that is all.
    this.running = options.image !== undefined || this.snapshots.has(options.containerSnapshot?.id ?? "");
  }

  async #ended(command: string[], its: Parameters<Program>[1]): Promise<Ended> {
    const said = await this.program(command, its);
    const bytes = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;
    return typeof said === "string"
      ? { exitCode: 0, stdout: bytes(said), stderr: bytes("") }
      : { exitCode: said.code, stdout: bytes(""), stderr: bytes(said.err) };
  }
}
