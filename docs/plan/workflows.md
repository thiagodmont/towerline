# A workflow's jobs, run here

Part of [the plan](../PLAN.md). Read it before you change the workflows of `.towerline/workflows`, their steps and actions, or the files a job keeps.

## Workflow jobs

A project's jobs are the jobs of its workflows, written in GitHub Actions' syntax (decided 2026-12-14): Towerline has
no job language of its own. Towerline is the only one that starts them, and routes each (decided 2026-12-16):

- **Its workflows are in `.towerline/workflows`.** GitHub runs only those in `.github/workflows`, so it never starts
  these: a job moved here needs no workflow disabled on GitHub to keep it from running there too. `.github/workflows`
  stays GitHub's (releases, deploys), and Towerline never runs one from there. A project copies its CI there once
  (`towerline import`).
- **Its settings are `.towerline/towerline.yml`**, beside them, committed: `actions:` (an action's name, then
  `skip` or `tool <program>`), and where each job may run and how (› Routing). Never steps, `needs`, a matrix or
  expressions. A key it doesn't know is an error. The machine's settings stay in `config.json`.
- **Read with GitHub's own parser and evaluator** (`@actions/workflow-parser`, `@actions/expressions`, the first
  runtime dependencies): a workflow GitHub would refuse is refused, and `${{ }}` means what it means there.
  `success()`, `failure()`, `cancelled()`, `always()` and `hashFiles` are Towerline's to give (`hashFiles` to steps
  only, as GitHub: a job's `if:` or matrix that uses it fails, saying so). Two things of theirs are put right here, as they
  are for an editor, which runs nothing: a string's doubled quotes after the first pair, and a text of several lines with an
  expression, which they give as it is in the file, with its indentation.
- **`towerline run --job <workflow>/<job>`**: the job, after those it `needs` (and theirs), each queued as soon as
  those it needs ended (› Routing › Sets, whose jobs run the same way). Each matrix
  entry is a job of the queue, named `<workflow>/<job>` and its values (`ci/test (macos-latest, 20)`), which waits for
  a slot like any run, then runs `towerline steps` (its steps, here, in the repository's root) as its command: its
  log, signals, cancel and exit code are a run's. A job a needed one didn't pass is skipped, unless its `if:` says
  otherwise (`always()`, `!cancelled()`); a matrix's first failure cancels its other entries, unless `fail-fast: false`. It exits with
  the first failing entry's code, 0 when its job was skipped. A matrix's entries run at the same time, as many as its
  `max-parallel` says.
- **Steps**: `run:` steps in order, with their shell as GitHub runs it: none said is `bash -e` (`sh -e` without bash);
  `bash` is `bash --noprofile --norc -eo pipefail`; `sh` is `sh -e`; `python` runs the script with `python` (or
  `python3`); `pwsh` and `powershell` dot-source it; a command with `{0}` gets the script's file there; another shell
  isn't run. With them, `working-directory`, `defaults.run`, `env` (the workflow's, the job's, the step's), `if:`,
  `continue-on-error` and `timeout-minutes` (the step's and the job's: a job that continues on error passes when an
  entry fails, and so does the run). `GITHUB_ENV`,
  `GITHUB_OUTPUT`, `GITHUB_PATH` and `GITHUB_STEP_SUMMARY` are files read back after each step (the summary is printed
  at the end); `GITHUB_WORKSPACE`, `GITHUB_SHA`, `GITHUB_REF`, `RUNNER_OS` and the like are set, `GITHUB_ACTIONS` and
  `CI` aren't. `TOWERLINE=1` is: `if: ${{ !env.TOWERLINE }}` leaves a step out here. So is `TOWERLINE_TARGET`, the
  target that runs it (`local`, `github`: › Routing › Per target).
- **Contexts**: `github` (the commit, branch and repository the run is for; `event_name` is `workflow_dispatch` where
  the workflow has it, else `push`), `inputs` (a dispatch's defaults), `matrix`, `strategy`, `needs` (results and
  outputs), `steps`, `env`, `runner` (this machine's system and architecture), `job`. No `secrets`; `vars` is empty, as GitHub's are when not
  set, and `towerline jobs` notes the variables a job reads.
- **Actions from a table**, never run: `actions/checkout` (it runs in this working tree, at this commit), the caches
  and `actions/download-artifact` are skipped; `actions/upload-artifact` keeps its files (› The files a job keeps);
  `setup-node`, `pnpm/action-setup`, `setup-python`, `setup-go`, `setup-java`,
  `setup-bun`, `setup-deno`, `setup-ruby`, `setup-uv` and the Rust toolchains use the tool installed here, or that an
  earlier step put in `GITHUB_PATH`, and say when its version isn't the one asked for (an input, or a file it names). On
  a provider's box they install that one (› The tools of a box). A project adds its own (`actions:`).
- **What doesn't run, by name**: services, a workflow's own `container:` (a job's is named in the settings: › In a
  container), a reusable workflow, a Docker action or one in the
  repository, an action the table doesn't have, a secret, `sudo` (here and on the user's other machines, unless the settings
  allow it; on a cloud target it runs: › Routing › Per target). `towerline jobs` says it before; a step the job
  reaches says it and the job fails (125). Never pretended: what was skipped or mapped is said, so a pass here isn't
  taken for GitHub's.
- **`runs-on`** removes nothing: the job runs here, and says what it asked for. When it changes with the matrix, the
  entries for this machine's system run (`macos-*` on a Mac, `ubuntu-*` on Linux; every label that names a system
  must name this one), or the first's when none is. `strategy.job-index` and `job-total` count all the entries, as
  GitHub's do. A matrix whose `exclude` leaves nothing skips the job.
- **Not in this version**: composite actions and reusable workflows, services, secrets, artifacts
  between jobs, `concurrency`.
- **`--detach` with `--job`**: the plan is checked against the commit's own files (its workflows and settings, read
  with `git`, not the working tree), then a background run queues the jobs, each run in a checkout of
  the commit, as a `--detach` command is. It returns with the first job's id once it is queued, and says the rest
  are queued with it; when it runs nothing (every job skipped), it says why and returns 0 with no id.
  `--report` and `--replace` apply to each entry, by its name.
- **`towerline import <file>`**: copies a workflow (`.github/workflows/ci.yml`) into `.towerline/workflows` as it is,
  then lists its jobs as `towerline jobs` does. It copies none GitHub's parser refuses, never overwrites a workflow
  (nor one of the same stem: `ci.yaml` beside `ci.yml` would be a second `ci`), and leaves the original; for one in
  `.github/workflows` it says to remove it once its jobs run here, as GitHub goes on starting what is there.
- **`towerline jobs [--json]`**: each job of the project, what it needs, where it may run, and whether it runs here
  (and why not). A job source is one interface: the workflows are the first, the settings' one-command jobs the
  second.

### The files a job keeps (TOW-80)

What explains a failed job is often a file: a browser test's report, its screenshots, its trace. A workflow says which
already, in its `actions/upload-artifact` step, so Towerline keeps those, and asks for nothing new.

- **What is kept is what GitHub would upload** (read in the action's 7.0.2 and `@actions/glob` 0.7.0, and compared with
  them over random folders and patterns): the same `path` language, the folder its paths share as the root, links
  followed, hidden files only when asked for, a name used once unless `overwrite`. What fails the step there fails it here.
  `retention-days` and `compression-level` mean nothing here. Its outputs (`artifact-url`) are empty. Passing files from one
  job to another stays out: `download-artifact` is skipped.
- **One file leaves the job: a pack** (`src/files.ts`). `towerline steps` packs the files as each step runs, where its spec
  says (`files`); whoever runs the job keeps them from it once it ended. A pack is the files' bytes, then an index (JSON, a
  line for each file: its path, where it starts, its size), then the index's length. It can say no more than names and bytes: a link, an owner or a
  permission has no way to be in it. Not a tar, which can say them all, and which each tool unpacks its own way.
- **A pack is a stranger's**: the machine that wrote it ran anyone's commit. All of it is checked before anything is
  written: a plain file, not a link; its size; its index's, and each line's before it is read; each path (no `..`, not
  absolute, no empty part, no character that controls a terminal or turns text around, 512 bytes and 32 folders at most);
  no two names that are one on a disk which ignores case, and no file that is a folder too; how many files, and their bytes
  in all, though the same bytes be named many times. One thing wrong, and none is kept. Then each is written as a new file (0600, `O_EXCL`) in a new folder, which takes its name once whole.
- **No repository is kept**: a `.git` (or `.hg`, `.sl`, `.jj` and the like), or a folder with a `HEAD` beside `objects` or `commondir`, which git
  takes for a repository whatever its name. Its settings name commands (`core.fsmonitor`), and git runs them for whoever
  asks it anything in that folder, as a shell's prompt does: a job in a container would run them outside it. The steps
  leave such files out, and a pack that has them is refused.
- **They are in `files/<job id>/<artifact>/`** in Towerline's folder, with `<job id>.json` beside it, written last: how
  many, and their bytes. `towerline files <job>` lists them and says where they are. The folder is all there is to it: the
  queue's state knows nothing of them.
- **A job keeps 200 MB and 5,000 files at most.** Each step's smallest go first, so its large trace leaves out no report of
  the same step; what an earlier step took stays taken, until `overwrite` replaces it. What is left out is counted in its
  log. All together they go as logs do: 7 days, then past 1 GB (counted as they take room on the disk, small files and
  folders too) those of jobs that passed, then of those that failed; apart from the logs' own 1 GB, and never those of a job
  that runs. The agent looks as a job starts, and as it starts itself; no job waits for that. It removes nothing whose name
  isn't one Towerline gives.
- **The job waits for the copy**, so its files are there once it ended. How the copy goes never changes how the job ended:
  no room on the disk (1 GB stays free), a pack that isn't right, a folder that isn't the user's are said in its log. A job
  canceled keeps none, though it be as they are copied. The copy isn't counted in how long the job ran.
- **Where it ran**: here, its run keeps them. In a container, the pack is copied out of the job's folder first, as a plain
  file of a pack's size, and checked as any other. On another of the user's machines, that one keeps them, as its own
  queue's job, and the log says its name and that job's id: the router has the log alone. On GitHub's machines they aren't
  kept yet, and the step says so. In the slot of another job (a run in a run) they aren't either.
- **From a box** (`instabox`, `boat`, `celesto`: `src/boxfiles.ts`), the agent brings the pack once the job ended, before it deletes the
  box, with the provider's own CLI, or Celesto's address (`Boxes.pull`): one file, into a folder of its own in `files/`. The job runs until then,
  its box kept meanwhile, so its files are there once it ended. The box is never believed about what it sends: what
  comes is measured here twice a second, and the CLI stopped past twice a pack's size, 1,000 files (a folder in the
  pack's place) or 5 minutes; then it is checked as any pack is. Files that can't come cost the job nothing but them: its
  log says why, its end stays its own, and the box goes. None come from a job that was canceled or lost.
- **An HTML report runs scripts.** Opened from the disk, it is a file's page, which reaches nothing of Towerline. The
  dashboard never serves one: a script on its address could use its key.

Rehearse (rehearse.sh) runs workflow steps on the host too, with shims for actions and a pre-push hook; Towerline's
difference is the queue across projects, the history, and the cloud targets.
