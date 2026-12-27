import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NoOperationTraceWriter, parseWorkflow } from "@actions/workflow-parser";
import type { MappingToken } from "@actions/workflow-parser/templates/tokens/mapping-token";
import {
  condition,
  ExpressionFailure,
  evaluate,
  hashFiles,
  ifOf,
  type Scope,
  text,
  textOf,
  truthy,
  valueOf,
} from "../src/expressions.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-expr-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const scope = (contexts: Scope["contexts"] = {}, status: Scope["status"] = "success"): Scope => ({
  contexts,
  status,
  workspace: dir,
});

/** A workflow's job mapping, parsed, for its tokens. */
function jobOf(yaml: string): MappingToken {
  const parsed = parseWorkflow({ name: "w.yml", content: yaml }, new NoOperationTraceWriter());
  const root = parsed.value as MappingToken;
  const jobs = root.find("jobs") as MappingToken;
  return jobs.find("j") as MappingToken;
}

describe("an expression", () => {
  it("reads the contexts and GitHub's functions", () => {
    const s = scope({ matrix: { os: "macos" }, needs: { a: { outputs: { code: "false" } } } });
    expect(evaluate("format('on {0}', matrix.os)", s)).toBe("on macos");
    expect(evaluate("needs.a.outputs.code != 'false'", s)).toBe(false);
    expect(evaluate("needs.a.outputs.all == 'false' && 'x' || 'y'", s)).toBe("y");
    expect(evaluate("fromJSON('[1,2]')", s)).toEqual([1, 2]);
    expect(evaluate("matrix", s)).toEqual({ os: "macos" });
  });

  it("reads each doubled quote of a string as one", () => {
    expect(evaluate("'it''s ''all'' of them'", scope())).toBe("it's 'all' of them");
    expect(evaluate("format('''{0}''', '''''')", scope())).toBe("''''");
    expect(evaluate("'a''' == 'a''' && '' == ''", scope())).toBe(true);
  });

  it("knows how the job is: success, failure, cancelled, always", () => {
    expect(evaluate("success()", scope({}, "success"))).toBe(true);
    expect(evaluate("failure()", scope({}, "failure"))).toBe(true);
    expect(evaluate("success() || failure()", scope({}, "skipped"))).toBe(false);
    expect(evaluate("cancelled()", scope({}, "cancelled"))).toBe(true);
    expect(evaluate("always()", scope({}, "failure"))).toBe(true);
  });

  it("says what it can't read", () => {
    expect(() => evaluate("matrix.", scope())).toThrow(ExpressionFailure);
    expect(() => evaluate("nope.x", scope())).toThrow(/nope/);
  });

  it("counts as true as GitHub has it, and is written as GitHub writes it", () => {
    expect([null, false, 0, "", "x", 1, true, [], {}].map(truthy)).toEqual([
      false,
      false,
      false,
      false,
      true,
      true,
      true,
      true,
      true,
    ]);
    expect([null, true, 3, "a", [1], { a: 1 }].map(text)).toEqual(["", "true", "3", "a", "[1]", '{"a":1}']);
  });

  it("is an if: without ${{ }}, and success() && (…) unless it names a status function", () => {
    expect(condition(undefined)).toBe("success()");
    expect(condition(" ")).toBe("success()");
    expect(condition("${{ matrix.os == 'x' }}")).toBe("success() && ( matrix.os == 'x' )");
    expect(condition("always() && x")).toBe("always() && x");
    expect(condition("!cancelled()")).toBe("!cancelled()");
    // Named in a string, it isn't called.
    expect(condition("github.ref == 'always()'")).toBe("success() && (github.ref == 'always()')");
    expect(condition("'it''s' && failure()")).toBe("'it''s' && failure()");
  });
});

describe("a token's value", () => {
  it("evaluates what is in it, and gives mappings and lists as JSON", () => {
    const job = jobOf(`on: push
jobs:
  j:
    runs-on: \${{ matrix.os }}
    env:
      A: plain
      B: \${{ matrix.os }}-x
      C: 3
      D: true
    strategy:
      matrix:
        os: [a, b]
    steps:
      - run: echo
`);
    const s = scope({ matrix: { os: "linux" } });
    expect(valueOf(job.find("env"), s)).toEqual({ A: "plain", B: "linux-x", C: "3", D: "true" });
    expect(textOf(job.find("runs-on"), s)).toBe("linux");
    expect(valueOf((job.find("strategy") as MappingToken).find("matrix"), s)).toEqual({ os: ["a", "b"] });
    expect(valueOf(undefined, s)).toBeNull();
    expect(textOf(undefined, s)).toBe("");
  });

  it("gives an if: as written", () => {
    const job = jobOf(`on: push
jobs:
  j:
    if: \${{ github.event_name == 'push' }}
    runs-on: x
    steps:
      - if: always()
        run: echo
      - if: true
        run: echo
`);
    expect(ifOf(job.find("if"))).toBe("github.event_name == 'push'");
    expect(ifOf(undefined)).toBeUndefined();
    const steps = job.find("steps") as unknown as { get(i: number): MappingToken };
    expect(ifOf(steps.get(0).find("if"))).toBe("always()");
    expect(ifOf(steps.get(1).find("if"))).toBe("true");
    expect(ifOf(job.find("steps"))).toBeUndefined();
  });
});

describe("hashFiles", () => {
  it("hashes the files the patterns find, as GitHub does, or says none", () => {
    mkdirSync(join(dir, "a", "b"), { recursive: true });
    writeFileSync(join(dir, "a", "x.lock"), "one");
    writeFileSync(join(dir, "a", "b", "y.lock"), "two");
    writeFileSync(join(dir, "z.txt"), "three");
    const each = (s: string) => createHash("sha256").update(s).digest();
    const expected = createHash("sha256").update(each("two")).update(each("one")).digest("hex");
    expect(hashFiles(dir, ["**/*.lock"])).toBe(expected);
    expect(hashFiles(dir, ["**/*.lock", "!a/x.lock"])).toBe(createHash("sha256").update(each("two")).digest("hex"));
    expect(hashFiles(dir, ["nothing/**"])).toBe("");
    expect(evaluate("hashFiles('**/*.lock') != ''", scope())).toBe(true);
  });
});
