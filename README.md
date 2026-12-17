# Towerline

One queue for every project's CI jobs. Towerline runs each job on this machine or on a cloud provider, reports the
result to the pull request, and shows what is running and waiting from the command line and the menu bar.

> **Status: early.** The local queue works: heavy jobs from many projects (test suites, browser tests) take turns on
> one machine instead of slowing each other down until they fail. The first cloud target, GitHub's machines, is in
> the works; other providers come next.

## Install

```sh
brew install thiagodmont/tap/towerline
```

Or download a binary for macOS or Linux (arm64, x64) from the [Releases](https://github.com/thiagodmont/towerline/releases):
it needs nothing else to run. The macOS ones are signed ad hoc, not notarized: one downloaded with a browser is
quarantined, and macOS won't open it until you clear that (`xattr -d com.apple.quarantine towerline`, or Open Anyway
in System Settings › Privacy & Security). Homebrew and `curl` don't quarantine it.

## Use

```sh
towerline run -- pnpm test     # wait for a slot, run the command here, exit with its code
towerline run --log -- pnpm test  # the same, and keep its output (not a terminal's): towerline logs <job>
towerline run --branch fix/login --pr 12 -- pnpm test  # say what it runs for (git and gh say it otherwise)
towerline run --detach -- pnpm test  # queue it for HEAD and return: it runs in the background, in a checkout of HEAD
towerline run --detach --report --name test -- pnpm test  # the same, its status on the commit and its pull request (gh)
towerline run --replace -- pnpm test  # cancel this job's older run on this branch that still waits
towerline run --lock web:db -- pnpm test:db  # run only while no other job holds the lock web:db
towerline run --job ci/test    # a job of .towerline/workflows/ci.yml (GitHub Actions' syntax), and those it needs
towerline run --detach --job ci/test  # the same for HEAD, in the background, in a checkout of HEAD
towerline run --set pre-push   # the jobs of a set in .towerline/towerline.yml, each in turn
towerline run --detach --set pre-push  # the same for HEAD, in the background
towerline jobs                 # the project's jobs, where each may run, and whether it runs here
towerline import .github/workflows/ci.yml  # copy it into .towerline/workflows, and list what can't run here
towerline ls                   # what runs and waits
towerline history              # the jobs that ended, newest first: their wait and run time, their CPU and memory
towerline stats                # each job's runs, share passed, p50, p90, CPU, memory and trend over 7 days (--since 30d)
towerline signals              # what cost time: waiting for a slot or a lock, flaky runs, a commit run again (7 days)
towerline cancel <job>         # stop a job, waiting or running
towerline menu                 # what runs and waits, in the menu bar (macOS 13 or later)
towerline dashboard            # runs, a run's log, the queue, performance, signals, in the browser (served by the agent on 127.0.0.1)
towerline agent install        # keep the agent running as a launchd service (macOS); it starts on demand otherwise
towerline agent restart        # restart it once its jobs end (after editing config.json)
```

After an upgrade the agent restarts into the new version on its own, once nothing runs or waits.

Put `towerline run --` in front of a git hook's or an agent's heavy commands, and they take turns.

### Workflow jobs

A project's jobs can be the jobs of its workflows in `.towerline/workflows`, written as GitHub Actions workflows
(`towerline import .github/workflows/ci.yml` copies one there; for one from `.github/workflows`, remove the original
once its jobs run here: GitHub never starts the ones in `.towerline`, but goes on starting its own). `towerline run --job ci/test` runs
`test` of `ci.yml`, after the jobs it `needs`, each matrix entry a job of the queue that waits for a slot, then runs
its steps here, in the repository's root, with `${{ }}` read by GitHub's own evaluator, `GITHUB_ENV`, `GITHUB_OUTPUT`,
`GITHUB_PATH` and `GITHUB_STEP_SUMMARY`, `needs` and its outputs, and `if:`. It runs on this machine, never in a
container: `actions/checkout`, the caches and artifacts are skipped, the known setup actions (`actions/setup-node`,
`pnpm/action-setup`, `actions/setup-python`, …) use the installed tool (and say when its version isn't the one asked
for), and a job with services, a container, a reusable workflow, another action or a secret doesn't run, saying which;
a step that runs `sudo` fails, unless the settings allow it (`sudo: true`, below). A step sees `TOWERLINE=1`: `if: ${{ !env.TOWERLINE }}` leaves it out here. It sees `TOWERLINE_TARGET` too, the
target that runs it (`local`). Map an action
of your own in `.towerline/towerline.yml`:

```yaml
actions:
  acme/setup-thing: tool thing # use the installed `thing`
  acme/notify: skip
```

The same file says where each job may run and how (`towerline jobs` shows each job's targets, weight and locks):

```yaml
defaults: { targets: [local] } # every job's, under its own
jobs:
  ci/test: { weight: 2 } # takes two slots
  ci/e2e: # its env here, and a step it can't run here left out (by id or name)
    env: { DATABASE_URL: postgres://localhost/e2e }
    skip: [upload-report]
  ci/system: { sudo: true } # its steps may run sudo
  ci/database: { locks: ["web:db", "port:5432"] } # what it needs alone, as --lock says (› Slots and locks)
  ci/build:
    targets: [github, local] # GitHub first, then here
    on: # what applies on one target only, over the above: here, and on GitHub's machines
      local: { skip: [install-tools], env: { CACHE_DIR: /tmp/cache } }
      github: { env: { CACHE_DIR: /home/runner/cache } }
  checks/lint: { run: pnpm lint } # a job of one command, with no workflow
sets:
  pre-push: [ci/test, checks/lint] # towerline run --set pre-push: each in turn, the rest after a failure
targets: # per cloud target: at most this many of the project's jobs at once there (on each machine)
  instabox: { max_jobs: 5 } # no more than the target runs itself: a run says so, and goes on
```

A job's `targets` are where the queue may give it a slot, the first with room; its `weight` is how many slots it takes,
so it needs a machine with that many (`{"slots": 2}`). The targets are `local` (this machine) and `github` (GitHub's
machines: a workflow job of a pushed commit, run by the repository's copy of Towerline's
[`.github/workflows/towerline.yml`](.github/workflows/towerline.yml) with the agent's `gh` login, or `GH_TOKEN` or
`GITHUB_TOKEN` in its environment; `TOWERLINE_TARGETS=` in the agent's environment leaves it out). With `pull_request`
on there (Towerline's own copy has it on; comment it out in yours to leave it off), GitHub starts it for every pull
request, and it runs the `github` jobs that can run there for those from forks and bots (every one with
`pull_requests: all`)
([docs/PLAN.md › Pull requests](docs/PLAN.md#pull-requests-tow-10)). A machine can have `instabox` too
([Instabox](https://instabox.sh)'s Linux boxes, one per job, deleted when it ends: a workflow job of a pushed commit,
run with the `instabox` CLI's sign-in, the box given none of your credentials) with `{"targets": ["github",
"instabox"]}` in `config.json` ([docs/PLAN.md › Instabox's boxes](docs/PLAN.md#instaboxs-boxes-instabox-tow-27)),
and `boat` the same way ([Boat](https://boat.dev)'s Linux boxes, with the `boat` CLI's sign-in:
[docs/PLAN.md › Boat's boxes](docs/PLAN.md#boats-boxes-boat-tow-34)). On a machine with no browser, an API key in
`CI_INSTABOX_KEY` or `CI_BOAT_KEY` stands for the sign-in (`"keys"` in `config.json` names other variables), and
`towerline agent status` says whether each target is ready, and if not, why and what to do
([docs/PLAN.md › Providers' keys](docs/PLAN.md#providers-keys-and-what-a-machine-says-of-its-targets-tow-40)).
`towerline run --on local --job ci/x` runs a job here once whatever targets its settings say (its weight still has to
fit). A name in `jobs:` that names no job and has no `run:`, or a step to skip that isn't there, is an error. A set
exits with its first failure's code; a job of it canceled, or leaving the queue, stops it there.

### Watched branches

A merge happens on the code host, where no hook sees it. `watch:` has the agent check a branch and run a set when its
head is a new commit that no job here ran (TOW-38):

```yaml
watch:
  main: pre-push # what GitHub's push CI did for main
```

It asks `origin` for the branch's head every 2 minutes (`git ls-remote`, with your git's access), fetches a new one by
its id and runs the set for it as the pre-push hook would (`--detach --report --replace`): the newest head only, and an
older one's jobs still waiting are replaced (those running go on). The first head it sees is kept, not run. It watches the repositories its background runs have checkouts of, while the agent runs
([docs/PLAN.md › Watched branches](docs/PLAN.md#watched-branches)).

### Slots and locks

How many jobs run at once is this machine's: `{"slots": 2}` in `config.json`, in Towerline's folder, then `towerline
agent restart`. Jobs that can't run side by side, because they use one port or one database, name it with `--lock`
(more than once for several), and take turns on it while other jobs use the free slots. A lock's name is the
machine's (its agent's), whatever the project: put the project in it for a project's own database (`web:db`), and the port for a
port (`port:8787`). `towerline ls` says which lock a waiting job waits for, and which job holds it, or reserved it before.

Whether to give the machine another slot: `towerline run` reads its command's processes every 2 s, and `history` shows
each run's CPU (its p95, as a share of the machine, for a run of 6 s or more) and peak memory, and how busy the machine
was while it waited (for a wait of 1 s or more); `stats` shows each job's median CPU p95 and highest peak, of the runs
measured. Jobs that wait for a slot on a busy machine need no more
slots; jobs that wait for a slot on an idle one may. A job that waits for a lock waits however many slots there are.
`towerline signals` sums those waits up, by job, and says how busy the machine was while they waited for a slot.

### Signals

`towerline signals` looks over the jobs that ended (7 days by default, `--since 30d`) for what cost time: waiting for a
slot, waiting for a lock, flaky runs (failed on a commit the job also passed on), the same commit passing again, and
runs canceled after half their usual time or more. A signal shows once it covers 10 minutes and 1% of the time run; each
row gives the `towerline history` command that lists its runs. A run in a working tree with changes to tracked files
is marked `dirty`, and counts for neither commit signal: it ran more than its commit.

### Push first, check after

A pre-push hook that waits for its checks holds the push for as long as they take. With `--detach` the push goes at
once: each check runs when it has a slot (it may start while the push is still going), in a checkout of the commit
pushed, and reports on its pull request as `towerline/<name>`, beside CI's checks. The hook reads the commits being
pushed from its input, and where they go from its second argument:

```sh
#!/bin/sh
# .githooks/pre-push (chmod +x it, and git config core.hooksPath .githooks)
while read -r _local_ref local_sha remote_ref _remote_sha; do
  case "$remote_ref" in refs/heads/*) ;; *) continue ;; esac # branches only, not tags
  case "$local_sha" in *[!0]*) ;; *) continue ;; esac        # a deleted branch (all zeros) has nothing to check
  for check in lint test; do
    # A check that can't be queued stops the push, saying why. It runs in a checkout of its own (a git worktree,
    # without your node_modules), so it installs there first.
    towerline run --detach --report --replace --name "$check" --repo "$2" \
      --commit "$local_sha" --branch "${remote_ref#refs/heads/}" \
      -- sh -c 'pnpm install --frozen-lockfile --prefer-offline >/dev/null && exec pnpm "$1"' sh "$check" \
      >/dev/null || exit 1
  done
done
```

`--replace` cancels the checks of an older push of the branch still waiting. To keep a hook that blocks the push
until its checks pass, leave out `--detach`: `towerline run --report --name test -- pnpm test` waits, and still
reports.

## Why

Running CI on your own machine before a push is fast and free, until several projects (or several coding agents) do
it at once. Their test suites compete for the same cores, time out and fail. And when a CI provider's minutes run out,
CI stops. Towerline gives every job one queue and a list of places it may run, in order: this machine first, a cloud
provider when it's busy or when another provider is out of minutes.

## Plan

[docs/PLAN.md](docs/PLAN.md) describes the design: jobs, targets, the local agent, and how cloud targets fit.

## License

[MIT](LICENSE)
