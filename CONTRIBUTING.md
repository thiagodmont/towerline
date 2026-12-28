# Contributing to Towerline

Thanks for helping. Bug reports, docs fixes, new targets and ideas are all welcome.

## Before you start

- Read [docs/PLAN.md](docs/PLAN.md): the words Towerline uses (job, target, slot, queue, lock, agent), the job
  states, and the list of its parts, in [docs/plan](docs/plan). Read the part you change: it says how it works and
  why. A change that alters the design updates that part in the same pull request.
- Towerline is general-purpose. Nothing in it is specific to one project, language, test runner or CI provider: a
  project's jobs come from its own configuration, and providers and code hosts are each behind one interface
  ([PLAN › What stays out of the core](docs/PLAN.md#what-stays-out-of-the-core)).
- For something bigger than a fix, open an issue first, so we can agree on the shape before you write it.
- Found a security problem? Don't open an issue: see [SECURITY.md](.github/SECURITY.md).

## Set up

You need [pnpm](https://pnpm.io) (it installs Bun, which runs Towerline), and on a Mac, Xcode's command line tools
for the menu bar helper.

```sh
git clone https://github.com/thiagodmont/towerline && cd towerline
pnpm install          # also points git at .githooks
pnpm start ls         # run the CLI from source (bun src/main.ts)
pnpm check            # typecheck, lint, and the tests with coverage
pnpm check:dashboard  # with Chrome installed: the dashboard's own code (src/web/app.js), in a browser
menubar/build.sh --check  # macOS: build the menu bar helper and check it draws the samples
```

The code is TypeScript on Bun, with strict types, [Biome](https://biomejs.dev) for lint and format (`pnpm format`
fixes most of it), and tests with at least 95% coverage of each file (`pnpm test`, or one file:
`pnpm test test/run.test.ts`). The menu bar helper in `menubar/` is Swift and only draws what `towerline ls --json` says.

## Conventions

- The CLI prints results to stdout and messages to stderr, and exits with the codes in `EXIT` (`src/cli.ts`).
- `--json` output is stable once released: fields are only added within a `schema`. The samples in `docs/samples`
  are checked by the tests; when the output changes on purpose, update them and `menubar/test/describe.txt`.
- Messages say what happened and what to do about it, in plain words.
- A test waits for what it needs, an event or a state, with `until` (`test/until.ts`), never for a time by which it should
  be there: the tests run on busy and slow machines too. One time limit, in `package.json`, ends a test that hangs. A test
  that needs longer says why, and one that checks that something _isn't_ waited for makes it last far longer than the test.
- A change to `src/web/app.js` has a test in a real browser (`test/browser/dashboard.ts`): no other runs it. What a person
  does there, a test does with the pointer and with the keyboard alone.
- A user-visible change gets a line under `## Unreleased` in [CHANGELOG.md](CHANGELOG.md).

## The website and docs

towerline.dev lives in [`site/`](site): Next.js with Tailwind CSS and [Fumadocs](https://fumadocs.dev), exported as a
static site. The docs are MDX files in `site/content/docs`; a change to how the CLI behaves updates them in the same
pull request.

```sh
cd site
pnpm install
pnpm dev     # http://localhost:3000
pnpm check   # typecheck, lint, and the static build
```

## Pull requests

Work on a branch and open a pull request against `main`. Keep it to one change, and say what it changes and why.

Your pushes are checked by Towerline itself: with Towerline 0.32.0 or later installed, the pre-push hook queues the
set `pre-push` of [.towerline/towerline.yml](.towerline/towerline.yml) and the push goes at once. Your
Towerline starts its checks on GitHub's machines (most run on yours when GitHub has no room; the dashboard's only once you
say that yours has Chrome: `towerline machines label <name> chrome`), and they post
`towerline/checks/check`, `towerline/checks/menubar`, `towerline/checks/dashboard`, `towerline/site/check` and
`towerline/ci/check` on the commit. Without Towerline, the hook runs `pnpm check` before the push instead. A pull request from a fork gets
the same checks from GitHub's machines, with no Towerline of yours.

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
