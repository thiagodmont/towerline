# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Next.js (static export) with Tailwind CSS v4 and Fumadocs for the docs, served as Cloudflare Workers static assets
at towerline.dev. Lives in `site/` of the Towerline repository, with its own lockfile, outside the CLI's checks.
Deployed by a Towerline job (`site/deploy`) that the maintainer's agent runs when `main` changes.

## Users

Primary: developers who work on several projects at once, often with coding agents working beside them, on one
laptop (macOS first, Linux too). They run tests and checks locally before a push because it's fast and free, and
they hit the wall when two heavy runs overlap: everything slows, tests time out, the push fails. They also pay for, or
run out of, GitHub Actions minutes. They live in the terminal and in pull requests.

Secondary: small teams with the same problem at a larger scale. Same story, told second.

The site's job for them: understand in seconds what Towerline is and why it exists, install it, and add it to one
of their projects without reading the design document.

## Product Purpose

Towerline is one queue for every project's CI jobs. Each job waits for a slot, then runs on this machine or on a cloud
provider (GitHub's machines, Instabox or Boat boxes), the first of its targets with room; its result is posted on the
commit and its pull request. The command line, a macOS menu bar item and a local dashboard show what runs and waits.

It exists because GitHub Actions minutes for private repositories ran out, the checks moved to a pre-push hook on the
laptop, and then several projects and agents jammed it: neither all-cloud nor all-local works, choosing per job does. Success: a visitor installs it, puts `towerline run --` in front of a heavy
command or queues their pre-push checks with it, and sees the queue in the menu bar.

## Positioning

Every project, one queue, any machine. Not another CI service: a local agent that owns one queue for all of a developer's projects
and routes each job where it fits: this machine, GitHub's runners, or a Linux box on Instabox or Boat, chosen per job,
with a second target for when the first is full. Not tied to GitHub Actions, and every job is in view wherever it runs. Workflows are written in GitHub Actions' syntax (`.towerline/workflows`), so an
existing workflow is imported, not rewritten. Open source (MIT), general-purpose: no project, language, test runner
or provider is built in.

## Operating Context

- Terminal: `towerline run`, `ls`, `history`, `stats`, `signals`, `jobs`, `logs`, `cancel`, `agent status`.
- Git hooks: a pre-push hook queues a set of checks for the pushed commit (`--detach --report`): the push goes at
  once, the checks report later as `towerline/<name>` statuses on the pull request.
- Config in the project: `.towerline/towerline.yml` (jobs, targets, weight, locks, sets, watched branches) and
  `.towerline/workflows/*.yml` (GitHub Actions syntax); `towerline import` copies a workflow there.
- Machine config: `config.json` in Towerline's folder (slots, targets, keys).
- Visibility: the macOS menu bar (macOS 13+), and `towerline dashboard` in the browser (runs, logs, queue, stats,
  signals), served by the agent on 127.0.0.1.
- Install: `brew install thiagodmont/tap/towerline`, or a binary for macOS/Linux (arm64, x64) from GitHub Releases.

## Capabilities and Constraints

- Targets today: `local`, `github` (GitHub's machines through the dispatcher workflow `.github/workflows/towerline.yml`),
  `machine` (the user's other machines), `instabox`, `boat` and `celesto` (a Linux box per job, deleted when it ends).
- A standby, on Cloudflare or on another machine of the user's, takes the pushes while their computer is away, or for good. It
  sends jobs to the targets above: Cloudflare itself runs none.
- Slots (machine's), weights (job's), locks (port, database), sets, `--replace`, watched branches (`watch:`), history,
  stats, signals (time lost to waiting, flaky runs, reruns), CPU and memory per run.
- Pull requests from forks get checks from GitHub's machines through the dispatcher's `pull_request` trigger.
- Status: early (0.36.0). Words used throughout: job, target, slot, queue, lock, set, agent.
- Undecided: logo and wordmark (none exists), real usage numbers (the maintainer wants to run it longer first).

## Brand Commitments

- Name: Towerline (lowercase `towerline` for the command).
- Voice: like the README: plain, short, exact sentences; what it does, how, and what to do next. No hype words, no
  superlatives, no exclamation marks.
- Existing visual identity: none. The dashboard uses neutral GitHub-like colours with status colours (passed green,
  failed red, running blue, waiting amber); that's a tool palette, not a brand.

## Evidence on Hand

- The documented case (docs/PLAN.md › Why): a pre-push hook of about 13 minutes on a quiet 12-core laptop; another
  project's test suite starts on every core; load passes 20, the slowest steps take six times as long, browser tests
  time out; checking the load first doesn't help.
- Real CLI output samples in `docs/samples/*.json` (ls, history, stats, signals, status).
- No testimonials, no user counts, no benchmarks, no real usage figures yet: don't invent any. Demonstration data in
  terminal or menu bar mockups must read as an example.
- GitHub: thiagodmont/towerline, 43 stars, MIT, releases with Homebrew tap.

## Product Principles

- Your choice of machine: each job runs where it fits best (this machine, GitHub's runners or a Linux box); no provider
  owns the CI.
- One queue: every project and every agent takes turns, instead of colliding.
- Nothing built in: a project's jobs come from its own configuration; every provider is behind one interface.
- Show, don't hide: what runs, waits and why is always one command or one glance at the menu bar away.
- Push first, check after: the developer never waits on their own checks to keep working.

## Accessibility & Inclusion

WCAG 2.2 AA. Code samples must be copyable and readable at small sizes; status must never rely on colour alone
(the CLI and dashboard already pair colour with words).
