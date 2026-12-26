# Containers

Part of [the plan](../PLAN.md). Read it before you change `--container`, or the engines that run one.

## In a container (TOW-43)

A job may ask for a container of its own on the user's machines, to run apart from them. It is off (decided 2026-12-21):
only `--container <image>` for one run, or a job's `container:` in the settings, turns it on.

- **One command does it all**: `towerline contain <file>`, which a run starts in its slot in place of the job's steps, as
  any command: its log, its cancel and its exit code are the run's own. It makes a folder for the job, has the image there,
  makes a network and the container, runs `towerline steps` in it, reads its result, and removes everything.
- **The engine**: Docker on Linux, Apple's `container` on a Mac (Apple silicon, macOS 26), through their command lines,
  which take nearly the same words (`src/engines.ts`). Podman may come. Docker on a Mac isn't used: its containers share
  one virtual machine, which has the user's home folder in it.
- **What it sees**: three folders, the job's (`/towerline/job`), its run's (`/towerline/run`: the recipe, the result, its
  `HOME`) and Towerline's program, read-only (`/towerline/bin`). None of this machine's environment, but for the proxies
  the user's own Docker settings give every container.
- **What makes it isn't the commit's to change**: a job's `env:` is set inside alone, never on `towerline contain`, which
  finds its engine by `PATH`. And Towerline's program reads no `bunfig.toml` or `.env` of the folder it runs in, which Bun's
  binaries do unless they are built not to (`APART`): the first may name code to run.
- **Its files are its own**: a new repository, fetched from the one it is of, then the working tree's changes and new files
  added on top, but for the ignored ones. Never a clone with links: the job could change the user's own objects through
  them, since it has the user's id. No remote's password goes with it, nor the original's path or git's own log, which
  names the machine's user.
- **No privilege**: the user's own id, no capability, no new privilege (Docker), a limit on processes, CPU and memory, a
  network of its own or none. Rootless, Docker's root is the user, and any other id couldn't write in the job's folder:
  the job is root there, with no capability. As root, Towerline makes none: the job would be root on its files here.
- **The settings can't loosen it**: an image, `network: false`, `cpus` and `memory`, and no other key.
- **Its result is read as a stranger's**: a plain file, never through a link, up to 2 MB, of a result's shape.
- **Never without**: a job that asks for one goes only where one can be made, asked of the engine before it is queued and
  again as it is. With none, it goes to a cloud its settings list (each job has a machine of its own there; the image isn't
  used), or is refused. One whose engine stops after that fails.
- **Removed however it ends**: a run holds a lock on its container's folder, which the system lets go when the run ends,
  killed or not. Whoever finds one free (the next such job, or the agent, each minute) removes the container and the network
  by the name in it, and nothing else. While the engine can't, the folder stays whole, to try again. What can't be deleted
  is said, and stops no other job. What another user has in it (root, by an image whose volume goes through a link) no try
  would delete: it is set aside (`<id>.left`) and said once, with the `sudo rm -r` for it. Never by a container as root:
  that is more power for the image that did it.
- **Images**: one Towerline downloads is marked, by its id, and deleted when its last job ends (decided 2026-12-21: disk
  over time). One that was there, by that name or another, has no mark, and stays. So does one whose download was killed as
  it ended: whose it is can't be told. One that asks for a volume in `/towerline` is refused: Docker would make root's
  folders in the job's.
- **The program inside** is this machine's own on Linux. A Mac downloads the Linux one of its release once, and checks it
  against the checksum its own program was built with. Run from its source, Towerline needs `TOWERLINE_LINUX`.
- **Name servers on a Mac**: the job is given the Mac's own. The one Apple's networks have doesn't answer on every Mac
  (tried 2026-12-21).
- **Limits**: a commit can take `container:` out of the settings, so it keeps mistakes away, not an attacker: a machine
  that asks for one for every job may come later. With a network, a job reaches the home network. Nothing is cached. How
  heavy the job was isn't measured. A tool may count the machine's CPUs rather than its own share (Docker). A rootless Docker
  with no cgroup driver limits nothing (its processes, CPU, memory): Docker warns, and the job still sees no more.
- **On the user's other machines** too: a runner says with each ask whether it can make one (it looks as it joins, then
  every minute), and the router gives such a job to no other. There the runner has checked the commit out, and starts
  the same command in place of the steps; it has no way to run the job without. A machine that can takes `ubuntu-*` jobs
  whatever its own system is, and a command with no `runs-on`, which has nothing of one machine's in a container. An
  agent from before containers says none of its machines can.
- **Not yet**: a workflow's `container:` and `services:`, macOS inside.
