import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { About } from "./machines.ts";

/*
 * Joining by the router's name, with no code (docs/plan/joining.md › Joining by name): the router's side. A name proves
 * nothing, so both machines make one number of what each saw, the router's certificate too, and a person types the one
 * the new machine shows on the router. The machine gives its random part only sealed (`sealOf`), before it has the
 * router's, so neither end, nor one in between, can choose the number. Only while someone waits for it, one machine at
 * a time.
 */

/** How long a machine has from asking to the last yes. */
export const ASK_MS = 2 * 60_000;
/** How many machines may ask while one `machines add` waits: each has one chance in a million to have another's number. */
export const MOST_ASKS = 3;
/** How long the wait goes on once the command that waits is heard no more, and an ask once its machine is. */
const WATCHED_MS = 5_000;
const HEARD_MS = 10_000;

const sha256 = (parts: readonly string[]) => createHash("sha256").update(JSON.stringify(parts)).digest();
/** 256 random bits, in hex. */
export const nonce = () => randomBytes(32).toString("hex");
export const NONCE = /^[0-9a-f]{64}$/;

/** What a machine says of its random part before it has the router's. */
export const sealOf = (random: string) => sha256(["towerline join by name: seal", random]).toString("hex");

/**
 * The number both machines have when each saw the other: six digits, of the router's certificate, all the machine asked
 * with (the text of its request, its seal in it), and the random part of each.
 */
export function numberOf(seen: { fingerprint: string; asked: string; machine: string; router: string }): string {
  const { fingerprint, asked, machine, router } = seen;
  const bytes = sha256(["towerline join by name: number", fingerprint, asked, machine, router]);
  return String(bytes.readUIntBE(0, 6) % 1_000_000).padStart(6, "0");
}

/** A number as both screens show it. */
export const spaced = (number: string) => `${number.slice(0, 3)} ${number.slice(3)}`;

/** What the router's screen says of a number typed right. It names it: one left there from before is another's. */
export const RIGHT = (number: string) => `✓ ${spaced(number)} is its number`;

/** A machine that asks, as the command that waits shows it. */
export interface Asking {
  /** Which it is, of those that asked: what is typed is for one of them. */
  n: number;
  name: string;
  system: string;
  arch: string;
  from: string;
  /** `waits` for its number to be typed here; `right`: it was, and a person is to say yes there. */
  state: "waits" | "right";
  /** Until when it may join. */
  until: number;
  /** Its number, once it was typed here: never before. */
  number?: string;
}

interface Request {
  id: string;
  asked: string;
  seal: string;
  router: string;
  number: string | undefined;
  shown: Omit<Asking, "state" | "until" | "number">;
  state: "asked" | "waits" | "right";
  until: number;
  heard: number;
  /** Answers held for it now, each told when something changed. */
  held: Set<() => void>;
}

/** One `machines add` that waits, and the machine that asks it now. */
interface Wait {
  id: string;
  watched: number;
  asks: number;
  request?: Request | undefined;
  /** A request whose body is being read has the place too. */
  reading: boolean;
}

export class ByName {
  readonly #fingerprint: () => string;
  readonly #now: () => number;
  #wait: Wait | undefined;
  /** The `machines add` whose machine a person said yes for there: it is joining. */
  #taken: string | undefined;

  constructor(fingerprint: () => string, now: () => number = Date.now) {
    this.#fingerprint = fingerprint;
    this.#now = now;
  }

  /** Waits for a machine that asks by name, for the `machines add` of this `id`: not while another waits (`close` it first). */
  open(id: string): boolean {
    if (this.waiting) return false;
    this.#wait = { id, watched: this.#now(), asks: 0, reading: false };
    return true;
  }

  close(): void {
    this.#end();
    this.#wait = undefined;
  }

  /** Whether a machine may ask now. To one that asks when none may, there is no such thing. */
  get waiting(): boolean {
    const wait = this.#wait;
    if (wait === undefined) return false;
    this.#tidy(wait);
    if (wait.asks >= MOST_ASKS && wait.request === undefined) this.#wait = undefined;
    else if (this.#now() - wait.watched > WATCHED_MS) this.close();
    return this.#wait !== undefined;
  }

  /** The command that waits is there still: whether machines may ask, the one that does, and whether one was `taken`. */
  watch(id: string): { open: boolean; asking?: Asking; taken?: true } {
    if (this.#taken === id) return { open: false, taken: true };
    if (this.#wait?.id !== id || !this.waiting) return { open: false };
    this.#wait.watched = this.#now();
    const { request } = this.#wait;
    if (request === undefined || request.state === "asked") return { open: true };
    const { shown, state, until, number } = request;
    return {
      open: true,
      asking: { ...shown, state, until, ...(state === "right" && number !== undefined ? { number } : {}) },
    };
  }

  /** Ends an ask whose time is over, or whose machine is heard no more: it waits for its own answer until it is right. */
  #tidy(wait: Wait): void {
    const { request } = wait;
    if (request === undefined) return;
    const gone = request.state !== "right" && request.held.size === 0 && this.#now() - request.heard > HEARD_MS;
    if (gone || this.#now() > request.until) this.#end();
  }

  #end(): void {
    const request = this.#wait?.request;
    if (this.#wait !== undefined) this.#wait.request = undefined;
    for (const tell of request?.held ?? []) tell();
  }

  /** Takes the one place there is, while a request is read: nothing when a machine has it. */
  place(): { free: () => void; mine: () => boolean } | undefined {
    const wait = this.#wait;
    if (!this.waiting || wait === undefined || wait.reading || wait.request !== undefined) return undefined;
    wait.reading = true;
    return {
      free: () => {
        wait.reading = false;
      },
      // The command that waited may have ended while it was read, and another wait since.
      mine: () => this.waiting && this.#wait === wait,
    };
  }

  /**
   * A machine asks, with this text: it gets the router's random part, having sealed its own. Each counts, whatever comes
   * of it: one that starts again and again until its number is another's has no more tries than these.
   */
  ask(
    asked: string,
    seal: string,
    name: string,
    about: About,
    from: string,
  ): { id: string; router: string } | undefined {
    const wait = this.#wait;
    if (!this.waiting || wait === undefined || wait.request !== undefined) return undefined;
    const now = this.#now();
    const [id, router] = [randomBytes(16).toString("hex"), nonce()];
    const { system, arch } = about;
    wait.request = {
      ...{
        id,
        asked,
        seal,
        router,
        number: undefined,
        state: "asked",
        until: now + ASK_MS,
        heard: now,
        held: new Set(),
      },
      shown: { n: ++wait.asks, name, system, arch, from },
    };
    return { id, router };
  }

  /** Whether the machine that asks now is the one of this `id`. */
  has(id: string): boolean {
    return this.#of(id) !== undefined;
  }

  #of(id: string): Request | undefined {
    const request = this.waiting ? this.#wait?.request : undefined;
    return request !== undefined && timingSafeEqual(sha256([request.id]), sha256([id])) ? request : undefined;
  }

  /**
   * The machine opens its seal, and hears how its ask is: `right` once a person typed its number here, `waits` when none
   * did before `over`, and nothing when there is no such ask (any more). One that opens another seal ends it.
   */
  async hear(id: string, machine: string, over: AbortSignal): Promise<"waits" | "right" | undefined> {
    const request = this.#of(id);
    if (request === undefined) return undefined;
    if (sealOf(machine) !== request.seal) {
      this.#end();
      return undefined;
    }
    if (request.state === "asked") {
      const { asked, router } = request;
      request.number = numberOf({ fingerprint: this.#fingerprint(), asked, machine, router });
      request.state = "waits";
    }
    if (request.state === "waits" && !over.aborted) {
      const told = Promise.withResolvers<void>();
      const tell = () => told.resolve();
      request.held.add(tell);
      over.addEventListener("abort", tell);
      const late = setTimeout(tell, request.until - this.#now() + 1);
      await told.promise;
      clearTimeout(late);
      over.removeEventListener("abort", tell);
      request.held.delete(tell);
    }
    request.heard = this.#now();
    const { state } = this.#of(id) ?? {};
    return state === "waits" || state === "right" ? state : undefined;
  }

  /**
   * What a person typed here for the machine that asks: whether it is its number. The number itself is never said: it is
   * to come from that machine's screen. One that is wrong may be typed again, since it says nothing to anyone else.
   */
  typed(id: string, n: number, number: string): boolean | undefined {
    const request = this.#wait?.id === id && this.waiting ? this.#wait.request : undefined;
    if (request?.shown.n !== n || request.state !== "waits") return undefined;
    if (number.replace(/\s/g, "") !== request.number) return false;
    request.state = "right";
    for (const tell of request.held) tell();
    return true;
  }

  /** A person refused the machine that asks, here. */
  refuse(id: string, n: number): void {
    if (this.#wait?.id === id && this.#wait.request?.shown.n === n) this.#end();
  }

  /**
   * A person said yes or no there: with yes, once its number was typed here, the `machines add` it joins by, and nothing
   * asks any more.
   */
  said(id: string, machine: string, yes: boolean): string | undefined {
    const request = this.#of(id);
    if (request === undefined || sealOf(machine) !== request.seal) return undefined;
    const right = request.state === "right";
    if (yes && !right) return undefined;
    if (!yes) {
      this.#end();
      return undefined;
    }
    this.#taken = this.#wait?.id;
    this.close();
    return this.#taken;
  }
}
