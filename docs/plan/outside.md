# Pull requests from outside, on a cloud

Part of [the plan](../PLAN.md). **A design, not built** (TOW-78): read it before you let code from outside run anywhere but on GitHub's machines.

A pull request from a fork goes through no hook, and no watched branch has it. A bot's goes through no hook either, but its branch is in the repository itself: `watch:` with `"*"` runs it, as the project's own, unless the project
leaves such branches out (`"dependabot/*": false`). The repository's dispatcher runs both, on GitHub's machines (docs/plan/github.md › Pull requests), which cost a public repository nothing. This is what it would take for the router, or its standby, to run them on a cloud of its user's.

Decided by the owner (2026-12-16): one router for each owner, with no shared service. Code from outside never runs on a machine of the user's. Where a job runs, and what it may use, is said by the
**base** branch. The same job (repository, commit, name) never runs twice, whoever asks: but for one that ran as code from outside, which runs once more when its commit is the project's own (How it runs).

## What a cloud must promise

A stranger's code is root on its box. So whatever any box of that account can reach is the stranger's too, and what a box lacks at first (a program, a file) keeps nothing from it. A cloud can be
used only when **the account itself** has nothing to reach. That is not so of the ones there are, with the key that the user's own jobs have (2026-12-28):

- **Instabox**: on a paid plan every machine of a workspace has the workspace's shared folder, to read and to write, with no access control inside it and no way to leave it out. The template of its CI has none, for want of the
  program that mounts it: that is no promise. On the **free plan** a workspace has no such folder. Towerline takes it off the
  boxes of the user's own jobs (docs/plan/boxes.md), which isn't Instabox's promise either: not enough for a stranger's.
- **Boat, Celesto**: not looked at.

So such a job needs **a workspace of its own**, on the free plan, with a key of its own beside the one of the user's jobs. Towerline asks what plan that key's workspace has (`whoami`) as it is saved, at each check and before
each box, and runs nothing with one that isn't free. That workspace runs one box at a time and starts 100 a day at most, and can't cost anything, which is the limit on what a stranger may spend. More room, in a paid
workspace that only strangers' boxes use, would let one leave something for the next: not at first.

## Where one may run

- **`outside:` takes a list of clouds** beside `true` (GitHub's machines, through the dispatcher) and `false`. One of the two runs a job, never both: with a list, the dispatcher's plan says that the
  router does. `local`, `here`, `machine`, a machine's name and a cloud that can't promise the above are refused as the settings are read.
- **`outside:` is read from the default branch**, not only from the base: the author of a pull request picks its base, and an old branch may say what the project no longer wants. So is who may start one.
- An older Towerline refuses settings with a list there, all of them. The router, its standby, each machine and the dispatcher have the version that knows it first.

## Whose settings

The base branch's commit says which jobs there are, where each goes, what each needs, its `if`, its matrix, its tools and its limits. **The steps alone are the pull request's own**, read on the box from its checkout. A
job that only the pull request has doesn't run. The commit that runs is its head, not its merge with the base.

One test holds it: a head that changes all of that, and `towerline.yml` too, is queued as the base would be, but for the commit, the branch, the pull request and its event.

## Who may start one

As GitHub has it: whoever had a pull request merged here before, or may push here, starts theirs at once. **Anybody else waits for the user's yes**, most bots too. `outside_approval: everyone` has all of them wait but those who may push.

- **The yes is for one commit.** What is pushed after it waits again.
- **It is a commit status**, `towerline/approval`: a router and its standby know the same, a branch rule can ask for it, and only who may push can post one.
- `towerline pulls` lists those that wait, and `towerline pulls approve web#12` shows whose it is, its commit and its files, and asks. When the pull request has another commit by then, nothing is approved.

## How it hears

It asks for the open pull requests of each such repository every 30 seconds, in one question to GitHub: nothing to install, and no address that others can reach. Only repositories that its login may push to. The first look
runs nothing. **A branch of the repository itself that `watch:` runs is not from outside**, whoever pushed it: the project said so, and its jobs run once, as its own. A project that wants a bot's code off its machines leaves its branches out of
`watch:`, as today, and only then are they heard here. A new head ends what the one before had, and so does closing the pull request. The standby and its starter ask the same, with a token that may read pull requests: a standby on Cloudflare is sent again for that.

## How it runs

A job of it is marked, for as long as it is kept, and the rule is held three times:

- **The queue gives it to nothing but a target that takes such jobs**, whatever its targets say: not `local`, no machine, no `rerun --on`.
- **Whatever would run it here refuses it**: a runner though its router sent it, a machine that asks a standby, and this one's own command. A standby that gives its work back, and a machine that reports, can't take the mark off.
- **Nothing of its commit is checked out on a machine of the user's**, a standby's container included: it is fetched into the mirror, without a working tree, and sent on as a pack. A hook or a git setting that it brings runs nowhere.

What asks whether a commit has its jobs already leaves these out: a pull request that is merged by a fast-forward is the same commit on `main`, which runs there as the project's own.

A box has no key and no token, as every job's. It is deleted as the job ends. A job has the base's `timeout-minutes`, or an hour.

## What would be left

- Whoever got one pull request merged can start others with no yes, as on GitHub.
- A yes is for code that somebody read: Towerline shows where, and can't read it for them.
- A passed check of a pull request is its author's word, as with every CI that runs a pull request's own steps.

## Why it waits

It takes a second account of the user's, and three pull requests with a security review, for what GitHub's machines do already. Worth it where those are paid for (a private repository with pull requests from outside), or for a check
that they can't run. In order: the setting, the mark, the three refusals and the workspace's check; hearing them, the yes, and the standby; the dashboard and the docs. Then a trial with a real fork (TOW-73 needs the same).
