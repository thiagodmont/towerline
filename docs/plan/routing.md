# Where a job runs

Part of [the plan](../PLAN.md). Read it before you change `.towerline/towerline.yml`: `targets`, `runs-on`, `on:`, sets.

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
  plan's): one asked over it is said, by a run and by `towerline jobs`, not refused. `local` takes no
  settings here: this machine's room is its own (`slots` in config.json). A Towerline older than this setting refuses `targets:`.
- **Per job, not per step**: a job's steps share files and tools. To run one step elsewhere, make it a job of its own,
  with `needs`.
- **What a job may say**: `targets` (the targets it may run on, in the order it prefers them; `local` by default),
  `weight` (how much of a target it takes, 0 for a job of a moment: › Jobs that take no slot; `--weight` says it this once), `env` (over the workflow's, the job's and
  the step's: what this machine needs), `skip` (steps left out, by `id` or `name`: a step a job can't run here, such as
  an upload, without changing the workflow), `sudo` (its steps may run `sudo`, refused otherwise), `locks` (what it needs alone, as `--lock`
  names it: the defaults', its own and the run's together), `container` (› In a container), `outside` (whether GitHub's machines
  run it for outside pull requests, whatever its targets: `docs/plan/github.md` › Pull requests). `defaults:` gives `targets`, `weight`, `env`,
  `sudo`, `locks` and `outside` to every job.
- **Per target** (decided 2026-12-16, TOW-10): what is said at a job's top level applies on every target it runs on.
  `on:`, a map of target names (each one of the job's targets; under `defaults:`, one of `defaults: targets`, which
  every job not given its own runs on, `local` when it says none, or one a job lists: a block for any other target is
  an error, not a typo that silently applies nowhere; but for `local`, as `--on here` sends any job here, and for
  `github` with `outside: true`), says what applies on one only: `env`, `skip` and `locks` there add to the top level's (its
  `env` over it), and its `sudo` replaces it. `defaults:` may say `on:` too, with `env`, `sudo`, `locks` and `size`. The settings are
  resolved on the target the job runs on, as its steps start (`towerline steps`, told by `TOWERLINE_TARGET`: a run
  sets it to the target that gave it its slot, never one it inherited, and GitHub's dispatcher to `github`), and its steps see `TOWERLINE_TARGET` beside `TOWERLINE=1`, so a workflow can tell this machine
  from GitHub's (`if: env.TOWERLINE_TARGET == 'local'`). `sudo` is allowed by default on the cloud targets
  (each gives a job a fresh machine, thrown away after it) and refused by default here and on the user's other machines. `targets` and `weight` say where
  a job is queued, before its target is known: they stay at the top level. `locks` may go under `on:` too (› Locks), and `size`, for a cloud whose machines have one to choose, only there
  (`docs/plan/targets.md` › A cloud's settings): both are the queue's to know, before the job starts.
- **A job goes to those of its targets that can run it** (TOW-93). What keeps a workflow's job from running (a secret, an
  action Towerline doesn't know, services) is read with its settings for each of its targets, since `on:` may leave the
  step out on some only. A target that can't run it is passed over, and the run says why; with none that can, the run
  is refused before anything is queued. In the slot of the job that started its run a job runs here, so only this
  machine's reasons count.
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
- **`labels` says what the user's machine that runs it must have** (Chrome, a sign-in), by words their user gives those
  machines (`docs/plan/labels.md`): never which machine.
- **Credentials and limits** of a provider are the machine's (`config.json`), never in the repository. A cloud target
  needs a pushed commit: only a local job can run on the working tree.
- **The choice doesn't assume it runs on this machine**: the same program is to run later as a cloud router with no
  local slots, where a computer is one more target, connected or not. Choosing a target takes the job, the settings
  and what each target says of its room, and nothing else (`schedule`, tested with no local target).
- **A workflow job may go to any target the agent has**; a command runs only here, where its run is (`towerline run -- …`,
  and a `run:` job of towerline.yml), but for a `run:` job that says `runs-on` or its own `labels`, which the user's other machines run too
  (› Your machines). A provider's machines take workflow jobs only. A target the agent doesn't have is refused by name
  before the job is queued (`towerline jobs` says so, and `--on here` runs it here once).
