# The command line, the dashboard and the menu bar

Part of [the plan](../PLAN.md). Read it before you change the CLI's commands and `--json`, the dashboard's pages, or `menubar/`.

## The command line

| Command                                                    | Does                                                 |
| ---------------------------------------------------------- | ---------------------------------------------------- |
| `towerline run [--name N] [--weight W] [--log] -- <cmd>`   | wait for a slot, run the command, exit with its code |
| `… run [--commit C] [--branch B] [--repo U] [--pr N\|URL]` | the same, saying what it was run for                 |
| `towerline run --detach … -- <cmd>`                        | queue it for the commit and return; it runs later    |
| `towerline run --report … -- <cmd>`                        | post its status on its commit as it changes          |
| `towerline run --replace[=running] … -- <cmd>`             | cancel older runs of the job on its branch           |
| `towerline run --lock NAME … -- <cmd>`                     | run only when no running job holds the lock          |
| `towerline wait [--commit C] [--timeout 30m] [--json]`     | wait until a commit's jobs ended: 0 when all passed  |
| `towerline rerun <job>` / `rerun --failed [--commit C]`    | run a job again for its commit, or the failed ones   |
| `towerline history [--project P] [--since 7d] [--json]`    | the jobs that ended, newest first, and their times   |
| `towerline stats [--project P] [--since 7d] [--json]`      | each job's runs, share passed, p50, p90 and trend    |
| `towerline signals [--project P] [--since 7d] [--json]`    | the patterns that cost time, and the runs of each    |
| `towerline run --job <workflow>/<job> …`                   | a workflow's job, after those it needs, through it   |
| `towerline run --on TARGET …`                              | on that target, this once, over the settings         |
| `towerline run --set NAME …`                               | the jobs of a set, at once where there is room       |
| `towerline jobs [--json]`                                  | the project's workflow jobs, and whether each runs   |
| `towerline import <workflow file>`                         | copy a workflow into `.towerline/workflows`          |
| `towerline pull-request plan [--json]`                     | on GitHub: a pull request's jobs, and where they run |
| `towerline pull-request run [--cell ID]`                   | on GitHub: run one machine's jobs of the plan        |
| `towerline ls [--json]`                                    | what runs and waits, by target                       |
| `towerline status <job>` / `logs <job>` / `cancel <job>`   | one job                                              |
| `towerline files <job> [--json]`                           | the files its steps kept, and where they are         |
| `towerline agent [install\|uninstall\|status]`             | the local agent                                      |
| `towerline config [--json]` / `config set\|unset …`        | this machine's settings, and a change to one         |
| `towerline menu [--stop]`                                  | Towerline's icon in the macOS menu bar               |
| `towerline dashboard [--no-open] [--no-start]`             | the dashboard, in the browser                        |

Results go to stdout, messages to stderr. `--json` is stable: the menu bar draws it. Its shapes carry a `schema`
number; within one, fields are only added. `docs/samples` holds examples, which the tests check the CLI still gives.

- `ls` doesn't start an agent: with none, nothing runs or waits. A waiting job is shown under the first target it
  lists, with its place in that target's line.
- A job is named by its id or the start of it, when only one id starts so.
- `logs` shows the log a target keeps: a file's contents (`--follow` until the job ends), or where it is (a URL). A
  local job keeps one when its run was asked to (`--log`); otherwise its output went only where it was going.
- `cancel` waits up to 10 s in all for a running job to stop, and says how it ended: `canceled`, or (exit 1) `lost`
  when its run went away first, or that it is still stopping.

## The dashboard

Pages of what the agent keeps, easier to read and compare than a terminal's tables: `towerline dashboard` opens them in
the browser. A web app the agent serves (decided 2026-12-14), not a Mac app: it works on Linux too, the same design can
be the cloud's later, and the menu bar stays the Mac's quick look (Open dashboard).

- **Served by the agent, when asked.** `towerline dashboard` asks the agent (`POST /v1/dashboard`, on its socket,
  starting it as `run` does), prints the address and opens it (`open`, `xdg-open`; `--no-open` only prints it). The
  agent starts it on the first ask, on a free port, and keeps it until it stops: an agent nobody opens it for listens on
  no port. With `--no-start` it starts no agent: with none, it says so (exit 1); the menu bar's Open dashboard uses it.
  An agent from before it answers 404, and the CLI says to restart it.
- **On 127.0.0.1 only, behind a key.** The key is 32 random bytes, new each time the agent starts, kept in its memory
  only, and given only on its socket (only its user can reach it). The address `towerline dashboard` prints carries it
  after `#`, which a browser never sends: the page keeps it (for that address only) and sends it in a header
  (`Authorization`), never in an address, so it isn't in a referrer, a history or a server's log, and another site's
  page can't send it. The browser is opened with a ticket instead (`#ticket=`), good once and for a minute, which the
  page trades for the key (`GET /api/key`): a command line is seen by the machine's other users while it runs, and a
  ticket read there is soon used or old. A used ticket given again means someone else had it too: the key is replaced
  then, and the pages that had it must be opened again. `towerline dashboard` never opens the browser with the key. The
  page itself, its script and style need no key; what the agent keeps does. The agent answers only requests for its own
  address (the `Host` 127.0.0.1 or localhost and its port: no other site's name that resolves here), and only reads
  (GET), but for this machine's settings and machines, and a job it runs again: it has no route of the socket's, and
  cancels nothing. A change (`POST /api/settings`, `POST /api/machines/…`, `POST /api/runs/{id}/again`) takes the key and
  this page's own `Origin`, and is never a GET a link could make. So the key is worth what `towerline machines` is: it can
  add a machine, never one that may push; and `towerline rerun` of a job kept here, for the commit it had, with no word of
  the request in its command but the id of a job that is there. Its answers allow no script but its own, no frame, no
  referrer, nothing kept.
- **Pages made by the agent.** Each page is HTML the agent makes from the same views as the CLI's `--json` (history,
  `ls`, `status`): every value escaped there (a project, a branch, a command are anyone's text), put in place by the
  page's script, which asks again every 3 s while the tab is seen: a refresh keeps the focus, what is open, text being
  selected and a filter being typed, and the header says when the agent last answered. Once it doesn't, a banner says
  since when, that the page shows what it last said, and how to open it again. The page, its script, style, icon and
  fonts are built into the binary (the fonts' licence too, at `/fonts/OFL.txt`); the agent reads its own state for the
  pages, and no file but a job's log.
- **The design is towerline.dev's** (`site/DESIGN.md`), for a tool: the queue as a line with a branch for each target
  in its colour, square boxes, round stations only. Yellow is the user's machines, and what is chosen. Red is only what failed
  or was lost. A project's colour is none of the targets'. Light and dark, as the system is; on a phone nothing scrolls
  sideways but a table of numbers. The policy allows no inline style, so a share is an SVG's, and a colour a class.
- **Tested in a browser** (TOW-84): its script is run by no other test, and one of its pages lets a machine in. A check of its
  own (`pnpm check:dashboard`, `checks/dashboard`) uses it as a person does, against agents of its own: once with the
  pointer and once with the keyboard alone. What a page's scripts throw, or its policy keeps out, fails it. It is apart from `pnpm check`, which runs on machines without a browser, and
  one without Chrome fails it, saying that it didn't run. The browser is driven by Bun itself (`Bun.WebView`), so no
  package is added, as Playwright or Puppeteer would be. It is the Chrome that is installed, always one started for the tests, with
  a profile that goes with it. WebKit, which a Mac has without installing anything, runs all of it but the keyboard: Tab
  moves no focus there (looked at with Bun 1.5.0).
- **Runs**: what runs and waits, as a line: those that wait are its stations, in their order, with what each waits for
  and about when it starts; each target in use is a branch, its jobs with how far they are of their usual time. The
  user's machines are one (`Local`), with the slots of each, and a job on another says which (TOW-51). The jobs to come
  are at the end of their target, each a hollow station with what it waits for: they have no page. The first three are
  named, and a button unfolds the rest (TOW-60). On a machine that may push, what its router runs of it is apart, under the
  router's name, as it takes none of this machine's slots (TOW-95). The page waits half a second for the router, then shows
  what that one said last. Then
  the jobs that ended, by push (a project's commit on a branch; runs of changes over it apart), newest first, in whole
  pushes of 200 jobs at most (said when there are more): a push says how its jobs went, and is folded unless one of them failed, was lost or was slow, a
  state or a job is asked for, or it is the only one; what the reader opens or folds stays so. They are filtered by
  project, branch, pull request and job (those four for what runs and waits too), state (or several, as a signal's link
  asks: `canceled,replaced`) and stretch (24 hours, 7 or 30 days). A branch or a job is the one of exactly that name,
  else any with the text in it. A run queued before its pull request was opened is shown with it once another run of its
  commit and branch knows it. The p50, p90 and slowest are said when the runs are one job's: over several jobs they say
  nothing.
- **A run**: its trip, with a station when it was queued, started and ended, and between them how long it waited and
  ran, in about the shares of its time (beside its usual time); its log, followed while it runs: its last 64 KB first,
  then what it adds; what it is (the fields of `status`); and what ran on its target while it waited (Towerline doesn't
  say which held it back). Only a log in the logs folder is read (`GET /v1/jobs/{id}/log` on the socket says the same).
- **A run that didn't pass** can be run again from its page (TOW-89): the button names the targets it may run on. Once it
  was, the page says how the new run goes, or that it is to come, and so does any later look at it: found by its project,
  name, commit and repository, whoever ran it again. One that needs a terminal says the command.
- **A pushed job** has a page and its log at `/pushed/<id>`, with what the router tells of it: no command, no use of the
  machine, nothing of what else ran there. The agent asks for it as `towerline status` and `logs` do.
- **The queue**: each target's slots as lanes over a stretch (1 hour to 7 days, 6 hours by default), the user's machines
  first, under one title, each with its own lanes (this one's, then the others' by name), each job that ran on as many lanes as its weight takes, a link to it, marked in red when it failed or was lost,
  coloured by project (by the order the projects kept first came in, so a project keeps its colour whatever the page
  shows; past five, a grey). With a project asked for, the others' jobs stay in grey: its jobs waited behind them. Below
  them, how many jobs waited at once, and the times (on the round times of the agent's time zone, a change of its clock
  in between included). Jobs don't say which slot they had: each is laid on the first lanes free when it started, which
  is what slots are in all but name. More ran at once than the slots now (they were more then) takes more lanes. Those
  that took no slot are on lanes beside them, said as such.
- **Performance**: each project's time, then `stats` as a table, the jobs that ran the longest in all first (runs,
  failures, total, p50, p90, slowest, median wait, CPU p95, peak memory and trend, each job leading to its runs), with a
  line of each job's run times over the stretch (the median of its passed runs in each twelfth of it). Jobs with too few
  passed runs to compare are apart.
- **Signals**: `signals` as a page: each that shows, with its jobs (each leading to its runs on the dashboard, with the
  runs it counts, by branch and time, each leading to its page, and the `towerline history` command), then those that
  didn't.
- **Router** (Machines until 0.33.0, whose address and name still lead there; TOW-122, as in the mockup the owner said yes to):
  who says where each job goes, and all that it can go to. First a picture of it, whose words are all text: the projects, the
  router's station, its standby's beside it (yellow is the one that has the pushes), and a line for each machine and cloud,
  dotted while it gets no job. Then who routes, with a box to have the standby take over or not; the standby (› The standby);
  the machines; and the clouds: how each is, how many of its jobs run, and the variable its key is in. A runner's page has its
  router and itself: which others that one has isn't known there. When `config.json` can't be read, only the clouds say so.
  - **On a router it adds machines** (TOW-49): the code to run there, which only the page that asked for it has, in its memory
    (never kept, nor in an address); while the page is seen it asks every second, which keeps the wait by name open, and shows
    a machine that asks: what it calls itself, its system and address, and a field for the number it shows. The page never has
    that number before it is typed: the agent says it once it was right, with the ✓, so the yes on the new machine can be
    checked against it. Never a machine that may push: that takes a terminal.
  - **It renames and removes them** in their row, removing once asked again, and has what each may run and its labels chosen
    under it (`docs/plan/labels.md`). A runner's page changes nothing.
  - **Each part is put in place alone** at a refresh, so what is being typed in one stays: every part is there whatever it has
    to say. Its one link to another site, the standby's guide, opens a tab of its own: a join's code is in this one's memory.
- **Settings**: `towerline config` as a page: this machine's role, the slots, the cloud targets with how each is, and
  the variable each provider's key is in (its name: a key is never shown, kept or repeated). Each part is saved on its
  own, and says under it how that went. A refresh leaves a part being changed as it is. It has no button to restart the agent: the dashboard
  is the agent's, and would go with it; it says the command.
- **Later**, with cloud targets: what they cost, by target and project, and what a job would cost there.

## The menu bar

A small Swift helper that only draws `towerline ls --json`: a count of running and waiting jobs, and a menu with each
job, its log and a cancel. What it shows and what its items do are the CLI's.

- `towerline menu` starts it (`towerline-menubar`, in `menubar/`), detached, on Towerline's folder: one per folder, a
  lock there (`menubar.lock`) keeping a second from drawing. The one with the lock says so in `menubar.json` (its pid,
  the Towerline version that started it, its program), which `towerline menu` waits for: it leaves one of its own
  version, and replaces another's (after an upgrade): the new one, started with `--replacing` and the old one's pid,
  stops it once it runs (if that pid is still a helper's), then takes the lock, so one that doesn't start leaves the
  old one drawing, and one that can't write `menubar.json` then draws all the same. `--stop` takes it
  out; its menu quits it too. Nothing starts it otherwise: not a run, not the agent, not a login item. A stray `menubar.*` file concerns
  `towerline menu` alone: the agent and runs don't look at them.
- It calls towerline as the CLI was called (Homebrew's `opt` link, which outlasts an upgrade), with the agent's
  environment. It asks `towerline ls --json` when Towerline's state changes (it watches `state.db` and its WAL), when
  its menu opens, and every 15 s; `ls` starts no agent, so with none it says so and waits.
- After an upgrade it gives way on its own: `ls --json` says the version of the Towerline that answered (`towerline`),
  whatever its schema, and when that isn't the helper's, it runs that Towerline's `towerline menu`, which replaces it
  with its own. When that fails, it goes on drawing, says so in `menubar.log` (with what to run), and doesn't try that
  version again. A helper from before 0.7.1 doesn't: `towerline menu --stop`, then `towerline menu`, once.
- The icon: a stack, and beside it how many run, then how many wait (`2·3`); a warning sign when `ls` fails or speaks
  a schema it doesn't know ("run `towerline menu` again"). VoiceOver reads it. The count is of this machine's own jobs:
  not those to come, which hold no place, nor those its router runs. `?` stands for it when an agent is there but doesn't
  answer (TOW-88): the menu says so, since when, and copies `towerline agent status` for a terminal.
- The menu, by target: each job (project › name; running for how long and where, or waiting and its place in line).
  A job's log opens in a text editor (`open -t`), never by what its name says it is; a URL only when it is https.
  Cancel runs `towerline cancel`; for a running job it asks first, Don't cancel the default. Job names are shown as
  text, control characters as `?`.
- The jobs to come are lines at the end of their target, three at most and how many more; they can't be clicked. What was
  pushed from here is below the targets, under its router's name, with a job's log and Cancel: `towerline logs` brings a
  log the router keeps into a file only the user can read, in the system's temporary folder.
- A job that ended lately has its log, and Run again when `ls --json` says where it may run (`recent[].again`): `towerline
  rerun`, from Towerline's folder, whose words are shown when it refuses.
- A folder the agent can't open is said above the targets, by its projects. When macOS keeps it closed, or may be asking,
  one line opens Privacy & Security › Files and Folders.
- Open dashboard runs `towerline dashboard --no-start`, while an agent runs (the menu starts none, and with
  `--no-start` neither does the command, should the agent have left since); when it fails, it says why.
- Found beside the binary (an archive), in its Homebrew keg's `libexec`, or `TOWERLINE_MENUBAR`. The release builds it
  universal (Apple silicon and Intel), signed ad hoc as the CLI is, in both macOS archives. Its test: it draws
  `docs/samples/ls*.json` and its own samples as `menubar/test/describe.txt` says (`menubar/build.sh --check`: CI on
  macOS, the pre-push hook on a Mac, the release on each archive).

## The standby

This machine's standby ([standby](standby.md)) in the menu bar and on the dashboard (TOW-106; the owner said yes to a mockup). It
is there only on a machine that has one set up. Who has none is shown nothing about it, but on the Router page: that one says
that jobs wait meanwhile, and the command that sets one up.

- **Whose the pushes are is one line** of the menu, above the targets: "Your pushes: this Mac" or "the standby", and under it how
  the standby is (`agent.standby`, which `ls --json` has as `standby`). Its items pause it or have it take over again (`towerline
  router pause`, `resume`), and open the dashboard at the Router page. The icon stays as it is: the numbers are of
  jobs, and a standby that is in trouble keeps nothing here from running. Such words are red on the dashboard.
- **What is said of it is the first that holds**: its starter doesn't answer; it is there, or there and not working; it is paused;
  not ready; it can't start; ready. When its GitHub token isn't enough, or ends within 14 days, that is said too.
- **What it did while this machine was away has a list of its own** for an hour, or until it stands in again (`back.json`, by the
  jobs' ids): nobody saw it run. Those that didn't pass come first. The menu names three of `ls --json`'s five, the
  dashboard three and up to 100 more behind a button. They aren't among those that ended lately meanwhile, and the queue has them as
  any other job. One that only waited there, for this machine or until a newer run replaced it, did nothing: it isn't in this list
  but in that one. `ls --json` alone asks for it (`/v1/jobs?back=1`), so nothing else reads the file.
- **On the Runs page** a strip says that the standby has the pushes still, for the minute that it takes to give them back.
- **On the Router page** its part says whose pushes it hears, and why not the others', what it did last, when its starter
  answered, and where that is. The box above it, "takes over while this Mac is away", does what `pause` and `resume` do: the
  starter has heard of it by the time the page says so. The page changes nothing else of it yet (TOW-121 has what will come):
  setting one up needs a terminal, with keys to type.
