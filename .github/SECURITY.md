# Security policy

## Reporting a vulnerability

Please don't open a public issue for a security problem. Report it privately through GitHub instead:
[Security › Report a vulnerability](https://github.com/thiagodmont/towerline/security/advisories/new).

Say what you found, how to reproduce it, which version (`towerline --version`) and platform it affects, and what an
attacker could do with it. You'll hear back within 3 business days, and we'll keep you posted until it's fixed. Once
a fix is released, the advisory is published, with credit to you unless you'd rather not.

## What's in scope

Towerline runs commands on your machine and on the cloud machines you configure, so these matter most:

- the local agent and its API (a Unix socket in Towerline's folder), and the dashboard it serves on `127.0.0.1`;
- running a workflow job: what a step can see or reach that it shouldn't, such as your credentials on a cloud box;
- the dispatcher workflow (`.github/workflows/towerline.yml`) a project copies, and the pull requests it runs;
- the release binaries and the Homebrew formula.

## Supported versions

Fixes go into the latest release. Upgrade with `brew upgrade towerline`, or download it from
[Releases](https://github.com/thiagodmont/towerline/releases).
