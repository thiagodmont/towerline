import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACTIONS, actionName, RUST_PARTS } from "../src/actions.ts";
import { evaluate, truthy, type Value } from "../src/expressions.ts";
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
      const step = new RegExp(`- if: fromJSON\\(env\\.TOOLS\\)\\.${tool}\\n {8}uses: ([^\\s#]+)`).exec(text);
      expect(step).not.toBeNull();
      const use = ACTIONS[actionName((step as RegExpExecArray)[1] as string)];
      expect(use?.kind === "tool" ? use.tool : undefined).toBe(tool);
    }
  });

  it("gives each tool's action all that a job's steps can ask of it", () => {
    for (const use of Object.values(ACTIONS)) {
      if (use.kind !== "tool") continue;
      const carried = use.carry ?? [];
      const asked = [
        ...((use.version ?? []).some((name) => !carried.includes(name)) ? ["version"] : []),
        ...(use.versionFile === undefined ? [] : ["file"]),
        ...carried,
        ...(use.tool === "cargo" ? RUST_PARTS.map(({ name }) => name) : []),
      ];
      // In both jobs' steps.
      for (const key of asked) expect(text.split(`fromJSON(env.TOOLS).${use.tool}.${key} `)).toHaveLength(3);
    }
  });

  it("asks for no input that Towerline doesn't send: a project's older copy takes the same ones", () => {
    const inputs = /workflow_dispatch:\n {4}inputs:\n([\s\S]*?)\n {2}\S/.exec(text)?.[1] ?? "";
    expect([...inputs.matchAll(/^ {6}(\S+):$/gm)].map(([, name]) => name)).toEqual([
      "name",
      "commit",
      "runs-on",
      "towerline",
      "spec",
      "tools",
    ]);
  });

  it("runs a pull request's jobs with the same tool and Towerline steps a dispatched job has", () => {
    const steps = (job: string) => {
      const from = text.indexOf(`\n  ${job}:\n`);
      const next = text.slice(from + 1).search(/\n {2}[a-z-]+:\n/);
      return next === -1 ? text.slice(from) : text.slice(from, from + 1 + next);
    };
    const shared = (body: string) => {
      const start = body.indexOf("      # The tools the job's setup steps ask for");
      return body.slice(start, body.indexOf("      - ", body.indexOf("      - name: Towerline") + 10));
    };
    const dispatched = steps("job");
    const pull = steps("pull-request");
    expect(shared(dispatched)).toContain("      - name: Towerline");
    expect(shared(dispatched)).toContain("fromJSON(env.TOOLS).node");
    expect(shared(pull)).toBe(shared(dispatched));
    expect(dispatched).toContain("TOOLS: ${{ inputs.tools || '{}' }}");
    expect(pull).toContain("TOOLS: ${{ toJSON(matrix.cell.tools) }}");
    // Its code runs on GitHub's machine alone, after a plan of which jobs run where.
    expect(pull).toContain('TOWERLINE_TARGETS: ""');
    expect(pull).toContain("cell: ${{ fromJSON(needs.plan.outputs.cells) }}");
    expect(pull).toContain("CELL: ${{ matrix.cell.id }}");
    expect(pull).toContain('run: towerline pull-request run --cell "$CELL"');
    expect(steps("plan")).toContain("run: towerline pull-request plan");
    // GitHub shows a skipped job's name as written: the names that can be skipped have no expression.
    expect(dispatched).toContain("name: dispatched job\n");
    expect(pull).toContain("name: pull request\n");
    expect(text).not.toMatch(/^\s+pull_request_target:/m);
  });

  it("plans every pull request, or those from outside alone when the repository's variable says so", () => {
    const condition = /\n {2}plan:\n {4}if: >-\n((?: {6}.*\n)+)/.exec(text)?.[1]?.replace(/\s+/g, " ").trim() ?? "";
    const plans = (said: string | undefined, type: string, head: string | null) => {
      const github: Value = {
        event_name: "pull_request",
        repository: "acme/web",
        event: { pull_request: { user: { type }, head: { repo: head === null ? null : { full_name: head } } } },
      };
      const vars: Value = said === undefined ? {} : { TOWERLINE_PULL_REQUESTS: said };
      return truthy(evaluate(condition, { contexts: { github, vars }, status: "success" }));
    };
    // As `fromOutside` tells them: a bot's, a fork's, one whose fork is gone.
    const outside = [
      ["Bot", "acme/web"],
      ["User", "someone/web"],
      ["User", null],
    ] as const;
    for (const [type, head] of outside) expect(plans("outside", type, head)).toBe(true);
    expect(plans("outside", "User", "acme/web")).toBe(false);
    for (const [type, head] of [...outside, ["User", "acme/web"] as const])
      expect(plans(undefined, type, head)).toBe(true);
  });

  it("caches nothing: a job may run any commit, and the next would read what it left", () => {
    // What turns off the cache of each action that has one on by default, in both jobs' steps.
    const off = {
      "actions/setup-node": "package-manager-cache: false",
      "actions/setup-go": "cache: false",
      "oven-sh/setup-bun": "no-cache: true",
      "astral-sh/setup-uv": "enable-cache: false",
    };
    for (const [action, line] of Object.entries(off)) {
      const steps = text.split(/\n {6}- /).filter((step) => step.includes(`uses: ${action}@`));
      expect(steps).toHaveLength(2);
      for (const step of steps) expect(step).toContain(`\n          ${line}`);
    }
    expect(text).not.toMatch(/uses: actions\/cache|^ {10}cache: (?!false)/m);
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
