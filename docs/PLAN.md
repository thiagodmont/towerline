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
   └──────────────────────────────> canceled | failed
```

`lost` is a running job whose owner went away without saying how it ended (a crash, a restart): its slots are free
again. A job a target couldn't start goes `running` then `failed` at once, saying why: whether anything ran there is
unknown, so it is never asked again. Only one that its target refused, which surely ran nothing, is `queued` again
(› A start that is refused). One goes from `queued` to `failed`, never `running`: a job that no machine of the user's has
the labels for (› Where it goes).

## The parts

How each part of Towerline works, and why. Read the one you change, and update it in the same pull request. `› Locks`,
here, in the code or on a card, is the section of that name: this list says which file has it.

- [agent](plan/agent.md): before you change the agent's process, its API, launchd or systemd, upgrades, or what a router
  and a runner each do.
  › The local agent · › The agent's API, v1 · › Router and runner · › `slots: 0` · › Where it is said and set · › What
  comes when
- [running](plan/running.md): before you change how a command or a job runs here, its log and its limits, what is
  measured of it, or the signals.
  › Local jobs run where they were asked for · › CPU and memory · › Signals
- [queue](plan/queue.md): before you change locks, jobs of weight 0, or what is said of the jobs a run is still to
  queue.
  › Locks · › Jobs that take no slot · › Jobs to come
- [pushes](plan/pushes.md): before you change `--detach`, the checkouts, the statuses on a commit, `--replace`, or
  `watch:`.
  › Push first, check after · › Replacing outdated runs · › Watched branches
- [commits](plan/commits.md): before you change `towerline wait`, `towerline rerun`, `history` or `stats`.
  › Waiting for a commit · › A run whose process is gone · › Running a job again · › History and stats
- [workflows](plan/workflows.md): before you change the workflows of `.towerline/workflows`, their steps and actions, or
  the files a job keeps.
  › Workflow jobs · › The files a job keeps
- [routing](plan/routing.md): before you change `.towerline/towerline.yml`: `targets`, `runs-on`, `on:`, sets.
  › Routing
- [labels](plan/labels.md): before you change `labels:`, or `towerline machines label`.
  › Labels · › A machine's labels · › A job's labels · › Where it goes · › `here` in the settings · › Labels, in order
- [targets](plan/targets.md): before you change what every target shares, a start that is refused, or the providers'
  keys.
  › Cloud targets · › A start that is refused · › Providers' keys, and what a machine says of its targets ·
  › Keys saved here · › A cloud's settings · › What a user is told
- [github](plan/github.md): before you change the dispatcher (`.github/workflows/towerline.yml`), or the checks of pull
  requests from outside.
  › GitHub's machines · › Pull requests
- [outside](plan/outside.md): a design that isn't built: read it before code from outside runs anywhere but on GitHub's machines.
  › What a cloud must promise · › Where one may run · › Whose settings · › Who may start one · › How it hears · › How it runs ·
  › What would be left · › Why it waits
- [boxes](plan/boxes.md): before you change a provider of boxes, or the tools installed there.
  › Instabox's boxes · › Boat's boxes · › Celesto's computers · › The tools of a box
- [containers](plan/containers.md): before you change `--container`, or the engines that run one.
  › In a container
- [machines](plan/machines.md): before you change how a router gives jobs to its runners, or a push from one.
  › Your machines · › A job there · › While it runs · › The machines, in one list · › Their names ·
  › Running without anyone there · › A runner that upgrades itself · › A push from a runner ·
  › The jobs pushed from a runner · › One run on one machine · › In what order
- [limits](plan/limits.md): before you change what a machine may be given.
  › Limiting a machine to some projects · › Paused, and how much at most
- [joining](plan/joining.md): before you change how a machine joins its router and finds it again, or anything that a
  machine without a key can reach.
  › Connecting them · › Finding the router again · › Joining by name · › What protects it
- [standby](plan/standby.md): before you change `towerline router`, or what an agent does with the jobs from before it
  started.
  › The standby · › Three parts · › One holder at a time · › What the two say · › What it runs ·
  › What is kept, and where · › A restart · › The standby, in order
- [hand-over](plan/hand-over.md): before you change how a router lends its pushes to its standby while it is there.
  › Handed over by hand · › Who says what · › While it is lent · › Taken back
- [cloud-router](plan/cloud-router.md): before you change how a standby routes for good, with this computer as one of its machines.
  › One mechanism · › How the computer asks · › What differs from the computer's own queue · › Seen from the computer ·
  › What it did comes back · › What whoever has the Cloudflare account could do · › In order
- [machine-host](plan/machine-host.md): before you change how another machine of the user's hosts the standby.
  › One mechanism, another host · › What the machine that hosts it has · › How it is asked for · › In order
- [protection](plan/protection.md): before you change what a router believes of its standby (`src/takeback.ts`, `src/beats.ts`), or
  what that one is given.
  › What it has, and what it takes · › What comes back · › What is believed
- [standby-machines](plan/standby-machines.md): before you change what a machine other than the router runs for a standby
  (`src/ownjob.ts`, `src/standbylink.ts`, `src/standbymachines.ts`).
  › Two routers for a machine · › What the machine checks · › What is left to whoever has the standby ·
  › What a machine needs for it · › Who is there · › As its router is back · › The machines, in order
- [cloudflare](plan/cloudflare.md): before you change `src/cloudflare/`, or how `towerline router` sets it up.
  › The standby on Cloudflare · › What runs there · › What the container starts from · › Setting it up ·
  › On the dashboard
- [router-page](plan/router-page.md): before you change the dashboard's Router page.
  › What it has · › Handing the pushes over · › Pausing the standby · › Choosing who routes · › The standby on Cloudflare, on its page ·
  › The standby on a machine · › A machine's row · › A cloud's row · › A cloud's key
- [interfaces](plan/interfaces.md): before you change the CLI's commands and `--json`, the dashboard's pages, or
  `menubar/`.
  › The command line · › The dashboard · › The menu bar · › The standby

## What stays out of the core

- No project's names, paths, commands or rules: a project's jobs come from its own configuration file.
- No one provider assumed: GitHub, Cloudflare and the others are targets behind one interface, and the code host
  (where results are reported) is one too.
- No one platform assumed beyond what is said: the agent and the CLI run on macOS and Linux; the menu bar is macOS's,
  and only draws what the CLI says.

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
