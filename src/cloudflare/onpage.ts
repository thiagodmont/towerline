import type { RouterView } from "../beats.ts";
import { endOf, unsaid } from "../keys.ts";
import type { Paths } from "../paths.ts";
import { CLOUD_NAMES, GITHUB, KEY_VARS } from "../routing.ts";
import { keyProblem } from "../savedkeys.ts";
import { alone } from "../standbychanges.ts";
import type { System } from "../system.ts";
import { VERSION } from "../version.ts";
import { type Made, readMade } from "./made.ts";
import {
  type Found,
  type Heard,
  type Here,
  heardWith,
  keysWith,
  lookAt,
  removeAll,
  removeKey,
  type SetUpOptions,
  Several,
  send,
  TOKEN,
  type TokenPage,
  tokenPage,
  type Wanted,
  wantedOf,
  withWrangler,
} from "./setup.ts";
import { Unready } from "./wrangler.ts";

/*
 * The standby on Cloudflare as the dashboard sets it up, changes and deletes it (docs/plan/cloudflare.md › On the dashboard):
 * what `towerline router add cloudflare` does, without its terminal. One piece of work goes on at a time, here in the agent:
 * its page may be left, and come back to. A key that was typed is in memory alone, until it is sent, given up, or nobody was
 * at the page for a while: no answer has one, and nothing here takes one from the agent's environment.
 */

/** How long what was typed is kept with nobody at the page, and how long what was found of the account counts. */
const LEFT_MS = 15 * 60_000;

/** The account that it goes to, as wrangler says: or what a person has to do first. */
export type AccountView =
  | { is: "asking" }
  | { is: "unready"; needs: Unready["needs"]; why: string }
  | { is: "several"; accounts: readonly { id: string; name: string }[] }
  | { is: "wrong"; why: string }
  | { is: "found"; id: string; name: string };

export type Doing = "set-up" | "update" | "replace" | "remove-key" | "remove";

/** What is done, or was done last, a line at a time. */
export interface WorkView {
  what: Doing;
  /** The cloud whose key it is about. */
  cloud: string | null;
  since: number;
  lines: readonly string[];
  /** How it ended, and when, once it did: well, or why not. `null`: it isn't ready to take over, and its lines say why. */
  ended: { ok: boolean; why: string | null; at: number } | null;
}

/** What the page is told: of a key never more than its end. */
export interface CloudflareView {
  /**
   * Which Towerline sent what is on Cloudflare from this machine, and whether to start jobs on GitHub's machines; null when
   * nothing is.
   */
  made: { version: string; isThis: boolean; starts: boolean } | null;
  /** Why there can be no standby now, or what is there isn't known. */
  wrong: string | null;
  account: AccountView | null;
  /** The clouds that a standby would have a key for, and whether it starts jobs on GitHub's machines. */
  clouds: readonly string[];
  starts: boolean;
  /** The clouds whose key is there already, GitHub's token among them: known with the account. */
  there: readonly string[];
  /** The keys that were typed, by their clouds. */
  given: Readonly<Record<string, { ends: string | null }>>;
  /** What it hears with the token that was typed, and what that one lacks; or what one with the right token would. */
  heard: Heard | null;
  /** Where a token is made with what it needs filled in. */
  token: TokenPage | null;
  /** Whether all that it needs is there: it can be sent. */
  isReady: boolean;
  work: WorkView | null;
  /** What was said of it here lately, the oldest first. */
  said: readonly { at: number; line: string }[];
}

export interface OnPageOptions {
  p: Paths;
  sys: Pick<System, "env" | "exec">;
  router: (ask: boolean) => Promise<RouterView>;
  targets: () => string[];
  /** Why no job could run with this key now, as its cloud says, or nothing when one could. */
  tries: (cloud: string, key: string) => Promise<string | undefined>;
  said: () => readonly { at: number; line: string }[];
  now?: () => number;
  options?: SetUpOptions;
}

interface Work extends WorkView {
  lines: string[];
  stopping: AbortController;
  over: Promise<void>;
}

export class OnPage {
  readonly #o: OnPageOptions;
  readonly #now: () => number;
  /** Ends whatever goes on as the agent stops. */
  readonly #stopped = new AbortController();
  #account: AccountView | undefined;
  /** What was found with it: what is sent goes there. */
  #found: { wanted: Wanted; its: Found; at: number } | undefined;
  /** The one of several that was chosen. */
  #chosen: string | undefined;
  /** What it was asked for last, so that an answer to one before isn't taken for it. */
  #asked = 0;
  /** How often what was typed was forgotten: a key that was being tried then isn't kept. */
  #forgot = 0;
  #given: Record<string, string> = {};
  /** What the token that was typed is good for. */
  #heard: Heard | undefined;
  #work: Work | undefined;
  #left: ReturnType<typeof setTimeout> | undefined;

  constructor(options: OnPageOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
  }

  #here(signal: AbortSignal = this.#stopped.signal, say: Here["say"] = () => {}): Here {
    const { p, sys, router, targets, options = {} } = this.#o;
    return {
      p,
      sys,
      signal,
      say,
      router,
      options,
      targets: async () => targets(),
      looks: async () => void (await router(true)),
    };
  }

  view(): CloudflareView {
    let made: Made | undefined;
    let wrong: string | null = null;
    try {
      made = readMade(this.#o.p.cloudflare);
    } catch (error) {
      wrong = (error as Error).message;
    }
    const { wanted, its } = this.#found ?? {};
    const on = this.#o.targets().filter((name) => CLOUD_NAMES.includes(name));
    const { stopping: _, over: __, ...work } = this.#work ?? {};
    return {
      made:
        made === undefined
          ? null
          : { version: made.version, isThis: made.version === VERSION, starts: made.starts === true },
      ...{ wrong, account: this.#account ?? null },
      clouds: on.filter((name) => name !== GITHUB),
      starts: on.includes(GITHUB),
      there: CLOUD_NAMES.filter((cloud) => its?.there.includes(secretOf(cloud))),
      given: Object.fromEntries(
        CLOUD_NAMES.flatMap((cloud) => {
          const key = this.#given[secretOf(cloud)];
          return key === undefined ? [] : [[cloud, { ends: endOf(key) }]];
        }),
      ),
      heard: this.#heard ?? wanted?.all ?? null,
      token: wanted === undefined ? null : tokenPage(wanted),
      isReady: this.#isReady(),
      work: this.#work === undefined ? null : (work as WorkView),
      said: this.#o.said(),
    };
  }

  #isReady(): boolean {
    if (this.#found === undefined || this.#account?.is !== "found") return false;
    const { wanted, its } = this.#found;
    if (this.#given[TOKEN] === undefined && !its.there.includes(TOKEN)) return false;
    try {
      keysWith(wanted, its, this.#given);
      return true;
    } catch {
      return false;
    }
  }

  /** Whether something is being done there now, which the agent's leaving would cut short. */
  get busy(): boolean {
    return this.#goesOn;
  }

  /** Somebody is at its page: what is typed there is kept, and the account is looked at when that wasn't done lately. */
  opened(): void {
    clearTimeout(this.#left);
    this.#left = setTimeout(() => this.forget(), LEFT_MS);
    this.#left.unref?.();
    const isOld = this.#found !== undefined && this.#now() - this.#found.at >= LEFT_MS;
    if ((this.#account === undefined || (isOld && this.#account.is === "found")) && !this.#goesOn)
      void this.look(this.#chosen);
  }

  /** What was done last was read: it is shown no more. With `since`, only what had begun by then: whoever read it may be late. */
  seen(since = Number.POSITIVE_INFINITY): void {
    if (!this.#goesOn && this.#work !== undefined && this.#work.since <= since) this.#work = undefined;
  }

  /** Forgets what was typed, and what was found. What is being done goes on. */
  forget(): void {
    clearTimeout(this.#left);
    this.#asked++;
    this.#forgot++;
    [this.#account, this.#found, this.#heard, this.#given] = [undefined, undefined, undefined, {}];
    this.#chosen = undefined;
    this.seen();
  }

  /**
   * Looks at the account that wrangler is signed in to, or at this one of them. What comes of it is in the view, which has what was
   * found before until then: a key may be being typed there.
   */
  async look(account?: string): Promise<void> {
    const mine = ++this.#asked;
    this.#account = { is: "asking" };
    this.#chosen = account;
    const comes = (its: AccountView, found?: { wanted: Wanted; its: Found }) => {
      if (mine !== this.#asked) return;
      this.#account = its;
      this.#found = found === undefined ? undefined : { ...found, at: this.#now() };
    };
    try {
      const here = this.#here();
      const wanted = await wantedOf(here, account);
      const its = await withWrangler(here, (wrangler) => lookAt(here, wrangler, wanted, account));
      comes({ is: "found", ...its.account }, { wanted, its });
    } catch (error) {
      const why = (error as Error).message;
      if (error instanceof Unready) comes({ is: "unready", needs: error.needs, why });
      else if (error instanceof Several) comes({ is: "several", accounts: error.accounts });
      else comes({ is: "wrong", why });
    }
  }

  /** Keeps the GitHub token that was typed, once GitHub said what it is good for; with none, tries the kept one again. */
  async token(key?: string, signal?: AbortSignal): Promise<void> {
    const its = key ?? this.#given[TOKEN];
    if (its === undefined) throw new Error("no token is typed here any more: paste it again");
    checked(its);
    const forgot = this.#forgot;
    const here = this.#here();
    const { wanted } = this.#found ?? { wanted: await wantedOf(here) };
    const heard = await heardWith(here, wanted, its);
    this.#isWanted(forgot, signal);
    // Given up meanwhile, or another in its place.
    if (key === undefined && this.#given[TOKEN] !== its) return;
    [this.#given[TOKEN], this.#heard] = [its, heard];
  }

  /** Keeps a cloud's key that was typed, once a job could run with it; or forgets it, with none. */
  async key(cloud: string, key?: string, signal?: AbortSignal): Promise<void> {
    const name = secretOf(cloud);
    if (key === undefined) {
      delete this.#given[name];
      return;
    }
    if (cloud === GITHUB) throw new Error("a GitHub token is tried by what GitHub says of it");
    const forgot = this.#forgot;
    await this.#tried(cloud, key);
    this.#isWanted(forgot, signal);
    this.#given[name] = key;
  }

  /** Throws when whoever typed a key is gone since: nobody would know that it is kept. */
  #isWanted(forgot: number, signal: AbortSignal | undefined): void {
    signal?.throwIfAborted();
    if (this.#forgot !== forgot) throw new Error("the set-up was given up meanwhile: the key isn't kept");
  }

  async #tried(cloud: string, key: string): Promise<void> {
    checked(key);
    // A cloud's words, or its program's, may have what they were asked with.
    const why = await this.#o.tries(cloud, key).catch((error: Error) => error.message);
    if (why !== undefined) throw new Error(unsaid(why, key));
  }

  /**
   * Sends it to Cloudflare with what was typed: a new one, or the one that is there anew. `account`: the one that whoever asks
   * sees, as another may have been chosen since, on another page.
   */
  send(account: string | undefined = this.#found?.its.account.id): void {
    const found = this.#found;
    if (found !== undefined && account !== found.its.account.id)
      throw new Error("another account was chosen meanwhile, on another page: look at which it is now");
    if (found === undefined || !this.#isReady())
      throw new Error("it isn't all there yet: a GitHub token and a cloud's key");
    const { made, now } = found.wanted;
    // As they are now: they are forgotten here while it goes on, once nobody is at the page.
    const [given, heard] = [{ ...this.#given }, this.#heard ?? now];
    // One that was cut short is set up still.
    this.#begin(
      now.places.some(({ machine }) => machine === null) ? "update" : "set-up",
      null,
      async (here) => {
        // As it is now, with nobody else changing it: something may have been made since the account was looked at.
        const wanted = await wantedOf(here, found.its.account.id);
        const { account, worker } = found.its;
        // One that was begun here and cut short is the one that was found.
        if (wanted.made?.worker !== made?.worker && wanted.made?.worker !== worker)
          throw new Error("it was changed meanwhile, in another place: look at it again");
        return withWrangler(here, async (wrangler) => {
          // A new one keeps the name that it was found with: by that it is known here when this is cut short.
          const its = { ...(await lookAt(here, wrangler, wanted, account.id)), worker };
          return this.#sent(await send(here, wrangler, wanted, its, given, heard));
        });
      },
      Object.values(given),
    );
  }

  /** It is there with its keys: they are needed here no more, whether it is ready or not. */
  #sent(isReady: boolean): boolean {
    [this.#given, this.#heard] = [{}, undefined];
    return isReady;
  }

  /** Sends the one that is there anew, with the keys that it has. */
  update(): void {
    this.#begin("update", null, (here) => this.#anew(here, {}));
  }

  /** Puts a key in the place of the one that the standby has for a cloud, or gives it its first, once that is tried. */
  async replace(cloud: string, key: string, signal?: AbortSignal): Promise<void> {
    this.#isFree();
    if (cloud !== GITHUB && !this.#o.targets().includes(cloud))
      throw new Error(`\`${cloud}\` is off here, so its key would be deleted there again: turn it on first`);
    const here = this.#here();
    let heard: Heard | undefined;
    if (cloud === GITHUB) {
      checked(key);
      heard = await heardWith(here, await wantedOf(here), key);
    } else await this.#tried(cloud, key);
    signal?.throwIfAborted();
    this.#begin("replace", cloud, (its) => this.#anew(its, { [secretOf(cloud)]: key }, heard), [key]);
  }

  async #anew(here: Here, given: Readonly<Record<string, string>>, heard?: Heard): Promise<boolean> {
    const wanted = await wantedOf(here);
    if (wanted.made === undefined) throw new Error("this machine has set up no standby on Cloudflare");
    return withWrangler(here, async (wrangler) =>
      send(here, wrangler, wanted, await lookAt(here, wrangler, wanted), given, heard ?? wanted.now),
    );
  }

  removeKey(cloud: string): void {
    this.#begin("remove-key", cloud, async (here) => {
      await removeKey(here, cloud);
      return true;
    });
  }

  /** Deletes all of it, once what the standby did is here; or at once, also when that is being waited for. */
  async remove(force: boolean): Promise<void> {
    const waits = this.#work;
    if (force && waits?.what === "remove" && waits.ended === null) {
      waits.stopping.abort(new Error("stopped"));
      await waits.over;
    }
    this.#begin("remove", null, async (here) => {
      await removeAll(here, force, "“Delete it anyway”");
      return true;
    });
  }

  /** Stops what is being done, as Ctrl-C does the command. With `since`, only what began then: whoever asks may be late. */
  async stop(since?: number): Promise<void> {
    if (since !== undefined && since !== this.#work?.since) return;
    this.#work?.stopping.abort(new Error("stopped"));
    await this.#work?.over;
  }

  /** The agent stops: nothing goes on, and no key is left. */
  async close(): Promise<void> {
    this.#stopped.abort(new Error("the agent stopped"));
    await this.#work?.over;
    this.forget();
  }

  get #goesOn(): boolean {
    return this.#work !== undefined && this.#work.ended === null;
  }

  #isFree(): void {
    if (this.#goesOn) throw new Error("something is being done there already: wait until it ends, or stop it");
  }

  /** Begins a piece of work, which goes on after whoever asked was answered. None of `keys` is in why it failed. */
  #begin(
    what: Doing,
    cloud: string | null,
    does: (here: Here) => Promise<boolean>,
    keys: readonly string[] = [],
  ): void {
    this.#isFree();
    this.#stopped.signal.throwIfAborted();
    const stopping = new AbortController();
    const lines: string[] = [];
    const work: Work = { what, cloud, since: this.#now(), lines, ended: null, stopping, over: Promise.resolve() };
    const here = this.#here(AbortSignal.any([stopping.signal, this.#stopped.signal]), (line) => void lines.push(line));
    work.over = alone(this.#o.p, () => does(here)).then(
      (ok) => {
        work.ended = { ok, why: null, at: this.#now() };
        // What there is now is another than what was found.
        [this.#account, this.#found] = [undefined, undefined];
      },
      (error: Error) => {
        work.ended = { ok: false, why: keys.reduce(unsaid, error.message), at: this.#now() };
      },
    );
    this.#work = work;
  }
}

/** The secret that a cloud's key is there; GitHub's is the standby's token. */
const secretOf = (cloud: string): string => (cloud === GITHUB ? TOKEN : (KEY_VARS[cloud] as string));

function checked(key: string): void {
  const wrong = keyProblem(key);
  if (wrong !== undefined) throw new Error(wrong);
}
