import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/*
 * What this agent asked of a provider that can't say whose a machine is (docs/plan/boxes.md › Celesto's computers): a
 * file for each, in Towerline's folder, written before it is asked for and removed once the machine is gone. So one made
 * as the agent crashed is found again, and only a machine written here is ever deleted.
 */

/** A machine asked for. */
export interface Asked {
  /** What it was asked for with: asked again with the same key and the same request, its provider says the same machine. */
  key: string;
  /** The job it is for. */
  job: string;
  /** What was asked, whole. */
  request: unknown;
  /** Its id, once its provider said it. */
  box?: string;
  /** Which sign-in it was asked for with, as a short hash: another's account knows nothing of it, nor of its key. */
  by?: string;
}

const FILE = /^towerline-[0-9a-f-]{36}\.json$/;

export class Made {
  readonly #folder: string;

  constructor(folder: string) {
    this.#folder = folder;
  }

  /** Writes down that one is about to be asked for: when it can't be, none may be. */
  ask(job: string, request: unknown, by?: string): Asked {
    const asked: Asked = { key: `towerline-${randomUUID()}`, job, request, ...(by === undefined ? {} : { by }) };
    this.#write(asked);
    return asked;
  }

  /** It was made: which it is. */
  is(asked: Asked, box: string): Asked {
    const made = { ...asked, box };
    this.#write(made);
    return made;
  }

  /** Those another folder had written down, whose agent this one goes on from: each as it was. */
  put(all: readonly Asked[]): void {
    for (const asked of all) if (FILE.test(`${asked.key}.json`)) this.#write(asked);
  }

  /** There is none, or no more. */
  forget({ key }: Pick<Asked, "key">): void {
    rmSync(join(this.#folder, `${key}.json`), { force: true });
  }

  /** Those of another agent, whose folder this one is a copy of: left to it. Throws when they can't be forgotten. */
  forgetAll(): void {
    try {
      rmSync(this.#folder, { recursive: true, force: true });
    } catch (error) {
      const why = `\`${this.#folder}\` is a copy of another agent's, whose machines it says, and can't be removed`;
      throw new Error(`${why}: ${(error as Error).message}`);
    }
  }

  /** Every one written here; `unread` hears the file of one that can't be read, which keeps none of the others back. */
  all(unread: (file: string, why: string) => void = () => {}): Asked[] {
    if (!existsSync(this.#folder)) return [];
    return readdirSync(this.#folder)
      .filter((name) => FILE.test(name))
      .flatMap((name) => {
        const file = join(this.#folder, name);
        try {
          return [JSON.parse(readFileSync(file, "utf8")) as Asked];
        } catch (error) {
          unread(file, (error as Error).message);
          return [];
        }
      });
  }

  /** Whole or not at all, and on the disk before anything follows from it. */
  #write(asked: Asked): void {
    mkdirSync(this.#folder, { recursive: true, mode: 0o700 });
    const file = join(this.#folder, `${asked.key}.json`);
    writeFileSync(`${file}.new`, JSON.stringify(asked), { mode: 0o600, flush: true });
    renameSync(`${file}.new`, file);
  }
}
