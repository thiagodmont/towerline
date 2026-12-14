# Changelog

Each release's notes are its section here; the release workflow publishes them.

## 0.1.0

The local queue: heavy jobs from many projects take turns on this machine instead of slowing each other down until
they fail.

- `towerline run -- <command>` waits for a slot, then runs the command in the same terminal and exits with its code.
  It refuses to start on a nearly full disk, and a nested run uses the slot its job already holds.
- `towerline ls`, `status`, `logs` and `cancel`, with `--json` for scripts and the menu bar.
- The agent keeps the queue: it starts on demand, or runs as a launchd service with `towerline agent install`
  (macOS). Its slots come from `config.json` in Towerline's folder.
