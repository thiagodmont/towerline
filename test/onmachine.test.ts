import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, startAgent } from "../src/agent.ts";
import { onMachine } from "../src/onmachine.ts";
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

  it("is this machine by its own name, and nothing when no machine has it", async () => {
    agent = startAgent({ dir, network: { name: "studio" } });
    expect(await asked("Studio")).toEqual({ on: "here" });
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
