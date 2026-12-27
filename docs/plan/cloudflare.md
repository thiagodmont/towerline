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

What is there already: the code that runs on Cloudflare (› What runs there), tested here against a stand-in. `towerline router`,
which sends it there, comes next.

### What runs there

A Worker and one Durable Object, which has the container, a database and an alarm (`src/cloudflare/worker.ts`). The rules are
the starter's (`src/starter.ts`): `src/cloudflare/host.ts` is its `Host`, and says only how this one starts, stops, runs and
keeps.

- **It is Towerline's own source, as it is.** It imports nothing of Bun's, Node's or Cloudflare's: of the last it declares what
  it uses, so a test stands in for it. One checks that all of it makes one file that needs nothing else.
- **The Worker wakes the object for its router alone.** It looks at the key itself: whoever else finds the address gets the same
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
- **It is made again** for another version of the router's, for another set of providers, and once it wasn't used for 25 days:
  Cloudflare deletes one after 30. One that a container doesn't start from is forgotten, and the next start makes it anew.
- **The standby starts from it with the keys in its environment**, on `basic`. Its first program is `tini`, as the runs that end
  after their parent must be buried, then a shell that waits for a file. The starter fills Towerline's folder (`towerline
  standby load`) and makes that file, and the shell becomes the agent, which has the keys. The commands that the starter runs
  beside it are given none.
- **Git signs in with `GH_TOKEN`** itself, at github.com alone (`src/load.ts`), and GitHub is asked with it for whether the
  token may push, and for the statuses (`src/githubapi.ts`): `gh` isn't there.
- A router that runs from its source (a developer's) has the version that was released last, as `package.json` says it, and its
  standby gets that one from npm: not the same code, then.

Not known yet, and to be shown on Cloudflare: that a container is held for hours (3 minutes were), and a private repository with
a token. How often Cloudflare restarts a container isn't said in its docs.

### Setting it up

```sh
towerline router add cloudflare   # asks for the keys, says what it costs and where they are kept, then sets it up
towerline router status           # which of the two routes now, since when, what waits for this computer
towerline router pause | resume   # it takes over no more; it does again
towerline router remove cloudflare
```

- **`status` is what the agent knows** from the last beat's answer (`Beats.view`): whose the pushes are, how the standby is, and
  which projects it doesn't hear: those that watch no branch, whose code host Towerline doesn't know, or whose settings can't be
  read. An agent that has just started asks its starter first.
- **`pause` and `resume` are kept in `starter.json`** (`paused`), and said with a beat at once. With no answer they stay kept, and
  the next beat that is answered says them: the command says so, and exits 1.
- Through Cloudflare's own command line (`wrangler`, signed in by its user), as the other providers are used through theirs.
- The starter's code is in Towerline's program, so its version is this one's. The container gets the router's version.
- The providers' keys have the same names there as here have by default (`CI_INSTABOX_KEY`, …), and GitHub's is `GH_TOKEN`: all are
  secrets of the Worker's, as is the hash of the router's key (`KEY_HASH`).
- `remove` deletes all that `add` made, in the order that leaves nothing behind, and says what it couldn't delete.
