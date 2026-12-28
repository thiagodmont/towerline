import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { pauses, type RouterView, readStarter } from "../beats.ts";
import { hashOfKey } from "../celesto.ts";
import { writeSecret } from "../certificate.ts";
import { readConfig } from "../config.ts";
import { githubRepo, httpApi, REFUSED, tryToken } from "../githubtoken.ts";
import { endOf, keyVarsOf } from "../keys.ts";
import { takeLock } from "../lock.ts";
import { ownName } from "../machines.ts";
import { ownFolder, type Paths } from "../paths.ts";
import { printable } from "../printable.ts";
import { CELESTO, CLOUD_NAMES, GITHUB, KEY_VARS } from "../routing.ts";
import { hashOf } from "../starterapi.ts";
import type { System } from "../system.ts";
import { VERSION } from "../version.ts";
import { KEYS } from "./host.ts";
import { type Made, readMade, type Sent } from "./made.ts";
import { filesOf } from "./sources.ts";
import { type Account, foldersIn, removeLeft, Wrangler } from "./wrangler.ts";

/*
 * A standby on Cloudflare, set up, sent anew and deleted (docs/plan/cloudflare.md › Setting it up). What there is in the
 * account is kept in `cloudflare.json` from before it is made until it is gone, so that whatever cuts one of these short, the
 * same goes on from there, and deleting it finds all of it. Who asks a person for the keys, and says what comes of it, is
 * around this: `towerline router` (`command.ts`).
 */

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

/** The machine that it is for, as whoever does this has it: with a terminal, or as its agent. */
export interface Here {
  p: Paths;
  sys: Pick<System, "env" | "exec">;
  /** Stops it, and whatever it runs, with its reason. */
  signal: AbortSignal;
  /** Hears how it goes, a line at a time. */
  say: (line: string) => void;
  /** What the agent says of its standby; once it asked its starter now, with `ask`. */
  router: (ask: boolean) => Promise<RouterView>;
  /** The names of the targets that are on. */
  targets: () => Promise<string[]>;
  /** Has the agent look now whether there is a standby. One that can't be asked does within a beat. */
  looks: () => Promise<void>;
  options: SetUpOptions;
}

/** Does `work` while nobody else on this machine changes what is there: what is kept of it here has one writer. */
export async function alone<T>(p: Paths, work: () => Promise<T>): Promise<T> {
  ownFolder(p);
  const lock = takeLock(p.cloudflareLock, 0, "the standby's", "nothing sets one up or deletes it");
  if (lock === undefined)
    throw new Error("the standby is being set up or changed already, in another terminal or on the dashboard");
  try {
    return await work();
  } finally {
    lock.close();
  }
}

/**
 * As an agent starts: deletes what one that was killed was sending, its keys too, however lately, unless a terminal is at it.
 */
export function removeKilled(p: Paths): void {
  if (foldersIn(p.dir).length === 0) return;
  const lock = takeLock(p.cloudflareLock, 0, "the standby's", "nothing sets one up or deletes it");
  if (lock === undefined) return;
  try {
    removeLeft(p.dir, 0);
  } finally {
    lock.close();
  }
}

/** Works with Cloudflare's command line, and leaves nothing of it here. */
export async function withWrangler<T>(here: Here, work: (wrangler: Wrangler) => Promise<T>): Promise<T> {
  const { sys, p, signal } = here;
  const { fetcher, path } = here.options;
  const where = { ...(fetcher === undefined ? {} : { fetcher }), ...(path === undefined ? {} : { path }) };
  const wrangler = new Wrangler({ sys, dir: p.dir, signal, ...where });
  try {
    return await work(wrangler);
  } finally {
    wrangler.close();
  }
}

/** What comes of `waited`, unless `signal` ends the wait before, with its reason: a wait, or a question to a person. */
export async function unlessStopped<T>(waited: Promise<T>, signal: AbortSignal): Promise<T> {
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

/** The secret that the standby's GitHub token is there. */
export const TOKEN = "GH_TOKEN";

/** The variable that it is looked for in here: never its user's own `GH_TOKEN`, which may do far more. */
export const TOKEN_VAR = "CI_GITHUB_KEY";

const CELESTO_KEY = KEY_VARS[CELESTO] as string;

/** A key that the standby is to have: the cloud it is for, the secret it is there, and the variable it is looked for in here. */
export interface Key {
  cloud: string;
  name: string;
  variable: string;
}

/** The projects whose pushes a standby hears, and the others. */
export type Heard = Pick<RouterView, "hears" | "missing">;

/** What a standby would be for on this machine. */
export interface Wanted {
  made: Made | undefined;
  /** What the agent says of the one there is. */
  now: RouterView;
  /** What one with the right token would hear. */
  all: Heard;
  /** The cloud targets that are on: its jobs run on these. */
  clouds: string[];
  /** Whether it starts jobs on GitHub's machines. */
  starts: boolean;
  keys: Key[];
  /** For a Towerline that isn't released: what npm is to install there instead. */
  packages: string | undefined;
}

/** What a standby would be for. Throws when there is nothing for one to do, or no place for it. */
export async function wantedOf({ p, sys, router, targets }: Here, account?: string): Promise<Wanted> {
  if (readConfig(p).router !== undefined)
    throw new Error("this machine runs the jobs of another, its router: that one is to have a standby");
  const made = readMade(p.cloudflare);
  const at = readStarter(p.starter);
  if (at !== undefined && made === undefined)
    throw new Error(`this machine has a standby already, whose starter is at ${at.address} (\`${p.starter}\`)`);
  if (made !== undefined && account !== undefined && account !== made.account)
    throw new Error("its standby is in another account: `towerline router remove cloudflare` deletes that one first");
  const packages = sys.env[PACKAGES_VAR];
  if (packages !== undefined && !/^[\w@.:/+-]+( [\w@.:/+-]+)*$/.test(packages))
    throw new Error(`\`${PACKAGES_VAR}\` is what \`npm install\` takes, with a space between two`);
  const now = await router(false);
  // What the standby that is there lacks a token for, another may have.
  const all: Heard = {
    hears: [
      ...now.hears,
      ...now.missing.flatMap(({ project, repo }) => (repo === undefined ? [] : [{ project, repo }])),
    ],
    missing: now.missing.filter(({ repo }) => repo === undefined),
  };
  if (all.hears.length === 0) throw new Error(`a standby would have nothing to run: ${nothingToRun(all)}`);
  const clouds = (await targets()).filter((name) => CLOUD_NAMES.includes(name));
  if (clouds.length === 0)
    throw new Error("a standby runs jobs on your cloud targets, and none is on (`towerline config add targets …`)");
  const variables = keyVarsOf(p);
  const keys: Key[] = [
    { cloud: GITHUB, name: TOKEN, variable: TOKEN_VAR },
    ...Object.entries(KEY_VARS)
      .filter(([cloud]) => clouds.includes(cloud))
      .map(([cloud, name]) => ({ cloud, name, variable: variables[cloud] ?? name })),
  ];
  return { made, now, all, clouds, starts: clouds.includes(GITHUB), keys, packages };
}

/** Where it is to be in its user's account, and what is there already. */
export interface Found {
  account: Account;
  worker: string;
  /** The names of the secrets that it has. */
  there: string[];
}

/** Looks at the account that wrangler is signed in to: the one the standby is in, or `asked`, or the only one. */
export async function lookAt(here: Here, wrangler: Wrangler, { made }: Wanted, asked?: string): Promise<Found> {
  const { p, sys } = here;
  const account = accountOf(await wrangler.accounts(), made?.account ?? asked ?? sys.env[ACCOUNT_VAR]);
  wrangler.account = account.id;
  const worker = made?.worker ?? workerName(ownName(readConfig(p)));
  return { account, worker, there: made === undefined ? [] : await wrangler.secrets(worker) };
}

/** The keys that it has with those that are given now, by their secrets' names. Throws when it could run nothing with them. */
export function keysWith(
  { keys, starts }: Wanted,
  { there }: Found,
  given: Readonly<Record<string, string>>,
): string[] {
  const names = keys.map(({ name }) => name).filter((name) => name in given || there.includes(name));
  // GitHub's machines are a cloud too, and its token is their key.
  if (names.length < 2 && !starts)
    throw new Error(
      `the standby needs a key for a cloud: ${keys
        .slice(1)
        .map((key) => `\`${key.variable}\``)
        .join(", ")}`,
    );
  return names;
}

/**
 * Sends it there with these keys, and waits until it is ready to take over. Whether it is. `heard`: what it hears with the token
 * that it has then, as far as that is known.
 */
export async function send(
  here: Here,
  wrangler: Wrangler,
  { made, starts, packages, ...wanted }: Wanted,
  found: Found,
  typed: Readonly<Record<string, string>>,
  heard: Heard,
): Promise<boolean> {
  const { p, say } = here;
  const { account, worker, there } = found;
  const names: readonly string[] = keysWith({ made, starts, packages, ...wanted }, found, typed);
  // A cloud may have been turned off since its key was typed: that one goes nowhere.
  const given = Object.fromEntries(Object.entries(typed).filter(([name]) => names.includes(name)));
  here.signal.throwIfAborted();
  // Which computers are its own, when it gives them back: known before the key is there, however this ends. One that was
  // replaced stays known, as what was asked for with it may run still.
  const theirs = given[CELESTO_KEY];
  const sentKeys = [...new Set([...(made?.celesto ?? []), ...(theirs === undefined ? [] : [hashOfKey(theirs)])])];
  const celesto = sentKeys.length === 0 ? undefined : sentKeys;
  // Until it is there, nobody knows which of the two a key that is replaced is.
  const keys = (names: readonly string[], sent: (name: string) => Sent | undefined) =>
    Object.fromEntries(names.map((name) => [name, sent(name) ?? made?.keys?.[name] ?? UNKNOWN]));
  const its = { ...made, account: account.id, worker, celesto };
  const all = [...there, ...Object.keys(given).filter((name) => !there.includes(name))].filter(isKey);
  const at = readStarter(p.starter);
  if (at !== undefined) writeSecret(p.starter, `${JSON.stringify({ ...at, celesto })}\n`);
  const before = keys(all, (name) => (name in given ? UNKNOWN : undefined));
  writeSecret(p.cloudflare, `${JSON.stringify({ ...its, version: made?.version ?? VERSION, keys: before })}\n`);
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
  const now = Date.now();
  const keep = (names: readonly string[]) => {
    const kept = keys(names, (name) => {
      const value = given[name];
      return value === undefined ? undefined : { ends: endOf(value), at: now };
    });
    writeSecret(p.cloudflare, `${JSON.stringify({ ...its, version: VERSION, keys: kept, starts })}\n`);
  };
  keep(all);
  const over = all.filter((name) => !names.includes(name));
  if (over.length > 0) {
    await wrangler.deleteSecrets(worker, over);
    keep(names);
  }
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
  const last = await readyView(here, sent);
  // A token that was kept is tried there, and nobody has heard yet what it lacks.
  for (const { project, why } of last?.missing.filter((one) => one.repo !== undefined && !isIn(heard.missing, one)) ??
    [])
    say(`It doesn't hear those of ${printable(project)}: ${printable(why)}`);
  return last !== undefined && last.hears.length > 0;
}

const UNKNOWN: Sent = { ends: null, at: null };
const isKey = (name: string) => (KEYS as readonly string[]).includes(name);

const isIn = (all: RouterView["missing"], { project }: { project: string }) =>
  all.some((one) => one.project === project);

/**
 * Waits until a container could start, as its starter says: as this sending of it does, not what one before it said. What there
 * is to say of it then, or nothing when none can.
 */
async function readyView({ say, router, signal, options }: Here, sent: string): Promise<RouterView | undefined> {
  say("Installing Towerline in a container there, to start from later (about a minute)…");
  const until = performance.now() + (options.waitMs ?? WAIT_MS);
  let view: RouterView;
  for (;;) {
    view = await router(true);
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

/**
 * Deletes all that `send` made, once nothing of what the standby did is there only: at once with `force`. `anyway`: how whoever
 * asked for it has it done at once, as they are told.
 */
export async function removeAll(here: Here, force: boolean, anyway: string): Promise<void> {
  const { p, say } = here;
  const made = readMade(p.cloudflare);
  if (made === undefined) throw new Error("this machine has set up no standby on Cloudflare");
  await withWrangler(here, async (wrangler) => {
    accountOf(await wrangler.accounts(), made.account);
    wrangler.account = made.account;
    if (readStarter(p.starter) !== undefined) {
      pauses(p.starter, true);
      if (!force) await untilIdle(here, anyway);
      // From here on this machine has none, and its agent says nothing more of it.
      for (const file of [p.starter, p.told, p.back]) rmSync(file, { force: true });
      await here.looks();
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

/**
 * Deletes the key of a cloud there. What the standby runs with it goes on: the container that is there has it until it goes.
 * Whether there was one.
 */
export async function removeKey(here: Here, cloud: string): Promise<boolean> {
  const { p } = here;
  const made = readMade(p.cloudflare);
  if (made === undefined) throw new Error("this machine has set up no standby on Cloudflare");
  if (cloud === GITHUB)
    throw new Error(
      "a standby is nothing without its GitHub token: `towerline router add cloudflare` takes another in its place",
    );
  const name = KEY_VARS[cloud] as string;
  const on = await here.targets();
  return withWrangler(here, async (wrangler) => {
    accountOf(await wrangler.accounts(), made.account);
    wrangler.account = made.account;
    const there = (await wrangler.secrets(made.worker)).filter(isKey);
    const isLeft = (its: string) =>
      on.includes(its) &&
      its !== cloud &&
      (its === GITHUB ? made.starts === true : there.includes(KEY_VARS[its] ?? ""));
    // It starts jobs on GitHub's machines when it was sent to, by a token that may.
    const unsent = on.includes(GITHUB) ? ". To have it start jobs on GitHub's machines too, send it again first" : "";
    if (there.includes(name) && !CLOUD_NAMES.some(isLeft))
      throw new Error(`it is the only key for a cloud that the standby has: it could run nothing without it${unsent}`);
    if (there.includes(name)) await wrangler.deleteSecrets(made.worker, [name]);
    const left = there.filter((one) => one !== name);
    const keys = Object.fromEntries(left.map((one) => [one, made.keys?.[one] ?? UNKNOWN]));
    writeSecret(p.cloudflare, `${JSON.stringify({ ...made, keys })}\n`);
    return there.includes(name);
  });
}

/** Waits until the standby has ended its jobs and gone, and what it did is here. */
async function untilIdle({ say, router, signal, options }: Here, anyway: string): Promise<void> {
  for (let waits = false; ; waits = true) {
    const { standby } = await router(true);
    if (standby === null) return;
    if (standby.wrong !== null)
      throw new Error(
        `its starter doesn't answer (${printable(standby.wrong)}): what its standby did last may not be here yet. ` +
          `${anyway} deletes it all the same`,
      );
    if (!standby.owes) return;
    if (!waits) say(`Waiting for the standby to end its jobs, and to give back what it did (${anyway} doesn't wait)…`);
    await unlessStopped(Bun.sleep(options.pollMs ?? POLL_MS), signal);
  }
}

const ACCOUNT_VAR = "CLOUDFLARE_ACCOUNT_ID";
const PACKAGES_VAR = "TOWERLINE_NPM";

/** Its user has several accounts, and none was asked for. */
export class Several extends Error {
  constructor(readonly accounts: readonly Account[]) {
    const each = accounts.map(({ id, name }) => `  ${id}  ${printable(name)}`).join("\n");
    super(`you have several accounts there: say which with \`--account <id>\`\n${each}`);
  }
}

/** The account to work in: the one that was asked for, or the only one. */
function accountOf(all: readonly Account[], asked: string | undefined): Account {
  const [only, another] = asked === undefined ? all : all.filter(({ id }) => id === asked);
  // A token may say nothing of its accounts.
  if (asked !== undefined && all.length === 0) return { id: asked, name: asked };
  if (only !== undefined && another === undefined) return only;
  if (asked !== undefined) throw new Error(`wrangler isn't signed in to the account ${printable(asked)}`);
  if (only === undefined) throw new Error(`wrangler doesn't say in which account: \`--account <id>\` does`);
  throw new Several(all);
}

/** A Worker's name: this machine's in it, for a person to know it by, and no other's. */
function workerName(machine: string): string {
  const its = machine
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return ["towerline", ...(its === "" ? [] : [its]), randomBytes(3).toString("hex")].join("-");
}

function nothingToRun({ missing }: Heard): string {
  if (missing.length === 0) return "no project of this machine watches a branch (`watch:` in its `towerline.yml`)";
  return missing.map(({ project, why }) => `${printable(project)}: ${printable(why)}`).join("; ");
}

/** How long a token made with `tokenPage` lives, in days: the longest that GitHub has, but for ever. */
export const TOKEN_DAYS = 366;

/** Where a token for a standby is made, with all of it filled in but the repositories: a person chooses these there. */
export interface TokenPage {
  page: string;
  /** The repositories to choose, as GitHub names them: of the owner of the most of them, as a token is for one owner's. */
  only: readonly string[];
  /** Those of the others. */
  elsewhere: readonly string[];
}

export function tokenPage({ all: { hears }, starts }: Wanted): TokenPage {
  const all = hears.map(({ repo }) => slugOf(repo));
  const owners = Map.groupBy(all, (slug) => slug.split("/")[0] as string);
  const [[owner, only] = ["", all], ...others] = [...owners].sort(([, a], [, b]) => b.length - a.length);
  const page = new URL("https://github.com/settings/personal-access-tokens/new");
  const filled = {
    ...{ name: "Towerline standby", target_name: owner, expires_in: String(TOKEN_DAYS) },
    ...{ contents: "read", statuses: "write", ...(starts ? { actions: "write" } : {}) },
  };
  for (const [name, value] of Object.entries(filled)) page.searchParams.set(name, value);
  return { page: String(page), only, elsewhere: others.flatMap(([, slugs]) => slugs) };
}

/** A repository as GitHub names it. */
export const slugOf = (repo: string): string => githubRepo(repo) ?? printable(repo);

/** What Cloudflare charges for a container: no amount is said here, as it depends on how long one is there, and is theirs to change. */
export const PRICES = "https://developers.cloudflare.com/containers/platform/pricing/";

/** Where the keys go, said before any is asked for. */
export const KEPT =
  "The keys that the standby needs are kept as secrets of a Worker in your Cloudflare account. Cloudflare shows them to nobody, " +
  "but whoever may change Workers there can get them, and so can the programs that it installs in its container: Towerline " +
  "and your providers' command lines. So give it keys of its own, which you can revoke. This machine believes how the standby's " +
  "jobs ended and what they gave: whoever may change what runs in that account can change that too";

/** A GitHub token that is good for nothing of what the standby would hear. */
export class TokenError extends Error {}

/** What a standby with this token hears of what the last one hears or would. Throws when it is good for none of it. */
export async function heardWith(
  { options: { fetcher } }: Here,
  { all: view, starts }: Wanted,
  token: string,
): Promise<Heard> {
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
