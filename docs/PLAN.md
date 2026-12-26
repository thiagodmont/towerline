# Towerline: the plan

Towerline is one queue for every project's CI jobs. A job runs on this machine or on a cloud provider, its result
reaches the pull request, and the command line and the menu bar show what is running and waiting.

Towerline is open source and general-purpose: anyone, person or company, can use it for their own projects. Nothing
in it is specific to one project, language, test runner or CI provider. A project describes its jobs in its own
configuration, and every target, provider and integration is behind the same interface, so another one can be added
without changing the core.

The first part built is the **local queue**. It is built so that cloud targets slot in without a rewrite: the job,
the target and the queue are the same wherever a job runs.

## Why

Several projects (and coding agents working on them) run their test suites on one machine before a push, because
local CI is fast and free. Nothing coordinates them. When two heavy runs overlap, both slow down until their tests
time out, and the push fails. For example, on a 12-core laptop:

- a pre-push hook that takes about 13 minutes on a quiet machine (browser tests, API fuzzing, a database in a
  container), while another project's test suite starts on every core;
- the load goes past 20, the slowest steps take six times as long, and the browser tests time out;
- checking the load before starting doesn't help: the other run can start right after.

The fix is a queue: a heavy run waits its turn instead of colliding.

## Words

- **Job**: one thing to run, such as "web: browser tests at commit abc123". It belongs to a project, has a name, a commit, a
  command (later a GitHub Actions job), a weight and a list of targets, in order. It also says what it was run for,
  when there is one: its branch, its repository and its pull request.
- **Target**: a place a job can run: `local` (this machine), and later GitHub-hosted runners, Cloudflare, boat,
  InstaBox. Every target answers the same questions: is there room for this job, start it, how is it doing, its log,
  cancel it.
- **Slot**: room on a target. The local target has a number of slots (1 by default); a job's weight is how many it
  takes. One of weight 0 takes none, and waits for none (› Jobs that take no slot).
- **Queue**: the jobs that wait, in the order they came. The scheduler gives a job the first target in its list that
  has room. Jobs are first in, first out within a target.
- **Lock**: a name for something two jobs can't use at once, such as a port or a database (`towerline run --lock`).
  A job runs only when no running job holds any lock it names.
- **Agent**: the one process on a machine that owns the queue (`towerline agent`).
- **Router**, **runner**: what a machine is to Towerline. A router decides where each job goes; a runner runs some of
  them. One computer is both unless its settings say otherwise (› Router and runner).

## Job states

```
queued <─> running ──> passed | failed | canceled | lost
   └──────────────────────────────> canceled
```

`lost` is a running job whose owner went away without saying how it ended (a crash, a restart): its slots are free
again. A job a target couldn't start goes `running` then `failed` at once, saying why: whether anything ran there is
unknown, so it is never asked again. Only one that its target refused, which surely ran nothing, is `queued` again
(› A start that is refused).

## The local agent

- One process per user and machine, serving the queue over a Unix socket in Towerline's own folder
  (`~/Library/Application Support/towerline` on macOS, `$XDG_STATE_HOME/towerline` elsewhere): HTTP with JSON, its API
  versioned from the first release.
- Its state is a SQLite file in the same folder: the jobs, their states and times, and where their logs are.
- The CLI starts it when it isn't running. `towerline agent install` makes it a service of launchd
  (macOS) or systemd (Linux), so it starts by itself.
- Started on demand, it gets only what it needs from the caller's environment (`HOME`, `PATH`, the locale and
  Towerline's own variables), not the secrets a hook was given for its command.
- However it is started, it works from Towerline's own folder, not from the one it was started in: that one may be a git
  worktree deleted later, and a program started from a folder that is gone may not run: Towerline's own binary doesn't,
  so an agent left there never heard an upgrade's version (TOW-48).
- On start it marks the running jobs it can no longer see as `lost`, and cancels the queued ones (their runs were
  connected to the agent before it). When it stops, it does the same for the runs still connected to it.
- One agent per folder: it holds an exclusive lock on `agent.lock` while it runs, which the system frees when its
  process ends. A second agent finds it held and leaves, without failing (so its service doesn't restart it).
- `TOWERLINE_HOME` puts Towerline's folder elsewhere.
- This machine's settings are in `config.json` in that folder, read when the agent starts (by hand, on demand or by
  launchd alike): `{"slots": 2}` gives the local target two slots (1 with no file; with 0 it only routes), and
  `"targets": ["github", "instabox"]` names its cloud targets (`TOWERLINE_TARGETS` first, `github` when neither says).
  A file the agent can't follow (not JSON, a setting it doesn't know, a wrong value) and it doesn't start, saying why.
  `towerline agent status` says where the count came from.
- **Changing them** (TOW-45): `towerline config set` and the dashboard's Settings page make one change the same way. The
  agent that runs makes it (`POST /v1/config`); with none, or one from before it, the CLI does. The whole file is
  checked as the agent reads it, then put in place in one step; one that is wrong already is never written over. The
  agent takes new slots at once: more start what waits, fewer let what runs go on. Fewer than a waiting job needs, with
  no other target to take it, are refused, saying the job: it would never start. The targets and their keys are made as
  the agent starts, so a change to them, or to the file by hand, needs `towerline agent restart`, which is said. The
  agent leaves its providers' keys out of the environment of the runs it starts, by the names it started with: the file
  may name others by then.
- **One cloud target on or off** (TOW-66): `towerline config add targets boat` and `config remove targets boat` leave the
  others as the file has them (`github`, when it says none). The CLI works out the new list and sends it whole, as `set
  targets` does, so an agent from before takes it too; one that is on already, or off, writes nothing. Two changes of the
  targets in the same instant can lose one, as two `set targets` can: what each command prints is the list it left.
- **Leaving.** An agent leaves only once nothing runs or waits: it decides that and stops taking jobs in one step, so
  no job comes in that its stop would lose. A run that comes after is refused (503), and waits for the next agent.
  Asked to leave (`POST /v1/agent/stop`: `towerline agent restart`, `install`, `uninstall`), it drains: it takes no
  new job, and the runs that come wait, while the jobs it has end. To be started again, it exits with 75: its
  service starts it again on any exit but 0 (after a second: launchd's `ThrottleInterval`, 10 s by default, would keep the
  runs waiting); started on demand, the next run starts the next one.
- **Upgrades.** A compiled agent watches its program (the path it is started again with, Homebrew's `opt` link for
  one) every 30 s. Once that changed and says another version (`--version`), the agent restarts into it when nothing
  runs or waits, taking jobs meanwhile. A program that doesn't run is asked on up to 10 looks (5 minutes: one still being
  installed, or that macOS checks on its first start, runs a moment later), then left until it changes again (half
  copied, or not for this machine); the agent's log then says to run `towerline agent restart` once it runs.
  `towerline agent status` says when the agent is leaving, and when it is another version than the CLI.
- **A folder that doesn't open** (TOW-87). macOS asks the user before a program may read what is in Documents, Desktop or
  Downloads, on another disk or in iCloud, and a program that opens a file there stops until they answer. On 2026-12-25 an
  upgraded agent, which macOS takes for a new program, answered nobody for 13 minutes: it had opened a watched
  project's settings itself. So the agent opens nothing in a project's folder: a process does (`cat`, `src/folders.ts`),
  one at a time for all that is in a folder macOS asks about, left waiting for its answer. The agent goes on: jobs run,
  and the other projects' branches are watched. `agent status`, `ls`, their `--json` and the agent's log say which
  folder, and what to click. Bun's own reads off the main thread wouldn't do: they share a few threads, and one stuck
  read for each would leave none (tried: with 40, nothing else was read).
- **An agent that doesn't answer isn't one that isn't there.** Whether a socket has a listener says it, so `agent status`,
  `agent restart` and `ls` tell the two apart, with its pid (`agent.pid`), and nothing starts a second one beside it. A run
  that had its place in the queue, or waits for the next agent, waits for that one as it would for a slot; a new run
  gives up on it after a few seconds, so a git hook isn't held.
- **The service's agent serves.** `towerline agent install` hands over first (the agent serving leaves once its jobs end;
  the service's file is out of the way meanwhile, so a run that comes starts an agent of its own, not the service's,
  which unloading it would stop), loads the service, and checks that the agent serving is the service's (`AgentInfo.service`): one a run started in
  between hands over too. A service whose agent doesn't answer is taken out again, and the one installed before put
  back, checked the same way. Once installed, the CLI starts the agent through its service (`launchctl kickstart`,
  `systemctl --user start`), so the agent serving is the service's.
- **The launcher: macOS asks once, not at each version** (TOW-87). macOS keeps the user's answer about Documents for the
  program _responsible_: the one launchd started, by its path and its signature, for all that it starts and they start.
  Both change with each version of the agent, so it was asked about at each. And that program's file must be there: from
  the moment Homebrew had deleted 0.27.0, on 2026-12-25, macOS couldn't tell whose the processes of its agent were (`tccd`:
  `proc_pidpath_audittoken() failed … No such file or directory`, over 800 times in three minutes). It doesn't ask about the folder for
  each process, so jobs still passed; the one time it did, it refused, and a job failed with "Operation not permitted".
  So launchd starts a small program that doesn't change, `towerline-launcher` (`launcher/`, in C), and it starts the
  agent. `towerline agent install` puts it in Towerline's folder (`service/towerline`, the name macOS shows as it asks),
  and keeps the one there as long as it works, whatever the next version ships. It starts the agent again as launchd did
  (after a second when it failed, at once when it left to be), and never ends itself meanwhile: the runs of watched
  branches outlive the agent that started them, and it stays responsible for them.

  Tried on 2026-12-25 on macOS 26.7.3, over two versions laid out as Homebrew does, with a project in Documents: macOS
  asked once, about the launcher, which then ran the second version, whose jobs opened the folder; and it could tell
  whose the processes were all along, those the first version had started after its file was deleted too. A paid
  Apple Developer ID isn't needed for this.

  Limits: a service installed before 0.29.0 starts the agent itself until it is installed again, which `agent status`
  says. Where the agent is started on demand, the terminal or the hook's program is responsible, and nothing is asked
  anew. What the user allows is for the jobs too, and for whatever a program that runs as the user has Towerline start:
  as before, since `towerline run` runs any command. Only the user can write the launcher's folder.
- **What the service has.** One interface, `Manager` (`src/manager.ts`), with launchd's and systemd's own in a file each. The
  launchd service is of the `ProcessType` `Interactive`: with none, macOS holds back the CPU and disk of the agent and all it
  starts, a watched branch's jobs among them (measured on 2026-12-23: their CPU work took over twice as long as from a
  shell). An upgrade doesn't rewrite an installed service, so `towerline agent status` says to install again one without it. The
  service has the `PATH` of the shell it was installed from (its whole folders), as a manager's own is short and a
  runner's jobs find their tools there; no other variable, as one may be a secret. systemd's is a unit of the user's with
  no limit on how often it starts again (systemd gives up after five quick ones, launchd never does), and is stopped
  by telling the agent first, then killing what is left. So is what an agent that crashed had started, even a process that
  left its job's group: launchd leaves that one. Lingering keeps it running with nobody signed in: asked for at
  install, and left on at uninstall, since other services may use it. Tried on 2026-12-18 on Debian 12 (arm64): killed
  eight times in a row, restarted, upgraded, stopped as a job ran, and the machine restarted.

### The agent's API, v1

Every path starts with `/v1`; a change that breaks a client gets a new version.

| Request                      | Does                                                                                            |
| ---------------------------- | ----------------------------------------------------------------------------------------------- |
| `GET /v1/agent`              | the agent: API version, Towerline version, pid, slots, how many jobs run and wait               |
| `POST /v1/agent/stop`        | leave once its jobs end, taking no new one; `{"restart": true}` to be started again             |
| `GET /v1/jobs`               | every job, in the order they came; `?state=queued,running` for those in some states only        |
|                              | (`usual=1`: each job's usual time, by id; `recent=N`: the last N jobs that ended, newest first) |
|                              | (`coming=1`: the jobs that runs connected now are still to queue)                               |
|                              | (`waits=1`: the queued jobs that wait for a lock, by id: which, whose, and on which target;     |
|                              | `full`: those whose targets refuse to start one, with what each said)                           |
| `POST /v1/coming`            | say a run, and the jobs it is still to queue, held by its connection (› Jobs to come)           |
| `POST /v1/coming/{id}`       | these are its jobs to come now                                                                  |
| `GET /v1/commits/{sha}`      | a commit's jobs and runs: whether each goes on, and what it has left (› Waiting for a commit)   |
| `GET /v1/jobs/{id}`          | one job                                                                                         |
| `POST /v1/jobs`              | queue a job and hold it: its events stream, one JSON object a line; `keepLog` for a log         |
|                              | (optional: `commit`, `branch`, `repo`, `pr` as `{"number": 12, "url": "…"}`, `url` may be null) |
|                              | (optional: `locks`, a list of names: it runs only when no running job holds one)                |
|                              | (optional: `locksOn`, such lists by target, for that target only: `{"local": ["db"]}`)          |
|                              | (optional: `dirty`, true when its working tree has changes to tracked files)                    |
| `POST /v1/jobs/{id}/end`     | `{"exitCode": 0, "token": "…"}` (`null` for a signal): passed or failed; its stream ends        |
| `POST /v1/jobs/{id}/cancel`  | cancel it: a queued job at once, a running one through its run (below)                          |
| `GET /v1/history?since=<ms>` | the jobs that ended at or after `since`, and those that run or wait now                         |
| `GET /v1/jobs/{id}/log`      | its log's end, or from byte `?from=N`; headers `x-log-from`, `x-log-next`, `x-log-done`         |
| `POST /v1/config`            | change this machine's settings: `{"slots": 3, "keys": {"boat": null}}`, null for the default    |
| `POST /v1/dashboard`         | start the dashboard (once); its address with its key (`url`), and with a new ticket (`open`)    |

The stream of `POST /v1/jobs` says `queued` (with the jobs ahead, and the lock it waits for), `waiting` when those
change, `started` when the job has its slot, `ended` after its end is reported, and a `heartbeat` now and then. Closing it without an end
reported cancels a queued job and makes a running one `lost`, freeing its slot. On a target that runs the job itself
(› Cloud targets), `started` says `remote` (run nothing: wait), and `ended` comes when the target says it ended, with
what the job produced (`result`), or why it couldn't start (`why`, with no `started` before it).

Canceling a queued job ends it at once: its stream says `canceled` and ends. A running local job runs in its run's
terminal, so the agent can't stop it itself: its stream says `cancel`, the run stops the command (SIGTERM, to the
command and every process it started) and reports its end, and the job ends `canceled` however the command exits.
A run that goes away instead, without reporting, leaves its job `lost`, as ever: its command may run still.

The `queued` event carries a token that only the job's run gets: the end report must carry it, so no other client
can end the job. A job is ended this way by its own run only; canceling one is another request (`towerline cancel`).

## Router and runner

Towerline does two things on a machine: it decides where each job goes, and it runs some of them. They are two roles of
one program (TOW-47), and a machine has one or both:

- **Router**: has the queue, gives each job a target, has the cloud targets and their keys, posts the statuses.
- **Runner**: offers its slots, and runs the jobs it takes from its router.

No machine is elected. Its settings say what it is, so it is the same after a restart, and two machines never both think
they decide for the other:

| Machine                                      | `config.json`                    | Routes         | Runs jobs |
| -------------------------------------------- | -------------------------------- | -------------- | --------- |
| one computer (the default)                   | nothing to say                   | yes, its own   | yes       |
| a router only (in the cloud, a small server) | `"slots": 0`                     | yes            | no        |
| a runner only (a second computer, a phone)   | `"router": "https://…"` (TOW-41) | no: it has one | yes       |

- **The slots say whether a router runs jobs**: 0, or more. A runner needs at least one: `router` with `"slots": 0` is
  refused, since such a machine would do nothing.
- **A runner has one router, and is no one's router**: no chains. It connects, and asks for a job when it has room; the
  router never reaches into it, and never changes its settings.
- **A computer's own runs stay its own.** `towerline run` in a terminal takes a slot of that computer through its own
  agent, with its router out of reach too. Its router gets the slots left.
- **A push goes to the router**, which spreads its jobs, from a machine given that permission (› Your machines). Out of
  reach, they go to the computer's own queue, and the push says so: a push never goes unchecked. A commit's job the
  router finds already run or running elsewhere isn't run again.
- **`local` is any machine of the user's** (TOW-51): the one the run was asked for on first, then those connected to it.
  `here` is that one alone, and `machine` the others alone. For a push a runner hands to its router, and for a run no one
  asked for (a watched branch), "here" is the router. The cloud is what makes a machine for a job: GitHub, Instabox, Boat.
- **The router's settings are the router's**: cloud targets, keys and `watch:` count there only. A runner that has some
  keeps them for its own queue, and `towerline config` says its router doesn't use them.

### `slots: 0`

- A job that only this machine could run is refused as it is queued, saying it runs no jobs itself: it would wait forever.
  With other targets, or another machine connected, this one is passed over, with no warning: it is its own setting. A
  command (`towerline run -- <command>`, a `run:` job with no `runs-on`) is refused whatever else it lists, since it runs
  only where its run is.
- Going to 0 is a change of slots like another: taken at once, what runs goes on to its end, and it is refused while a
  job waits that only `local` can run.
- In the foreground, a run's jobs that list `local` still take turns: the machine may get a slot while they wait, and
  two would then run in one working tree. A background run's (`--detach`) go to their other targets together.

### Where it is said and set

- `towerline config` and the dashboard's Settings page say the role in words (`router only: it decides where jobs go,
  and runs none itself`) and the settings that make it; `towerline agent status` too, and their `--json` as `role`:
  `{"router": true, "runner": true}`.
- The role said is the one now: by the slots the agent runs with, or the file's when none runs.
- The Settings page says what a change of role does before it is saved. `towerline jobs` says "runs elsewhere" of what
  a router only sends away, and `towerline ls`, the dashboard and the menu bar say it has no slots.

### What comes when

TOW-47: the roles, `slots: 0`, and saying the role everywhere. TOW-41: the `router` setting together with the connection
it names, and what is said of it above. A setting the agent takes and doesn't follow would be worse than none.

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
  looks for the open one of its branch after queueing it, through the code host (GitHub through `gh`, with the user's
  own login: Towerline holds no token; into the repository, or for a fork into the one it was forked from), once a
  minute at most for a branch, and never holding the job up. No code
  host it knows, no `gh`, or no pull request, and the job has none.
- **Nesting.** The command gets `TOWERLINE_JOB` (its job's id) in its environment. A `towerline run` inside it runs its
  command at once, in the slot already held, instead of waiting for one behind itself: when the agent says that job
  runs still. A leftover `TOWERLINE_JOB` (its job has ended) waits its turn like any other run. When the agent can't
  say, the run takes the slot as held and says so: queueing behind its own job could wait forever. One that names
  locks doesn't run then (125), since it can't tell that its job holds them (› Locks).
- **The command is the caller's.** `towerline run` runs the command it was given and checked; the agent only gives the
  slot. The agent keeps the command, to show it (`towerline ls`, `status`), in Towerline's folder, which is the user's
  alone.
- **When the agent goes away** while a run waits, the run asks again once (starting an agent), then fails with 125.
  When it goes away while the command runs, the command goes on, and the run exits with its code. An agent that is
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

## Push first, check after

The usual flow, the one CI follows and the cloud targets will: the push goes at once, and the jobs run for the commit
pushed, each one reported on its own. `towerline run --detach -- <command>` is that flow on this machine. It
queues the job for the repository's commit (`HEAD`, or `--commit`: a pre-push hook knows the commits being pushed
from its input), prints the job's id, and returns, so a pre-push hook's `git push` goes on while its jobs wait.

- **A background run.** The job's run is a `towerline run` of its own, started detached from the terminal and the
  hook (its own session), with the same command and options. It holds the job's place in the queue as any run does,
  so the agent stays what it was: it gives slots, and a background run that dies leaves its job `lost`. It tells the
  run that started it once the job is queued, or why it isn't (a job the agent refuses, no agent), and that is what
  `--detach` says and exits with. What it says later goes to `detached.log` in Towerline's folder.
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
  pull request's checks, as a CI job's does. On GitHub it is a commit status (`POST /repos/…/statuses/<sha>`), through
  `gh` with the user's own login, so it carries the user's name: a check run, with its summary and log, needs a GitHub
  App, which is the cloud targets'. One post at a time for each job, always its latest state, kept once posted, so
  what changed while the agent was away (a restart, a stop) is posted when it starts again. A job ends with its final
  status as far as the code host takes it: one whose posts keep failing is left until it changes again or the agent
  starts again. A pre-push hook queues its jobs before the commits reach the code
  host: GitHub has no such commit yet (422), and the post is tried again, every few seconds at first, then less often
  (a minute at most). A background job (`--detach`) doesn't hold its push: ten minutes after it came, the agent gives
  up on it and cancels it, since its push never happened. A foreground one holds the push until it ends, so its ten
  minutes count from its end, and it is never canceled for it. A post that fails otherwise (no `gh`,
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

- **Which repositories.** Those the agent's background runs have checkouts of: making one says the repository's
  folder and the project beside it (`checkouts/<project>-<hash>/repository.json`). Which of their branches: what the
  working tree's settings watch: the main one's, for the runs started in any of its worktrees, so watching goes on when one
  is deleted, and a repository is looked at once.
- **How it knows.** Every 30 seconds, and as it starts, it asks the repository's `origin` for the branches' heads (one
  `git ls-remote`), with the user's own git access: any code host. What it can't ask (no network) is asked again on
  the next look.
- **What runs.** A head it hasn't seen whose commit no job here ran (a push from this machine queued its own): its
  commit is fetched (by its id: `origin/<branch>` and `FETCH_HEAD` don't move), and the set its own settings name for
  the branch runs as the pre-push hook's would, `towerline run --detach --report --replace --set <set> --commit
  <head> --branch <branch> --repo <origin>`, of the project its checkouts are of: in the queue, in history, and its
  statuses on the commit where Towerline knows the code host (GitHub). A head whose settings don't watch the branch
  any more runs nothing.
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
  newest head when it is back. Every machine that watches a branch runs it: a team watches from one.
- **Only the repository's own branches** (`refs/heads`), never a fork's pull request: a watched branch's commits run here,
  with this machine's access, as the team's own pushes do. With `"*"`, whoever can push to the repository can run code
  on this machine.

## Locks

More than one slot helps only when the jobs can run side by side, and some can't. Two jobs may use one port, one
database or one device. A weight doesn't say that: it is how much of the machine a job takes, not what it needs for
itself. `towerline run --lock NAME` (more than once for several) names what the job needs alone. A job starts only
when it has its slots and no running job holds any of its locks.

- **A name is the machine's.** Two jobs that name one lock never run at once, whatever their projects. A port is the
  machine's. The locks are the agent's, so they hold between the jobs of one Towerline folder: an agent of another
  folder (`TOWERLINE_HOME`) has locks of its own. A project's own database is named with its project in it (`monoban:db`), since a project's name is only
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
  - **By the settings' words**, as the rest of `on:`: `on: local` is each of the user's machines, `on: here` this one,
    `on: machine` the others. The locks are the agent's all the same: `on: local` keeps a job on the phone and one here
    apart, and `on: here` is for what only this machine has.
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
  memory for as long as the connection is open. So they are gone once queued, skipped, canceled or replaced, when the
  run says so, and when it ends or dies, with nothing to say. A run with no such job holds one too (› Waiting for a
  commit).
- **They are said, not queued**: they hold no place, slot or lock, count in neither `running` nor `queued`, don't keep
  an agent from leaving, and a job's `if:` may still skip them.
- **It never fails the run**: what can't be said (an agent from before this, one that went away) isn't shown, and is said
  again to the next agent. What it may cost, 5 seconds before the first job and 2 at the end, is › Waiting for a commit.
- **Shown** by `towerline ls` under the first of their targets this agent has, with how each job they wait for is;
  `--json` has them in `targets[].toCome`, apart from `queued`, which older readers count. `ls` also says the room of
  each cloud target turned on, idle or not (`0 of 1 in use`, `targets[].room`), but for an idle one that can't run jobs
  now. The menu bar and the dashboard don't show them yet.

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
  signal ends that wait. It says its jobs by name (`planned`), those it hasn't settled (`left`), and the ids of those whose
  failure it allows (`allowed`, `continue-on-error`). A job is settled once every entry of it ended, or once it was skipped
  by its own `if:`. One skipped because a job it needs didn't pass isn't: it should have run. Nor is one that ran changes
  made to the working tree, or another commit, since the run began. The entries of a matrix are in `left` by their own
  names, once known.
- **The agent keeps that in its database** (the table `runs`), as each change comes, for a clean commit alone: a tree with
  changes isn't the commit. A run is over when it closes its connection. What is in `left` then **never ran**: its run
  died, was stopped or replaced, couldn't run it, or a job it needs didn't pass. It counts as not passed, unless a later
  run of the commit has that job among its own, or a job of that name came since the run began (a run that died before it
  could say that its job ended).
- **An agent that stops isn't the end of its runs.** A run looks for the next agent after 250 ms, then twice as long each
  time, up to 4 seconds, and says itself again by the same id. One that isn't there 15 seconds after the agent started is
  over. A run that ends while no agent is there looks for one for 2 seconds more, to say its end. Its connection stays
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
- The commit's jobs are on this machine's router, which took its push (› A push from a runner; the table `pushed`) or gave
  this machine one of them (`jobs.given`, the router's name): it says to ask there, at once. How the ones it was given ended says nothing of the others.

**What it prints**: a line for each job as it ends, to stdout, with the command that shows the log of one that failed, then
the sum. What it waits for goes to stderr. `--json` prints one object at the end, however it ended. It asks the agent each
second (`GET /v1/commits/{sha}`), and starts one when none runs, as `towerline history` does.

Not chosen: asking the code host for the statuses (a network, a login, and only what is reported), and a filter of
`history` by commit, which can't say that all ended.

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
  this; a commit no known repository has. A job a router gave this machine is run again there.
- A background command gets the environment of the terminal `rerun` is typed in, not the one it had: that isn't kept.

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
  only, as GitHub: a job's `if:` or matrix that uses it fails, saying so).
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
- **From a box** (`instabox`, `boat`: `src/boxfiles.ts`), the agent brings the pack once the job ended, before it deletes the
  box, with the provider's own CLI (`Boxes.pull`): one file, into a folder of its own in `files/`. The job runs until then,
  its box kept meanwhile, so its files are there once it ended. The box is never believed about what it sends: what
  comes is measured here twice a second, and the CLI stopped past twice a pack's size, 1,000 files (a folder in the
  pack's place) or 5 minutes; then it is checked as any pack is. Files that can't come cost the job nothing but them: its
  log says why, its end stays its own, and the box goes. None come from a job that was canceled or lost.
- **An HTML report runs scripts.** Opened from the disk, it is a file's page, which reaches nothing of Towerline. The
  dashboard never serves one: a script on its address could use its key.

Rehearse (rehearse.sh) runs workflow steps on the host too, with shims for actions and a pre-push hook; Towerline's
difference is the queue across projects, the history, and the cloud targets.

## Routing

Towerline starts a project's jobs and decides where each runs (decided 2026-12-16). The project says where a job may
run, in `.towerline/towerline.yml`; the queue gives it the first of those with room (the scheduler: › Words). A
target Towerline has that a machine didn't turn on (`instabox`, on one without it) is skipped there while another of
the job's targets remains, and the job is refused, saying so, when none does: a name Towerline has no target of is
refused as the typo it is.

```yaml
defaults: { targets: [local] } # every job's, under its own
jobs:
  ci/check: { targets: [local, github], weight: 2 } # the first with room (github: GitHub's machines)
  ci/e2e:
    targets: [github, local]
    env: { E2E_API_PORT: "18787" } # on every target
    on: # on one target only, over the above (› Per target)
      local: { skip: [Start the database], env: { DATABASE_URL: postgres://localhost/e2e } }
      github: { skip: [upload-report] }
  ci/database: { sudo: true, locks: ["web:db", "port:5432"] } # its steps may run `sudo`; it has the database and port alone
  checks/lint: { run: pnpm lint } # a job of the settings: one command, no workflow
sets:
  pre-push: [ci/check, checks/lint] # towerline run --set pre-push
targets: # per cloud target, the project's (› What a project may say of a target)
  instabox: { max_jobs: 5 }
  github: { max_jobs: 10 }
```

- **What a project may say of a target** (`targets:`, TOW-27): `max_jobs`, the most of its jobs that run at once on a
  cloud target, on each machine (a job's run carries it, and the scheduler starts no more of the project's there, the
  target's room left to other projects meanwhile). The target's own limit holds over it (GitHub's 20, an Instabox
  plan's `maxMachines`): one asked over it is said, by a run and by `towerline jobs`, not refused. `local` takes no
  settings here: this machine's room is its own (`slots` in config.json). A Towerline older than this setting refuses `targets:`.
- **Per job, not per step**: a job's steps share files and tools. To run one step elsewhere, make it a job of its own,
  with `needs`.
- **What a job may say**: `targets` (the targets it may run on, in the order it prefers them; `local` by default),
  `weight` (how much of a target it takes, 0 for a job of a moment: › Jobs that take no slot; `--weight` says it this once), `env` (over the workflow's, the job's and
  the step's: what this machine needs), `skip` (steps left out, by `id` or `name`: a step a job can't run here, such as
  an upload, without changing the workflow), `sudo` (its steps may run `sudo`, refused otherwise), `locks` (what it needs alone, as `--lock`
  names it: the defaults', its own and the run's together), `container` (› In a container). `defaults:` gives `targets`, `weight`, `env`, `sudo` and
  `locks` to every job.
- **Per target** (decided 2026-12-16, TOW-10): what is said at a job's top level applies on every target it runs on.
  `on:`, a map of target names (each one of the job's targets; under `defaults:`, one of `defaults: targets`, which
  every job not given its own runs on, `local` when it says none, or one a job lists: a block for any other target is
  an error, not a typo that silently applies nowhere; but for `local` and `here`, as `--on here` sends any job here), says what applies on one only: `env`, `skip` and `locks` there add to the top level's (its
  `env` over it), and its `sudo` replaces it. `defaults:` may say `on:` too, with `env`, `sudo` and `locks`. The settings are
  resolved on the target the job runs on, as its steps start (`towerline steps`, told by `TOWERLINE_TARGET`: a run
  sets it to the target that gave it its slot, never one it inherited, and GitHub's dispatcher to `github`), and its steps see `TOWERLINE_TARGET` beside `TOWERLINE=1`, so a workflow can tell this machine
  from GitHub's (`if: env.TOWERLINE_TARGET == 'local'`). `sudo` is allowed by default on the cloud targets
  (each gives a job a fresh machine, thrown away after it) and refused by default here and on the user's other machines. `targets` and `weight` say where
  a job is queued, before its target is known: they stay at the top level. `locks` may go under `on:` too (› Locks).
- **One-command jobs**: a name that is no workflow's job, with `run:`, is a job of its own (`sh -c` the command, in
  the repository's root, with its `env` and `TOWERLINE=1`): a check that has no workflow job. Named
  `<group>/<name>` as workflow jobs are, it can't take a workflow job's name.
- **Checked against the workflows**: a name that names no job (and has no `run:`), or a step to skip that its job
  doesn't have, is an error that names it, and every `run --job` refuses until it is fixed (as an unknown key does).
  So renaming a job or a step can't silently drop its settings.
- **Checked before anything is queued**: each job of a run (those it needs too) against the targets the agent has: a
  target none is called, or a weight more than its targets take, refuses the run whole, so it never stops halfway.
  A job that needs one that doesn't run here is refused whole too. `towerline jobs` says the same, against this
  machine's slots when no agent runs.
- **`--on TARGET`**: the job (and those it needs) on that target, this once, over the settings. `--on here` is this
  machine only.
- **Sets**: `sets:` names jobs run together (`towerline run --set pre-push`), a job that several of them need once.
  Every job is checked before the first is queued. A set's name is a word (letters, digits, `.`,
  `_`, `-`, starting with a letter or a digit), and its list names jobs as `jobs:` does (`<workflow>/<job>`), each
  once; an empty set, or one listing a name that is no job (no workflow's, no `run:`), is an error. `--detach --set`
  queues them for the commit, as `--job` does. `towerline jobs` lists them.
- **A run's jobs at the same time** (TOW-46): those of a set, or of `--job`. Each is queued as soon as the jobs it
  needs ended, the others waiting for none, and the scheduler gives it the first of its targets with room: five jobs
  may run on this machine's two slots and three clouds at once. They are queued in the run's order (the set's, each
  after those it needs), so with one slot they run in that order, as far as `needs` lets them.
  - **What must not overlap says so**: a job that needs another's outcome is a workflow's, with `needs`; two that use
    one port or database name a lock. A set's order alone promises nothing: a job may end before one listed first.
  - **In the foreground, those that may run on this machine take turns**, whatever its slots: they run in the working
    tree, where two installs at once would break each other. Those that only run elsewhere run beside them, and their
    logs are shown once no job runs here. A background run's jobs have a checkout each, and all run together. Started
    from a job, a run's jobs take turns in that job's slot.
  - **One that fails, or is canceled, stops only those that need it.** The run exits with the code of the first, in
    its order, that didn't pass, whichever ended first. `towerline cancel` is for one job: a run stopped (Ctrl-C,
    SIGTERM) stops all of them, and queues no other.
  - **A newer run that replaces one of its jobs** (`--replace`) ends it: no other is queued, since a job queued later
    would replace the newer run's own. What runs goes on (`--replace=running` stops that too). One limit: an older
    run whose first job still runs isn't told, so a job it queues after may replace the newer run's, waiting.
  - **A matrix's entries run together too**, as many as `max-parallel` says. With `fail-fast` (the default, as on
    GitHub), the first that fails cancels the others, running or waiting, through the agent, as `towerline cancel`
    does; the run's other jobs go on. The job's code is that of its first failing entry, in the matrix's order.
  - A job doesn't say it waits behind its own run's jobs, only behind others'.
- **`targets` says which provider, `runs-on` which system the job needs**: a `macos-latest` job never goes to a Linux
  cloud. On `local`, `runs-on` stays a notice (› Workflow jobs).
- **Credentials and limits** of a provider are the machine's (`config.json`), never in the repository. A cloud target
  needs a pushed commit: only a local job can run on the working tree.
- **The choice doesn't assume it runs on this machine**: the same program is to run later as a cloud router with no
  local slots, where a computer is one more target, connected or not. Choosing a target takes the job, the settings
  and what each target says of its room, and nothing else (`schedule`, tested with no local target).
- **A workflow job may go to any target the agent has**; a command runs only here, where its run is (`towerline run -- …`,
  and a `run:` job of towerline.yml), but for a `run:` job that says `runs-on`, which the user's other machines run too
  (› Your machines). A provider's machines take workflow jobs only. A target the agent doesn't have is refused by name
  before the job is queued (`towerline jobs` says so, and `--on here` runs it here once).

## Cloud targets

A cloud target runs the job itself: the agent (or, for jobs started elsewhere, a small service) starts it on the
provider, follows it, keeps its log, and reports the result as a check on the pull request's commit. The job, its
states and the queue are the same as for local jobs, so `towerline ls` and the menu bar show both.

A GitHub Actions job runs **on its own** (decided 2026-12-13): Towerline reads the workflow file itself and runs its
`run:` steps on whichever target the queue gives it (never JavaScript or Docker actions, unlike `act`). Towerline
doesn't depend on GitHub Actions being available: GitHub is one provider among others, a job still runs when GitHub's
minutes are spent, and the pre-push run uses the same file. Being a runner for GitHub (`runs-on:`), where GitHub
orchestrates and Towerline only provides the machine, was set aside for that reason.

The workflow is the job's recipe, wherever it runs (› Workflow jobs).

The cloud targets Towerline has are one table, by name (`src/targets.ts`): the agent makes those
`TOWERLINE_TARGETS` names from it, and `towerline jobs` reads their systems there, so a new provider is one more row
(and its class). Only `github` is named elsewhere: it is the default, and pull requests run on its machines.

How the agent runs a job on such a target (any one, behind the `Target` interface; tested with a fake one):

- **Its run sends the recipe**: with a workflow job whose targets aren't only `local`, `towerline run` sends `steps`:
  what `towerline steps` runs there (the job, its matrix entry, its contexts, without this machine's folder, user or
  result path), its `runs-on` as labels, and the tools its steps set up by name (`toolsOf`: the action table's tool,
  `{ version }` or `{ file }` as far as its inputs read before it runs: `{"node": {"version": "24"}, "pnpm": {}}`),
  which GitHub's dispatcher installs first, with GitHub's actions (a box's steps install theirs themselves: › The tools
  of a box). A target that says it passed
  without how its steps ended (`{ result, outputs }`) fails it: its outputs are unknown.
- **How it ended is one line**, the last of its log that reads: `towerline-result: ` and a JSON object, `v` (its
  contract's version, 1) first, then the steps' `exitCode` (null when they never ran) and their `result` and
  `outputs` when they did (`resultIn`, for every target).
- **The agent starts it, and no pass waits for that**: the job is `running` (holding its room and locks) while the
  provider is asked; this machine's jobs start meanwhile. Its run is then told where it runs (`started`, `remote`).
  A start that fails fails the job, saying why; it is never asked again (it may have started there), but for one that
  its target refused (› A start that is refused). A target has a
  minute to say how a job is doing; one that doesn't is asked again later.
- **The agent follows it**: it asks the target how its jobs are doing every 10 seconds while there are some, and
  when one ended keeps its log (`towerline logs`), then its end, and tells its run, which shows the log and hands its
  outputs on to the jobs that need it. A target that can't answer is said once, and asked again.
- **Canceling it stops it there** (`towerline cancel`, `--replace`), and it ends `canceled` once the target says it
  stopped. **A run that leaves** (Ctrl-C) does the same: the job holds its room and locks until the target says so.
- **An agent that stops** while such jobs run stops them there and ends them `lost`: no run is left to hear how they
  end. Stopped (SIGTERM), it does so as it goes, asking again for up to 10 seconds; after a crash, when it starts
  again. One it couldn't stop is said, and ends at its target's own limit (a run's timeout, a box's delete time). A
  target that holds something for a job (a box) lets go of it then (`abandon`), since no one asks after the job again.
- **Each matrix entry goes where its system is run**: a target says the systems it runs (`systems` in `GET
  /v1/agent`'s targets: `linux`, `macos`; none said, any), and an entry goes to those of its job's targets that run
  the system its `runs-on` names (labels that name none: any). This machine takes the entries it always did (those for
  its system when `runs-on` changes with the matrix, else all, `runs-on` a notice). An entry none of its targets runs
  fails, saying so: never passed for not running.

### A start that is refused (TOW-70)

A provider with no room, or with too many starts behind it, failed the job, though nothing had run and another of its
targets had room: with `targets: [instabox, boat]`, a box made by hand on the Instabox account was enough.

- **A target may say that a start surely made nothing** (`StartRefused`). Only then does the job go back in the queue, at
  its old place: its next target with room takes it, or it waits. Any other failure ends the job as before, an answer that
  was lost first of all: it may have started there, and would run twice.
- **By what the provider says, never by an exit code.** `instabox create` exits 75 for `no_capacity`, and for a server
  that failed halfway too. The codes that count:

  | Provider | Ends by itself                                                                                        | Doesn't                                                                      |
  | -------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
  | Instabox | `no_capacity`, `rate_limited`, `concurrency_limit`, `quota_exceeded` (a plan's boxes, all there)      | `credit_exhausted`, `spend_limit_reached`, `no_capacity` not `retryable`     |
  | Boat     | `rate_limited`, `limit_reached`, `member_limit_reached`, `IP_RATE_LIMIT_EXCEEDED`, `no_ready_machine` | `billing_required`, `trial_compute_limit_reached`, `team_member_cap_reached` |

  They are the providers' documented ones: neither account was filled to see them. Boat's `service_unavailable` ("your box
  could not start") doesn't say that there is no box, so it fails the job. And a refusal counts only once the boxes tagged
  with the job were listed and none is left.
- **The target takes no job for a while**, whoever asks: 15 seconds, 30, 1 minute, 2, then 5 after each refusal in a row,
  or as long as the provider says (`retryAfterSeconds`) when that is longer, 15 minutes at most. A job of its own that ends
  there has it asked at once, unless the provider said when. Then one job alone is given to it, the first in line, and the
  others once that one is taken: ten jobs that wait are one start a try, not ten. While that one waits for its own push,
  which can take minutes, the next in line is asked for in its place. Its push come while the target takes none, it
  goes back in the queue too, and waits with the others. The time is counted on a clock that no one sets.
- **Refusals are in a row while the target is asked again as soon as it may be.** With no job to ask for it for a minute
  past that, the next refusal is a first one: what it would have said meanwhile isn't known. Those of one push, asked for
  as it arrived, are one refusal.
- **A job gives up after 2 hours** when each of the targets that could take it refuses, counted from the target's first
  refusal in a row (the time the machine sleeps left out), or from when the job came if that is later. So those behind it in line don't each wait 2 hours in turn.
  When nothing says that it ends by itself (no credit), or the provider says to come back in over 2 hours, a job that has
  no other target fails at once, and the target is tried again with a job that comes 15 minutes later. It fails as a start
  that failed does, saying what each target said.
- **It is said where one looks**: the run says once what it waits for (`full` in its `waiting` event), `towerline ls`,
  `towerline status` and `towerline agent status` why and when it is asked again (`targets[].full` in `--json`). The
  dashboard and the menu bar don't show it yet.
- **A commit's status doesn't go back and forth.** One that its target is still asked to start is `waiting`, as it was:
  `running` is posted once it runs there.
- **A job that a newer run replaces (`--replace`) is canceled when its start is refused**, not put back: both would run.
- **Nothing is kept of it**: a job that waits doesn't outlive its agent, so neither does what its targets said.

Not chosen: to leave the target out for that job alone (each job behind it would find out by itself), and to do the same
for a machine of the user's that was given a job and never said it has it (› A job there): it may run it.

### GitHub's machines (`github`, TOW-10)

The first cloud target. A job there is a run of the repository's **dispatcher**, `.github/workflows/towerline.yml`
(Towerline's own is the one to copy, unchanged; `dispatcher: ci.yml` in towerline.yml when a project keeps it under
another name): started by `workflow_dispatch` on the default branch for the job's commit, with its spec, its `runs-on` and its tools. It checks the commit out (with its history and the branches, as
a checkout here has), installs the agent's Towerline release
(its checksums checked) and the tools with GitHub's actions, runs `towerline steps`, and ends its log with the result
line. GitHub's own minutes and limits apply; its secrets don't (Towerline gives a job's steps no secrets, as here).

- **The agent has it** unless `TOWERLINE_TARGETS` says otherwise (a comma-separated list; `TOWERLINE_TARGETS=` for
  none). A job goes there only when its settings list `github` (or `--on github`).
- **Credentials are the agent's machine's**, never the repository's: a token in the agent's environment (`GH_TOKEN`
  or `GITHUB_TOKEN`, sent over HTTPS, for a router with no `gh`), else `gh`'s login. It needs to read the repository
  and run its Actions (a fine-grained token: Actions read and write, Contents read). `--report` posts statuses through
  `gh` alone (which takes `GH_TOKEN` too), with Commit statuses write.
- **Availability is checked, not assumed**: as the agent starts and every 5 minutes it asks whether it can reach
  GitHub (`gh auth status`, or the token on `rate_limit`). While it can't, the target says why (`towerline jobs`, a
  run's refusal, `GET /v1/agent`), and a job whose targets all can't run is refused saying so; one with another
  target goes there. A login GitHub refuses on a start makes it unavailable until the next check passes.
- **A job GitHub gives no machine is one it refused** (TOW-71). When an account's minutes or payments run out, GitHub takes
  the dispatch, then ends the run with nothing run: its job is a `failure` with no runner (`runner_id` 0) and no step. It
  is told apart by that, at once: its log never comes. A run that was canceled, or whose job had a runner or a step, isn't
  one. The reason is the first annotation of its check run, which a personal fine-grained token can't read in a private
  repository (Checks is for apps); then the run's page is named instead. No reason seen ends by itself, so the target takes
  no job of that repository for 15 minutes and one with no other target fails at once (› A start that is refused). Of
  that repository only (`Target.scope`): its owner's account pays, and a public one's jobs are free, so another's may
  run; the jobs of others behind it in line don't wait for it. An owner's private repositories each find out. That is kept apart from
  `unavailable`: the check every 5 minutes asks for the login only, and doesn't end it.
- **Until it has a machine, a job is only asked for** (`Remote.waits`): its run is told where it waits (`asked` in its
  `waiting` event), not that it started, and its commit's status says so. So a refusal takes it back as one of the start
  itself does, with nothing for its run to undo: one that heard `started` waits for that target's end, and couldn't run the
  job here. The first job after a refusal is the only one sent until it has a machine, or for a minute: a refusal comes
  within seconds, and one that waits longer waits for a kind of machine there are few of. Refused after its run was told that
  it started (GitHub would have to say `in_progress`, then that no runner had it), it fails, and isn't put back.
- **Only a commit on GitHub runs there**: a job with no commit, from a dirty tree, or of a repository not on
  github.com is refused. A run in the background of a push (`--detach`) is queued as the push goes: its start waits
  up to 10 minutes for the commit to reach GitHub and is canceled if it never does. A run in the foreground needs
  its commit pushed already (a pre-push hook's run holds the push, so it would wait for itself).
- **The release it installs is the agent's version**: a version not released can't run there, and says so.
- **A start GitHub refuses says why**: no dispatcher on the default branch (404), or one older than this Towerline
  (422, its inputs refused). 20 of its jobs run at once.
- **Following it** reads the run (`completed` or not) and then its job's log: the result line says how the steps
  ended (a log not there yet is waited for up to 2 minutes). Its log is kept without GitHub's timestamps. Canceling
  cancels the run.
- **Its result is a check on its commit**, as a local job's is: with `--report`, the agent posts the commit status
  `towerline/<job>` as the job changes, which a pull request shows and a branch rule can require, and once the job
  runs there it links to the run's page. It is posted through `gh` (which takes `GH_TOKEN` too), so the token needs
  commit statuses' write as well. A dispatched run is GitHub's own check on the default branch's commit, not the
  job's, so it isn't the one shown. A status was chosen over a check run (the Checks API): the dispatcher's workflow
  token could post a check run, but only for the jobs that run on GitHub, while a status says every target's the same
  way, from the agent.

### Instabox's boxes (`instabox`, TOW-27)

The second cloud target: a job there gets a new [Instabox](https://instabox.sh) box (a Linux VM, Debian on x86-64),
which is deleted when it ends. Nothing of GitHub's is used: neither GitHub Actions nor its machines, so a job runs
there when GitHub's minutes are spent or Actions is down. It runs the same recipe as on GitHub's machines (`steps`),
with the same settings rules (`on: { instabox: … }`, `TOWERLINE_TARGET=instabox`) and the same result line.

- **The agent has it** when its machine says so: `"targets": ["github", "instabox"]` in `config.json`, or
  `TOWERLINE_TARGETS=github,instabox` in the agent's environment (which comes first). A job goes there only when its
  settings list `instabox` (or `--on instabox`). A machine that didn't turn it on skips it in a job's targets while
  another remains (› Routing), so a project may list it before every machine has it.
- **Credentials are the machine's**: the `instabox` CLI with an API key in `CI_INSTABOX_KEY` (› Providers' keys),
  else its user's own sign-in (`instabox login`), as `github` uses `gh`; it is looked for in `PATH` and in its
  installer's `~/.local/bin`. Availability is checked as for `github` (`instabox whoami`). An account that
  can't start a box, such as one with no credit left, counts as ready: neither its docs nor its answers have a field
  that says so (looked at on 2026-12-25, 0.8.762). `create` fails then, and the job's log has its message.
- **A box has none of its user's credentials** (`--no-vault --secrets none`), and the commit goes to it without any:
  the agent keeps a bare mirror of each repository in Towerline's folder (`mirrors/`), fetches it with this machine's
  own git access, and pushes the commit as a git bundle with its history and the remote's branches
  (`refs/remotes/origin/*`), as a checkout here has them. So a private repository needs nothing more.
- **Only a commit on its repository's remote runs there**, as on GitHub: no commit, a dirty tree, or no repository is
  refused, and a run in the foreground needs its commit pushed already; one in the background waits up to 10 minutes
  for it.
- **Each box is tagged with its job** (`towerline-job`), and only a box tagged with that job is ever deleted (one
  without it is left as it is). The agent deletes a job's box when the job ends, when the agent stops while it runs,
  and when it starts again after a crash; a start that fails deletes what it made. Two backstops for an agent that
  doesn't come back: the box's **watchdog** stops the steps and powers the box off when no agent has asked after the
  job for 10 minutes (each ask is written down there), so only its disk waits; and the box is deleted 130 minutes
  after it was made whatever happens (its delete time can't be moved once set, so it covers the longest run). A box
  the agent finds stopped (it slept through the watchdog) ends its job `lost` and is deleted.
- **On the box**, a script runs in the background (exec is at most 10 minutes): it checks the commit out, installs
  the agent's Towerline release (its checksums checked), runs `towerline steps`, and ends its log with the result
  line and a `done` file, however it ended. Its values are files beside it, never its words (`instabox history`
  keeps commands). The agent asks every 10 seconds whether it is done (its asks count as use, so the box doesn't
  pause for idleness); when it is, it reads the log, brings the files the job keeps (› The files a job keeps), deletes
  the box and says how the steps ended. A box gone, or a script that stopped without saying so (the box stopped), is
  `lost`. Canceling stops the script, which says how it ended.
- **What a box says is never taken on trust** (TOW-86): it runs anyone's commit as its own administrator, so the limits
  its script keeps can be taken away there, and the agent keeps its own.
  - **Its log**: of one over 50 MB the end is kept, as the result is on its last line, after a line that says so. The box
    cuts it once the job ended, and only that comes. The copy is watched here all the same, as the job's files are
    (`src/boxfiles.ts`): over twice that, or 5 minutes, it is stopped, and the job fails, saying so (what was its result
    isn't known). There is one copy at a time for a job, and nothing is left of it. A copy that fails, as when the
    network does, is begun again at the next ask, until the job's time below is over, and for 5 minutes at least: this
    machine may have slept until long after the job ended, and have no network yet.
  - **Its time**: a box that still says "running" 155 minutes after the queue gave the job its place is deleted, and the
    job fails, whatever its log says: 120 minutes for its run, and 35 for its push (waited for up to 10), its box, its
    commit's way there and Towerline's install. It counts from the job's start in the database. An agent that starts
    again doesn't wait for it: it deletes the boxes of the jobs from before.
  - **A cancel**: a box that still says "running" 5 minutes after it (what GitHub gives a job to stop) is deleted, and
    the job is canceled.
  - A box that its provider says runs, and that says nothing or something else of its job, is given up at the same times.
    While the provider can't be asked (no network), nothing is decided.
  - **What the provider's CLI says** is read up to 8 MB, and a CLI that says more is stopped: some of its answers have what
    the box printed.
  - The log of a job given up is brought first, with a last line that says why. Once a job ended, its files have their
    own limits, and no box is kept past them.
- **Tools are those the job's setup steps ask for** (› The tools of a box).
- **As many boxes at once as its plan runs** (`maxMachines` in `instabox usage`, asked as the target is checked: one on
  Instabox's Free plan), one until it is known. A box of the account made by hand takes one of them: a start that finds
  no room is refused, and its job goes to its next target or waits (› A start that is refused). A run is at most 120
  minutes, as on GitHub's machines: the watchdog stops it then, and it fails.

### Boat's boxes (`boat`, TOW-34)

The third cloud target, and the second of boxes: a job there gets a new [Boat](https://boat.dev) box (a Linux VM,
Ubuntu 24.04 on x86-64, 4 vCPU and 8 GB), deleted when it ends. What runs a job on a box of its own is the same for
every provider of boxes (`src/boxes.ts`): the commit as a bundle from the agent's mirror, the script and its watchdog,
the job tag, how a job is followed, canceled and abandoned, and the room from the plan, as Instabox's boxes say
above. A provider gives its CLI's client (`Boxes`), its folder on the box and its systems. Boat's differs in:

- **The agent has it** with `"targets": ["github", "boat"]` in `config.json` (or `TOWERLINE_TARGETS`); a job goes
  there when its settings list `boat` (`TOWERLINE_TARGET=boat`, `on: { boat: … }`).
- **Credentials are the machine's**: the `boat` CLI with an API key in `CI_BOAT_KEY` (› Providers' keys), else its
  user's own sign-in (`boat login`), never updating itself (`BOAT_NO_UPDATE=1`), looked for in `PATH` and
  `~/.local/bin`.
- **Availability is `boat limits`** (TOW-63): it answers, and doesn't say that the account can't start a box
  (`canStart: false`, as with a trial that is over). The target says why (`startBlockedReason`, else `blockedReason`):
  what to do for one it knows, the word itself for another. A limit that ends by itself (`startWindowFull`, or as many
  boxes as the plan has at once) leaves the target ready: a job that lists only `boat` would be refused otherwise,
  when it has only to wait for a box to end. An answer without `canStart` (an older CLI) counts as ready.
- **A box has none of its user's stored secrets and no snapshots** (`--no-env --no-snapshots`): no repository,
  credential or environment of the account goes to it, and stopping it erases it. Files go through Boat's API (`files
  put`), not `boat push`, which uses SSH with a key it makes on the machine.
- **Each box is labeled with its job** (`towerline-job`), and only a box with that label is ever deleted.
- **A box lives only as long as it is kept**: it is made with a 10-minute lifetime (`--ttl`), which the agent gives it
  again every minute while it asks after the job (`extend`, `Boxes.keep`). An agent that stops or crashes leaves its
  box at most 10 minutes; then Boat erases it. So there is no delete time to cover the longest run: a run is at most
  120 minutes, as everywhere, by the script's watchdog, and a box whose job took that away is kept no more than any
  other (› What a box says is never taken on trust, above).
- **As many boxes at once as its plan runs** (`currentLimits.activeSandboxes` in `boat limits`: two on the trial).
  Boat also limits how many boxes start a minute, an hour and a day; a start past one is refused, and its job goes to its
  next target or waits (› A start that is refused).

### The tools of a box (TOW-72)

A job that asks for Node 24 gets Node 24 on a box too, whatever the box has (Instabox's has Node 22), so a job passes or
fails alike on every target. It is for every provider of boxes, and only for them: a box is one job's alone, while the
user's own machines are theirs, and nothing is ever installed there.

- **A setup step installs its tool as it is reached** (`src/tools.ts`), in `towerline steps`: one that its `if:` leaves out
  installs nothing, its `timeout-minutes` holds, and a version that an earlier step says is known by then. The box's
  script says where (`TOWERLINE_TOOLS`), which is also what turns it on, but in a container of the user's machines, whose
  image could say it too. The first design installed all of them before the
  steps, from the list the run sends (`toolsOf`), as GitHub's dispatcher does: it can't know any of these.
- **Only when the box's own isn't the version asked for** (`versionMatches`): its numbers, a range of them (`>=18`), or a
  channel (`nightly`). A word that names no version in particular (`lts/*`, `latest`, `stable`), or none at all, takes the
  box's own when it has one that is released; after a step that asked for another, the newest. What the box's program
  can't tell (it never says `lts/iron`, `oldstable`, or which targets a Rust toolchain has), or doesn't say (a Java that
  doesn't name the vendor asked for, a program that fails), is installed to be sure. The tool is looked for in the `PATH`
  the next steps get, with their variables, so one that an earlier step put in `GITHUB_PATH` counts, on every target.
- **One installer, [mise](https://mise.jdx.dev)**, for the ten tools of the action table (node, pnpm, python, go, java, bun,
  deno, ruby, uv, rust). A program it doesn't know (a project's own `tool <program>`) is the box's own, or fails its step
  when there is none. The installer is downloaded at the first tool to install: a job that asks for none, or for what the
  box has, pays nothing.
- **What it changes is what mise says** (`mise env`): the folders put first in `PATH`, and variables such as `JAVA_HOME`,
  for the steps after it. A Rust toolchain is made rustup's default instead of the only one (`RUSTUP_TOOLCHAIN`), once it
  has the targets and components asked for: a project's `rust-toolchain.toml` goes before it, as with the action.
- **One that can't be installed fails its step**, which says which and why, as on GitHub. Nothing is built from its source
  (Ruby and Python can be): that takes many minutes, if the box can do it at all. A version with no build ready fails in
  seconds instead.
- **Nothing is kept between jobs**: each box is new.
- **A tool needs what its publisher says it does of the system**, which nothing here installs: Node 26 needs `libatomic1`,
  which a small image lacks (it comes with gcc). mise runs what it installed, so its step fails and says what is missing.
- **Measured** on 2026-12-26 in containers of the systems the providers' boxes have (Debian 13 and Ubuntu 24.04, on x86-64
  emulated by an Apple computer, with one CPU): 3 to 19 s a tool, 31 s for Rust, and the installer once, in the first. Node
  and pnpm took 6 s together on a real Instabox box (TOW-27).

**What is downloaded, from where, and how it is checked** (looked at on 2026-12-26, from what mise 2026.12.18 says it does,
with GitHub's API out of reach: it is limited by address, and the boxes of a provider share theirs):

| What      | From                                     | Checked against                                                                                      |
| --------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| mise      | its GitHub release                       | The SHA-256 written in `src/tools.ts`, before anything of it runs                                    |
| Node      | nodejs.org                               | Its `SHASUMS256.txt`, and that file's OpenPGP signature                                              |
| pnpm      | its GitHub release                       | GitHub's digest and the build's attestation; an old version that has neither (10.0.0) only has HTTPS |
| Python    | python-build-standalone's GitHub release | The build's attestation                                                                              |
| Go        | dl.google.com                            | The `.sha256` beside it                                                                              |
| Java      | the vendor's site                        | The checksum in mise's catalog (mise-java.jdx.dev)                                                   |
| Bun, Deno | its GitHub release, dl.deno.land         | The checksum beside it                                                                               |
| Ruby      | mise's own builds (github.com/jdx/ruby)  | The build's attestation                                                                              |
| uv        | its GitHub release                       | GitHub's digest                                                                                      |
| Rust      | sh.rustup.rs, static.rust-lang.org       | rustup only has HTTPS; it checks each toolchain by its manifest                                      |

- The lists of versions, and what GitHub says of a release, come from mise's own server (mise-versions.jdx.dev).
- **So a box trusts mise's author** for the installer, Ruby's builds and those lists, and each tool's publisher for the rest.
  What a bad one could reach is a box with none of the user's credentials, deleted with its job: the job's own steps
  download as much from npm. It could make a job pass, or read the project's code.
- **Nothing of the project's configures it**: mise runs outside the checkout, with no settings file at all (`--no-config`),
  in folders of its own, with no token. mise's advisories are mostly about the settings of an untrusted project. A version
  is letters, digits, `.`, `+`, `/`, `-` and `_`: never a path or a git reference, which mise takes too.
- **mise's version is changed by hand**, as Dependabot can't see it: with the weekly updates (`AGENTS.md`), when an advisory
  or a new version of a tool asks for it. Read its release notes; download its two archives (`linux-x64`, `linux-arm64`);
  check each with `gh attestation verify <file> -R jdx/mise`; write their SHA-256 and the version in `MISE`; then run a job
  with the ten setup actions in a container.

### In a container (TOW-43)

A job may ask for a container of its own on the user's machines, to run apart from them. It is off (decided 2026-12-21):
only `--container <image>` for one run, or a job's `container:` in the settings, turns it on.

- **One command does it all**: `towerline contain <file>`, which a run starts in its slot in place of the job's steps, as
  any command: its log, its cancel and its exit code are the run's own. It makes a folder for the job, has the image there,
  makes a network and the container, runs `towerline steps` in it, reads its result, and removes everything.
- **The engine**: Docker on Linux, Apple's `container` on a Mac (Apple silicon, macOS 26), through their command lines,
  which take nearly the same words (`src/engines.ts`). Podman may come. Docker on a Mac isn't used: its containers share
  one virtual machine, which has the user's home folder in it.
- **What it sees**: three folders, the job's (`/towerline/job`), its run's (`/towerline/run`: the recipe, the result, its
  `HOME`) and Towerline's program, read-only (`/towerline/bin`). None of this machine's environment, but for the proxies
  the user's own Docker settings give every container.
- **What makes it isn't the commit's to change**: a job's `env:` is set inside alone, never on `towerline contain`, which
  finds its engine by `PATH`. And Towerline's program reads no `bunfig.toml` or `.env` of the folder it runs in, which Bun's
  binaries do unless they are built not to (`APART`): the first may name code to run.
- **Its files are its own**: a new repository, fetched from the one it is of, then the working tree's changes and new files
  added on top, but for the ignored ones. Never a clone with links: the job could change the user's own objects through
  them, since it has the user's id. No remote's password goes with it, nor the original's path or git's own log, which
  names the machine's user.
- **No privilege**: the user's own id, no capability, no new privilege (Docker), a limit on processes, CPU and memory, a
  network of its own or none. Rootless, Docker's root is the user, and any other id couldn't write in the job's folder:
  the job is root there, with no capability. As root, Towerline makes none: the job would be root on its files here.
- **The settings can't loosen it**: an image, `network: false`, `cpus` and `memory`, and no other key.
- **Its result is read as a stranger's**: a plain file, never through a link, up to 2 MB, of a result's shape.
- **Never without**: a job that asks for one goes only where one can be made, asked of the engine before it is queued and
  again as it is. With none, it goes to a cloud its settings list (each job has a machine of its own there; the image isn't
  used), or is refused. One whose engine stops after that fails.
- **Removed however it ends**: a run holds a lock on its container's folder, which the system lets go when the run ends,
  killed or not. Whoever finds one free (the next such job, or the agent, each minute) removes the container and the network
  by the name in it, and nothing else. While the engine can't, the folder stays whole, to try again. What can't be deleted
  is said, and stops no other job. What another user has in it (root, by an image whose volume goes through a link) no try
  would delete: it is set aside (`<id>.left`) and said once, with the `sudo rm -r` for it. Never by a container as root:
  that is more power for the image that did it.
- **Images**: one Towerline downloads is marked, by its id, and deleted when its last job ends (decided 2026-12-21: disk
  over time). One that was there, by that name or another, has no mark, and stays. So does one whose download was killed as
  it ended: whose it is can't be told. One that asks for a volume in `/towerline` is refused: Docker would make root's
  folders in the job's.
- **The program inside** is this machine's own on Linux. A Mac downloads the Linux one of its release once, and checks it
  against the checksum its own program was built with. Run from its source, Towerline needs `TOWERLINE_LINUX`.
- **Name servers on a Mac**: the job is given the Mac's own. The one Apple's networks have doesn't answer on every Mac
  (tried 2026-12-21).
- **Limits**: a commit can take `container:` out of the settings, so it keeps mistakes away, not an attacker: a machine
  that asks for one for every job may come later. With a network, a job reaches the home network. Nothing is cached. How
  heavy the job was isn't measured. A tool may count the machine's CPUs rather than its own share (Docker). A rootless Docker
  with no cgroup driver limits nothing (its processes, CPU, memory): Docker warns, and the job still sees no more.
- **On the user's other machines** too: a runner says with each ask whether it can make one (it looks as it joins, then
  every minute), and the router gives such a job to no other. There the runner has checked the commit out, and starts
  the same command in place of the steps; it has no way to run the job without. A machine that can takes `ubuntu-*` jobs
  whatever its own system is, and a command with no `runs-on`, which has nothing of one machine's in a container. An
  agent from before containers says none of its machines can.
- **Not yet**: a workflow's `container:` and `services:`, macOS inside.

### Your machines (`machine`, TOW-41)

Another computer of yours runs jobs of this one's queue: a Mac mini, a Linux box, a phone. It is a **runner**, and the
machine it takes jobs from is its **router** (› Router and runner). To whoever queues a job it is a target like a box:
a job there starts clean, from its commit, with the same recipe, settings rules (`on: { machine: … }`,
`TOWERLINE_TARGET=machine`), log and cancel, and leaves nothing behind. How its steps ended is in its runner's last
report, so its log needs no result line.

To a project, all of them are `local` (TOW-51): `targets: [local, boat]` runs here first, then on any runner with room,
then on Boat. A project never names someone's computer.

- **In the queue they stay two targets**, `local` (this machine's slots) and `machine` (every runner): what is stored, and
  every `--json`, says which, as before. The run that plans a job reads its `local` as both, once the agent says a machine
  was added and it listens; `towerline ls`, the dashboard and the menu bar draw the two as one. A job queued before a machine was added
  stays here.
- **The implied target is silent**: a job that can't go there (a tree with changes, a commit not pushed) runs here, and
  nothing is said. In the background too, a commit must be pushed, or the run be its push's (`--detach --report`, as a
  hook's): another machine would wait for one that may never come. A list that names `machine` says where the others come, and is warned when they can't run jobs.
- **`on: local` applies on all of them**, `on: here` and `on: machine` over it. `TOWERLINE_TARGET` still tells them apart:
  a workflow may start something this machine alone has.
- **A command goes there only when it says `runs-on`**, since it may need this machine's sign-ins. It is the settings' own:
  `macos`, `linux`, `x64`, `arm64`. Systems are alternatives, so are processors, and one of each kind named must match,
  here too. A workflow's `runs-on` is read as GitHub does (one runner with every label), and stays a notice here. Its
  recipe is its key: `towerline steps` there reads the command from the commit's settings.
- **The processor** counts on a runner only when a job names one (`x64`, `arm64`, GitHub's `-arm` and `-intel`):
  `ubuntu-latest` alone may go to an ARM machine.
- **Which of a matrix's entries run never depends on what is connected**: a job for the user's machines only runs this
  one's, as before. Where this one runs no jobs, those its runners run.
- **Not chosen by speed**: the first machine with room takes a job, so a slow one may take longer than the wait here. `here`
  keeps a heavy job.

**The runner connects, the router never does.** A runner opens no port and needs no SSH. It asks its router for a job
when it has room, and the question waits there until there is one.

#### Connecting them

1. **The router listens**: `towerline machines add` turns it on, or `towerline config set listen` (or the Settings page).
   Off by default. With no address given, there are two at most (TOW-49): the one the system sends from, so not a virtual
   machine's beside it, and a VPN's only when there is no other (TOW-50); and Tailscale's, when it runs. That one is known
   by its interface, which has an IPv6 address in Tailscale's own range too, since some internet providers give addresses
   like its IPv4 ones. This machine never starts listening on a café's Wi-Fi by itself.
   `listen` has them all, with commas, so what it listens on is always seen in the settings; a router from before doesn't
   start listening on Tailscale with an upgrade. `0.0.0.0` is every network the machine is on, and is only ever the user's own choice. A router with `listen` has the
   `machine` target. An address the machine doesn't have now (another Wi-Fi) is said and tried again; the agent serves
   everything else meanwhile. When its home address changed, it is found again (› Finding the router again).
2. **The router makes a code**: `towerline machines add` prints one command for the other machine. The code (`tl_…`, one
   word) holds each address, the whole fingerprint of the router's certificate, a secret of 128 random bits that works
   once, for 15 minutes, and a checksum: one cut or mistyped is known before anything is asked of the network. A machine
   that can't be added (its name, the port) leaves `listen` as it was. In a terminal the command waits, and says when the
   machine joined and when it is connected.
3. **The runner joins**: `towerline join <code>`, or `towerline join`, which asks for it. It tries every address at once,
   and goes on with the first that shows the right certificate: to any other it sends nothing. It gives the secret, and
   gets a key of its own. Each time it isn't connected, it looks for its router at all the addresses again, the same way.
   `towerline config unset router` ends it.
4. **Its name** is the one given to `machines add <name>`, or the one the machine says (its host's). The router takes that
   one only when it is a name (letters, digits, `-`), checks it after the secret, and puts a number after one that is taken: another machine's,
   one that may still join, or the router's own. A name that isn't one doesn't use the code.

The code may stay in a shell's history: once used, or after 15 minutes, it opens nothing.

#### Finding the router again

A router's address at home changes when the Wi-Fi router gives it another (TOW-49). Its runners, which come back to
none of the addresses they know, must find it again, and it must listen at the new one, never on someone else's network.

- **The router follows its own home address only on the same network.** As it listens at the address it found there,
  it keeps a hash of the hardware address of its gateway, in `home.json` (`home.ts`; from `route` and `arp` on macOS,
  `/proc/net` on Linux). Its home is the network where it first listened there, or was last told to: another that gives it the same
  address (a café's) doesn't take its place. It looks every 30 seconds whether an address it listens on is gone (one it
  listened on doesn't say so). It knows its gateway's hardware address only once the system has it (the ARP table): a
  machine that sent nothing to its gateway since its address changed follows only once it does (a quiet Linux machine
  in a trial: none for a minute; at once with any traffic, then within 30 seconds). One that didn't know it as it began
  to listen keeps its home at its next look, once it does; one told where to listen then, that home in place of the one
  it had, while it still listens there. Left as it is (narrow): told so, then on another network that gives it the
  same address within the 30 seconds between two looks, that one is its home; `config set listen` at home again mends
  it. When that address is gone and it
  has another behind the same gateway, it changes `listen` as
  `config set listen` would, and says so. Behind another (a café) or none it doesn't: it is reached over Tailscale.
  Never an address it didn't find (one typed for another card), `0.0.0.0`, a name or Tailscale's. The hash tells which
  network this is and proves nothing: one that copies the gateway's hardware address gets a router that listens there,
  which still needs a code or a key. Android keeps both from its programs, so a phone never follows.
- **It tells its runners where it is** in each answer (`/next`, `addresses`): they keep those first, with the ones they
  had after, 8 at most, in `router.json`. That is the router's word, over its certificate.
- **A runner that reaches none asks its networks** (`find.ts`), at each one's broadcast address, on the router's ports: a
  random part and a proof made with the hash of its key, which the router keeps. It says neither the router nor the
  runner, so a phone says nothing it can be followed by on another network. Only a router that has that key's hash
  answers, with its port and a proof of its own. An answer is a hint all the same: the runner connects only where the
  router's certificate is (`reach`), and sends its key only then. At most 4 answers are tried, as often as it tries again.
- **The router hears these questions only on its home networks**, bound to their broadcast address (tried: macOS and
  Linux give it a broadcast sent there, and nothing sent to the machine alone), only from a machine on that network, and
  only while it listens there.

#### Joining by name

`towerline join mac` needs no code, and a name proves nothing: anyone on the network may answer to it. So two people's
answers do (decided by the user on 2026-12-21: the new machine's number is typed on the router, rather than a yes there).

1. `towerline machines add` waits at a terminal, or the dashboard's Machines page while it is seen. Only then may a
   machine ask by name, and the router be found by it. Without a terminal, with `--may-push`, once the command ends (5
   seconds after it is last heard), or its code is over, the paths are ones there aren't. One wait at a time: the last
   add asked for takes it, and the one before says it ended.
2. The new machine asks its network which router has that name; when no one answers, Tailscale (below); then the system
   for an address. It takes the certificate it is shown, tells that router its name and system, and gives a random part **sealed** (its hash). The router answers with
   its own random part, and only then does the machine open its seal.
3. Both make a number of six digits: a hash of the certificate as each saw it, all that the machine asked with, and both
   random parts. With another machine in between, there are two certificates, so two numbers. The seal keeps either end from choosing
   its part to make them the same: one ask has one chance in a million.
4. The person types the number the new machine shows on the router, which never shows its own, nor says it to anyone. A
   wrong one may be typed again: it tells nothing to the machine that asks.
5. **Then a yes on the new machine, default no**, once the router's screen shows `✓` and that number. The number convinces
   the router alone: a false one could answer that it was typed. The `✓` names the number, since one from an earlier try
   may still be on that screen (found by the security review on 2026-12-21). What was typed before the question isn't an answer. Nothing is written or started there before that yes.
6. The router then makes the code of that `machines add` anew and hands it over, and the machine joins with it as with any.
   The one printed ends. The machine takes it only when it is for the certificate whose number was compared.

- **One machine asks at a time, for 2 minutes, and 3 in all** for one `machines add`, however each ends: one that starts
  again until its number is another's has 3 chances in a million. A stranger can use them up; the code still works.
- **From another network, by its name on Tailscale** (TOW-42). `machines add` says that name too when this machine
  listens there, which may be another than Towerline's. It is asked of Tailscale's own name server (`100.100.100.100`,
  on every machine that runs it), with no `tailscale` command and no sign-in: a phone's Debian uses another server,
  which doesn't know these names (tried). Only a machine on Tailscale asks (one with an address in the same range from
  its provider isn't), and only an answer in Tailscale's range is taken. It is asked before the system, whose answer may
  be a café's. A hint all the same, as on the network: the number says whether it is the router. The name may have its
  owner's in it, so the router says it on that screen alone, and in no log, status or code.
- **Tailscale's word on who calls isn't used** (decided by the user on 2026-12-21). In the place of a key it would be
  weaker: whoever gets into that account would be sent the code. Beside it, it adds little, needs the `tailscale` command,
  and says nothing of those that connect at home. Tailscale's own access rules say who may reach the port (the docs have one).
- **To be found by its name, the router listens for a question on every network** (UDP, on its port), since a system gives
  a broadcast to no other socket. It is there only while it waits, answers only a machine on the network of its own home
  address, only for its name, and only with its port, and it closes when `listen` changes. (Tried: an Android phone finds a Mac so, and not by multicast.)
- **A code that lost its beginning isn't looked up** as a name, when it is longer than one (32 letters). A shorter end of
  one tells nothing of its secret but 32 bits of a checksum: the secret has the first 24 letters to itself.
- **What a machine calls itself is quoted on the router's screen**, and starts no line there: it could be a sentence.

#### What protects it

What there is to protect (reviewed on 2026-12-21, TOW-49): **the code**, since a machine that joined receives the
repository of each job it runs, so a stranger must never join; and **the machines**, since a router decides what runs on
its runners, so one must never join a router that isn't its owner's.

| Who tries                                   | What stops them                                                                                    |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| One who listens, or changes what goes by    | TLS 1.3 only                                                                                       |
| One in between as a machine joins by name   | A number made of the certificate each saw, typed on the router, then a yes on the new machine      |
| Another site's page in the router's browser | The dashboard's key, and its own `Origin` on each change: adding, renaming, removing               |
| One that answers for the router elsewhere   | A runner trusts its certificate alone; and the router follows its address only behind its gateway  |
| A false router, or one in between           | The certificate, checked by its fingerprint before anything is sent                                |
| One who finds the address and wants in      | A code of 128 random bits, that works once, for 15 minutes, kept as a hash and in memory alone     |
| One who sends much, or tries often          | With no key and no good code, nothing it sends is read past its headers                            |
| One who takes the router's list of machines | Keys are kept there as hashes                                                                      |
| A lost machine                              | `towerline machines remove`: its next request is refused, and so is any code it could join with    |
| One who copied the router's files           | `towerline machines remove --all`: every key and code ends, and the router's certificate is new    |
| Another machine at the router's address     | On another network that address may be anyone's: no certificate, no word sent                      |
| A runner that says what isn't so            | All it says is checked, and shown as text; its slots count up to 1000; and its free slots to those |
| A runner that wants another project's code  | Its limit, when it has one, asked again where the commit leaves the router (› Limiting a machine)  |

- **The secret is in a header, checked before the body**: a join whose secret isn't good is refused unread, so no stranger's
  takes the place of a real one. With a good one, the body is 16 KB at most and has 5 seconds, and doesn't use the code
  when it is wrong. Failed tries aren't counted: no one guesses 128 bits, and a neighbour's tries would count against the
  owner's own machine. Bun can't limit how many connections are open; one that asks nothing is closed within seconds, and
  a flood of them could still slow the router down.
- **The agent's log says who joined, was refused or was removed**, and from where; a refused place (an address, or the /64
  of an IPv6 one) once an hour for each reason, 20 lines in all, since a removed runner goes on asking. Never a code or a key.
- **What a machine says of itself goes into Towerline's own sentences**, so its version must be one, and its system and
  processor a word each, on both ends.
- **Where it listens is what the settings said last**, however fast they change: a server opens only for the last change.
- **Tailscale changes nothing of this**: others may be on the same tailnet, so TLS and the keys are as on any network.
- **Not protected**: whoever can read the router's folder has its certificate's private key, and can pass for it to its
  runners; a runner's user can read the code of the jobs it is given (› Limiting a machine to some projects says which
  it may be given), and whoever controls the router controls what runs on its runners.
- **Only TLS.** The router makes its own certificate (P-256, kept in Towerline's folder, the user's alone), with no tool to
  install. A runner trusts that certificate only, by its fingerprint, the first time too: to any other it sends nothing and
  says why. Plain HTTP isn't answered. (Tried on 2026-12-18 with Bun alone, compiled, on a Mac and on an ARM phone's Debian.)
- **A key for each runner**, which the router keeps only as a hash, and the runner in a file of its own, never in
  `config.json`. `towerline machines remove phone` ends that one alone: its next request is refused, and what it ran is
  `lost`.
- **A key does little**: it asks for a job, reads the commit of a job it was given, and reports on that job. It can't queue
  or cancel a job, nor read the history, other jobs, other logs or the other machines. These few paths are a server of their
  own on that address: the agent's API stays on its socket, and the dashboard on 127.0.0.1.
- **A router decides what runs on its runners**, as their user. Join only a router you trust, and give a runner a user
  account of its own. Pull requests from forks never go there (GitHub's machines only).
- **A job gets none of the runner's secrets**: its environment is the short list an agent is given, without any provider's
  key, or the runner's own.

#### A job there

- **Room is the runner's to say.** Each ask says the slots it has free, so its own runs come first, and the router never
  guesses. A job takes its weight in slots there, as on `local`. With no runner asking, `machine` has no room, and the job
  goes to its next target, or waits. With none ever added, the target can't run jobs, and says so.
- **Which runner**: one that runs the system the job's `runs-on` names, with room for its weight; of several, the one with
  the most free slots. A job that waits keeps its turn only on the runners that could run it: one for Linux that waits for
  the one Linux runner holds up none for a Mac.
- **A runner that leaves as it is given a job** hasn't said it has it: after 30 seconds the job goes to another, and after
  2 minutes with none it fails. It doesn't go back to the queue, nor to its next target, as no one refused it (› A start
  that is refused). A runner that took it after all, its answer lost, is told to stop it.
- **On the runner**, the job takes its slots in the runner's own queue, so `towerline ls` there shows it. If a run of its own
  took the slot in the same moment, the job waits there for the next.
- **The commit comes from the router**, as a git bundle from its mirror, as for a box. The runner needs no clone, no
  settings and no access to the code host. It needs Towerline, git, and the tools the job uses (its log says which were asked
  for, and which it has).
- **The same Towerline on both.** A runner of another version stays connected and is given no job: both machines say so, and
  which one to upgrade. The recipe is one version's, read by the same version.
- **A new folder for each job**, deleted when it ends, however it ended, and after a crash when the agent starts again. Every
  process the job started is stopped with it: they are one process group, so one that left it (a daemon) isn't found. After
  a crash, a group is killed only while its first process is still that job's. `sudo` is refused unless the settings allow it, as on `local`: the machine is
  still someone's after the job.
- **At most 120 minutes**, as everywhere.

#### While it runs

- **The runner reports every 10 seconds**, and at once when the job ends: the log since the last time, or only that it is
  there. The log's parts say where they start, so one sent again is kept once. The answer says whether to
  stop (a cancel, a newer push).
- **A router that doesn't answer** (asleep, out of reach) doesn't stop the job: the runner goes on and reports once it is
  back. After 10 minutes without an answer it stops the job, as a box does.
- **A runner not heard from for 12 minutes** ends its job `lost`: later than the runner stops it, so the router never gives
  up on a job that still runs. The time counts only while the router is awake: one that slept first listens for as long
  again. The list of machines says it isn't connected after 1 minute, so its silence is seen before that.
- **A job the router ended is over**: a report on it is answered with stop. So after the router's agent restarted, which
  ends its jobs `lost` as for every target, the runner stops what it ran for it.
- **Its status on the commit names the machine**: `passed on phone`.

#### The machines, in one list

`towerline machines` (and `--json`), and the dashboard's Machines page, from the same answer:

```
NAME        STATUS                     SLOTS   NOW
mac (here)  router                     1 of 2  web › e2e
old-mac     offline for 3 h, may push  2       -
phone       needs upgrade              0 of 1  to 0.18.0
```

The table says what one looks for; each one's system, processor and version are in `--json`. Once a machine has a limit, a
column `MAY RUN` says each one's projects.

The router is first, and the machine it is asked on is marked. One that isn't connected stays in the list: a phone asleep
is seen, not missing. Asked on a runner, it says its router and itself, which is all a runner knows.

#### Limiting a machine to some projects

A machine may run jobs of every project, until its router's user says which (TOW-52): `towerline machines limit phone web`,
or `machines add --only web` before its first job. It is about **code**: a machine is never sent the repository of a
project it may not run.

- **A project is its repository's address here**, never its name: a name is a folder's, so one repository has several
  (worktrees), and `--project` lets any run take any. The address is what the commit is fetched from: a remote that is a
  path from its repository's folder (`../web.git`) is kept as the whole path, one given with
  `--repo` too, as it is read from other folders (`remoteAddress`, TOW-75). It is read as git does, from the worktree the
  run is in, else (it leads nowhere from there) from the main one. A name given to the
  command is looked up among the repositories jobs ran of here, and one that is two repositories' is refused, with both.
- **Only that address answers for it.** Git follows an HTTP address that sends it on to another, signed in there as the
  router's user, so an allowed address's server could have had the code of a forbidden one sent. Once a machine has a
  limit, no commit is fetched so for a machine, but from GitHub (which sends a renamed repository on to itself), and
  the mirrors made before aren't used (a job already fetched as the first limit is set, which waits 2 minutes at most, is
  sent as it was fetched). An address its server only corrects (`http` for `https`, no `.git`) has to be
  the right one then.
- **Two addresses are one repository only when that is certain**: letter for letter, or GitHub's https and ssh forms
  of one `owner/name`. For any other host, which may tell `Web` from `web`, another form is another repository. Any doubt,
  or a job with no address, means it may not.
- **Asked twice**: as a job is offered (`could`: room, which runner, whose turn, all of them), and again as the runner asks for
  the commit, where the code leaves the router. The second stands alone.
- **It limits what the router tells, too**: a machine hears of the router's running jobs only those it might have run
  (the others count in its used slots, with no name).
- **And what it pushes** (`--may-push`): the router refuses a push of a project the machine may not run, so it runs there, as
  when the router can't be reached. That is order, not protection: what it does push runs on the router, as its user, and
  can read any project there, and lift the limit. The command says so when such a machine is limited.
- **As a limit is set**, a job the machine was offered goes to another; one it took whose commit it hasn't asked for ends
  `lost`; and one it has the commit of goes on to its end, since it has the code already (decided 2026-12-21).
  The command says those, and the waiting jobs that can now run nowhere: they wait until they are canceled, or the limit
  changes.
- **A new job that only machines could run, and none may, is refused** as it is queued, with why. With `local` or a cloud
  among its targets it goes there.
- **On the dashboard's Machines page** too: what each machine may run is a column, and opens the choice under its row, of
  the repositories jobs ran of here. While a machine is added the same choice comes first and is kept at each click, by the
  add's id, since the machine may join at any moment; one that joined meanwhile is limited itself. "Only these"
  with none ticked yet means no project at all, never all of them.
- **Kept in `machines.json`**, by the router alone: no request of a runner's sets it, and `--json` on a runner says
  `null`. A list there that isn't one, or two machines of one name, is an error, and the agent says so: never "every
  project".
- **Not protected**: anything from a machine that may push (above); code a machine was sent before; a machine removed and
  added again without `--only`, which may run
  every project; and a router put back to a Towerline before 0.23.0, which doesn't know of limits and ignores them.
  A repository's bundle has all its branches, as before: a limit is by repository, no finer.

#### Their names

A machine's name is on the commits' statuses, for anyone to see (TOW-49). So the one it has until its user says is short,
and leaves out its user's own as well as it can tell: a Mac's is its model (`macbook-pro`), another's its host's name
without the words that are its user's name, and one whose host says nothing (`localhost`) is called after its system.

`towerline machines rename phone pixel`, on the router, also while the machine runs jobs:

- **A machine is known by its key**, so a rename changes nothing of what it may do. What it asks and reports goes on.
- **A job keeps the name its machine had when it started**, in its status, its log and the history.
- **The runner hears its name with each answer**, and keeps it with its key.
- **The router's own** is `name` in its `config.json`, written by the same command.
- **A name is one machine's**: not the router's, nor one a code still waits for.

#### Running without anyone there

A runner's agent starts by itself and comes back after a crash or an upgrade. `towerline agent install` does so on a Mac
(launchd, at sign-in: a Mac runner signs in by itself and doesn't sleep) and on Linux (a systemd user service, with
lingering, so it runs with nobody signed in). Under another service manager, `towerline agent` runs in the
foreground and stops on SIGTERM. Android works inside a Debian in Termux, and isn't officially supported.

#### A push from a runner

Decided on 2026-12-18: it goes to the router, and to the runner's own queue when the router can't be reached, saying so.
It asks for more than a runner's key may do: whoever can queue jobs on the router chooses what runs on every machine and
cloud it has. So it is a permission of its own, off unless given (`towerline machines add laptop --may-push`): a laptop
has it, a phone needn't. Without it, a runner's push goes to its own queue, as before.

- **What goes to the router**: `towerline run --detach` of the project's jobs (`--set` or `--job`), as the pre-push hook runs
  them. A command (`run -- …`) is the runner's own, and so is a run that asks for anything else (a lock, a weight, a
  target). The runner checks the set against the commit first, as for a run of its own, so a mistake is said at the push.
- **What is sent** is closed: the project, the set or the job, the commit, the branch, the repository's URL, and whether to
  report and replace. Never a command, a variable, a target or a file.
- **The router runs it as its own**: it answers at once that it took it, since the push waits for that answer and the commit
  isn't on the remote yet. It waits for the commit there (up to 10 minutes, as for a box; one that never comes means the
  push didn't happen, and a fetch that fails is tried again meanwhile), then starts the run a watched branch's new commit starts. So `needs`, locks, targets, statuses and
  replacing are the router's, as for a push made on it.
- **Its repository** is a clone of the router's own (`pushed/` in Towerline's folder) with no files checked out, made and
  fetched with the router's git access: never a folder its user works in, and not one whose branches it watches. (Tried on
  2026-12-18: a run needs a repository it can stand in, and a bare mirror isn't one.) The URL is `https` or `ssh` only.
- **The permission is the router's**: it goes with the code, then with the machine's key, and the runner only hears whether
  it has it. Without it the path answers as one that isn't there. `towerline machines` says who may.
- **When the router can't take it** (not connected, no answer within 5 seconds, or a no), the runner queues it itself and
  says why. The push never waits on a router asleep.
- **A watched branch** the runner pushed isn't run again by the runner: its agent knows the commits its router took,
  for as long as it runs.
- **Where it went is said** at the push, with the router's name: its jobs are in the router's `ls`, history and logs.

**A limit**: an answer lost after the router took the push has the runner queue it too, so it runs twice, with the same
statuses. Telling the two apart would need both to agree on each push.

#### In what order

Each is a pull request. Nothing is released between 1 and 2: a setting the agent takes and doesn't follow would be worse
than none.

1. Connecting: `listen`, the certificate, the `router` setting, and the machines in one list, in the CLI (`towerline
   machines`, `add`, `remove`) and on the dashboard (the Machines page, and both settings on the Settings page).
2. Jobs: the `machine` target, the runner's side, cancel, loss, limits.
3. Seeing which machine ran a job: `ls`, a run's page and the queue on the dashboard, the status on the commit, the menu
   bar.
4. Linux: `towerline agent install` with systemd. On both systems it keeps the `PATH` of the shell it is run in: a service
   starts with a short one, and a runner's jobs find their tools there. They get Homebrew's folders besides, as a service
   installed before has launchd's.
5. A push from a runner, with its permission.

### Providers' keys, and what a machine says of its targets (TOW-40)

A machine with no browser (a server, a CI runner) can't sign a provider's CLI in: it has an API key instead.

| Target     | Its key, by default        | Else             | Make one                                                                               |
| ---------- | -------------------------- | ---------------- | -------------------------------------------------------------------------------------- |
| `github`   | `GH_TOKEN`, `GITHUB_TOKEN` | `gh auth login`  | › GitHub's machines says what it needs                                                 |
| `instabox` | `CI_INSTABOX_KEY`          | `instabox login` | Instabox's dashboard › API keys                                                        |
| `boat`     | `CI_BOAT_KEY`              | `boat login`     | `boat api-key create NAME` (sandboxes: make, run, files, extend, delete, list, limits) |

- **A key that is set comes first**; with none, the CLI's own sign-in is used, as on one's own computer. A blank one
  isn't set. `config.json` names another variable: `{"keys": {"boat": "MY_BOAT_KEY"}}`. Its value is a variable's
  name (capitals, digits and `_`), never the key itself, which a config file would keep in the open: one that looks
  like a key is refused, without repeating it.
- **The key is the agent's**: it reads it as it starts. An agent under a service manager of the user's own has the
  variables that one gives it. One the CLI starts on demand is given only a short list of
  its caller's variables (not the secrets a hook was given), and the keys' variables by name; one its service starts has
  none, so a Mac signs the CLIs in instead, and on Linux the user may give the service a file of them. A key set in a shell after the agent started reaches it with `towerline
  agent restart`; the CLI says so when it sees a key the agent lacks.
- **Instabox's** goes to its CLI in its own variable (`INSTABOX_API_KEY`). **Boat's** goes over stdin to `boat login
  --key-stdin` (boat reads none from the environment), run in a home of the agent process's own (`boat/<pid>` in
  Towerline's folder, the user's alone), so the user's own sign-in, the agent's, and that of an agent starting beside
  it (which leaves, finding it) never mix. The agent that serves deletes every other one (of agents gone, of a key no
  longer given, of `boat` no longer turned on); its own goes when it stops.
- **A key is never anyone else's**: no job is given one (a job's environment loses every key's variable, the
  defaults' too), and what a CLI says never repeats one. A key refused is told by its variable's name.

What a user is told, so that a target that can't run jobs is never a surprise:

- **`towerline agent status`** lists each cloud target: `ready`, with its key or its CLI's own sign-in and how many it
  runs at once, or `can't run jobs now` and why, with what to do. Then those this machine didn't turn on.
- **A run** whose job lists a target that can't run jobs now, while another takes it, says a warning once (`` `boat`
  is passed over: … ``), and so does `towerline jobs` beside the job. A job only that target can take is refused,
  saying why.
- **Why**, in the same words everywhere: its CLI isn't installed (and where to get it); it isn't signed in (the
  variable to set, or the command to run); the provider refused the key in its variable (mistyped, revoked or
  expired); or what the CLI said when it couldn't be asked.

### Pull requests (TOW-10)

A push by an outside contributor never goes through a hook with Towerline. A project that wants their pull requests
checked uncomments `pull_request` in its dispatcher (never `pull_request_target`: the pull request's code would run
with the repository's token and secrets). GitHub then starts the dispatcher for each pull request, and Towerline,
on GitHub's machines, runs the jobs of `.towerline/workflows` that have `github` in their targets. No hosted service.

- **No double runs**: by default it acts only on pull requests from forks and bots (Dependabot), since the team's
  own pushes start their jobs through the hook. `pull_requests: all` in towerline.yml runs every one.
- **Outside code never runs on someone's own machine**: GitHub's hosted machines only (`ubuntu-latest`,
  `macos-latest`), and no cloud target there (`TOWERLINE_TARGETS=`): a job's code never leaves that machine.
- **A job without `github` in its targets is said as not run**, never as passed: in the run's summary and as a
  warning on the pull request. So is a job that needs one, a one-command job (`run:`), one that can't run here
  (services, containers), and a matrix's Windows entries.
- **How it runs**: a first job (`towerline pull-request plan`) says which jobs run, on which machines, with which
  tools. Each matrix entry goes to a machine of its system (its `runs-on`: Linux when it names none) whose tools agree
  with its own: a matrix of node 20 and 22 gets a machine for each (`linux`, `linux-2`), never one version for both.
  Then each machine (`towerline pull-request run --cell linux-2`) installs its tools and runs its entries through a
  queue of its own, as `towerline run --set` does: each after the jobs it needs, their outputs handed on, `if:` and
  fail-fast as here, one at a time (they share its checkout, and each takes the machine whole, whatever its weight). The machine is `github` to
  them (`TOWERLINE_TARGET`, and their settings there), and they see the pull request's event (`github.event_name`,
  `github.event`, `head_ref`, `base_ref`). The jobs they need run on it too, first, whatever their `runs-on`: a job
  needed on two machines runs on both. It exits with the first failure's code.
- **The checks** are the dispatcher's own: `pull request` (the plan) and one per machine, which GitHub names with its
  cell's values (`pull request (linux, linux, ubuntu-latest, 24)`: the job's names are plain, since GitHub shows a
  skipped job's name unevaluated). A pull request's token can't post statuses (a fork's is read-only), so there is
  no `towerline/<job>` status there. For the team's own pull requests, the plan runs and passes, saying its jobs
  don't run here, and the machines' checks are skipped, which a branch rule counts as passed: their pushes' statuses
  (`--report`) are their checks.
- **Which Towerline**: the repository's variable `TOWERLINE_VERSION`, else the latest release.

## What stays out of the core

- No project's names, paths, commands or rules: a project's jobs come from its own configuration file.
- No one provider assumed: GitHub, Cloudflare and the others are targets behind one interface, and the code host
  (where results are reported) is one too.
- No one platform assumed beyond what is said: the agent and the CLI run on macOS and Linux; the menu bar is macOS's,
  and only draws what the CLI says.

## The command line

| Command                                                    | Does                                                 |
| ---------------------------------------------------------- | ---------------------------------------------------- |
| `towerline run [--name N] [--weight W] [--log] -- <cmd>`   | wait for a slot, run the command, exit with its code |
| `… run [--commit C] [--branch B] [--repo U] [--pr N\|URL]` | the same, saying what it was run for                 |
| `towerline run --detach … -- <cmd>`                        | queue it for the commit and return; it runs later    |
| `towerline run --report … -- <cmd>`                        | post its status on its commit as it changes (`gh`)   |
| `towerline run --replace[=running] … -- <cmd>`             | cancel older runs of the job on its branch           |
| `towerline run --lock NAME … -- <cmd>`                     | run only when no running job holds the lock          |
| `towerline wait [--commit C] [--timeout 30m] [--json]`     | wait until a commit's jobs ended: 0 when all passed  |
| `towerline rerun <job>` / `rerun --failed [--commit C]`    | run a job again for its commit, or the failed ones   |
| `towerline history [--project P] [--since 7d] [--json]`    | the jobs that ended, newest first, and their times   |
| `towerline stats [--project P] [--since 7d] [--json]`      | each job's runs, share passed, p50, p90 and trend    |
| `towerline signals [--project P] [--since 7d] [--json]`    | the patterns that cost time, and the runs of each    |
| `towerline run --job <workflow>/<job> …`                   | a workflow's job, after those it needs, through it   |
| `towerline run --on TARGET …`                              | on that target, this once, over the settings         |
| `towerline run --set NAME …`                               | the jobs of a set, at once where there is room       |
| `towerline jobs [--json]`                                  | the project's workflow jobs, and whether each runs   |
| `towerline import <workflow file>`                         | copy a workflow into `.towerline/workflows`          |
| `towerline pull-request plan [--json]`                     | on GitHub: a pull request's jobs, and where they run |
| `towerline pull-request run [--cell ID]`                   | on GitHub: run one machine's jobs of the plan        |
| `towerline ls [--json]`                                    | what runs and waits, by target                       |
| `towerline status <job>` / `logs <job>` / `cancel <job>`   | one job                                              |
| `towerline files <job> [--json]`                           | the files its steps kept, and where they are         |
| `towerline agent [install\|uninstall\|status]`             | the local agent                                      |
| `towerline config [--json]` / `config set\|unset …`        | this machine's settings, and a change to one         |
| `towerline menu [--stop]`                                  | Towerline's icon in the macOS menu bar               |
| `towerline dashboard [--no-open] [--no-start]`             | the dashboard, in the browser                        |

Results go to stdout, messages to stderr. `--json` is stable: the menu bar draws it. Its shapes carry a `schema`
number; within one, fields are only added. `docs/samples` holds examples, which the tests check the CLI still gives.

- `ls` doesn't start an agent: with none, nothing runs or waits. A waiting job is shown under the first target it
  lists, with its place in that target's line.
- A job is named by its id or the start of it, when only one id starts so.
- `logs` shows the log a target keeps: a file's contents (`--follow` until the job ends), or where it is (a URL). A
  local job keeps one when its run was asked to (`--log`); otherwise its output went only where it was going.
- `cancel` waits up to 10 s in all for a running job to stop, and says how it ended: `canceled`, or (exit 1) `lost`
  when its run went away first, or that it is still stopping.

## The dashboard

Pages of what the agent keeps, easier to read and compare than a terminal's tables: `towerline dashboard` opens them in
the browser. A web app the agent serves (decided 2026-12-14), not a Mac app: it works on Linux too, the same design can
be the cloud's later, and the menu bar stays the Mac's quick look (Open dashboard).

- **Served by the agent, when asked.** `towerline dashboard` asks the agent (`POST /v1/dashboard`, on its socket,
  starting it as `run` does), prints the address and opens it (`open`, `xdg-open`; `--no-open` only prints it). The
  agent starts it on the first ask, on a free port, and keeps it until it stops: an agent nobody opens it for listens on
  no port. With `--no-start` it starts no agent: with none, it says so (exit 1); the menu bar's Open dashboard uses it.
  An agent from before it answers 404, and the CLI says to restart it.
- **On 127.0.0.1 only, behind a key.** The key is 32 random bytes, new each time the agent starts, kept in its memory
  only, and given only on its socket (only its user can reach it). The address `towerline dashboard` prints carries it
  after `#`, which a browser never sends: the page keeps it (for that address only) and sends it in a header
  (`Authorization`), never in an address, so it isn't in a referrer, a history or a server's log, and another site's
  page can't send it. The browser is opened with a ticket instead (`#ticket=`), good once and for a minute, which the
  page trades for the key (`GET /api/key`): a command line is seen by the machine's other users while it runs, and a
  ticket read there is soon used or old. A used ticket given again means someone else had it too: the key is replaced
  then, and the pages that had it must be opened again. `towerline dashboard` never opens the browser with the key. The
  page itself, its script and style need no key; what the agent keeps does. The agent answers only requests for its own
  address (the `Host` 127.0.0.1 or localhost and its port: no other site's name that resolves here), and only reads
  (GET), but for this machine's settings and machines: it starts, ends and cancels nothing, and has no route of the socket's. A change
  (`POST /api/settings`, `POST /api/machines/…`) takes the key and this page's own `Origin`, and is never a GET a link
  could make. So the key is worth what `towerline machines` is: it can add a machine, never one that may push. Its answers allow no script but its own,
  no frame, no referrer, nothing kept.
- **Pages made by the agent.** Each page is HTML the agent makes from the same views as the CLI's `--json` (history,
  `ls`, `status`): every value escaped there (a project, a branch, a command are anyone's text), put in place by the
  page's script, which asks again every 3 s while the tab is seen: a refresh keeps the focus, what is open, text being
  selected and a filter being typed, and the header says when the agent last answered. Once it doesn't, a banner says
  since when, that the page shows what it last said, and how to open it again. The page, its script, style, icon and
  fonts are built into the binary (the fonts' licence too, at `/fonts/OFL.txt`); the agent reads its own state for the
  pages, and no file but a job's log.
- **The design is towerline.dev's** (`site/DESIGN.md`), for a tool: the queue as a line with a branch for each target
  in its colour, square boxes, round stations only. Yellow is the user's machines, and what is chosen. Red is only what failed
  or was lost. A project's colour is none of the targets'. Light and dark, as the system is; on a phone nothing scrolls
  sideways but a table of numbers. The policy allows no inline style, so a share is an SVG's, and a colour a class.
- **Tested in a browser** (TOW-84): its script is run by no other test, and one of its pages lets a machine in. A check of its
  own (`pnpm check:dashboard`, `checks/dashboard`) uses it as a person does, against agents of its own: once with the
  pointer and once with the keyboard alone. It is apart from `pnpm check`, which runs on machines without a browser, and
  one without Chrome fails it, saying that it didn't run. The browser is driven by Bun itself (`Bun.WebView`), so no
  package is added, as Playwright or Puppeteer would be. It is the Chrome that is installed, always one started for the tests, with
  a profile that goes with it. WebKit, which a Mac has without installing anything, runs all of it but the keyboard: Tab
  moves no focus there (looked at with Bun 1.5.0).
- **Runs**: what runs and waits, as a line: those that wait are its stations, in their order, with what each waits for
  and about when it starts; each target in use is a branch, its jobs with how far they are of their usual time. The
  user's machines are one (`Local`), with the slots of each, and a job on another says which (TOW-51). Then
  the jobs that ended, by push (a project's commit on a branch; runs of changes over it apart), newest first, in whole
  pushes of 200 jobs at most (said when there are more): a push says how its jobs went, and is folded unless one of them failed, was lost or was slow, a
  state or a job is asked for, or it is the only one; what the reader opens or folds stays so. They are filtered by
  project, branch, pull request and job (those four for what runs and waits too), state (or several, as a signal's link
  asks: `canceled,replaced`) and stretch (24 hours, 7 or 30 days). A branch or a job is the one of exactly that name,
  else any with the text in it. A run queued before its pull request was opened is shown with it once another run of its
  commit and branch knows it. The p50, p90 and slowest are said when the runs are one job's: over several jobs they say
  nothing.
- **A run**: its trip, with a station when it was queued, started and ended, and between them how long it waited and
  ran, in about the shares of its time (beside its usual time); its log, followed while it runs: its last 64 KB first,
  then what it adds; what it is (the fields of `status`); and what ran on its target while it waited (Towerline doesn't
  say which held it back). Only a log in the logs folder is read (`GET /v1/jobs/{id}/log` on the socket says the same).
- **The queue**: each target's slots as lanes over a stretch (1 hour to 7 days, 6 hours by default), the user's machines
  first, under one title, each with its own lanes (this one's, then the others' by name), each job that ran on as many lanes as its weight takes, a link to it, marked in red when it failed or was lost,
  coloured by project (by the order the projects kept first came in, so a project keeps its colour whatever the page
  shows; past five, a grey). With a project asked for, the others' jobs stay in grey: its jobs waited behind them. Below
  them, how many jobs waited at once, and the times (on the round times of the agent's time zone, a change of its clock
  in between included). Jobs don't say which slot they had: each is laid on the first lanes free when it started, which
  is what slots are in all but name. More ran at once than the slots now (they were more then) takes more lanes. Those
  that took no slot are on lanes beside them, said as such.
- **Performance**: each project's time, then `stats` as a table, the jobs that ran the longest in all first (runs,
  failures, total, p50, p90, slowest, median wait, CPU p95, peak memory and trend, each job leading to its runs), with a
  line of each job's run times over the stretch (the median of its passed runs in each twelfth of it). Jobs with too few
  passed runs to compare are apart.
- **Signals**: `signals` as a page: each that shows, with its jobs (each leading to its runs on the dashboard, with the
  runs it counts, by branch and time, each leading to its page, and the `towerline history` command), then those that
  didn't.
- **Machines**: `towerline machines` as a page: every machine that shares this queue, the router first. On a router it
  adds one (TOW-49): the code to run there, which only the page that asked for it has, in its memory (never kept, nor in
  an address); while the page is seen it asks every second, which keeps the wait by name open, and shows a machine that
  asks: what it calls itself, its system and address, and a field for the number it shows. The page never has that
  number before it is typed: the agent says it once it was right, with the ✓, so the yes on the new machine can be
  checked against it. Never a machine that may push: that takes a terminal. It renames and removes them in their row,
  removing once asked again. A runner's page changes nothing.
- **Settings**: `towerline config` as a page: this machine's role, the slots, the cloud targets with how each is, and
  the variable each provider's key is in (its name: a key is never shown, kept or repeated). Each part is saved on its
  own, and says under it how that went. A refresh leaves a part being changed as it is. It has no button to restart the agent: the dashboard
  is the agent's, and would go with it; it says the command.
- **Later**, with cloud targets: what they cost, by target and project, and what a job would cost there.

## The menu bar

A small Swift helper that only draws `towerline ls --json`: a count of running and waiting jobs, and a menu with each
job, its log and a cancel. What it shows and what its items do are the CLI's.

- `towerline menu` starts it (`towerline-menubar`, in `menubar/`), detached, on Towerline's folder: one per folder, a
  lock there (`menubar.lock`) keeping a second from drawing. The one with the lock says so in `menubar.json` (its pid,
  the Towerline version that started it, its program), which `towerline menu` waits for: it leaves one of its own
  version, and replaces another's (after an upgrade): the new one, started with `--replacing` and the old one's pid,
  stops it once it runs (if that pid is still a helper's), then takes the lock, so one that doesn't start leaves the
  old one drawing, and one that can't write `menubar.json` then draws all the same. `--stop` takes it
  out; its menu quits it too. Nothing starts it otherwise: not a run, not the agent, not a login item. A stray `menubar.*` file concerns
  `towerline menu` alone: the agent and runs don't look at them.
- It calls towerline as the CLI was called (Homebrew's `opt` link, which outlasts an upgrade), with the agent's
  environment. It asks `towerline ls --json` when Towerline's state changes (it watches `state.db` and its WAL), when
  its menu opens, and every 15 s; `ls` starts no agent, so with none it says so and waits.
- After an upgrade it gives way on its own: `ls --json` says the version of the Towerline that answered (`towerline`),
  whatever its schema, and when that isn't the helper's, it runs that Towerline's `towerline menu`, which replaces it
  with its own. When that fails, it goes on drawing, says so in `menubar.log` (with what to run), and doesn't try that
  version again. A helper from before 0.7.1 doesn't: `towerline menu --stop`, then `towerline menu`, once.
- The icon: a stack, and beside it how many run, then how many wait (`2·3`); a warning sign when `ls` fails or speaks
  a schema it doesn't know ("run `towerline menu` again"). VoiceOver reads it.
- The menu, by target: each job (project › name; running for how long and where, or waiting and its place in line).
  A job's log opens in a text editor (`open -t`), never by what its name says it is; a URL only when it is https.
  Cancel runs `towerline cancel`; for a running job it asks first, Don't cancel the default. Job names are shown as
  text, control characters as `?`.
- A job that ended is gone from the menu, as from `ls`: its log with it (`towerline logs <job>` still has it).
- Open dashboard runs `towerline dashboard --no-start`, while an agent runs (the menu starts none, and with
  `--no-start` neither does the command, should the agent have left since); when it fails, it says why.
- Found beside the binary (an archive), in its Homebrew keg's `libexec`, or `TOWERLINE_MENUBAR`. The release builds it
  universal (Apple silicon and Intel), signed ad hoc as the CLI is, in both macOS archives. Its test: it draws
  `docs/samples/ls*.json` and its own samples as `menubar/test/describe.txt` says (`menubar/build.sh --check`: CI on
  macOS, the pre-push hook on a Mac, the release on each archive).

## Stack

TypeScript on Bun, compiled to a standalone binary for each platform (`bun build --compile`). Bun has SQLite and a
Unix-socket HTTP server built in, so the binary has no dependencies. Released to GitHub Releases and a Homebrew tap
by a tag (`.github/workflows/release.yml`), and to npm: `towerline`, whose launcher (`npm/towerline.js`, run by node)
runs the binary of one package per platform (`@towerline/darwin-arm64`…), each an optional dependency npm installs
only where it runs, as esbuild and Biome ship theirs. The launcher keeps `towerline run`'s behaviour: the binary's
exit code, SIGTERM and SIGHUP passed on, Ctrl-C left to the terminal; the agent starts from the binary's own path,
which an upgrade keeps. Published with npm's trusted publishing once the owner has set it up (`NPM_PUBLISH`).

Homebrew runs the binary from its version's folder, which the next upgrade deletes: the agent and its launchd service
are started from Homebrew's lasting link to it (`…/opt/towerline/bin/towerline`) instead, and an agent restarts into
what that link leads to once an upgrade moved it (The local agent › Upgrades).

## Order

1. The repository (this).
2. The job and target model and the queue's state.
3. The local agent.
4. `towerline run`.
5. `towerline ls`, `status`, `logs`, `cancel`.
6. Release, the menu bar, and using it in real projects' hooks.
7. Local first (decided 2026-12-14): the history and stats of the jobs, a local dashboard the agent serves, signals,
   each job's CPU and memory, and GitHub Actions workflow files run through the queue.
8. The first cloud target.
