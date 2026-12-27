# A job on this machine

Part of [the plan](../PLAN.md). Read it before you change how a command or a job runs here, its log and its limits, what is measured of it, or the signals.

## Local jobs run where they were asked for

For a local job the agent only gives out slots. `towerline run -- <command>` asks for a slot, waits, then runs the
command itself, in the same terminal, with the same environment, directory, input and output, and exits with the
command's code. That keeps a git hook's or a test runner's behaviour exactly as it is without Towerline.

The slot is tied to the open connection between `towerline run` and the agent: when the command ends, or the process
is stopped or crashes, the connection closes and the slot is free. A queue can't be left stuck by a run that died.

**Its log, when asked.** `towerline run --log` keeps the command's output as the job's log, for `logs` and the menu
bar: once the terminal is gone, or for a run from a hook or an agent, it says why a job failed. It is asked for, since
it can't leave everything as it is:

- The run asks (`keepLog` in the job request); the agent names the file, `logs/<job id>.log` in Towerline's folder,
  and gives it with the started job. The run writes it: the command runs there, not in the agent. An agent from
  before `--log` gives none, and the command runs without one, the run saying so.
- An output that is a terminal is left as it is (colours, progress bars, its size, Ctrl-C), and isn't kept: the log
  says so. A pty would keep it, but would merge stdout and stderr and make the run pass on input, signals and
  resizes. So a run typed in a terminal keeps little; one from an agent, or a hook whose output isn't a terminal,
  keeps it all.
- The others go to a pipe the run reads, and it passes each piece on as it came, bytes and all, to where it was going
  and to the log. A real pipe (a FIFO, each read waiting for output off the event loop): Bun's own is a socket, which
  Linux can't open as `/dev/stdout` and which gives no SIGPIPE. Two outputs that go to one place (a hook under git, `2>&1`) share one
  pipe, so the log has them in order; two that go apart have a pipe each, and the log has them in the order they were
  read, which may not be the order they were written. A reader that stops reading (`| head`) stops the command with
  SIGPIPE, as it would without Towerline; one that is slow holds the command up as it would, while the run still hears
  a cancel or a signal.
- After the command ends, what it wrote is passed on to the end, however slowly it is read (`| less`). A process it
  left running may hold the pipe open: it is waited for 2 s at most (and read 1 MB more at most), then the pipe is
  closed, and such a process gets SIGPIPE if it writes again. A run asked to stop (`cancel`, a signal) waits 2 s at
  most for what is left to be read.
- Two outputs share a pipe only when they go into one pipe already. A file both go to gets a pipe each, so the file
  may have them in another order: Towerline can't tell `> f 2>&1` (one way into it) from `1<f 2>>f` (two, one of
  which can't write).
- An agent that can't use its logs folder (a file, a link, another user's) serves all the same, without logs, and
  says why in its `agent.log`; a run asking for one then says it got none.
- Logs are new files (0600, never a link or one that was there), 50 MB at most each (the log says where it stopped; one
  from a box keeps its end instead, › Instabox's boxes).
  They are kept for 7 days, however many, and take 1 GB in all at most (TOW-62: the newest 100 were a few hours' on a busy
  machine, so a failed job's was gone before anyone looked). When a job that keeps one starts, and when the agent starts,
  older ones are removed, then, past 1 GB, the oldest of jobs that passed or were canceled, and only then of those that
  failed or were lost. Never one a running job writes: those come on top, up to 50 MB each. A log that isn't there says
  so, with these limits (`towerline logs`, the dashboard). A log that can't be written stops; the
  command and its exit code don't change. A job shows its log's path from when it starts, before the run has made the
  file.
- A nested run (in a job that holds its slot) keeps none: its output is part of its job's.

Before starting, `towerline run` checks free disk space and refuses, saying so, when it is nearly full (a full disk
took down the runs above): under 1 GiB free on the disk of the folder it runs in. It checks again once it has its
slot, since the disk may have filled while it waited; then it gives the slot back (the job failed, 125) without
starting the command.

The details of `towerline run`:

- **Quiet unless it waits.** A run that gets its slot at once prints nothing of its own. One that waits says, on
  stderr, who it waits behind, and how long it waited once it starts. It never reads its input: the command does.
- **Exit codes.** The command's own, or 128 + the signal's number when a signal stopped it. Towerline's own, as
  `env` and `timeout` have them, so a hook can tell them apart: 125 when Towerline couldn't run it (no agent, a full
  disk), 126 when the command couldn't be started, 127 when there is no such command, and 2 for a mistake in the
  arguments (or a job the agent refuses, such as a weight no target has room for).
- **Signals.** Ctrl-C (SIGINT) or SIGTERM while it waits leaves the queue. While the command runs, `towerline run`
  waits for it: SIGTERM and SIGHUP are passed on to the command and every process it started (a shell's commands
  would go on without their shell otherwise), SIGINT isn't (a Ctrl-C in the terminal reaches the command already).
- **Canceled** (`towerline cancel`): while it waits, it leaves, with 143 (as a command stopped by SIGTERM). While the
  command runs, it sends the command SIGTERM, as above, and exits with the command's code: 143 when SIGTERM stopped
  it.
- **Defaults.** The project is the folder name of the git repository it runs in (or of the folder), the job's name is
  the command, its weight 1, its target `local`, and its commit the repository's `HEAD`.
- **What it was run for.** Besides the commit, a run says its branch (none on a detached head) and its repository: the
  URL of that branch's remote (the branch it names, else the one checked out), or `origin`'s, without the credentials a
  URL may carry. `--commit`, `--branch`, `--repo`
  and `--pr` (a number, or the pull request's page) say them instead: a pre-push hook knows the commit and branch
  being pushed from its input, which may not be what is checked out. When the run says no pull request, the agent
  looks for the open one of its branch after queueing it, through the code host (GitHub with the token of the agent's
  environment, or through `gh` with the user's own login: Towerline keeps no token; into the repository, or for a fork into the one it was forked from), once a
  minute at most for a branch, and never holding the job up. No code
  host it knows, no way to ask it, or no pull request, and the job has none.
- **Nesting.** The command gets `TOWERLINE_JOB` (its job's id) in its environment. A `towerline run` inside it runs its
  command at once, in the slot already held, instead of waiting for one behind itself: when the agent says that job
  runs still. A leftover `TOWERLINE_JOB` (its job has ended) waits its turn like any other run. When the agent can't
  say, the run takes the slot as held and says so: queueing behind its own job could wait forever. One that names
  locks doesn't run then (125), since it can't tell that its job holds them (› Locks).
- **The command is the caller's.** `towerline run` runs the command it was given and checked; the agent only gives the
  slot. The agent keeps the command, to show it (`towerline ls`, `status`), in Towerline's folder, which is the user's
  alone.
- **When the agent goes away** while a run waits, the run asks again once (starting an agent), then fails with 125.
  When it goes away while the command runs, the command goes on, and the run exits with its code. While a cloud runs the
  job, the run takes it back from the next agent (docs/plan/targets.md › Cloud targets). An agent that is
  leaving refuses a new run, which waits for the next agent and says so.
- **Known limits.** A `towerline run` killed with SIGKILL frees its slot (its connection closes) but can't stop its
  command, which goes on without a slot. The processes a command started are found with `ps`, just before they are
  signaled; without `ps`, only the command itself is. One that left the command's tree (a daemon) or started after
  that isn't, and the slot is free once the command itself ends. A command that ignores SIGTERM isn't killed: its job stays running, and
  `towerline cancel` says it is still stopping. A cancel that comes as the command ends counts the job `canceled`,
  whatever its exit code. A run whose stream breaks just as its waiting job is canceled (it hears `canceled` on that
  stream, before it closes, otherwise) takes the break for the agent going away and queues the command again, as a
  new job: `ls` shows it, to cancel again. Telling the two apart would need the agent to keep why a job was canceled.
  An agent that is never idle never restarts into an upgrade (it takes jobs while it waits for a pause): `towerline
  agent restart` drains it. An agent from 0.1.0 can't be asked to leave: `agent restart` and `install` stop one that
  has no job (SIGTERM), and a job that comes in that instant is lost; one with jobs is left alone, saying so. A
  service installed by 0.1.0 doesn't tell its agent it is launchd's: `towerline agent install` again updates it
  (`agent status` says so).

## CPU and memory

Slots and weights say how many heavy jobs run at once, but not how heavy a job is. Its CPU and memory do: whether two
can run together, and whether a machine whose jobs wait a lot could take one more.

- **The run measures its command.** It started it, so it knows its process. Every 2 s it reads the command's process
  tree: each process's cumulative CPU time and resident memory (only that: never a command line), from `ps` on macOS
  and `/proc` on Linux. It reads them off the event loop, skips a reading while the last one isn't done, and a reading
  that fails is skipped: measuring never slows or fails the run. Its end report carries what it found; an agent from
  before it keeps none of it.
- **CPU** is a share of the machine: CPU seconds per second, over its cores. Its **p95** is of the 2 s readings: the
  CPU time each process gained since the last one. A job's **average** is its CPU time over how long the command ran:
  the more of what the system says when it ends (the processes the command waited for, not one it killed or left
  running) and what the readings saw (not a process that lived between two). A process that leaves the tree (one
  that starts a daemon) counts for what the readings saw of it before it left, and no more. With fewer than 3
  readings, a job has no p95.
- **Peak memory**: the most the tree held at once, in one reading.
- **The machine while jobs wait.** The agent reads how busy the machine's cores are every 5 s and keeps the last day.
  When a job starts, it keeps the mean of the readings over its wait (or, for a wait shorter than a reading, the
  last one before it started). A job that waited for a slot on a busy machine says the slots were right; one that
  waited for a slot on an idle machine says another slot may help. A job that waited for a lock says neither: no
  slot helps it (`signals` tells the two apart).
- **Shown** in `status` (each), `history` (each run's CPU p95 and peak memory, and how busy the machine was while it
  waited, for a wait of 1 s or more) and `stats` (per project's job: the median of its runs' CPU p95 and the highest
  peak memory, of every run measured, however it ended: how heavy a run is doesn't depend on its passing), with
  `--json`.

## Signals

The history says what happened, run by run. Some patterns only show over many runs, and each costs time that could be
saved. `towerline signals [--project P] [--since 7d] [--json]` finds them in the jobs the agent keeps, as `history` and
`stats` read them (no change to the agent).

- **Waiting for a slot**: the time jobs waited while something ran on their target, by project and job. With the
  machine's load read for most of that time (agents from 0.6.0), it says how busy the machine was meanwhile, by the time
  each job waited: under 50%, another slot or a lower weight may help; from 50%, the machine had little to spare.
  Otherwise it says that isn't known.
- **Waiting for a lock**: the same, for a job that names a lock while a job holding one of them ran. Its wait counts
  here, not for a slot, though slots may have been full too: no slot helps it.
- A wait counts for a job that started (one canceled while it waited cost no run), from 1 s. One with nothing running on
  its target meanwhile counts for neither: the agent wasn't there, or was starting.
- **Flaky runs**: the failed runs of a commit the same job passed on, before or after. Their time is what they ran. Not
  a run whose command couldn't run at all (exit 125, 126, 127).
- **The same commit passed again**: each passed run of a job's commit after its first, which may be before the stretch.
  A push again with no new commit, for instance.
- **Canceled after half the usual time or more**: runs canceled, or replaced by a newer run, after at least half their
  job's usual time. A job with no usual time yet has none.
- **A commit's runs** are those that ran it alone: a run marks its job `dirty` when, as it queues the job (not later,
  while it waits or runs), its working tree has changes to tracked files (`git status`, untracked files aside), and a
  dirty run counts for neither commit signal, since it ran something else. A background run (`--detach`) runs a checkout
  of its commit, never dirty. Runs from before 0.7.0 didn't look, and count as clean. A run without a commit (outside
  git) counts for neither.
- **What shows**: a signal shows once it covers 10 minutes and 1% of the time the jobs ran in the stretch (those of
  `--project` with it), most time first. The others are listed after them ("no sign of"), with their runs and time when
  they have some, so it's clear what was looked for.
- **Each row leads to its runs**: the `towerline history` command that lists them, among the job's other runs in those
  states (`-n` large enough for all of them). `--json` gives the runs' ids too, and the command as its words.
