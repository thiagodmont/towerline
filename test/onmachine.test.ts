import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, startAgent } from "../src/agent.ts";
import { onMachine } from "../src/onmachine.ts";
import { paths } from "../src/paths.ts";
import { realSystem } from "../src/system.ts";

let dir: string;
let agent: Agent | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-on-"));
});
afterEach(async () => {
  await agent?.stop();
  agent = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe("what `--on` says", () => {
  const asked = (on: string, folder = dir) => onMachine(on, { ...realSystem(), self: ["false"] }, folder);

  it("is a target when one has the name, with nothing asked of an agent", async () => {
    // No agent could run in what is a file.
    const file = join(dir, "file");
    writeFileSync(file, "");
    for (const on of ["here", "local", "machine", "github"]) expect(await asked(on, file)).toEqual({ on });
    expect(await asked("phone", file)).toEqual({
      why: expect.stringMatching(/^couldn't ask the agent whether `phone` is one of your machines: ./),
      code: 125,
    });
  });

  it("is one machine for an agent that knows such jobs: another would run it on any, and is asked before it has it", async () => {
    let knows = true;
    let refuses = false;
    const machine = (name: string, here: boolean) => ({ name, here, role: { router: here, runner: !here } });
    const old = Bun.serve({
      unix: paths(dir).socket,
      fetch(req) {
        const { pathname, searchParams } = new URL(req.url);
        const name = searchParams.get("machine");
        if (pathname === "/v1/agent")
          return Response.json({
            version: "0.33.0",
            targets: [{ name: "cloud" }],
            ...(knows && name ? { onMachine: name } : {}),
          });
        if (refuses) return Response.json({ error: "its list can't be read" }, { status: 500 });
        return Response.json({
          machines: [machine("studio", true), machine("Phone", false), machine("github", false)],
        });
      },
    });
    try {
      expect(await asked("phone")).toEqual({ on: "machine", onMachine: "Phone" });
      // A target's name is the target, and one of the agent's own too; the machine is said so.
      for (const on of ["github", "cloud"]) expect(await asked(on)).toEqual({ on });
      expect(await asked("machine:github")).toEqual({ on: "machine", onMachine: "github" });
      expect(await asked("machine:cloud")).toEqual({
        why: "no machine is called `cloud` (machines: studio, Phone, github)",
        code: 2,
      });
      knows = false;
      expect(await asked("phone")).toEqual({
        why: "the agent (Towerline 0.33.0) doesn't know jobs for one machine, and would run it on any: restart it into this version once nothing runs or waits (`towerline agent restart`)",
        code: 125,
      });
      // What needs nothing new of it goes on.
      expect(await asked("studio")).toEqual({ on: "here" });
      refuses = true;
      expect(await asked("phone")).toMatchObject({ why: expect.stringContaining("its list can't be read"), code: 125 });
    } finally {
      await old.stop(true);
    }
  });

  it("is this machine by its own name, and nothing when no machine has it", async () => {
    agent = startAgent({ dir, network: { name: "studio" } });
    for (const on of ["Studio", "machine:studio"]) expect(await asked(on)).toEqual({ on: "here" });
    expect(await asked("phone\x1b[31m")).toEqual({
      why: expect.stringMatching(
        /^no target and no machine is called `phone.*` \(targets: here, .*; machines: studio\)$/,
      ),
      code: 2,
    });
    expect((await asked("phone\x1b[31m")) as { why: string }).not.toMatchObject({
      why: expect.stringContaining("\x1b"),
    });
  });
});
