import { constants, copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import type { Io } from "./cli.ts";
import { listJobs, placeJobs, projectJob, runsJobsHere, settingsProblems } from "./jobs.ts";
import { sayOutside } from "./pulls.ts";
import { NO_SETTINGS, readSettings, treeFiles } from "./settings.ts";
import type { System } from "./system.ts";
import { readWorkflow, readWorkflows, repoRoot, WORKFLOWS_DIR } from "./workflows.ts";

const USAGE = "usage: towerline import <workflow file>";

/**
 * `towerline import <file>`: copies a workflow (one of `.github/workflows`, usually) into `.towerline/workflows`, where
 * Towerline runs it and GitHub doesn't, and lists its jobs as `towerline jobs` does. It never overwrites a workflow,
 * copies none GitHub's parser refuses, and leaves the original: GitHub goes on starting it until it is removed.
 */
export async function importWorkflow(args: readonly string[], io: Io, sys: System): Promise<number> {
  const say = (line: string) => io.err(`towerline import: ${line}\n`);
  const option = args.find((a) => a.startsWith("-"));
  if (option !== undefined || args.length !== 1) {
    say(option === undefined ? USAGE : `unknown option \`${option}\`: ${USAGE}`);
    return 2;
  }
  const root = repoRoot(sys.cwd);
  if (root === undefined) {
    say(`not in a git repository: a project's workflows go in its ${WORKFLOWS_DIR}`);
    return 1;
  }
  const source = resolve(sys.cwd, args[0] as string);
  if (!existsSync(source) || !statSync(source).isFile()) {
    say(`no such file: ${args[0]}`);
    return 1;
  }
  const ext = extname(source);
  if (ext !== ".yml" && ext !== ".yaml") {
    say(`${args[0]} isn't a workflow: one is a .yml or .yaml file`);
    return 1;
  }
  const workflows = join(root, WORKFLOWS_DIR);
  if (resolve(source, "..") === workflows) {
    say(`${relative(root, source)} is in ${WORKFLOWS_DIR} already: \`towerline jobs\` lists its jobs`);
    return 1;
  }
  // Read as GitHub reads it, before anything is copied: a file it refuses would be refused here too.
  const name = basename(source);
  const read = readWorkflow(root, name, NO_SETTINGS, treeFiles(dirname(source)));
  if (read.errors.length > 0) {
    for (const error of read.errors) say(`${args[0]}: ${error}`);
    say("nothing was copied");
    return 1;
  }
  // A workflow is named by its file's stem: `ci.yaml` beside `ci.yml` would be a second `ci`. Compared in any case,
  // as a Mac's file system does: `CI.yml` is `ci.yml` there.
  const there = (file: string) => {
    say(`${file} is there already: Towerline never overwrites a workflow (rename one of them)`);
    return 1;
  };
  const taken = readWorkflows(root).find((w) => w.name.toLowerCase() === read.name.toLowerCase());
  if (taken !== undefined) return there(taken.file);
  const destination = join(workflows, name);
  try {
    mkdirSync(workflows, { recursive: true });
    copyFileSync(source, destination, constants.COPYFILE_EXCL);
  } catch (error) {
    // Made meanwhile, or a name the file system takes for another: never overwritten.
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return there(relative(root, destination));
    say(`can't copy it to ${relative(root, destination)}: ${(error as Error).message}`);
    return 1;
  }
  const shown = relative(root, destination);
  say(`copied ${relative(root, source)} to ${shown}`);
  const settings = readSettings(root);
  if (typeof settings === "string") say(settings);
  const using = typeof settings === "string" ? NO_SETTINGS : settings;
  const copied = readWorkflow(root, shown, using);
  const found = copied.jobs.map((job) => projectJob(job, using));
  await sayOutside(found, root, sys);
  // As `towerline jobs` says them: where each can go, and what the settings say wrong of the workflows there are.
  const known = await placeJobs(found, sys);
  listJobs(found, io, runsJobsHere(known));
  for (const problem of settingsProblems(using, readWorkflows(root, using))) say(problem);
  const blocked = found.filter((job) => job.blockers.length > 0).length;
  if (blocked > 0) {
    say(
      `${blocked} of ${found.length} job${found.length === 1 ? "" : "s"} can't run here yet, for the reasons above. ` +
        "An action Towerline doesn't know can be mapped (`actions:` in .towerline/towerline.yml), and a step that " +
        "can't run here left out (`skip:` there, or `if: ${{ !env.TOWERLINE }}`); services, containers and reusable " +
        "workflows don't run here",
    );
  }
  // GitHub starts the workflows right in `.github/workflows`, not those in a folder of it.
  if (dirname(source) === join(root, ".github", "workflows")) {
    say(
      `GitHub still starts ${relative(root, source)}: remove it (\`git rm ${relative(root, source)}\`) once its jobs ` +
        "run here, or they run in both places",
    );
  }
  return 0;
}
