# The agent, routers and runners

Part of [the plan](../PLAN.md). Read it before you change the agent's process, its API, launchd or systemd, upgrades, or what a router and a runner each do.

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
  connected to the agent before it). When it stops, it does the same for the runs still connected to it. Not for the jobs
  that a provider runs: those go on, and the next agent follows them (docs/plan/targets.md › Cloud targets).
- **On a copy of the folder, it ends them there alone** (TOW-97). The agent it is from may run still: a trial on a copy of
  the real history posted `lost` on a commit whose jobs were running, and canceled its run on GitHub (2026-12-26). So
  what hadn't ended there is never posted from the copy, nor stopped on the target that runs it, and the log says so
  once. Two things tell a copy. `state.db` keeps its own inode: a crash, a restart and a move within a disk keep it, and a
  folder copied has another. And each start and stop writes a new random mark in it and in `state.mark` beside it: a
  backup of the state alone, put back over it, has the same inode and an older mark. The file beside it has the mark
  before too until the state has the new one, so an agent that ends between the two is no copy. A move to another disk
  counts as one, which costs those jobs' last statuses. What isn't seen: a whole folder written over the one it was
  copied from, or put back once that one was deleted, when its files get the same inodes (ext4 gives them again); a
  backup of the state made since the last start of an agent that crashed; a whole disk or virtual machine put back as it
  was; and a copy made before 0.30.0.
  On the same machine, what the folder holds of the jobs that run is the original's too. A container's record has the
  inode of its own folder, and an image's mark that of the folder it is in: a copy's record is deleted without its
  container, and a copy's mark deletes no image. A checkout copied is made again: git has one `HEAD` for it and for the
  one it was copied from.
- One agent per folder: it holds an exclusive lock on `agent.lock` while it runs, which the system frees when its
  process ends. A second agent finds it held and leaves, without failing (so its service doesn't restart it): after a
  quarter of a second, as of two that start at the same moment each may find the other taking it.
- **It leaves once its folder is gone** (TOW-98): nothing can reach it there any more, and it ran on for ever. It looks
  every 30 seconds whether `agent.lock` is the file it holds, and stops when it wasn't twice in a row: the folder was
  deleted or moved. What is at its path by then may be another agent's, whose socket, pid and mark it leaves there. With a
  folder that was deleted it can't stop what runs on a cloud target, which that target's own limits end.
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
  no other target to take it, are refused, saying the job: it would never start. A cloud's settings count at once too
  (`docs/plan/targets.md` › A cloud's settings). The variables that keys are in are read as the agent starts, so a change to
  them, or to the file by hand, needs `towerline agent restart`, which is said. The agent leaves its providers' keys out of the environment of the runs it starts, by the names it started with: the file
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
  `towerline agent status` says when the agent is leaving, and when it is another version than the CLI. A runner can
  replace its program itself, with its router's version (Your machines › A runner that upgrades itself).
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

| Request                      | Does                                                                                              |
| ---------------------------- | ------------------------------------------------------------------------------------------------- |
| `GET /v1/agent`              | the agent: API version, Towerline version, pid, slots, how many jobs run and wait                 |
| `POST /v1/agent/stop`        | leave once its jobs end, taking no new one; `{"restart": true}` to be started again               |
| `GET /v1/jobs`               | every job, in the order they came; `?state=queued,running` for those in some states only          |
|                              | (`usual=1`: each job's usual time, by id; `recent=N`: the last N jobs that ended, newest first)   |
|                              | (`coming=1`: the jobs that runs connected now are still to queue)                                 |
|                              | (`waits=1`: the queued jobs that wait for a lock, by id: which, whose, and on which target;       |
|                              | `full`: those whose targets refuse to start one, with what each said)                             |
| `POST /v1/coming`            | say a run, and the jobs it is still to queue, held by its connection (› Jobs to come)             |
|                              | (`how`: what finishes it once its process is gone; `goesOn`: it goes on with the run `id`; 409    |
|                              | when another process does)                                                                        |
| `POST /v1/coming/{id}`       | these are its jobs to come now; `over` when it ends by itself                                     |
| `GET /v1/runs/{id}`          | a run that isn't over, its jobs and what they gave (› A run whose process is gone)                |
| `GET /v1/commits/{sha}`      | a commit's jobs and runs: whether each goes on, and what it has left (› Waiting for a commit)     |
| `GET /v1/jobs/{id}`          | one job, and `ran`: the id that this machine ran it under for its standby, whose files are here   |
| `POST /v1/jobs`              | queue a job and hold it: its events stream, one JSON object a line; `keepLog` for a log           |
|                              | (optional: `commit`, `branch`, `repo`, `pr` as `{"number": 12, "url": "…"}`, `url` may be null)   |
|                              | (optional: `locks`, a list of names: it runs only when no running job holds one)                  |
|                              | (optional: `locksOn`, such lists by target, for that target only: `{"local": ["db"]}`)            |
|                              | (optional: `dirty`, true when its working tree has changes to tracked files; `run`, its run)      |
| `POST /v1/jobs/{id}/end`     | `{"exitCode": 0, "token": "…"}` (`null` for a signal): passed or failed; its stream ends          |
| `POST /v1/jobs/{id}/cancel`  | cancel it: a queued job at once, a running one through its run (below)                            |
| `POST /v1/jobs/{id}/take`    | `{"token": "…"}`: its run takes back a job of an agent before this one, as a stream like `POST`   |
|                              | `/v1/jobs`': only one that a target ran (409 for any other); `keepLog` as it was queued with      |
| `GET /v1/history?since=<ms>` | the jobs that ended at or after `since`, and those that run or wait now                           |
| `GET /v1/jobs/{id}/log`      | its log's end, or from byte `?from=N`; headers `x-log-from`, `x-log-next`, `x-log-done`           |
| `GET /v1/pushed`             | what was pushed from here to its router, or why that can't be asked; `null` if it may not push    |
|                              | (`?commit=<sha>`: its jobs and runs of that commit, for `wait`)                                   |
| `GET /v1/pushed/{id}`        | one of those jobs, asked of the router; `/log?from=N` and `POST …/cancel` as for a job here       |
| `POST /v1/config`            | change this machine's settings: `{"slots": 3, "keys": {"boat": null}}`, null for the default      |
| `GET /v1/router`             | whose the pushes of its watched branches are, and how its standby is (`RouterView`, src/beats.ts) |
|                              | (`POST`: the same, once its starter was asked now)                                                |
| `POST /v1/dashboard`         | start the dashboard (once); its address with its key (`url`), and with a new ticket (`open`)      |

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
can end the job, nor take it back from the next agent (the queue keeps its hash). A job is ended this way by its own run only; canceling one is another request (`towerline cancel`).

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
  `--on here` is that one alone, and `machine` the others alone. For a push a runner hands to its router, and for a run no one
  asked for (a watched branch), "here" is the router. The cloud is what makes a machine for a job: GitHub, Instabox, Boat, Celesto.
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
