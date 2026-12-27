import { readFileSync } from "node:fs";
import githubToken from "../githubtoken.ts" with { type: "file" };
import starter from "../starter.ts" with { type: "file" };
import starterApi from "../starterapi.ts" with { type: "file" };
import host from "./host.ts" with { type: "file" };
import type { Env } from "./host.ts";
import worker from "./worker.ts" with { type: "file" };

/*
 * What `towerline router add cloudflare` sends to Cloudflare (docs/plan/cloudflare.md › Setting it up): the Worker's source as
 * it is here, which is in Towerline's program too, and what wrangler is to know of it. They are taken as files, by their paths: as
 * text, Bun's coverage of the same files as code was lost.
 */

/** The paths of the Worker's files, by where they are to one another. */
const SOURCES = {
  "src/cloudflare/worker.ts": worker,
  "src/cloudflare/host.ts": host,
  "src/githubtoken.ts": githubToken,
  "src/starter.ts": starter,
  "src/starterapi.ts": starterApi,
} as unknown as Readonly<Record<string, string>>;

const CLASS = "StandbyStarter";

/** All that wrangler needs to deploy it as `worker`, by path, with these variables beside its secrets (`Env`). */
export function filesOf(
  worker: string,
  account: string,
  vars: Pick<Env, "SENT" | "PACKAGES" | "STARTS">,
): Record<string, string> {
  const config = {
    ...{ name: worker, account_id: account, main: "src/cloudflare/worker.ts", compatibility_date: "2026-12-20" },
    // At its own address on workers.dev, and at no other.
    ...{ workers_dev: true, preview_urls: false },
    // What it is told isn't kept in a log.
    observability: { enabled: false },
    containers: [{ name: worker, class_name: CLASS, scheduling_policy: "durable_object", ssh: { enabled: false } }],
    durable_objects: { bindings: [{ name: "STARTER", class_name: CLASS }] },
    exports: { [CLASS]: { type: "durable-object", storage: "sqlite" } },
    vars,
  };
  const texts = Object.entries(SOURCES).map(([path, file]) => [path, readFileSync(file, "utf8")]);
  return { ...Object.fromEntries(texts), "wrangler.json": JSON.stringify(config, null, 2) };
}
