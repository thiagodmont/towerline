# The standby and the user's other machines

How a standby (docs/plan/standby.md) has jobs for the user's own machines run on those that aren't its router, while that one is away: a
phone, a second computer (TOW-119).

## Two routers for a machine

Such a job waits for the router, unless the machine that it is for asks the standby too: one that is on anyway can run it.

- **It is a setting of the machine**: `towerline config set standby on`, on it, and off by default. Its user says there that this
  machine runs what a program in the cloud gives it. Nothing that comes from a router, a standby or a commit turns it on. The machine
  says so to its router with the rest of what it is (`About`).
- **Its router tells it of the standby** (`src/toldstandby.ts`), in the answer to `/next`, over the connection that both have
  checked already (docs/plan/joining.md › What protects it): the starter's address, a key of this machine's own, and the
  repositories that the router watches, each with its branches, as far as the machine may have their jobs (docs/plan/limits.md ›
  Limiting a machine to some projects). The machine says the id of what it heard last, so it hears it again only when it is
  another, and keeps it with what else it knows of its router (`router.json`) until its user turns the setting off. A change is told at
  once, to an ask that is held too (`onThere` in `src/beats.ts`): this router may be away from the next moment on, and nobody else can tell. A standby that
  is paused is said to be none. A router whose starter hasn't answered since its agent started doesn't know, and says nothing.
- **It asks its router first.** It asks the standby (`src/standbylink.ts`) only while its router doesn't answer, or says that its
  pushes are lent (docs/plan/hand-over.md), and never while its router has it paused, as that one said last. Both sides' jobs are in the machine's one
  queue, so its slots are counted once. `towerline agent status` there says how it is with each.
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
  the job in question has, and one word: a name, a number, a version, a path within the job's folder, or some of these with a comma
  between them, each of which a script may take by itself. It begins with no `-`, `+`, `/` or `..`, and has no space, as two of them beside each other could be an option else. Or it is a list
  of such words as JSON has it, with no space (`[1,2]`), as a matrix is made from it: a script that has it with no quotes gets it,
  or the files in the job's folder that have a name of one character, and nothing else. All the rest is refused: one quote that
  isn't closed changes the script after it, and of an object's braces a shell makes several words. Nothing else that is said of
  those jobs is kept. A job that needs another text waits for the router, and the standby gives it to no machine.
- **What isn't right isn't run, nor tried again** (`Refusal`), and the job's log says why. A code host that doesn't answer is no
  such thing: that is tried again, as a commit that doesn't come from a router is.
- **It begins none before the standby has answered that the job is its own** (its first report): what it was given may come late, when
  that job is another machine's by then. From its router it has the commit, which that one gives to none but the machine that has the
  job; a code host gives it to both.
- **It takes no more than it has room for**, whatever it is given, and begins none once its user has turned the setting off: one that
  waits for its turn then is canceled. A standby that never takes a job's log, or its end, is as one that doesn't answer, and is
  given up on after 10 minutes.

## What is left to whoever has the standby

To have the head of a watched branch run again on that machine, out of its order, when the user's settings have it run there
anyway; to say of a job before it that it passed when it didn't; to see what those jobs print; and **to choose each word that one job
gives another**. That word is harmless to the shell, and not always to what the script does with it:

- One that says what is run, fetched or checked out: a command, a package, a host, an image, a repository, a branch or a commit.
  `git checkout ${{ … }}` with a branch's name has the machine run what somebody pushed there, though nobody watches it: the machine has
  all of the repository's branches in the job's folder.
- One that stands in another language's code (`sed`, `node -e`, `python -c`), on a line of its own in a here-document, or as the name of
  a variable (`export ${{ … }}=x`).
- One that is empty, with a path after it (`$OUT/x`).

A job like that is for the router alone, or for a machine whose user leaves the setting off. The guide says so where it says how to turn it on.

## What a machine needs for it

- **Its own way to the repository.** A public one needs none. For a private one the machine has a git sign-in of its own, best one that
  only reads. It asks each code host itself (`Reads`, `git ls-remote`), GitHub over HTTPS first: an address for ssh is its
  router's way there, and a phone may have no key for it. Neither
  git nor ssh asks anyone there, as an agent may run in an open terminal. That it can holds for an hour, and that it can't for half of one.
- **A folder for the standby's jobs of their own** (`standby-runs`), so that one that was cut off is never told to the router as one of
  its.

## Who is there

The standby's side is `src/standbymachines.ts`.

- **Its router says which of its machines may ask**, by the id that the starter knows each by. The starter says which one asks, and
  the machine never does: whatever it says of its name is another's word.
- **A machine is there for 90 seconds after each word of it.** An ask is held for 25 seconds until there is a job, and the next one comes
  within 20. What it says of itself then (its version, system, slots, whether it makes containers) counts in the place of what the
  router said. Its labels, its projects, its pause and how many of its slots are used at most (`most`) stay the router's: no machine
  makes more of itself while that one is away. One with another Towerline is there, and gets no job, as from its router.
- **It is given what it can have from here**: a job of a repository that it can read, whose needs gave plain words alone (› What
  the machine checks). For any other the machine is there and the job waits all the same, and what it waits for is the router: its
  status says that name. So does a matrix with an `include` that another job made, as each entry is an object.
- **A run that rests goes on** (docs/plan/standby.md › What it runs) once a machine that it waits for is there.
- **A machine that is gone holds up nothing.** Its next job goes to another, or waits again: one that none took goes back to the queue,
  and doesn't fail as it does on the router, where a machine that left in that moment is rare.
- **A container that is replaced in the middle of a job takes it up again** (`MachineTarget.follow`): the machine goes on
  with it, reports to whichever answers, and says the log from its start, which replaces what is left of it there.
- **An ask starts a program in the container**, so a machine that has nothing new to say asks no more than once in 2 seconds, and
  reports on a job every 20. The starter runs 4 of one machine's at once, and has 16 more wait (`MOST_ASKS`): one key alone fills no
  container. When no standby works, it looks again after 30 seconds: that ends at the starter, and starts none.

## As its router is back

The machine asks that one again, and the standby for no more jobs. What it runs for the standby it runs to its end, and says how that
goes there still: the standby takes no new push meanwhile, waits for it as for a job on a cloud, and gives all back together
(docs/plan/standby.md › One holder at a time). A job that has ended is in the router's list with its log, as that machine's, and
one that waited there still is started by the router.

It is the same when the router says otherwise as it is back: once it has removed the machine, the starter lets it in no more, and
its job ends there after 10 minutes with no answer. One that is paused meanwhile, or may not have the repository any more, goes on with
what it runs, as it does for its router (docs/plan/limits.md): what is said then holds for what comes next.

## The machines, in order

1. What the machine checks (done): `src/ownjob.ts`, and a worker that asks there what to run.
2. The setting, the key and the way through the starter, and what the router tells its machines (done).
3. A machine that asks both, a standby that gives to those that ask, and what happens as the router is back (done).

It was tried whole in `test/askstandby.test.ts`, with the agents of three machines and a starter in one process. With a real phone and a
closed lid it is still to be tried.
