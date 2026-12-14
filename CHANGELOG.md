# Changelog

Each release's notes are its section here; the release workflow publishes them.

## Unreleased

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
