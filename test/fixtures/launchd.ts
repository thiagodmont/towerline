import { type Agent, startAgent } from "../../src/agent.ts";
import type { System } from "../../src/system.ts";

type Exec = System["exec"];

/**
 * A made-up launchd for the agent of the folder `dir()`: `bootstrap` and `kickstart` start one in this process, as
 * its service would (`launchd: true`), unless another holds the folder; `bootout` stops it. An agent that leaves
 * (`Agent.left`) is stopped, as its process would be. Remembers what was run.
 */
export function fakeLaunchd(dir: () => string, { bootstrap = 0, starts = true } = {}) {
  const ran: string[][] = [];
  const agents = new Set<Agent>();
  const ok = { code: 0, out: "", err: "" };
  const launch = () => {
    if (!starts) return;
    try {
      const agent = startAgent({ dir: dir(), service: "launchd" });
      agents.add(agent);
      void agent.left.then(() => (agents.delete(agent) ? agent.stop() : undefined));
    } catch {
      // Another agent holds the folder: launchd's leaves.
    }
  };
  const stopAll = async () => {
    for (const agent of [...agents]) {
      agents.delete(agent);
      await agent.stop();
    }
  };
  const exec: Exec = async (command) => {
    ran.push([...command]);
    switch (command[1]) {
      case "bootstrap":
        if (bootstrap !== 0) return { code: bootstrap, out: "", err: "Bootstrap failed: 5: Input/output error" };
        launch();
        return ok;
      case "kickstart":
        launch();
        return ok;
      case "bootout": {
        const loaded = agents.size > 0;
        await stopAll();
        return loaded ? ok : { code: 3, out: "", err: "not loaded" };
      }
      default:
        return { code: 3, out: "", err: "not loaded" };
    }
  };
  return { ran, exec, agents, stopAll };
}

/**
 * Submits a job to the agent on `socket`, as a run would, and waits for its slot: `end` reports it passed.
 */
export async function holdJob(socket: string) {
  const { AgentClient, events } = await import("../../src/client.ts");
  const res = await fetch("http://towerline/v1/jobs", {
    unix: socket,
    method: "POST",
    body: JSON.stringify({ project: "web", name: "e2e", command: ["x"] }),
  });
  const stream = events(res);
  const queued = (await stream.next()).value as { job: { id: string }; token: string };
  const started = (await stream.next()).value as { event: string };
  return {
    id: queued.job.id,
    started: started.event === "started",
    end: () =>
      new AgentClient(socket).request("POST", `/v1/jobs/${queued.job.id}/end`, { exitCode: 0, token: queued.token }),
  };
}
