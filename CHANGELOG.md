# Changelog

Each release's notes are its section here; the release workflow publishes them.

## 0.36.0

A slow job can have a bigger box on Instabox, and the others stay on the standard one. Upgrade each of your machines, as they need the same
version.

- **A job can have a box size of its own.** `on: { instabox: { size: 8x16 } }` in `towerline.yml` gives one slow job a bigger box and leaves the
  others as they are; under `defaults:`, it is for all of the project's jobs. It goes over the size set on your machine. When your plan
  doesn't have the size, the job goes to its next target, and the run says why. `towerline jobs` and `towerline status` say it. Upgrade each of
  your machines before you use it: an older Towerline refuses a file that has it.
  [A size for one job](https://towerline.dev/docs/targets#a-size-for-one-job).

## 0.35.0

A job on Instabox, Boat or Celesto starts sooner in a repository on GitHub with many large files, such as films or pictures: where it can,
its box gets those from GitHub, and not from your machine. Upgrade each of your machines, as they need the same version.

- **A box gets a commit's large files from GitHub, where it can, and not from your machine.** On Instabox, Boat and Celesto, for a repository on
  GitHub whose commit has 20 MB or more of files of 100 kB or more. Your machine sends the rest: 53 MB instead of 459 MB for a project
  with films, whose jobs failed when its upload was slow. There is nothing to set up, and the box still gets no login of yours: only an
  address of that one commit's files, which GitHub gives out for five minutes. All is sent from your machine, as before, when GitHub gives no
  address or your `.gitattributes` has its archives differ. [How it works](https://towerline.dev/docs/targets/cloud-jobs#large-files).
- **`here` in `towerline.yml` stops working in a later version**, and `towerline jobs` and each run now say where yours has it. For
  `targets: [here]`, write `local`, and `labels` when not every machine of yours can run the job. For `on: here`, write `on: local`,
  which holds on each of your machines. Until then it works as before, and `towerline run --on here` stays.
  [What to write](https://towerline.dev/docs/reference/towerline-yml#your-own-machines).

## 0.34.0

A job on Instabox no longer gets your workspace's shared folder, and all of your standby is managed on the dashboard, pausing it too.
Upgrade each of your machines, as they need the same version. Your next standby gets it by itself; one that stands in as you upgrade keeps
its own until it ends, and its jobs on Instabox have that folder still.

- **`towerline run --on phone` runs a job on one machine of yours, by its name**, this once: to try it there, or to see why it fails
  there. It waits for that machine and goes to no other, `towerline rerun` sends it there again, and it says at once when that machine could
  never run it. The names are the ones that `towerline machines` lists, and a target's name (`github`) comes first. `ls` and `status` say
  which machine a job is for (`onMachine` in `--json`). Restart the agent after the upgrade: one from before this doesn't know such jobs.
- **See how long your standby stood in this month**, and the last: on the dashboard's Router page and in `towerline router` (`standby.stood`
  in `--json`). With a standby on Cloudflare, run `towerline router add cloudflare` again after the upgrade: it counts from
  then on.
- **Pause and resume your standby beside its name**, on the dashboard's Router page, next to handing over and removing it.
- **Take your pushes back from the menu bar**, once you handed them over to your standby: **Take them back**, under "Your pushes".
- **A job on Instabox no longer gets your workspace's shared folder.** On a paid plan, Instabox gives it to every box, to read and to write.
  Towerline takes it off the box before anything of your commit is there, with Instabox's own program, and a job doesn't run where that
  fails. A job that kept files in `/insta_volume` has to keep them elsewhere, such as with `actions/upload-artifact`.
- The dashboard's Router page no longer goes on saying why the standby couldn't be handed your pushes ("The standby is paused…") once that
  is over.
- While the Router page removes your standby or changes it over, the box that has it take over is not there: ticking it ended that
  half-way.

## 0.33.0

You choose who sends your jobs where, and manage all of it on the dashboard: this computer, Cloudflare or another machine of yours, with
your machines, your clouds and their keys. Upgrade each of your machines, as they need the same version. With a standby on Cloudflare, run
`towerline router add cloudflare` again after that.

- **The dashboard's Machines page is now its Router page**, and shows who sends your jobs where in one picture: your projects, this
  machine or the one that is its router, your standby beside it, and a line for each of your machines and clouds, dotted while it
  gets no job. Below it are who routes and whether your standby takes over, the standby itself with what it did last, your
  machines with all that the page could do before, and your clouds: how each is, how many of its jobs run, and where its key is.
  `towerline dashboard router` opens it, and `machines` still does.
- **Towerline keeps your clouds' API keys.** `towerline keys set instabox` (or `boat`, `celesto`) asks for the key without showing it, tries
  it with the provider, and saves it only when a job could run with it: in your Keychain on a Mac, else in a file only your user
  can read. The agent uses it at once, with no restart, also when a service starts it. `towerline keys` says where each key is and
  shows its last 4 characters, never more, `keys test` tries one again, and `keys remove` forgets it. The dashboard does the same: **Edit** beside a
  cloud on its Router page has a field to paste the key in, and the page keeps nothing of it. A saved key comes before the variable (`CI_INSTABOX_KEY`…) and the
  CLI's own sign-in, which both work as before. [API keys](https://towerline.dev/docs/targets/keys)
- **Clouds are turned on and off at once**, with no restart: `towerline config add targets instabox`, which says whether it can run jobs,
  or **Turn on** beside it on the dashboard's Router page. What runs on one you turn off goes on to its end, or is ended if you say so.
- **You say how many jobs a cloud runs at once**, to spend less (`towerline config set most.instabox 5`), and the size of an Instabox box
  (`towerline config set size.instabox 8x16`). Both are in the cloud's **Edit** panel on the dashboard. On GitHub the number can go over
  20, for a paid plan. [Which cloud targets a machine has](https://towerline.dev/docs/targets#which-cloud-targets-a-machine-has)
- **A machine of yours can rest.** `towerline machines pause phone` gives it no job until `machines resume phone`: what it runs goes on to its
  end, or is ended with `--end`, and a job that only it could run waits and says so. `towerline machines slots phone 2` uses only
  two of its slots. The dashboard's Router page has **Pause** beside each machine, and one **Edit** panel for its name, slots, labels and
  projects. [Pause a machine, or use less of it](https://towerline.dev/docs/targets/machine#pause-a-machine-or-use-less-of-it)
- **Hand your pushes to the standby whenever you like**, with this computer awake: `towerline router hand-over`, or **Hand over now…** on the
  dashboard's Router page, until `take-back`. Good for trying a standby without closing the lid. What runs here goes on to its end.
  Run `towerline router add cloudflare` again after the upgrade.
  [Hand your pushes over](https://towerline.dev/docs/guides/standby#hand-your-pushes-over)
- **Cloudflare can be your router, and this computer one of its machines.** `towerline router hand-over --keep-working` gives the standby
  every new push, for as long as you like, and this computer goes on running its own jobs, which the standby gives it. It works out
  itself what it runs, from the branch's newest commit. What it did comes to this computer's history
  about once an hour, each job once. `take-back` makes this computer the router again, with nothing to move.
  On the dashboard you choose between the two under **Who routes** on the Router page, which says what changes first.
  `towerline ls`, the menu bar and the dashboard show what the standby runs meanwhile, and `status`, `logs`, `cancel` and `wait` work for it.
  [Let the standby route](https://towerline.dev/docs/guides/standby#let-the-standby-route-and-keep-working-here)
- **Your standby can live on another machine of yours**, with no Cloudflare account: a small Linux server, a Mac in a drawer, a phone on its
  charger. `towerline router add mini` has that machine host it, with nothing to set up there and no key sent: it uses the sign-ins it has. It takes over
  while this computer is away, gives everything back, and is handed your pushes or routes for good like the one on Cloudflare.
  You can have both, and `towerline router use mini` or `use cloudflare` changes over. The dashboard's Router page does all of it too, under **Who routes**.
  [On a machine of yours](https://towerline.dev/docs/guides/standby#on-a-machine-of-yours)
- **A standby is set up on the dashboard, without a terminal.** **Set up Cloudflare…** on the Router page has a field for the GitHub token and
  for each cloud's key, tries each as you save it, says what will be made and what Cloudflare charges for, and makes it. Later the same page lists
  its keys by their last 4 characters, puts another in the place of one, brings the standby up to date and removes it. The browser keeps no key.
  [On the dashboard](https://towerline.dev/docs/guides/standby#on-the-dashboard)
- **Your other machines work while your computer sleeps.** `towerline config set standby on`, on a phone, a Mac mini or a Linux box that runs
  jobs for your computer, has it take them from your standby too, while your computer is away. It gets no code and no command from
  there: it fetches the commit from GitHub itself and runs what that commit's settings say. Off by default. Run
  `towerline router add cloudflare` again after the upgrade.
  [On your other machines too](https://towerline.dev/docs/guides/standby#on-your-other-machines-too)
- **You see which keys your standby has on Cloudflare**, by the last 4 characters of each: `towerline router keys`, and `router keys remove boat`
  deletes one there. For one that is set up already, run `towerline router add cloudflare` again first. The end of a key is known once you
  give it again.
- **The menu bar and the dashboard call your machine by its own name**, as `towerline machines` does, and nothing says "this Mac" of it any
  more: it may as well run Linux. `towerline ls --json` has the name as `standby.of`.
- **No machine can be called `cloudflare` from now on**, as `towerline router` calls Cloudflare so. One that joined, or was given that name,
  keeps it. A router that has it only from its hostname is `cloudflare-2` now.
- **A computer whose standby can't be reached waits a little longer before it runs a push itself**, 75 seconds instead of 45, so that the two
  don't both run it.

## 0.32.1

A standby takes your pushes sooner while a Mac sleeps with its lid closed, and setting one up says more.

- **A computer that wakes for a moment in its sleep no longer holds its standby up.** A Mac with its lid closed does so every few
  minutes, and each time the standby took no push for 2 minutes more: the first status could be minutes late. Now it goes on until
  the computer was back for a minute. Run `towerline router add cloudflare` again after the upgrade.
- **`towerline router add cloudflare` says that a key arrived**, and tries the GitHub token as soon as it is typed: one that is good
  for nothing is asked for again. Before, it was only tried after all of the questions, and the command ended there. A key
  that the terminal has set already is named as it is taken.

## 0.32.0

Pushes run on your clouds while your computer is asleep, a job says which of your machines can run it, and a cloud's jobs go on
when the agent restarts.

- **Pushes run while your computer is asleep.** `towerline router add cloudflare` sets up a standby in your own Cloudflare account:
  a second agent that takes your watched branches over once this machine is away for 2 minutes, runs their jobs on your clouds,
  posts their statuses, and gives all of it back when the machine returns. It needs Cloudflare's $5 plan and costs about $4 a month
  more at 12 hours a day away. `towerline router` says how it is, and when its GitHub token ends or isn't enough, `pause` and
  `resume` stop it for a while, and `router remove cloudflare` deletes all of it. [How to set it up](https://towerline.dev/docs/guides/standby).
- **The menu bar and the dashboard show the standby**: whose your pushes are now, how it is, a button to pause it, and what it ran
  while the machine was away, for an hour after. `towerline dashboard machines` opens the dashboard at a page of it.
- **A job on a cloud goes on when the agent restarts**, after a crash too. The next agent follows it to its end and posts its
  status, and the jobs that need it run then. Before, the agent stopped it there, and it was `lost`.
- **A computer that restarts in the middle of a push's jobs finishes them.** What hadn't started yet runs once the agent is back,
  with what the jobs before it gave; whatever ended isn't run again. Before, those jobs never ran.
  [What it finishes, and what it doesn't](https://towerline.dev/docs/guides/push-first#when-the-computer-restarts).
- **A job says what it needs of your machines** (Chrome, a sign-in, a database), and you say which of them have it:
  `labels: [chrome]` in `towerline.yml`, and `towerline machines label mac-mini chrome` on your router, or the dashboard's
  Machines page. The job runs on the first that has all of its labels, or on a cloud among its targets, which needs none. With no
  cloud, it waits for a machine that is asleep, and when none has them it fails at once, alone, saying which is missing. A
  one-command job with labels of its own leaves this machine with no `runs-on`.
  [How to use them](https://towerline.dev/docs/reference/towerline-yml#what-a-machine-must-have). An older Towerline refuses a
  `towerline.yml` that has them: upgrade all that read it first.
- `towerline ls`, `status` (`away` in `--json`) and the dashboard say when a job waits for a machine that is away.
- **A script with a `${{ … }}` in it runs as GitHub runs it.** From its second `'` on, each quote was doubled, and in a `run: |`
  of several lines each kept its indentation from the file: `echo '${{ github.sha }}' 'done'` said something else, and a
  heredoc never ended.
- **A machine with a GitHub token needs no `gh`**: commit statuses are posted, and pull requests found, with the token in the
  agent's `GH_TOKEN` or `GITHUB_TOKEN`, as jobs on GitHub's machines were started already.
- **Two agents that start at the same moment** no longer both leave: one of them serves. The runs that had asked for one failed,
  saying that the agent didn't start in time.
- **An agent you stop stays stopped.** One that was just looking at a new commit of a watched branch still queued it, and that
  started an agent again. The next agent queues it now.
- **What a commit's settings have is read up to a bound** on a watched branch: 1 MB a file, 4 MB and 500 files in all. One with
  more runs nothing, and the agent's log says so.
- **Towerline is on npm too**, from 0.30.0 on: `npm install -g towerline`, on macOS and Linux (with glibc, so not Alpine), on
  arm64 and x64. Each package says which commit and workflow made it.

## 0.31.0

Celesto as a cloud for your jobs, a failed job run again by a click, and the jobs to come in the menu bar and the dashboard.

- **A failed job runs again with a click**: Run again, in its menu in the menu bar and on its page of the dashboard, does what
  `towerline rerun` does. The page then says how the new run goes.
- **The menu bar and the dashboard show the jobs to come**, at the end of each target, with what each waits for. An idle cloud
  with a job on its way doesn't look idle any more.
- **A laptop that pushes to a router sees those jobs in its menu bar and dashboard too**, with their logs. The numbers beside
  the icon stay those of the machine's own jobs.
- **The menu bar says when the agent doesn't answer**, with a `?` beside the icon, instead of "no agent runs"; and which
  projects' folders macOS keeps closed, with the settings page that opens them.
- `towerline ls --json` says where a job that ended lately may run again (`recent[].again`).
- **Celesto, one more cloud with a new Linux box for each job**: `towerline config add targets celesto`, with its API key. No
  subscription, no CLI to install, and a trial credit that runs 10 jobs at once.
  [How to set it up](https://towerline.dev/docs/targets/celesto).
- **On a cloud box, a setup step installs the pnpm your project names** when the box's own is newer and would only hand over
  to it: that one refused `pnpm -s <script>`.
- **Your own pull requests cost no Actions minutes** in a private repository that checks those of forks and bots on GitHub's
  machines: set the repository's variable `TOWERLINE_PULL_REQUESTS` to `outside`, and copy the dispatcher again. Each push to
  them cost a minute, to say that their jobs run elsewhere.

## 0.30.0

`towerline wait` and `towerline rerun`, the tool versions a job asks for on Instabox and Boat, and jobs that wait when a
cloud has no room instead of failing.

### When you upgrade

- **Copy the dispatcher again** (`.github/workflows/towerline.yml`) in the projects that use GitHub's machines. An older copy
  goes on running your jobs as it did.
- **A job on Instabox or Boat may fail where it passed with the box's own version of a tool**: its setup steps install the
  version they ask for now.
- **A project whose jobs all run on other machines is watched now**, if its settings say `watch:`. They were passed over.
- **Upgrade each of your other machines by hand once more.** `towerline config set upgrade router`, on one, then has it follow
  its router by itself.
- **Give a limited machine its project again** (`towerline machines limit`) if that project's remote is a relative path, such as
  `../web.git`: it counts as the whole path now.

### New

- **`towerline wait` waits until the jobs of a commit ended, and says how**: `git push && towerline wait`. It prints each
  job as it ends, with the command that shows the log of one that failed. Its exit code is 0 when all passed, 1 when one
  didn't or never ran, and 3 when that can't be known: no job came within a minute, or the time of `--timeout` ran out.
  `--commit` names another commit than `HEAD`, and `--json` prints one object at the end. The run and the agent need this
  version or a later one.
- **`towerline rerun <job>` runs a job again for the same commit**, in the background and from any folder, with the same
  branch, repository and status on the commit. `towerline rerun --failed` runs again the jobs of `HEAD`'s commit that
  didn't pass, and those that never ran for it: a project's jobs as one run, and each background command as its own. The
  jobs they need that passed aren't run again: their results and outputs are used, those of each entry of a matrix too. A
  job that failed names the command: its notification, `towerline logs` and `towerline wait`.
  Jobs run before this version can't be run again this way.
- **`towerline run --job` can be given more than once**, `--entry "ci/test (1)"` runs one entry of a job's matrix alone, and
  `--reuse`, with `--detach`, doesn't run again the jobs that the named ones need when they passed for the commit.
- **A job gets the tool versions it asks for on Instabox and Boat**, as on GitHub. `setup-node`, `setup-python`, `setup-go`
  and the other setup actions Towerline knows used whatever the box had: Node 22 on an Instabox box, for a job that asks
  for Node 24. They install the version asked for now, when the box's own isn't it, and the step says so. One that can't
  be installed fails its step: a job that passed with the box's version may fail now. Nothing is installed on your own
  machines, ever.
- **You see how your push goes on the machine you pushed from.** With `--may-push`, a laptop's push runs on its router, and
  only the router could show it. `towerline ls` on the laptop lists what was pushed from there now, with the router's name,
  and `towerline status`, `logs`, `logs --follow` and `cancel` take those jobs' ids. `git push && towerline wait` waits for
  them too. It shows nothing of the router's other
  jobs. The router needs this version, and only jobs pushed after its upgrade are shown.
- **A runner can upgrade itself to its router's version.** After a release, each of your other machines got no job until
  someone upgraded it. Run `towerline config set upgrade router` on one, once: it then downloads its router's version from
  Towerline's releases, checks it against their checksums, puts it in place once nothing runs there, and restarts into it.
  It is off by default, it never goes to an older version, and it is refused where Homebrew or npm installed Towerline.
  `towerline machines` says `upgrading itself`, or why it couldn't: the old program is still there then. A runner older than
  this version is upgraded by hand once more.
- **A project whose jobs stay on your own machines can have outside pull requests checked on GitHub's.** `outside: true`
  in towerline.yml, for a job or under `defaults:`, runs it there for pull requests from forks and bots, whatever its
  `targets`; your own pushes run where they did, and never go to GitHub for it. `outside: false` leaves a job out. Until
  now only jobs with `github` in their targets ran, so such a project got no check at all, or had its own pushes spend
  Actions minutes when its machines were full. `towerline jobs` says it (`outside` in `--json`). An older Towerline
  refuses a towerline.yml that says it: upgrade every machine that reads it first.
- **`towerline config add targets boat` turns one cloud target on, and `config remove targets boat` turns it off**, with the
  others left as they are. `config set targets` takes the whole list still, so turning Boat on with it could turn GitHub
  off. `towerline agent status`, and the refusal of a job whose targets are all off here, say the new command.
- **`towerline run` says when a job waits for one of GitHub's machines**, with its page there, and says that it runs once
  it has one. Its commit's status does too.
- **A commit's status says `running` once the job runs on its cloud target**, not while that is still asked to start it.

### Fixed

- **A job no longer fails when Instabox or Boat has no room for it.** A box made by hand on the account, or too many starts
  in an hour, was enough, though nothing had run and another of the job's targets had room. The job goes back to its place
  in the queue now: its next target takes it, or it waits, and the target is asked again after 15 seconds, then less often.
  The run, `towerline ls`, `status` and `agent status` say why and when. It fails once each target that could take it
  refused for 2 hours, or at once when waiting doesn't help (an account with no credit left) and it has no other target. A
  start that failed in any other way still fails the job: it may have started there.
- **A job that GitHub gives no machine no longer looks like a test that failed.** When an account's Actions minutes or
  payments run out, GitHub takes a job, then ends it without running anything: it failed two minutes later, with no log and
  no reason. It goes to its next target now, or fails at once, its log and its commit's status saying why in GitHub's
  words, and `github` takes no job of that repository for 15 minutes. `towerline status --json` has `job.why`.
- **A Rust job gets its targets and components on GitHub's machines too.** `dtolnay/rust-toolchain` with
  `targets: wasm32-unknown-unknown` set up the toolchain without them there, and the build failed. uv's `version-file` and
  Deno's `deno-version-file` were left out as well. **Copy the dispatcher again** (`.github/workflows/towerline.yml`) to
  have them: an older copy runs your jobs as it did.
- **A setup step finds a tool that an earlier step put in `GITHUB_PATH`**, as the steps after it do: it said that another
  version was used, or that there was none.
- **A setup step says when the installed version isn't in the range asked for** (`>=18`), or isn't the channel (`nightly`).
  It reads `.tool-versions`, `pyproject.toml`, `.ruby-version` and `.python-version` as their actions do, `packageManager` with a checksum, and
  the version that `dtolnay/rust-toolchain@1.90` has as its ref, on GitHub's machines too.
- **Deleting the worktree you pushed from no longer fails the jobs still to run.** A background run made each job's checkout
  from the folder it was started in, so `git worktree remove` after a merge failed the rest of its set. It needs the
  repository only now, and says so when that one is gone.
- **The worktrees of a repository share its checkouts**, by the name of the repository's folder: a push from a new worktree
  finds the dependencies already installed, and no longer leaves checkouts of its own on the disk. Watched branches are
  those that the main working tree's settings name.
- **An entry of a matrix that leaves an output empty no longer clears what another entry gave it**, as on GitHub: the jobs
  that need the matrix lost it when each entry sets an output of its own.
- **A job run on a working tree with changes no longer keeps a watched branch's jobs from running on that commit.** The
  agent took it for the commit's own.
- **A box on Instabox or Boat can no longer fill this machine's disk or memory with its log.** The agent copied the whole log
  and read it into memory, however large: a test that prints without end could stop every project's jobs. A log over 50 MB
  keeps its end now, which says how the job ended. A box that sends more all the same is stopped, and its job fails.
- **A box can no longer stay for ever.** The 120-minute limit was kept by the box alone, where the job can take it away. The
  agent keeps its own now: a box that still runs its job 155 minutes after it began, or 5 minutes after a cancel, is
  deleted. On Boat such a box had no end, and cost money until someone deleted it.
- **A pull request's jobs on GitHub's machines go by their settings there from the start.** Whether one could run was read
  with the settings for this machine: a step left out by `on: github` still kept its job from running, and one left out
  here only let a job start there and fail. It is so for your own pull requests too, with `pull_requests: all`.
- **A job of a repository whose remote is a relative path (`../web.git`) runs on another machine or a box too.** Its commit
  couldn't be fetched there: the path was read from Towerline's own folder. It is kept as the whole path now, one given
  with `--repo` (as a hook gives it) too, so a machine limited to such a project (`towerline machines limit`) has to be
  given it again.
- **Ctrl-C, or a stop signal, no longer ends `towerline run` before its command when it comes just as the command
  starts.** On a busy machine the run could end at once with exit code 130, with its command still running and no longer
  in the queue. It waits for the command now, as at any other time.
- **A run no longer fails because the agent takes more than 5 seconds to start.** An agent just started has 15 seconds to
  answer now, which a very busy machine may need. Ctrl-C ends that wait at once.
- **A job goes to those of its targets that can run it.** A step that needs a secret or an action Towerline doesn't know can
  be left out on one target (`on: { github: { skip: [sign] } }`), but only the settings for this machine were looked at: such
  a job was refused though GitHub's machines would have run it, and one whose step was left out here only went there and
  failed. A target that can't run a job is passed over now, and the run and `towerline jobs` say why.
- **A watched branch runs when your jobs all run elsewhere.** The agent only knew a repository once a job of it had run on
  that machine: with `slots: 0`, or with every job on a cloud, `watch:` ran nothing and didn't say so.
- **A watched branch runs on any code host**, without a status where that isn't GitHub. Its set was refused at each look.
- **An agent started on a copy of Towerline's folder leaves the original's jobs alone.** After a move to another Mac, or with
  a backup put back, it took the jobs that hadn't ended for its own: it posted `lost: its run went away` on their commits
  and canceled their runs on GitHub, while the first agent still followed them. On the same machine it removed their
  containers too. It ends them in its own history only now, and its log says so. The first start of this version can't
  tell a copy yet.
- **An agent whose folder was deleted or moved stops, after about a minute.** Nothing could reach it any more, to use it or to
  stop it, and it ran until the next restart of the machine.
- **On a paid Instabox plan, as many jobs run at once as it runs boxes.** The agent took the number of boxes there may be,
  stopped ones too: 500 on Pro, which runs 100. On a Team plan, which has no such number, it ran one job at a time.

## 0.29.0

macOS's question about your Documents folder no longer stops the queue, and comes once instead of after every upgrade.

- **macOS asks about your Documents folder once, not after every upgrade.** On a Mac where the agent is a service, run
  `towerline agent install` again, once, after this upgrade. Upgrade when nothing runs, and be there to click Allow: macOS
  may ask twice, about this version and then for good. Until you install it again, macOS goes on asking at each version, and
  `towerline agent status` says so. This also ends a failure: a job that waited while Homebrew replaced Towerline could be
  refused its project's folder ("Operation not permitted").
- **A folder macOS asks you about no longer stops the queue.** After an upgrade, macOS may ask again whether Towerline may use
  Documents (or Desktop, or Downloads), and until you clicked Allow, the new agent answered nothing: no job ran, in any
  project. Now it goes on without that folder, and `towerline agent status`, `towerline ls` and the agent's log say which
  one it can't open and what to click. Only the watched branches of the projects in it wait.
- **An agent that doesn't answer is no longer said to be "not running".** `towerline agent status` and `towerline agent
  restart` say that it is there, with its pid. A job that was waiting for its slot goes on waiting for that agent, where
  it gave up after two tries.
- **A job refused its project's folder after an upgrade says why**: "Operation not permitted" came with nothing more. macOS
  may refuse the folder to what the old version started, once that version is deleted.
- **Boat is no longer said ready when its account can't start a box**, such as once its trial is over. `towerline agent
  status`, `towerline jobs` and a run's warning say why, and a job goes to its next target. Before, it was sent to Boat
  and failed.
- **Towerline is built with Bun 1.5** (1.4.2 before), with its security fixes for TLS and HTTP, which a router speaks to
  your other machines. The downloads are about twice as large: 65 to 76 MB, where 0.28.0's are 24 to 35 MB.
- **Your copy of the dispatcher** (`.github/workflows/towerline.yml`): GitHub's own actions are at their latest versions,
  which run on Node 24. Copy it again to have them. If you only raise the versions in yours, give both `setup-node` steps
  `package-manager-cache: false` as well: from version 5 on, `setup-node` may keep a cache by itself, and a job of any
  commit could then leave files that the next one reads.

## 0.28.0

What explains a failed job stays: its log for 7 days, and the files it uploaded, such as a test report.

- **A failed job's log is still there days later.** Logs are kept for 7 days however many jobs run, not only the newest 100,
  which were a few hours' worth on a busy machine. They take 1 GB in all at most (5 GB before): past that, the logs of
  jobs that passed or were canceled go first. A log that isn't there says so, with these limits.
- **The files a failed job leaves are kept.** An `actions/upload-artifact` step now keeps its files, such as a test report
  with its screenshots, where it was skipped before: `towerline files <job>` lists them and says where they are. The
  workflow needs no change: `if:`, `path` with its wildcards and exclusions, `if-no-files-found`, `include-hidden-files`,
  `overwrite` and `archive` mean what they mean on GitHub. It works for jobs on this machine, in a container or not. Those
  of a job on another of your machines stay on that one, and its log says so. Those of a job on an Instabox or Boat box come
  here before its box is deleted. A job on GitHub's machines keeps none yet. Files go as logs do: 7 days, 1 GB in all,
  those of jobs that failed last; a job keeps 200 MB and 5,000 files at most. Such a step fails for what it fails for on
  GitHub (no `path`, a name used twice): `actions: { actions/upload-artifact: skip }` in towerline.yml skips it, as before.

## 0.27.0

Less disk: the agent deletes the checkouts of folders you deleted.

- **Checkouts nobody can use any more are deleted.** Background jobs run in checkouts Towerline keeps for each folder they
  are started from. When you delete that folder, such as a worktree made for one task, the agent now deletes its checkouts
  a day after their last job, or after seven days when it can't be sure the folder is gone for good (its parent is
  missing too). Everything in them goes, files git ignores included. Those of a folder that is still there are never
  deleted. `towerline agent status` says how much disk they take, and `--json` has it as `agent.checkouts`.

## 0.26.1

A fix for Macs: the jobs Towerline starts for a watched branch run at full speed.

- **Jobs of watched branches run at full speed on a Mac.** They are started by the agent, and macOS slowed down the agent's
  launchd service and all it started: their CPU work took over twice as long as the same started by a hook or in a
  terminal, enough for tests to time out on a busy machine. **Run `towerline agent install` once after upgrading**: an
  upgrade doesn't change the service installed. `towerline agent status` says so until you do. Linux is not affected.

## 0.26.0

Less waiting: tiny jobs start at once, a lock can count on your machines only, and `towerline ls` shows the jobs still to
come.

- **A tiny job no longer waits for a slot**: give it `weight: 0` in towerline.yml (or `--weight 0`). It takes no slot of
  this machine and starts at once, however many jobs wait, so the jobs that need it can go on, those for a cloud target
  first. At most four such jobs run at once, and their locks hold as any job's. On a cloud target or another of your
  machines, such a job counts as one. A Towerline older than this refuses a towerline.yml with `weight: 0`.
- **A lock can count on one target only**: `on: { local: { locks: ["web:db"] } }` on a job holds `web:db` when it runs on your
  machines, and not in a cloud box, which has a database of its own. A lock keeps a job from the target it is for, not
  from the next in its list. `locks` at a job's top level hold wherever it runs, as before. `on: local` and `on: here` may
  now be said on any job, so `--on here` takes this machine's locks (and its `env` and `skip`) by itself. In `--json`:
  `locksOn` beside `locks`, and `waitsFor.on`. A Towerline older than this refuses `locks` under `on:`.
- **`towerline ls` shows the jobs still to come**: those a run will queue once the ones they need end, with what they wait
  for (`to come  web › ci/e2e  after ci/changes (3rd in line here)`), under the target they are for. It also says how
  much of each cloud target is in use, idle ones too (`instabox: 0 of 1 in use`). In `--json`: `targets[].toCome` and
  `targets[].room`. An idle cloud target is now in `targets` too.
- **Going back to 0.25.0 means starting with an empty queue and no job history** (`state.db` moved away): this release's
  agent changes that file's schema when it first starts, whether or not you use the settings above.
- **Folders an image made as root are said once**, with the command that deletes them, rather than tried again every minute.
  Only an image made for it leaves any, with the usual Docker on Linux.

## 0.25.0

A security fix: upgrade every machine that runs Towerline. And a job can run in a container of its own.

- **Security: Towerline ran code from the folder it was started in.** Every release before this one read the project's
  `bunfig.toml`, which can name code to run, and its `.env`. So any `towerline` command in a project's folder, even
  `towerline --version`, ran what that project's commit said, as you. Now it reads neither. Until you upgrade, run
  `towerline` only in projects you trust: don't start it in one you cloned and haven't read.
- **A job can run in a container of its own**, on any machine of yours: Docker on Linux, Apple's `container` on a Mac (Apple
  silicon, macOS 26). It is off unless you ask: `towerline run --job ci/test --container node:24-bookworm` once, or
  `container: node:24-bookworm` on a job in towerline.yml. The job sees its own copy of the repository and nothing else of
  the machine, has no `sudo`, and may be cut from the network (`network: false`) or given a size (`cpus`, `memory`). When
  it ends, however it ends, its container is removed with all it installed, and so is an image Towerline downloaded for it.
  On your machines, a job that asks for a container never runs without one: it goes only to a machine that can make it, and
  `towerline agent status` there says why it can't.

## 0.24.0

A new machine finds yours by its name on Tailscale, from any network.

- **Join by name from anywhere on Tailscale.** `towerline machines add` prints this machine's name on Tailscale too, and
  `towerline join <that name>` finds it from any network, also on a phone, whose system doesn't know Tailscale's names. The
  number to type and the yes stay. The dashboard says both names while you add a machine, now with the port when it isn't
  7433.

## 0.23.1

CI can start by itself for every push: a project needs no pre-push hook.

To use it, add the pattern, then once, in the repository: `towerline run --detach --set ci`, so the agent knows it. Keep
the agent running with `towerline agent install`.

- **CI on every push, with no hook.** `watch:` takes patterns: with `"*": ci`, the agent runs the set `ci` for each new
  commit on any branch of the repository, a new branch's first too, whichever machine pushed it, and the results show on
  the pull request. `"dependabot/*": false` leaves branches out. Only the repository's own branches run, never a fork's;
  whoever can push to it can then run code on your machine. An older Towerline refuses settings with a pattern.
- **Watched branches are looked at every 30 seconds**, not 2 minutes: a merge into `main` starts its jobs sooner.

## 0.23.0

You say which projects each of your machines may run, and the code of the others is never sent to it.

- **Limit a machine to some projects.** `towerline machines limit phone web` has it run only that project's jobs, and it is
  never sent the code of another; `--off` lets it run every project again, and `machines add --only web` limits it before
  its first job. A project is known by its repository's address, not its folder's name. `towerline machines` says what each
  may run, and `--json` has `projects`. Machines you have go on running every project.
- **Choose it on the dashboard too:** the Machines page has what each machine may run, and the choice while you add one.
- **A limited machine hears and asks for no more than its projects.** The names of the router's other running jobs aren't told
  to it, and what it pushes of other projects (`--may-push`) runs on that machine itself. But one that may push isn't held by a
  limit: what it pushes runs on the router, and can read every project there.
- **A router put back to an older Towerline ignores limits:** it doesn't know of them.

## 0.22.0

Adding a machine takes two commands, or its name and a number, and your machines find each other at home and away.

- **Two commands add a machine.** `towerline machines add` prints a code, and `towerline join <code>` on the other machine
  joins, starts taking jobs, and offers to keep running after a restart. It needs no name: the machine says its own.
  `towerline join` alone asks for the code. It replaces the line for `towerline config set router`, which takes the code too.
- **Or join by name, with no code:** `towerline join mac` while `machines add` waits there. The new machine shows a number,
  you type it on the other, and say yes on the new one. Both see another number when a machine is in between.
- **Your machines connect at home and away.** `towerline machines add` and `towerline config set listen` find this machine's
  address on Tailscale too, and a machine that joined tries every address. A router that listened already goes on as it was:
  run `towerline config set listen` once to have both, then add again the machines that joined before.
- **Machines have names you choose.** `towerline machines rename phone pixel` works while it runs jobs, and for this machine
  too. Until you choose, a name is short and leaves out your user name (`macbook-pro`), since it is on your commits'
  statuses: this machine's may change with this version. A job that ran keeps the name it ran under.
- **Add, approve, rename and remove machines on the dashboard.** The Machines page shows the code to run on the other
  machine, and waits for it. One that joins by name asks there: you type the number it shows. A machine that may push is
  still added in a terminal.
- **`towerline machines` is easier to read**: how each machine is, and what it does or needs. Its system and version are in
  `--json`, which is as it was.
- **Your machines find the router again when its address at home changes.** It listens at its new address, only behind
  the same Wi-Fi router, never on a café's. They ask their own network, in words only it can answer, and trust only its
  certificate. No more `config set listen` and adding them again.
- **`towerline machines remove --all`** cuts off every machine and makes a new certificate.
- **The connection between your machines is stricter.** Only TLS 1.3 is spoken. A machine with no key can only try to join,
  and nothing it sends is read when its code isn't good. The agent's log says who joined, was removed or was refused (20
  refusals an hour at most), and from where, never a code or a key.
- **An address that ends in a number is an IPv4 address written whole** in `listen` and `router`: `0`, `127.1` and `0177.0.0.1`
  are refused, in `config.json` too. For every network, say `0.0.0.0`.

## 0.21.0

The dashboard shows all your machines as one target, as `towerline ls` and the menu bar do.

- **The dashboard shows your machines as one target.** What runs now has one branch for them, `Local`, with the slots of
  each; a run says which machine it ran on; and the queue has lanes for each of them, under one title.

## 0.20.0

A project says `local`, and its jobs run on any machine of yours with room.

- **`local` is every machine of yours.** A job whose targets have `local` runs on this machine first, and, when it is full,
  on another you connected with `towerline machines add` that runs its system: nothing to change in a project. With no
  other machine added, all is as before. Only a pushed commit's jobs leave this machine. `targets: [here]` keeps a job on this machine, `--on here` this once, and
  `machine` still means the others only. A job on another machine still sees `TOWERLINE_TARGET=machine`.
- **A one-command job can run on your other machines**: say what it may run on, `runs-on: [macos, linux]`, or `linux` with
  `x64` or `arm64`. One that says nothing stays on this machine, as before: it may need its sign-ins.
- **A job can ask for a processor** on your other machines: a workflow's `runs-on: [self-hosted, linux, x64]` no longer goes
  to an ARM one.
- `on: { local: … }` applies on all your machines; `on: { here: … }` on this one only.
- `towerline ls` and the menu bar show your machines as one: this machine's slots, then every job with where it runs.
- A Towerline before this refuses a `towerline.yml` that has `runs-on` or `on: here`, and knows no target `here`: upgrade
  your machines first.

## 0.19.0

Connecting another of your machines takes one command here and one line there, and each says what comes next.

- **Adding a machine is one command here, and says the rest.** `towerline machines add phone` finds this machine's address
  and starts listening there by itself, prints the steps for the other machine, and in a terminal waits and says when it is
  connected. `towerline config set listen` takes no address either; giving one still works.
- **The other machine says what is left to do** once it joined (how to keep it running, how to take more jobs), and at once
  when its version isn't the router's, which gets it no job. When it can't reach the router, it says what to check.
  `config set listen` and `config set router` print this in place of all the settings; their `--json` is as before.
- **The menu bar icon is replaced after an upgrade.** Homebrew deletes the old version while its icon still draws, and the
  new icon then didn't know it and gave up (`the icon didn't come to the menu bar`). If it happens with 0.18.0 or before:
  quit the old icon from its menu, then `towerline menu`.
- **An agent that stops leaves a push that waits for its commit at once.** It finished its look at the remote first, or
  took one more, which held it up, and a commit that came just then was run by an agent on its way out.

## 0.18.0

Several machines, one queue: a push's jobs run on this computer, on your others, and on the clouds, wherever there is room.

- **Your other computers run your jobs.** A new target, `machine`: `targets: [local, machine, boat]` runs a job here, then on
  any computer of yours that is connected and has a free slot, then on a box. It needs no SSH, no open port and no copy of
  the project: it asks for a job, gets its commit from this machine, runs it in a new folder that is deleted after, and
  sends its log as it comes. How to set it up: https://towerline.dev/docs/targets/machine.
- **Where a job ran is said by the machine's name**: `passed on phone` on the commit, and `phone` in `towerline ls` and
  `status`, on the dashboard and in the menu bar. Their `--json` has it as `machine`, beside `target`.
- **Your machines connect to each other.** On one, `towerline config set listen <its address>`, then `towerline
  machines add phone` prints a line to run on the other, which works once, for 15 minutes. The other connects, and opens
  no port of its own. Only TLS, with a certificate the first one makes and the other checks before it sends anything. Both run the same version of
  Towerline: one of another version stays connected, gets no job, and both machines say which to upgrade.
- **Push from a laptop, and your router runs the checks.** `towerline machines add laptop --may-push` lets what that machine
  pushes run on this one's queue, over all its machines and clouds. Off by default: it lets that machine choose what runs
  here. When the router can't be reached, the checks run on the laptop as before, and the push says so.
- **`towerline agent install` works on Linux**, as a systemd service of your user: the agent starts with the machine, with
  nobody signed in, and comes back after a crash or an upgrade. `agent status --json` says which service as `service`.
- **The agent's service finds your tools.** On a Mac too, it keeps the `PATH` of the shell you run `towerline agent install`
  in, and no other variable. One installed before has launchd's short `PATH` until you install it again.
- **`towerline machines`, and the dashboard's Machines page, list them all**: which is the router and which are runners,
  each with its system, version, slots, what it runs, and whether it is connected. `--json` for scripts.
- **An upgrade goes through when the folder the agent was started from is gone** (a deleted git worktree). The agent kept
  that folder as its own, couldn't run the new version from it, and stayed on the old one. It now works from Towerline's
  own folder. An agent of 0.17.0 or before that stayed behind: `towerline agent restart`, from any folder that exists.

## 0.17.0

A machine that only decides where jobs go: the first step to several machines sharing one queue.

- **A machine has a role.** A router decides where each job goes; a runner runs some of them. One computer is both, as
  before: nothing changes unless you say so. (A second computer as a runner of this one's queue comes next.)
- `towerline config set slots 0`, or the dashboard's Settings page, makes a machine a router only: its jobs go to their
  other targets, and one that can only run here is refused at once, saying why. What runs goes on to its end.
- `towerline config` and `towerline agent status` say the machine's role (`role` in their `--json`), as does the
  Settings page, which says what a change of role does before you save it.

## 0.16.0

A push's jobs run at the same time, on every target with room: this machine's slots and the clouds at once.

- **A run's jobs no longer wait for each other.** `towerline run --set` and `--job` queue each job as soon as those it
  `needs` ended, and each goes to the first of its targets with room: this machine's slots and the clouds at once. A
  set's order is now only the order its jobs are queued in. Where one must not overlap another, name a lock both use,
  or make it a workflow's job with `needs`.
- A matrix's entries run at the same time too, as many as its `max-parallel` says (it was read, and limited nothing).
  With `fail-fast`, the first that fails cancels those that run or wait, as on GitHub.
- In the foreground (no `--detach`), jobs that may run on this machine still take turns, since they share the working
  tree; those that run elsewhere run beside them.
- `towerline cancel` on one of a run's jobs stops that job and those that need it; the rest of the run goes on (it
  stopped there before). Its messages name the job they are about when the run has several.

## 0.15.0

This machine's settings without looking for their file: a command, and a page of the dashboard.

- `towerline config` says this machine's settings (its slots, its cloud targets, the variables its providers' keys are
  in) and what the agent runs with; `towerline config set slots 3` changes one, `towerline config unset slots` puts it
  back to its default. `--json` for scripts. A change is checked first, and `config.json` is written whole or not at all.
- The slots are taken by the agent that runs, at once: no restart. Fewer than a waiting job needs is refused, saying
  which job. The cloud targets and the keys' variables still need `towerline agent restart`, and the command says so.
- The dashboard has a Settings page, which shows the same settings and changes them. It is the one thing the dashboard
  changes: with its key, and from its own page only.
- `towerline agent status --json` says where the cloud targets' names came from (`targetsFrom`).
- A run of a watched branch never gets a provider's API key from the agent's environment, even when `config.json` names
  another variable for it while the agent runs.
- The dashboard no longer goes back to a filter that was being typed when its page is left.

## 0.14.0

The dashboard, redesigned: towerline.dev's design, and filters to find the runs of a branch, a pull request or a job.

- The dashboard has a new design, towerline.dev's. What runs and waits is drawn as a line with a branch for each target;
  the jobs that ended are grouped by push, folded when they all passed, with failures as the only red; a run shows its
  trip from the queue to its end with its log beside its details. The Queue page shows 6 hours by default (it was a
  day), the Performance page puts the jobs that take the most time first, and Signals lists runs by branch and time. It
  works on a phone's width, in light and dark, and with the keyboard, and says so when the agent stops answering.
- The dashboard's Runs page filters by branch and pull request besides project, job, state and stretch, as they are
  chosen and for what runs and waits too. A job or a branch is found by a part of its name, and the filters suggest what
  there is. A run queued before its pull request was opened is found with it.
- The Runs page says where each job ran, how many jobs each state has, and when older ones are left out; its p50 and p90
  are one job's, no longer several jobs' together. A branch or a pull request there leads to its runs.
- A dashboard refresh keeps what is open, the focus and the text being selected or typed, and a project keeps its colour
  whatever the Queue page shows.
- `towerline history --json` says the target each job ran on (`target`).

## 0.13.0

Boat as a third cloud target, and API keys for the providers: a machine with no browser (a server, a CI runner) runs
jobs on Instabox and Boat with a key in `CI_INSTABOX_KEY` or `CI_BOAT_KEY`. A target that isn't set up is never a
surprise: `towerline agent status` says each target is ready or why not and what to do, and a run warns when its jobs
pass over one.

Upgrading from 0.12.0: the agent restarts into the new version on its own once nothing runs or waits. A Towerline
before 0.13.0 refuses a job that lists `boat` among its targets, and a `config.json` with `"keys"`: add them once the
machines run 0.13.0. A job is no longer given the variables of the providers' keys (`CI_INSTABOX_KEY`, `CI_BOAT_KEY`,
and those `"keys"` names) from the run's environment. An agent the CLI starts gets the keys set where it is started;
one already running doesn't: `towerline agent restart`, and `towerline agent status` says when it lacks a key the
shell has.

- Boat as a third cloud target (`boat`, TOW-34): a job can run on a new [Boat](https://boat.dev) box (Ubuntu on
  x86-64), with none of your stored secrets and no snapshots, labeled with its job. A box lives 10 minutes past the
  last time its agent asked after its job, so a stopped or crashed agent leaves it no longer. A machine turns it on
  with `"targets": ["github", "boat"]` in its `config.json`, and needs the `boat` CLI, signed in or with its key.
- Providers' API keys from the environment (TOW-40), for a machine with no browser to sign a CLI in: Instabox's in
  `CI_INSTABOX_KEY`, Boat's in `CI_BOAT_KEY`, or the variables `"keys"` in `config.json` names. A key that is set
  comes first, else the CLI's own sign-in. An agent the CLI starts gets them; no job does.
- A target that isn't set up is never a surprise: `towerline agent status` lists each target, ready (with its key or
  its CLI's sign-in) or why not and what to do; a run warns once when its jobs pass over a target that can't run
  jobs; and the reasons say what to do (install the CLI, set the key's variable or sign in, or that the provider
  refused the key).
- What runs a job on a box of its own is shared between providers (`src/boxes.ts`); Instabox's target is now one of
  them, with no change in what it does.
- Two jobs starting at once on two box providers no longer make the same mirror of their repository twice (one of
  them failed to start).

## 0.12.0

Instabox as a second cloud target: a job can run on a new Instabox box, which gets none of your credentials and is
deleted when it ends. A machine turns it on in its `config.json`, and a project says how many of its jobs run at once
on each cloud target.

Upgrading from 0.11.0: the agent restarts into the new version on its own once nothing runs or waits. A Towerline
before 0.12.0 refuses a job that lists `instabox` among its targets, and settings with `targets:`: a project adds them
once its machines run 0.12.0. Nothing changes for a machine that doesn't turn Instabox on.

- Instabox as a cloud target (TOW-27): a job on `instabox` gets a new Instabox box, with none of its user's
  credentials and tagged with the job, deleted when it ends. Its commit is sent from a mirror of its repository that
  the agent fetches with this machine's own git access (so a private repository needs nothing more), Towerline's
  release is installed and checked, its steps run as on GitHub's machines, and its log and result come back the same
  way. It uses the `instabox` CLI and its sign-in (`instabox login`); as many boxes at once as the account's plan runs
  (`maxMachines`: one on the Free plan), Linux only, and the box's own tools for now. A machine turns it on with
  `"targets": ["github", "instabox"]` in `config.json`.
- An agent's cloud targets can be named in `config.json` (`"targets": [...]`): an agent started on demand or by
  launchd had no lasting way to be given `TOWERLINE_TARGETS`, which still comes first when it is set.
- A cloud target is one row of a table (`src/targets.ts`): the agent and `towerline jobs` know targets from it.
- `targets:` in `.towerline/towerline.yml` says, per cloud target, the most of the project's jobs that run there at
  once (`targets: { instabox: { max_jobs: 5 } }`). The target's own limit holds over it (GitHub's 20, an Instabox
  plan's): a run and `towerline jobs` say when it asks for more, and go on. A Towerline before this one refuses
  `targets:`.
- A target a machine didn't turn on is skipped in a job's targets while another remains (`targets: [github,
  instabox]` runs on GitHub's machines where Instabox isn't on), and refused, saying so, when none does. A Towerline
  before this one refuses such a job: a project lists `instabox` once its machines have this version.
- No box is left behind: the agent deletes a job's box when the job ends, when it stops, and when it starts again
  after a crash; a box no agent asks after for 10 minutes stops its steps and powers itself off; a run is at most 120
  minutes (it fails then), and a box is deleted 130 minutes after it was made whatever happens.

## 0.11.0

Watched branches: the agent checks a branch on the code host (`watch: { main: pre-push }`) and runs a set for a new
commit there that no job here ran, a merge above all, as a pre-push hook does for a push. And a job's status says
which target ran it.

Upgrading from 0.10.0: the agent restarts into the new version on its own once nothing runs or waits. A repository is
watched from the first background run of it with this version (its checkouts then say what they are of), and the
first head the agent sees of a watched branch is kept, not run. A Towerline before 0.11.0 refuses settings with
`watch:`: a project's pre-push hook that adds it asks for 0.11.0 or later. The statuses of jobs still waiting are
posted again once, in the new words.

- A job's status on its commit says the target that runs it, in its words: `running on local`, `passed on github in 1
  min 41 s`, `waiting for a slot on github` when only one target may run it. Its name stays `towerline/<job>`, which
  a branch rule can require wherever the job ran.
- Watched branches (TOW-38): `watch:` in `.towerline/towerline.yml` (`watch: { main: pre-push }`) has the agent ask
  `origin` for a branch's head every 2 minutes and run the set for a new commit there that no job here ran (a merge on
  the code host, or a push from elsewhere), as the pre-push hook's run would (`--detach --report --replace`): the
  newest head only, an older one's jobs still waiting replaced (those running go on). The first head seen is kept, not
  run. It watches the repositories its background runs have checkouts of: a checkout says its folder and project
  (`repository.json`), so a repository is watched from its first background run with this version. `towerline jobs`
  lists what is watched. A Towerline before this one refuses settings with `watch:`.

## 0.10.0

Fixes to GitHub's machines as a target: the dispatcher's checks have readable names on every pull request, and a pull
request's job there no longer tells a Towerline it runs that it is on GitHub's machine.

Upgrading from 0.9.0: the agent restarts into the new version on its own once nothing runs or waits. A project that
copied the dispatcher (`.github/workflows/towerline.yml`) copies it again, and comments out its `pull_request` to
leave it off.

- The dispatcher's jobs have plain names, "dispatched job" and "pull request": GitHub shows the name of a job it
  skips as written, so on a pull request their checks were named with their expressions (`inputs.name`,
  `${{ matrix.cell.id }}`). The run's name still says which job it is. A project with the dispatcher copies it again.
- A pull request's job on GitHub's machine (`towerline pull-request run`) no longer passes on what that machine is to
  Towerline (`TOWERLINE_HERE`): a Towerline the job ran, as Towerline's own tests do, took itself for GitHub's.
- The dispatcher has `pull_request` on: Towerline's own repository checks its pull requests from forks with it. A
  project that copies it comments it out to leave it off, as before.

## 0.9.0

GitHub's machines, the first cloud target: a workflow job whose settings list `github` runs there, through the
repository's copy of `.github/workflows/towerline.yml` (or the file `dispatcher:` names), with the agent's `gh` login
or a token in its environment; the agent follows it and keeps its log, and with `--report` sets its status on the
commit as a local job's. With `pull_request` on in that dispatcher, pull requests from forks and bots (or every one:
`pull_requests: all`) run their `github` jobs that can run there on GitHub's machines (below: what can't).

Upgrading from 0.8.0: the agent restarts into the new version on its own once nothing runs or waits (if it says it
is another version than the CLI, `towerline agent restart`). It checks GitHub as it starts: `TOWERLINE_TARGETS=` in
its environment leaves the target out. Its queue's state gains the jobs' recipe and where they run, so going back to
0.8.0 refuses it (0.8.0 says to update Towerline). A project that copied the dispatcher before copies it again
(`runs-on` is JSON now).

- Settings per target: `on:` in a job's settings (`on: { local: { skip: [...] }, github: { env: {...} } }`) says what
  applies on one target only, over what applies on all: its `env` and steps to `skip` add, its `sudo` replaces.
  `defaults:` may say it too (`env`, `sudo`). Steps see `TOWERLINE_TARGET` (`local`) beside `TOWERLINE=1`. `sudo` is
  allowed by default on every target but this machine (each gives a job a fresh one), refused by default here.
- `.github/workflows/towerline.yml`: the workflow that runs a job of Towerline's on GitHub's machines, started with
  its spec and the tools its setup steps ask for (TOW-10).
- The agent side of targets that run workflow jobs themselves (GitHub's, below, the first): the agent starts a job
  there, follows it, keeps its log and ends it; its run waits, shows the log and hands its outputs on. Canceling it, leaving its run, or stopping the agent stops it there. A command runs only here.
  On such targets, each matrix entry goes to those that run its system (`runs-on`), and one that none runs fails,
  saying so; the request names the tools its steps set up (`{"node": {"version": "24"}}`), and the dispatcher installs
  them by name; its last line, `towerline-result: {"v":1, "exitCode": …}`, says how its steps ended (`exitCode` null
  when no step ran).
- The GitHub target (`github`, TOW-10): a workflow job whose settings list it runs on GitHub's machines, through the
  repository's copy of `.github/workflows/towerline.yml` (it now takes `runs-on` as JSON: copy it again). The agent
  asks GitHub with a token in its environment (`GH_TOKEN`, `GITHUB_TOKEN`) or else `gh`'s login, checks it can as it
  starts and every 5 minutes, and says why when it can't (a job whose targets all can't run is refused saying so).
  Only a commit runs there: from a clean tree, of a github.com repository, and pushed (a `--detach` run waits for its
  push, up to 10 minutes). `TOWERLINE_TARGETS` in the agent's environment names its cloud targets (`github` by
  default, empty for none).
- `dispatcher:` in towerline.yml: the dispatcher's file in `.github/workflows` when it isn't `towerline.yml` (a project
  whose `ci.yml` is it). The dispatcher checks out the commit with its history and branches, as a checkout here has.
- A job's status on its commit (`--report`) links to where it runs, once that has a page (its run on GitHub).
- Pull requests on GitHub's machines: with `pull_request` uncommented in the dispatcher, GitHub starts it for every
  pull request, and Towerline acts on those from forks and bots (`pull_requests: all` in towerline.yml: every one).
  It runs there the jobs that have `github` in their targets and can run there (no `run:` job, services or
  containers, Windows entries), each after the jobs it needs, on a machine per system and per version of a tool its
  jobs ask (`towerline pull-request plan|run`). The others are said as not run, in the run's summary and as warnings.

## 0.8.0

Workflow jobs: a project's GitHub Actions jobs, copied into `.towerline/workflows` (`towerline import`), run through
the queue here (`towerline run --job ci/test`), and `.towerline/towerline.yml` says where and how each runs (targets,
weight, env, steps to skip, sudo, locks) and which run together (`sets:`, `towerline run --set pre-push`).

Upgrading from 0.7.0: the agent restarts into the new version on its own once nothing runs or waits (if it says it is
another version than the CLI, `towerline agent restart`). Its state is the same as 0.7.0's, so going back keeps the
queue and the history.

- npm: `towerline` and one package per platform's binary (`@towerline/darwin-arm64`, …), built by each release and
  tested on a machine without Bun; published once npm's trusted publishing is set up for them.
- Workflow jobs: `towerline run --job <workflow>/<job>` runs a job of the project's `.towerline/workflows` (GitHub
  Actions' syntax, read with GitHub's own parser and expression evaluator), after the jobs it `needs`. Each matrix
  entry is a job of the queue (`ci/test (macos-latest, 20)`), which waits for a slot and runs its steps here, in the
  repository's root: `run:` steps with their shell, folder, env, `if:`, `continue-on-error` and `timeout-minutes`;
  `GITHUB_ENV`, `GITHUB_OUTPUT`, `GITHUB_PATH` and `GITHUB_STEP_SUMMARY`; `needs` and outputs; `hashFiles`. Actions
  come from a table: checkout, caches and artifacts are skipped, `setup-*` use the installed tool; `actions:` in
  `.towerline/towerline.yml` adds a project's own. Services, containers, reusable workflows, other actions, secrets
  and `sudo` (unless the job's settings say `sudo: true`) are refused: `towerline jobs` says what keeps each job from
  running, and a run that reaches one exits 125. `github.event_name` is `workflow_dispatch` where the workflow has it.
  Steps see `TOWERLINE=1`.
- `towerline jobs [--json]`: the project's jobs, where each may run, and whether it runs here.
- Routing in `.towerline/towerline.yml`: `defaults:` and `jobs:` say each job's `targets` (the queue gives it the first
  with room), `weight`, `env`, the steps to `skip` (by id or name), its `locks` (with the defaults' and `--lock`'s), and
  whether its steps may run `sudo`. A name with `run:` is a one-command job (no `skip` or `sudo`: it has no steps). A
  name that names no job and has no `run:`, or a step that isn't there, is an error. `towerline run --on TARGET` runs a
  job on that target this once, in place of its settings' targets (`local`, the only one until the first cloud target);
  its weight and its other settings still apply.
- `sets:` in `.towerline/towerline.yml` names jobs run together: `towerline run --set pre-push` checks them all, then
  runs each in turn (the rest after a failure, a job several need once) and exits with the first failure's code; a
  canceled job, or the run stopped (Ctrl-C, SIGTERM, SIGHUP), stops it. An unknown set, or one naming no job, is
  refused. With `--detach`, for the commit.
- `towerline import <workflow file>` copies a workflow (`.github/workflows/ci.yml`) into `.towerline/workflows`, lists
  its jobs and what keeps each from running here, and, for one in `.github/workflows`, says to remove the original
  once its jobs run here. It never overwrites a workflow, and copies none GitHub's parser refuses.
- `towerline run --detach --job <workflow>/<job>` queues a workflow job for a commit and returns: the commit's own
  workflows say what it is, and each matrix entry chosen for this machine runs in a checkout of the commit, in the
  background.
- The menu bar icon gives way to the new version's after an upgrade: `towerline ls --json` says the version that
  answered (`towerline`), and an icon of another version runs that one's `towerline menu`. When it can't, it goes on
  drawing, says so in `menubar.log` with what to run, and doesn't try that version again. An icon from before this one
  needs `towerline menu --stop`, then `towerline menu`, once.
- The agent asks an upgraded program that didn't run again (10 times, 30 s apart) instead of only once: one still being
  installed, or that macOS checks on its first start, kept the agent on its old version until `towerline agent restart`.
  If it gives up, its log says so, and what to run.

## 0.7.0

Signals and a dashboard: the patterns in the queue's history that cost time, and pages of what the agent keeps (runs, a
run's log, the queue over a stretch, performance and the signals) in the browser.

Upgrading from 0.6.0: the agent restarts into the new version on its own once nothing runs or waits (if it says it is
another version than the CLI, `towerline agent restart`). Its state moves to a newer schema (`dirty`), so going back to
0.6.0 means starting with an empty queue and no job history (`state.db` moved away). The menu bar shows Open dashboard
once its helper is started again (`towerline menu --stop`, then `towerline menu`).

- `towerline signals [--project P] [--since 7d] [--json]`: the patterns in the jobs the agent keeps that cost time, most
  time first. Waiting for a slot (and, for waits an agent of 0.6.0 or later read the machine's load in, how busy it was
  meanwhile: another slot may help, or not), waiting for a lock, flaky runs (failed on a commit the job also passed on),
  the same commit passing again, and runs canceled after half their usual time or more. A signal shows once it covers 10
  minutes and 1% of the time run; the others are listed, so it is clear what was looked for. Each row gives the
  `towerline history` command that lists its runs; `--json` their ids too (docs/samples/signals.json). It reads what
  `history` reads: an agent of 0.5.0 or later.
- A run marks its job `dirty` when its working tree has changes to tracked files as it queues it: it ran them, not its
  commit alone. A dirty run counts for neither commit signal. `status` says it, and `history --json` and `status --json`
  (`dirty`). A background run (`--detach`) runs a checkout of its commit, never dirty.
- API v1: a job request takes an optional `dirty`; jobs carry it when true.
- `towerline dashboard [--no-open] [--no-start]`: pages of what the agent keeps, in the browser. Runs (what runs and
  waits, then the jobs that ended, by project, job, state and stretch) and a run (its fields, its wait and run as a
  timeline, what ran while it waited, its log followed while it runs). The queue over a stretch (each target's slots as
  lanes, its jobs on the first lanes free when they started, since jobs don't say which slot they had; more lanes when
  more ran at once than the slots now; times in the agent's time zone; and how many waited), performance (each job's
  `stats`, and a line of its run times) and the signals (each with the runs it counts; for a wait for a slot, how busy
  the machine was is unknown unless an agent of 0.6.0 or later read it). The agent serves them on 127.0.0.1 only, from
  the first time it is asked, behind a key that is new each time it starts and that the browser sends in a header, never
  in an address (the browser is opened with a ticket for it, good once for a minute); it only reads. `--no-start`
  starts no agent. The menu bar has Open dashboard while an agent runs (`--no-start`).
- API v1: `POST /v1/dashboard` (its address, with its key, and one with a ticket), and `GET /v1/jobs/{id}/log` (its end,
  or from a byte).

## 0.6.0

CPU and memory per job: how heavy each job is, to tell whether two of them can run together, and whether a machine
whose jobs wait was busy or idle meanwhile.

Upgrading from 0.5.0: the agent restarts into the new version on its own once nothing runs or waits (if it says it is
another version than the CLI, `towerline agent restart`). Its jobs are kept, without CPU or memory. Its state then has a
newer schema, so going back to 0.5.0 means starting with an empty queue and no job history (`state.db` moved away). A
run of 0.6.0 can report to an agent of 0.5.0, which ignores the usage.

- CPU and memory per job: `towerline run` reads its command's processes every 2 s (`ps` on macOS, `/proc` on Linux)
  and says, when it ends, its CPU as a share of the machine (the p95 of the readings, and the average over the whole
  run) and its peak memory. The agent reads how busy the machine is every 5 s, and keeps the mean over each job's
  wait. `towerline status` shows them, `history` each run's CPU p95, peak memory and the machine's load while it
  waited, `stats` each job's median CPU p95 and highest peak; `--json` too (`cpuP95`, `cpuAvg`, `peakRss`,
  `waitLoad`). A run too short for 3 readings (6 s) has no CPU p95, and `history` says the machine's load only for a
  wait of 1 s or more. A job an older run ran has no CPU or memory (the agent still keeps its wait's load); one an
  older agent kept has neither.
- API v1: a run's end report takes an optional `usage` (`cpuP95`, `cpuAvg`, `peakRss`); jobs carry `cpuP95`, `cpuAvg`,
  `peakRss` and `waitLoad` when known.

## 0.5.0

History and stats: what the jobs the agent keeps say. Which runs failed, how long a job usually takes and whether its
run time is getting better, and how long jobs wait to start (for a slot or a lock); and, where the queue is seen,
about when a running job ends and a waiting one starts.

Upgrading from 0.4.0: the agent restarts into the new version on its own once nothing runs or waits (if it says it is
another version than the CLI, `towerline agent restart`). Its jobs are kept; from now on those that ended more than 60
days ago are deleted. `history` and `stats` ask an agent of 0.5.0, and say to restart an older one. A menu bar icon
that runs keeps the old helper: `towerline menu --stop`, then `towerline menu`, shows the estimates and the jobs that
ended lately.

- `towerline history` lists the jobs that ended, newest first, filtered by `--project`, `--name`, `--state` (`replaced`
  among them), `--since` (`90m`, `24h`, `7d`, up to `30d`) and `-n`. Each shows how it ended, how long it waited and
  ran against its usual time (the median of its passed runs in the last 30 days), whether it was slow, and what ran
  while it waited. Above them: the p50, p90 and slowest of the passed runs, and the trend against the stretch before.
- `towerline stats` gives one row for each project's job: runs, the share passed, the p50 and p90 of the passed runs,
  the median wait (from queued to started) of those that started, the slowest passed run and the trend (or how many
  passed runs there were, in the stretch or the one before, when too few for one). Then each project's minutes run
  and waited. Both have `--json` (docs/samples), and start the agent when none runs.
- `towerline ls`, `status` and the menu bar say about when a running job ends, and about when a waiting job starts
  (the queue run forward with the usual times, slots and locks); `status` says the usual time too. The menu lists the
  last 5 jobs that ended, with how they ended and their logs. `--json`: `usualMs`, `endsAt`, `startsAt`, and `recent`
  in `ls`.
- The agent keeps ended jobs 60 days, and deletes older ones when it starts and once a day.
- API v1: `GET /v1/history?since=<ms>`; `GET /v1/jobs` takes `usual=1` (each job's usual time) and `recent=N`.

## 0.4.0

Locks: jobs that use one port, one database or one device take turns on it, while the jobs that share nothing with
them use the other slots. More than one slot is safe once the jobs that can't run side by side say so.

Upgrading from 0.3.0: the agent restarts into the new version on its own once nothing runs or waits (if it says it is
another version than the CLI, `towerline agent restart`). Its jobs are kept. A run that names a lock refuses to run on
an agent from before locks, rather than run without it. A menu bar icon that runs keeps the old helper: `towerline
menu --stop`, then `towerline menu`, shows the lock a job waits for.

- `towerline run --lock NAME` (more than once for several): the job runs only when no running job holds any lock it
  names, so jobs that use one port or one database take turns while others use the free slots. Locks go in the order
  the jobs came, all of a job's at once, and are free once the job ends, however it ends. `ls`, `status`, their
  `--json` (`locks`, `waitsFor`) and the menu bar say which lock a waiting job waits for, and which job holds it (or
  reserved it before). A nested run uses its job's locks, and refuses one its job doesn't hold (2); when the agent
  can't say which its job holds, it doesn't run (125). An agent from before locks would run the job without them: the
  run leaves instead (125), saying to restart the agent.
- API v1: a job request may name `locks`; the `queued` and `waiting` events say the `lock` a job waits for.

## 0.3.0

Push first, check after: a pre-push hook queues its checks for the commit pushed and the push goes at once. Each check
runs when it has a slot (it may start while the push still goes), in a checkout of that commit, and posts its status
on the commit, which its pull request shows beside CI's checks. A newer push of the branch replaces the checks of the
older one still waiting.

Upgrading from 0.2.0: the agent restarts into the new version on its own once nothing runs or waits, and its jobs are
kept (their state moves to the new format as it starts). A menu bar icon that runs keeps the old helper: `towerline
menu --stop`, then `towerline menu`, shows each job's branch and pull request.

- `towerline run --replace` cancels the older jobs of the same repository, project, name and branch that still wait
  when its job is queued (`--replace=running`: the running ones too), as a CI's `cancel-in-progress` does. The replaced job keeps
  which one replaced it (`status`, `replacedBy` in its `--json`), and its run says so.
- `towerline run --detach` queues the job for a commit (`HEAD`, or `--commit`) and returns with its id: a background
  run waits for its slot and runs the command in a checkout of that commit, one of a few git worktrees each project
  keeps in Towerline's folder, never the working tree, and keeps its log. A pre-push hook's push goes on while its
  jobs wait and run. One that doesn't pass is said in a macOS notification (`TOWERLINE_NOTIFY=0` turns them off).
- `towerline run --report` posts the job's status on its commit at the code host as it changes, named
  `towerline/<job name>`: pending, then success, failure or error, beside the pull request's other checks. On GitHub
  it goes through `gh`, with your own login, and needs `--name` (the status's name is public). Its commit not there
  yet (a pre-push hook's), the post is tried again; a background job whose commit hasn't come ten minutes on is
  canceled, its push having never happened.
- Each job says what it was run for: its branch and repository, from git (`--branch`, `--repo` and `--commit` say them
  instead), and its pull request, which the agent finds through `gh` when the run doesn't say it (`--pr`). `status` and
  the `--json` of `ls` and `status` have all three (`branch`, `repo`, `pr`); `ls` and the menu bar show the branch and
  the pull request's number.

## 0.2.0

The queue at a glance and in its logs: an icon in the macOS menu bar, the output of a run kept as its job's log, and an
agent that keeps itself up to date.

Upgrading from 0.1.0: an agent of 0.1.0 that runs keeps serving until it stops (`towerline agent status` says it is
another version). Once nothing runs or waits, stop it with `kill` and the pid `towerline agent status` shows; the next
run starts the new one. From 0.2.0 on, the agent does that on its own.

- After an upgrade the agent restarts into the new version on its own, once nothing runs or waits: it watches its
  program, and its jobs aren't lost.
- `towerline agent restart` restarts the agent once its jobs end (after a change to `config.json`, for instance).
  Meanwhile it takes no new job: new runs wait for the next agent, and say so.
- `towerline agent install` and `uninstall` wait for the agent's jobs to end before it hands over, and `install`
  checks that launchd's agent is the one serving. Once installed, the CLI starts the agent through launchd.
- `towerline agent status` says when the agent is leaving, when it is another version than the CLI, and whether
  launchd's agent is the one serving.
- `towerline run --log` keeps the command's output as its job's log, for `towerline logs` (and `--follow`) and
  `status`, while it still goes where it was going, in order when stdout and stderr go to one place. A terminal is
  left as it is and its output isn't kept. Logs are private files in Towerline's folder (`logs/`), 50 MB at most
  each, kept for 7 days and the newest 100.
- `towerline menu` puts Towerline's icon in the macOS menu bar: how many jobs run and wait, and a menu with each
  job, where and for how long, its log and a cancel. `--stop` takes it out. It ships in the macOS archives and the
  formula (`towerline-menubar`).
- `towerline ls --json` says each job's `log`.
- API v1: `POST /v1/agent/stop`; `GET /v1/agent` says `launchd` and `leaving`; a job request may ask `keepLog`.

## 0.1.0

The local queue: heavy jobs from many projects take turns on this machine instead of slowing each other down until
they fail.

- `towerline run -- <command>` waits for a slot, then runs the command in the same terminal and exits with its code.
  It refuses to start on a nearly full disk, and a nested run uses the slot its job already holds.
- `towerline ls`, `status`, `logs` and `cancel`, with `--json` for scripts and the menu bar.
- The agent keeps the queue: it starts on demand, or runs as a launchd service with `towerline agent install`
  (macOS). Its slots come from `config.json` in Towerline's folder.
