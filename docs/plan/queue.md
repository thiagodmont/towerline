# The queue

Part of [the plan](../PLAN.md). Read it before you change locks, jobs of weight 0, or what is said of the jobs a run is still to queue.

## Locks

More than one slot helps only when the jobs can run side by side, and some can't. Two jobs may use one port, one
database or one device. A weight doesn't say that: it is how much of the machine a job takes, not what it needs for
itself. `towerline run --lock NAME` (more than once for several) names what the job needs alone. A job starts only
when it has its slots and no running job holds any of its locks.

- **A name is the machine's.** Two jobs that name one lock never run at once, whatever their projects. A port is the
  machine's. The locks are the agent's, so they hold between the jobs of one Towerline folder: an agent of another
  folder (`TOWERLINE_HOME`) has locks of its own. A project's own database is named with its project in it (`web:db`), since a project's name is only
  a folder's by default. A name is 1 to 64 characters: letters, digits and `.` `_` `-` `:` `/` `@` `+`, starting with
  a letter or a digit. A job has at most 16.
- **All of them at once.** A job takes every lock it names when it starts, or none: two jobs that name `a` and `b`
  can't each hold one and wait for the other.
- **In the order they came.** A queued job that waits for a lock reserves every lock it names: a later job that names
  one of them waits behind it, so none waits forever behind later ones. One that waits for a slot reserves its locks
  too. A job that waits for a lock holds no slot, and doesn't stop a later job that names none of its locks from
  running.
- **Nothing to give back.** A lock is held while its job runs, and is free once the job ends, however it ends:
  passed, failed, canceled, or lost when its run went away or the agent restarted. The agent keeps no lock of its
  own: it reads them from the running jobs.
- **For one target only** (TOW-57, decided 2026-12-22): a box in the cloud has its own ports and database, so a job there
  can't clash with one here. `locks` under a job's `on:` count only where it says; those at the top level hold wherever
  the job runs, as a staging database or a deploy is shared. The job carries both (`locks`, and `locksOn` by target),
  since it is queued before its target is known.
  - **The scheduler decides them per target.** A lock keeps a job from the target it is for, not from the next in its
    list. A running job holds those of the target it runs on.
  - **A waiting job reserves those of each target it may still go to**, until it starts anywhere: a later job here may
    wait behind one that ends in the cloud, and in return none is passed forever. It reserves none for a target that
    could never take it.
  - **What it waits for** is a lock when that keeps it from the first target it could go to, which is then said
    (`for the lock web:db on local`); on the others it may wait for room.
  - **By the settings' words**, as the rest of `on:`: `on: local` is each of the user's machines, `on: machine` the others.
    The locks are the agent's all the same: `on: local` keeps a job on the phone and one here apart, also where each has its own
    of what the lock names. That is a wait, never a clash.
- **A nested run** (in a job that holds its slot) runs in its job's slot, and with its job's locks. One that names a
  lock its job doesn't hold is refused (2), rather than run without it. When the agent can't say which locks its job
  holds, it doesn't run (125).
- **What a job waits for.** `towerline ls`, `status`, their `--json` and the menu bar say whether a waiting job waits
  for a slot, or for a lock, and which job holds or reserves it. The run says the same while it waits.
- **An older agent** doesn't know locks, and would run the job without them. The run checks that the job it was
  queued as names its locks, those for one target too, and leaves otherwise (125), saying to restart the agent
  (`towerline agent restart`).

## Jobs that take no slot

A job of half a second that says which tests to run waited for a whole slot, and everything that `needs` it waited too,
cloud jobs included: 18 minutes once, with the box it was for free (TOW-56, 2026-12-22). With `weight: 0`, a job takes no
slot of this machine and starts at once, whatever runs or waits there. Moving a needed job to the front of the line
wasn't enough (it still waits for a running job to end, often 10 minutes), nor was a cloud target (starting a box takes
far longer than the job).

- **Beside the slots, four at once** (`MOST_APART`), so it is no way past the queue for heavy jobs: past four, they wait
  for each other only. The target says which jobs those are (`Target.apart`), and the scheduler lets them pass those
  that wait. One that waits, for its turn or a lock, never holds the target for itself.
- **Its locks are as any job's**: it waits for them, and reserves them.
- **Only here.** On a cloud target, which counts jobs and not weights, and on another of the user's machines, it counts
  as one job and waits in line. With `slots: 0` this machine runs none, these neither.
- **Shown** as taking no slot (`towerline ls`, the menu bar), with no place in the line (`position` is null), and on
  lanes of their own under the slots' on the dashboard. The jobs in line aren't said to wait behind it.
- An older Towerline refuses `weight: 0`, in the settings and from a run.

## Jobs to come

A job is queued once those it `needs` ended, so until then nothing but its run knew of it: with a cloud target free and
its job waiting for one in line here, `towerline ls` showed no sign of it, nor why that cloud did nothing (TOW-58,
2026-12-22). A run knows every job it will queue before it queues the first, so it tells the agent.

- **A connection says them.** The run opens `POST /v1/coming` with what it was made for and its jobs to come, each with
  its targets and the jobs it waits for: those it needs that haven't ended, or in the foreground the one whose turn it
  is. The first line of the answer gives an id, and each change goes to `POST /v1/coming/{id}`. The agent keeps them in
  memory for as long as the connection is open, and those of a run it could finish in its database too, where the next
  agent finds them (docs/plan/commits.md › A run whose process is gone). So they are gone once queued, skipped, canceled
  or replaced, when the run says so, and when it ends or dies, with nothing to say. A run with no such job holds one too
  (› Waiting for a commit).
- **They are said, not queued**: they hold no place, slot or lock, count in neither `running` nor `queued`, don't keep
  an agent from leaving, and a job's `if:` may still skip them.
- **It never fails the run**: what can't be said (an agent from before this, one that went away) isn't shown, and is said
  again to the next agent. What it may cost, 5 seconds before the first job and 2 at the end, is › Waiting for a commit.
- **Shown** by `towerline ls` under the first of their targets this agent has, with how each job they wait for is;
  `--json` has them in `targets[].toCome`, apart from `queued`, which older readers count. `ls` also says the room of
  each cloud target turned on, idle or not (`0 of 1 in use`, `targets[].room`), but for an idle one that can't run jobs
  now. The menu bar and the dashboard show them at the end of each target, the first three by name (interfaces.md).
