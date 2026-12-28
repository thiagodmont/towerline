# The standby on Cloudflare

Part of [the plan](../PLAN.md). Read it before you change `src/cloudflare/` or how `towerline router` sets it up. What a standby
is, and who holds the pushes, is docs/plan/standby.md.

## The standby on Cloudflare (TOW-105)

Tried on 2026-12-26 with Towerline 0.31.0 as released, in a container that was deleted afterwards:

- From nothing to an agent that serves: about 1 second. It starts from a snapshot of Cloudflare's own Debian with git and
  Towerline in it (191 MB), made in about 30 seconds. There is no image of ours to build, publish or keep, and setting it up
  needs no Docker.
- Idle, the agent takes 39 MB and 0.05% of a processor. The size for it is `basic` (a quarter of a processor, 1 GB).
- The queue came back whole in an empty container after the first was destroyed in the middle of a job.
- By Cloudflare's price list, with the computer away 12 hours a day: about $3.40 a month for memory and disk, over the $5
  plan, and up to about $1.20 more if its processor were busy a quarter of the time.

The whole of it was tried there on 2026-12-27, from a Mac whose agent was stopped for three and a half hours, with a private
repository, its fine-grained token, and Instabox:

- `add` was done in 58 seconds, the snapshot included.
- A push 22 seconds after the Mac was last there had its first status 2 minutes 9 seconds later: the two minutes of silence, and
  the start. The snapshot had been deleted on purpose, and was made anew meanwhile. The next push had one after 9 seconds.
- Four jobs of up to 50 minutes, each of which needs the one before, ran one after the other with no question from outside: the
  starter's own looks held a container for 1 h 14 min, and the next for 2 h 14 min.
- Between the two, the first was destroyed on purpose in the middle of a look, as a job ran. The next one answered 10 seconds
  later, followed that job to its end, and began the next.
- Back, the Mac had its pushes after 62 seconds, and ran one while the standby still followed its last job. Nine seconds after
  that job's end the Mac had all of it, 10 jobs with their logs, and ran the one that had waited for it.
- `remove` took 10 seconds, and the account was as before: its Workers, containers, snapshots and objects. Cloudflare's list has a
  snapshot for a few seconds more.

Not tried there: a computer that sleeps, as its agent was stopped for this one, Boat's command line, and Celesto. How often Cloudflare restarts a container by itself isn't said in its docs, and
none was seen in that time.

### What runs there

A Worker and one Durable Object, which has the container, a database and an alarm (`src/cloudflare/worker.ts`). The rules are
the starter's (`src/starter.ts`): `src/cloudflare/host.ts` is its `Host`, and says only how this one starts, stops, runs and
keeps.

- **It tries the GitHub token itself** (`tryToken`, `src/githubtoken.ts`), as `add` does, with GitHub's API: › Setting it up.
- **It is Towerline's own source, as it is.** It imports nothing of Bun's, Node's or Cloudflare's: of the last it declares what
  it uses, so a test stands in for it. One checks that all of it makes one file that needs nothing else.
- **The Worker wakes the object for its router and that one's machines alone.** It looks at the key itself: whoever else finds the address gets the same
  404 as from one that isn't there, and costs next to nothing.
- **Nothing is in the starter's memory**: it is put away between two looks, 20 seconds apart. What it keeps are texts, in the
  object's database, in parts of 1 MB, as a row takes 2 MB at most. A text is written whole or not at all, and is on the disk
  before the next thing is done.
- **The alarm is the clock.** A step that is cut short is called again by Cloudflare, six times at most. In case it isn't, the
  alarm is set for 20 minutes later before each step, and taken back after one that asked for no other.
- **The starter holds the container, and ends it.** `destroy` is said to be done only once it is gone, so there are never two.
  The host's own idle timeout, 10 minutes, is only for a starter that fails. `monitor()` is not used: while it waits, it holds
  the container for up to 15 minutes.
- **A new version of the starter leaves a running container alone.**

### What the container starts from

- **A snapshot, made by the starter itself** (`prepare`): it starts Cloudflare's own Debian with Node, installs git, `tini` and the
  router's version of Towerline from npm, and the command lines of the providers that have a key (Instabox's from npm, Boat's
  by its own installer; Celesto and GitHub need none). Then it takes the snapshot and ends the container. That takes a larger
  one (`standard-1`) for half a minute, while the router is there: on the smallest it didn't end in time.
- **No key is given to that container**: what is installed is others' code, and the snapshot is kept for weeks.
- **It is made again** for another version of the router's, for another set of providers, and each week while the router is
  there: Debian's packages and the providers' command lines are the newest then, with what was fixed in them. When that
  fails, the last one stays, and a standby that is needed never waits for a newer one. Cloudflare deletes one 30 days after it
  was used last, so none is started from after 25. One that a container doesn't start from is forgotten, and the next start makes it anew.
- **Those before it stay there** until Cloudflare deletes them, five or so: nothing that runs there can delete one, only `remove`
  from here. They cost nothing while Cloudflare's snapshots are in beta (2026-12-27).
- **The standby starts from it with the keys in its environment**, on `basic`. Its first program is `tini`, as the runs that end
  after their parent must be buried, then a shell that waits for a file. The starter fills Towerline's folder (`towerline
  standby load`) and makes that file, and the shell becomes the agent, which has the keys. The commands that the starter runs
  beside it are given none.
- **Git signs in with `GH_TOKEN`** itself, at github.com alone (`src/load.ts`), and GitHub is asked with it for whether the
  token may push, and for the statuses (`src/githubapi.ts`): `gh` isn't there.
- A router that runs from its source (a developer's) has the version that was released last, as `package.json` says it, and its
  standby gets that one from npm: not the same code, then.

### Setting it up

```sh
towerline router add cloudflare   # asks for the keys, says what it costs and where they are kept, then sets it up
towerline router status           # which of the two routes now, since when, what waits for this computer
towerline router pause | resume   # it takes over no more; it does again
towerline router hand-over | take-back   # it takes the new pushes now, though this computer is there; no more
towerline router remove cloudflare
```

- **`status` is what the agent knows** from the last beat's answer (`Beats.view`): whose the pushes are, how the standby is, and
  which projects it doesn't hear: those that watch no branch, whose code host Towerline doesn't know, or whose settings can't be
  read. An agent that has just started asks its starter first.
- **`pause` and `resume` are kept in `starter.json`** (`paused`), and said with a beat at once. With no answer they stay kept, and
  the next beat that is answered says them: the command says so, and exits 1.
- **All of it goes through Cloudflare's own command line** (`wrangler`, 4.177.0 or later, signed in by its user; `src/cloudflare/wrangler.ts`),
  as the other providers are used through theirs. It runs in a folder of its own, which is deleted at the end, its log too, and is
  given of the environment only what it signs in with and finds its way by. **In that folder is a small `wrangler.json` with the
  account**: without one it takes a settings file of a folder above, whose account goes before the one that it is told. What an
  `add` that was killed left there, with the keys, the next one deletes, or the agent as it starts, once it is an hour old.
  The one thing it has no command for is a container's snapshots: Cloudflare's API is asked with the token that it says
  (`wrangler auth token`).
- **`add` sends the source that is in Towerline's program** (`src/cloudflare/sources.ts`), so the starter's version is this one's.
  The container gets the router's. `status` says when the starter is from another version, and `add` again sends this one's.
- **What it looks at first**: that this machine is a router, that it watches a branch that a standby could hear, and that a cloud
  target is on, with a key for one at least (GitHub's machines need none but the token). Then it says what it makes, what that costs, and which projects it hears, and asks.
- **The keys** have the same names there as here have by default (`CI_INSTABOX_KEY`, …), and GitHub's is `GH_TOKEN`: all are secrets
  of the Worker's, as is the hash of the router's key (`KEY_HASH`). They are taken from this machine's variables, or typed and not
  shown, and go to wrangler in a file that only its user can read, for as long as that takes. No argument and no variable has one.
- **GitHub's is a token of its own** (`CI_GITHUB_KEY`, or typed), never the user's `GH_TOKEN`, which may do far more. `add` tries it
  as soon as it has it, and asks again for a typed one that is good for nothing: its owner, who saw nothing appear as they pasted
  it, couldn't tell whether it had arrived (the first set-up by the guide, 2026-12-27). It is tried with each repository: that its user may push there, that it reads the code, and posts a status (for a commit that no
  repository has, so that none is made). With `github` on, that it may start a workflow too (`STARTS`): one that isn't there, so
  nothing starts. Tried with GitHub on 2026-12-27: `permissions.push` is what the token's user may do, also for a public
  repository that the token doesn't have; the status is refused with a 403 there, and with a 422 where the token may post
  one. It says when the token ends with every answer (`github-authentication-token-expiration`).
- **It goes on with the repositories that the token is enough for**, and says which it leaves out: a fine-grained token is for one
  owner's, and with several owners there would be no standby at all. The starter tells the standby of no others
  (docs/plan/standby.md › What the two say). When a new one is good for none, `add` makes nothing.
  One that is kept can't be tried from here: what it lacks is said, and tried anew there as it is sent.
- **`cloudflare.json` says what there is** (the account, the Worker, the version, and what Cloudflare calls its containers), from
  before any of it is made until all of it is gone. So `add` or `remove` goes on from wherever one before it was cut short. The
  version is this one's only once the Worker was sent.
- **Of each key there it says the end, and when it was sent** (`keys`, the last 4 letters, as `towerline keys` does): Cloudflare gives none
  back, and a person must know which one to revoke. It is written once the key is there; one whose sending failed may be either
  of the two, so nothing is said of it then. `router keys remove` deletes one, never the GitHub token's or the last that a job could run with.
- **One at a time changes what is there** (`cloudflare.lock`): two commands, or a command and the dashboard, would each write what it
  knows over the other's.
- **The work is apart from who asks for it**: `setup.ts` looks, sends and deletes, and `command.ts` asks a person in a terminal.
- **It stops when it is told to, at a question too**, and leaves no key behind.
- **Sent again**, it keeps the Worker, the key, a pause, and each key that isn't given anew. Those of a cloud that is off now are
  deleted. It ends once the starter says that a container could start (`prepared`), or why none could. **Each sending has a name of
  its own** (`SENT`, a variable of the Worker's), and what the starter says is of one: the Worker before it can answer for a
  while still, and what was prepared for it was for other clouds, maybe, or failed for what is right now.
- **`remove` deletes what `add` made**: it pauses the standby, waits until its jobs ended and what it did is here (`--force` doesn't
  wait), and forgets the starter. Then go the snapshots, the containers, the Worker with all that it keeps, and any snapshot that
  was made meanwhile. A snapshot is found by its application, so none of another Worker's is touched.
- **For a Towerline that isn't released**, `TOWERLINE_NPM` says what npm is to install there in place of the released one. An
  address can have another the next time, so what a container starts from is then made again for each sending.

### On the dashboard

The Router page sets a standby up, changes its keys and deletes it (TOW-128): what `towerline router add`, `keys` and `remove` do,
without their terminal. `src/cloudflare/onpage.ts` does it in the agent, `src/cloudflarepage.ts` draws it, and the page is
docs/plan/router-page.md › The standby on Cloudflare, on its page.

- **The same work as the command's** (`setup.ts`), with the agent's own answers in the place of its socket's. Signing in stays with
  `wrangler login`, in a terminal: the page says which commands to run there, and looks again when it is asked to. When its user has several
  accounts, it asks which.
- **A key that is typed is in the agent's memory alone**, until it is sent, given up, or nobody was at the page for 15 minutes. It is
  tried first: the GitHub token by what GitHub says of each repository, a cloud's key as `towerline keys set` does. What the page is told of
  one is its last 4 characters, and an answer never repeats what was asked. The agent stopped, they are typed again. Outside the agent
  one is where its cloud's own program takes it as it is tried, and in a file that wrangler reads as it is sent: a folder only this user
  reads, removed after. One that an agent left as it was killed is deleted as the next one starts.
- **No key is taken from the agent's environment**, nor from those that are saved here: the command takes a variable without a
  question, and says so to who started it, but nobody sees what a service has. The standby's keys are its own, so that each can be ended
  alone. `CLOUDFLARE_ACCOUNT_ID` and `TOWERLINE_NPM` count as for the command.
- **One piece of work at a time**, which goes on when the page is left: its lines are the command's, and how it ended stays until somebody
  read it. "Stop" is the terminal's Ctrl-C, and the agent that stops ends it so too: `cloudflare.json` has it go on from there. The command
  and the page wait for each other by the same lock. An agent that leaves by itself, for an upgrade say, waits for it, as for a job
  that runs.
- **What is sent goes to the account that the page shows**, said with it, as another page may have chosen another; and only while what is there is what was seen: set up in a terminal
  meanwhile, it says to look again.
- **Whoever has the dashboard's key can do all this.** They can put a key of their own there, so that the standby's jobs run in their
  account, or delete the standby. They can't read a key, nor choose what the Worker runs, nor name another address for it. The same
  key could already put another cloud's key here (docs/plan/router-page.md › A cloud's key).
- **What it can't say**: whether the account has the plan that it needs, as wrangler doesn't. The page says that it needs one, and what
  Cloudflare answers without it.
