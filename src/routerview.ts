import { type RouterView, readStarter } from "./beats.ts";
import { writeSecret } from "./certificate.ts";
import { AgentClient, ensureAgent } from "./client.ts";
import { type Paths, paths } from "./paths.ts";
import { starter } from "./service.ts";
import type { System } from "./system.ts";

/** How long the agent has to ask its starter: a beat's answer, and what goes with it. */
const ASK_MS = 30_000;

/** What the agent says of its standby; once it asked its starter now, with `ask`. */
export async function routerView(dir: string, sys: System, ask = false): Promise<RouterView> {
  await ensureAgent(dir, { self: sys.self, start: starter(sys) });
  const client = new AgentClient(paths(dir).socket);
  const res = await client.request(ask ? "POST" : "GET", "/v1/router", undefined, AbortSignal.timeout(ASK_MS));
  if (res.status === 404) throw new Error("the agent is from before this: `towerline agent restart`");
  if (!res.ok) throw new Error(((await res.json()) as { error?: string }).error ?? `the agent answered ${res.status}`);
  return (await res.json()) as RouterView;
}

/** Keeps whether its standby is to take over: said to the starter with the next beat. */
export function pauses(p: Paths, paused: boolean): void {
  const at = readStarter(p.starter);
  if (at === undefined) throw new Error("no standby is set up from this machine");
  writeSecret(p.starter, `${JSON.stringify({ ...at, paused })}\n`);
}
