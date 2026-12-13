# Towerline

One queue for every project's CI jobs. Towerline runs each job on this machine or on a cloud provider, reports the
result to the pull request, and shows what is running and waiting from the command line and the menu bar.

> **Status: early.** Nothing to install yet. The first part being built is the local queue: heavy jobs from many
> projects (test suites, browser tests) take turns on one machine instead of slowing each other down until they fail.

## Why

Running CI on your own machine before a push is fast and free, until several projects (or several coding agents) do
it at once. Their test suites compete for the same cores, time out and fail. And when a CI provider's minutes run out,
CI stops. Towerline gives every job one queue and a list of places it may run, in order: this machine first, a cloud
provider when it's busy or when another provider is out of minutes.

## Plan

[docs/PLAN.md](docs/PLAN.md) describes the design: jobs, targets, the local agent, and how cloud targets fit.

## License

[MIT](LICENSE)
