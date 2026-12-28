# What a machine is given

Part of [the plan](../PLAN.md). Read it before you change what a router's user says of a machine: which projects it may run,
how much of it is used, and whether it rests. Its labels are in `docs/plan/labels.md`.

## Limiting a machine to some projects (TOW-52)

A machine may run jobs of every project, until its router's user says which: `towerline machines limit phone web`,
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
- **On the dashboard's Router page** too: what each machine may run is a column, and its panel has the choice, of
  the repositories jobs ran of here (`docs/plan/router-page.md` › A machine's row). While a machine is added the same choice comes first and is kept at each click, by the
  add's id, since the machine may join at any moment; one that joined meanwhile is limited itself. "Only these"
  with none ticked yet means no project at all, never all of them.
- **Kept in `machines.json`**, by the router alone: no request of a runner's sets it, and `--json` on a runner says
  `null`. A list there that isn't one, or two machines of one name, is an error, and the agent says so: never "every
  project".
- **Not protected**: anything from a machine that may push (above); code a machine was sent before; a machine removed and
  added again without `--only`, which may run
  every project; and a router put back to a Towerline before 0.23.0, which doesn't know of limits and ignores them.
  A repository's bundle has all its branches, as before: a limit is by repository, no finer.

## Paused, and how much at most (TOW-126)

`towerline machines pause phone` has a machine rest until `machines resume phone`, and `towerline machines slots phone 2` has the
router use two of its slots at most. Both are kept beside the limit, in `machines.json`, and read as strictly: what can't be
read there is never "not paused", nor "all of them".

- **Paused is not there, for now.** No job goes to it, and one that only it could run waits for it by name, as for one that is
  away. It counts still among those that could run a job: a pause has no job refused, nor said to run nowhere.
- **Said apart from what is away**: `paused` names those of `away` that rest, in `ls`, `status` and what a run is told, so that the
  words are "for phone, which is paused". `away` stays all those waited for: what reads it already goes on being right.
- **What it has goes on to its end**, as with a limit, or is ended when that is asked (`--end`). The command says which jobs those are,
  and which wait for it now.
- **A job on its way there** (offered, and not taken yet) goes to another machine with room, or back in the queue: nothing was
  started, so nothing failed (`NotNow`). One the machine took goes on, its commit asked for or not: it may run that code.
- **At most** lowers what counts as the machine's slots, wherever the router asks: its room, which jobs fit it, and the most that
  any machine has. Jobs of the machine's own aren't in it. They leave the router less of the slots, as before.
- **Neither says anything to the runner that it has to obey**, so an older one is paused as well: the router alone gives jobs. One
  of this version hears that it is paused, with the answer to the ask it holds, to say so in its own list. It says with each ask
  what it heard, as with its labels: an ask that has it otherwise is answered at once.
- **The router itself is never paused**, nor capped: its `slots` say how many jobs it runs, 0 for none, and `machines slots` on
  it sets those.
- **One change is one write** (`Machines.change`): a new name, labels, projects, slots and a pause are checked together, then all
  kept, or none.
