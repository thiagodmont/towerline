# Cloudflare as the router

Part of [the plan](../PLAN.md). Read it before you change `towerline router hand-over --keep-working`, or `works`, `own`, `ToldSelf` and `isRouter` in `src/`.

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

- The starter knows it by an id that both make from the router's own key (`ownId`), and what it tells the starter says it (`router.asks`)
  while it is to have jobs, and until the last that it has is over: once the pushes are taken back too.
- It asks while it is lent and heard (`Beats.there`), by a `StandbyLink` of its own beside its machines' (`ownStandby` in `src/agent.ts`),
  with the keys and repositories that it would tell another machine (`ToldSelf`). Nothing of that leaves the computer but the key that a
  machine would have.
- Its jobs from there are in its one queue, so its slots are counted once with what a hook or a terminal here starts. `towerline ls` says
  that its standby gave them.
- Changing `works` while the pushes are lent is one more thing that is set on the computer (docs/plan/hand-over.md › While it is lent): the
  standby is there anew in a few seconds.

## What differs from the computer's own queue

A job that the standby gives runs as on any machine of the user's (docs/plan/machines.md), and not as a push that the computer took itself:

|                                 | The computer's own                                             | Given by its standby                                                                                                    |
| ------------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Its folder                      | a checkout that is kept, with what is ignored (`node_modules`) | a new one for each job, deleted after it                                                                                |
| `TOWERLINE_TARGET`, `on: local` | `local`                                                        | the same                                                                                                                |
| Locks                           | held here                                                      | held here and there, so the computer's own jobs wait for them too                                                       |
| Weight 0                        | takes no slot                                                  | counts as 1                                                                                                             |
| Another job's outputs           | any                                                            | plain words (docs/plan/standby-machines.md › What the machine checks), or the job waits until the pushes are taken back |
| How long                        | as long as it takes                                            | 2 hours at most                                                                                                         |
| Its log                         | here                                                           | there, and here once its work is back                                                                                   |
| Files that it keeps             | here                                                           | here                                                                                                                    |

What a pre-push hook, a terminal or `rerun` starts on the computer is its own, and runs as before.

## What whoever has the Cloudflare account could do

As for a machine that asks (docs/plan/standby-machines.md › What the machine checks), and two things more, because `local` is the machine
that its user works on: a job for `here`, and a command that doesn't say what it runs on, are run too. Such a one may be a
deploy with the user's own sign-ins. What is run is still made here from the head of a watched branch, asked of the code host with the
computer's own sign-in. So that person can have what is there now run again, out of its order, and say of a job before it that it
passed when it didn't; not run anything that isn't in the branch. The guide says it where it says how to turn it on.

## In order

1. The computer runs what its standby gives it (done). Tried whole in `test/cloudrouter.test.ts`: two agents and a starter in one process.
2. What the standby does is seen on the computer while it has the pushes, and its results come back now and then.
3. The choice on the dashboard: this computer, or Cloudflare, with what it costs.
