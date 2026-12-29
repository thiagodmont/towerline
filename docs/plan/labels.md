# What a job needs of a machine

Part of [the plan](../PLAN.md). Read it before you change `labels:`, or `towerline machines label`.

## Labels (TOW-100)

Some jobs need what only some of the user's machines have: Chrome, a sign-in, a database. `here` said that by naming a
place, the machine whose queue it is, and that is the wrong one once the router is another machine: a deploy there passes
with nothing published. So a job says **what it needs**, and the machines' user says which of them have it:

```yaml
jobs:
  checks/dashboard: { targets: [github, local], labels: [chrome] }
  site/deploy: { targets: [local], labels: [cloudflare], run: pnpm run deploy }
```

```sh
towerline machines label macbook-pro chrome cloudflare
```

A project still never names someone's computer (`docs/plan/machines.md` › Your machines): a contributor has no
`macbook-pro`, and a rename would break the file. A label is a word both can give.

### A machine's labels

- **The router keeps them**, in `machines.json` with the machine's limit, and its own in `config.json` (`labels`), as its
  name. No request of a runner's sets them, and it can't say any of itself: one that called itself `cloudflare` would be sent
  the deploys.
- **`towerline machines label <name> <label>...` gives the whole list**, as `limit` does, and says what it was before.
  `--off` leaves none. It works for the router itself, and while jobs run.
- **A label** is 1 to 32 lowercase letters, digits, `.`, `_` and `-`, starting with a letter or a digit, and a machine has
  16 at most. A system or a processor (`macos`, `linux`, `windows`, `ubuntu`, `x64`, `arm64`) isn't one: `runs-on` says those, and a
  machine can't be wrong about them.
- **It is the user's word**: Towerline doesn't look whether Chrome is there.
- **A runner hears its own** with each answer, and keeps them with its name: it checks them for the runs of its own queue,
  as a push of its own when the router is out of reach. It says with each ask which it heard last, and one that says others
  is answered at once: an answer may be lost, as a runner ends the ask it holds whenever what it says of itself changes.
- **They go with the machine**: one removed and added again has none, and gets no job that needs one until it is said.
  A file whose labels can't be read is an error, as with a limit: never "none".
- **Shown** in `towerline machines`, in a column once a machine has some, and in `--json` (`labels`; null where it isn't
  known, as of the others on a runner). On the dashboard's Router page the column is always there, and a machine's panel is
  where they are first written: it says, before anything is saved, which waiting jobs could
  run nowhere without them: those that name labels and that this machine alone could run.

### A job's labels

- **`labels:`** is a list, of a job or under `defaults:`, a workflow's job or a `run:` one. The two add up, as locks do:
  a project whose jobs all need its local database says so once, and one of them may need Chrome too.
- **They are for the user's own machines** (`local`, `here`, `machine`). A cloud ignores them: what a job needs there, its steps
  install.
- **All of them, on one machine.** One with `chrome` and another with `cloudflare` don't make a machine for a job that needs both.
  So what the agent says of its targets has each machine's labels, never all of them together.
- **With `runs-on` and the limits, not in their place**: a machine must suit all three.
- **A `run:` job with labels may leave the machine whose queue it is**, for one that has them, with no `runs-on` (decided
  2026-12-26). Without `runs-on` it stayed there because it might need that machine's sign-ins (TOW-51); its labels say
  what it needs. With neither, it stays, as before. Only labels of its own say so, as `runs-on` is only its own: those of
  `defaults:` hold for it where it is, and let it go nowhere, since a deploy may need a sign-in that they don't name.
- **`--on` doesn't lift them**, `--on here` neither: a deploy run by hand on a machine without the sign-in would pass with
  nothing published, as before.

### Where it goes

- **To the first of its targets that has them**, with room, as ever. This machine without them is passed over like a
  target that can't run the job: it holds no place, slot or lock there.
- **No machine that could run it has them**: it goes to a cloud among its targets. With none, **it fails at once, without
  running**, saying which label is missing and the command that gives it, on its commit's status too, and `towerline rerun` runs it
  once a machine has the label. It is queued first, then ends (`queued` to `failed`), so it is in the history as any other. The run's other jobs go on, unlike with what else keeps a job from being queued (a name that is no target, a weight too
  large), which refuses the run whole: that is the project's to mend, the same for everyone, and labels are each user's own.
  Else a deploy only the maintainer's machine can make would keep a contributor's agent, watching `main`, from checking it
  at all. `towerline jobs` says it too.
- **The one that has them is away** (asleep, offline): the job waits for it, as one for Linux does for the only Linux machine
  (decided 2026-12-26), and a cloud among its targets takes it meanwhile. `towerline ls`, `status` and the dashboard say what
  it waits for.
- **From a run in the working tree**, whose jobs take turns there, a job that this machine doesn't have the labels for takes
  none, and goes to its other targets alone: given the label while it waits, this machine never starts it beside another.
- **As a machine loses a label**, what runs there goes on. A waiting job that no machine can take now waits until one can
  or it is canceled, and the command says which those are, as for a limit.
- **In the slot of the job that started its run**, a job runs where that one does, so only that machine's labels count.
- **A matrix for the user's machines only** runs this machine's entries, or, when only others have the labels, theirs.
- **Outside pull requests ignore them.** They run on GitHub's machine through a queue of its own, where it is `local`
  (`docs/plan/github.md` › Pull requests): no one labels it, and every job with a label would be said as not run.
- **An older agent** doesn't know labels, and would run the job on any machine. The run checks that the job it was queued
  as has them, as it does for locks, and leaves otherwise (125), saying to restart the agent. An older Towerline refuses the
  `towerline.yml`.

**Not protected**: labels say where a job works, not where its code may go. That is a limit's to say
(`docs/plan/limits.md` › Limiting a machine to some projects).

### `here` in the settings (TOW-101)

`here` goes from `towerline.yml`, decided by the owner on 2026-12-26 (`targets`) and 2026-12-28 (`on:`): it is the machine whose
queue it is, which isn't what the word says once the router is another one.

- **In its place**: `local` with `labels` under `targets`, and `on: local` under `on:`. No settings by label: a lock under
  `on: local` may have a job wait for one on another machine where nothing would clash, which costs time and breaks nothing. As
  `skip` only adds up, a step to leave out on the router alone is its workflow's to say (`if:`, with `TOWERLINE_TARGET`).
- **In two releases.** In the first it works as before, and `towerline jobs` and each run say where the file has it and what to write
  (`hereNotes`). A push says it before it is handed to the router, and a run in the background says it as it is queued, once. It is a
  warning, never one of the file's problems, which refuse every run. The second refuses the file with the same words. Never read
  as `local` in silence: a job would go to a machine that can't run it.
- **`--on here` stays**: typed in a terminal, it is the machine in front of the user, and `--on local` may take the job to another.

### Labels, in order

Each is a pull request, and there is no release before the third: a label that nothing asks for would only mislead.

1. This part of the plan.
2. A machine's labels: the command, the list, and what a runner hears.
3. A job's labels, with all that is said above of where it goes, and Towerline's docs.
4. The dashboard, as in the mockup its user said yes to (2026-12-27): the labels on its Machines page (the Router page since), and what a job that
   waits for a machine with them waits for.
