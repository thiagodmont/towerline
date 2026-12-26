import type { Status } from "./model.ts";

/**
 * What every target that runs jobs itself shares (docs/plan/targets.md › Cloud targets): how a job run there says how
 * it ended. Its log's last word is one line, `towerline-result: ` and a JSON object, its contract's version first.
 */

/** The line's start. */
export const RESULT_PREFIX = "towerline-result: ";

/** How far before the prefix its line starts, at most: after a byte-order mark and a timestamp. */
const LINE_START = 40;

/** How many places that have the prefix are looked at, from the log's end: the line is among its last. */
const MOST_TRIES = 1_000;

/** The contract's version: a target reads the lines of this version only. */
export const RESULT_VERSION = 1;

/** How a workflow job's steps ended, as `towerline steps` writes it. */
export interface StepsResult {
  result: "success" | "failure" | "cancelled" | "skipped";
  outputs: Record<string, string>;
}

/** What the result line says: the steps' exit code (null when they never ran), and their result when they did. */
export interface RemoteEnd {
  exitCode: number | null;
  result?: StepsResult;
}

/**
 * How a job ended, from what its run said (`RemoteEnd`), if it said anything. Steps that didn't say how they ended
 * passed nothing: their outputs are unknown.
 */
export function endOf(end: RemoteEnd | undefined): Exclude<Status, { state: "running" }> {
  if (end?.result === undefined) return { state: "failed", exitCode: end?.exitCode ?? null };
  const { exitCode, result } = end;
  const passed = result.result === "success" && exitCode === 0;
  return { state: passed ? "passed" : result.result === "cancelled" ? "canceled" : "failed", exitCode, result };
}

/** Whether a value is what `towerline steps` writes: `{ result, outputs }`. */
export function isStepsResult(value: unknown): value is StepsResult {
  if (typeof value !== "object" || value === null) return false;
  const { result, outputs } = value as { result?: unknown; outputs?: unknown };
  return (
    typeof result === "string" &&
    ["success", "failure", "cancelled", "skipped"].includes(result) &&
    typeof outputs === "object" &&
    outputs !== null &&
    !Array.isArray(outputs) &&
    Object.values(outputs).every((v) => typeof v === "string")
  );
}

/**
 * The result line of a job's log, or nothing when it has none of this version. Lines may start with a timestamp
 * (GitHub's logs) and the first with a byte-order mark. The last line that reads wins: the log also shows the command
 * that printed it.
 */
export function resultIn(log: string): RemoteEnd | undefined {
  // Looked for from the end, without making a line of each: a box's log is anyone's, and may be millions of them.
  let at = log.length;
  for (let tries = 0; tries < MOST_TRIES && at > 0; tries++) {
    at = log.lastIndexOf(RESULT_PREFIX, at - 1);
    if (at < 0) return undefined;
    const before = log.slice(Math.max(0, at - LINE_START), at);
    if (!/^﻿?(\d{4}-\d\d-\d\dT[\d:.]+Z )?$/.test(before.slice(before.lastIndexOf("\n") + 1))) continue;
    const end = log.indexOf("\n", at);
    let said: unknown;
    try {
      said = JSON.parse(log.slice(at + RESULT_PREFIX.length, end < 0 ? undefined : end));
    } catch {
      continue;
    }
    if (typeof said !== "object" || said === null || (said as { v?: unknown }).v !== RESULT_VERSION) continue;
    const { exitCode, result, outputs } = said as { exitCode?: unknown; result?: unknown; outputs?: unknown };
    // No exit code: the steps never ran, and a result beside it isn't theirs.
    if (!Number.isInteger(exitCode)) return { exitCode: null };
    const steps = { result, outputs };
    return isStepsResult(steps) ? { exitCode: exitCode as number, result: steps } : { exitCode: exitCode as number };
  }
  return undefined;
}
