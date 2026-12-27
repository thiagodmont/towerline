import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { data, Evaluator, Lexer, Parser } from "@actions/expressions";
import type { FunctionDefinition } from "@actions/expressions/funcs/info";
import { TokenType } from "@actions/expressions/lexer";
import { isBasicExpression, isBoolean, isMapping, isNumber, isSequence, isString } from "@actions/workflow-parser";
import type { TemplateToken } from "@actions/workflow-parser/templates/tokens/template-token";

/** A value of a workflow's expressions, as plain JSON: what `${{ }}` reads and gives. */
export type Value = string | number | boolean | null | Value[] | { [key: string]: Value };

/**
 * How the job is so far, for `success()`, `failure()` and `cancelled()`; for a job, how the jobs it needs ended
 * (`skipped` when one was skipped and none failed: neither success nor failure).
 */
export type Status = "success" | "failure" | "cancelled" | "skipped";

/** What an expression is evaluated with: its contexts (`github`, `env`, `matrix`…), the job's status, its folder. */
export interface Scope {
  contexts: Record<string, Value>;
  status: Status;
  /** The workspace, for `hashFiles`: none outside a job's steps, where GitHub doesn't give it either. */
  workspace?: string;
}

/** The contexts a workflow's expressions may name (GitHub's). */
export const CONTEXTS = [
  "github",
  "env",
  "vars",
  "inputs",
  "matrix",
  "strategy",
  "needs",
  "steps",
  "runner",
  "job",
  "jobs",
  "secrets",
] as const;

/** A workflow says something Towerline can't evaluate: the expression, and why. */
export class ExpressionFailure extends Error {}

/** The functions beyond GitHub's own (`contains`, `format`…) that the runner gives: status checks and `hashFiles`. */
function functions(scope: Scope): Map<string, FunctionDefinition> {
  const status = (name: string, value: () => boolean): [string, FunctionDefinition] => [
    name.toLowerCase(),
    { name, minArgs: 0, maxArgs: 0, call: () => new data.BooleanData(value()) },
  ];
  return new Map([
    status("success", () => scope.status === "success"),
    status("failure", () => scope.status === "failure"),
    status("cancelled", () => scope.status === "cancelled"),
    status("always", () => true),
    [
      "hashfiles",
      {
        name: "hashFiles",
        minArgs: 1,
        maxArgs: 255,
        call: (...patterns) => {
          if (scope.workspace === undefined)
            throw new Error("`hashFiles` is a step's: a job's if, matrix or strategy can't use it");
          return new data.StringData(
            hashFiles(
              scope.workspace,
              patterns.map((p) => p.coerceString()),
            ),
          );
        },
      },
    ],
  ]);
}

/**
 * An expression's tokens. The library reads only the first `''` of a string as a `'`, and a text around `${{ }}` is one
 * string to it: a script lost the quotes after its first. Each string is read again from how it was written.
 */
function tokensOf(expression: string) {
  const { tokens } = new Lexer(expression).lex();
  return tokens.map((token) =>
    token.type === TokenType.STRING ? { ...token, value: token.lexeme.slice(1, -1).replaceAll("''", "'") } : token,
  );
}

/** Evaluates one expression (without `${{ }}`). */
export function evaluate(expression: string, scope: Scope): Value {
  const fns = functions(scope);
  let result: data.ExpressionData;
  try {
    const parsed = new Parser(tokensOf(expression), [...CONTEXTS], [...fns.values()]).parse();
    const contexts = JSON.parse(JSON.stringify(scope.contexts), data.reviver) as data.Dictionary;
    result = new Evaluator(parsed, contexts, fns).evaluate();
  } catch (error) {
    throw new ExpressionFailure(`\`${expression}\`: ${(error as Error).message}`);
  }
  return JSON.parse(JSON.stringify(result, data.replacer)) as Value;
}

/** Whether an expression's value counts as true, as GitHub has it (`''`, `0`, `false` and `null` don't). */
export function truthy(value: Value): boolean {
  return !(value === null || value === false || value === 0 || value === "");
}

/** A value as GitHub puts it in a string: `true`, `3`, `''` for null, JSON for an object. */
export function text(value: Value): string {
  if (value === null) return "";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/** Whether an `if:` names a status function: one that doesn't is checked as `success() && (…)`. */
const STATUS = /\b(success|failure|cancelled|always)\s*\(/i;

/** An `if:` as GitHub reads it: without `${{ }}`, and `success() && (…)` unless it names a status function. */
export function condition(given: string | undefined): string {
  if (given === undefined || given.trim() === "") return "success()";
  const bare = /^\s*\$\{\{([\s\S]*)\}\}\s*$/.exec(given)?.[1] ?? given;
  // A status function called, not one named in a string ('always()' is text).
  return STATUS.test(bare.replace(/'(?:[^']|'')*'/g, "''")) ? bare : `success() && (${bare})`;
}

/** A template token's value: its expressions evaluated, its mappings and sequences as JSON. */
export function valueOf(token: TemplateToken | undefined, scope: Scope): Value {
  if (token === undefined) return null;
  if (isBasicExpression(token)) return evaluate(token.expression, scope);
  if (isString(token)) return token.value;
  if (isNumber(token)) return token.value;
  if (isBoolean(token)) return token.value;
  if (isSequence(token)) {
    const items: Value[] = [];
    for (let i = 0; i < token.count; i++) items.push(valueOf(token.get(i), scope));
    return items;
  }
  if (isMapping(token)) {
    const out: Record<string, Value> = {};
    for (const { key, value } of token) out[text(valueOf(key, scope))] = valueOf(value, scope);
    return out;
  }
  // Null, or `${{ insert }}`, which Towerline doesn't do.
  if (token.toString().includes("insert")) throw new ExpressionFailure("`${{ insert }}` isn't supported");
  return null;
}

/** A token's value as a string (`''` for none). */
export function textOf(token: TemplateToken | undefined, scope: Scope): string {
  return text(valueOf(token, scope));
}

/** An `if:` token's expression, as written (`${{ }}` or not). */
export function ifOf(token: TemplateToken | undefined): string | undefined {
  if (token === undefined) return undefined;
  if (isBasicExpression(token)) return token.expression;
  if (isString(token)) return token.value;
  if (isBoolean(token) || isNumber(token)) return String(token.value);
  return undefined;
}

/**
 * GitHub's `hashFiles`: the SHA-256 of the files the patterns find under the workspace (each file's own SHA-256, in
 * path order), or `''` when none. `**` crosses folders, `!` leaves files out.
 */
export function hashFiles(workspace: string, patterns: readonly string[]): string {
  const keep = patterns.filter((p) => !p.startsWith("!"));
  const drop = patterns.filter((p) => p.startsWith("!")).map((p) => p.slice(1));
  const found = new Set<string>();
  for (const pattern of keep) {
    for (const path of new Bun.Glob(pattern).scanSync({ cwd: workspace, dot: true, onlyFiles: true })) {
      if (!drop.some((d) => new Bun.Glob(d).match(path))) found.add(path);
    }
  }
  if (found.size === 0) return "";
  const all = createHash("sha256");
  for (const path of [...found].sort()) {
    const full = join(workspace, path);
    if (!statSync(full).isFile() || relative(workspace, full).startsWith(`..${sep}`)) continue;
    all.update(createHash("sha256").update(readFileSync(full)).digest());
  }
  return all.digest("hex");
}
