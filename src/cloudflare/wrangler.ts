import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { morePath } from "../exec.ts";
import { isObject } from "../standby.ts";
import type { System } from "../system.ts";

/*
 * Cloudflare's own command line, signed in by its user (docs/plan/cloudflare.md › Setting it up): all that Towerline does in
 * their account goes through it, but for a container's snapshots, which it has no command for.
 */

/** The first whose Workers have containers that they start from a snapshot. */
const OLDEST = [4, 177, 0];

/** How long a command may take: a deploy waits for Cloudflare. */
const RUN_MS = 3 * 60_000;

/** What it is given of the environment: what it signs in with and finds its way by. Its user's other keys aren't its. */
const ITS_ENV = [
  ...["HOME", "USER", "LOGNAME", "LANG", "TMPDIR", "XDG_CONFIG_HOME", "NODE_EXTRA_CA_CERTS"],
  ...["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"],
  ...["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_KEY", "CLOUDFLARE_EMAIL"],
];

const API = "https://api.cloudflare.com/client/v4";

/** What `mkdtempSync` calls a folder of its own, and how old one is that whoever made it left: none works for that long. */
const OWN = /^cloudflare-[A-Za-z0-9]{6}$/;
const LEFT_MS = 3600_000;

/** The folders of these in `dir`. */
export const foldersIn = (dir: string): string[] => readdirSync(dir).filter((one) => OWN.test(one));

/** Deletes those that one which was killed left in `dir`: the keys that it was sending may be in them. */
export function removeLeft(dir: string, olderMs = LEFT_MS): void {
  for (const name of foldersIn(dir)) {
    const its = statSync(join(dir, name), { throwIfNoEntry: false });
    if (its !== undefined && Date.now() - its.mtimeMs >= olderMs)
      rmSync(join(dir, name), { recursive: true, force: true });
  }
}

/** An account of its user's. */
export interface Account {
  id: string;
  name: string;
}

export interface WranglerOptions {
  sys: Pick<System, "env" | "exec">;
  /** The folder its own is made in, and removed from. */
  dir: string;
  /** Stops what it runs. */
  signal: AbortSignal;
  fetcher?: typeof fetch;
  /** Where programs are looked for, when that isn't `PATH` and the usual folders. */
  path?: string;
}

/** It can't be used as it is on this machine: what a person has to do first. */
export class Unready extends Error {
  constructor(
    readonly needs: "install" | "update" | "login",
    why: string,
  ) {
    super(why);
  }
}

export class Wrangler {
  readonly #o: WranglerOptions;
  /** A folder of its own: what it is sent from, with the keys, and what it writes. Nobody else reads it, and it is removed. */
  readonly #folder: string;
  readonly #path: string;
  /** Whose account it works in, once that is known. */
  account: string | undefined;

  constructor(options: WranglerOptions) {
    this.#o = options;
    this.#path = options.path ?? morePath(options.sys.env.PATH);
    removeLeft(options.dir);
    this.#folder = mkdtempSync(join(options.dir, "cloudflare-"));
  }

  /** Leaves nothing behind. */
  close(): void {
    rmSync(this.#folder, { recursive: true, force: true });
  }

  /** The accounts its user is signed in to. Throws when it can't be used, saying what to do. */
  async accounts(): Promise<Account[]> {
    const version = /(\d+)\.(\d+)\.(\d+)/.exec((await this.#run(["--version"])).out);
    const its = version?.slice(1, 4).map(Number) ?? [];
    const older = its.findIndex((n, i) => n !== OLDEST[i]);
    if (version === null || (older >= 0 && (its[older] as number) < (OLDEST[older] as number)))
      throw new Unready(
        "update",
        `wrangler ${version?.[0] ?? ""} is too old: \`npm install --global wrangler@latest\` (${OLDEST.join(".")} or later)`,
      );
    const said = await this.#run(["whoami", "--json"], true);
    const who = jsonOf(said.out);
    if (!isObject(who) || who.loggedIn !== true)
      throw new Unready("login", "wrangler isn't signed in to Cloudflare: run `wrangler login`, then this again");
    const accounts = Array.isArray(who.accounts) ? who.accounts : [];
    return accounts.flatMap(({ id, name }) => (isId(id) ? [{ id, name: String(name) }] : []));
  }

  /** Deploys what `files` are, with these secrets: at which address it is then. The secrets it has already stay. */
  async deploy(files: Readonly<Record<string, string>>, secrets: Readonly<Record<string, string>>): Promise<string> {
    // As JSON: of the other form it takes, a value of the environment goes before the file's.
    const all = { ...files, "secrets.json": JSON.stringify(secrets) };
    for (const [path, text] of Object.entries(all)) {
      mkdirSync(dirname(join(this.#folder, path)), { recursive: true });
      writeFileSync(join(this.#folder, path), text, { mode: 0o600 });
    }
    try {
      const { said } = await this.#run(["deploy", "--config", "wrangler.json", "--secrets-file", "secrets.json"]);
      const targets = said.find(({ type }) => type === "deploy")?.targets;
      const address = Array.isArray(targets)
        ? targets.find((one) => /^https:\/\/[\w.-]+$/.test(String(one)))
        : undefined;
      if (address === undefined) throw new Error("wrangler didn't say at which address the Worker is");
      return address as string;
    } finally {
      for (const path of Object.keys(all)) rmSync(join(this.#folder, path), { force: true });
    }
  }

  /** The names of a Worker's secrets; none when there is no such Worker. */
  async secrets(worker: string): Promise<string[]> {
    const { out, code, why, missing } = await this.#run(["secret", "list", "--name", worker, "--format", "json"], true);
    if (missing) return [];
    const its = jsonOf(out);
    if (code !== 0 || !Array.isArray(its)) throw new Error(why);
    return its.flatMap(({ name }) => (typeof name === "string" ? [name] : []));
  }

  async deleteSecrets(worker: string, names: readonly string[]): Promise<void> {
    for (const name of names) await this.#run(["secret", "delete", name, "--name", worker]);
  }

  /** What Cloudflare calls a container's application, found by its name; nothing when there is none. */
  async application(name: string): Promise<string | undefined> {
    const all = jsonOf((await this.#run(["containers", "list", "--json"])).out);
    if (!Array.isArray(all)) throw new Error("wrangler didn't say which containers there are");
    const id = all.find((one) => isObject(one) && one.name === name)?.id;
    return typeof id === "string" ? id : undefined;
  }

  async deleteApplication(id: string): Promise<void> {
    await this.#run(["containers", "delete", id]);
  }

  /** Deletes a Worker, and with it its object and all that this one keeps. One that is gone already is fine. */
  async deleteWorker(name: string): Promise<void> {
    const { code, why, missing } = await this.#run(["delete", "--name", name], true);
    if (code !== 0 && !missing) throw new Error(why);
  }

  /** Deletes the snapshots of an application's containers. One that was deleted is listed for up to a minute more. */
  async deleteSnapshots(application: string): Promise<void> {
    const { out } = await this.#run(["auth", "token", "--json"]);
    const its = jsonOf(out);
    // An API key goes with its user's email, and a token by itself.
    const headers: Record<string, string> =
      isObject(its) && typeof its.key === "string"
        ? { "x-auth-key": its.key, "x-auth-email": String(its.email) }
        : { authorization: `Bearer ${String(Object(its).token)}` };
    const ask = async (method: string, path: string): Promise<{ status: number; result: unknown }> => {
      const { fetcher = fetch, signal } = this.#o;
      const res = await fetcher(`${API}/accounts/${this.account}/containers/snapshots${path}`, {
        ...{ method, headers, signal },
      });
      return { status: res.status, result: Object(jsonOf(await res.text())).result };
    };
    const { status, result } = await ask("GET", `?per_page=1000&application_id=${encodeURIComponent(application)}`);
    if (status !== 200) throw new Error(`Cloudflare answers ${status} when asked for its snapshots`);
    for (const one of Array.isArray(result) ? result : []) {
      // Of this application alone, whatever the list was asked for.
      if (!isObject(one) || one.application_id !== application || typeof one.id !== "string") continue;
      const did = await ask("DELETE", `/${encodeURIComponent(one.id)}`);
      if (did.status >= 300 && did.status !== 404)
        throw new Error(`Cloudflare answers ${did.status} when told to delete the snapshot ${one.id}`);
    }
  }

  /** Runs it in its own folder. Throws when it fails, in its own words, unless `may` it. */
  async #run(args: readonly string[], may = false): Promise<Said> {
    const { sys, signal } = this.#o;
    const program = Bun.which("wrangler", { PATH: this.#path });
    if (program === null)
      throw new Unready(
        "install",
        "Cloudflare's command line isn't installed: `npm install --global wrangler`, then `wrangler login`",
      );
    // It is there still, however long a person thought about an answer (`removeLeft`).
    mkdirSync(this.#folder, { recursive: true, mode: 0o700 });
    // Without a settings file here it takes one of a folder above, whose account goes before the one that it is told.
    if (args[0] !== "deploy") {
      const its = this.account === undefined ? {} : { account_id: this.account };
      const text = JSON.stringify({ name: "towerline", ...its });
      writeFileSync(join(this.#folder, "wrangler.json"), text, { mode: 0o600 });
    }
    const file = join(this.#folder, "said.ndjson");
    rmSync(file, { force: true });
    const env = {
      ...Object.fromEntries(ITS_ENV.flatMap((name) => (sys.env[name] === undefined ? [] : [[name, sys.env[name]]]))),
      ...{ PATH: this.#path, CI: "1", NO_COLOR: "1", WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true" },
      // What it logs may have what it was sent.
      ...{ WRANGLER_OUTPUT_FILE_PATH: file, WRANGLER_LOG_PATH: join(this.#folder, "logs") },
      ...(this.account === undefined ? {} : { CLOUDFLARE_ACCOUNT_ID: this.account }),
    };
    const stop = AbortSignal.any([signal, AbortSignal.timeout(RUN_MS)]);
    const { code, out, err } = await sys.exec([program, ...args], { env, cwd: this.#folder, signal: stop });
    const said = (existsSync(file) ? readFileSync(file, "utf8") : "").split("\n").flatMap((line) => {
      const one = jsonOf(line);
      return isObject(one) ? [one] : [];
    });
    const failed = said.find(({ type }) => type === "command-failed");
    // What Cloudflare itself says is beside its message, which has only the address that was asked.
    const words = Bun.stripANSI(err).split("\n");
    const its = words.filter((line) => /\[code: \d+\]/.test(line)).map((line) => line.trim());
    const reason =
      its.join(" ") || failed?.message || words.findLast((line) => line.trim() !== "") || `it ended with ${code}`;
    const why = `\`wrangler ${args.slice(0, 2).join(" ")}\`: ${String(reason)}`;
    if (code !== 0 && !may) throw new Error(why);
    const missing =
      code !== 0 && (MISSING.includes(Number(failed?.code)) || /^Worker ".*" not found/.test(String(failed?.message)));
    return { code, out, said, why, missing };
  }
}

/** What Cloudflare's API says for a Worker that isn't there. */
const MISSING = [10007, 10090];

interface Said {
  code: number;
  out: string;
  /** What it wrote for programs to read, a line each. */
  said: Record<string, unknown>[];
  /** Why it failed, when it did, and whether that is for a Worker that isn't there. */
  why: string;
  missing: boolean;
}

/** What Cloudflare calls an account. */
export const isId = (id: unknown): id is string => typeof id === "string" && /^[0-9a-f]{32}$/.test(id);

function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
