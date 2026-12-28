# Handing the pushes to the standby

Part of [the plan](../PLAN.md). Read it before you change `towerline router hand-over`, or `lend`, `lent` and `lies` in `src/`. How a standby works otherwise is docs/plan/standby.md.

## Handed over by hand (TOW-127)

A standby takes over when its router is away. Its user may want that while the computer is awake: to try the standby without
closing the lid, to have the computer for something else, or before leaving with it. `towerline router hand-over` does it, and
`take-back` ends it; so does the dashboard's Router page (docs/plan/router-page.md).

**It is as if this computer were away now**: the same starter, rounds, copies and handing back (docs/plan/standby.md › One
holder at a time). There is no second way for a push to change hands. What differs is only what follows from the router being there.

Decided on 2026-12-27:

- **It holds until it is taken back**, also after the agent or the computer starts again: `lent` in `starter.json`, since when,
  beside `paused`. Never both: `pause` takes the pushes back, and handing over while paused is refused.
- **`pause`, `take-back` and `router remove` all end it.** `router add` again leaves it as it is. That one can't make the next
  container ready while one is there, so it says so and doesn't wait.
- **What runs on the computer goes on there**, and so does what a hook or a terminal starts. Only what the watcher hears changes hands.
- **What the standby can't do waits**, as when the computer is away: a job for the user's own machines, and the pushes of a
  project that it doesn't hear. The command and the page say which before it is done. With `--keep-working` the computer is given
  those that are for it (docs/plan/cloud-router.md).

### Who says what

The router says what it wants with each beat, `lend: { on, turn }`, and the starter answers which `turn` is next and whether it has
them `lent`. **A beat counts only with the turn that is next, and uses it up.** So a beat that comes late, a minute after the
one that took the pushes back, changes nothing. When the answer isn't what the router wants, it says it again a second later.

- **A router that was started again knows no turn** (−1): its first beat asks, its second counts. The starter keeps what it had.
- **A beat without `lend` is a router from before 0.33.0**: it ends the lending, as that one takes pushes by itself. An answer
  without `turn` is a starter from before it: handing over is refused, and says that `router add cloudflare` sends the new one.
- **The router stops first.** From the moment it is asked to, it takes no push. One that is being started is started to its end, and the beat
  that lends waits for it, so that its head is among those that the standby gets. After 2 seconds the beats go on without lending,
  as one that is silent would be away.
- **It says the round that it holds until the answer says `lent`**: the starter would think that it lost them, and give the
  standby the heads from before.

### While it is lent

- **A new head lies on the standby for 20 seconds** (`Look.lies`, `LENT_LIE_MS`), as long as the router was heard in the last
  minute. A pre-push hook on that computer runs the push there, and its first status takes a moment: without this both would run it.
  So the first status of a push is up to half a minute later than when the computer is away.
- **The router takes pushes only when no starter answers it for a minute**, as always, and lets each lie first, for longer than the
  standby does (`LET_LIE_MS`). It may be heard and hear nothing, and then the standby lets each lie too. So the standby has decided on a head
  before the router alone does (`test/starter.test.ts`, "fit into each other"). What is left is as rare
  without lending: a computer that hears no starter, sleeps for a minute with a new push seen, and wakes in the seconds in which the
  standby takes that push. In the world, with three of four answers lost, that is one run of 2,800, lent or not.
- **What is set on the computer meanwhile counts there too**: a project that is watched now, a cloud's limit, a machine's labels.
  While its router is away nothing of that can change; here it can, for days. The starter keeps what its container was loaded with
  (`goesBy`: not the heads, nor whether a machine makes containers just now). Once the router says otherwise it asks that
  one for its work, not waiting for the jobs that run on a cloud (`Look.goesOn`): only until none is being started. The next
  container goes on from it, as from one that was gone, and follows those jobs. No push is taken for a few seconds.
  - **A repository that isn't said any more is no reason**: its folder may not open for a moment, and a new container wouldn't hear it.
    Whether a push runs is its own commit's settings' to say, there as here.
  - **Another version of Towerline alone is none either**: the container that is there works, and npm may not have the new one
    yet. The next container has it, so after an upgrade the first change of a setting may take minutes, not seconds. Where the
    standby routes for good, that is soon (docs/plan/cloud-router.md › What it did comes back).
- **It ends by itself when no standby works** for 10 minutes, or the starter turns out to be older: the pushes would wait for
  nobody otherwise. The agent's log says so, and `lent` goes from the file.
- **The standby says how many of its jobs run and wait** (`Looked.jobs`), and the answer to a beat passes it on: for a person to
  read, and nothing is decided by it.

### Taken back

The starter counts the router as back for a minute already, so the standby is told with its next look to take no more, and the
pushes are the router's with the beat after: in under a minute and a half. What the standby did comes back once none of its
jobs runs, as ever.

`bun test` lends, takes back, starts agents again and delays beats at random in the world of docs/plan/standby.md › Three parts.
