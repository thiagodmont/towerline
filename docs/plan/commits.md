# A commit's jobs, after they run

Part of [the plan](../PLAN.md). Read it before you change `towerline wait`, `towerline rerun`, `history` or `stats`.

## Waiting for a commit

After a push nothing on the command line said "the checks of this commit ended, and here is how" (TOW-67). `towerline
wait` does: it prints each job of a commit as it ends, and exits once all have, with their result.

```sh
towerline wait                     # HEAD's jobs in this repository
towerline wait --commit <sha> --timeout 30m --json
```

**When all have ended.** The queue alone can't tell: between two jobs of a run (one ended, the next that `needs` it not
queued yet) it has none. Nor can the jobs to come: one leaves that list as its run begins to prepare it, entries held back
by `max-parallel` were never in it, and a run with none said nothing. So a run says that it goes on:

- **Every run of the project's jobs holds its connection** (`POST /v1/coming`) from before it queues its first job to its
  end, with jobs to come or not. It waits for the agent to have it before that first job, 5 seconds at most, and a stop
  signal ends that wait. A run in the background asks again until then. On a standby it queues nothing that the agent
  doesn't know the run of (docs/plan/standby.md › What is kept, and where). It says its jobs by name (`planned`), those it hasn't settled (`left`), and the ids of those whose
  failure it allows (`allowed`, `continue-on-error`). A job is settled once every entry of it ended, or once it was skipped
  by its own `if:`. One skipped because a job it needs didn't pass isn't: it should have run. Nor is one that ran changes
  made to the working tree, or another commit, since the run began. The entries of a matrix are in `left` by their own
  names, once known.
- **The agent keeps that in its database** (the table `runs`), as each change comes, for a clean commit alone: a tree with
  changes isn't the commit. A run is over when it says so, or closes its connection: a background run that closed it
  without a word is waited for (› A run whose process is gone). What is in `left` then **never ran**: its run
  died, was stopped or replaced, couldn't run it, or a job it needs didn't pass. It counts as not passed, unless a later
  run of the commit has that job among its own, or a job of that name came since the run began (a run that died before it
  could say that its job ended).
- **An agent that stops isn't the end of its runs.** A run looks for the next agent after 250 ms, then twice as long each
  time, up to 4 seconds, and says itself again by the same id. One that isn't there 15 seconds after the agent started is
  over, unless the agent can finish it. A run that ends while no agent is there looks for one for 2 seconds more, to say its end. Its connection stays
  while the agent is too busy to hear a change: the change is said again.
- A push a router took and is fetching still counts as a run that goes on.

A commit is done when a job or a run of it came, none waits or runs, and no run of it goes on. With every job skipped by
its own `if:`, it passed. One whose jobs ran before the agent had this (0.30.0) is judged by its jobs alone: the runs of
then weren't kept.

**What counts.** The last job of each name, by project: one run again replaces the one before. All passed: exit code 0.
One that didn't, or that never ran: 1. A failure its run allows doesn't count. One a newer push replaced says so, and
counts as not passed. A job of a tree with changes isn't the commit's: it counts for nothing, either way, and no longer
keeps a watched branch's set from running on that commit.

**When it can't be known**, the exit code is 3, never 0 or 1:

- No job came within 60 seconds: a watched branch's come up to 30 seconds after the push, and take a moment to be fetched.
- The time given ran out (`--timeout`; none by default, as a run of an agent has a limit of its own). A result that is there
  at the last look is said, though: it is known.
- The agent went away. That is said, and it is waited for, 60 seconds at most: an agent that starts again has the jobs and
  the runs in its database.
- The agent is from before this.
- The router gave this machine one of the commit's jobs (`jobs.given`, the router's name): it says to ask there, at once.
  How the ones it was given ended says nothing of the others.
- The router took this machine's push (› A push from a runner; the table `pushed`) and can't be asked for 60 seconds, or
  ran no job of it.

**A commit pushed to the router** is waited for from here (TOW-96): the agent asks the router for what this machine pushed of
it (`GET /v1/pushed?commit=`), which are its jobs and its runs, and whether the push is on its way still. They are judged
as above, with what this machine ran of the commit itself; the answer has the router's clock, so that the last job of a name is
the last by one clock. A router that has nothing of the push is never a pass, whatever ran here. A run says whose push it is of, as a job does (`pushed_by`).
What the router's own user runs again isn't among them, so it can still fail here: the last line says to run what didn't
pass again on the router.

**What it prints**: a line for each job as it ends, to stdout, with the command that shows the log of one that failed, then
the sum. What it waits for goes to stderr. `--json` prints one object at the end, however it ended. It asks the agent each
second (`GET /v1/commits/{sha}`), and starts one when none runs, as `towerline history` does.

Not chosen: asking the code host for the statuses (a network, a login, and only what is reported), and a filter of
`history` by commit, which can't say that all ended.

## A run whose process is gone

A computer that crashed, or restarted, in the middle of a push's jobs left half of them never run (TOW-103). The agent now
finishes such a run once it starts again. What is left is what never started, or only waited in line; whatever ended has
ended, however it did, and nothing that may have run is run again by itself.

**Only a background run of the project's jobs**: `towerline run --detach` of a set, a job or a workflow, so what a hook, a
watched branch and a push from a runner start. Such a run is made of a commit, not of a folder somebody works in. It says how
it was started (`how`: its arguments, the project's folder), and the agent keeps that beside what it planned (`runs.how`). A run that says no `how` is over as it always was: one in a terminal, a command given
to `run`, a tree with changes, and the runs of an older Towerline.

**When its process is gone.** Two things say that it is there: its connection, and a lock on a file of its own (the folder
`going` of Towerline's folder), which the system frees however the process ends. The agent looks 15 seconds after it started, as
the runs that outlived the last one are back by then, and every 5 seconds after that. It finishes a run that has neither,
once none of its jobs goes on, here or on a cloud (docs/plan/targets.md › Cloud targets).

**The jobs' rows are the truth**, not what the run said last: it may have died before it could say that a job ended. Each
job has its run (`jobs.run`), and one that only waited when its run or its agent went away is `canceled` with a mark
(`cut`), so it isn't taken for one that somebody canceled. What is left is those, and the planned ones with no row.

**The same run goes on.** The agent starts `towerline rerun --finish <run>` in the project's folder, which queues, by the same id,
the commit's jobs as they were asked for, with what the ended ones gave (`GET /v1/runs/{id}`): their outputs and results
for the jobs that need them. One that failed, was canceled, or is `lost` counts as that for them, so they are skipped as
they would have been. No second copy starts: the agent refuses a run's id from another process than the one it started
(409), and that one holds the lock. Nor does a watched branch start one: its agent may have been gone after the run had
begun and before the branch's head was kept as dealt with, so a head whose run has no job yet is left for the next look.

**It isn't finished**, and the agent's log says why, when:

- **a newer run has one of its jobs** (a newer push that replaces, or a `rerun`): the work moved on. A continuation never
  replaces anything itself. The statuses of the jobs that only waited say this reason, as they do any of these.
- **it began over a day ago.**
- **it can't be started for 10 minutes** (the folder is gone, the commit too, Docker isn't up): tried each 30 seconds.

**An agent that lives sees it too**: a background run that was killed. Its job that ran here is `lost` at once, though its
command may run still. Its connection's end is taken for its own only after 30 seconds, in which a cloud's job of it goes on: a computer that
shuts down stops its programs in any order, and the run may go first. After that nobody comes back for it, so it is over.
On a standby nobody stops a run by hand, and its small container may: there a cloud's job of it goes on to its end, and the run
is gone on with 30 seconds later, each time (TOW-117).

**What is said meanwhile**: `towerline ls` has its jobs among those to come ("as its run was cut short: it goes on in a moment"),
`towerline wait` keeps waiting, and a job that only waited is `pending` on the code host, not an error.

A job that ran on this computer as it went is `lost`, and isn't run again: it may have done half of a deploy. `towerline rerun
--failed` runs it and those that needed it. In a copy of the queue the runs are over as it is opened: they are the other
agent's (docs/plan/agent.md › The local agent).

Not chosen: running `rerun --reuse` by itself, which runs again whatever a job needs and that didn't pass; and a new id for
what goes on, with which `towerline wait` would see two runs of one push, and the first as failed.

## Running a job again

A job that failed for nothing took a command nobody remembers to run again, in the right folder, and `--report` left out
kept the pull request red (TOW-82).

```sh
towerline rerun <job>                # the same job, for the same commit, in the background
towerline rerun --failed             # the jobs of HEAD's commit that didn't pass, and those that then never ran
```

- **It is a `towerline run --detach`** with what the queue kept of the job: project, commit, branch, repository, pull
  request, whether it reports. So its status goes from red to green, it goes where the settings say, and it counts in the
  history and the signals as a run of its own. The settings are the commit's, as for any background run.
- **What the queue keeps for it** (`jobs.again`): which job of the project it is, with its matrix entry's name; or, for a
  background command, the folder of its repository it was run from. And what its run said once, over the settings (`--on`,
  `--container`, `--weight`, `--lock`): the job run again has them too, unless `rerun --on` says otherwise.
- **The jobs it needs aren't run again when they passed.** `--reuse` takes what they gave, their result and outputs, from
  the last run of the commit that had them (`runs.results`, said by each run as they end: 64 KB of outputs a job at most).
  One that didn't pass, or that nothing is kept of, runs again. Without this, running a last job such as `ci/passed` again,
  which needs all the others, would run everything. A run keeps 1 MB of them at most. The jobs named always run.
- **A matrix's entry runs alone** (`--entry`, by its name in the queue). What each entry gave is kept too, so the jobs that
  need the matrix get what all its entries gave, those run before included, as on GitHub. When one isn't known (it is of an
  older Towerline, or was too large), that entry runs too if a job of the run needs the matrix, which would else get less
  than all without a word. When none does, the run says nothing of the job as a whole, only of these entries.
- **An entry's empty output replaces none**: each entry says every output of the job, an empty one for what it didn't set.
- **The failed jobs of a project are one run**, so that what several of them need runs once, and first. A run has one
  `--on`, `--container` and `--weight`: jobs that were run with different ones go as the settings say, and it says so. It
  has every lock any of them had. A background command is a run of its own.
- **One that can't be run again keeps no other from it.** It is said, and the exit code is 1 only when none could be:
  `rerun --failed && towerline wait` then waits, and says that this one didn't pass. When a run couldn't start, its code
  is the one `run --detach` gave.
- **Where it runs from**: a repository that has the commit and the job's remote. First those the project's background runs
  have checkouts of (a push from a runner has its clone on the router), then the folder it is asked in. It works from any
  folder.
- **Refused**, saying what to type instead: a job that runs or waits still, or is there again already (in the queue, or to
  come in a run that goes on); a command from a
  terminal (its folder and environment aren't kept); one that ran a working tree's changes; one of a Towerline from before
  this; a commit no known repository has; one that a standby gave back, once its commit isn't its branch's head any more
  (docs/plan/protection.md › What comes back). A job a router gave this machine is run again there.
- A background command gets the environment of the terminal `rerun` is typed in, not the one it had: that isn't kept.
- **By a click, in the menu bar and on the dashboard** (TOW-89): for a job that failed, was canceled or was lost, `towerline
  rerun <job>` itself, so that it does and refuses the same in the same words. It names every target the job may run on and
  adds no `--on`: the job goes where it would have before, as its commit's settings say, or the `--on` it was run with. A
  background command has no such button, as neither place has a terminal's environment: the dashboard says the command to
  type. Nor has a job that a newer one replaced.

Not chosen: `--reuse` in the foreground, as the working tree isn't the commit whose jobs passed.

## History and stats

The agent keeps every job it ran: its project, name, commit, times and how it ended. `towerline history` and
`towerline stats` read them: which runs failed, how long a run usually takes, how long jobs wait for a slot. Agents
read them too, through `--json`.

- **Kept 60 days.** Ended jobs are deleted 60 days after they ended, when the agent starts and once a day while it
  runs. Logs keep their own limits (› Local jobs run where they were asked for).
- **From the agent.** `GET /v1/history?since=<ms>` gives the jobs that ended at or after `since`, and those that run or
  wait now, in the order they came. The CLI asks the agent, starting it when none runs, as `run` does: only the agent
  opens `state.db` and moves it to a newer version. An agent from before history answers 404, and the CLI says to
  restart it. The menu bar never starts an agent, so it gets what it shows through `ls`.
- **A stretch.** `--since` is how far back: minutes, hours or days (`90m`, `24h`, `7d`), 7 days by default, at most
  30, so the stretch before it is still kept. The CLI reads the stretch, the one before it, and at least the last 30
  days for usual times. `--project` and `--name` choose the jobs shown and summed up (the p50, p90, slowest and trend
  above them); `--state` and `-n` only the rows shown. None of them changes the jobs usual times and what ran
  meanwhile come from: every job read.

What the numbers mean:

- **Waited**: from when it was queued until it started, for a slot or a lock. One canceled while it waited waited until
  then, and ran for no time. **Ran**: from when it started until it ended. A lost job's end is when its run went away, or when the agent
  noticed, so its time counts in no run time.
- **Usual time** of a project's job (its name): the median run time of its passed runs in the last 30 days, once it has
  3 at least. A run is **slow** when it ran at least 1.5 times its usual time, and 30 s more.
- **Percentiles** are nearest-rank: the p50 of 4 runs is the 2nd fastest, the p90 the 4th.
- **Trend**: how the p50 of the passed runs changed against the stretch before, once both have 5 passed runs at least.
  With fewer, there is no trend, and `stats` says how many there were ("only N passed runs", or "only N before").
- **Share passed**: passed against passed and failed. Canceled jobs, those a newer run replaced among them, and lost
  ones count in neither: they said nothing of the code. `history` tells a replaced job from a canceled one.
- **What ran meanwhile**: the jobs that ran on its target while it waited. Those it waited behind are among them (the
  holders of its locks too, for one that named locks); Towerline doesn't say which held it back.

`towerline history [--project P] [--name N] [--state S] [--since 7d] [-n 20] [--json]`: the jobs that ended in the
stretch, newest first, each with how it ended, when, how long it waited and ran against its usual time, and what ran
while it waited. Above them, the p50, p90 and slowest of the passed runs among them, and the trend.

**Estimates where the queue is seen.** `towerline ls`, `status` and the menu bar say about when a running job ends
("about 2 min left", or "longer than usual (6 min 0 s)" once past it), and about when a waiting job starts; `status`
and the `--json` of both say the usual time itself (`usualMs`, `endsAt`, `startsAt`). When a waiting job starts is the
scheduler run forward from now, each job taking its usual time, its slots and locks as the queue gives them, and a
running job already past its usual time taken to end now. A waiting job that would start only after one with no usual time ends gets no estimate. `ls` asks the agent for
the usual times of the jobs it lists (`GET /v1/jobs?usual=1`: from the same 30 days, the median of each project and name in
one SQLite query), not for the history: the menu bar
asks it each time the queue changes. It asks for the last 5 jobs that ended too (`recent=5`), which the menu lists with
how they ended and their logs. An agent from before them says neither, and nothing is estimated.

`towerline stats [--project P] [--since 7d] [--json]`: one row for each project's job (its name): runs, the share
passed, the p50, p90 and slowest run time of the passed runs, the median wait of the jobs that started, and the trend.
Then each project's minutes run and waited (a job canceled while it waited counts its wait there).
