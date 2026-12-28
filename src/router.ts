import { type RouterView, type StandbyPlace, type StandbyView, UNNAMED, WATCHES_NONE, whyNotLent } from "./beats.ts";
import { EXIT, type Io } from "./cli.ts";
import { addCloudflare, removeCloudflare, removeCloudflareKey } from "./cloudflare/command.ts";
import { type Made, readMade, type SentKey, sentKeys } from "./cloudflare/made.ts";
import type { SetUpOptions } from "./cloudflare/setup.ts";
import { ago } from "./history.ts";
import { folder, paths } from "./paths.ts";
import { printable } from "./printable.ts";
import { routerView } from "./routerview.ts";
import { CLOUD_NAMES, GITHUB, isCloudflare, MACHINE_NAME } from "./routing.ts";
import { changeStandby } from "./standbycommand.ts";
import { lends, pauses } from "./starterfile.ts";
import type { System } from "./system.ts";
import { VERSION } from "./version.ts";
import { jobsThere, stoodText, tokenText } from "./views.ts";

/*
 * `towerline router` (docs/plan/cloudflare.md › Setting it up): how the pushes of the watched branches are routed, by this
 * machine or, while it is away, by its standby.
 */

const USAGE = [
  "usage: towerline router [status] [--json] | router hand-over [--keep-working] | router take-back | router pause | router resume",
  "router add cloudflare [--account <id>] [--yes] | router add <machine> [--yes] | router use cloudflare|<machine>",
  "router remove cloudflare|<machine> [--force]",
  `router keys | router keys remove <${CLOUD_NAMES.join("|")}>`,
].join(" | ");

/** What was asked, or nothing when it isn't one of these. */
type Asked =
  | { what: "status"; json: boolean }
  | { what: "pause" | "resume" | "take-back" }
  | { what: "hand-over"; works: boolean }
  | { what: "keys"; remove?: string }
  | { what: "add"; on: string | null; account?: string; yes: boolean }
  | { what: "use"; on: string | null }
  | { what: "remove"; on: string | null; force: boolean };

/** Where a standby is: Cloudflare, as null, or a machine, by its name. */
const placeIn = (word: string): string | null => (isCloudflare(word) ? null : word);

function parse(args: readonly string[]): Asked | undefined {
  const [what = "status", ...rest] = args[0] === "--json" ? ["status", ...args] : args;
  const isPlaced = what === "add" || what === "use" || what === "remove";
  const flags = isPlaced ? rest.slice(1) : rest;
  // One that has no name here any more is called so, and can be let go.
  const isNamed = MACHINE_NAME.test(rest[0] ?? "") || (what === "remove" && rest[0] === UNNAMED);
  if (isPlaced && !isNamed) return undefined;
  const on = placeIn(rest[0] ?? "");
  const isOnly = (flag: string) => flags.every((one) => one === flag) && flags.length <= 1;
  if (what === "status" && isOnly("--json")) return { what, json: flags.length === 1 };
  if (what === "pause" || what === "resume" || what === "take-back") return flags.length === 0 ? { what } : undefined;
  if (what === "hand-over") return isOnly("--keep-working") ? { what, works: flags.length === 1 } : undefined;
  if (what === "keys") {
    const [remove, cloud = "", ...more] = rest;
    if (remove === undefined) return { what };
    return remove === "remove" && CLOUD_NAMES.includes(cloud) && more.length === 0
      ? { what, remove: cloud }
      : undefined;
  }
  if (what === "use") return flags.length === 0 ? { what, on } : undefined;
  if (what === "remove" && isOnly("--force")) return { what, on, force: flags.length === 1 };
  if (what !== "add") return undefined;
  if (on !== null) return isOnly("--yes") ? { what, on, yes: flags.length === 1 } : undefined;
  const at = flags.indexOf("--account");
  const [, account] = at < 0 ? [] : flags.splice(at, 2);
  if ((at >= 0 && !/^[0-9a-f]{32}$/.test(account ?? "")) || !isOnly("--yes")) return undefined;
  return { what, on, yes: flags.length === 1, ...(account === undefined ? {} : { account }) };
}

export async function router(
  args: readonly string[],
  io: Io,
  sys: System,
  now: () => number = Date.now,
  options: SetUpOptions = {},
): Promise<number> {
  const asked = parse(args);
  if (asked === undefined) {
    io.err(`towerline router: ${USAGE}\n`);
    return EXIT.usage;
  }
  const dir = folder(sys.env, sys.platform, sys.home);
  try {
    const { pollMs } = options;
    const how = pollMs === undefined ? {} : { pollMs };
    if (asked.what === "use" || ("on" in asked && asked.on !== null)) {
      const { what, on } = asked;
      const force = asked.what === "remove" && asked.force;
      const yes = asked.what === "add" && asked.yes;
      const isReady = await changeStandby(io, sys, { what, on, ...(force ? { force } : {}) }, { yes, ...how });
      return isReady ? EXIT.ok : EXIT.error;
    }
    if (asked.what === "add") return (await addCloudflare(io, sys, { ...asked, ...options })) ? EXIT.ok : EXIT.error;
    if (asked.what === "remove") await removeCloudflare(io, sys, { ...asked, ...options });
    else if (asked.what === "keys") {
      if (asked.remove !== undefined) await removeCloudflareKey(io, sys, asked.remove, options);
      else if (readMade(paths(dir).cloudflare) === undefined)
        throw new Error("this machine has set up no standby on Cloudflare");
      // As it is kept, not by the agent: that may be another Towerline's still, just after an upgrade.
      else io.out(keysText(sentKeys(paths(dir).cloudflare), now()));
    } else if (asked.what === "status") {
      let view = await routerView(dir, sys);
      // It may have been set up a moment ago, or the agent has just started: it hasn't heard of it yet.
      const { standby } = view;
      if (standby === null || (standby.heard === null && standby.wrong === null))
        view = await routerView(dir, sys, true);
      const made = readMade(paths(dir).cloudflare);
      io.out(asked.json ? `${JSON.stringify(view)}\n` : routerText(view, now(), made));
    } else if (asked.what === "hand-over") {
      io.err(await handOver(asked.works, dir, sys, now));
    } else if (asked.what === "take-back") {
      io.err(await takeBack(dir, sys));
    } else {
      const paused = asked.what === "pause";
      pauses(paths(dir).starter, paused);
      const { standby } = await told(dir, sys, paused ? "it is paused here" : "it is resumed here");
      const coming = standby?.owes === true ? ", and what it did comes back once none of its jobs runs" : "";
      io.err(
        paused
          ? `✓ The standby takes over no more, until \`towerline router resume\`${coming}\n`
          : "✓ The standby takes over again while this machine is away\n",
      );
    }
    return EXIT.ok;
  } catch (error) {
    io.err(`towerline router: ${(error as Error).message}\n`);
    return EXIT.error;
  }
}

/** How it is once its starter was told what changed. `kept`: what holds here already, when it can't be told now. */
async function told(dir: string, sys: System, kept: string): Promise<RouterView> {
  const later = (why: string) =>
    new Error(`${kept}, but the standby's starter doesn't know yet, and is told once it answers: ${printable(why)}`);
  const view = await routerView(dir, sys, true).catch((error: Error) => {
    throw later(error.message);
  });
  if (view.standby !== null && view.standby.wrong !== null) throw later(view.standby.wrong);
  return view;
}

/** Takes the pushes back that were handed over: what there is to say of it. */
async function takeBack(dir: string, sys: System): Promise<string> {
  const { standby } = await routerView(dir, sys, true);
  lends(paths(dir).starter, undefined);
  if ((standby?.lent ?? null) === null) return "✓ New pushes aren't handed over\n";
  await told(dir, sys, "your new pushes are taken back here");
  return "✓ New pushes are this machine's again in a minute. What the standby did is here once none of its jobs runs\n";
}

/**
 * Hands the pushes over to the standby though this machine is there: what there is to say of it. `works`: this one goes on running
 * jobs, which that one gives it.
 */
async function handOver(works: boolean, dir: string, sys: System, now: () => number): Promise<string> {
  const file = paths(dir).starter;
  const { standby, hears, missing } = await routerView(dir, sys, true);
  // After an upgrade the agent from before it runs until its jobs have ended, and would do nothing of this.
  if (standby !== null && standby.works === undefined)
    throw new Error("the agent is from before this: `towerline agent restart` has this version's take over");
  const lent = standby?.lent ?? null;
  const [runs, waits] = [
    "This machine goes on running jobs: the standby gives it those that it has room for",
    "What runs here goes on to its end. A job that only this machine can run waits until then",
  ];
  if (lent !== null) {
    const already = `✓ New pushes are the standby's already, for ${ago(now() - lent)}\n`;
    if (standby?.works === works) return already;
    lends(file, lent, works);
    await told(dir, sys, works ? "this machine is to go on running jobs" : "this machine is to be given no more jobs");
    return `${already}  ${works ? runs : waits}\n`;
  }
  const why = whyNotLent({ standby, hears });
  if (why !== undefined) throw new Error(printable(why));
  lends(file, now(), works);
  await told(dir, sys, "your new pushes are handed over (`towerline router take-back` undoes it)");
  const left = missing.filter(({ why }) => why !== WATCHES_NONE);
  return [
    "✓ New pushes are the standby's from now on, until `towerline router take-back`",
    `  ${works ? runs : waits}`,
    ...left.map(({ project, why }) => `  So do the pushes of ${printable(project)}: ${printable(why)}`),
    "",
  ].join("\n");
}

/** The keys that the standby has there, a line each: never more of one than its end. */
export function keysText(keys: SentKey[] | null, now: number): string {
  if (keys === null)
    return "not known: a Towerline before 0.33.0 sent them (`towerline router add cloudflare` again keeps them, and says it)\n";
  const lines = keys.map(({ cloud, ends, at }) => {
    const is = cloud === GITHUB ? "a token" : "a key";
    const which = ends === null ? (at === null ? ", whose end isn't known here" : "") : ` that ends in ${ends}`;
    return `${cloud.padEnd(9)} ${is}${which}${at === null ? "" : `, sent ${ago(now - at)} ago`}\n`;
  });
  return lines.join("");
}

/** Whose the pushes are now, how the standby is, and which projects it doesn't hear. */
export function routerText(its: RouterView, now: number, made?: Made): string {
  const { takes, standby, hears, missing } = its;
  // Neither is said by an agent from before 0.33.0, which runs until its jobs ended after an upgrade.
  const places = its.places ?? [];
  const machine = standby?.machine ?? null;
  // Something is there that no standby of this machine's is on.
  const isCut =
    made !== undefined && (standby === null || machine !== null) && places.every((its) => its.machine !== null);
  const cut = "was cut short: `towerline router add cloudflare` goes on, `router remove cloudflare` deletes it";
  if (standby === null) {
    const none = isCut ? `one ${cut}` : "none is set up";
    const all =
      places.length === 0
        ? [`standby: ${none}`]
        : [...places.map(placeText), ...(isCut ? [`one on Cloudflare ${cut}`] : [])];
    return `${["pushes: this machine's", ...all].join("\n")}\n`;
  }
  const { address, heard, lent, works, brings, wrong, stands, prepared, tokenEnds } = standby;
  // An agent from before 0.34.0 says nothing of it.
  const stood = stoodText(standby.stood ?? null, now);
  // As what that one did comes here; and they are its again once one can start, and hears any.
  const brought =
    prepared?.why != null
      ? " until its standby can start"
      : hears.length === 0
        ? " until its standby hears a push again"
        : " for a moment, as what its standby did comes here";
  const lines = [
    `pushes: ${
      takes
        ? `this machine's${lent === null ? "" : brings && wrong === null ? brought : ", while its starter doesn't answer: they are handed over"}`
        : lent !== null && wrong === null
          ? brings
            ? "this machine's in a moment, as what its standby did comes here"
            : `its standby's${stands === null ? " in a moment" : `, for ${ago(now - lent)}`}, until \`towerline router take-back\``
          : wrong !== null
            ? "this machine's once its starter answers, or a minute after it doesn't"
            : stands !== null
              ? "its standby's, and this machine's again in a minute"
              : "this machine's in a moment"
    }`,
    ...(works && !takes && !brings ? ["this machine: it runs the jobs that its standby gives it"] : []),
    `standby: ${standbyText(standby, now, hears.length === 0)}`,
    ...(stood === undefined ? [] : [`this month: it stood in for ${stood}`]),
    ...(address === null
      ? []
      : [
          `starter: ${address}${machine === null ? "" : `, on ${machine}`}${heard === null ? "" : `, which answered ${ago(now - heard)} ago`}`,
        ]),
    ...places.filter(({ inUse, why }) => !inUse || why !== null).map(placeText),
    ...(isCut ? [`one on Cloudflare ${cut}`] : []),
    ...(hears.length === 0
      ? []
      : [`hears: the pushes of ${hears.map(({ project }) => printable(project)).join(", ")}`]),
    ...missing.map(({ project, why }) => `doesn't hear: those of ${printable(project)}: ${printable(why)}`),
    ...(tokenEnds === null ? [] : [`its GitHub token ${tokenText(tokenEnds - now, machine)}`]),
  ];
  if (machine === null && made !== undefined && made.version !== VERSION)
    lines.push(
      `its starter is Towerline ${printable(made.version)}'s: \`towerline router add cloudflare\` sends this one's`,
    );
  return `${lines.join("\n")}\n`;
}

/** Of the place that isn't in use, or of what is wrong with the one that is. */
function placeText({ machine, inUse, isThere, why }: StandbyPlace): string {
  const name = machine ?? "Cloudflare";
  const but = why === null ? "" : `: ${printable(why)}`;
  if (inUse) return `on ${name}${but}`;
  if (!isThere) return `standby on ${name}: it isn't there yet${but}`;
  return `also set up: one on ${name}, which \`towerline router use ${machine ?? "cloudflare"}\` changes over to${but}`;
}

function standbyText({ wrong, paused, stands, owes, prepared }: StandbyView, now: number, isDeaf: boolean): string {
  if (wrong !== null) return `not known: its starter doesn't answer (${printable(wrong)})`;
  if (stands !== null) {
    const there = `there for ${ago(now - stands.since)}`;
    if (stands.why !== null) return `${there}, and it doesn't work: ${printable(stands.why)}`;
    const jobs = jobsThere(stands.jobs);
    return jobs === undefined ? there : `${there}: ${jobs}`;
  }
  const gives = owes ? "; what it did is on its way here" : "";
  if (paused) return `paused: it takes over no more, until \`towerline router resume\`${gives}`;
  if (prepared === null) return `not ready yet: it is being prepared${gives}`;
  if (prepared.why !== null) return `it can't start: ${printable(prepared.why)}${gives}`;
  return `ready, with Towerline ${printable(prepared.version)}${isDeaf ? ", but it hears no push" : ""}${gives}`;
}
