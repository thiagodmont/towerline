import { minutes } from "./history.ts";
import { duration } from "./run.ts";

/*
 * What the dashboard's pages are made with (`pages.ts`): HTML with every value escaped, links, and how times, names and targets
 * are said.
 */

/** HTML already escaped, or made here: put as it is. */
export class Html {
  constructor(readonly text: string) {}
  toString(): string {
    return this.text;
  }
}

/** Text as HTML: the five characters that mean something there escaped, and control characters shown as `?`. */
export function escape(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "?")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export type Part = string | number | Html | null | undefined | false | readonly Part[];

function part(value: Part): string {
  if (value === null || value === undefined || value === false) return "";
  if (value instanceof Html) return value.text;
  if (Array.isArray(value)) return value.map(part).join("");
  return escape(String(value));
}

/** A template of HTML: what goes in it is escaped, but `Html` (other templates) and lists of them. */
export function html(strings: TemplateStringsArray, ...values: Part[]): Html {
  return new Html(strings.reduce((out, s, i) => out + s + (i < values.length ? part(values[i] as Part) : ""), ""));
}

/** What a page's query may say, in the order a link says it. */
const QUERY = ["project", "branch", "pr", "name", "state", "since", "join", "machine", "cloud", "there", "do"] as const;
export type Query = { [K in (typeof QUERY)[number]]?: string | undefined };

/** A link to a page of the dashboard: its route (after `#`), with a query of the values given. */
export function route(path: string, query: Query = {}): string {
  const params = new URLSearchParams();
  for (const key of QUERY) if (query[key] !== undefined && query[key] !== "") params.set(key, query[key]);
  const q = params.toString();
  return `#${path}${q === "" ? "" : `?${q}`}`;
}

/** The page of the router, its standby, the machines and the clouds: `/machines` until 0.33.0, which leads there still. */
export const ROUTER = "/router";

/** A time of day in the agent's time zone, with its day once it isn't today's; with its seconds when asked. */
export type Clock = (ms: number, seconds?: boolean) => string;

/** A time that went by, in words: as `duration`, in hours from one on ("6 min 42 s", "1 h 49 min"). */
export function span(ms: number): string {
  return ms < 3600_000 ? duration(ms) : minutes(ms);
}

/** The machine that is asked, where its own name isn't what is asked or known. */
export const THIS = "this machine";

export function plural(n: number, word: string, words = `${word}s`): string {
  return `${n} ${n === 1 ? word : words}`;
}

/** A word with its first letter large: a label, or a sentence's start. */
export function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * The targets there are, as they are named: any other goes by its own name, in grey. The user's machines are one,
 * `Local`, in one colour: this one (`local`) and the others (`machine`), each said by its name where it matters.
 */
export const TARGETS: Readonly<Record<string, string>> = {
  local: "Local",
  machine: "another of your machines",
  github: "GitHub",
  instabox: "Instabox",
  boat: "Boat",
  celesto: "Celesto",
};

export function targetName(target: string): string {
  // It may be a machine's name, which may be any word.
  return Object.hasOwn(TARGETS, target) ? (TARGETS[target] as string) : target;
}

/** The systems' names, in words. */
const SYSTEM_NAMES: Readonly<Record<string, string>> = { macos: "macOS", linux: "Linux" };
/** A system by its name, or as the machine says it. */
export const systemName = (system: string) =>
  (Object.hasOwn(SYSTEM_NAMES, system) ? SYSTEM_NAMES[system] : system) as string;

/** Words of the CLI's, with what they quote in backticks as code. */
export function quoted(text: string): Part {
  return text.split("`").map((piece, i) => (i % 2 === 1 ? html`<code>${piece}</code>` : piece));
}

/** Names, as they are said: "web, api and docs". */
export const listed = (names: readonly string[]) =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
