import starter from "../starter.ts" with { type: "text" };
import starterApi from "../starterapi.ts" with { type: "text" };
import host from "./host.ts" with { type: "text" };
import worker from "./worker.ts" with { type: "text" };

/*
 * What `towerline router add cloudflare` sends to Cloudflare (docs/plan/cloudflare.md › Setting it up): the Worker's source as
 * it is here, which is in Towerline's program too, and what wrangler is to know of it.
 */

/** The Worker's files, by where they are to one another. */
const SOURCES = {
  "src/cloudflare/worker.ts": worker,
  "src/cloudflare/host.ts": host,
  "src/starter.ts": starter,
  "src/starterapi.ts": starterApi,
} as unknown as Readonly<Record<string, string>>;

const CLASS = "StandbyStarter";

/** All that wrangler needs to deploy it as `worker`, by path. `packages`: see `Env.PACKAGES`. */
export function filesOf(worker: string, account: string, packages?: string): Record<string, string> {
  const config = {
    ...{ name: worker, account_id: account, main: "src/cloudflare/worker.ts", compatibility_date: "2026-12-20" },
    // At its own address on workers.dev, and at no other.
    ...{ workers_dev: true, preview_urls: false },
    // What it is told isn't kept in a log.
    observability: { enabled: false },
    containers: [{ name: worker, class_name: CLASS, scheduling_policy: "durable_object", ssh: { enabled: false } }],
    durable_objects: { bindings: [{ name: "STARTER", class_name: CLASS }] },
    exports: { [CLASS]: { type: "durable-object", storage: "sqlite" } },
    ...(packages === undefined ? {} : { vars: { PACKAGES: packages } }),
  };
  return { ...SOURCES, "wrangler.json": JSON.stringify(config, null, 2) };
}
