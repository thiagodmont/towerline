// The agents the tests start, and those their runs start, have this machine's target only: never GitHub's, which
// would ask the real `gh` at each start. A test that wants a target gives it (`startAgent({ targets })`); one that
// builds its machine's environment from nothing says `TOWERLINE_TARGETS: ""` there too.
process.env.TOWERLINE_TARGETS = "";
// Nor are they in a job of a cloud's, though this project's own checks may be: what runs there needs no labels.
process.env.TOWERLINE_TARGET = "";

// Git itself, with nobody's settings: a wrapper or a hook of whoever runs the tests may write into the repositories they
// make, even once a commit is done. One that did so (git-ai) had a test's `rm -rf` of a repository fail now and then.
// Bun starts a program with the environment this one was started with: a test that starts git gives it `process.env`.
const { stdout } = Bun.spawnSync(["git", "--exec-path"]);
process.env.PATH = `${stdout.toString().trim()}:${process.env.PATH}`;
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
