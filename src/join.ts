import { hostname } from "node:os";
import { hostPort, inTailscale } from "./address.ts";
import { askToJoin, findByName, parseName } from "./ask.ts";
import { RIGHT, spaced } from "./byname.ts";
import { EXIT, type Io } from "./cli.ts";
import { AgentClient, ensureAgent } from "./client.ts";
import { PREFIX, parseCode } from "./code.ts";
import { changeConfig } from "./config.ts";
import { aboutNow, apply, upgradeText } from "./configure.ts";
import { findRouters } from "./find.ts";
import { type RouterFile, readRouter } from "./link.ts";
import { atOnce, machineName } from "./machines.ts";
import { folder, type Paths, paths } from "./paths.ts";
import { install, installed, managerOf, serves, starter } from "./service.ts";
import type { System } from "./system.ts";

/** `towerline join`: this machine runs the jobs of the router whose code or name it is given, from now. */
export async function joinRouter(
  args: readonly string[],
  io: Io,
  sys: System,
  find: typeof findRouters = findRouters,
): Promise<number> {
  const [given, ...rest] = args;
  if (given?.startsWith("-") || rest.length > 0) {
    io.err(
      "towerline join: usage: towerline join [code] | join <name> (`towerline machines add` on the other machine says both)\n",
    );
    return EXIT.usage;
  }
  const dir = folder(sys.env, sys.platform, sys.home);
  const p = paths(dir);
  const person = sys.terminal("stdin") && sys.terminal("stderr");
  try {
    // Typed here, it is in no shell's history and no list of processes.
    if (given === undefined && person) io.err("The code `towerline machines add` made on the other machine: ");
    const word = given ?? (await sys.line()) ?? "";
    let router = word;
    if (given !== undefined && !given.trim().startsWith(PREFIX)) {
      const named = await byName(given, p, io, sys, person, find);
      if (named === undefined) return EXIT.error;
      router = named;
    } else {
      // Before an agent is started for it.
      const code = parseCode(router);
      if (typeof code === "string") throw new Error(code);
      io.err("The machine this code is of decides what runs here, as your user: join only one of yours.\n");
    }
    await ensureAgent(dir, { self: sys.self, start: starter(sys) });
    const { slots } = await apply(p, new AgentClient(p.socket), { router });
    const its = readRouter(p.router) as RouterFile;
    const { host } = hostPort(its.address.slice("https://".length));
    const over = inTailscale(host) ? "Tailscale" : "your network";
    io.out(`✓ Joined ${its.router?.name ?? its.address} as ${its.name}, over ${over}\n`);
    const upgrade = upgradeText(its);
    if (upgrade !== undefined) io.err(`${upgrade}\n`);
    await keepRunning(dir, io, sys, person);
    io.err(`It takes ${atOnce(slots.value)}. For more: \`towerline config set slots 2\`\n`);
    return EXIT.ok;
  } catch (error) {
    io.err(`towerline join: ${(error as Error).message}\n`);
    return EXIT.error;
  }
}

/** What was typed before a question can't be an answer to it, nor is what comes sooner than it can be read. */
const AHEAD_MS = 300;

/**
 * The code of the router called `word`, which a person let this machine have: its number typed there, and a yes here,
 * since whoever answers to that name could say that it was. Nothing when they said no.
 */
async function byName(
  word: string,
  p: Paths,
  io: Io,
  sys: System,
  person: boolean,
  find: typeof findRouters,
): Promise<string | undefined> {
  const name = parseName(word);
  if (typeof name === "string") throw new Error(name);
  if (!person)
    throw new Error("joining by name takes a person at a terminal: use the code `towerline machines add` makes");
  // What can't go with a router is said before anyone is asked.
  const { config } = changeConfig(p, { router: "https://router:1" });
  const found = await findByName(name, find);
  const asked = await askToJoin(found, machineName(hostname()), aboutNow({ slots: config.slots }));
  const number = spaced(asked.number);
  io.err(
    `${word} answers at ${hostPort(found.address.slice("https://".length)).host}. The machine you join decides what runs here, as your user.\n\n` +
      `  Type this number on ${word}: ${number}\n\nWaiting for ${word}… (2 minutes; Ctrl-C stops)\n`,
  );
  await asked.right();
  io.err(
    `It says the number was typed. Another machine could say so too, so look at the screen of ${word}.\n` +
      `Does it show "${RIGHT(asked.number)}", with this number? [y/N] `,
  );
  // No answer in time is no: the router waits no longer either.
  const answer = await Promise.race([sys.line(AHEAD_MS), Bun.sleep(asked.left()).then(() => undefined)]);
  if (/^\s*y(es)?\s*$/i.test(answer ?? "")) return asked.yes();
  await asked.no();
  io.err(
    `towerline join: nothing was joined, and nothing changed here. The code \`towerline machines add\` makes needs no number\n`,
  );
  return undefined;
}

/** Has the agent come back after a restart, when a person says so; else says how. It joined, whatever comes of this. */
async function keepRunning(dir: string, io: Io, sys: System, person: boolean): Promise<void> {
  if (serves(sys, dir)) return;
  const say = (text: string) => io.err(`${text}\n`);
  const manager = managerOf(sys);
  // A service installed is another folder's agent: this one isn't put in its place.
  if (manager === undefined || installed(sys) !== undefined || (await manager.missing()) !== undefined) {
    return say("Its agent runs until this machine restarts, or your session ends: keep `towerline agent` open here.");
  }
  const how = "`towerline agent install` keeps it running after a restart.";
  if (!person) return say(how);
  io.err("Keep it running after a restart? [Y/n] ");
  const answer = await sys.line();
  if (answer === undefined || !/^\s*(y(es)?)?\s*$/i.test(answer)) return say(how);
  try {
    await install(sys, dir, { say });
    say("✓ Runs as a service");
  } catch (error) {
    say(`It couldn't be made a service: ${(error as Error).message}`);
  }
}
