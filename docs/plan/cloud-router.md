# Cloudflare as the router

Part of [the plan](../PLAN.md). Read it before you change `towerline router hand-over --keep-working`, or `works`, `own`, `ToldSelf`, `isRouter`, `StandbyJobs` and `Breaks` in `src/`.

A user may want their computer to be one more machine that runs jobs, and the router to be one that is always there (TOW-120). Their
standby on Cloudflare is an agent like any other (docs/plan/cloudflare.md), so it routes, with what is here already.

## One mechanism

**The standby routes while it is lent the pushes** (docs/plan/hand-over.md), for good if the user likes: `lent` ends only when they
say so. What was missing is that the computer goes on running jobs. `towerline router hand-over --keep-working` keeps `works` beside
`lent` in `starter.json`, and with it **the computer asks its own standby for jobs**, as the user's other machines do
(docs/plan/standby-machines.md): the same way through the starter, the same worker, the same checks. No second router, no second way
for a push to change hands, and none for a job to come here.

Decided on 2026-12-28, by the agent that built it, as its user asked it to:

- **The computer keeps what it has**: its list of projects, its settings, its machines, the clouds' keys, the menu bar and the dashboard. The
  standby has a copy of what it needs, as ever, and what it did comes back. So choosing the computer again is `take-back`, and loses
  nothing. The other way, a router that lives in the cloud alone, would need all of that to be kept and changed there.
- **`local` stays the computer.** On a standby it was always its router's own machine (docs/plan/standby.md › What it runs), whose jobs wait
  for it. Now it is given them: `handedBy` puts what hands jobs to machines (`MachineTarget`) in the place of `local` there. No
  project's settings change, and where a job may go is said by the same functions.
- **Off unless it is asked for**: a user hands the pushes over to have the computer for something else, too.
- **When no standby works for 10 minutes the pushes are the computer's again**, as with any lending, and that is all the choice there was:
  the log says so. A router that nobody can reach is worse than one that isn't the chosen one.

## How the computer asks

- The starter knows it by an id that both make from the router's own key (`ownId`), and what it tells the starter says it
  (`router.asks`). Any router says it, as it asks what goes on there too (› Seen from the computer).
- It asks for jobs while they are lent and it is heard (`Beats.there`), by a `StandbyLink` of its own beside its machines' (`ownStandby` in `src/agent.ts`),
  with the keys and repositories that it would tell another machine (`ToldSelf`). Nothing of that leaves the computer but the key that a
  machine would have.
- Its jobs from there are in its one queue, and in its lists as any other, so its slots are counted once with what a hook or a terminal here
  starts.
- Changing `works` while the pushes are lent is the computer's own matter: it asks for jobs from then on, or no more, and the standby gives
  them to whoever asks. What it has runs to its end once the pushes are taken back too, also what only waits for its turn here: no one
  else has it, and a canceled job would be a failed one on the commit. A machine whose user turns `standby` off trusts that one
  no more, so there it is canceled.

## What differs from the computer's own queue

A job that the standby gives runs as on any machine of the user's (docs/plan/machines.md), and not as a push that the computer took itself:

|                                 | The computer's own                                             | Given by its standby                                                                                                        |
| ------------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Its folder                      | a checkout that is kept, with what is ignored (`node_modules`) | a new one for each job, deleted after it                                                                                    |
| `TOWERLINE_TARGET`, `on: local` | `local`                                                        | the same                                                                                                                    |
| Locks                           | held here                                                      | held here and there, so the computer's own jobs wait for them too                                                           |
| Weight 0                        | takes no slot                                                  | counts as 1                                                                                                                 |
| Another job's outputs           | any                                                            | plain words (docs/plan/standby-machines.md › What the machine checks), or the job waits until the standby's work comes here |
| How long                        | as long as it takes                                            | 2 hours at most                                                                                                             |
| Its log                         | here                                                           | there, and here once its work is back                                                                                       |
| Files that it keeps             | here                                                           | here                                                                                                                        |

What a pre-push hook, a terminal or `rerun` starts on the computer is its own, and runs as before.

## Seen from the computer

While a standby stands in for its router, whether the pushes are lent to it or the computer was away, the computer shows what goes on
there. **It asks what a machine asks its router of the jobs that it pushed** (docs/plan/machines.md › The jobs pushed from a runner), with the
same questions and answers (`src/pushed.ts`), by way of the starter (`ask: "pushed"`, `src/standbyjobs.ts`). So `towerline ls`, the
menu bar and the dashboard draw it as they do on such a machine, under the name of the place (`placeOf`), and `status`, `logs` and
`cancel` take a job's id there.

- **All jobs there are the router's to know**, whoever pushed them. No other machine is told of any.
- **A question starts a program in the container**, so the list is asked for once in 15 seconds at most, answered or not, and not
  at all while nothing goes on there and nothing did since: each look of the starter's says how many run, wait and have ended. One about a job
  is asked 2 seconds after the one before it, one at a time, but for its end, which waits for no log that is followed. Those about a
  commit are asked one at a time too, by each `towerline wait` every 5 seconds.
- **It holds nothing up.** The first answer is waited for up to 4 seconds, and what it said last is shown while the next one comes, and
  for a minute when none does.
- **That it can't be asked is no word that there is none**: while the starter doesn't answer, one is being started, or its work is on its
  way here, the answer says so, and who waits for a commit goes on waiting.
- **`towerline wait` waits for a commit there** when nothing of that commit ran here (`CommitHere.standby`), and `rerun` says that what ran there can
  be run again once it is back: the computer has neither its results nor what it takes to start it until then.

## What it did comes back

A standby gives its work back once it is over (docs/plan/standby.md › One holder at a time), and one that routes for good never is. So its
results, logs and times would stay there for weeks, in a copy that grows, and it would keep the version that it began with. **So the router
takes its pushes back for a moment now and then, by itself** (`Breaks`, `src/breaks.ts`), and lends them again: what came with it is the
same as after `take-back`, and no second way for work to come here. `lent` in `starter.json` stays all the while, as that is the
user's word.

- **When**: an hour after the last one at the earliest, once nothing runs there, and something was done or waits. After 12 hours also when
  something always runs. Only a router that was heard for 5 minutes, as a laptop that wakes for a moment would be away again before the work
  is here.
- **What only waits there comes too**, and is this router's to run, as after `take-back`: it may be a job that a machine which asks can't be
  given, for another's output that is no plain word.
- **A standby of another version is reason enough**: it gives no job to this one (docs/plan/machines.md).
  So an upgrade needs nothing by hand. A starter that was sent again is the same: nothing is prepared by it yet.
- **It is over once the work is here and another one can start** (`isOver`), which takes less than a minute when it was quiet. With a job
  that still runs there the pushes are lent again after an hour, and the same container goes on. With no version that can start, or no key that
  hears anything, they stay this router's until there is: lent to none that works they would be taken back for good after 10 minutes, and
  that is its user's to choose.
- **A push meanwhile is run once, by whoever holds them then**, as with any lending. The world of docs/plan/standby.md › Three parts takes
  such breaks among its sleeps, crashes and lost words.
- **It is said as what it is** (`StandbyView.brings`): by `towerline router` and on the Router page. The menu bar and `ls` say what they say
  of a computer that is back from being away, as it is the same. There is no list of what was done meanwhile (`back.json`): nobody was away.

**A job that this machine ran for its standby is one job.** While the standby has it, it is in this machine's own list, and once the
standby's word of it is here that one is listed in its place (`ONCE` in `src/store.ts`, by `given_as`: what the standby calls it), so no history, usual time
or busy hour counts it twice. Not when the two say another end, as when the standby was gone in the middle of it: both are true then. The machine's own row stays, with the files that it kept, which `towerline files` finds
by either id; its log is the one that comes back. What comes back is another account's word, and must hide nothing: it takes the place of
one run alone, of the same project, name and commit, whose times it is given as it comes in (`#timedHere`), so a job that is run
again by the same id is listed each time. It ran and waited as long as it did here: the standby counts from when it gave it, so a wait for a lock here
would be a part of how long it ran.

Not kept: how things were between two breaks. An agent that starts again in the middle of one lends the pushes at once, and the work
that wasn't taken in is what the next standby goes on from, or comes with the next break.

## What whoever has the Cloudflare account could do

As for a machine that asks (docs/plan/standby-machines.md › What the machine checks), and two things more, because `local` is the machine
that its user works on: a job for `here`, and a command that doesn't say what it runs on, are run too. Such a one may be a
deploy with the user's own sign-ins. What is run is still made here from the head of a watched branch, asked of the code host with the
computer's own sign-in, with the weight and the locks that this commit's settings give it. So that person can have what is there now run
again, out of its order, and say of a job before it that it passed when it didn't; not run anything that isn't in the branch, nor
beside a job that its locks keep it from, nor without the history here saying so. The guide says it where it says how to turn it on.

What the computer shows of the jobs there is that person's word too. It is read as what any router says is: checked field by field
(`readPushedList`), printed with nothing that a terminal would follow, and a log's address is a link only when it is a web page's. A
log is the exception, there as here: `towerline logs` prints what a job printed, as it is.

## In order

1. The computer runs what its standby gives it (done). Tried whole in `test/cloudrouter.test.ts`: two agents and a starter in one process.
2. What the standby does is seen on the computer while it has the pushes (done), and its results come back now and then
   (done).
3. The choice on the dashboard: this computer, or Cloudflare (done; docs/plan/router-page.md › Choosing who routes).
