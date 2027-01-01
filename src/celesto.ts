import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Boxes, BoxTarget, type BoxTargetOptions, CLI_MOST, mirrorCommits, NoBox, waitOf } from "./boxes.ts";
import { gitWith } from "./checkout.ts";
import { bringFile, type CourierBox, type CourierOptions, sendFiles } from "./courier.ts";
import { type ProviderKey, signedOut, unsaid } from "./keys.ts";
import { type Asked, Made } from "./made.ts";
import { StartRefused } from "./model.ts";
import { CELESTO } from "./routing.ts";

export { CELESTO };

/** The systems its computers run: Linux only (Ubuntu, x86-64). */
export const CELESTO_SYSTEMS: readonly string[] = Object.freeze(["linux"]);

/** Where a job's files are on its computer, whose only user is its administrator. */
export const CELESTO_DIR = "/root/towerline";

/** What a job's computer is: 2 vCPU and 8 GB, the largest that Celesto's trial has too, with git, Python and Node. */
export const COMPUTER = Object.freeze({ size_id: "memory", template_id: "coding-agent" });

/** How many run at once when Celesto doesn't say: as many as its trial keeps, the least of its plans. */
const MOST = 10;

/** How long one ask may take, and a short script there (Celesto ends it after `SCRIPT_S`). */
const ASK_MS = 60_000;
const SCRIPT_S = 60;
/** How long a computer may take to be there, and to be one that can be deleted; and how often it is looked at. */
const MADE_MS = 3 * 60_000;
const BUSY_MS = 60_000;
const LOOK_MS = 1_000;

/**
 * How long a computer runs with no agent asking after its job, in seconds, when the job's own watchdog doesn't end it
 * first: from when it was made until its job begins, no other is there. Longer than its files may take to come.
 */
const ALONE_S = 15 * 60;

/** It has no `poweroff`: the kernel is asked. Celesto says `error` of it then, and it runs no more. */
const POWER_OFF = "echo o > /proc/sysrq-trigger";

/**
 * What every Linux has and its computers don't: without them `cat <(…)` fails, and `> /dev/stdout` makes a file of that
 * name, which swallows what is written.
 */
const DEVICES = `for its in fd: stdin:/0 stdout:/1 stderr:/2; do
  at="/dev/\${its%%:*}"
  [ -e "$at" ] || [ -L "$at" ] || ln -s "/proc/self/fd\${its#*:}" "$at"
done`;

const guard = (dir: string) => `began=$(date +%s)
while sleep 60; do
  seen=$(cat ${dir}/seen 2>/dev/null || echo 0)
  [ "$seen" -gt "$began" ] 2>/dev/null && began=$seen
  [ $(( $(date +%s) - began )) -lt ${ALONE_S} ] || ${POWER_OFF}
done`;

/** What its states are to a job: `null` for one that is gone. One that failed, or that it lost, runs nothing. */
const STATES: Readonly<Record<string, string | null>> = {
  running: "running",
  creating: "starting",
  starting: "starting",
  restoring: "starting",
  restorable: "stopped",
  stopping: "stopped",
  stopped: "stopped",
  error: "stopped",
  lost: "stopped",
  deleting: null,
  deleted: null,
};

/** The answers that say that nothing was made: of the others, such as a conflict or a server's error, none does. */
const SAID_NO: readonly number[] = [400, 401, 402, 403, 404, 422, 429];

/** The refusals that end only once someone does something, among those of its 403: those of its 402 all do. */
const NEEDS_SOMEONE: readonly string[] = ["trial_micro_only", "promotional_size_not_allowed"];

/** What an ask was answered: its status, its JSON (nothing when it had none), and how long it says to wait. */
export interface Answer {
  status: number;
  body: unknown;
  retryAfter?: number;
}

/** Asks Celesto's API (https://celesto.ai/docs/cloud/computers.md). Throws when it can't be asked, or read. */
export type Api = (method: string, path: string, options?: { body?: unknown; key?: string }) => Promise<Answer>;

/** The key it is asked with, and where it came from; or nothing, signed out. */
export type SignIn = () => { value: string; variable?: string } | undefined;

/**
 * The key in the agent's environment, else the one its CLI keeps (`celesto auth login`, `~/.celesto/credentials`), read
 * at each ask: who signs in needn't start the agent again. One saved for another address than Celesto's own isn't its.
 */
export function celestoSignIn(key: ProviderKey, home: string | undefined, origin = ORIGIN): SignIn {
  return () => {
    const { value } = key;
    if (value !== undefined) return { value, variable: key.variable };
    if (!home) return undefined;
    try {
      const kept = JSON.parse(readFileSync(join(home, ".celesto", "credentials"), "utf8")) as Record<string, unknown>;
      const its = typeof kept.api_key === "string" && [undefined, "", origin].includes(kept.base_url as string);
      return its ? { value: kept.api_key as string } : undefined;
    } catch {
      return undefined;
    }
  };
}

const ORIGIN = "https://api.celesto.ai";

/** Its API, asked over https with the key it is signed in with, which nothing it says has when it comes back. */
export function celestoApi(signIn: SignIn, ask: typeof fetch = fetch, origin = ORIGIN): Api {
  return async (method, path, { body, key } = {}) => {
    const login = signIn();
    if (login === undefined) return { status: 401, body: undefined };
    try {
      const res = await ask(`${origin}/v1${path}`, {
        method,
        headers: {
          authorization: `Bearer ${login.value}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(key === undefined ? {} : { "idempotency-key": key }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error",
        signal: AbortSignal.timeout(ASK_MS + SCRIPT_S * 1000),
      });
      const text = unsaid(await limited(res), login.value);
      const after = Number(res.headers.get("retry-after") ?? Number.NaN);
      return { status: res.status, body: parse(text), ...(Number.isFinite(after) ? { retryAfter: after } : {}) };
    } catch (error) {
      throw new Error(unsaid((error as Error).message, login.value));
    }
  };
}

/** An answer's text, of which a program there may have written most: no more than a CLI may say. */
async function limited(res: Response): Promise<string> {
  const decoder = new TextDecoder();
  let [text, bytes] = ["", 0];
  for await (const some of res.body ?? []) {
    bytes += some.length;
    if (bytes > CLI_MOST) throw new Error("it said too much");
    text += decoder.decode(some, { stream: true });
  }
  return text + decoder.decode();
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Why Celesto said no: its code, when it has one, and its words. */
function why({ status, body }: Answer): { code?: string; words: string } {
  const detail = (body as { detail?: unknown } | undefined)?.detail;
  const { error_code: code, message } = Object(detail) as { error_code?: unknown; message?: unknown };
  const words = [message, detail, code].find((w) => typeof w === "string" && w !== "") ?? `HTTP ${status}`;
  return { ...(typeof code === "string" ? { code } : {}), words: words as string };
}

export interface CelestoOptions extends CourierOptions {
  api: Api;
  signIn: SignIn;
  key: ProviderKey;
  made: Made;
  /** Waits until what is written down is saved elsewhere too (`Saving`), for a standby. */
  saved?: (() => Promise<void>) | undefined;
  dir?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Which key one is asked for with, as `Made` keeps it: a hash cut short, of which nothing of the key comes back. */
export const hashOfKey = (key: string): string => createHash("sha256").update(key).digest("hex").slice(0, 12);

/**
 * Whether a computer that another Towerline says it asked for is one that Towerline asks for, with a key of one of these hashes.
 * This machine asks for it again, and has it deleted, with its own sign-in: whoever changed what the other says names any.
 */
export const isAskedWith = (hashes: readonly string[] = [], { by, request }: Asked): boolean =>
  by !== undefined && hashes.includes(by) && Bun.deepEquals(request, COMPUTER);

/**
 * Celesto's computers, through its API: its CLI can't make one with a key of ours, which is all that finds it again. It
 * names them itself and keeps no word of ours with one, so whose each is is written here (`Made`), before it is asked for.
 */
export function celestoBoxes({ api, signIn, key, made, saved, dir = CELESTO_DIR, ...more }: CelestoOptions): Boxes {
  const { now = Date.now, sleep = Bun.sleep } = more;
  const failure = (what: string, answer: Answer) => {
    if (answer.status !== 401) return new Error(`Celesto couldn't ${what}: ${why(answer).words}`);
    const login = signIn();
    // The key its CLI kept, refused, is one to sign in with again, not one that is missing.
    if (login !== undefined && login.variable === undefined)
      return new Error("Celesto refused the key its CLI has: run `celesto auth login` again");
    return new Error(signedOut("Celesto", "celesto auth login", key));
  };
  /** The refusal to make one, which surely made none; or nothing when it is any other answer. */
  const refusal = (answer: Answer) => {
    const { code, words } = why(answer);
    const ends = answer.status === 429;
    if (!ends && answer.status !== 402 && !(answer.status === 403 && NEEDS_SOMEONE.includes(code ?? ""))) return;
    return new StartRefused(`Celesto made no computer: ${words}`, { afterMs: waitOf(answer.retryAfter), ends });
  };
  const at = (box: string, rest = "") => `/computers/${encodeURIComponent(box)}${rest}`;
  const idOf = ({ body }: Answer) => {
    const id = (body as { id?: unknown } | undefined)?.id;
    if (typeof id !== "string" || id === "") throw new Error("Celesto didn't say which computer it made");
    return id;
  };
  const askFor = (asked: Asked) => api("POST", "/computers", { body: asked.request, key: asked.key });
  const by = () => hashOfKey(signIn()?.value ?? "");
  /**
   * One made with another key is another account's, perhaps: that this one's doesn't know it says nothing. Its job is lost
   * then, as with any computer that can't be found, but the computer isn't forgotten.
   */
  const notOurs = (asked: Asked | undefined) => asked?.by !== undefined && asked.by !== by();
  const recorded = (box: string) => made.all().find((asked) => asked.box === box);
  const elsewhere = () =>
    new Error("it was made with another API key than the one used now: look for it in that key's account");

  const stateOf = ({ body }: Answer) => {
    const state = (body as { status?: unknown } | undefined)?.status;
    return typeof state === "string" ? state : "unknown";
  };
  /** A computer's state, as Celesto says it; nothing when there is none. */
  const look = async (box: string): Promise<string | undefined> => {
    const answer = await api("GET", at(box));
    if (answer.status === 404) return undefined;
    if (answer.status !== 200) throw failure("say how its computer is", answer);
    return stateOf(answer);
  };
  const run = async (box: string, script: string) => {
    const answer = await api("POST", at(box, "/exec"), { body: { command: script, timeout: SCRIPT_S } });
    if (answer.status === 404) throw new NoBox(`no computer ${box}`);
    const { exit_code: code, stdout } = Object(answer.body) as { exit_code?: unknown; stdout?: unknown };
    if (answer.status !== 200 || typeof code !== "number") throw failure("run a script on its computer", answer);
    return { code, out: typeof stdout === "string" ? stdout : "" };
  };
  const start = async (box: string, command: string, before = "") => {
    const { code } = await run(box, `${before}setsid nohup ${command} >/dev/null 2>&1 </dev/null &`);
    if (code !== 0) throw new Error(`Celesto couldn't start a command on its computer: exit ${code}`);
  };
  /** Has one deleted, which takes it some seconds. It is forgotten once Celesto says that it is: asked again by `tidy`. */
  const remove = async (box: string) => {
    for (const end = now() + BUSY_MS; ; await sleep(LOOK_MS)) {
      const answer = await api("DELETE", at(box));
      if (answer.status === 404 && notOurs(recorded(box))) throw elsewhere();
      if (answer.status === 404 || (answer.status === 200 && stateOf(answer) === "deleted")) {
        for (const asked of made.all()) if (asked.box === box) made.forget(asked);
        return;
      }
      if ([200, 202, 204].includes(answer.status)) {
        // A key that may delete it is its account's, whichever it was made with: once it is gone, it is so for that one.
        const asked = recorded(box);
        if (asked !== undefined && notOurs(asked)) made.is({ ...asked, by: by() }, box);
        return;
      }
      if (answer.status !== 409 || now() >= end) throw failure("delete its computer", answer);
    }
  };
  /**
   * The computer one was asked for as, when no answer said which: asked again with its key, which gives the same one, or
   * makes it now, when the first ask never came there. Either is deleted. A refusal doesn't say that there is none: some
   * come before Celesto looks for the key.
   */
  const which = async (asked: Asked): Promise<string> => {
    if (asked.box !== undefined) return asked.box;
    if (notOurs(asked)) throw elsewhere();
    const answer = await askFor(asked);
    if (answer.status !== 201 && answer.status !== 200) throw failure("say which computer it made", answer);
    return made.is(asked, idOf(answer)).box as string;
  };
  const courier = (box: string): CourierBox => ({
    run: (script) => run(box, script),
    async publish(port) {
      const answer = await api("POST", at(box, "/published-ports"), { body: { port } });
      const url = (answer.body as { url?: unknown } | undefined)?.url;
      if (![200, 201].includes(answer.status) || typeof url !== "string")
        throw failure("give its computer an address", answer);
      return url;
    },
    async unpublish(port) {
      for (let tries = 1; ; tries++) {
        const answer = await api("DELETE", at(box, `/published-ports/${port}`)).catch((error: Error) => error);
        if (!(answer instanceof Error) && [200, 202, 204, 404].includes(answer.status)) return;
        if (tries === 3) throw answer instanceof Error ? answer : failure("take its computer's address away", answer);
        await sleep(LOOK_MS);
      }
    },
  });

  return {
    async ready() {
      const answer = await api("GET", "/computers?limit=1");
      return answer.status === 200 ? undefined : failure("list its computers", answer).message;
    },
    async plan() {
      // Not in its docs, though its own SDK asks it: without it, what surely fits.
      const answer = await api("GET", "/billing/usage-overview");
      const { running_limit: most, state } = Object(answer.body) as { running_limit?: unknown; state?: unknown };
      return { boxes: Number.isInteger(most) && (most as number) >= 1 && state !== "trial" ? (most as number) : MOST };
    },
    async create(_name, job) {
      let asked = made.ask(job, COMPUTER, by());
      // Nothing else says whose it is: written down for good first. When it can't be, there is none to look for.
      await saved?.().catch((error: unknown) => {
        made.forget(asked);
        throw error;
      });
      const answer = await askFor(asked);
      if (answer.status !== 201 && answer.status !== 200) {
        const refused = refusal(answer);
        // It said no: there is none. After any other answer there may be one.
        if (refused !== undefined || SAID_NO.includes(answer.status)) made.forget(asked);
        throw refused ?? failure("make a computer", answer);
      }
      asked = made.is(asked, idOf(answer));
      const box = asked.box as string;
      for (const end = now() + MADE_MS; ; await sleep(LOOK_MS)) {
        const state = await look(box);
        if (state === "running") break;
        if (state === undefined || STATES[state] !== "starting") throw new Error(`Celesto's computer is \`${state}\``);
        if (now() >= end) throw new Error("Celesto's computer took over 3 minutes to start");
      }
      await start(box, `sh -c '${guard(dir)}'`, `${DEVICES}\n`);
      return box;
    },
    async tagged(job) {
      const boxes: string[] = [];
      for (const asked of made.all()) if (asked.job === job) boxes.push(await which(asked));
      return boxes;
    },
    async info(box) {
      const job = recorded(box)?.job;
      const state = await look(box);
      const its = state === undefined ? null : Object.hasOwn(STATES, state) ? STATES[state] : state;
      if (its === null || its === undefined) return null;
      return job === undefined ? { state: its } : { job, state: its };
    },
    async push(box, folder, into) {
      const { code } = await run(box, `mkdir -p ${into}`);
      if (code !== 0) throw new Error(`its computer couldn't make \`${into}\``);
      await sendFiles(courier(box), folder, into, more);
    },
    run,
    start: (box, command) => start(box, command),
    async pull(box, file, to, signal = new AbortController().signal) {
      try {
        return await bringFile(courier(box), file, to, signal, more);
      } catch (error) {
        if (error instanceof NoBox) return false;
        throw error;
      }
    },
    remove,
    async tidy(followed) {
      const failed: string[] = [];
      const unread = (file: string, why: string) => {
        failed.push(`a computer may still run on Celesto: \`${file}\`, which says it, can't be read: ${why}`);
      };
      const left = made.all(unread).filter((asked) => !followed(asked.job));
      // At once: one that is still being made, and can't be deleted yet, keeps none of the others waiting.
      const deleting = left.map(async (asked) => {
        try {
          await remove(await which(asked));
        } catch (error) {
          failed.push(`job ${asked.job}'s computer may still run on Celesto: ${(error as Error).message}`);
        }
      });
      await Promise.all(deleting);
      if (failed.length > 0) throw new Error(failed.sort().join("; "));
    },
  };
}

/** Celesto's computers as a target. */
export class CelestoTarget extends BoxTarget {
  constructor(options: Omit<BoxTargetOptions, "name" | "provider" | "systems" | "powerOff">) {
    super({ ...options, name: CELESTO, provider: "Celesto", systems: CELESTO_SYSTEMS, powerOff: POWER_OFF });
  }
}

/** The Celesto target of an agent: its computers written down in `folder`, which is Towerline's own. */
export function celestoTarget({
  env,
  version,
  mirrors,
  archives,
  files,
  folder,
  key,
  saved,
  room,
}: {
  env: Readonly<Record<string, string | undefined>>;
  version: string;
  mirrors: string;
  /** Where the files of its jobs are kept. */
  files: string;
  folder: string;
  key: ProviderKey;
  saved?: (() => Promise<void>) | undefined;
} & Pick<BoxTargetOptions, "archives" | "room">): CelestoTarget {
  const signIn = celestoSignIn(key, env.HOME);
  const git = gitWith({ ...env, GIT_TERMINAL_PROMPT: "0" });
  const boxes = celestoBoxes({ api: celestoApi(signIn), signIn, key, made: new Made(folder), saved });
  const commits = mirrorCommits(mirrors, git);
  return new CelestoTarget({ boxes, commits, archives, version, files, key, dir: CELESTO_DIR, room });
}
