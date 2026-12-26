# Towerline

One queue for every project's CI jobs. Towerline runs each job on this machine, reports the result to the pull
request, and shows what is running and waiting from the command line and the menu bar.

Jobs can also run on another machine of yours, on a cloud ([Instabox](https://towerline.dev/docs/targets/instabox),
[Boat](https://towerline.dev/docs/targets/boat) or [Celesto](https://towerline.dev/docs/targets/celesto)) or on GitHub's machines, when this one is busy.

## Install

```sh
npm install --global towerline
```

npm installs the binary for this machine with it (`@towerline/<os>-<cpu>`, an optional dependency: macOS and Linux,
arm64 and x64), and `towerline` runs it. It needs Node to start, nothing else: not Bun. An install with
`--omit=optional` leaves the binary out, and `towerline` says so.

Homebrew (`brew install thiagodmont/tap/towerline`) and the binaries of each release are the other ways.

## Use

```sh
towerline run -- pnpm test     # wait for a slot, run the command here, exit with its code
towerline ls                   # what runs and waits
towerline --help               # the rest
```

The documentation is at <https://towerline.dev/docs>, the code at <https://github.com/thiagodmont/towerline>.
