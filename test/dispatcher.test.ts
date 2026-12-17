import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACTIONS, actionName } from "../src/actions.ts";
import { resultIn } from "../src/remote.ts";
import { readWorkflow } from "../src/workflows.ts";

const root = join(import.meta.dir, "..");
const FILE = ".github/workflows/towerline.yml";
const text = readFileSync(join(root, FILE), "utf8");

describe("the dispatcher (.github/workflows/towerline.yml)", () => {
  it("is a workflow GitHub takes, started by hand only", () => {
    const workflow = readWorkflow(root, FILE);
    expect(workflow.errors).toEqual([]);
    expect(workflow.dispatch).toBe(true);
  });

  it("sets up every tool the action table names, with an action the table says sets it up", () => {
    const tools = new Set(Object.values(ACTIONS).flatMap((use) => (use.kind === "tool" ? [use.tool] : [])));
    for (const tool of tools) {
      const step = new RegExp(`- if: fromJSON\\(inputs\\.tools\\)\\.${tool}\\n {8}uses: ([^\\s#]+)`).exec(text);
      expect(step).not.toBeNull();
      const use = ACTIONS[actionName((step as RegExpExecArray)[1] as string)];
      expect(use?.kind === "tool" ? use.tool : undefined).toBe(tool);
    }
  });

  it("ends with the result line the targets read, with the steps' exit code", () => {
    const script = /- name: How it ended\n {8}if: always\(\)\n {8}run: \|\n((?: {10}.*\n?)+)/.exec(text)?.[1];
    expect(script).toBeDefined();
    const run = (files: Record<string, string>) => {
      const temp = mkdtempSync(join(tmpdir(), "tl-dispatch-"));
      try {
        for (const [name, content] of Object.entries(files)) writeFileSync(join(temp, name), content);
        const said = spawnSync("bash", ["-c", (script as string).replace(/^ {10}/gm, "")], {
          env: { ...process.env, RUNNER_TEMP: temp },
          encoding: "utf8",
        });
        return resultIn(said.stdout);
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    };
    expect(run({ "result.json": '{"result":"failure","outputs":{"a":"1"}}', exit: "4\n" })).toEqual({
      exitCode: 4,
      result: { result: "failure", outputs: { a: "1" } },
    });
    // Its steps never ran (the setup failed): no exit code, no result.
    expect(run({})).toEqual({ exitCode: null });
  });
});
