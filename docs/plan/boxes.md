# Boxes: Instabox, Boat and Celesto

Part of [the plan](../PLAN.md). Read it before you change a provider of boxes, or the tools installed there.

## Instabox's boxes (`instabox`, TOW-27)

The second cloud target: a job there gets a new [Instabox](https://instabox.sh) box (a Linux VM, Debian on x86-64),
which is deleted when it ends. Nothing of GitHub's is used: neither GitHub Actions nor its machines, so a job runs
there when GitHub's minutes are spent or Actions is down. It runs the same recipe as on GitHub's machines (`steps`),
with the same settings rules (`on: { instabox: … }`, `TOWERLINE_TARGET=instabox`) and the same result line.

- **The agent has it** when its machine says so: `"targets": ["github", "instabox"]` in `config.json`, or
  `TOWERLINE_TARGETS=github,instabox` in the agent's environment (which comes first). A job goes there only when its
  settings list `instabox` (or `--on instabox`). A machine that didn't turn it on skips it in a job's targets while
  another remains (› Routing), so a project may list it before every machine has it.
- **Credentials are the machine's**: the `instabox` CLI with an API key in `CI_INSTABOX_KEY` (› Providers' keys),
  else its user's own sign-in (`instabox login`), as `github` uses `gh`; it is looked for in `PATH` and in its
  installer's `~/.local/bin`. Availability is checked as for `github` (`instabox whoami`). An account that
  can't start a box, such as one with no credit left, counts as ready: neither its docs nor its answers have a field
  that says so (looked at on 2026-12-25, 0.8.762). `create` fails then, and the job's log has its message.
- **A box has none of its user's credentials** (`--no-vault --secrets none`), and the commit goes to it without any:
  the agent keeps a bare mirror of each repository in Towerline's folder (`mirrors/`), fetches it with this machine's
  own git access, and pushes the commit as a git bundle with its history and the remote's branches
  (`refs/remotes/origin/*`), as a checkout here has them. So a private repository needs nothing more.
- **Large files** may come from GitHub (`src/large.ts`): with 20 MB or more of files of 100 kB or more in the commit, the bundle has all
  but those, and the box takes them from GitHub's archive of it. The agent asks for its address with its own login and sends it last: it is
  good for five minutes and that archive alone, and is deleted before any step. Each file's id is checked. What is there is as complete as
  from a whole bundle, which is sent where that can't be: another host, no address, an old git, or a list GitHub's archive wouldn't match.
- **Nor has it their shared folder** (TOW-131): on a paid plan Instabox gives every box the workspace's (`/insta_volume`), to read and to
  write, with no way to leave it out. The box's first script (`first.sh`, `folderOff` in `src/instabox.ts`) takes off the program that
  mounts it, then the folder, and looks until it stays gone, before anything of the commit is there. Where it can't, the job doesn't run.
  It never deletes what is in the folder. A box on a paid plan never pauses (`--auto-suspend 0`). So one whose job ended while no agent asks,
  as its computer sleeps, runs on with the job's log until one does, or until its delete time: some cents, for a folder that stays away. Tried on real boxes (2026-12-28). It isn't Instabox's promise, so code from
  outside doesn't run there for it (docs/plan/outside.md).
- **Only a commit on its repository's remote runs there**, as on GitHub: no commit, a dirty tree, or no repository is
  refused, and a run in the foreground needs its commit pushed already; one in the background waits up to 10 minutes
  for it.
- **Each box is tagged with its job** (`towerline-job`), and only a box tagged with that job is ever deleted (one
  without it is left as it is). The agent deletes a job's box when the job ends; a start that fails deletes what it made.
  An agent that starts again follows the boxes of the jobs from before (docs/plan/targets.md › Cloud targets). Two backstops for an agent that
  doesn't come back: the box's **watchdog** stops the steps and powers the box off when no agent has asked after the
  job for 10 minutes (each ask is written down there), so only its disk waits; and the box is deleted 130 minutes
  after it was made whatever happens (its delete time can't be moved once set, so it covers the longest run). A box
  the agent finds stopped (it slept through the watchdog) ends its job `lost` and is deleted.
- **On the box**, a script runs in the background (exec is at most 10 minutes): it checks the commit out, installs
  the agent's Towerline release (its checksums checked), runs `towerline steps`, and ends its log with the result
  line and a `done` file, however it ended. Its values are files beside it, never its words (`instabox history`
  keeps commands). The agent asks every 10 seconds whether it is done (its asks count as use, so the box doesn't
  pause for idleness); when it is, it reads the log, brings the files the job keeps (› The files a job keeps), and
  says how the steps ended. The queue notes that (`jobs.ends`), then has the box deleted (`Target.clear`), and ends the job
  once it is: an agent that stops in between finds the end in its queue, not a job whose box is gone. A box gone, or a script that stopped without saying so (the box stopped), is
  `lost`. Canceling stops the script, which says how it ended.
- **What a box says is never taken on trust** (TOW-86): it runs anyone's commit as its own administrator, so the limits
  its script keeps can be taken away there, and the agent keeps its own.
  - **Its log**: of one over 50 MB the end is kept, as the result is on its last line, after a line that says so. The box
    cuts it once the job ended, and only that comes. The copy is watched here all the same, as the job's files are
    (`src/boxfiles.ts`): over twice that, or 5 minutes, it is stopped, and the job fails, saying so (what was its result
    isn't known). There is one copy at a time for a job, and nothing is left of it. A copy that fails, as when the
    network does, is begun again at the next ask, until the job's time below is over, and for 5 minutes at least: this
    machine may have slept until long after the job ended, and have no network yet.
  - **Its time**: a box that still says "running" 155 minutes after the queue gave the job its place is deleted, and the
    job fails, whatever its log says: 120 minutes for its run, and 35 for its push (waited for up to 10), its box, its
    commit's way there and Towerline's install. It counts from the job's start in the database, whichever agent
    started it.
  - **A cancel**: a box that still says "running" 5 minutes after it (what GitHub gives a job to stop) is deleted, and
    the job is canceled.
  - A box that its provider says runs, and that says nothing or something else of its job, is given up at the same times.
    While the provider can't be asked (no network), nothing is decided.
  - **What the provider's CLI says** is read up to 8 MB, and a CLI that says more is stopped: some of its answers have what
    the box printed.
  - The log of a job given up is brought first, with a last line that says why. Once a job ended, its files have their
    own limits, and no box is kept past them.
- **Tools are those the job's setup steps ask for** (› The tools of a box).
- **As many boxes at once as its plan runs**, asked as the target is checked, and one until it is known. That is the plan's
  `maxRunning` in `instabox whoami` (100 on Pro), or `maxMachines` in `instabox usage` when it is less: that one counts the
  stopped boxes too (500 on Pro), and is all there is for the Free plan (one). A box of the account made by hand takes one of them: a start that finds
  no room is refused, and its job goes to its next target or waits (› A start that is refused). A run is at most 120
  minutes, as on GitHub's machines: the watchdog stops it then, and it fails.

## Boat's boxes (`boat`, TOW-34)

The third cloud target, and the second of boxes: a job there gets a new [Boat](https://boat.dev) box (a Linux VM,
Ubuntu 24.04 on x86-64, 4 vCPU and 8 GB), deleted when it ends. What runs a job on a box of its own is the same for
every provider of boxes (`src/boxes.ts`): the commit as a bundle from the agent's mirror, the script and its watchdog,
the job tag, how a job is followed, canceled and abandoned, and the room from the plan, as Instabox's boxes say
above. A provider gives its CLI's client (`Boxes`), its folder on the box and its systems. Boat's differs in:

- **The agent has it** with `"targets": ["github", "boat"]` in `config.json` (or `TOWERLINE_TARGETS`); a job goes
  there when its settings list `boat` (`TOWERLINE_TARGET=boat`, `on: { boat: … }`).
- **Credentials are the machine's**: the `boat` CLI with an API key in `CI_BOAT_KEY` (› Providers' keys), else its
  user's own sign-in (`boat login`), never updating itself (`BOAT_NO_UPDATE=1`), looked for in `PATH` and
  `~/.local/bin`.
- **Availability is `boat limits`** (TOW-63): it answers, and doesn't say that the account can't start a box
  (`canStart: false`, as with a trial that is over). The target says why (`startBlockedReason`, else `blockedReason`):
  what to do for one it knows, the word itself for another. A limit that ends by itself (`startWindowFull`, or as many
  boxes as the plan has at once) leaves the target ready: a job that lists only `boat` would be refused otherwise,
  when it has only to wait for a box to end. An answer without `canStart` (an older CLI) counts as ready.
- **A box has none of its user's stored secrets and no snapshots** (`--no-env --no-snapshots`): no repository,
  credential or environment of the account goes to it, and stopping it erases it. Files go through Boat's API (`files
  put`), not `boat push`, which uses SSH with a key it makes on the machine.
- **Each box is labeled with its job** (`towerline-job`), and only a box with that label is ever deleted.
- **A box lives only as long as it is kept**: it is made with a 10-minute lifetime (`--ttl`), which the agent gives it
  again every minute while it asks after the job (`extend`, `Boxes.keep`). One that no agent asks after lives
  10 minutes at most; then Boat erases it. So there is no delete time to cover the longest run: a run is at most
  120 minutes, as everywhere, by the script's watchdog, and a box whose job took that away is kept no more than any
  other (› What a box says is never taken on trust, above).
- **As many boxes at once as its plan runs** (`currentLimits.activeSandboxes` in `boat limits`: two on the trial).
  Boat also limits how many boxes start a minute, an hour and a day; a start past one is refused, and its job goes to its
  next target or waits (› A start that is refused).

## Celesto's computers (`celesto`, TOW-54)

The third provider of boxes: a job there gets a new [Celesto](https://celesto.ai) computer (a microVM, Ubuntu 24.04 on
x86-64, 2 vCPU and 8 GB), deleted when it ends. What runs a job is again what every provider of boxes has (`src/boxes.ts`).
Celesto has less than the two others: no word of ours with a computer, no greatest age, no file sent or fetched, and at most
5 minutes and 10,000 characters a command. What stands in for each is below. Looked at on 2026-12-26.

- **Its API is asked, not its CLI** (`https://api.celesto.ai/v1`, `src/celesto.ts`): the CLI makes a computer with no key of
  ours, which is all that finds one again. So there is nothing to install. The key is `CI_CELESTO_KEY`'s, else the one its
  CLI saved (`~/.celesto/credentials`), read at each ask, and not when it was saved for another address.
- **Whose each computer is, is written here, before it is asked for** (`src/made.ts`): a file in `celesto/` for each start,
  with the job and an `Idempotency-Key` made for it, then the computer's id, and removed once Celesto says `deleted`. The
  same key with the same request gives the same computer, even one deleted since. So a start whose answer never came (the
  network, a crash) is asked again with its key, and what that gives is deleted. Only what is written there is ever deleted.
- **What no job follows is deleted by the agent that serves**, as it starts and every 5 minutes (`Target.tidy`), until
  Celesto says that it is gone. A folder that is a copy of another agent's forgets them instead: that agent may follow
  them, so an agent that can't forget them doesn't start. One whose answer never came is kept, whatever Celesto refuses
  when it is asked again: it knows a key before it counts what the account has (429), but looks at the request first (422),
  and what it does without credit wasn't seen. What can't be deleted is said once, not every 5 minutes. As the agent stops
  it deletes them too, for 10 s at most, those of the jobs that were starting among them: the ones that run stay.
- **What another key says of one proves nothing**: the file says which key it was asked for with (a hash, cut short), as
  whoever signs in again may have another account. With another one than that, a computer that isn't found isn't gone, and
  one whose id never came isn't asked for again: that would make one there. It is said, and kept.
- **With no agent, a computer powers itself off**: the script's watchdog after 10 minutes, as on Instabox, and a guard from
  when it is made until the job begins, after 15. It has no `poweroff`: the kernel is asked (`/proc/sysrq-trigger`), and
  Celesto says `error` of it a few seconds later. In 5 minutes that way one took nothing from the credit. It counts among
  those the trial keeps, until an agent deletes it. Nothing runs on one in the seconds it takes to start: when the agent
  crashes then, and none comes back, it runs until someone deletes it, as Celesto takes no script nor age with the ask.
- **Files go through a server of our own** (`src/courier.ts`): Celesto gives a port of a computer a public `https`
  address. The agent starts a small server there (Python's, which the template has), publishes its port, sends each file
  and compares its SHA-256, then stops the server and takes the address away, before the job begins: a start fails when
  it can't be. A job's log and files come back the same way, only the one file asked for. Each server has a token of its
  own (256 random bits). A job's program may answer in the server's place once it has run, so no more is read of an
  answer than its words take, and nothing is unpacked. What starts it says the token's hash, since a provider may keep
  the commands it is given; it lives 11 minutes at most; and no redirect is followed. The address goes through Celesto's
  own edge, where https ends: what goes there, its owner could read, as it could on the computer.
- **The size is `memory`**, the largest that the trial has too, with the template `coding-agent` (git, Python, Node, `jq`,
  a compiler; no Docker). It is asked for by name: Celesto's default depends on the account. Another size would be a
  setting; there is none yet.
- **As many at once as the account may run**: `running_limit` of `/billing/usage-overview`, which its docs don't have, so
  10 when it doesn't say. 10 in the trial, which keeps no more, stopped ones too.
- **Its computers lack `/dev/fd`, `/dev/stdin`, `/dev/stdout` and `/dev/stderr`**: `cat <(…)` failed there, and what was
  written to `/dev/stdout` was lost. The agent makes the four links as a computer is made, before anything runs there.
- **Its shell is `dash`**: the scripts that the agent has a provider run are written for any `sh`.

Drilled on real computers on 2026-12-26: the agent killed before Celesto answered, and just after; a cancel while the
steps ran; a job that fails; the account full, whose job waited and then ran; and no agent for 11 minutes. Each ended with
none left. Most were there in 5 seconds; some took over a minute, so a start waits up to 3.

Not chosen: Celesto's GitHub Actions runners (`runs-on: celesto-…`), which need GitHub Actions to run; and sending files
inside commands, 10,000 characters at a time, which would take thousands of them for one commit's history.

## The tools of a box (TOW-72)

A job that asks for Node 24 gets Node 24 on a box too, whatever the box has (Instabox's has Node 22), so a job passes or
fails alike on every target. It is for every provider of boxes, and only for them: a box is one job's alone, while the
user's own machines are theirs, and nothing is ever installed there.

- **A `pnpm` is judged by its own version**, not that of the project's `packageManager`, which a newer one says and hands
  over to: pnpm 12 refuses `pnpm -s check` before it does (seen on Celesto's). So the one asked for is installed there.
- **A setup step installs its tool as it is reached** (`src/tools.ts`), in `towerline steps`: one that its `if:` leaves out
  installs nothing, its `timeout-minutes` holds, and a version that an earlier step says is known by then. The box's
  script says where (`TOWERLINE_TOOLS`), which is also what turns it on, but in a container of the user's machines, whose
  image could say it too. The first design installed all of them before the
  steps, from the list the run sends (`toolsOf`), as GitHub's dispatcher does: it can't know any of these.
- **Only when the box's own isn't the version asked for** (`versionMatches`): its numbers, a range of them (`>=18`), or a
  channel (`nightly`). A word that names no version in particular (`lts/*`, `latest`, `stable`), or none at all, takes the
  box's own when it has one that is released; after a step that asked for another, the newest. What the box's program
  can't tell (it never says `lts/iron`, `oldstable`, or which targets a Rust toolchain has), or doesn't say (a Java that
  doesn't name the vendor asked for, a program that fails), is installed to be sure. The tool is looked for in the `PATH`
  the next steps get, with their variables, so one that an earlier step put in `GITHUB_PATH` counts, on every target.
- **One installer, [mise](https://mise.jdx.dev)**, for the ten tools of the action table (node, pnpm, python, go, java, bun,
  deno, ruby, uv, rust). A program it doesn't know (a project's own `tool <program>`) is the box's own, or fails its step
  when there is none. The installer is downloaded at the first tool to install: a job that asks for none, or for what the
  box has, pays nothing.
- **What it changes is what mise says** (`mise env`): the folders put first in `PATH`, and variables such as `JAVA_HOME`,
  for the steps after it. A Rust toolchain is made rustup's default instead of the only one (`RUSTUP_TOOLCHAIN`), once it
  has the targets and components asked for: a project's `rust-toolchain.toml` goes before it, as with the action.
- **One that can't be installed fails its step**, which says which and why, as on GitHub. Nothing is built from its source
  (Ruby and Python can be): that takes many minutes, if the box can do it at all. A version with no build ready fails in
  seconds instead.
- **Nothing is kept between jobs**: each box is new.
- **A tool needs what its publisher says it does of the system**, which nothing here installs: Node 26 needs `libatomic1`,
  which a small image lacks (it comes with gcc). mise runs what it installed, so its step fails and says what is missing.
- **Measured** on 2026-12-26 in containers of the systems the providers' boxes have (Debian 13 and Ubuntu 24.04, on x86-64
  emulated by an Apple computer, with one CPU): 3 to 19 s a tool, 31 s for Rust, and the installer once, in the first. Node
  and pnpm took 6 s together on a real Instabox box (TOW-27).

**Tried on a real Instabox box** (TOW-91, 2026-12-26; its own are Node 22, pnpm 12, Python 3.13 and Go 1.27 on Debian 13): Node 24,
pnpm 9, Python 3.12 and Go 1.24 took 8 seconds in all, and Node 26 took 4. Its `libatomic.so.1` is there.

**What is downloaded, from where, and how it is checked** (looked at on 2026-12-26, from what mise 2026.12.18 says it does,
with GitHub's API out of reach: it is limited by address, and the boxes of a provider share theirs):

| What      | From                                     | Checked against                                                                                      |
| --------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| mise      | its GitHub release                       | The SHA-256 written in `src/tools.ts`, before anything of it runs                                    |
| Node      | nodejs.org                               | Its `SHASUMS256.txt`, and that file's OpenPGP signature                                              |
| pnpm      | its GitHub release                       | GitHub's digest and the build's attestation; an old version that has neither (10.0.0) only has HTTPS |
| Python    | python-build-standalone's GitHub release | The build's attestation                                                                              |
| Go        | dl.google.com                            | The `.sha256` beside it                                                                              |
| Java      | the vendor's site                        | The checksum in mise's catalog (mise-java.jdx.dev)                                                   |
| Bun, Deno | its GitHub release, dl.deno.land         | The checksum beside it                                                                               |
| Ruby      | mise's own builds (github.com/jdx/ruby)  | The build's attestation                                                                              |
| uv        | its GitHub release                       | GitHub's digest                                                                                      |
| Rust      | sh.rustup.rs, static.rust-lang.org       | rustup only has HTTPS; it checks each toolchain by its manifest                                      |

- The lists of versions, and what GitHub says of a release, come from mise's own server (mise-versions.jdx.dev).
- **So a box trusts mise's author** for the installer, Ruby's builds and those lists, and each tool's publisher for the rest.
  What a bad one could reach is a box with none of the user's credentials, deleted with its job: the job's own steps
  download as much from npm. It could make a job pass, or read the project's code.
- **Nothing of the project's configures it**: mise runs outside the checkout, with no settings file at all (`--no-config`),
  in folders of its own, with no token. mise's advisories are mostly about the settings of an untrusted project. A version
  is letters, digits, `.`, `+`, `/`, `-` and `_`: never a path or a git reference, which mise takes too.
- **mise's version is changed by hand**, as Dependabot can't see it: with the weekly updates (`AGENTS.md`), when an advisory
  or a new version of a tool asks for it. Read its release notes; download its two archives (`linux-x64`, `linux-arm64`);
  check each with `gh attestation verify <file> -R jdx/mise`; write their SHA-256 and the version in `MISE`; then run a job
  with the ten setup actions in a container.
