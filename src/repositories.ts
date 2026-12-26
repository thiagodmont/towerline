import { isRelativePath, repoUrl } from "./codehost.ts";

/*
 * Which repositories a machine may run jobs of (docs/plan/machines.md › Limiting a machine to some projects). A project
 * is known here by its repository's address, which is where its code comes from: its name is its folder's, or whatever
 * its run says.
 */

/** The most repositories a machine's limit names, and the longest address one has. */
export const MOST_PROJECTS = 100;
const MOST_LETTERS = 2000;

/**
 * A repository on github.com, in the forms git takes: read from the text itself, as git does. An address read any looser
 * (its `..` or `%2e` worked out, its port left out) might pass here for another than the one git fetches.
 */
const ON_GITHUB = /^(?:(?:https:\/\/|ssh:\/\/git@)github\.com\/|git@github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i;

/** `owner/name` of an address that is surely GitHub's own, or nothing. */
export function onGitHub(repo: string): string | undefined {
  const [, owner, name] = ON_GITHUB.exec(repo) ?? [];
  if (owner === undefined || name === undefined || /^\.+$/.test(owner) || /^\.+$/.test(name)) return undefined;
  return `${owner}/${name}`;
}

/** What two addresses of one repository have in common: only GitHub's are known to be one, any other is as written. */
function keyOf(repo: string): string {
  const its = onGitHub(repo);
  // Begun as no address is: a folder may be called `github.com/acme/web`.
  return its === undefined ? repo : `\0github/${its}`.toLowerCase();
}

/** Whether two addresses are surely one repository's. */
export function sameRepository(a: string, b: string): boolean {
  return keyOf(a) === keyOf(b);
}

/** Whether a machine with this limit may run a job of `repo`: none of an unknown repository, once it has a limit. */
export function mayRun(only: readonly string[] | null, repo: string | undefined): boolean {
  return only === null || (repo !== undefined && only.some((one) => sameRepository(one, repo)));
}

/** Whether a value is a limit as it is kept: addresses, however many. */
export function isLimit(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= MOST_PROJECTS && value.every(isAddress);
}

function isAddress(value: unknown): value is string {
  return typeof value === "string" && value !== "" && value.length <= MOST_LETTERS && !/[\s\p{C}]/u.test(value);
}

/** A repository's address as it is shown: `acme/web` on GitHub, else without its scheme, its account and `.git`. */
export function shownRepository(repo: string): string {
  return (
    onGitHub(repo) ??
    (repo
      .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
      .replace(/^[^@/]*@/, "")
      .replace(/\/+$/, "")
      .replace(/\.git$/, "") ||
      repo)
  );
}

/** The last part of a repository's address: what its project is mostly called. */
const lastOf = (repo: string) =>
  shownRepository(repo)
    .split(/[/:\\]/)
    .at(-1) as string;

/** What each of these repositories is called in a list: its last part, or its address where two have the same. */
export function repositoryNames(repos: readonly string[]): string[] {
  const names = repos.map((repo) => lastOf(repo));
  return repos.map((repo, i) => {
    const name = names[i] as string;
    const shared = names.filter((other) => other.toLowerCase() === name.toLowerCase()).length > 1;
    return shared ? shownRepository(repo) : name;
  });
}

/** A repository whose jobs this machine ran, and a project's name those had. */
export interface Ran {
  project: string;
  repo: string;
}

/** Each repository once, whatever forms its address had. */
export function eachOnce(repos: readonly string[]): string[] {
  return [...new Map(repos.toReversed().map((repo) => [keyOf(repo), repo])).values()].toReversed();
}

/**
 * The repositories a user means: each by its address, or as one of those that `ran` here is called (`web`, `acme/web`,
 * or its folder's name). Throws, saying what to give, for one that is none of them, or several.
 */
export function repositoriesOf(asked: readonly string[], ran: readonly Ran[]): string[] {
  const found = asked.map((given) => {
    const its = given.trim();
    // A URL, a path, or `host:path`, as ssh takes it: no project's name has a colon.
    if (/^[^\s/]+:|^\//.test(its)) {
      const address = repoUrl(its);
      if (!isAddress(address)) throw new Error("a repository's address has no spaces, and at most 2000 letters");
      return address;
    }
    const called = (name: string) => name.toLowerCase() === its.toLowerCase();
    // A path from a folder is the address of no job any more (they have the whole one): of old ones alone.
    const those = eachOnce(
      ran
        .filter(({ project, repo }) => called(project) || called(shownRepository(repo)) || called(lastOf(repo)))
        .map(({ repo }) => repo),
    ).filter((repo) => isAddress(repo) && !isRelativePath(repo));
    if (those.length === 1) return those[0] as string;
    throw new Error(
      those.length === 0
        ? `no repository whose jobs ran here is called \`${its}\`: give its address (\`git remote get-url origin\`), or \`.\` in its folder`
        : `\`${its}\` is several repositories: say which (${those.map((repo) => onGitHub(repo) ?? repo).join(", ")})`,
    );
  });
  if (found.length === 0) throw new Error("a limit names one project at least");
  const only = eachOnce(found);
  if (only.length > MOST_PROJECTS) throw new Error(`a machine is limited to ${MOST_PROJECTS} projects at most`);
  return only;
}
