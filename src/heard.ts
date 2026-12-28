import type { Git } from "./checkout.ts";
import type { CodeHost } from "./codehost.ts";
import { cloneOf, makeClone } from "./pushes.ts";
import type { Heard } from "./standby.ts";
import { Lying, type Watched } from "./watch.ts";

/*
 * The branches a standby watches in its router's place (docs/plan/standby.md › What it runs): by each repository's address,
 * from a clone of its own, as it has no working tree.
 */

/**
 * How long a new head lies here while its router is there and only lent its pushes: until the next look at the branches. What that
 * one's own hook or terminal runs has a status by then.
 */
export const LENT_LIE_MS = 20_000;

export interface HeardOptions {
  repositories: readonly Heard[];
  /** Where the clones are (`Paths.pushed`). */
  folder: string;
  git: Git;
  hostOf: (repo: string) => Pick<CodeHost, "hasStatus" | "mayPush"> | undefined;
  say: (line: string) => void;
  /** Whether a new head is to lie first (`Look.lies`). */
  lies?: () => boolean;
  now?: () => number;
}

export class HeardRepositories {
  readonly #o: HeardOptions;
  /** Whether each may be watched, by its address, once that is known. */
  readonly #may = new Map<string, boolean>();
  readonly #said = new Set<string>();
  readonly #lying = new Lying();

  constructor(options: HeardOptions) {
    this.#o = options;
  }

  /** Those it may watch, each with its clone there. */
  async watched(): Promise<Watched[]> {
    const { repositories, folder, git, say } = this.#o;
    const found: Watched[] = [];
    for (const its of repositories) {
      if (!(await this.#mayWatch(its))) continue;
      const { project, repo, watch } = its;
      const root = cloneOf(folder, repo);
      try {
        await makeClone(root, repo, git);
        found.push({ project, root, repo, watch });
      } catch (error) {
        say(`${project}: couldn't make its clone: ${(error as Error).message}`);
      }
    }
    return found;
  }

  /**
   * Whether another Towerline has a commit's jobs already, as its statuses say; `later` while it lies, as its router may be about
   * to say so. Throws while that can't be known, and when the login may not push to the repository any more: that is asked again
   * for each commit.
   */
  async elsewhere(head: string, repo: string): Promise<boolean | "later"> {
    const host = this.#o.hostOf(repo);
    const may = await host?.mayPush();
    if (may === false) {
      this.#may.set(repo, false);
      throw new Error("this standby's login may not push to it any more");
    }
    const has = may === undefined ? undefined : await host?.hasStatus(head);
    if (has === undefined) throw new Error("its code host didn't say whether another Towerline has its jobs already");
    const { now = Date.now, lies } = this.#o;
    return has || (this.#lying.lies(head, repo, now(), lies?.() === true ? LENT_LIE_MS : 0) ? "later" : false);
  }

  /**
   * Whether it runs what is pushed to a repository: only one that its own login may push to. Any login can read a public
   * one, and a stranger's would run its jobs on this user's clouds.
   */
  async #mayWatch({ project, repo }: Heard): Promise<boolean> {
    const known = this.#may.get(repo);
    if (known !== undefined) return known;
    const host = this.#o.hostOf(repo);
    const may = host === undefined ? false : await host.mayPush();
    if (may !== undefined) this.#may.set(repo, may);
    if (may === true) return true;
    this.#once(
      `${project}: its branches aren't watched${may === undefined ? " yet" : ""}: ${
        host === undefined
          ? "Towerline doesn't know its code host"
          : may === undefined
            ? "its code host didn't say whether this standby may push to it"
            : "this standby's login may not push to it"
      }`,
    );
    return false;
  }

  #once(line: string): void {
    if (this.#said.has(line)) return;
    this.#said.add(line);
    this.#o.say(line);
  }
}
