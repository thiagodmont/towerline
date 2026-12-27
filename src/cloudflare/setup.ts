import { randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { type RouterView, readStarter } from "../beats.ts";
import { writeSecret } from "../certificate.ts";
import type { Io } from "../cli.ts";
import { AgentClient } from "../client.ts";
import { type CodeHost, githubRepo, hostOf } from "../codehost.ts";
import { readConfig } from "../config.ts";
import { type GitHubApi, httpApi } from "../githubapi.ts";
import { keyVarsOf, providerKey } from "../keys.ts";
import { ownName } from "../machines.ts";
import { folder, type Paths, paths } from "../paths.ts";
import { printable } from "../printable.ts";
import { pauses, routerView } from "../routerview.ts";
import { CLOUD_NAMES, GITHUB, KEY_VARS } from "../routing.ts";
import { isObject } from "../standby.ts";
import { hashOf } from "../starterapi.ts";
import type { System } from "../system.ts";
import { VERSION } from "../version.ts";
import { KEYS } from "./host.ts";
import { filesOf } from "./sources.ts";
import { Wrangler } from "./wrangler.ts";

/*
 * `towerline router add cloudflare` and `remove cloudflare` (docs/plan/cloudflare.md › Setting it up). What there is in the
 * account is kept in `cloudflare.json` from before it is made until it is gone, so that whatever cuts one of the two short,
 * the same command goes on from there, and `remove` finds all of it.
 */

/** What is in an account for this machine's standby. */
export interface Made {
  account: string;
  worker: string;
  /** The Towerline that sent it there. */
  version: string;
  /** What Cloudflare calls its containers, once that was asked: its snapshots are found by it. */
  application?: string;
}

/** What there is on Cloudflare from this machine, or none. Throws when the file that says it can't be read. */
export function readMade(file: string): Made | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return undefined;
    throw error;
  }
  const said: unknown = JSON.parse(text);
  const { account, worker, version, application } = Object(said) as Record<string, unknown>;
  if (![account, worker, version, application ?? ""].every((its) => typeof its === "string"))
    throw new Error(`\`${file}\` doesn't say what is on Cloudflare`);
  return said as Made;
}

export interface SetUpOptions {
  fetcher?: typeof fetch;
  /** How long between two questions to the agent, and how long a container may take to be made. */
  pollMs?: number;
  waitMs?: number;
}

const POLL_MS = 3000;
const WAIT_MS = 8 * 60_000;

/** Runs `work` with Cloudflare's command line, which stops as this process is asked to, and leaves nothing of it here. */
async function withWrangler<T>(
  sys: System,
  dir: string,
  { fetcher }: SetUpOptions,
  work: (wrangler: Wrangler, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const stopping = new AbortController();
  const unheard = sys.onSignal(() => stopping.abort(new Error("stopped")));
  const { signal } = stopping;
  const wrangler = new Wrangler({ sys, dir, signal, ...(fetcher === undefined ? {} : { fetcher }) });
  try {
    return await work(wrangler, signal);
  } finally {
    wrangler.close();
    unheard();
  }
}

/** What comes of `waited`, unless `signal` ends the wait before, with its reason: a wait, or a question to a person. */
async function unlessStopped<T>(waited: Promise<T>, signal: AbortSignal): Promise<T> {
  const stopped = Promise.withResolvers<never>();
  const stop = () => stopped.reject(signal.reason);
  signal.addEventListener("abort", stop);
  try {
    signal.throwIfAborted();
    return await Promise.race([waited, stopped.promise]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** The variable that the standby's GitHub token is looked for in: never its user's own `GH_TOKEN`, which may do far more. */
const TOKEN_VAR = "CI_GITHUB_KEY";

/** A key that the standby is to have: the secret it is there, where it is looked for here, and how it is asked for. */
interface Key {
  name: string;
  variable: string;
  what: string;
}

export interface AddOptions extends SetUpOptions {
  account?: string;
  yes?: boolean;
}

/** Sets a standby up on Cloudflare, or sends what is there anew. Whether it is ready to take over. */
export async function addCloudflare(io: Io, sys: System, options: AddOptions): Promise<boolean> {
  const dir = folder(sys.env, sys.platform, sys.home);
  const p = paths(dir);
  const say = (text: string) => io.err(`${text}\n`);
  const config = readConfig(p);
  if (config.router !== undefined)
    throw new Error("this machine runs the jobs of another, its router: that one is to have a standby");
  const made = readMade(p.cloudflare);
  const at = readStarter(p.starter);
  if (at !== undefined && made === undefined)
    throw new Error(`this machine has a standby already, whose starter is at ${at.address} (\`${p.starter}\`)`);
  if (made !== undefined && options.account !== undefined && options.account !== made.account)
    throw new Error("its standby is in another account: `towerline router remove cloudflare` deletes that one first");
  // For a Towerline that isn't released: what npm is to install there instead.
  const packages = sys.env[PACKAGES_VAR];
  if (packages !== undefined && !/^[\w@.:/+-]+( [\w@.:/+-]+)*$/.test(packages))
    throw new Error(`\`${PACKAGES_VAR}\` is what \`npm install\` takes, with a space between two`);
  const view = await routerView(dir, sys);
  if (view.hears.length === 0) throw new Error(`a standby would have nothing to run: ${nothingToRun(view)}`);
  const known = (await new AgentClient(p.socket).info())?.targets ?? [];
  const clouds = known.map(({ name }) => name).filter((name) => CLOUD_NAMES.includes(name));
  if (clouds.length === 0)
    throw new Error("a standby runs jobs on your cloud targets, and none is on (`towerline config add targets …`)");
  return withWrangler(sys, dir, options, async (wrangler, signal) => {
    const account = accountOf(await wrangler.accounts(), made?.account ?? options.account ?? sys.env[ACCOUNT_VAR]);
    wrangler.account = account.id;
    const worker = made?.worker ?? workerName(ownName(config));
    const there = made === undefined ? [] : await wrangler.secrets(worker);
    const variables = keyVarsOf(p);
    const keys: Key[] = [
      { name: "GH_TOKEN", variable: TOKEN_VAR, what: tokenText(view, clouds) },
      ...Object.entries(KEY_VARS)
        .filter(([cloud]) => clouds.includes(cloud))
        .map(([cloud, name]) => ({ name, variable: variables[cloud] ?? name, what: `An API key of ${cloud}'s` })),
    ];
    say(KEPT);
    const given = await ask(keys, there, io, sys, signal);
    const token = given.GH_TOKEN;
    if (token !== undefined) await checkToken(httpApi(token, options.fetcher), view, clouds.includes(GITHUB));
    const names = keys.map(({ name }) => name).filter((name) => name in given || there.includes(name));
    // GitHub's machines are a cloud too, and its token is their key.
    if (names.length < 2 && !clouds.includes(GITHUB))
      throw new Error(
        `the standby needs a key for a cloud: ${keys
          .slice(1)
          .map((key) => `\`${key.variable}\``)
          .join(", ")}`,
      );
    say(plan({ account: account.name, worker, isNew: made === undefined, view, names }));
    if (options.yes !== true) {
      if (!sys.terminal("stdin")) throw new Error("`--yes` says yes to that, where nobody can be asked");
      io.err("Go on? [y/N] ");
      const answer = await unlessStopped(sys.line(), signal);
      if (!/^\s*y(es)?\s*$/i.test(answer ?? "")) throw new Error("nothing was made");
    }
    signal.throwIfAborted();
    const its = { ...made, account: account.id, worker };
    writeSecret(p.cloudflare, `${JSON.stringify({ ...its, version: made?.version ?? VERSION })}\n`);
    const key = at?.key ?? randomBytes(32).toString("base64url");
    say("Sending it to Cloudflare…");
    const secrets = { KEY_HASH: await hashOf(key), ...given };
    const sent = randomBytes(6).toString("hex");
    const vars = { SENT: sent, ...(packages === undefined ? {} : { PACKAGES: packages }) };
    const address = await wrangler.deploy(filesOf(worker, account.id, vars), secrets);
    writeSecret(p.cloudflare, `${JSON.stringify({ ...its, version: VERSION })}\n`);
    const wanted: readonly string[] = names;
    const over = there.filter((name) => (KEYS as readonly string[]).includes(name) && !wanted.includes(name));
    await wrangler.deleteSecrets(worker, over);
    const paused = at?.paused === true;
    writeSecret(p.starter, `${JSON.stringify({ address, key, paused })}\n`);
    say(`✓ The Worker \`${worker}\` is there, at ${address}`);
    if (paused) {
      say("It is paused, as it was: `towerline router resume` has it take over again");
      return true;
    }
    return isReady(sent, io, sys, dir, signal, options);
  });
}

/** Waits until a container could start, as its starter says: as this sending of it does, not what one before it said. */
async function isReady(
  sent: string,
  io: Io,
  sys: System,
  dir: string,
  signal: AbortSignal,
  options: SetUpOptions,
): Promise<boolean> {
  const say = (text: string) => io.err(`${text}\n`);
  say("Installing Towerline in a container there, to start from later (about a minute)…");
  const until = performance.now() + (options.waitMs ?? WAIT_MS);
  for (;;) {
    const { standby } = await routerView(dir, sys, true);
    const prepared = standby?.prepared?.sent === sent ? standby.prepared : undefined;
    if (prepared?.why === null) break;
    const why = prepared?.why ?? standby?.wrong;
    if (prepared !== undefined || performance.now() > until) {
      say(`It isn't ready: ${printable(why ?? "its starter doesn't say why")}`);
      say(
        "Its starter goes on trying. `towerline router` says how it is, and `towerline router remove cloudflare` deletes it",
      );
      return false;
    }
    await unlessStopped(Bun.sleep(options.pollMs ?? POLL_MS), signal);
  }
  say(
    "✓ It is ready: it takes over once this machine is away for 2 minutes, and gives back what it did when it returns",
  );
  say(
    "`towerline router` says how it is. `router pause` has it take over no more, and `router remove cloudflare` deletes it",
  );
  return true;
}

export interface RemoveOptions extends SetUpOptions {
  force?: boolean;
}

/** Deletes all that `addCloudflare` made, once nothing of what the standby did is there only. */
export async function removeCloudflare(io: Io, sys: System, options: RemoveOptions): Promise<void> {
  const dir = folder(sys.env, sys.platform, sys.home);
  const p = paths(dir);
  const say = (text: string) => io.err(`${text}\n`);
  const made = readMade(p.cloudflare);
  if (made === undefined) throw new Error("this machine has set up no standby on Cloudflare");
  await withWrangler(sys, dir, options, async (wrangler, signal) => {
    accountOf(await wrangler.accounts(), made.account);
    wrangler.account = made.account;
    if (readStarter(p.starter) !== undefined) {
      pauses(p, true);
      if (options.force !== true) await untilIdle(say, sys, dir, signal, options);
      // From here on this machine has none.
      for (const file of [p.starter, p.told]) rmSync(file, { force: true });
    }
    say(`Deleting \`${made.worker}\`, its containers and what they start from…`);
    const listed = await wrangler.application(made.worker);
    const application = listed ?? made.application;
    if (application !== undefined) {
      writeSecret(p.cloudflare, `${JSON.stringify({ ...made, application })}\n`);
      await wrangler.deleteSnapshots(application);
    }
    if (listed !== undefined) await wrangler.deleteApplication(listed);
    await wrangler.deleteWorker(made.worker);
    // One may have been made as they were deleted.
    if (application !== undefined) await wrangler.deleteSnapshots(application);
    rmSync(p.cloudflare, { force: true });
    say("✓ Nothing of it is left on Cloudflare. The keys that it had still work: revoke those you made for it");
  });
}

/** Waits until the standby has ended its jobs and gone, and what it did is here. */
async function untilIdle(
  say: (text: string) => void,
  sys: System,
  dir: string,
  signal: AbortSignal,
  { pollMs = POLL_MS }: SetUpOptions,
): Promise<void> {
  for (let waits = false; ; waits = true) {
    const { standby } = await routerView(dir, sys, true);
    if (standby === null) return;
    if (standby.wrong !== null)
      throw new Error(
        `its starter doesn't answer (${printable(standby.wrong)}): what its standby did last may not be here yet. ` +
          "`--force` deletes it all the same",
      );
    if (!standby.owes) return;
    if (!waits) say("Waiting for the standby to end its jobs, and to give back what it did (`--force` doesn't wait)…");
    await unlessStopped(Bun.sleep(pollMs), signal);
  }
}

const ACCOUNT_VAR = "CLOUDFLARE_ACCOUNT_ID";
const PACKAGES_VAR = "TOWERLINE_NPM";

/** The account to work in: the one that was asked for, or the only one. */
function accountOf(
  all: readonly { id: string; name: string }[],
  asked: string | undefined,
): { id: string; name: string } {
  const [only, another] = asked === undefined ? all : all.filter(({ id }) => id === asked);
  // A token may say nothing of its accounts.
  if (asked !== undefined && all.length === 0) return { id: asked, name: asked };
  if (only !== undefined && another === undefined) return only;
  if (asked !== undefined) throw new Error(`wrangler isn't signed in to the account ${printable(asked)}`);
  if (only === undefined) throw new Error(`wrangler doesn't say in which account: \`--account <id>\` does`);
  const each = all.map(({ id, name }) => `  ${id}  ${printable(name)}`).join("\n");
  throw new Error(`you have several accounts there: say which with \`--account <id>\`\n${each}`);
}

/** A Worker's name: this machine's in it, for a person to know it by, and no other's. */
function workerName(machine: string): string {
  const its = machine
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return ["towerline", ...(its === "" ? [] : [its]), randomBytes(3).toString("hex")].join("-");
}

function nothingToRun({ missing }: RouterView): string {
  if (missing.length === 0) return "no project of this machine watches a branch (`watch:` in its `towerline.yml`)";
  return missing.map(({ project, why }) => `${printable(project)}: ${why}`).join("; ");
}

/** The repositories that a standby hears, as GitHub names them. */
const slugs = ({ hears }: RouterView): string[] => hears.map(({ repo }) => githubRepo(repo) ?? printable(repo));

/** Where the keys go, said before any is asked for. */
const KEPT =
  "The keys that the standby needs are kept as secrets of a Worker in your Cloudflare account. Cloudflare shows them to nobody, " +
  "but whoever may change Workers there can get them, and so can the programs that it installs in its container: Towerline " +
  "and your providers' command lines. So give it keys of its own, which you can revoke. This machine believes how the standby's " +
  "jobs ended and what they gave: whoever may change what runs in that account can change that too";

function tokenText(view: RouterView, clouds: readonly string[]): string {
  const actions = clouds.includes(GITHUB) ? ", Actions (read and write)" : "";
  return (
    `A GitHub token for the standby, of its own: it runs only what is pushed to a repository that this one may push to. ` +
    `Make one at https://github.com/settings/personal-access-tokens/new for ${slugs(view).join(", ")}, ` +
    `with Contents (read), Commit statuses (read and write)${actions}`
  );
}

/** The keys that are given now, by the name they have there: from the environment, or typed. */
async function ask(
  keys: readonly Key[],
  there: readonly string[],
  io: Io,
  sys: System,
  signal: AbortSignal,
): Promise<Record<string, string>> {
  const given: Record<string, string> = {};
  const person = (["stdin", "stderr"] as const).every((stream) => sys.terminal(stream));
  for (const { name, variable, what } of keys) {
    const has = there.includes(name);
    let { value } = providerKey(variable, sys.env);
    if (value === undefined && person) {
      const none = has ? "only Enter keeps the one that it has" : name === "GH_TOKEN" ? "" : "only Enter leaves it out";
      io.err(`${what}.\nIt isn't shown as you type it${none === "" ? "" : `; ${none}`}: `);
      const typed = await sys.secret(signal);
      io.err("\n");
      signal.throwIfAborted();
      if (typed === undefined) throw new Error("nothing was made");
      value = typed.trim() || undefined;
    }
    if (value !== undefined) given[name] = value;
    else if (has) continue;
    else if (name === "GH_TOKEN") throw new Error(`the standby needs a GitHub token of its own (\`${variable}\`)`);
    else io.err(`No \`${variable}\`: a push with a job that runs only there waits for this machine\n`);
  }
  return given;
}

/** A commit that no repository has: a status for it is refused for that, once the token may post any. */
const NO_COMMIT = "0".repeat(40);

/**
 * Throws when the token can't do for a repository what the standby is to do with it, saying what is missing. `starts`: it is to
 * start workflows, for jobs on GitHub's machines.
 */
async function checkToken(api: GitHubApi, view: RouterView, starts: boolean): Promise<void> {
  const refused = await api.ready();
  if (refused !== undefined) throw new Error("GitHub refuses that token: it is mistyped, revoked or expired");
  const wrong: string[] = [];
  for (const { repo } of view.hears) {
    const host = hostOf(repo, api) as CodeHost;
    const its = githubRepo(repo) as string;
    const lacks = (what: string) => wrong.push(`${its}: ${what}`);
    if ((await host.mayPush()) !== true) {
      lacks("the token doesn't have it, or its user may not push to it");
      continue;
    }
    if ((await api.request("GET", `repos/${its}/branches?per_page=1`)).status !== 200)
      lacks("the token may not read its code (Contents: read)");
    const status = { context: "towerline/standby", state: "success", description: "" } as const;
    const posted = await host.postStatus(NO_COMMIT, status);
    if (typeof posted === "object")
      lacks(`the token may not post its statuses (Commit statuses: read and write): ${posted.failed}`);
    // One that isn't there: who may start it is told so, and nothing starts.
    const none = `repos/${its}/actions/workflows/towerline-has-no-such.yml/dispatches`;
    if (starts && (await api.request("POST", none, { ref: "main" })).status === 403)
      lacks("the token may not start its workflows (Actions: read and write)");
  }
  if (wrong.length > 0)
    throw new Error(`the GitHub token isn't enough for all the standby hears\n  ${wrong.join("\n  ")}`);
}

interface Plan {
  account: string;
  worker: string;
  isNew: boolean;
  view: RouterView;
  names: readonly string[];
}

/** What is about to be made, for a person to say yes to. */
function plan({ account, worker, isNew, view, names }: Plan): string {
  return [
    `${isNew ? "To be made" : "To be sent anew"} in your Cloudflare account ${printable(account)}:`,
    `  the Worker \`${worker}\`, with one container, which is there while this machine is away`,
    `  as its secrets: ${names.join(", ")}`,
    `It hears the pushes of ${slugs(view).join(", ")}`,
    ...view.missing.map(({ project, why }) => `  not those of ${printable(project)}: ${why}`),
    "It needs Cloudflare's Workers Paid plan ($5 a month). Away 12 hours a day, it costs about $4 a month more, by their price list",
  ].join("\n");
}
