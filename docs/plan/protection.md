# What protects the standby

What a standby (docs/plan/standby.md) and the account that it is in can do, and can't: to its router, to the user's clouds, and to
their code.

## What it has, and what it takes

- **The keys** (GitHub's, the providers') are secrets of the user's own Cloudflare account, given to the container alone.
  Cloudflare shows them to nobody, but whoever may change Workers in that account can have one say them, and each program in the
  container can read all of them, the providers' command lines too. `add` says so before it asks for one. The guide says the
  least each needs: for GitHub, a fine-grained token for the chosen repositories, with contents to read, commit statuses to
  write, and actions to write only if `github` is among the targets.
- **The starter's address is public**, and takes two things: what the router says, with a key made by `add`, of which the starter
  has only the hash; and what a machine of the router's asks the standby, with a key made of that hash for it alone
  (docs/plan/standby-machines.md). A wrong key gets the same answer as an address that isn't there. What it takes is checked and
  bounded.
- **That key can't have another's code run.** The standby takes only a repository that its GitHub token may write to: any token
  can read a public one, and a stranger's would run its jobs on the user's clouds, for the user's money. Who has the key
  could have the standby start, run a set of those repositories again, and read its jobs' logs. `add` alone keeps the key; `remove`, then
  `add`, makes a new one.
- **No job's code runs in the container**: it has no slot. It reads settings and git objects of the user's own repositories.
- **It can't be reached**: no port, and nothing of it is on the internet.
- **What a commit has is read up to a bound**, by whoever watches its branch: its `towerline.yml` and its workflows alone, a file of
  1 MB, 500 files and 4 MB in all, by the sizes that git says before any is read (`COMMIT_MOST`). One with more runs nothing.

## What comes back

- **What comes back can't have another's code run on the computer either**, whoever changed it where it was kept
  (`src/takeback.ts`). The copy is a file of SQLite's, whose tables can have a program in them: they must be Towerline's own, word
  for word (`tablesOf`), before a row is read. The rows go into a state made here, and each job and run is checked there as one
  that any machine sends is, and none of a time to come. Each text is looked at as JavaScript reads it, as whoever uses it does:
  SQLite takes another of two keys of one name, and a text's length up to its first NUL. It is of a repository that this router told its standby of
  (`told.json`), or left out: no status is posted for another. There are bounds, by what is here already: 1,000 jobs of a commit,
  50,000 in all, 500 of them running still, 512 MB (`MOST_HERE`). Copies come one after the other, so bounds on each alone would
  hold nothing. Their logs take a quarter at most of what all logs may (`LOGS_BACK_CAP`), so three quarters are always this machine's own.
- **A run given back is one that this router's own watcher would have begun**, or it is left. The router makes its command itself.
  The branch is one that the settings of a folder here watch, as anyone who may push a branch writes that one's settings. The commit is
  its head, asked of the remote by its name: the middle of a merged pull request is on the branch too, and nobody looked at that
  one alone. The set is the one that the commit's settings name. `rerun` asks for the same of each job given back, as they are
  marked: a click runs neither another's branch nor a job that only a person starts.
- **This machine does nothing for it with sign-ins of its own**, but for what the standby itself had begun. A job that runs on a cloud
  still is followed only in a box that its provider says is that job's: no script runs in another, and none is deleted
  (`BoxTarget`). Celesto can't say whose a computer is, so a copy says which were asked for. One is taken when it was asked for with
  a key that `router add` gave this standby, the way Towerline asks, for a job that the copy has. `add` writes a hash of each down
  before it sends it (`cloudflare.json`, `starter.json`), and one that was replaced stays there: what it asked for may run still.
  A standby on another machine says itself which keys it had: it may have one of its own for the same account, whose computers this machine must end,
  as nobody else would. So whoever has that machine can have a computer in this one's Celesto account deleted, if they know its id: never one that this machine
  asked for itself. The rest are left out, and said.
- **A job's page** is one on GitHub, or none: its status on the commit leads there.
- **What can't be used is left out**, and said: a copy that is refused would be each time, and those after it were never given.
  After one, the next is asked for a minute later, then twice as long each time, an hour at most. After one that was good the
  starter hears so at once, but once in the time of a beat.
- **A starter that keeps the pushes** is as one that doesn't answer, after 15 minutes. Its answers are read up to 16 MB, and what
  was given back up to 256 MB. Each reason in them is words, cut after 1,000 characters, and shown with nothing that a terminal takes
  for a command: anything else is no starter's answer. Whoever has the standby's token can still have a push not run, by a
  status of Towerline's on it.

## What is believed

- **How a job ended there, and what it gave, is believed**, as it is of a job that a cloud ran: the jobs of the computer that
  need it go on with that, and its outputs are in their scripts. So whoever may change what runs in that Cloudflare account
  could have such a job do what they want. `add` says so before it is told to go on.
- **Their statuses are posted here with this machine's own login**, when the standby hadn't said that it posted them: on any commit
  of the repositories that it was told of, also one that its own token isn't good for. So whoever may change what runs in that
  account can have a commit there say that it passed. That is the same belief, and what a code host requires of a branch
  rests on it.
- **What a machine of the user's runs for a standby isn't**: it works that out itself, from the head of the branch at the code host
  (docs/plan/standby-machines.md › What the machine checks). Only how the jobs before it ended is believed there, and what they gave
  as far as it is one plain word. A machine asks no standby until its user says so on it, and nor does the router's own computer
  (docs/plan/cloud-router.md › What whoever has the Cloudflare account could do).

Three security reviews came before the first release that has it, each by a reader with nothing but the code, who also tried
what they found. What each found is fixed, or among what is believed above.
