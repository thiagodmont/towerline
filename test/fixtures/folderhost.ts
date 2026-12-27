import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Tried } from "../../src/githubtoken.ts";
import { type Host, Starter } from "../../src/starter.ts";
import { starterApi } from "../../src/starterapi.ts";

/** A container, as a host that is this computer has it: a folder with an agent. */
export interface Container {
  /** `towerline` with these arguments in it: what it wrote. */
  run(args: readonly string[], input: string, ms: number): Promise<string>;
  serve(): Promise<void>;
  /** It is gone, at once, whatever it did. */
  end(): Promise<void>;
}

export interface FolderHostOptions {
  /** Where what must outlive a container is kept: a file for each text. */
  folder: string;
  /** Of the router's key (`hashOf`). */
  hash: string;
  /** Makes an empty container with this version of Towerline. */
  make: (version: string) => Promise<Container>;
  now?: () => number;
  /** How many of its milliseconds one of the computer's is. */
  pace?: number;
}

/** A host on this computer: what a cloud's does for the starter, done with files, a timer and a server for the router. */
export class FolderHost implements Host {
  readonly sent = "s1";
  readonly #o: FolderHostOptions;
  readonly starter: Starter;
  /** The address that the router says that it is there to. */
  readonly address: string;
  container: Container | undefined;
  /** Whether what the router asks gets here. */
  hears = true;
  readonly #server: ReturnType<typeof Bun.serve>;
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** The steps, one after the other. */
  #steps: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(options: FolderHostOptions) {
    this.#o = options;
    mkdirSync(options.folder, { recursive: true, mode: 0o700 });
    this.starter = new Starter(this);
    const api = starterApi(this.starter, options.hash);
    this.#server = Bun.serve({
      ...{ hostname: "127.0.0.1", port: 0 },
      fetch: (request) => (this.hears ? api(request) : new Response("no one is there\n", { status: 503 })),
    });
    this.address = `http://127.0.0.1:${this.#server.port}`;
  }

  now(): number {
    return (this.#o.now ?? Date.now)();
  }

  async wake(at: number): Promise<void> {
    clearTimeout(this.#timer);
    if (this.#closed) return;
    const step = () => {
      this.#steps = this.#steps.then(() => (this.#closed ? undefined : this.starter.tick()));
    };
    this.#timer = setTimeout(step, Math.max(0, at - this.now()) / (this.#o.pace ?? 1));
  }

  async read(name: string): Promise<string | undefined> {
    try {
      return readFileSync(join(this.#o.folder, name), "utf8");
    } catch {
      return undefined;
    }
  }

  async write(name: string, text: string): Promise<void> {
    const next = join(this.#o.folder, `.${crypto.randomUUID()}`);
    writeFileSync(next, text, { mode: 0o600 });
    renameSync(next, join(this.#o.folder, name));
  }

  async removeBut(names: readonly string[]): Promise<void> {
    for (const name of readdirSync(this.#o.folder))
      if (!names.includes(name)) rmSync(join(this.#o.folder, name), { force: true });
  }

  async stop(): Promise<void> {
    const { container } = this;
    this.container = undefined;
    await container?.end();
  }

  /** What it makes takes no time. */
  async prepare(): Promise<void> {}

  /** What its keys are good for. */
  keys: Tried = { lacks: {} };

  async tries(): Promise<Tried> {
    return this.keys;
  }

  async start(version: string): Promise<void> {
    this.container = await this.#o.make(version);
  }

  async run(args: readonly string[], input: string, ms: number): Promise<string> {
    if (this.container === undefined) throw new Error("there is no container");
    return this.container.run(args, input, ms);
  }

  async serve(): Promise<void> {
    await this.container?.serve();
  }

  async close(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#timer);
    await this.#server.stop(true);
    await this.#steps;
    await this.stop();
  }
}
