# GitHub's machines and pull requests

Part of [the plan](../PLAN.md). Read it before you change the dispatcher (`.github/workflows/towerline.yml`), or the checks of pull requests from outside.

## GitHub's machines (`github`, TOW-10)

The first cloud target. A job there is a run of the repository's **dispatcher**, `.github/workflows/towerline.yml`
(Towerline's own is the one to copy, unchanged; `dispatcher: ci.yml` in towerline.yml when a project keeps it under
another name): started by `workflow_dispatch` on the default branch for the job's commit, with its spec, its `runs-on` and its tools. It checks the commit out (with its history and the branches, as
a checkout here has), installs the agent's Towerline release
(its checksums checked) and the tools with GitHub's actions, runs `towerline steps`, and ends its log with the result
line. GitHub's own minutes and limits apply; its secrets don't (Towerline gives a job's steps no secrets, as here).

- **The tools are set up before the steps, one of each** (TOW-92): the versions, or the files that say them, that the
  job's setup steps ask for (`toolsOf`), with what Rust's add to a toolchain: its targets and components, those of all the
  steps that ask for the same one. Two steps that ask for different versions of a tool get the last's, and the other says
  in the log that it isn't the one it asked for. On a box each step installs its own (`docs/plan/boxes.md` › The tools of
  a box); the dispatcher could do the same one day, and keeps to the tools' own actions until something needs more.
- **A project's copy may be older than its Towerline**: the dispatch sends the same inputs always (GitHub refuses one that
  a copy doesn't have), and what is new goes inside `tools` or `spec`, where a copy that doesn't read it ignores it.
- **The agent has it** unless `TOWERLINE_TARGETS` says otherwise (a comma-separated list; `TOWERLINE_TARGETS=` for
  none). A job goes there only when its settings list `github` (or `--on github`).
- **Credentials are the agent's machine's**, never the repository's: a token in the agent's environment (`GH_TOKEN`
  or `GITHUB_TOKEN`, sent over HTTPS, for a router with no `gh`), else `gh`'s login. It needs to read the repository
  and run its Actions (a fine-grained token: Actions read and write, Contents read). `--report` posts statuses the same
  way (`src/githubapi.ts`), with Commit statuses write.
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
  runs there it links to the run's page. It is posted with the same token or login, which needs commit statuses' write
  as well. A dispatched run is GitHub's own check on the default branch's commit, not the
  job's, so it isn't the one shown. A status was chosen over a check run (the Checks API): the dispatcher's workflow
  token could post a check run, but only for the jobs that run on GitHub, while a status says every target's the same
  way, from the agent.

## Pull requests (TOW-10)

A push by an outside contributor never goes through a hook with Towerline. A project that wants their pull requests
checked uncomments `pull_request` in its dispatcher (never `pull_request_target`: the pull request's code would run
with the repository's token and secrets). GitHub then starts the dispatcher for each pull request, and Towerline,
on GitHub's machines, runs the jobs of `.towerline/workflows` it may (below: which jobs). No hosted service.

- **No double runs**: by default it acts only on pull requests from forks and bots (Dependabot), since the team's
  own pushes start their jobs through the hook. `pull_requests: all` in towerline.yml runs every one.
- **Outside code never runs on someone's own machine**: GitHub's hosted machines only (`ubuntu-latest`,
  `macos-latest`), and no cloud target there (`TOWERLINE_TARGETS=`): a job's code never leaves that machine.
- **Which jobs** (TOW-36): those with `github` in their targets, unless `outside:` says otherwise, on a job or for all
  (`defaults:`). `outside: true` runs one for outside pull requests whatever its targets: a project whose jobs stay on
  its own machines has them checked on GitHub's. Adding `github` to the targets isn't the same: the project's own pushes
  would go there too whenever its machines are full, and spend minutes. `outside: false` leaves one out. It is yes or
  no, not a list of targets: GitHub's machines are the only place outside code may go (docs/plan/outside.md says what another would take).
  - It changes nothing of the project's own runs: neither where `towerline run` sends a job, nor what its own pull
    requests run with `pull_requests: all`, which go by the targets alone.
  - A one-command job (`run:`) can't say it, and `defaults:` doesn't give it to one: it names no tools to set up, so
    GitHub's machine wouldn't have them.
  - What keeps a job from running is read as its settings are on GitHub's machines (a step left out by `on: github`, or here
    only by `on: local`), and `towerline jobs` says the same as the plan: whether outside pull requests run it, and why not.
  - It is no lock: GitHub gives the run the pull request's own towerline.yml, which its author may have changed. What
    keeps the project safe is that machine, thrown away after, and a token that can only read.
- **A job that isn't run there is said as not run**, never as passed: in the run's summary and as a warning on the pull
  request. So is a job that needs one, a one-command job, one that can't run here (services, containers), and a
  matrix's Windows entries.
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
- **What the team's own pull requests cost** (TOW-74): the plan is a job, and GitHub bills a private repository a minute for
  each, however short: about 1,200 a month at 40 pushes a day, to hear that nothing runs there. Only the workflow itself can
  spare them, before a machine starts, and it can't read towerline.yml. So the repository's variable
  `TOWERLINE_PULL_REQUESTS`, set to `outside`, has GitHub skip the plan for them (`if:`), and what needs it; a skipped job
  costs nothing. It isn't the default: `pull_requests: all` needs the plan, and a public repository pays nothing. With both
  set, the variable wins.
- **Which Towerline**: the repository's variable `TOWERLINE_VERSION`, else the latest release.
