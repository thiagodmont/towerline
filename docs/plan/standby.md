# A standby for a router that is away

Part of [the plan](../PLAN.md). Read it before you change `towerline router`, or what an agent does with the jobs from before it started. What Cloudflare runs is docs/plan/cloudflare.md.

## The standby (TOW-28)

A router is often a laptop. While it sleeps no push is heard, no job is given out and no status is posted, though the clouds
are awake. So a second Towerline, the **standby**, takes over while it is away, and gives everything back once it returns.

Decided with the owner on 2026-12-26:

- **The same program.** The standby is the Towerline that is released, with no slot of its own (`slots: 0`), in a container.
  A router written again for a host's own runtime would be a second one to keep: two schedulers, two sets of rules on
  targets, locks and limits, and every provider made twice.
- **The user's own computer stays the router.** The standby works only while that one is away, and is stopped otherwise.
- **`targets` means what it always did.** `[local, instabox]` goes to a box while the computer is away. `[local]` waits for
  it, and never runs on a cloud.
- **Everyone hosts their own**, in their own account. There is no shared service.
- **Cloudflare is the one host**, behind an interface, as the providers of boxes are. Another name is refused, saying so.

No host has a standby yet: › The standby, in order says what comes when, and what is done.

### Three parts

- **The router**: the user's computer. It tells the starter that it is there, and what the standby would need.
- **The starter**: a small program that is always there, on the host (on Cloudflare, a Worker with one Durable Object). It
  hears from the router, starts and stops the container, and keeps what must outlive it. It knows nothing of targets, locks,
  jobs or git: were a rule about those needed there, the design would be wrong.
- **The container**: Towerline's agent as a standby. The starter speaks to it by running commands in it (`towerline standby
  …`, JSON on stdin and stdout), so it has no open port.

What decides when to start, stop, save and hand over is one module (`src/starter.ts`), with no word of Cloudflare, and the
router's half of it another (`src/holding.ts`). What is a host's own is only how to start, stop, run and keep (`Host`). `bun
test` runs both against a world with its own clock, where at random the computer sleeps and wakes, containers go, answers are
lost and the starter is put away in the middle of a step. There no push runs twice, the last one of each branch runs or is
said to be `lost` (its container went as it was being started), and the two hold them at once only while no starter answers.

### One holder at a time

The unit is a **push**: a commit on a branch, with all the jobs of its set. A push is the router's or the standby's, never
both's. Not a job: a set's jobs need each other's outputs, and two routers would each have half of them.

- **The router says it is there every 30 seconds** (one request, over https), with: its version, its cloud targets, and of
  each repository it watches the project, the address, its `watch:` and the last head it dealt with on each branch. The
  labels of its machines too.
- **Silent for 2 minutes, it is away.** The container starts, and deals with the heads that are newer than those.
- **What the starter answers is good for less than that**: 105 seconds from when the router asked, by the clock that goes on
  as a computer sleeps. So the router stops taking pushes before the starter calls it away, and one that slept finds that its
  time ran out before it does anything.
- **Back, it waits a minute** before it takes new pushes again: a sleeping laptop wakes for a moment now and then. The
  standby is told to take none with its next look, as the one under way may last 20 seconds more. Silent again within the
  minute, the standby goes on.
- **After that minute new pushes are the router's**, once the standby said that it takes no more. With that answer come the
  heads the standby dealt with, which the router takes on before it looks at any branch. Each time a standby begins to take
  pushes is a **round**, with a number: the router says which one it has the heads of, so that a word of it from before it
  slept, come late, changes nothing.
- **What the standby did goes back at once, whole**, as soon as no job of it runs on a cloud. The router keeps the jobs, the logs
  and what they gave, and runs what is left of each push (› A restart). Not push by push: what goes back is the standby's
  state, in one last copy after which it does nothing, so no push can be in two places. From when it is asked, it starts no
  job, also none that waits: the wait is that of the jobs that run, and of how they ended being said on the code host. The
  container stops then.
- **The starter keeps it until the router says that it has it.** From when the router asked for it, it is that one's: it may
  have it, though it never says so. Before that, a router that leaves again finds the next standby going on from it.
- **A container that is gone is started again** from the last copy, unless the router is back: then that one goes on from it.
  A look that fails is tried twice more first, and what can't be started is tried ever less often, every 5 minutes at most,
  and at once when the router is back.
- **The router never depends on the starter.** With no answer for a minute, it goes on alone. And after 10 minutes it takes
  pushes though the standby can neither be asked nor stopped.
- **Before either starts a push it didn't see come**, it asks the code host whether the commit has a `towerline/…` status
  already: the other started it, then. A push that is in its own queue is its own, whatever status it has. This is for when
  the two can't hear each other, and for a push that the router took in the seconds before it slept.
- **While both may take a push, the router lets it lie for 45 seconds first**, and runs it only if it still has no status: the
  two look every 30 seconds, and in the trial they looked half a second apart, so both ran it. The standby starts at once. A
  push still runs twice when its first status takes longer than that to be there: that is accepted, and said in the docs.
- **Locks and limits are each one's own**: while the last jobs of a standby run, the router may start one with the same lock.
- **What is run on the computer itself** (`towerline run`, a pre-push hook) is always its own: someone sits there.
- A push whose jobs ran on the router as it fell asleep stays the router's. The standby takes none over in the middle.

### What the two say

The router's side is `src/beats.ts`, the starter's `src/starterapi.ts`, which answers a web request with nothing of a host's
own in it. The router is the one who asks, always:

| Request                        | What it is                                                                       |
| ------------------------------ | -------------------------------------------------------------------------------- |
| `POST /beat`                   | "I'm here", with what a standby would need: whose the pushes are, and what waits |
| `GET /parcels/<id>`            | what a standby gave back: its last copy                                          |
| `GET /parcels/<id>/logs/<job>` | the log of a job of it                                                           |

- **`starter.json`** in Towerline's folder says where the starter is, and the key (`towerline router add` writes it). It is read
  at each beat, so it counts from the next one on. With none, nothing of all this happens.
- **A beat is said early** when a head was dealt with, or a copy taken in: what the starter doesn't know can run twice.
- **What the router says of itself is left out where a standby couldn't read it**, so that the rest still has a standby: a
  repository with no address, with a line in the agent's log, and a machine that never connected, with none. A project whose
  folder doesn't open for a moment is said as it was last. The heads that a standby dealt with are kept for it by its address,
  and the runs that come back are tried for ten minutes, until it opens.
- **The answer is dealt with beside the beats**: a copy that takes a minute to come mustn't make the router seem away.
- A starter that knows the key and has a parcel no more says so (410), and the router asks for it no longer.
- **What a container starts from is made while the router is there** (`Host.prepare`): one that is needed can't wait for it. At
  once for another version of Towerline and for a starter that was sent again (`Host.sent`), then once a day, as a host may lose
  it. One that fails is tried again after a minute, then ever less often, once an hour at least. The answer to a beat says for
  which version it was made last and, when it wasn't, why (`prepared`): without that no one would know before the computer is
  away.
- **The keys are tried with it** (`Host.tries`, TOW-112), for the same reason: a token ends, is revoked, or doesn't have a
  repository that is watched since. Each hour while it isn't enough or GitHub didn't say, and at once when the router's
  repositories are others. The answer says for which it isn't enough, why, and when it ends (the router's `missing`). A standby
  isn't told of those: they are tried again right before it starts. None starts when that leaves none, until an hourly try says
  otherwise, the router there or not.

### What it runs

- **It hears pushes as `watch:` does**: `git ls-remote` every 30 seconds, by the address, since it has no working tree. A new
  head is fetched into a clone of its own and run as a push from a runner is (docs/plan/machines.md › A push from a runner):
  the commit's own settings, its set, its statuses. Only the repository's own branches, never a fork's pull request
  (that is TOW-78).
- **Without a hook on the computer that pushed**: a project that only has a pre-push hook, and no `watch:`, has nothing for a
  standby to hear. `towerline router status` says which projects those are.
- **A job for the user's own machines waits.** They count as machines that are away, so it isn't refused as with `slots: 0`: its
  status is pending, and says that it waits for the computer. So do the jobs that need it. One whose label none of the
  machines has fails as it does on the router (docs/plan/labels.md › Where it goes).
- **A push that only waits for the computer keeps no program there.** A run is a program for as long as it goes on: 36 to
  80 MB each, which would fill the container with ten to twenty branches. Once all that is left of it waits for the
  user's machines, for a second, it says so to the agent (`rests`) and ends, as if it had been cut short. The agent leaves
  it as it is (docs/plan/commits.md › A run whose process is gone), also after the container was started again, and its
  router finishes it. Meanwhile its statuses say what they did, `towerline wait` keeps waiting, and `ls` has its jobs among
  those to come, for that machine. A newer push that has its jobs ends it.
- **The user's other machines wait too.** They connect to the computer that is their router, and not to the standby.
- **`local` is the router's machine there**, and `machine` the others of the router: known by what the router said of each
  (its system, processor, slots, labels, whether it makes containers), and never there. So each job is placed as the router
  would place it, whatever the container is, and the router finds the same targets on a job that it gets back. What makes
  an agent a standby is `standby.json` in its folder, which says whom it stands in for.
- GitHub is the one code host it can read, over https with a token. A repository elsewhere is said, and not watched, and so is
  one that its login may not push to (› What protects the standby).

### What is kept, and where

The container's disk is lost whenever it stops. Of Towerline's folder:

| What                                              | On the starter                                                             |
| ------------------------------------------------- | -------------------------------------------------------------------------- |
| `state.db`: the jobs, the runs and what they gave | kept (a copy made with `vacuum into`, as the agent runs)                   |
| `watched.json`: the heads dealt with              | kept. Without it, a push that came as the container restarted is never run |
| `celesto/`: the computers asked for               | kept: nothing else says whose they are                                     |
| `logs/`                                           | kept once a job ended, the last 1 MB of each                               |
| `config.json`                                     | made at each start, from what the router said                              |
| `pushed/`, `mirrors/`, `checkouts/`, the sign-ins | made again                                                                 |
| `files/`: what jobs kept (`towerline files`)      | not kept in the first version: `files` says so                             |
| `machines.json`, the certificate                  | none: a standby lets no machine connect                                    |

- **It is filled before its agent starts**: `towerline standby load` takes whom it stands in for and the last copy, and makes
  the folder. It takes no path from them, and refuses a folder that has a queue, and a job whose id isn't one that Towerline
  makes. The logs of jobs that ended stay on the starter: nothing in the container reads them.
- **It is saved as it changes.** The starter runs `towerline standby look`, which answers at the first change or after 20
  seconds, takes the copy then, and says with its next look which one it has (`has`). The same look says in which round the
  standby takes new pushes (`take`), if at all, and whether it gives its work back (`hand`), and hears whether it takes one
  still (`takes`), in which round it last did (`took`) and whether something runs on a cloud (`quiet`).
  So the starter needs to know nothing else of it, and a standby that nobody looks at does nothing outside.
- **Nothing leaves the container before it is saved.** A standby starts no job on a cloud, asks for no computer and posts no
  status until the copy that says so was taken: a second or two each time. So whenever the container disappears, what
  was done outside is in the copy, and what isn't in the copy was never done. Without it a job found waiting, that had
  started since, would run twice (a deploy, say), and a push whose status is its own would look like the router's.
  One gate has them wait (`Saving`, `src/saving.ts`), and an ordinary agent has none: a start, a computer asked for, a
  status, and a box deleted, which would leave a job that passed looking `lost`.
- **What is lost is one job's start**: one that was asked for, and whose place wasn't saved yet, is `lost`, and its status says so.
- **A restored queue isn't a copy.** An agent leaves alone the jobs of a queue that was copied (docs/plan/agent.md › The local
  agent), as the one it is from may run. Here there is none: the starter has one container, and makes sure it is gone before
  it starts another. Only `towerline standby load`, which the starter runs before the agent, says so. A folder copied by hand
  is a copy still.

### A restart

An agent that starts again can't see the jobs from before: it ends those that waited, and those that ran here. For a standby,
whose host may restart it at any time, that would lose pushes. It isn't good on a computer either: one that crashed left half
of a push's jobs never run. Two changes, for every agent:

1. **It follows on the jobs that a cloud runs** (TOW-102, done: docs/plan/targets.md › Cloud targets). It keeps what they gave,
   too, for the jobs that need them. One whose place isn't known is `lost`: it may have run, and nothing that may have run is
   ever run again by itself.
2. **It finishes a run whose process is gone** (TOW-103, done: docs/plan/commits.md › A run whose process is gone). On a
   computer, the run's process outlives the agent and says itself again within 15 seconds. In a container it is gone too.
   Once nothing of the run goes on, the agent goes on with it: what never started, or only waited, runs, and whatever ended
   has ended, however it did.

The same second step is how a push goes back. The router takes in the standby's jobs and runs beside its own (`takeBack`), with
the logs, each once however often it is given, and finishes the runs:

- What only waited there is over, and what is left of the push runs from the project's own folder here, with what the
  others gave. Its commit is fetched first: this computer may never have seen it.
- A job that runs on a cloud still, as its container went before it could give its work back, is followed from here.
- A push of the same branch that the router ran meanwhile is newer, though what comes back came later: it has the jobs.
- **Only the run of a branch's head goes on**, as the router's own look would run that commit alone, and once. What an older push
  has left is over, and its statuses say so. The same goes for a job that is run again (`rerun`).
- A run counts as old (a day) from when it came back. On a standby none is: it waits as long as the computer is away.

### What protects the standby

- **The keys** (GitHub's, the providers') are secrets of the user's own Cloudflare account, given to the container alone.
  Cloudflare shows them to nobody, but whoever may change Workers in that account can have one say them, and each program in the
  container can read all of them, the providers' command lines too. `add` says so before it asks for one. The guide says the
  least each needs: for GitHub, a fine-grained token for the chosen repositories, with contents to read, commit statuses to
  write, and actions to write only if `github` is among the targets.
- **The starter's address is public**, and takes one thing: what the router says, with a key made by `add`, of which the starter
  has only the hash. A wrong key gets the same answer as an address that isn't there. What it takes is checked and bounded.
- **That key can't have another's code run.** The standby takes only a repository that its GitHub token may write to: any token
  can read a public one, and a stranger's would run its jobs on the user's clouds, for the user's money. Who has the key
  could have the standby start, run a set of those repositories again, and read its jobs' logs. `add` alone keeps the key; `remove`, then
  `add`, makes a new one.
- **What comes back can't have another's code run on the computer either**, whoever changed it where it was kept
  (`src/takeback.ts`). The copy is a file of SQLite's, whose tables can have a program in them: they must be Towerline's own, word
  for word (`tablesOf`), before a row is read. The rows go into a state made here, and each job and run is checked there as one
  that any machine sends is, and none of a time to come. It is of a repository that this router told its standby of
  (`told.json`), or left out: no status is posted for another. There are bounds, by what is here already: 1,000 jobs of a commit,
  50,000 in all, 512 MB (`MOST_HERE`). Copies come one after the other, so bounds on each alone would hold nothing.
- **A run given back is one that this router's own watcher would have begun**, or it is left. The router makes its command itself.
  The branch is one that the folder's own settings watch, as anyone who may push a branch writes that one's settings. The commit is
  its head, asked of the remote by its name: the middle of a merged pull request is on the branch too, and nobody looked at that
  one alone. The set is the one that the commit's settings name. `rerun` asks for the head too: each job given back is marked.
- **How a job ended there, and what it gave, is believed**, as it is of a job that a cloud ran: the jobs of the computer that
  need it go on with that, and its outputs are in their scripts. So whoever may change what runs in that Cloudflare account
  could have such a job do what they want. `add` says so before it is told to go on.
- **What can't be used is left out**, and said: a copy that is refused would be each time, and those after it were never given.
- **A starter that keeps the pushes** is as one that doesn't answer, after 15 minutes. Its answers are read up to 16 MB, and what
  was given back up to 256 MB. Whoever has the standby's token can still have a push not run, by a status of Towerline's on it.
- **No job's code runs in the container**: it has no slot. It reads settings and git objects of the user's own repositories.
- **It can't be reached**: no port, and nothing of it is on the internet.
- A security review of its own comes before the release.

### The standby, in order

Each is a card, in one or more pull requests. The first two are good for everyone, with no standby.

1. An agent that starts again follows the jobs that run on a cloud (done).
2. It finishes a run whose process is gone (done).
3. The standby and the handover, tried on one computer: two folders, two agents, and a host made of a process. First what
   waits until it is saved (done), the jobs that wait for the user's own machines (done), how the standby hears pushes and
   gives its copy (done), the rules of who holds the pushes (done), how the router takes in what it gave back (done), and
   what the router and the starter say to each other (done).
4. The starter on Cloudflare: what runs there (done), then `towerline router`, which sets it up.
5. The menu bar and the dashboard: which of the two routes, and what ran meanwhile. A mockup first, for the owner's yes.
6. The guide, a setup from nothing as a new user would, and the security review.

Done when, with the computer asleep, a push runs on a cloud and its status is on GitHub; a restart in the middle loses nothing;
and the computer shows it all once it wakes.

**Later, if the cost matters**: a container that starts in a second needn't stay up. It could look each minute, and stop when
there is nothing.
