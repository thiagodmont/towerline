# Towerline

**Every project, one queue, any machine.** All your projects share one queue, and each CI job runs where it fits: this
machine, GitHub's runners, or a Linux box on Instabox, Boat or Celesto. Each result lands on its pull request, and the command
line and the macOS menu bar show every project's jobs, wherever they run.

[![Latest release](https://img.shields.io/github/v/release/thiagodmont/towerline?color=111111&label=release)](https://github.com/thiagodmont/towerline/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-111111)](LICENSE)
[![macOS and Linux](https://img.shields.io/badge/runs%20on-macOS%20%7C%20Linux-111111)](https://towerline.dev/docs/quickstart)

![Three projects' jobs merge into one queue, which sends each where it fits: this machine, GitHub's machines, an Instabox box or a Boat box.](.github/assets/route.png)

**[Website and docs](https://towerline.dev)** · [Quickstart](https://towerline.dev/docs/quickstart) ·
[Add it to your project](https://towerline.dev/docs/add-to-your-project) · [Why](https://towerline.dev/why) ·
[Changelog](CHANGELOG.md)

## Why

GitHub Actions minutes for private repositories ran out, so the checks moved to a pre-push hook on the laptop: fast and
free, for one project at a time. Then several projects and coding agents pushed at once: on a 12-core laptop, a
13-minute pre-push hook met another project's test suite on every core, the browser tests timed out, and pushes failed
with nothing wrong in the code.

All on GitHub cost too much; all on the laptop jammed it. What works is choosing per job, without being tied to one
provider: the quick checks here, the heavy ones on a Linux box, the macOS build on GitHub's runners. Towerline puts them
in one queue: Actions minutes go only to the jobs you send to GitHub, and the command line and the menu bar show every
job, wherever it runs. It is not a hosted CI service: a small agent on your machine owns the queue.
[Why Towerline exists](https://towerline.dev/why).

## Install

```sh
brew install thiagodmont/tap/towerline
```

Or with npm, on macOS and Linux (arm64 and x64; Linux with glibc, so not Alpine):

```sh
npm install -g towerline
```

Or download a binary for macOS or Linux (the same ones) from [Releases](https://github.com/thiagodmont/towerline/releases):
it needs nothing else to run. The macOS ones are signed ad hoc, not notarized: one downloaded with a browser is
quarantined, and macOS won't open it until you clear that (`xattr -d com.apple.quarantine towerline`, or Open Anyway in
System Settings › Privacy & Security). Homebrew and `curl` don't quarantine it.

## Try it

```sh
towerline run -- pnpm test   # wait for a slot, run the command here, exit with its code
towerline ls                 # in another terminal: what runs and waits
towerline menu               # the same in the macOS menu bar (macOS 13 or later)
towerline dashboard          # runs, logs, history and signals in the browser, served on 127.0.0.1
```

Put `towerline run --` in front of a git hook's or a coding agent's heavy commands, and they take turns.
[Quickstart](https://towerline.dev/docs/quickstart).

## Add it to your project

1. Say what to run in `.towerline/towerline.yml`: commands of your own, or the jobs of your GitHub Actions workflows
   (`towerline import .github/workflows/ci.yml` copies one into `.towerline/workflows`).

   ```yaml
   jobs:
     checks/test: { run: pnpm install --frozen-lockfile && pnpm test }
     ci/e2e: { weight: 2, locks: ["web:db"] } # the job e2e of .towerline/workflows/ci.yml
   sets:
     pre-push: [checks/test, ci/e2e]
   ```

2. Queue the set from your pre-push hook, so the push goes at once:

   ```sh
   #!/bin/sh
   # .githooks/pre-push (chmod +x it, and git config core.hooksPath .githooks)
   while read -r _local_ref local_sha remote_ref _remote_sha; do
     case "$remote_ref" in refs/heads/*) ;; *) continue ;; esac # branches only, not tags
     case "$local_sha" in *[!0]*) ;; *) continue ;; esac        # a deleted branch has nothing to check
     towerline run --detach --report --replace --set pre-push \
       --commit "$local_sha" --branch "${remote_ref#refs/heads/}" --repo "$2" >/dev/null || exit 1
   done
   ```

   Or with no hook: `watch: { "*": pre-push }` in `towerline.yml` has the agent find each push by itself
   ([Watch branches](https://towerline.dev/docs/guides/watched-branches)).

3. Push. Each check runs in a checkout of the commit when it has a slot, and posts `towerline/<name>` on the pull
   request beside CI's.

[Add it to your project](https://towerline.dev/docs/add-to-your-project) goes through it step by step, with
Towerline's own setup as the example ([`.towerline/towerline.yml`](.towerline/towerline.yml),
[`.githooks/pre-push`](.githooks/pre-push)).

## Where jobs run

| Target     | What it is                                                                                      | Docs                                                                 |
| ---------- | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `local`    | Any machine of yours, this one first: fast feedback with your own tools, and no bill.           | [Slots and locks](https://towerline.dev/docs/guides/slots-and-locks) |
| `github`   | GitHub's Linux and macOS runners, started through a small dispatcher workflow, on your minutes. | [GitHub](https://towerline.dev/docs/targets/github)                  |
| `machine`  | Your other machines only, which connect to this one and run jobs in their slots.                | [Your other machines](https://towerline.dev/docs/targets/machine)    |
| `instabox` | A new [Instabox](https://instabox.sh) Linux box per job, deleted when it ends.                  | [Instabox](https://towerline.dev/docs/targets/instabox)              |
| `boat`     | A new [Boat](https://boat.dev) Linux box per job, with none of your stored secrets.             | [Boat](https://towerline.dev/docs/targets/boat)                      |
| `celesto`  | A new [Celesto](https://celesto.ai) Linux box per job, on credit, with no subscription.         | [Celesto](https://towerline.dev/docs/targets/celesto)                |

Each job lists its targets, and runs on the first with room: one target to pin it, a second for when the first is full;
with no list (in the job or `defaults:`), it runs here. Cloud targets run workflow jobs; a `run:` command runs here,
or on another machine of yours when it says `runs-on`.
`github` is on by default, Instabox, Boat and Celesto once a machine turns them on, and more providers are coming.
[Targets and routing](https://towerline.dev/docs/targets).

A push made while this machine is asleep waits for it. Or a standby in your own Cloudflare account takes over meanwhile, and runs
its jobs on your clouds (since 0.32.0): [Pushes while your computer sleeps](https://towerline.dev/docs/guides/standby).

## Status

Early. Towerline checks its own pushes: its pre-push hook queues the set `pre-push` of its
[`.towerline/towerline.yml`](.towerline/towerline.yml). The `--json` output is stable (fields are only added within a
`schema`). The [changelog](CHANGELOG.md) says what each release added, and [docs/PLAN.md](docs/PLAN.md) has the
design, in parts.

## Contributing

Bug reports, docs fixes and ideas are welcome: [CONTRIBUTING.md](CONTRIBUTING.md). For a security problem, report it
privately ([SECURITY.md](.github/SECURITY.md)).

## License

[MIT](LICENSE)
