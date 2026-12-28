import { randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { pauses, type RouterView, readStarter } from "../beats.ts";
import { hashOfKey } from "../celesto.ts";
import { writeSecret } from "../certificate.ts";
import type { Io } from "../cli.ts";
import { AgentClient } from "../client.ts";
import { readConfig } from "../config.ts";
import { githubRepo, httpApi, REFUSED, tryToken } from "../githubtoken.ts";
import { keyVarsOf, providerKey } from "../keys.ts";
import { ownName } from "../machines.ts";
import { folder, type Paths, paths } from "../paths.ts";
import { printable } from "../printable.ts";
import { lookNow, routerView } from "../routerview.ts";
import { CELESTO, CLOUD_NAMES, GITHUB, KEY_VARS } from "../routing.ts";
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
  /** Which keys of Celesto's were sent there (`StarterAt.celesto`), or were about to be. */
  celesto?: readonly string[];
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
  const { account, worker, version, application, celesto = [] } = Object(said) as Record<string, unknown>;
  if (![account, worker, version, application ?? "", ...[celesto].flat()].every((its) => typeof its === "string"))
    throw new Error(`\`${file}\` doesn't say what is on Cloudflare`);
  return said as Made;
}

export interface SetUpOptions {
  fetcher?: typeof fetch;
  /** Where Cloudflare's command line is looked for (`WranglerOptions.path`). */
  path?: string;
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
  { fetcher, path }: SetUpOptions,
  work: (wrangler: Wrangler, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const stopping = new AbortController();
  const unheard = sys.onSignal(() => stopping.abort(new Error("stopped")));
  const { signal } = stopping;
  const where = { ...(fetcher === undefined ? {} : { fetcher }), ...(path === undefined ? {} : { path }) };
  const wrangler = new Wrangler({ sys, dir, signal, ...where });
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

const CELESTO_KEY = KEY_VARS[CELESTO] as string;

/** A key that the standby is to have: the secret it is there, where it is looked for here, what it is, and how it is asked for. */
interface Key {
  name: string;
  variable: string;
  is: string;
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
  const now = await routerView(dir, sys);
  // What the standby that is there lacks a token for, another may have.
  const all: Heard = {
    hears: [
      ...now.hears,
      ...now.missing.flatMap(({ project, repo }) => (repo === undefined ? [] : [{ project, repo }])),
    ],
    missing: now.missing.filter(({ repo }) => repo === undefined),
  };
  if (all.hears.length === 0) throw new Error(`a standby would have nothing to run: ${nothingToRun(all)}`);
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
      { name: "GH_TOKEN", variable: TOKEN_VAR, is: "The GitHub token", what: tokenText(all.hears, clouds) },
      ...Object.entries(KEY_VARS)
        .filter(([cloud]) => clouds.includes(cloud))
        .map(([cloud, name]) => ({
          ...{ name, variable: variables[cloud] ?? name },
          ...{ is: `${cloud}'s API key`, what: `An API key of ${cloud}'s` },
        })),
    ];
    say(KEPT);
    const starts = clouds.includes(GITHUB);
    const tries = (token: string) => heardWith(token, all, starts, options.fetcher);
    const { given, heard: view = now } = await ask(keys, there, tries, io, sys, signal);
    const names = keys.map(({ name }) => name).filter((name) => name in given || there.includes(name));
    // GitHub's machines are a cloud too, and its token is their key.
    if (names.length < 2 && !starts)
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
    // Which computers are its own, when it gives them back: known before the key is there, however this ends. One that was
    // replaced stays known, as what was asked for with it may run still.
    const theirs = given[CELESTO_KEY];
    const sentKeys = [...new Set([...(made?.celesto ?? []), ...(theirs === undefined ? [] : [hashOfKey(theirs)])])];
    const celesto = sentKeys.length === 0 ? undefined : sentKeys;
    const its = { ...made, account: account.id, worker, celesto };
    if (at !== undefined) writeSecret(p.starter, `${JSON.stringify({ ...(readStarter(p.starter) ?? at), celesto })}\n`);
    writeSecret(p.cloudflare, `${JSON.stringify({ ...its, version: made?.version ?? VERSION })}\n`);
    const key = at?.key ?? randomBytes(32).toString("base64url");
    say("Sending it to Cloudflare…");
    const secrets = { KEY_HASH: await hashOf(key), ...given };
    const sent = randomBytes(6).toString("hex");
    const vars = {
      SENT: sent,
      ...(packages === undefined ? {} : { PACKAGES: packages }),
      ...(starts ? { STARTS: "1" } : {}),
    };
    const address = await wrangler.deploy(filesOf(worker, account.id, vars), secrets);
    writeSecret(p.cloudflare, `${JSON.stringify({ ...its, version: VERSION })}\n`);
    const wanted: readonly string[] = names;
    const over = there.filter((name) => (KEYS as readonly string[]).includes(name) && !wanted.includes(name));
    await wrangler.deleteSecrets(worker, over);
    // As they are now: what was asked for as it was sent counts too.
    const { paused = false, lent } = readStarter(p.starter) ?? {};
    writeSecret(p.starter, `${JSON.stringify({ address, key, paused, lent, celesto })}\n`);
    say(`✓ The Worker \`${worker}\` is there, at ${address}`);
    if (paused) {
      say("It is paused, as it was: `towerline router resume` has it take over again");
      return true;
    }
    if (lent !== undefined) {
      say(
        "It has your new pushes still, as you asked, and runs them as it was. Once `towerline router take-back` has given",
      );
      say("them back, it is made ready to take over with this Towerline");
      return true;
    }
    const last = await readyView(sent, io, sys, dir, signal, options);
    // A token that was kept is tried there, and nobody has heard yet what it lacks.
    for (const { project, why } of last?.missing.filter((one) => one.repo !== undefined && !isIn(view.missing, one)) ??
      [])
      say(`It doesn't hear those of ${printable(project)}: ${printable(why)}`);
    return last !== undefined && last.hears.length > 0;
  });
}

const isIn = (all: RouterView["missing"], { project }: { project: string }) =>
  all.some((one) => one.project === project);

/**
 * Waits until a container could start, as its starter says: as this sending of it does, not what one before it said. What there
 * is to say of it then, or nothing when none can.
 */
async function readyView(
  sent: string,
  io: Io,
  sys: System,
  dir: string,
  signal: AbortSignal,
  options: SetUpOptions,
): Promise<RouterView | undefined> {
  const say = (text: string) => io.err(`${text}\n`);
  say("Installing Towerline in a container there, to start from later (about a minute)…");
  const until = performance.now() + (options.waitMs ?? WAIT_MS);
  let view: RouterView;
  for (;;) {
    view = await routerView(dir, sys, true);
    const { standby } = view;
    const prepared = standby?.prepared?.sent === sent ? standby.prepared : undefined;
    if (prepared?.why === null) break;
    const why = prepared?.why ?? standby?.wrong;
    if (prepared !== undefined || performance.now() > until) {
      say(`It isn't ready: ${printable(why ?? "its starter doesn't say why")}`);
      say(
        "Its starter goes on trying. `towerline router` says how it is, and `towerline router remove cloudflare` deletes it",
      );
      return undefined;
    }
    await unlessStopped(Bun.sleep(options.pollMs ?? POLL_MS), signal);
  }
  if (view.hears.length === 0) {
    say(
      `It hears no push, so it takes over nothing: it needs another GitHub token (\`${TOKEN_VAR}\`), or this one with more rights`,
    );
    return view;
  }
  say(
    "✓ It is ready: it takes over once this machine is away for 2 minutes, and gives back what it did when it returns",
  );
  say(
    "`towerline router` says how it is. `router pause` has it take over no more, and `router remove cloudflare` deletes it",
  );
  return view;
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
      pauses(p.starter, true);
      if (options.force !== true) await untilIdle(say, sys, dir, signal, options);
      // From here on this machine has none.
      for (const file of [p.starter, p.told, p.back]) rmSync(file, { force: true });
      // The agent looks now, and says nothing more of it. One that can't be asked does within a beat.
      await lookNow(dir, signal);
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

/** The projects whose pushes a standby hears, and the others. */
type Heard = Pick<RouterView, "hears" | "missing">;

function nothingToRun({ missing }: Heard): string {
  if (missing.length === 0) return "no project of this machine watches a branch (`watch:` in its `towerline.yml`)";
  return missing.map(({ project, why }) => `${printable(project)}: ${printable(why)}`).join("; ");
}

/** A repository as GitHub names it. */
const slugOf = (repo: string): string => githubRepo(repo) ?? printable(repo);

/** Where the keys go, said before any is asked for. */
const KEPT =
  "The keys that the standby needs are kept as secrets of a Worker in your Cloudflare account. Cloudflare shows them to nobody, " +
  "but whoever may change Workers there can get them, and so can the programs that it installs in its container: Towerline " +
  "and your providers' command lines. So give it keys of its own, which you can revoke. This machine believes how the standby's " +
  "jobs ended and what they gave: whoever may change what runs in that account can change that too";

/** How long a token made with the link below lives, in days: the longest that GitHub has, but for ever. */
const TOKEN_DAYS = 366;

/** What token to make, and the page where that is filled in: for the owner of the most of them, as each is for one owner's. */
function tokenText(hears: RouterView["hears"], clouds: readonly string[]): string {
  const all = hears.map(({ repo }) => slugOf(repo));
  const owners = Map.groupBy(all, (slug) => slug.split("/")[0] as string);
  const [[owner, its] = ["", all], ...others] = [...owners].sort(([, a], [, b]) => b.length - a.length);
  const starts = clouds.includes(GITHUB);
  const page = new URL("https://github.com/settings/personal-access-tokens/new");
  const filled = {
    ...{ name: "Towerline standby", target_name: owner, expires_in: String(TOKEN_DAYS) },
    ...{ contents: "read", statuses: "write", ...(starts ? { actions: "write" } : {}) },
  };
  for (const [name, value] of Object.entries(filled)) page.searchParams.set(name, value);
  const elsewhere = others.flatMap(([, slugs]) => slugs);
  return [
    "A GitHub token for the standby, of its own: it runs only what is pushed to a repository that its user may push to.",
    `Make one at ${page}`,
    `for "Only select repositories": ${its.join(", ")}. It has Contents (read), Commit statuses (read and write)${starts ? ", Actions (read and write)" : ""}, and lives for ${TOKEN_DAYS} days`,
    ...(elsewhere.length === 0
      ? []
      : [
          `Such a token is for one owner's repositories: the pushes of ${elsewhere.join(", ")} wait for this machine then`,
        ]),
  ].join("\n");
}

/** A GitHub token that is good for nothing of what the standby would hear. */
class TokenError extends Error {}

/**
 * The keys that are given now, by the name they have there: from the environment, or typed. A GitHub token is tried at once
 * (`tries`), as its page is still open then: what the standby hears with it. One that was typed and is good for nothing is
 * asked for again.
 */
async function ask(
  keys: readonly Key[],
  there: readonly string[],
  tries: (token: string) => Promise<Heard>,
  io: Io,
  sys: System,
  signal: AbortSignal,
): Promise<{ given: Record<string, string>; heard?: Heard }> {
  const given: Record<string, string> = {};
  let heard: Heard | undefined;
  const say = (text: string) => io.err(`${text}\n`);
  const person = (["stdin", "stderr"] as const).every((stream) => sys.terminal(stream));
  const takes = async (name: string, value: string) => {
    if (name === "GH_TOKEN") {
      heard = await unlessStopped(tries(value), signal);
      say(`✓ GitHub takes it, for ${heard.hears.map(({ repo }) => slugOf(repo)).join(", ")}`);
    }
    given[name] = value;
  };
  const types = async ({ name, what }: Key, none: string) => {
    const how = `It isn't shown as you type it${none === "" ? "" : `; ${none}`}: `;
    io.err(`${what}.\n${how}`);
    while (given[name] === undefined) {
      const typed = await sys.secret(signal);
      say("");
      signal.throwIfAborted();
      if (typed === undefined) throw new Error("nothing was made");
      const key = typed.trim();
      if (key === "") return;
      say("Got it");
      try {
        await takes(name, key);
      } catch (error) {
        if (!(error instanceof TokenError)) throw error;
        io.err(`${error.message}\nPaste another, or press Ctrl-C to stop. ${how}`);
      }
    }
  };
  const all = async () => {
    for (const key of keys) {
      const { name, variable, is } = key;
      const has = there.includes(name);
      const isToken = name === "GH_TOKEN";
      const { value } = providerKey(variable, sys.env);
      if (value !== undefined) {
        say(`${is}: the one that \`${variable}\` has here`);
        await takes(name, value);
      } else if (person)
        await types(key, has ? "only Enter keeps the one that it has" : isToken ? "" : "only Enter leaves it out");
      if (given[name] !== undefined || has) continue;
      if (isToken) throw new Error(`the standby needs a GitHub token of its own (\`${variable}\`)`);
      say(`No \`${variable}\`: a push with a job that runs only there waits for this machine`);
    }
    return { given, ...(heard === undefined ? {} : { heard }) };
  };
  // A key that is pasted while GitHub is asked about another would be shown.
  const asked = await (person ? sys.unseen(all) : all());
  if (asked === undefined) throw new Error("nothing was made");
  return asked;
}

/** What a standby with this token hears of what the last one hears or would. Throws when it is good for none of it. */
async function heardWith(token: string, view: Heard, starts: boolean, fetcher?: typeof fetch): Promise<Heard> {
  const { lacks } = await tryToken(
    httpApi(token, fetcher),
    view.hears.map(({ repo }) => repo),
    starts,
  );
  const whys = Object.values(lacks);
  if (whys.includes(REFUSED)) throw new TokenError(`that GitHub token can't be used. ${REFUSED}`);
  const isEnough = ({ repo }: { repo: string }) => lacks[repo] === undefined;
  const hears = view.hears.filter(isEnough);
  const left = view.hears.filter((one) => !isEnough(one));
  if (hears.length === 0)
    throw new TokenError(
      `the GitHub token isn't enough for what the standby would hear\n${left.map(({ repo }) => `  ${slugOf(repo)}: ${lacks[repo]}`).join("\n")}`,
    );
  const short = left.map(({ project, repo }) => ({
    project,
    why: `the GitHub token isn't enough: ${lacks[repo]}`,
    repo,
  }));
  return { hears, missing: [...view.missing, ...short] };
}

interface Plan {
  account: string;
  worker: string;
  isNew: boolean;
  view: Heard;
  names: readonly string[];
}

/** What is about to be made, for a person to say yes to. */
function plan({ account, worker, isNew, view, names }: Plan): string {
  return [
    `${isNew ? "To be made" : "To be sent anew"} in your Cloudflare account ${printable(account)}:`,
    `  the Worker \`${worker}\`, with one container, which is there while this machine is away`,
    `  as its secrets: ${names.join(", ")}`,
    view.hears.length === 0
      ? "It hears no push with the GitHub token that it has, as that was tried last"
      : `It hears the pushes of ${view.hears.map(({ repo }) => slugOf(repo)).join(", ")}`,
    ...view.missing.map(({ project, why }) => `  not those of ${printable(project)}: ${printable(why)}`),
    "It needs Cloudflare's Workers Paid plan ($5 a month). Away 12 hours a day, it costs about $4 a month more, by their price list",
  ].join("\n");
}
