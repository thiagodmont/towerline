# A router and its runners' jobs

Part of [the plan](../PLAN.md). Read it before you change how a router gives jobs to its runners, what a runner may run, or a push from one.

## Your machines (`machine`, TOW-41)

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
- **A command goes there only when it says `runs-on`**, or has labels (`docs/plan/labels.md`), since it may need this machine's
  sign-ins. It is the settings' own:
  `macos`, `linux`, `x64`, `arm64`. Systems are alternatives, so are processors, and one of each kind named must match,
  here too. A workflow's `runs-on` is read as GitHub does (one runner with every label), and stays a notice here. Its
  recipe is its key: `towerline steps` there reads the command from the commit's settings.
- **The processor** counts on a runner only when a job names one (`x64`, `arm64`, GitHub's `-arm` and `-intel`):
  `ubuntu-latest` alone may go to an ARM machine.
- **Which of a matrix's entries run never depends on what is connected**: a job for the user's machines only runs this
  one's, as before. Where this one runs no jobs, or has not its labels, those its runners run.
- **Not chosen by speed**: the first machine with room takes a job, so a slow one may take longer than the wait here. `here`
  keeps a heavy job.

**The runner connects, the router never does.** A runner opens no port and needs no SSH. It asks its router for a job
when it has room, and the question waits there until there is one.

### A job there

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
  which one to upgrade, unless it upgrades itself (› A runner that upgrades itself). The recipe is one version's, read by
  the same version.
- **A new folder for each job**, deleted when it ends, however it ended, and after a crash when the agent starts again. Every
  process the job started is stopped with it: they are one process group, so one that left it (a daemon) isn't found. After
  a crash, a group is killed only while its first process is still that job's. `sudo` is refused unless the settings allow it, as on `local`: the machine is
  still someone's after the job.
- **At most 120 minutes**, as everywhere.

### While it runs

- **The runner reports every 10 seconds**, and at once when the job ends: the log since the last time, or only that it is
  there. The log's parts say where they start, so one sent again is kept once. The answer says whether to
  stop (a cancel, a newer push).
- **A router that doesn't answer** (asleep, out of reach) doesn't stop the job: the runner goes on and reports once it is
  back. After 10 minutes without an answer it stops the job, as a box does.
- **A runner not heard from for 12 minutes** ends its job `lost`: later than the runner stops it, so the router never gives
  up on a job that still runs. The time counts only while the router is awake: one that slept first listens for as long
  again. The list of machines says it isn't connected after 1 minute, so its silence is seen before that.
- **A job the router ended is over**: a report on it is answered with stop. So after the router's agent restarted, which
  ends these jobs `lost` (it follows on only what a provider runs), the runner stops what it ran for it.
- **Its status on the commit names the machine**: `passed on phone`.

### The machines, in one list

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

### Limiting a machine to some projects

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

### Their names

A machine's name is on the commits' statuses, for anyone to see (TOW-49). So the one it has until its user says is short,
and leaves out its user's own as well as it can tell: a Mac's is its model (`macbook-pro`), another's its host's name
without the words that are its user's name, and one whose host says nothing (`localhost`) is called after its system.

`towerline machines rename phone pixel`, on the router, also while the machine runs jobs:

- **A machine is known by its key**, so a rename changes nothing of what it may do. What it asks and reports goes on.
- **A job keeps the name its machine had when it started**, in its status, its log and the history.
- **The runner hears its name with each answer**, and keeps it with its key.
- **The router's own** is `name` in its `config.json`, written by the same command.
- **A name is one machine's**: not the router's, nor one a code still waits for.

### Running without anyone there

A runner's agent starts by itself and comes back after a crash or an upgrade. `towerline agent install` does so on a Mac
(launchd, at sign-in: a Mac runner signs in by itself and doesn't sleep) and on Linux (a systemd user service, with
lingering, so it runs with nobody signed in). Under another service manager, `towerline agent` runs in the
foreground and stops on SIGTERM. Android works inside a Debian in Termux, and isn't officially supported.

### A runner that upgrades itself

After a release, a runner gets no job until it has its router's version. `towerline config set upgrade router`, on the
runner, has it go there by itself (`src/selfupgrade.ts`, TOW-83). It is off by default, and only its own user turns it on:
what it downloads then runs as them.

- **The router says a version, nothing more**: no address, no file. The runner takes three numbers with dots, after its
  own version, and gets that release from Towerline's own Releases on GitHub. It never goes back: a router that says an older
  one changes nothing, so it can't bring back a hole that a release closed.
- **From GitHub itself**: its certificate is checked whatever `NODE_TLS_REJECT_UNAUTHORIZED` says, as for the router's.
- **Checked before it is used**: the archive's SHA-256 is that of the release's `checksums.txt`, it has a size limit, the
  program says that very version, and it reads this machine's settings. The checksums come from the same place as the
  archive: they catch a broken download, not a release that someone else published in Towerline's name. Releases have no
  signature yet.
- **Put in place once nothing runs or waits**: written whole beside the program, then renamed over it. A download that
  breaks, a full disk or a program that doesn't start there leaves the old one as it was. The agent then restarts as after
  any upgrade (The local agent › Upgrades). The program it replaced stays in `upgrades/` in Towerline's folder. One that its
  user put there since the agent started is left: it may be newer.
- **Not a program that an installer owns.** Homebrew and npm would no longer know what they have: the setting is refused
  there, with the command to run. It is refused as well for another user's program, and for a folder this user can't write.
- **`towerline machines` says it**, on both: `upgrading itself`, or `needs upgrade` with why it couldn't. It tries again
  after 10 minutes, then after twice as long each time, 6 hours at most.
- **Something must start the agent again**, as after any upgrade: the service, or what starts that machine's programs.
- **It works from the first release that has it**: a runner older than that is upgraded by hand once more.

### A push from a runner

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
- **Where it went is said** at the push, with the router's name: its jobs are in the router's `ls`, history and logs, and
  in the runner's own `ls` (› The jobs pushed from a runner).

**A limit**: an answer lost after the router took the push has the runner queue it too, so it runs twice, with the same
statuses. Telling the two apart would need both to agree on each push.

### The jobs pushed from a runner

Whoever pushed from a laptop had to go to the router to see how it went (TOW-30). A machine that may push can ask its router
about the jobs it pushed, and about no other: `towerline ls`, `status`, `logs` and `cancel` there show and stop them.

- **Whose a job is** is written on it (`pushed_by`), as the id the router made for that machine as it joined. Not its name,
  which another machine may get later, nor anything of its key. A machine removed and added again has a new id: what it
  pushed before isn't its own any more. A job run again on the router (`towerline rerun`) is the router's, and so is one
  started there that replaces it. One that its own later push replaces it with is that machine's.
- **What it may ask**: a list of what it pushed (waiting for its commit, waiting, running, to come, and the last 5 that
  ended), its jobs and runs of one commit (for `towerline wait`), one job, its log, and to cancel it. Any other job is answered as one that isn't there, however it is named. So is
  one of a repository that the machine's limit leaves out now. All of it needs the permission to push, looked at again once
  the request is read: taken away, the paths are ones that aren't there.
- **What it hears** is a closed list of fields (`PushedJob` in `src/pushed.ts`): no command, no lock, no path of the router's,
  nor how many jobs are ahead, which are others', nor another's job that replaced its own. The usual time is that of runs for
  the same repository, since the push named the project. A path in what a target said (`why`) is left out. The log is what the job printed: whoever chose the commit chose that.
- **Shown apart**: `towerline ls` has them under the router's name, after the machine's own targets, whose slots and line they
  aren't in (`pushed` in `ls --json`, absent on a machine that may not push). Of those that ended, the last 5 are shown, for an
  hour.
- **The agent asks**, with its key, and keeps the answer for 1.5 seconds. `ls` waits 2 seconds at most, and shows its own jobs
  with why the router can't be asked. One that isn't connected isn't asked. That it may push is kept (`router.json`), so
  this is said too while the router is away from the start.
- **By a job's id**, the machine's own jobs are looked at, then the router's. The start of an id that both have names
  neither: `cancel` must not end another job than the one meant. `files` stay on the router.

**Not decided**: whether a machine may see all of its router's queue. It would show it other projects, so it needs a yes of its
own on the router. The menu bar and the dashboard show the pushed jobs apart, under the router's name (interfaces.md).

### In what order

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
