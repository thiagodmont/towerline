# Towerline: notes for contributors and coding agents

- Read `docs/PLAN.md` first: the words (job, target, slot, queue, agent), the states, and the order of the work.
- Towerline is open source and general-purpose. Nothing in it is specific to one project, language, test runner or
  CI provider: a project's jobs come from its own configuration, and providers and code hosts are behind one
  interface each (`docs/PLAN.md` › What stays out of the core).
- TypeScript on Bun (`pnpm install` installs Bun; run it as `pnpm start`, or `./node_modules/.bin/bun`). Strict
  types, Biome for lint and format, `bun test` with at least 95% coverage.
- The menu bar helper is Swift, in `menubar/`, and only draws `towerline ls --json`: `menubar/build.sh --check`
  builds it and checks it draws the samples as `menubar/test/describe.txt` says (write that again when the CLI's
  answer changes on purpose).
- The CLI: results to stdout, messages to stderr, exit codes in `EXIT` (`src/cli.ts`), `--json` stable once released.
- Before a push the hook runs `pnpm check` (typecheck, lint, tests with coverage). Work on a branch and open a pull
  request.
- Releases: set the version in `package.json`, turn `## Unreleased` in `CHANGELOG.md` into its section, merge, then push the tag
  `v<version>` (`.github/workflows/release.yml` says what it does and needs).
