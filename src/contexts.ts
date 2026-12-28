import { type Scope, type Status, text, truthy, type Value, valueOf } from "./expressions.ts";
import type { StepsSpec } from "./steps.ts";
import { field, type Workflow, type WorkflowJob } from "./workflows.ts";

/*
 * What a workflow's job sees of its run (docs/plan/workflows.md › Workflow jobs): the same for the run that queues it, and for a
 * machine that works it out itself (`ownjob.ts`).
 */

/** What a run says of a pull request it was made for. */
export interface PullEvent {
  event: Record<string, Value>;
}

/** The `github` context of a run: its commit, branch and repository, and the event (a dispatch when it can be). */
export function githubOf(
  workflow: Pick<Workflow, "dispatch" | "title" | "file">,
  made: { commit?: string | undefined; branch?: string | undefined; repo?: string | undefined },
  { workspace, actor }: { workspace: string; actor: string },
  ofPull?: PullEvent,
): Record<string, Value> {
  const repository = made.repo === undefined ? "" : (/[:/]([^/:]+\/[^/]+?)(?:\.git)?$/.exec(made.repo)?.[1] ?? "");
  // A pull request's run (`towerline pull-request run`): its event, and the branches it is between.
  const pull = ofPull?.event.pull_request as { head?: { ref?: unknown }; base?: { ref?: unknown } } | undefined;
  return {
    event_name: ofPull !== undefined ? "pull_request" : workflow.dispatch ? "workflow_dispatch" : "push",
    event: ofPull?.event ?? {},
    sha: made.commit ?? "",
    ref: made.branch === undefined ? "" : `refs/heads/${made.branch}`,
    ref_name: made.branch ?? "",
    ref_type: "branch",
    head_ref: typeof pull?.head?.ref === "string" ? pull.head.ref : "",
    base_ref: typeof pull?.base?.ref === "string" ? pull.base.ref : "",
    repository,
    repository_owner: repository.split("/")[0] ?? "",
    workspace,
    workflow: workflow.title ?? workflow.file,
    actor,
    run_id: "1",
    run_number: "1",
    run_attempt: "1",
    server_url: "https://github.com",
    action: "",
    token: "",
  };
}

/** A dispatch's inputs, each its default: what `inputs` says when the job is started by hand with none given. */
export function dispatchInputs(workflow: Pick<Workflow, "root">): Record<string, Value> {
  const inputs = field(field(field(workflow.root, "on"), "workflow_dispatch"), "inputs");
  const none: Scope = { contexts: {}, status: "success" };
  const said = valueOf(inputs, none);
  if (said === null || typeof said !== "object" || Array.isArray(said)) return {};
  return Object.fromEntries(
    Object.entries(said).map(([name, input]) => [
      name,
      input !== null && typeof input === "object" && !Array.isArray(input)
        ? ((input as Record<string, Value>).default ?? "")
        : "",
    ]),
  );
}

/** How the jobs that one needs ended, all in all: what its `if` goes by. */
export function statusOf(needs: StepsSpec["needs"]): Status {
  const results = Object.values(needs).map(({ result }) => result);
  return results.includes("cancelled")
    ? "cancelled"
    : results.includes("failure")
      ? "failure"
      : results.includes("skipped")
        ? "skipped"
        : "success";
}

/** A job's `strategy`, read. */
export interface Strategy {
  failFast: boolean;
  maxParallel: number;
}

/** A job's `strategy`, of which `entries` are run. */
export function strategyOf(job: Pick<WorkflowJob, "token">, scope: Scope, entries: number): Strategy {
  const given = field(job.token, "strategy");
  return {
    failFast: truthy(valueOf(field(given, "fail-fast"), scope) ?? true),
    maxParallel: Number(valueOf(field(given, "max-parallel"), scope) ?? entries) || entries,
  };
}

/** A `runs-on` as the labels of the runner it asks for: `{ group, labels }` names its runners by their labels. */
export function labelsOf(runsOn: Value): string[] {
  const labels =
    runsOn !== null && typeof runsOn === "object" && !Array.isArray(runsOn) ? (runsOn.labels ?? []) : (runsOn ?? []);
  return (Array.isArray(labels) ? labels : [labels]).map((label) => text(label));
}
