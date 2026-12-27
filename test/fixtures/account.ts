import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ExecOptions } from "../../src/system.ts";

/** Why a command of wrangler's fails: its message and code for programs, and what it writes beside. */
export interface Failure {
  message: string;
  code?: number;
  err?: string;
}

/**
 * A Cloudflare account, as `wrangler` and the API of its containers' snapshots show it, and GitHub's API for a token: what is
 * in each is the test's to say, and what was asked is kept.
 */
export class Account {
  version = "4.177.0";
  signedIn = true;
  accounts = [{ id: "a".repeat(32), name: "Acme" }];
  readonly workers = new Map<string, { secrets: Record<string, string>; files: Record<string, string> }>();
  /** The containers' applications, by what Cloudflare calls them. */
  readonly applications = new Map<string, string>();
  snapshots: { id: string; application_id: string }[] = [];
  /** What fails, by the first words of the command. */
  readonly failures = new Map<string, Failure>();
  readonly ran: string[] = [];
  /** The environment that each was given. */
  readonly envs: Record<string, string | undefined>[] = [];
  readonly asked: string[] = [];
  auth: Record<string, string> = { type: "oauth", token: "its-token" };
  /** What a request to one of the APIs is answered, before what is said here. */
  answers: (method: string, url: string, body: string) => Response | undefined = () => undefined;
  /** Hears each command before it is done. */
  before: (args: readonly string[], options: ExecOptions) => void | Promise<void> = () => {};

  readonly exec = async (command: readonly string[], options: ExecOptions = {}) => {
    const args = command.slice(1);
    this.ran.push(args.join(" "));
    this.envs.push({ ...options.env });
    await this.before(args, options);
    options.signal?.throwIfAborted();
    const failure = [...this.failures].find(([words]) => args.join(" ").startsWith(words))?.[1];
    const said = failure === undefined ? this.#does(args, options) : failure;
    if (typeof said === "string") return { code: 0, out: said, err: "" };
    const { message, code, err = `✘ [ERROR] ${message}\n` } = said;
    this.#writes(options, { type: "command-failed", version: 1, message, code });
    return { code: 1, out: "", err };
  };

  #writes({ env }: ExecOptions, line: Record<string, unknown>): void {
    const file = env?.WRANGLER_OUTPUT_FILE_PATH as string;
    require("node:fs").appendFileSync(file, `{"type":"wrangler-session"}\nno JSON\n${JSON.stringify(line)}\n`);
  }

  #does(args: readonly string[], options: ExecOptions): string | Failure {
    const named = args[args.indexOf("--name") + 1] as string;
    const missing = { message: `Worker "${named}" not found.\n\nIf this is a new Worker, …` };
    switch (args.slice(0, 2).join(" ")) {
      case "--version":
        return ` ⛅️ wrangler ${this.version}\n`;
      case "whoami --json":
        return JSON.stringify(this.signedIn ? { loggedIn: true, accounts: this.accounts } : { loggedIn: false });
      case "deploy --config": {
        const read = (path: string) => {
          const file = join(options.cwd as string, path);
          if ((statSync(file).mode & 0o777) !== 0o600) throw new Error(`others may read ${path}`);
          return readFileSync(file, "utf8");
        };
        const config = JSON.parse(read("wrangler.json"));
        const main = [
          config.main,
          ...["cloudflare/host", "githubtoken", "starter", "starterapi"].map((name) => `src/${name}.ts`),
        ];
        const files = Object.fromEntries(["wrangler.json", ...main].map((path) => [path, read(path)]));
        const secrets = { ...this.workers.get(config.name)?.secrets, ...JSON.parse(read("secrets.json")) };
        this.workers.set(config.name, { secrets, files });
        const [container] = config.containers;
        if (![...this.applications.values()].includes(container.name))
          this.applications.set(`app-${this.applications.size}`, container.name);
        const targets = [`https://${config.name}.acme.workers.dev`];
        this.#writes(options, { type: "deploy", version: 1, targets });
        return "Deployed\n";
      }
      case "secret list": {
        const its = this.workers.get(named);
        const each = Object.keys(its?.secrets ?? {}).map((name) => ({ name, type: "secret_text" }));
        return its === undefined ? missing : JSON.stringify(each);
      }
      case "containers list":
        return JSON.stringify([...this.applications].map(([id, name]) => ({ id, name, state: "ready" })));
      case "auth token":
        return JSON.stringify(this.auth);
      case `delete --name`:
        if (this.workers.delete(named)) return "Successfully deleted\n";
        return {
          ...{ message: "A request to the Cloudflare API (/accounts/a/workers) failed.", code: 10007 },
          err: "✘ [ERROR] A request to the Cloudflare API (/accounts/a/workers) failed.\n\n  This Worker does not exist on your account. [code: 10007]\n\n",
        };
      case `secret delete`:
        delete this.workers.get(named)?.secrets[args[2] as string];
        return "";
      case `containers delete`:
        return this.applications.delete(args[2] as string) ? "" : { message: "There is none" };
    }
    throw new Error(`wrangler doesn't know: ${args.join(" ")}`);
  }

  readonly fetch = (async (input: string, init: RequestInit = {}) => {
    const { method = "GET" } = init;
    const url = new URL(input);
    this.asked.push(`${method} ${url.hostname}${url.pathname}${url.search}`);
    const answer = this.answers(method, input, String(init.body ?? ""));
    if (answer !== undefined) return answer;
    if (url.hostname === "api.cloudflare.com") {
      const [id] = url.pathname.split("/snapshots/").slice(1);
      if (method === "GET") return Response.json({ success: true, result: this.snapshots });
      const left = this.snapshots.filter((one) => one.id !== id);
      const status = left.length < this.snapshots.length ? 200 : 404;
      this.snapshots = left;
      return Response.json({ success: status === 200, result: null }, { status });
    }
    if (url.pathname === "/rate_limit") return Response.json({});
    if (url.pathname.endsWith("/branches")) return Response.json([]);
    if (method === "POST") return Response.json({ message: "No commit found for SHA: 0" }, { status: 422 });
    return Response.json({ permissions: { push: true } });
  }) as unknown as typeof fetch;
}
