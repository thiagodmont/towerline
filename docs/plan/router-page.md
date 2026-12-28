# The Router page

Part of [the plan](../PLAN.md). Read it before you change the dashboard's Router page, or what it changes: the machines, their
router's standby, the clouds.

## What it has (TOW-122)

Who says where each job goes, and all that it can go to, as in the mockup the owner said yes to. It was the page Machines until
0.33.0, whose address and name still lead there. First a picture of it, whose words are all text: the projects, the router's
station, its standby's beside it (yellow is the one that has the pushes), and a line for each machine and cloud, dotted while it
gets no job. Then who routes, with a box to have the standby take over or not; the standby (`docs/plan/interfaces.md` › The
standby); the machines; and the clouds: how each is, how many of its jobs run, and where its key is. A runner's page has its
router and itself: which others that one has isn't known there. When `config.json` can't be read, only the clouds say so.

- **On a router it adds machines** (TOW-49): the code to run there, which only the page that asked for it has, in its memory
  (never kept, nor in an address); while the page is seen it asks every second, which keeps the wait by name open, and shows a
  machine that asks: what it calls itself, its system and address, and a field for the number it shows. The page never has that
  number before it is typed: the agent says it once it was right, with the ✓, so the yes on the new machine can be checked
  against it. Never a machine that may push: that takes a terminal.
- **Each part is put in place alone** at a refresh, so what is being typed in one stays: every part is there whatever it has to
  say. Its one link to another site, the standby's guide, opens a tab of its own: a join's code is in this one's memory.

## Handing the pushes over (TOW-127)

"Hand over now…" is beside the standby's name, only where it would do something, and asks first (`?do=hand-over`): it says what waits
until the pushes are taken back, with the names of the projects that the standby doesn't hear. "Take them back" takes its place, and
doesn't ask. What it does: docs/plan/hand-over.md.

- **The words are "It has your new pushes … 4 jobs run there, 2 wait"**, not the mockup's "It routes now … 2 wait for" the computer:
  the queue is still this computer's, and a job there may wait for a cloud too.
- **One that is refused says why, and the question stays**, through a refresh, also once the page knows that it can't be: it says why
  itself then, for as long as that is so. The keyboard goes to what took the button's place.

## Choosing who routes (TOW-120)

With a standby there are two that can route, a card each: this machine and the standby, by their names. The card that isn't chosen leads to
a question (`?do=route-there`, `?do=route-here`) that says what each thing becomes, and has the one button. What it does is `hand-over
--keep-working` and `take-back` (docs/plan/cloud-router.md); the code is `src/whoroutes.ts`.

- **The card asked for has the mark while the question is open**, and the other one leads back, as in the mockup. Which of the two
  routes now is said to a program that reads the page all the while.
- **What is known to stop working is said before**: the machines that don't ask the standby for jobs, the clouds that it isn't set up
  for, and the projects whose pushes it doesn't hear.
- **Where the standby routes it comes first in the picture**, with this machine beside it, yellow when it has the pushes for now. How many jobs run
  on a cloud isn't said there: it would be this machine's own number alone.
- **The box and "Hand over now…" are this machine's as the router**: neither is there once the standby routes for good.
- **Not as in the mockup**: this machine is called by its name, as it may be any system's, and no cost is given, as that is an
  account's own: the question says what is charged for, with a link to the prices. What waits in this machine's queue doesn't go along:
  it runs from here. Another machine asks the standby for jobs once its user has it do so there, with no number to type here. There
  is no third card, for another machine as the router (TOW-129).
- **Whoever has the dashboard's key can choose it too**, and so have this machine run what its standby gives it: what is trusted then is
  in docs/plan/cloud-router.md › What whoever has the Cloudflare account could do. The question says it, with a link to the guide. They could
  hand the pushes over before, and run a job here again; neither gives them a command of their own to run.
- **A page from before the choice changes nothing of it**: `{lent: true}` alone never ends that this machine works for its standby.

## The standby on Cloudflare, on its page (TOW-128)

With no standby, "Set up Cloudflare…" is under who routes. It opens a page of its own (`?do=cloudflare`) with the four steps of the mockup:
sign in, the GitHub token, a key for each cloud, and what will be made and what that costs, with the one button that makes it. With one, the
standby's part has its log and "Remove…", and under it are its keys. What each does: docs/plan/cloudflare.md › On the dashboard.

- **Each step is a part of its own**, so that a key half typed stays as the account is found, and as it is looked at again. One
  that is typed and not saved is asked for before anything is sent. What is being done takes the place of the
  steps, a line at a time, asked for each second.
- **The keys are a table**: whose each is, its end, how it is, and "Replace" and "Remove", whose panel opens under its row. The token's row
  says for which projects it works and when it ends, as its starter says. A cloud's says when it was sent: nobody can try a key that
  Cloudflare gives back to no one. That of a cloud which is off here can only be removed: it would be deleted as another is sent.
- **Its log is what this machine's agent said of it** since it started: that it took over, what it gave back, why it can't start. What
  it said there is in its jobs' logs.
- **Not as in the mockup**: "This month: 38 hours, about $1.90" isn't there yet, as nobody counts these hours (TOW-130). "Pause" is the box
  under who routes. The account's plan isn't said, as it isn't known.
- **What was sent isn't what would be now** once Towerline was upgraded, or GitHub's machines were turned on: the page says so, with the
  button that sends it again.

## A machine's row (TOW-126)

Its row says how it is and what it runs, how much of it is in use, what it may run and its labels. On a router it opens a panel
(`?machine=phone`), pauses the machine or has it go on, and removes it. A runner's page changes nothing of them.

- **One panel, and one Save**, for its name, how many of its slots are used at most, its labels, and what it may run. It is one request of
  what differs, checked whole by the agent: a name that is taken leaves the labels as they were too. This machine's own panel
  has its slots, and no choice of projects.
- **Before a label is taken away** the panel says which waiting jobs could run nowhere without it: those that this machine alone
  could run. What comes of a change is said above the list.
- **Paused once asked**, as a cloud is turned off, with the same choice when jobs run there: whoever has the dashboard's key can end
  a machine's jobs too, all that it has of this router's. What waits for it then is said. Resumed at once.
- **The list goes on around the panel**: while one machine or cloud is changed, the others' rows are put in place at each refresh, and
  theirs alone. With a machine more or less there, not until the panel is closed.
- **System and Now are no columns** since the mockup: the first is beside the name, and what it runs is in its status.

## A cloud's row (TOW-125)

Its row turns a cloud on, or off once asked, and opens its panel (`?cloud=boat`), as in the mockup. Each machine has its own agent's
clouds, so a runner's page has them too. What comes of each: `docs/plan/targets.md` › A cloud's settings.

- **One panel, and one Save**, for all that can be changed of it: how many jobs at most, the size of a box, its key. The key goes
  first, as it may be refused, and then nothing was changed. Testing a saved key is there, not in the row: it is asked for
  seldom.
- **One turned on that can't run jobs opens its panel**, at the field for what it lacks.
- **Turned off, it is asked first** what becomes of the jobs that run there: left to their end, or ended now. So whoever has the
  dashboard's key can end a cloud's jobs, the first that it can end: each is asked for by a cloud's name, never by a job's.
- **The settings page keeps the variables' names**, which need a restart. The rest of a cloud is here alone.

## A cloud's key (TOW-124)

What `towerline keys` does, in the cloud's panel: it has the field for a key, or the one saved with how it is, to test, replace or
remove, the last once asked again.

- **The key is in its field alone**, from when it is pasted until it is saved: it goes to the agent once, in a request's body, and no
  answer, address, log or storage of the browser has it. What is wrong with a request never repeats its body. What the page is
  told is what `towerline keys` says: its last 4 characters.
- **The field is no password's.** A browser offers to keep what is typed in one of those, whatever the page asks, and the owner
  wants no key kept there. So it is a text whose letters the page's style hides, with no autofill and no spelling looked up (a
  browser may send that away). What it costs: until it is saved, what is typed there can be copied
  again, and a program that reads the screen (assistive technology) is told its letters, not dots.
- **It is tried, then saved**, by the agent, as the command does (`docs/plan/targets.md` › Keys saved here): not when the page was
  closed, or left for another, meanwhile. What came of a test says when that was, and goes with the key that it was of.
- **Whoever has the dashboard's key can put a key of their own there**, and so have the cloud's jobs, with their code, run in
  their account. They already could run a job here again, and add a machine: that key stays in the page's browser alone, and
  changes when a ticket is used twice.
