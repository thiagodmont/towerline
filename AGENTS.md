# Towerline: notes for contributors and coding agents

- Read `docs/PLAN.md` first: the words (job, target, slot, queue, agent), the states, and the order of the work. It is
  short, and lists the parts of the plan (`docs/plan/`), one for each part of Towerline: read the one of what you change
  before you change it, and update it in the same pull request. No part is over 4,000 words: one that grows past that is
  split, and `test/plan.test.ts` says so, as it does of a section named in the code or the docs that isn't there.
- Towerline is open source and general-purpose. Nothing in it is specific to one project, language, test runner or
  CI provider: a project's jobs come from its own configuration, and providers and code hosts are behind one
  interface each (`docs/PLAN.md` › What stays out of the core). Nor is it to one person's set-up: the main
  machine may be a Mac, a Linux box or a phone, so what a user
  reads says its own name, or "this machine", and "Mac" only of what a Mac alone has.
- TypeScript on Bun (`pnpm install` installs Bun; run it as `pnpm start`, or `./node_modules/.bin/bun`). Strict
  types, Biome for lint and format, `bun test` with at least 95% coverage.
- The menu bar helper is Swift, in `menubar/`, and only draws `towerline ls --json`: `menubar/build.sh --check`
  builds it and checks it draws the samples as `menubar/test/describe.txt` says (write that again when the CLI's
  answer changes on purpose).
- `launcher/` is a small C program that launchd starts on a Mac, and that starts the agent. A user's copy stays from version
  to version, as macOS asks them again about each new file: change it only when it must be, and then its `--check` answer
  too (`KNOWN`), or no copy is replaced. `launcher/build.sh --check` builds and tests it.
- The CLI: results to stdout, messages to stderr, exit codes in `EXIT` (`src/cli.ts`), `--json` stable once released.
- A push of a branch queues the set `pre-push` of `.towerline/towerline.yml` through Towerline (`.githooks/pre-push` says
  how). Its five jobs run after the push, on GitHub's machines, started by the pusher's agent, and each posts its status on
  the commit: `pnpm check` (typecheck, lint, tests with coverage) on a Mac as `towerline/checks/check` and on Linux as
  `towerline/ci/check`; `menubar/build.sh --check` and `launcher/build.sh --check` as `towerline/checks/menubar`; the
  dashboard's own code (`src/web/app.js`) tested in Chrome (`pnpm check:dashboard`, which `pnpm check` leaves out) as
  `towerline/checks/dashboard`; and the website's typecheck, lint and build (`site/`) as `towerline/site/check`. All but
  `ci/check` run on the pusher's own machines when GitHub has no room or won't take them, `checks/dashboard` only on one
  labelled `chrome` (`towerline machines label <name> chrome`). GitHub runs only a workflow's
  jobs (`.towerline/workflows`), never a `run:` one of `towerline.yml`. A pull request from a branch here is
  ready when all five pass; one from a fork or a bot, which no hook sees, gets the same jobs as the dispatcher's `pull request (…)` checks. Without Towerline 0.32.0 or later, or when it
  can't queue the set, the hook runs `pnpm check` (and on a Mac the menu bar's check) before the push, and posts
  nothing: the pull request isn't ready until a later push is queued. A tag or a deleted branch has nothing to check.
  Work on a branch and open a pull request.
- The website (towerline.dev) is `site/`: Next.js, Tailwind and Fumadocs, a static export served by Cloudflare, with its
  own lockfile (`cd site && pnpm install`, `pnpm dev`, `pnpm check`). Its docs are `site/content/docs`: a change to the
  CLI's behavior updates them in the same pull request, and each target of the cloud has a page there, all in one shape
  (`test/docs.test.ts` says which sections). A new commit of `main` runs the set `main`, which ends with `site/deploy`
  (wrangler, with the maintainer's Cloudflare sign-in, on a machine of theirs labelled `cloudflare`).
- Dependabot opens its pull requests weekly (`.github/dependabot.yml`), and once a week an agent handles all that are
  open: nothing starts it by itself, so whoever works here in a week without it does it. Read each update first (its
  release notes, what it now does by default, and what uses it here), then merge it once all its checks are green: the
  `pull request (…)` ones, which build the website too, and, when it changes `package.json` or `release.yml`, Release's dry
  run. One that fails, or that needs more than a version, gets a branch of its own with the fix, and Dependabot closes its own. `@types/bun` has Bun's version.
  Dependabot doesn't read `.towerline/workflows`: give its actions the same versions by hand. The dispatcher
  (`.github/workflows/towerline.yml`) runs pull requests from forks: its setup actions keep their caches off. Nor does it
  see mise's version in `src/tools.ts`: look at its advisories then too (`docs/plan/boxes.md` › The tools of a box).
- Releases: set the version in `package.json`, turn `## Unreleased` in `CHANGELOG.md` into its section, merge, then push the tag
  `v<version>` (`.github/workflows/release.yml` says what it does and needs). The pull request's own dry run on GitHub must pass
  too. Once it is out, name it in the website's docs (`index.mdx`, `quickstart.mdx`) and in `site/PRODUCT.md`.
