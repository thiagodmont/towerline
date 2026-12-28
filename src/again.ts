import { keyOf } from "./jobs.ts";
import { FINAL, ITS_STANDBY, type Job } from "./model.ts";
import { printable } from "./run.ts";

/*
 * Whether a job can be run again (docs/plan/commits.md › Running a job again): by `towerline rerun`, and by a click in
 * the menu bar or on the dashboard, which have no terminal.
 */

/** Words as a shell takes them, for a command to copy. */
const shell = (words: readonly string[]) =>
  words.map((word) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`)).join(" ");

/** When what a standby ran can be run again here. */
export const ONCE_BACK = "once its work is back here, as after `towerline router take-back`";

/** Why a job can't be run again, and what to type instead; nothing when it can. */
export function cannot(job: Job): string | undefined {
  const { again } = job;
  const name = ["--name", job.name];
  if (job.given === ITS_STANDBY)
    return `the standby gave it to this machine, and this is the copy of it here: \`towerline rerun --failed --commit ${printable(`${job.commit}`)}\` runs it again ${ONCE_BACK}`;
  if (job.given !== undefined) return `the router ${printable(job.given)} gave it to this machine: run it again there`;
  if (again === undefined) {
    // A command in a terminal, or what a Towerline from before this ran: neither kept what it takes. A workflow's job
    // ran `towerline steps`, with a file that went with its run.
    if (["steps", "contain"].includes(job.command.at(-2) ?? "")) {
      return `it was run by a Towerline from before \`rerun\`, which kept too little of it: run it with \`towerline run --job ${printable(shell([keyOf(job.name)]))}\``;
    }
    return job.background
      ? "it was run by a Towerline from before `rerun`, which kept too little of it: push again, or run it with `towerline run --detach`"
      : `it ran in a terminal, whose folder and environment aren't kept: run it there, with \`towerline run ${printable(shell([...name, "--", ...job.command]))}\``;
  }
  if (job.commit === undefined) return "it was run for no commit";
  if (job.dirty) {
    return `it ran changes of a working tree, which aren't kept: run it there, with \`towerline run ${"job" in again ? `--job ${printable(shell([again.job]))}` : printable(shell([...name, "--", ...job.command]))}\``;
  }
  return undefined;
}

/**
 * What a click does with a job that ended: runs it again (`towerline rerun`), on one of the targets it may run on, or on the one
 * machine it was for, by its name; or why it can't. Nothing for one that passed or goes on, nor for one that a newer one replaced.
 */
export function byClick(job: Job): { on: string[] } | { why: string } | undefined {
  if (!FINAL.has(job.state) || job.state === "passed" || job.replacedBy !== undefined) return undefined;
  const why = cannot(job);
  if (why !== undefined) return { why };
  if (job.again !== undefined && "folder" in job.again) {
    return {
      why: `it ran a command with your terminal's environment, which this page doesn't have. In a terminal: \`towerline rerun ${job.id}\``,
    };
  }
  return { on: job.onMachine === undefined ? [...job.targets] : [job.onMachine] };
}
