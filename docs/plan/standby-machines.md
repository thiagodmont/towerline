# The standby and the user's other machines

How a standby (docs/plan/standby.md) has jobs for the user's own machines run on those that aren't its router, while that one is away: a
phone, a second computer. Being built (TOW-119); › The machines, in order says what is there.

## Two routers for a machine

Until now such a job waits for the router, whichever machine it is for. A machine that is on anyway can run it.

- **It is a setting of the machine**: `towerline config set standby on`, on it, and off by default. Its user says there that this
  machine runs what a program in the cloud gives it. Nothing that comes from a router, a standby or a commit turns it on. The machine
  says so to its router with the rest of what it is (`About`).
- **Its router tells it of the standby** (`src/toldstandby.ts`), in the answer to `/next`, over the connection that both have
  checked already (docs/plan/joining.md › What protects it): the starter's address, a key of this machine's own, and the
  repositories that the router watches, each with its branches, as far as the machine may have their jobs (docs/plan/limits.md ›
  Limiting a machine to some projects). The machine says the id of what it heard last, so it hears it again only when it is
  another, and keeps it with what else it knows of its router (`router.json`) until its user turns the setting off. A standby that
  is paused is said to be none. A router whose starter hasn't answered since its agent started doesn't know, and says nothing.
- **It asks its router first.** It asks the standby only while its router doesn't answer, or says that its pushes are lent
  (docs/plan/hand-over.md). Both sides' jobs are in the machine's one queue, so its slots are counted once.
- **Its key is made from the hash that the starter has** (`machineKey`), for an id that is another for each machine that joins:
  the starter checks it with that hash alone, so nothing of somebody else's wakes it, and it keeps no list. A key says neither
  the hash nor another's. It is good while the router says that this machine asks (`asks` in what it tells the starter): not
  once it was removed.
- **The way there is the starter**: the machine asks it over HTTPS, and it passes the question on into the container, as it does
  when it looks at the standby itself (`Starter.machine`). The container still opens no port (docs/plan/protection.md › What it has, and what
  it takes). With no standby at work the answer comes at once and starts none.

## What the machine checks

Whoever may change what runs in the user's Cloudflare account says what the standby says. To the router that one is no more than a
cloud: its jobs' results are believed (docs/plan/protection.md › What is believed), and nothing that it says is run. A machine that
ran whatever a standby gives it would hand that person the user's phone, with its network and its sign-ins. So the machine works
out for itself what it runs (`src/ownjob.ts`).

- **A standby names a job, and no more** (`AskedJob`): the repository, the branch, the commit, the job's name, its weight, and how the
  jobs that it needs ended. All else that is said is left out, a command, a container or a step with it.
- **The repository** is one that this machine's own router told it of, and the branch one that the router watches there. Any other
  address isn't even asked.
- **The commit comes from the code host**, with the machine's own sign-in and never by way of the standby. It is the head of that branch
  as the code host says at that moment, for the reasons that hold for what comes back (docs/plan/protection.md › What comes back):
  nobody looked at the middle of a merged pull request alone, and an old commit could undo a deploy. When the branch has moved
  on, the job ends as canceled: the standby hears of the newer push as it hears of all. So whoever has the standby can have
  run again what the user's branch has now, and nothing else.
- **What is run is made from that commit's files** (`recipeOf`), as a run on the router makes it: the set that its settings name for the
  branch, a job of that set, an entry of its matrix, its container, `github` and `inputs`. The job's `targets:` let a machine have it,
  this one has its labels (as the router said them) and the system of its `runs-on`, and its weight is the settings', so it takes
  no fewer slots than it should. Its `if:` is asked here too. Where a job may go is said by the same functions as in a run there: a
  command that doesn't say what it runs on stays on the router's own machine, and what needs a secret or services goes to none.
- **What the jobs before it gave is believed, as far as it is one word** (`isPlain`). A script has such a text in it as if it had been
  typed there, so what is taken is what is known to be harmless, and not all but what is known to do harm. It is an output that
  the job in question has, and one word: a name, a number, a version, words with commas, or a path within the job's folder. It
  begins with no `-`, `+`, `/` or `..`, and has no space, as two of them beside each other could be an option else. Or it is a list
  of such words as JSON has it, with no space (`[1,2]`), as a matrix is made from it: a script that has it with no quotes gets it,
  or the files in the job's folder that have a name of one character, and nothing else. All the rest is refused: one quote that
  isn't closed changes the script after it, and of an object's braces a shell makes several words. Nothing else that is said of
  those jobs is kept. A job that needs another text waits for the router, and the standby gives it to no machine.
- **What isn't right isn't run, nor tried again** (`Refusal`), and the job's log says why. A code host that doesn't answer is no
  such thing: that is tried again, as a commit that doesn't come from a router is.

What is left to whoever has the standby: to have the head of a watched branch run again on that machine, out of its order, when the
user's settings have it run there anyway; to say of a job before it that it passed when it didn't, or give a word that isn't true;
and to see what those jobs print. So a workflow whose script runs an output of another job as its command, or installs the
package that one names, does that with any word, and one that has a path after it (`$OUT/x`) with none. The guide says so where
it says how to turn it on.

## What a machine needs for it

- **Its own way to the repository.** A public one needs none. For a private one the machine has a git sign-in of its own, best one that
  only reads. The machine says which repositories it can read, and the standby gives it no others' jobs: they wait for the router.
- **A name for the standby's jobs of their own**, so that a cut-off one is never told to the router as one of its.

## The machines, in order

1. What the machine checks (done): `src/ownjob.ts`, and a worker that asks there what to run.
2. The setting, the key and the way through the starter, and what the router tells its machines (done).
3. A machine that asks both, a standby that gives to those that ask, and what happens as the router is back: no new job is given,
   the machine's job is followed to its end there, and all is given back together. The guides.
