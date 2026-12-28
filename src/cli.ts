import { existsSync } from "node:fs";
import { type Agent, AlreadyRunning, startAgent } from "./agent.ts";
import type { AgentInfo } from "./api.ts";
import { forgetSignIns, signInHome } from "./boat.ts";
import { AgentClient, ensureAgent, jobsText, stopAgent, unansweringText } from "./client.ts";
import { CHECK_MS, CloudSettings, sizeText, TARGETS_VAR } from "./clouds.ts";
import { command, dashboard, machines, report } from "./commands.ts";
import { readConfig } from "./config.ts";
import { configure } from "./configure.ts";
import { contain, noContainers } from "./container.ts";
import { type Unopened, unopenedText } from "./folders.ts";
import { importWorkflow } from "./import.ts";
import { jobs } from "./jobs.ts";
import { joinRouter } from "./join.ts";
import { keychain } from "./keychain.ts";
import { keysOf, type ProviderKey, savedText } from "./keys.ts";
import { keys } from "./keyscommand.ts";
import { standby } from "./load.ts";
import { menu } from "./menu.ts";
import type { Target } from "./model.ts";
import { networkText } from "./network.ts";
import { folder, ownFolder, paths } from "./paths.ts";
import { pullRequest } from "./pulls.ts";
import { rerun } from "./rerun.ts";
import { roleOf, roleText } from "./role.ts";
import { router } from "./router.ts";
import { CLOUD_NAMES, fullText, type KnownTarget, keysHere, LOCAL } from "./routing.ts";
import { printable, run } from "./run.ts";
import { Saving } from "./saving.ts";
import {
  asksAgain,
  asksAgainText,
  install,
  installed,
  managerOf,
  marked,
  serves,
  serviceOf,
  slowed,
  startedBy,
  starter,
  uninstall,
} from "./service.ts";
import { steps } from "./steps.ts";
import { realSystem, type System } from "./system.ts";
import { CLOUD_TARGETS, type CloudTargetKind, savedIn } from "./targets.ts";
import { VERSION } from "./version.ts";
import { wait } from "./wait.ts";

/** Where a command writes: results to `out`, messages to `err`. */
export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
}

/**
 * Exit codes: 0 ok, 1 an error, 2 a mistake in how it was called, 3 (`wait`) that it can't be known. 75 (`EX_TEMPFAIL`)
 * is the agent's when it stops to be started again: its service starts it again on any exit but 0.
 */
export const EXIT = { ok: 0, error: 1, usage: 2, unknown: 3, restart: 75 } as const;

const HELP = `towerline: one queue for every project's CI jobs

Usage:
  towerline run [--name N] [--weight W] [--project P] [--log] -- <command>
                                                        wait for a slot, run the command here, exit with its
                                                        code (125: Towerline failed; 127: no such command);
                                                        --log keeps its output (but not a terminal's) as its log
  towerline run --job <workflow>/<job> [--on T] […]     a job of the project's .towerline/workflows (GitHub
                                                        Actions' syntax), and those it needs: each matrix entry
                                                        waits for a slot, then its steps run here; or a job of
                                                        .towerline/towerline.yml with \`run:\` (one command).
                                                        towerline.yml says its targets, weight and env (--on:
                                                        its targets, this once; --on here: this machine; --on
                                                        phone: your machine of that name, and no other)
  towerline run --job <workflow>/<job> --container <image> […]
                                                        the same, its steps in a container of their own on
                                                        this machine, with nothing else of it, removed at the
                                                        end (\`container:\` in towerline.yml: each time)
  towerline run --set <name> [--detach] […]             the jobs of a set in .towerline/towerline.yml, at the
                                                        same time where there is room: all of them, exiting
                                                        with the first failure's code
  towerline jobs [--json]                               the project's jobs, where each may run, and whether it
                                                        runs here
  towerline import <workflow file>                      copy a workflow (.github/workflows/ci.yml) into
                                                        .towerline/workflows, and list what can't run here
  towerline ls [--json]                                 what runs and waits, by target
  towerline status <job> [--json]                       one job (its id, or the start of it)
  towerline logs <job> [--follow]                       a job's log, when its target keeps one
  towerline files <job> [--json]                        the files its steps kept (\`actions/upload-artifact\`), such
                                                        as a test report, and where they are
  towerline cancel <job>                                cancel a waiting job, or stop a running one
  towerline wait [--commit C] [--timeout 30m] [--json]  wait until the jobs of HEAD's commit (or C's) ended, saying
                                                        how each did: exit code 0 when all passed, 1 when one
                                                        didn't, 3 when it can't be known (no job came, the time
                                                        ran out)
  towerline rerun <job> [--on TARGET]                   run a job again for its commit, in the background
  towerline rerun --failed [--commit C] [--on TARGET]   run the jobs of HEAD's commit (or C's) that didn't pass again,
                                                        with the results of those that did
  towerline history [--project P] [--name N] [--state S[,S…]] [--since 7d] [-n 20] [--json]
                                                        the jobs that ended, newest first: how long they waited
                                                        and ran, against their usual time
  towerline stats [--project P] [--since 7d] [--json]   each job's runs, share passed, p50, p90 and trend
  towerline signals [--project P] [--since 7d] [--json] the patterns that cost time: waiting for a slot or a
                                                        lock, flaky runs, the same commit passed again, runs
                                                        canceled (or replaced) after half their usual time
  towerline dashboard [<page>] [--no-open] [--no-start] the dashboard in the browser: runs, a run's log and
                                                        timeline (its address, with its key, on stdout), at a
                                                        page of it (runs, queue, machines…)
  towerline config [--json]                             this machine's settings (config.json): its slots, its
                                                        cloud targets, and the variables its providers' keys
                                                        are in
  towerline config set slots 2                          change one: slots, targets (a list: github,boat;
                                                        none), most.<target> (how many jobs at once),
                                                        size.instabox (8x16), all taken at once, or
                                                        keys.<provider> (a variable's name), which needs an
                                                        agent restart
  towerline config add targets boat                     turn a cloud target on, leaving the others as they are
                                                        (\`remove\`: off)
  towerline keys [--json]                               each provider's API key that this machine has: where it
                                                        is, and how it ends
  towerline keys set <provider>                         save one here, and use it at once: it is typed, never
                                                        an argument, and tried first (instabox, boat, celesto)
  towerline keys test <provider>                        whether a job could run with the one saved, now
  towerline keys remove <provider>                      forget it: its variable's is used again, or its CLI's
                                                        own sign-in
  towerline config set listen [192.168.1.10]            let other machines of yours connect here, to run this
                                                        one's jobs: at its address on this network and on
                                                        Tailscale, or at those you give, with commas
                                                        (\`machines add\` does it when nothing listens)
  towerline config unset <setting>                      back to its default
  towerline machines [--json]                           every machine of yours that shares this queue: how it
                                                        is, and what it does
  towerline machines add [name]                         what to run on another machine to have it take jobs
                                                        here (its code works once, for 15 minutes), and, in a
                                                        terminal, when it is connected
  towerline machines add [name] --may-push              the same, for one whose pushes run on this machine too
  towerline machines add [name] --only <project>        the same, for one that runs only this project's jobs
                                                        (several: \`--only\` for each)
  towerline machines limit <name> <project>... | --off  the projects a machine may run, from now: it is sent
                                                        no other's code (a project by its name, owner/repo,
                                                        its address, or . for this folder's); --off: any
  towerline machines label <name> <label>... | --off    what a machine has (\`chrome\`), this one too: all its
                                                        labels, in place of those it had; --off: none
  towerline machines slots <name> <number> | --off      use at most so many of a machine's slots, this one's
                                                        too; --off: all it has
  towerline machines pause <name> [--end]               give it no job until \`machines resume <name>\`: what it
                                                        runs goes on to its end, or is ended now
  towerline machines rename <name> <new name>           call one otherwise, this one too, even while it runs jobs
  towerline machines remove <name> | --all              that machine may connect no more; or none may, and this
                                                        one gets a new certificate
  towerline join [code]                                 run the jobs of the machine whose \`machines add\` made
                                                        this code (asked for when you give none)
  towerline join <name>                                 the same with no code, while that machine waits: type
                                                        there the number this one shows
  towerline router [status] [--json]                    whose the pushes of the watched branches are now, this
                                                        machine's or its standby's, and how that one is
  towerline router hand-over | take-back                its standby takes the new pushes now, though this
                                                        machine is there (--keep-working: which runs jobs that
                                                        that one gives it); they are this one's again
  towerline router pause | resume                       its standby takes over no more; it does again
  towerline router add cloudflare                       set a standby up in your Cloudflare account: a second agent,
                                                        there while this machine is away, that runs what is pushed
                                                        meanwhile on your clouds (again: send it anew)
  towerline router add <machine>                        have one of your machines host it instead: one that is
                                                        always on, with its own sign-ins
  towerline router use cloudflare|<machine>             with one set up on each, which of the two is in use
  towerline router remove cloudflare|<machine>          delete the one there, once what it did is here
  towerline router keys                                 which keys it has there, by the end of each; \`keys
                                                        remove <cloud>\` deletes one
  towerline agent                                       run the agent here until stopped (the CLI starts it
                                                        when it's needed)
  towerline agent status [--json]                       whether the agent runs (exit code 1 when it doesn't)
  towerline agent restart                               restart the agent once its jobs end (new runs wait for
                                                        it): after a change to its cloud targets, for instance
  towerline agent install | uninstall                   keep the agent running, as a service, or stop
  towerline menu [--stop]                               Towerline's icon in the menu bar: what runs and waits,
                                                        each job's log, cancel (macOS)
  towerline --version                                   this version

`;

/** Runs the command line \`args\` (without the program's name) and says the exit code. */
export async function cli(args: readonly string[], io: Io, sys: System = realSystem()): Promise<number> {
  const [first] = args;
  if (first === undefined || first === "--help" || first === "-h" || first === "help") {
    io.out(HELP);
    return EXIT.ok;
  }
  if (first === "--version" || first === "-v") {
    io.out(`${VERSION}\n`);
    return EXIT.ok;
  }
  if (first === "run") return run(args.slice(1), io, sys);
  if (first === "jobs") return jobs(args.slice(1), io, sys);
  if (first === "import") return importWorkflow(args.slice(1), io, sys);
  // A job's steps, as `towerline run --job` runs them in its slot: not for people to run.
  if (first === "steps") return steps(args.slice(1), io, sys);
  // Those steps in a container of their own: not for people to run.
  if (first === "contain") return contain(args.slice(1), io, sys);
  // What whoever keeps a standby fills its folder with, and asks its agent: not for people to run.
  if (first === "standby") return standby(args.slice(1), io, sys);
  // A pull request's jobs, in the dispatcher's run GitHub starts for it: not for people to run either.
  if (first === "pull-request") return pullRequest(args.slice(1), io, sys);
  if (first === "ls" || first === "status" || first === "logs" || first === "files" || first === "cancel") {
    return command(first, args.slice(1), io, sys);
  }
  if (first === "history" || first === "stats" || first === "signals") return report(first, args.slice(1), io, sys);
  if (first === "wait") return wait(args.slice(1), io, sys);
  if (first === "rerun") return rerun(args.slice(1), io, sys);
  if (first === "dashboard") return dashboard(args.slice(1), io, sys);
  if (first === "machines") return machines(args.slice(1), io, sys);
  if (first === "join") return joinRouter(args.slice(1), io, sys);
  if (first === "router") return router(args.slice(1), io, sys);
  if (first === "keys") return keys(args.slice(1), io, sys);
  if (first === "config") return configure(args.slice(1), io, sys);
  if (first === "agent") return agent(args.slice(1), io, sys);
  if (first === "menu") return menu(args.slice(1), io, sys);
  io.err(`towerline: unknown command \`${first}\`: see \`towerline --help\`\n`);
  return EXIT.usage;
}

async function agent(args: readonly string[], io: Io, sys: System): Promise<number> {
  const dir = folder(sys.env, sys.platform, sys.home);
  const [sub, ...rest] = args;
  const options = sub === "status" ? ["--json"] : [];
  const unknown = rest.find((a) => !options.includes(a));
  const json = rest.includes("--json");
  if (unknown !== undefined) {
    io.err(`towerline agent: unknown option \`${unknown}\`: see \`towerline --help\`\n`);
    return EXIT.usage;
  }
  try {
    switch (sub) {
      case undefined:
        return await serve(dir, io, sys);
      case "status":
        return await status(dir, json, io, sys);
      case "restart":
        return await restart(dir, io, sys);
      case "install":
        io.out(`${await install(sys, dir, { say: (text) => io.err(`towerline agent: ${text}\n`) })}\n`);
        return EXIT.ok;
      case "uninstall":
        io.out(`${await uninstall(sys, dir, { say: (text) => io.err(`towerline agent: ${text}\n`) })}\n`);
        return EXIT.ok;
      default:
        io.err(`towerline agent: unknown command \`${sub}\`: see \`towerline --help\`\n`);
        return EXIT.usage;
    }
  } catch (error) {
    io.err(`towerline agent: ${(error as Error).message}\n`);
    return EXIT.error;
  }
}

/** What an agent's environment and its `config.json` say of its clouds, now. */
const cloudSettings = (env: System["env"], dir: string) =>
  new CloudSettings(env, readConfig(paths(dir)), paths(dir).config);

/**
 * The targets the agent has besides this machine: one for each cloud that Towerline has, there while `clouds` say that it
 * is on, so that one can be turned on or off as the agent runs. Those that are on are checked once before it takes jobs,
 * all at once: the run that started the agent waits for it.
 */
export async function cloudTargets(
  env: System["env"],
  io: Io,
  dir: string,
  {
    kinds = CLOUD_TARGETS,
    clouds = cloudSettings(env, dir),
    saving,
    keyOf = keysOf(env, dir),
  }: {
    kinds?: Readonly<Record<string, CloudTargetKind>>;
    clouds?: CloudSettings;
    saving?: Saving | undefined;
    keyOf?: ((name: string) => ProviderKey) | undefined;
  } = {},
): Promise<Target[]> {
  for (const name of clouds.names()) {
    if (Object.hasOwn(kinds, name)) continue;
    io.err(`towerline agent: no target is called \`${name}\` (${TARGETS_VAR}, or config.json's targets): left out\n`);
  }
  const saved = saving === undefined ? {} : { saved: () => saving.saved() };
  const targets = Object.entries(kinds).map(([name, kind]) => {
    const target = kind.make({ env, version: VERSION, dir, keyOf, clouds, ...saved });
    target.off = () => !clouds.isOn(name);
    return target;
  });
  const on = targets.filter((target) => target.off?.() !== true);
  await Promise.race([Promise.all(on.map((target) => target.check?.())), Bun.sleep(CHECK_MS)]);
  for (const target of on) {
    const why = target.unavailable?.();
    if (why !== undefined) io.err(`towerline agent: \`${target.name}\` can't run jobs now: ${why}\n`);
  }
  return targets;
}

/**
 * `towerline agent`: serves the queue until this process is asked to stop, or the agent leaves (`Leaving`): exit code
 * 75 then when it is to be started again, so its service is.
 */
async function serve(dir: string, io: Io, caller: System): Promise<number> {
  // Towerline's folder is its own from here: the one it was started from may be deleted (a worktree), and a program
  // started from a folder that is gone may not run (an upgrade's binary doesn't). Those it starts are told where
  // Towerline's folder is by its whole path: one given from the caller's folder would lead elsewhere now.
  ownFolder(paths(dir));
  caller.enter(dir);
  // A standby's git has settings of its own (`load`), and what it does outside waits until it is saved elsewhere.
  const stands = existsSync(paths(dir).standby);
  const its = stands ? { GIT_CONFIG_GLOBAL: paths(dir).gitconfig, GIT_TERMINAL_PROMPT: "0" } : {};
  const saving = stands ? new Saving() : undefined;
  const sys: System = { ...caller, cwd: dir, env: { ...caller.env, TOWERLINE_HOME: dir, ...its } };
  let running: Agent;
  // Boat's sign-in with a key, this process's alone: kept while it serves, deleted when it leaves.
  const signIn = signInHome(paths(dir).boat);
  try {
    const agentOf = { env: sys.env, version: VERSION, dir };
    // A standby has the keys that whatever hosts it gives it, or is told which can't be read, and saves none: its folder is lost.
    const its = await savedIn(agentOf, sys.platform === "darwin" && !stands ? keychain(dir) : undefined);
    const clouds = cloudSettings(sys.env, dir);
    const targets = await cloudTargets(sys.env, io, dir, { clouds, saving, keyOf: its.keyOf });
    running = startAgent({
      dir,
      targets,
      keys: stands ? undefined : its.keys,
      keyOf: its.keyOf,
      clouds,
      saving,
      self: sys.self,
      env: sys.env,
      service: startedBy(sys.env),
      // The watched branches' new commits run as a `towerline run --detach` of this program.
      branches: { self: sys.self, env: sys.env },
      // A compiled binary is watched for an upgrade; Bun running the source isn't (it changes as it's worked on).
      ...(sys.self.length === 1 ? { watch: { program: sys.self[0] as string } } : {}),
    });
    // Serving: the sign-ins of agents gone (and of a key no longer given) go.
    forgetSignIns(paths(dir).boat, signIn);
  } catch (error) {
    forgetSignIns(paths(dir).boat, undefined, signIn);
    if (!(error instanceof AlreadyRunning)) throw error;
    // Not a failure: the queue is served. Its service, too, leaves it there (the agent is started again only on a failure).
    const info = await new AgentClient(paths(dir).socket).info();
    io.err(`towerline agent: already running${info === undefined ? "" : ` (pid ${info.pid})`}, on ${dir}\n`);
    return EXIT.ok;
  }
  io.err(`towerline agent: serving ${running.socket} (pid ${process.pid})\n`);
  if (running.abandoned.length > 0) {
    const ended = running.abandoned.map((j) => `${j.id} ${j.state}`).join(", ");
    io.err(`towerline agent: ended the jobs left from before it started: ${ended}\n`);
  }
  const left = await Promise.race([sys.stopped().then(() => undefined), running.left]);
  await running.stop();
  forgetSignIns(paths(dir).boat, undefined, signIn);
  if (left?.restart) {
    io.err("towerline agent: stopped, to be started again\n");
    return EXIT.restart;
  }
  io.err(`towerline agent: stopped${left === undefined || left.gone ? "" : ", as asked"}\n`);
  return EXIT.ok;
}

/**
 * `towerline agent restart`: the agent leaves once its jobs end, taking no new one meanwhile, and the next is
 * started: by its service when it serves this folder, else here.
 */
async function restart(dir: string, io: Io, sys: System): Promise<number> {
  const before = await stopAgent(new AgentClient(paths(dir).socket), {
    restart: true,
    say: (text) => io.err(`towerline agent: ${text}\n`),
  });
  const now = await ensureAgent(dir, { self: sys.self, start: starter(sys) });
  io.out(
    `${before === undefined ? "started" : "restarted"}: pid ${now.pid}, Towerline ${now.version}` +
      `${before === undefined || before.version === now.version ? "" : ` (was ${before.version})`}\n`,
  );
  return EXIT.ok;
}

/** Where the agent's slot count came from, in words, with how to change it. */
function slotsFrom(info: AgentInfo): string {
  if (info.slotsFrom === undefined) return "not said by this agent (it is from before config.json: restart it)";
  if (info.slotsFrom === "default") return "the default (`towerline config set slots 2` changes it)";
  if (info.slotsFrom === "option") return "given when the agent started";
  return `from ${info.slotsFrom}`;
}

/** A cloud as its agent has it: ready, and with what sign-in, or why it can't run jobs and what to do. */
export function cloudText(t: KnownTarget): string {
  if (t.unavailable !== undefined) return `${t.name}: can't run jobs now: ${printable(t.unavailable)}`;
  const { saved, set, variable } = t.key ?? {};
  const by =
    saved !== undefined
      ? `, with ${savedText(saved)}`
      : set === undefined
        ? ""
        : set
          ? `, with the key in \`${variable}\``
          : ", with its CLI's own sign-in";
  const each = t.size === undefined ? "" : `, each with ${sizeText(t.size)}`;
  const most = t.room === undefined ? "" : `, at most ${t.room} at a time${each}`;
  const full = (t.full ?? []).map((one) => printable(fullText(one, Date.now())));
  // For all its jobs, or for those of some repositories, which it says beside.
  if (t.full?.some((one) => one.repo === undefined)) return `${t.name}: ${full.join("; ")}${most}`;
  return `${t.name}: ${[`ready${by}${most}`, ...full].join("; ")}`;
}

/**
 * The agent's cloud targets, a line each. Then
 * those Towerline has that this machine didn't turn on. Nothing for an agent that doesn't say its targets.
 */
function targetsText(info: AgentInfo, env: System["env"]): string {
  if (info.targets === undefined) return "";
  const cloud = keysHere(info.targets, env, serviceOf(info)).filter((t) => t.name !== LOCAL);
  const lines = cloud.map((t) => `target ${cloudText(t)}\n`);
  const off = CLOUD_NAMES.filter((name) => !cloud.some((t) => t.name === name));
  if (off.length > 0) {
    const how =
      info.targetsFrom === TARGETS_VAR
        ? "the agent was started with TOWERLINE_TARGETS, which names those that are"
        : `\`towerline config add targets ${off.length === 1 ? off[0] : "<name>"}\` turns ${off.length === 1 ? "it" : "one"} on`;
    lines.push(`not turned on: ${off.join(", ")} (${how})\n`);
  }
  return lines.join("");
}

/** What a running agent's version, or its leaving, means for this CLI: nothing to say when all is as expected. */
function versionText(info: AgentInfo): string | undefined {
  const { leaving } = info;
  if (leaving?.why === "upgrade") {
    return `leaving: restarts as Towerline ${leaving.version} once nothing runs or waits (it takes jobs meanwhile)`;
  }
  if (leaving?.why === "asked") {
    return `leaving: stops once its ${jobsText(info)} end (it takes no new one: new runs wait for the next agent)`;
  }
  if (info.version === VERSION) return undefined;
  if (leaving === undefined) {
    return (
      `this is Towerline ${VERSION}, the agent ${info.version}, which doesn't restart on its own: ` +
      "`towerline agent restart` once `towerline ls` shows nothing"
    );
  }
  return `this is Towerline ${VERSION}, the agent ${info.version}: \`towerline agent restart\` starts this one`;
}

function serviceText(sys: System, dir: string, info: AgentInfo | undefined): string {
  if (!installed(sys)) return "not installed (`towerline agent install`)";
  // Its agent can't tell it was the service's, and an upgrade doesn't change the service: installing again does.
  if (!marked(sys)) return "installed by Towerline 0.1.0: `towerline agent install` again, to update it";
  if (!serves(sys, dir)) return "installed for another Towerline folder, not this one (`towerline agent install` here)";
  // An upgrade doesn't change the service either.
  const update = slowed(sys)
    ? "; an older Towerline installed it, and macOS slows down the jobs it starts: `towerline agent install` again, to update it"
    : asksAgain(sys, dir)
      ? `; ${asksAgainText(sys)}`
      : "";
  return `${servingText(sys, info)}${update}`;
}

/** A folder the agent can't open, what to do, and what waits for it. */
function foldersText(folder: Unopened): string {
  const { projects } = folder;
  const whose = projects.map(printable).join(", ");
  return `folder: ${unopenedText(folder)}. The watched branches of ${whose} wait for it`;
}

/** The checkouts kept for background jobs, and what they take. Nothing from an agent with none, or from before 0.27.0. */
function checkoutsText({ checkouts }: AgentInfo, dir: string): string {
  if (checkouts === undefined) return "";
  const { count, bytes } = checkouts;
  const size = bytes === undefined ? "" : `, ${(bytes / 1e9).toFixed(1)} GB`;
  return `checkouts: ${count} for background jobs${size} (${paths(dir).checkouts})\n`;
}

/** Whether the agent serving is the service's. */
function servingText(sys: System, info: AgentInfo | undefined): string {
  if (info === undefined || info.launchd === undefined) return "installed";
  const name = installed(sys);
  return serviceOf(info) === name
    ? "installed, and serving"
    : `installed, but the agent serving was started by a run (\`towerline agent restart\` hands over to ${name}'s)`;
}

/** `towerline agent status`: whether an agent answers, and what it says. Exit code 1 when none does. */
async function status(dir: string, json: boolean, io: Io, sys: System): Promise<number> {
  const socket = paths(dir).socket;
  const probe = await new AgentClient(socket).probe();
  const info = typeof probe === "object" ? probe : undefined;
  const service = installed(sys) ?? null;
  if (json) {
    io.out(
      `${JSON.stringify({
        running: info !== undefined,
        present: probe !== "absent",
        socket,
        launchd: service === "launchd",
        service,
        agent: info ?? null,
      })}\n`,
    );
  } else if (info === undefined) {
    io.out(
      probe === "absent" ? `not running (${socket})\n` : `${unansweringText(dir)} (${socket}, ${paths(dir).log})\n`,
    );
  } else {
    io.out(
      `running: pid ${info.pid}, Towerline ${info.version} (API v${info.api}), ${info.running} running, ` +
        `${info.queued} waiting, ${info.slots} slot${info.slots === 1 ? "" : "s"}\n` +
        `role: ${roleText(info.role ?? roleOf(info.slots))}\n` +
        networkText(info)
          .map((line) => `${line}\n`)
          .join("") +
        `slots: ${slotsFrom(info)}\n` +
        targetsText(info, sys.env) +
        // A runner's agent says what it told its router: its `PATH` isn't this shell's.
        `containers: ${(info.containers === undefined ? await noContainers(sys) : info.containers.why) ?? "yes, for the jobs that ask for one"}\n` +
        checkoutsText(info, dir) +
        (info.folders ?? []).map((folder) => `${foldersText(folder)}\n`).join("") +
        `socket: ${socket}\n`,
    );
    const version = versionText(info);
    if (version !== undefined) io.out(`${version}\n`);
  }
  // On Linux only once it is installed: not every machine there has systemd.
  const manager = managerOf(sys)?.name;
  if (!json && (manager === "launchd" || service !== null)) io.out(`${manager}: ${serviceText(sys, dir, info)}\n`);
  return info === undefined ? EXIT.error : EXIT.ok;
}
