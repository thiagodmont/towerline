import type { RouterView } from "../beats.ts";
import type { Io } from "../cli.ts";
import { ensureAgent } from "../client.ts";
import { providerKey } from "../keys.ts";
import { folder, paths } from "../paths.ts";
import { printable } from "../printable.ts";
import { lookNow, routerView } from "../routerview.ts";
import { GITHUB } from "../routing.ts";
import { starter } from "../service.ts";
import type { System } from "../system.ts";
import {
  alone,
  type Heard,
  type Here,
  heardWith,
  KEPT,
  type Key,
  keysWith,
  lookAt,
  removeAll,
  removeKey,
  type SetUpOptions,
  send,
  slugOf,
  TOKEN,
  TokenError,
  unlessStopped,
  type Wanted,
  wantedOf,
  withWrangler,
} from "./setup.ts";

/*
 * `towerline router add cloudflare` and `remove cloudflare` (docs/plan/cloudflare.md › Setting it up): what is asked of a
 * person in a terminal, and what is said to them. The work itself is in `setup.ts`.
 */

/** Does `work` on this machine, with its terminal: it stops as this process is asked to. */
async function here<T>(io: Io, sys: System, options: SetUpOptions, work: (its: Here) => Promise<T>): Promise<T> {
  const dir = folder(sys.env, sys.platform, sys.home);
  const p = paths(dir);
  const stopping = new AbortController();
  const unheard = sys.onSignal(() => stopping.abort(new Error("stopped")));
  const { signal } = stopping;
  try {
    const its: Here = {
      ...{ p, sys, signal, options },
      say: (line) => io.err(`${line}\n`),
      router: (ask) => routerView(dir, sys, ask),
      // Asked of one that answers: with none, no cloud would seem to be on.
      targets: async () => {
        const { targets = [] } = await ensureAgent(dir, { self: sys.self, start: starter(sys), signal });
        return targets.map(({ name }) => name);
      },
      looks: () => lookNow(dir, signal),
    };
    return await alone(p, () => work(its));
  } finally {
    unheard();
  }
}

export interface AddOptions extends SetUpOptions {
  account?: string;
  yes?: boolean;
}

/** Sets a standby up on Cloudflare, or sends what is there anew. Whether it is ready to take over. */
export function addCloudflare(io: Io, sys: System, { account, yes, ...options }: AddOptions): Promise<boolean> {
  return here(io, sys, options, async (its) => {
    const wanted = await wantedOf(its, account);
    return withWrangler(its, async (wrangler) => {
      const found = await lookAt(its, wrangler, wanted, account);
      its.say(KEPT);
      const { given, heard = wanted.now } = await ask(its, wanted, found.there, io, sys);
      const names = keysWith(wanted, found, given);
      its.say(
        plan({
          account: found.account.name,
          worker: found.worker,
          isNew: wanted.made === undefined,
          view: heard,
          names,
        }),
      );
      if (yes !== true) {
        if (!sys.terminal("stdin")) throw new Error("`--yes` says yes to that, where nobody can be asked");
        io.err("Go on? [y/N] ");
        const answer = await unlessStopped(sys.line(), its.signal);
        if (!/^\s*y(es)?\s*$/i.test(answer ?? "")) throw new Error("nothing was made");
      }
      return send(its, wrangler, wanted, found, given, heard);
    });
  });
}

export interface RemoveOptions extends SetUpOptions {
  force?: boolean;
}

/** Deletes all that `addCloudflare` made, once nothing of what the standby did is there only. */
export function removeCloudflare(io: Io, sys: System, { force, ...options }: RemoveOptions): Promise<void> {
  return here(io, sys, options, (its) => removeAll(its, force === true));
}

/** Deletes the key of a cloud that the standby has there. */
export function removeCloudflareKey(io: Io, sys: System, cloud: string, options: SetUpOptions): Promise<void> {
  return here(io, sys, options, async (its) => {
    const was = await removeKey(its, cloud);
    its.say(
      was
        ? `✓ The key of ${cloud} is deleted there. A push with a job that runs only on ${cloud} waits for this machine now`
        : `The standby has no key of ${cloud}`,
    );
    if (was) its.say("The key itself still works: revoke it if you made it for the standby");
  });
}

/** How long a token made with the link below lives, in days: the longest that GitHub has, but for ever. */
const TOKEN_DAYS = 366;

/** What token to make, and the page where that is filled in: for the owner of the most of them, as each is for one owner's. */
function tokenText({ all: { hears }, starts }: Wanted): string {
  const all = hears.map(({ repo }) => slugOf(repo));
  const owners = Map.groupBy(all, (slug) => slug.split("/")[0] as string);
  const [[owner, its] = ["", all], ...others] = [...owners].sort(([, a], [, b]) => b.length - a.length);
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

/**
 * The keys that are given now, by the name they have there: from the environment, or typed. A GitHub token is tried at once
 * (`heardWith`), as its page is still open then: what the standby hears with it. One that was typed and is good for nothing is
 * asked for again.
 */
async function ask(
  its: Here,
  wanted: Wanted,
  there: readonly string[],
  io: Io,
  sys: System,
): Promise<{ given: Record<string, string>; heard?: Heard }> {
  const given: Record<string, string> = {};
  let heard: Heard | undefined;
  const { say, signal } = its;
  const person = (["stdin", "stderr"] as const).every((stream) => sys.terminal(stream));
  const takes = async (name: string, value: string) => {
    if (name === TOKEN) {
      heard = await unlessStopped(heardWith(its, wanted, value), signal);
      say(`✓ GitHub takes it, for ${heard.hears.map(({ repo }) => slugOf(repo)).join(", ")}`);
    }
    given[name] = value;
  };
  const types = async (key: Key, none: string) => {
    const { cloud, name } = key;
    const what = name === TOKEN ? tokenText(wanted) : `An API key of ${cloud}'s`;
    const how = `It isn't shown as you type it${none === "" ? "" : `; ${none}`}: `;
    io.err(`${what}.\n${how}`);
    while (given[name] === undefined) {
      const typed = await sys.secret(signal);
      say("");
      signal.throwIfAborted();
      if (typed === undefined) throw new Error("nothing was made");
      const value = typed.trim();
      if (value === "") return;
      say("Got it");
      try {
        await takes(name, value);
      } catch (error) {
        if (!(error instanceof TokenError)) throw error;
        io.err(`${error.message}\nPaste another, or press Ctrl-C to stop. ${how}`);
      }
    }
  };
  const all = async () => {
    for (const key of wanted.keys) {
      const { cloud, name, variable } = key;
      const has = there.includes(name);
      const isToken = name === TOKEN;
      const is = isToken ? "The GitHub token" : `${cloud}'s API key`;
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
