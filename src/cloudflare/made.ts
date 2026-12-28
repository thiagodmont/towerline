import { readFileSync } from "node:fs";

/** What is in an account for this machine's standby (`cloudflare.json`). */
export interface Made {
  account: string;
  worker: string;
  /** The Towerline that sent it there. */
  version: string;
  /** What Cloudflare calls its containers, once that was asked: its snapshots are found by it. */
  application?: string;
  /** Which keys of Celesto's were sent there (`StarterAt.celesto`), or were about to be. */
  celesto?: readonly string[];
}

/** What there is on Cloudflare from this machine, or none. Throws when the file that says it can't be read. */
export function readMade(file: string): Made | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return undefined;
    throw error;
  }
  const said: unknown = JSON.parse(text);
  const { account, worker, version, application, celesto = [] } = Object(said) as Record<string, unknown>;
  if (![account, worker, version, application ?? "", ...[celesto].flat()].every((its) => typeof its === "string"))
    throw new Error(`\`${file}\` doesn't say what is on Cloudflare`);
  return said as Made;
}
