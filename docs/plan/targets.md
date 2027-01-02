# What the cloud targets share

Part of [the plan](../PLAN.md). Read it before you change what every target shares, a start that is refused, or the providers' keys.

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

The cloud targets Towerline has are one table, by name (`src/targets.ts`): the agent makes one of each
from it, on or off (› A cloud's settings), and `towerline jobs` reads their systems there, so a new provider is one more row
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
- **The agent follows it**: it asks the target how its jobs are doing every 10 seconds while there are some, 16 of them at a time, and
  when one ended keeps its log (`towerline logs`), then its end, and tells its run, which shows the log and hands its
  outputs on to the jobs that need it. A target that can't answer is said once, and asked again: for a day's worth of asks, or
  ten minutes' once the job was canceled, and then the job is lost. So is one whose place can't be taken away.
- **Canceling it stops it there** (`towerline cancel`, `--replace`), and it ends `canceled` once the target says it
  stopped. **A run that leaves** (Ctrl-C) does the same: the job holds its room and locks until the target says so.
- **An agent that stops, or crashes, leaves such jobs running** (TOW-102), and the next one follows them on: where a job runs
  is in the queue (`remote`), and asking after it is all that following is. Until 0.31.0 it stopped them there and ended
  them `lost`, though they went on well.
  - **Its run takes it back**: a run whose agent went away waits for the next one, and asks it for the job by the token it was
    given (`POST /v1/jobs/{id}/take`). It hears the job's end even when that came meanwhile, with what the job gave, which
    the queue keeps (1 MB at most). So a set goes on with the jobs that need it. A job that waited for a machine there is
    asked for too, and never queued twice.
  - **With no run there**, a background job goes on to its end, and its status is posted. One that a terminal waited for is
    stopped after 15 seconds, as when its run leaves.
  - **`lost`, as before**: a job whose place isn't known (it was starting: it may run there), one asked to stop that hadn't
    (only that agent knew), and one on another machine of the user's, which stops it when its router doesn't know it any
    more. What a target holds for these (a box) it lets go of (`abandon`), asked again for up to 10 seconds as the agent
    stops. One it couldn't stop is said, and ends at its target's own limit.
  - **A target says that it can** (`follow`), and is told of each before it is asked anything: a provider of boxes deletes
    what it doesn't follow. A box waits 10 minutes for an agent, and stops its job then.
  - **One that ended as the agent stopped** ends as it did there, though its box was deleted: how it ended is noted first
    (docs/plan/boxes.md › Instabox's boxes).
- **Each matrix entry goes where its system is run**: a target says the systems it runs (`systems` in `GET
  /v1/agent`'s targets: `linux`, `macos`; none said, any), and an entry goes to those of its job's targets that run
  the system its `runs-on` names (labels that name none: any). This machine takes the entries it always did (those for
  its system when `runs-on` changes with the matrix, else all, `runs-on` a notice). An entry none of its targets runs
  fails, saying so: never passed for not running.

## A start that is refused (TOW-70)

A provider with no room, or with too many starts behind it, failed the job, though nothing had run and another of its
targets had room: with `targets: [instabox, boat]`, a box made by hand on the Instabox account was enough.

- **A target may say that a start surely made nothing** (`StartRefused`). Only then does the job go back in the queue, at
  its old place: its next target with room takes it, or it waits. Any other failure ends the job as before, an answer that
  was lost first of all: it may have started there, and would run twice.
- **By what the provider says, never by an exit code.** `instabox create` exits 75 for `no_capacity`, and for a server
  that failed halfway too. The codes that count:

  | Provider | Ends by itself                                                                                        | Doesn't                                                                                      |
  | -------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
  | Instabox | `no_capacity`, `rate_limited`, `concurrency_limit`, `quota_exceeded` (a plan's boxes, all there)      | `credit_exhausted`, `spend_limit_reached`, `spec_not_allowed`, `no_capacity` not `retryable` |
  | Boat     | `rate_limited`, `limit_reached`, `member_limit_reached`, `IP_RATE_LIMIT_EXCEEDED`, `no_ready_machine` | `billing_required`, `trial_compute_limit_reached`, `team_member_cap_reached`                 |

  Celesto's are by status: a 429 ends by itself, and a 402, or a 403 with `trial_micro_only` or
  `promotional_size_not_allowed`, doesn't. Of these, `trial_retained_sandbox_limit_reached` (429) was seen for real on
  2026-12-26: a job waited, and ran once there was room.

  They are the providers' documented ones. Instabox's `rate_limited` was seen for real on 2026-12-26, on Pro: of 36
  boxes asked for at once 6 were refused (exit 5, HTTP 429, `retryAfterSeconds: 60`), and a job queued then waited as
  announced and ran once. The others were not seen. Boat's `service_unavailable` ("your box could not start") doesn't
  say that there is no box, so it fails the job. And a refusal counts only once the boxes tagged with the job were
  listed and none is left.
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

## Providers' keys, and what a machine says of its targets (TOW-40)

A machine with no browser (a server, a CI runner) can't sign a provider's CLI in: it has an API key instead.

| Target     | Its key, by default        | Else                 | Make one                                                                               |
| ---------- | -------------------------- | -------------------- | -------------------------------------------------------------------------------------- |
| `github`   | `GH_TOKEN`, `GITHUB_TOKEN` | `gh auth login`      | › GitHub's machines says what it needs                                                 |
| `instabox` | `CI_INSTABOX_KEY`          | `instabox login`     | Instabox's dashboard › API keys                                                        |
| `boat`     | `CI_BOAT_KEY`              | `boat login`         | `boat api-key create NAME` (sandboxes: make, run, files, extend, delete, list, limits) |
| `celesto`  | `CI_CELESTO_KEY`           | `celesto auth login` | https://celesto.ai/api-key                                                             |

- **One saved here comes first** (`towerline keys`, below), then its variable's; with neither, the CLI's own sign-in is used, as
  on one's own computer. A blank variable isn't set. `config.json` names another variable: `{"keys": {"boat": "MY_BOAT_KEY"}}`. Its value is a variable's
  name (capitals, digits and `_`), never the key itself, which a config file would keep in the open: one that looks
  like a key is refused, without repeating it.
- **A variable's is the agent's**: it reads it as it starts. An agent under a service manager of the user's own has the
  variables that one gives it. One the CLI starts on demand is given only a short list of
  its caller's variables (not the secrets a hook was given), and the keys' variables by name; one its service starts has
  none, so there one is saved, or the CLIs are signed in, and on Linux the user may give the service a file of them. A key set in a shell after the agent started reaches it with `towerline
  agent restart`; the CLI says so when it sees a key the agent lacks.
- **Instabox's** goes to its CLI in its own variable (`INSTABOX_API_KEY`). **Boat's** goes over stdin to `boat login
  --key-stdin` (boat reads none from the environment), run in a home of the agent process's own (`boat/<pid>` in
  Towerline's folder, the user's alone), so the user's own sign-in, the agent's, and that of an agent starting beside
  it (which leaves, finding it) never mix. The agent that serves deletes every other one (of agents gone, of a key no
  longer given, of `boat` no longer turned on); its own goes when it stops.
- **Celesto's** goes to its API alone, over https (› Celesto's computers).
- **A key is never anyone else's**: no job is given one (a job's environment loses every key's variable, the
  defaults' too), and what a CLI says never repeats one. A key refused is told by its variable's name, or by its end when it is saved here.

### Keys saved here (TOW-123)

`towerline keys set boat` has the agent keep one: a service has no variables, and a person who has a key wants to paste it once.

- **Where** (`src/savedkeys.ts`, `src/keychain.ts`): on a Mac in the user's Keychain, elsewhere in `keys.json`, which its user alone
  can read; on a Mac that file says only which there are. Never in `config.json`, which people copy. A standby keeps none: its
  folder is lost whenever it stops, and its keys are its Worker's (`docs/plan/cloudflare.md`). Neither place keeps it from the user's own programs,
  and so from a job on this machine; the guide says so.
- **It comes before the variable**: what was saved last on purpose is what counts, and removing it goes back. While there is one that
  can't be read, asking for it throws (`ProviderKey.value`): with the variable's in its place, or the CLI's sign-in, the jobs that
  run there would be looked for in another account, and be `lost`.
- **The key is asked for at each use**, so one that is saved, replaced or removed counts with no restart. Boat's CLI keeps a sign-in: it
  is deleted and made again before anything else is asked. The jobs that run there are asked after with the new key: it is the
  same account's, most often, and the old one may be revoked by then. Not chosen: each job goes on with the key it started with.
- **It is tried first**, beside the target that runs (`tryKey`; for Boat, in a home of its own): saved only when a job could run with
  it. So one that is refused, that can't be tried, or whose user left meanwhile, changes nothing.
- **Asked for on the agent's socket** (`/v1/keys`), which its user alone can open, **or on the dashboard**, behind its own key
  (`docs/plan/router-page.md` › A cloud's key). Nobody gets it back: what is told is its last 4
  characters, and none of one shorter than 16. It is typed or comes from a pipe, never an argument, which `ps` shows.
- **The Keychain is asked through `/usr/bin/security`**, over stdin: an item is given without a question to the program that made it, and
  Towerline's own binary is another one after each upgrade. On a locked keychain, whatever it is asked opens a window for the user's
  password, which stays there after `security` is stopped: so whether it is locked is asked first, of `SecKeychainGetStatus` through
  `osascript`, which opens none.
- **Removed only while no job runs there**: they are asked after, and their machines deleted, with it.

### A cloud's settings (TOW-125)

Which clouds are on (`targets`), how many jobs run at once on each (`most`) and the size of its machines (`size`) are this
machine's, in `config.json`. Until 0.33.0 the agent read the first as it started, and there was no other.

- **They count at once** (`src/clouds.ts`). The agent has a target for every cloud, and each asks for its settings at each use: one
  that is off is as if it weren't there (`Target.off`), and nothing is asked of its provider. One turned on is looked at before
  the answer says that it is, for 5 seconds at most. `TOWERLINE_TARGETS` still says which are on, over the file.
- **One that is turned off runs what it has to its end**: it is followed there, by the next agent too, and what it made is deleted.
  The command says which jobs those are, and which wait that can run nowhere now: they aren't refused, as a limit on a
  machine isn't. The dashboard asks whether to end them.
- **At most**: the lower of the user's number and the plan's. A project's `max_jobs` is a third, for its own jobs.
- **A size** is written as processors and GB (`8x16`), one of those that the account says it may have (Instabox's
  `allowedSpecs`). Another is refused as it is set while the cloud is on: what was known of the plan of one that is off may be
  old, and it is looked at as it is turned on. A plan that loses the size makes the cloud say so before any job is sent there.
  Instabox alone has it: Celesto has one size, and Boat's sizes couldn't be tried without a paid plan.
- **A standby goes by the same**: its router says which are on with each beat, and how it limits them, as such a limit is often there
  to spend less. A standby leaves out what its own version can't go by. In the minutes when both still have jobs running, each
  counts its own. Its key may be of an account that hasn't the size: that cloud takes none of its jobs then, and says so.
- **A job may say its own** (TOW-133), for that one target (`on: { instabox: { size: 8x16 } }`), as the same file has to run on
  every target: over this machine's, which is for the jobs that don't say. It goes with the job's recipe (`Steps.sizes`), as it is
  needed before there is a box to read the settings on. A size that the plan doesn't have keeps that job alone from the cloud, as a
  step it can't run there does (`docs/plan/routing.md` › Routing): its run looks at it before the job is queued, and it goes to its
  next target. When the provider refuses it only as the box is asked for (the plan changed since, or never said its sizes), it
  goes to its next target too, or fails when it has none, and the cloud isn't shut for the others, as it is by any other refusal.
  This machine's own size has to be one that the plan has all the same: with another, the cloud takes no job until it is set right.

### What a user is told

So that a target that can't run jobs is never a surprise:

- **`towerline agent status`** lists each cloud target: `ready`, with its key or its CLI's own sign-in and how many it
  runs at once, or `can't run jobs now` and why, with what to do. Then those this machine didn't turn on.
- **A run** whose job lists a target that can't run jobs now, while another takes it, says a warning once (`` `boat`
  is passed over: … ``), and so does `towerline jobs` beside the job. A job only that target can take is refused,
  saying why.
- **Why**, in the same words everywhere: its CLI isn't installed (and where to get it); it isn't signed in (how to save a key, the
  variable to set, or the command to run); the provider refused the key in its variable, or the one saved here (mistyped,
  revoked or expired); the one saved can't be read; or what the CLI said when it couldn't be asked.
