# A standby on another machine of yours

Part of [the plan](../PLAN.md). Read it before you change `towerline router add <machine>` and `use`, or `src/hosted.ts`, `src/hosting.ts`, `src/machinehost.ts` and `src/standbychanges.ts`. What a standby does is docs/plan/standby.md, and how it routes for good docs/plan/cloud-router.md.

## One mechanism, another host (TOW-129)

A user with a machine that is always on (a small Linux server, a Mac in a drawer, a phone on its charger) has no need of Cloudflare to have
jobs routed while their computer sleeps. **That machine hosts the standby**: the same starter, which hears the router and starts and stops
the same Towerline as a standby, with that machine as its `Host` in place of a Worker. So all that is there for Cloudflare is there for it,
with no second way for anything: it takes over while the router is away, gives everything back, is handed the pushes, and routes for good
when its user chooses that (`works`).

Decided on 2026-12-28, as the owner left it to be decided (TOW-129's three questions):

- **The router doesn't move.** Its settings, its queue and the machines that joined it stay where they are; the other machine is told what a standby is
  told. A true move would have every machine join another router, with new keys, and leave two half queues if it is cut short.
- **How the other machines learn of it**: as of any standby (docs/plan/standby-machines.md), from their own router, over the connection that both have checked.
- **What becomes of the queue**: what a hand-over does with it, one way and back (docs/plan/hand-over.md, docs/plan/cloud-router.md).
- **Whether a machine may see or change its router's**: no more than before. What the standby runs is seen on the router's computer, where all is set.

**One standby is in use, and the other stays set up.** A user may have one on Cloudflare and one on a machine, and chooses between them as
between who routes, back and forth, without typing a key again. Two in use would each think that the router is away. So
`starter.json` has the one in use, and the other in its `aside` (`src/starterfile.ts`): that one's starter was told that it stands in for nobody,
and said so, before it was put there, or never heard of this router at all. Changing over is: the one in use is told so, what it did
comes home, the two change places in one write, and the other is told that it takes over. Meanwhile `starter.json` has it as `idle`, beside what its user
asked of it (`paused`, `lent`, `works`), which so stays: cut short before they changed places, the one before is in use as it was, also once the next
agent starts after one that was killed; after that, the other one is, and only the wait for it to be ready was cut short. A pause is of whichever is
in use. One that is paused, or has the pushes (`lent`), isn't changed over: what its user asked for of it would be over with it, unsaid.

## What the machine that hosts it has

`src/hosting.ts`, in that machine's own agent, for as long as its router wants it:

- **A folder of its own**, `hosting/`: the hash of the router's key, a certificate, the starter's `texts/`, each on the disk before what it
  says is done, and `home/`, the standby's `TOWERLINE_HOME`. It goes whole when it is over, and when the machine leaves its router, which it knows by its own key there.
- **A server** on the port of Towerline at each address that the machine has, over TLS 1.3 with that certificate, which answers what
  a starter answers (`src/starterapi.ts`) and nobody without a key: a stranger's request is refused by its headers, and said in the log
  as a router says one (docs/plan/joining.md › What protects it). A machine that has a router listens for no others, so the port is free. Its
  addresses are looked at every 30 seconds, and where it can't listen it says why.
- **The host** (`src/machinehost.ts`): texts are files, a wake is a timer, and the container is an agent, a program of its own. Its folder is filled
  as `towerline standby load` does, and it is asked over its socket, with no program between them.
  - **Gone for sure means every program with that folder in its environment, and all that those started** (`src/programs.ts`): the agent, its runs,
    their git. A Mac's `ps` and Linux's `/proc` say so of their user's programs, but a Mac not of the system's own (its `git`). They are ended until
    none is left, since a run that finds no agent starts one. An agent that isn't found so as it starts is ended, and the standby said not to work.
    Whoever works in that folder by hand (`TOWERLINE_HOME`) is ended with it. What isn't found is a program whose own environment doesn't say the
    folder, once the one that started it is gone: nothing that a standby runs clears it, so that is a Mac's own `git` whose run was killed alone.
  - **It ends with that machine's agent**, also for an upgrade of that one: the starter goes on from the copy that it kept, and the jobs on a cloud go on,
    as when a container went. What an agent left that was killed is ended as the next one starts. So no standby is there that nobody
    asks, and none of another version.
- **It sleeps too, perhaps**, with its container, or was off. The starter would find its router silent for hours, though only it slept, and
  start a standby at once. So a host says since when it is awake (`Host.awake`; Cloudflare's always is), and until its router is heard, or
  was silent for 2 minutes since then, the starter starts none, and one that is there takes no push. One that woke before its
  first look finds the status of what the router ran meanwhile, as whenever the two can't hear each other. The world of docs/plan/standby.md › Three
  parts has a host that sleeps too.

**Its version is the machine's own.** A standby has its router's version, and here there is one alone: another is said, with how to upgrade
it, and none starts. A machine that upgrades itself with its router is right again by itself (docs/plan/machines.md).

**Its sign-ins are the machine's own.** Nothing is sent there, no key and no token. As its container starts, the machine's agent puts into that one's
environment, and nowhere on the disk:

- **GitHub's token**, as `GH_TOKEN`: that agent's own `GH_TOKEN` or `GITHUB_TOKEN`, else what `gh auth token` says there. A standby reads
  the repositories with it over https, whatever a project's address is (`src/load.ts`), and it is what `Host.tries` tries, as on Cloudflare.
- **Each cloud's key**, by the variable that a standby looks for it in: the one saved there or that agent's variable, read by that agent, so that
  a standby opens no Keychain. With none, a cloud's program has the machine's own sign-in, as its `HOME` is the same. One that is saved there and can't be
  read is said so in the standby's `keys.json`, with no key: it uses that cloud with no other sign-in, which may be another account's (docs/plan/targets.md › Providers' keys).

What lacks is said on the router: for which repository, for which cloud, and what to do on that machine.

**It hears of every project**, so a machine that is limited to some is refused as the host, and one that hosts can't be limited: what a router
doesn't tell a machine of others' jobs (docs/plan/limits.md), a standby would. One that is paused may host: a pause is of the jobs it is given.

## How it is asked for

Over the connection of that machine to its router (`POST …/next`, `src/link.ts`), as it is told of a standby:

- **The router keeps what it wants** in `host.json` (`src/hosted.ts`): which machine, by what doesn't change with its name (`Machines.standbyId`), and the
  starter's key. It says that key's hash to that machine alone, `host: { hash }`, and `host: null` to any other. A machine that hears null deletes what it hosts,
  so a router that can't read `host.json` says neither, until its user has that machine removed as the host.
- **The machine says what it hosts** with each ask, `hosts: { hash, addresses, cert, celesto }`, with what is wrong there as `why`, or null. `celesto` has the hash of
  each key that its standby has asked Celesto with, by which the router knows which computers are its own: kept there in `hosting.json`, as the key may be another while the router is away. A Towerline from before this says nothing,
  and `towerline router` says that it is to be upgraded.
- When both have the same hash, the router writes `starter.json` with the addresses, the certificate and the key, and from there on it is a standby
  like any: in use when there is no other, and else aside. Another address of it is news in the same way, and the other machines hear of it from their router.
- **The end**: the router deletes `host.json` first and then its starter, and an agent that starts between the two does the rest. It took the work home before
  (`idle`, as for changing over), so a machine that can't be reached is only let go by `--force`, and hears it when it is back. The machine that
  hosts can't be removed or limited meanwhile, nor can all of them (`machines remove --all`): the router's certificate is another after that, so that machine would hear
  nothing, and go on with the standby by itself. One that was let go while it was away, and then removed with all, is said to be one to see to there.
- **A machine that leaves its router** hosts nothing from then on. `hosting.json` has the hash of the key that it has at the router it hosts for, so one that joined
  another while its agent didn't run knows it as that starts.

**The router's agent does it, not the command** (`src/standbychanges.ts`): a change takes a while, as nothing of what a standby did may be lost, and
a terminal and the dashboard both ask for one and read how it goes, a line at a time (`/v1/router/standby`). There is one at a time, also with what
sets one up on Cloudflare (`cloudflare.lock`). Ctrl-C stops it, by when it began, and so does the agent's end: until the two have changed places, nothing is changed then. A machine that is asked to host one,
and hasn't begun, is asked no more after Ctrl-C, and still after the agent's end. An upgrade of the agent waits for it.

**The certificate is pinned** (`src/starterlink.ts`): `starter.json` and what the machines are told of the standby (`ToldStandby`) have it, and no authority's is
taken in its place. The first of its addresses to show it is asked, and again until it doesn't answer: that request fails, as it may have been heard,
and the next looks at all of them. A machine whose address changes while the router is away is found again by the others over Tailscale alone, or
once the router is back and tells them.

**No question on that machine.** A router can have it run anything as its user already (a job is a command), so that it hosts a standby is no new power. What is
new is said to the user on the router before they agree: it listens on its networks, it uses its own sign-ins for this, and whoever has that
machine can do what docs/plan/cloud-router.md › What whoever has the Cloudflare account could do says.

It asks its own standby for jobs too, without `standby on`: that setting is for a machine whose jobs would come from elsewhere. So with its own put aside,
and the one on Cloudflare in use, it asks none: it knows its own by the certificate.

No machine is called `cloudflare`, however it is written: that is what the commands and the pages call the other place.

## In order

1. A starter that is reached by a pinned certificate at several addresses, and the host with its server: tried on one computer, with real programs (#244).
2. The machine asked over its link, and `towerline router add <machine>`, `use` and `remove <machine>`.
3. The dashboard: a machine of the user's among those that can stand by and route (docs/plan/router-page.md › The standby on a machine).
4. A security review, the guide, and a trial with a real second machine, asked for first.
