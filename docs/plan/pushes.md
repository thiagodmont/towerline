# Pushes and watched branches

Part of [the plan](../PLAN.md). Read it before you change `--detach`, the checkouts, the statuses on a commit, `--replace`, or `watch:`.

## Push first, check after

The usual flow, the one CI follows and the cloud targets will: the push goes at once, and the jobs run for the commit
pushed, each one reported on its own. `towerline run --detach -- <command>` is that flow on this machine. It
queues the job for the repository's commit (`HEAD`, or `--commit`: a pre-push hook knows the commits being pushed
from its input), prints the job's id, and returns, so a pre-push hook's `git push` goes on while its jobs wait.

- **A background run.** The job's run is a `towerline run` of its own, started detached from the terminal and the
  hook (its own session), with the same command and options. It holds the job's place in the queue as any run does,
  so the agent stays what it was: it gives slots, and a background run that dies leaves its job `lost`. When the agent
  stopped too, as on a restart, the next one finishes the rest (docs/plan/commits.md › A run whose process is gone). It
  tells the run that started it once the job is queued, or why it isn't (a job the agent refuses, no agent), and that is
  what `--detach` says and exits with. What it says later goes to `detached.log` in Towerline's folder.
- **A checkout of the commit, never the working tree,** which keeps changing as its user works on. Each project has a
  few checkouts in Towerline's folder (`checkouts/<project>-<hash of its repository>/1`, `2`…): git worktrees of the
  repository, so they share its objects and history (a job can still diff against `main`). A job takes one once it
  has its slot: a free one already at its commit, else any free one, moved to the commit, else one more. Moving one
  keeps the files git ignores (installed dependencies, build caches) and removes the others, as a runner's work folder
  does. Each is locked while a job uses it, so two jobs never share one. They show in the repository's
  `git worktree list`; deleting the folder and `git worktree prune` removes them.
- **One set for a repository, not for each of its worktrees** (TOW-90). A run started in a linked worktree takes a
  checkout of the repository's main working tree (`sourceOf`): a worktree made for one task finds the dependencies the
  others installed, and leaves nothing of its own behind. The set is named, and its branches watched, by the project the
  first run named with `--project`, else by the main folder's name; a run of another name uses it too (`baseOf`). The job
  keeps its project's name, the worktree's folder's as before. A repository with no main working tree (a bare one with
  worktrees alone) has a set for each worktree still.
- **It outlives the folder it was started in** (TOW-90): a coding agent deletes its worktree once its pull request is
  merged, while the set of that merge, or its own, still runs. So a background run finds out as it begins, once, all
  that the folder says: the commit, the branch, the project, the folder in the repository, and where the repository stays
  (its main working tree, else git's own folder), where git runs from then on. Only when the repository itself is gone do
  its other jobs fail, saying so. The run itself goes to Towerline's folder: a program may not start from one that is
  gone. A run in the foreground needs its folder: it runs there.
- **The checkouts of a folder that is gone** (TOW-61). They are found by their repository folder's path, so a project
  with a worktree for each task left some for every task before Towerline 0.30.0: 12 sets on the owner's Mac on
  2026-12-23, when its disk filled in the middle of a run. The agent looks once an hour and deletes those of a folder that is gone, a day after
  their last job (a lease stamps its lock file as the job starts and ends). It waits seven days when it can't tell: the
  folder it was in is gone too, as when a disk isn't mounted, or nothing says which folder it was (before 0.11.0). A
  folder the system won't let it look at counts as there. It holds each checkout's lock meanwhile, as a job does, and
  leaves them all when a job used one since it looked. It removes each with `git worktree remove`, given ten minutes, and
  never follows a link. A job says whose the checkouts are (`repository.json`) once it has its lock, so one that comes
  meanwhile keeps that. It looks at nothing in them: what is there was made by jobs, from a commit the
  repository has, and a job already moves a checkout with no question. Not chosen: waiting until the commit is merged
  (which branch is the main one isn't known here, what is known of the remote may be old, and a squashed branch never
  is), or keeping those with changed files (jobs leave some, so those would stay for good).
- **What the command gets.** The environment `--detach` was run with (what a hook exports for its jobs), without
  git's variables for one repository (`git rev-parse --local-env-vars`: a hook gives some, and they would point the
  command's git at the hook's repository), with `TOWERLINE_JOB` set to its own job's id (not the starter's, whose
  slot it doesn't hold). It always keeps its log: no one watches its terminal.
- **Seen without a terminal.** A job that doesn't pass is said in a desktop notification (macOS; `TOWERLINE_NOTIFY=0`
  turns them off), with the command to read its log.
- **Reported on the pull request** (`--report`, with or without `--detach`). The agent posts the job's status on its
  commit at the code host as it changes, named `towerline/<job name>`: pending while it waits and runs, then
  success, failure (with its exit code and time), or error (canceled, lost). Its words say the target that runs it
  (`passed on github in 1 min 41 s`; a waiting job's, when only one may run it); its name never does, since the code
  host keys a status by its name, a job's target is known only once it has a slot, and a branch rule needs one name. It shows next to the commit and in the
  pull request's checks, as a CI job's does. On GitHub it is a commit status (`POST /repos/…/statuses/<sha>`), with
  the agent's token or, without one, through `gh` with the user's own login, so it carries the user's name: a check run, with its summary and log, needs a GitHub
  App, which is the cloud targets'. One post at a time for each job, always its latest state, kept once posted, so
  what changed while the agent was away (a restart, a stop) is posted when it starts again. A job ends with its final
  status as far as the code host takes it: one whose posts keep failing is left until it changes again or the agent
  starts again. A pre-push hook queues its jobs before the commits reach the code
  host: GitHub has no such commit yet (422), and the post is tried again, every few seconds at first, then less often
  (a minute at most). A background job (`--detach`) doesn't hold its push: ten minutes after it came, the agent gives
  up on it and cancels it, since its push never happened. A foreground one holds the push until it ends, so its ten
  minutes count from its end, and it is never canceled for it. A post that fails otherwise (neither a token nor `gh`,
  not logged in) is tried five times, then left until the job changes again, and the agent's log says why. A status is
  the user's own word: a branch rule that requires `towerline/…` checks trusts whoever can push. The status's name is
  public, so `--report` needs `--name` (a job's name is its command otherwise, which may carry what isn't). A later
  run of the same job on the same commit replaces its status: the earlier one's posts stop.
- **The commit's program.** A program given by its path (`./ci.sh`) is the commit's: it is looked for in the checkout
  when the job starts, not in the working tree (where it may have changed or gone); one on `PATH` is looked for
  before anything starts. A background run whose agent goes away while its job waits for a slot queues it again, under
  a new id, which `detached.log` says (the run that started it knew only the first). Once its command runs, it isn't
  run again: the job is `lost`, as any run's.
- **Not in the checkout:** what the commit doesn't have. Files the repository ignores and a job needs (a `.env`, the
  dependencies) are the job's to make, the first time in each checkout (`pnpm install` before the tests, for
  instance), and the environment carries the rest.

## Replacing outdated runs

Push twice in a row and the first push's checks wait for a slot, then run on a commit no one needs checked any more.
`towerline run --replace` does for the queue what a CI's `concurrency` with `cancel-in-progress` does for workflow
runs. When its job is queued, the older jobs of the same project, name and branch that still wait are canceled, and
keep which job replaced them (`replacedBy`, in `status` and its `--json`). `--replace=running` stops the running ones
too, through their runs, as `towerline cancel` does. A job without a branch replaces nothing: the branch is what says
two runs are of one line of work. A replaced run says so and exits as a canceled one does (143). A background one
shows no notification, since nothing failed. A job that reports posts `error: replaced by a newer run` on its commit.
Its job and the newer one are told apart in history (TOW-16) by `replacedBy`.

## Watched branches

A merge happens on the code host, so no hook here sees it, and a CI that ran on every push to `main` is gone once
the jobs run here (TOW-38). `watch:` in `.towerline/towerline.yml` says which branches the agent checks, each with the
set a new commit there runs:

```yaml
watch:
  main: pre-push # a new commit on origin's main: the set pre-push, for it
  "*": pre-push # one on any other branch (TOW-53)
  "dependabot/*": false # but not on these
```

- **Patterns: CI with no hook** (TOW-53). A `*` in a name stands for any characters, `/` too, as in git's refspecs, once
  per name. A branch is watched as its own name says, else as the pattern with the most other characters does. With `"*"`
  every push starts its jobs, whichever machine or tool made it, as a hosted CI does, and a project needs no pre-push
  hook. `false` leaves branches out: a bot's are in the repository itself, and its updates would run here.

- **Which repositories.** Those that background runs are from: as its first job is queued, a run says the repository's
  folder and the project (`checkouts/<project>-<hash>/repository.json`), beside the checkouts if a job makes one. (Until
  0.30.0 only a job that ran here said it, so a machine that only routes, TOW-94, watched nothing.) Which of their branches: what the
  working tree's settings watch: the main one's, for the runs started in any of its worktrees, so watching goes on when one
  is deleted, and a repository is looked at once.
- **How it knows.** Every 30 seconds, and as it starts, it asks the repository's `origin` for the branches' heads (one
  `git ls-remote`), with the user's own git access: any code host. What it can't ask (no network) is asked again on
  the next look.
- **What runs.** A head it hasn't seen whose commit no job here ran (a push from this machine queued its own): its
  commit is fetched (by its id: `origin/<branch>` and `FETCH_HEAD` don't move), and the set its own settings name for
  the branch runs as the pre-push hook's would, `towerline run --detach --report --on-remote --replace --set <set>
  --commit <head> --branch <branch> --repo <origin>`, of the project its checkouts are of: in the queue, in history, and
  its statuses on the commit. Without `--report` where Towerline doesn't know the code host (any but GitHub), since a run
  refuses it there. `--on-remote` says what no branch here does: another machine may be given the commit. A head whose settings don't watch the branch
  any more runs nothing. One whose settings are too large to be read (`COMMIT_MOST`: 1 MB a file) runs
  nothing either, and the log says why.
- **The newest only.** A look sees the branch's head, not each commit that came: after a sleep, three merges run
  once, for the last. `--replace` cancels an older head's jobs still waiting; those running go on.
- **The first head seen** is kept, not run: the agent checks what changes once it watches, not what was there before
  (a restart, too, starts from what it kept: `watched.json` in Towerline's folder). A head it couldn't queue (no
  agent to take it, a fetch that failed) is tried again on the next look.
- **A new branch** a pattern matches runs from its first head. Those there when the pattern is first watched are kept, as
  above, and so is one with no commit of its own (it is where another branch was seen) until it has one. A branch that is
  gone is forgotten: made again, it is new. One left out (`false`, or no pattern's) that comes to be watched waits for
  its next commit. A pattern taken out and put back goes on from where it was: what was pushed meanwhile runs.
- **The agent's environment.** A watched head's jobs get what the agent was started with (`HOME`, `PATH`, the
  locale), not a shell's or a hook's: what they need besides goes in their settings (`env:`), as on any target.
- **While an agent runs.** It is the agent's: a machine asleep or without one checks nothing, and catches up with the
  newest head when it is back. One that stops, or is asked to leave, queues nothing more, from a look that goes on either:
  that run would find no agent, and start one. Every machine that watches a branch runs it: a team watches from one.
- **Only the repository's own branches** (`refs/heads`), never a fork's pull request: a watched branch's commits run here,
  with this machine's access, as the team's own pushes do. With `"*"`, whoever can push to the repository can run code
  on this machine.
