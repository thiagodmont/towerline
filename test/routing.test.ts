import { describe, expect, it } from "bun:test";
import { parseRequest } from "../src/api.ts";
import {
  fullText,
  hereNotes,
  isContainer,
  jobRouting,
  noTargetHere,
  onlyOwn,
  othersRun,
  parseRouting,
  placementProblem,
  queueTargets,
  type Routing,
  roomNotes,
  routingProblems,
  runsForOutside,
  sizesOn,
  skipped,
  TARGET_NAMES,
  targetsHere,
} from "../src/routing.ts";

const routing = (defaults: unknown, jobs: unknown, sets?: unknown): Routing => {
  const read = parseRouting(defaults, jobs, sets);
  if (typeof read === "string") throw new Error(read);
  return read;
};

describe("a job for outside pull requests", () => {
  const outside = (defaults: unknown, job: unknown) =>
    runsForOutside(jobRouting(routing(defaults, { "ci/x": job }), "ci/x"));

  it("goes to GitHub's machines when its settings say so, else when `github` is one of its targets", () => {
    expect(outside({}, {})).toBe(false);
    expect(outside({ targets: ["local", "github"] }, {})).toBe(true);
    expect(outside({ outside: true }, {})).toBe(true);
    expect(outside({ outside: true }, { outside: false })).toBe(false);
    expect(outside({ targets: ["github"] }, { outside: false })).toBe(false);
    // A command never does, whatever the defaults say.
    expect(outside({ outside: true }, { run: "true" })).toBe(false);
    // Its targets are what they were: a push of the project's own never goes there for it.
    expect(jobRouting(routing({ outside: true }, {}), "ci/x")).toMatchObject({ targets: ["local"], outside: true });
  });

  it("may have settings for `github` though it isn't one of its targets", () => {
    const on = { github: { env: { A: "1" } } };
    expect(routing({}, { "ci/x": { outside: true, on } }).jobs["ci/x"]).toEqual({ outside: true, on });
    expect(routing({ outside: true }, { "ci/x": { on } }).jobs["ci/x"]).toEqual({ on });
    expect(routing({ outside: true, on }, {}).defaults.on).toEqual(on);
    expect(routing({ on }, { "ci/x": { outside: true } }).defaults.on).toEqual(on);
    const stray = "`jobs: ci/x: on: github`: the job doesn't run there";
    expect(parseRouting({ outside: true }, { "ci/x": { outside: false, on } })).toContain(stray);
    expect(parseRouting({ outside: true }, { "ci/x": { run: "true", on } })).toContain(stray);
  });

  it("is said of a workflow's job, with true or false", () => {
    expect(parseRouting({ outside: "yes" }, {})).toContain("`defaults: outside` is true or false");
    expect(parseRouting({}, { "ci/x": { run: "true", outside: true } })).toContain(
      "`jobs: ci/x: outside` is for a workflow's job",
    );
    expect(parseRouting({}, { "ci/x": { on: { local: { outside: true } } } })).toContain("unknown key");
  });
});

describe("the user's machines", () => {
  it("are all `local`, this one first; `here` is this one, and `machine` the others", () => {
    expect(queueTargets(["local", "boat"], true)).toEqual(["local", "machine", "boat"]);
    expect(queueTargets(["boat", "local"], true)).toEqual(["boat", "local", "machine"]);
    // With none connected, as before there were any.
    expect(queueTargets(["local", "boat"])).toEqual(["local", "boat"]);
    expect(queueTargets(["here", "boat"], true)).toEqual(["local", "boat"]);
    expect(queueTargets(["here", "local"], true)).toEqual(["local", "machine"]);
    expect(queueTargets(["machine"], true)).toEqual(["machine"]);
    // A list that names the others says itself where they come.
    expect(queueTargets(["local", "boat", "machine"], true)).toEqual(["local", "boat", "machine"]);
    expect([["local"], ["here"], ["local", "machine"], ["boat"]].map(onlyOwn)).toEqual([true, true, false, false]);
  });

  it("take jobs once one was added and this one listens", () => {
    expect(othersRun(undefined)).toBe(false);
    expect(othersRun([{ name: "local" }])).toBe(false);
    expect(othersRun([{ name: "machine", unavailable: "no machine was added" }])).toBe(false);
    expect(othersRun([{ name: "machine", systems: ["linux"] }])).toBe(true);
  });

  it("have what `on: local` says, with `here` and `machine` over it", () => {
    const read = routing(
      { on: { local: { env: { A: "all", B: "all" } }, machine: { env: { B: "other" }, sudo: true } } },
      { "ci/x": { on: { local: { skip: ["up"] }, here: { skip: ["docker"], env: { A: "here" } } } } },
    );
    expect(jobRouting(read, "ci/x")).toMatchObject({
      env: { A: "here", B: "all" },
      skip: ["up", "docker"],
      sudo: false,
    });
    expect(jobRouting(read, "ci/x", "machine")).toMatchObject({
      env: { A: "all", B: "other" },
      skip: ["up"],
      sudo: true,
    });
    expect(jobRouting(read, "ci/x", "boat")).toMatchObject({ env: {}, skip: [], sudo: true });
    const on = (targets: string[], name: string) =>
      typeof parseRouting({}, { "ci/x": { targets, on: { [name]: { sudo: true } } } }) === "string";
    // Said for machines the job never runs on, it is refused as any other target is; but not for this one, where any
    // job can be sent (`--on here`).
    expect(on(["here"], "machine")).toBe(true);
    expect([on(["machine"], "here"), on(["boat"], "local"), on(["boat"], "here")]).toEqual([false, false, false]);
    expect([on(["here"], "local"), on(["machine"], "local"), on(["local"], "machine")]).toEqual([false, false, false]);
  });

  it("are told what to write for `here`, wherever the settings say it, and only there", () => {
    const targets = (where: string) =>
      `\`here\` in \`targets\` stops working in a later version (${where}): write \`local\`, and \`labels\` when not every machine of yours can run it (\`towerline machines label\` gives a machine its labels)`;
    const on = (where: string) =>
      `\`on: here\` stops working in a later version (${where}): write \`on: local\`, which holds on each of your machines`;
    const here = { on: { here: { locks: ["db"] } } };
    expect(hereNotes(routing({ targets: ["here"], ...here }, { "ci/a": { weight: 2 } }))).toEqual([
      targets("`defaults`"),
      on("`defaults`"),
    ]);
    const jobs = { "ci/a": { targets: ["here", "boat"] }, "ci/b": here, "ci/c": { targets: ["here"], ...here } };
    expect(hereNotes(routing({}, jobs))).toEqual([targets("`ci/a`, `ci/c`"), on("`ci/b`, `ci/c`")]);
    // A job, a set or a variable may be called so.
    const named = { "ci/here": { targets: ["local", "machine"], env: { here: "1" }, labels: ["here"] } };
    expect(hereNotes(routing({ on: { local: { locks: ["here"] } } }, named, { here: ["ci/here"] }))).toEqual([]);
    expect(hereNotes(routing({}, {}))).toEqual([]);
  });

  it("keep the project's most jobs at once on the others, for a job that lists `local`", () => {
    const read = parseRouting({}, {}, undefined, { machine: { max_jobs: 2 } }) as Routing;
    expect(jobRouting(read, "ci/x").maxJobs).toEqual({ machine: 2 });
    // Sent there this once, one that stays here is under it too.
    const here = parseRouting({ targets: ["here"] }, {}, undefined, { machine: { max_jobs: 2 } }) as Routing;
    expect(jobRouting(here, "ci/x").maxJobs).toEqual({ machine: 2 });
    expect(parseRouting({}, {}, undefined, { here: { max_jobs: 2 } })).toContain(
      "`targets: here`: this machine's room",
    );
  });
});

describe("a command's `runs-on`", () => {
  const read = (more: object) => parseRouting({}, { "checks/x": { run: "true", ...more } });
  it("is a system, or a list of those it may run on, with a processor or not", () => {
    const of = (value: unknown) => jobRouting(read({ "runs-on": value }) as Routing, "checks/x").runsOn;
    expect(of("linux")).toEqual(["linux"]);
    expect(of(["macos", "linux", "macos"])).toEqual(["macos", "linux"]);
    expect(of(["linux", "x64"])).toEqual(["linux", "x64"]);
    expect(jobRouting(read({}) as Routing, "checks/x")).not.toHaveProperty("runsOn");
  });

  it("is refused when it names something else, no system, or a workflow's job", () => {
    for (const value of ["ubuntu-latest", 3, {}, ["linux", "windows"]]) {
      expect(read({ "runs-on": value })).toBe(
        "`jobs: checks/x: runs-on` is what it may run on: `macos`, `linux`, `x64`, `arm64`, or a list of them",
      );
    }
    expect(read({ "runs-on": "x64" })).toContain("names a system too (`macos` or `linux`), not a processor alone");
    expect(parseRouting({}, { "ci/x": { "runs-on": "linux" } })).toBe(
      "`jobs: ci/x: runs-on` is for a `run:` job: a workflow job says its own, in its workflow",
    );
    expect(parseRouting({ "runs-on": "linux" }, {})).toContain("`defaults: runs-on`: unknown key");
  });
});

describe("a project's routing", () => {
  it("is none without defaults or jobs, else what they say", () => {
    expect(parseRouting(undefined, undefined)).toEqual({ defaults: {}, jobs: {}, sets: {} });
    expect(parseRouting(null, null, null)).toEqual({ defaults: {}, jobs: {}, sets: {} });
    expect(
      routing(
        { targets: ["local"], weight: 2, env: { A: "1", N: 3, B: true }, sudo: false },
        {
          "ci/check": { targets: ["local", "github"], skip: ["lint"], sudo: true },
          "checks/lint": { run: "pnpm lint", weight: 1 },
          "ci/none": null,
        },
      ),
    ).toEqual({
      defaults: { targets: ["local"], weight: 2, env: { A: "1", N: "3", B: "true" }, sudo: false },
      jobs: {
        "ci/check": { targets: ["local", "github"], skip: ["lint"], sudo: true },
        "checks/lint": { run: "pnpm lint", weight: 1 },
        "ci/none": {},
      },
      sets: {},
    });
    expect(routing({}, {}, { "pre-push": ["ci/check", "checks/lint"] }).sets).toEqual({
      "pre-push": ["ci/check", "checks/lint"],
    });
  });

  it("says what is wrong in it, by key", () => {
    const wrong = (defaults: unknown, jobs: unknown = undefined) => parseRouting(defaults, jobs) as string;
    expect(wrong([1])).toContain("`defaults` maps `targets`, `weight`, `env`, `sudo`");
    expect(wrong({ run: "x" })).toContain("`defaults: run`: unknown key");
    expect(wrong({ targets: [] })).toContain("`defaults: targets` is a list of target names, at least one");
    expect(wrong({ targets: ["a", "a"] })).toContain("lists a target twice");
    expect(wrong({ weight: 1.5 })).toContain("`defaults: weight` is a whole number, 0 or more");
    expect(wrong({ weight: -1 })).toContain("`defaults: weight` is a whole number, 0 or more");
    expect(parseRouting({ weight: 0 }, undefined)).toMatchObject({ defaults: { weight: 0 } });
    expect(wrong({ env: [] })).toContain("`defaults: env` maps a variable's name");
    expect(wrong({ env: { "1A": "x" } })).toContain("`1A` isn't a variable's name");
    expect(wrong({ env: { A: { b: 1 } } })).toContain("`A` is a string, a number or true/false");
    expect(wrong({ sudo: "yes" })).toContain("`defaults: sudo` is true or false");
    expect(wrong({ locks: "db" })).toContain("`defaults: locks` is a list of locks");
    expect(wrong({ on: [1] })).toContain("`defaults: on` maps a target's name");
    expect(wrong({ on: { local: { skip: ["a"] } } })).toContain(
      "`defaults: on: local: skip`: unknown key (`env`, `sudo`, `locks`)",
    );
    expect(wrong({}, { "ci/x": { on: { local: { locks: "db" } } } })).toContain(
      "`jobs: ci/x: on: local: locks` is a list of locks",
    );
    expect(wrong({}, { "ci/x": { on: { local: { weight: 2 } } } })).toContain(
      "`jobs: ci/x: on: local: weight`: unknown key (`env`, `skip`, `sudo`, `locks`)",
    );
    expect(wrong({}, { "ci/x": { on: { local: { on: {} } } } })).toContain("`jobs: ci/x: on: local: on`: unknown key");
    expect(wrong({}, { "ci/x": { targets: ["github"], on: { github: { sudo: "yes" } } } })).toContain(
      "`jobs: ci/x: on: github: sudo` is true or false",
    );
    // A block for a target the job never runs on is a typo, never settings that silently don't apply.
    expect(wrong({}, { "ci/x": { on: { locl: { skip: ["a"] } } } })).toContain(
      "`jobs: ci/x: on: locl`: the job doesn't run there (its targets: local)",
    );
    expect(wrong({}, { "ci/x": { on: { " ": {} } } })).toContain("`jobs: ci/x: on:  `: the job doesn't run there");
    expect(wrong({ on: { github: {} } }, { "ci/x": {} })).toContain(
      "`defaults: on: github`: no job runs there (their targets: local)",
    );
    // This machine's is never a typo: any job can be sent here this once (`--on here`). The others' is.
    const cloudOnly = { targets: ["github"], on: { local: {}, here: {} } };
    expect(routing(cloudOnly, { "ci/x": cloudOnly }).jobs["ci/x"]).toEqual(cloudOnly);
    expect(wrong({ targets: ["github"], on: { machine: {} } }, { "ci/x": {} })).toContain(
      "`defaults: on: machine`: no job runs there (their targets: github)",
    );
    expect(wrong({}, { "ci/x": { targets: ["github"], on: { boat: { locks: ["db"] } } } })).toContain(
      "`jobs: ci/x: on: boat`: the job doesn't run there (its targets: github)",
    );
    expect(routing({ on: { github: { sudo: false } } }, { "ci/x": { targets: ["github"] } }).defaults.on).toEqual({
      github: { sudo: false },
    });
    expect(wrong({}, { "ci/x": { run: "x", on: { local: { skip: ["a"] } } } })).toContain("a `run:` job has none");
    expect(wrong({ locks: Array.from({ length: 17 }, (_, i) => `l${i}`) })).toContain("names at most 16 locks");
    const ten = (p: string) => Array.from({ length: 10 }, (_, i) => `${p}${i}`);
    expect(wrong({ locks: ten("a") }, { "ci/x": { locks: ten("b") } })).toContain(
      "`jobs: ci/x: locks`: with the defaults', it names more than 16 locks",
    );
    expect(wrong({ on: { local: { locks: ten("a") } } }, { "ci/x": { on: { here: { locks: ten("b") } } } })).toContain(
      "`jobs: ci/x: on`: with those it needs anywhere, it names more than 16 locks on `local`",
    );
    // The defaults alone, which a workflow's job with no settings of its own has.
    expect(wrong({ locks: ten("a"), on: { local: { locks: ten("b") } } })).toContain(
      "`defaults: on`: with those every job needs anywhere, it names more than 16 locks on `local`",
    );
    expect(wrong({ locks: ["no space"] })).toContain("`defaults: locks`: a lock's name is 1 to 64");
    expect(wrong({}, [1])).toContain("`jobs:` maps a job");
    expect(wrong({}, { check: {} })).toContain("`jobs: check`: a job is named `<workflow>/<job>`");
    expect(wrong({}, { "ci/x": { skip: "a" } })).toContain("`jobs: ci/x: skip` is a list of steps");
    expect(wrong({}, { "ci/x": { run: " " } })).toContain("`jobs: ci/x: run` is a command");
    expect(wrong({}, { "ci/x": { run: "x", skip: ["a"] } })).toContain("a `run:` job has none");
    expect(wrong({}, { "ci/x": { targets: ["local"], bogus: 1 } })).toContain("`jobs: ci/x: bogus`: unknown key");
    const set = (sets: unknown) => parseRouting({}, {}, sets) as string;
    expect(set([1])).toContain("`sets:` maps a set's name");
    expect(set({ "pre push": ["ci/x"] })).toContain("a set's name is a word");
    expect(set({ p: [] })).toContain("`sets: p` is a list of jobs");
    expect(set({ p: ["check"] })).toContain("`check` isn't a job's name");
    expect(set({ p: ["ci/x", "ci/x"] })).toContain("`sets: p` lists a job twice");
  });

  it("gives a job what applies on its target over what applies on all", () => {
    const r = routing(
      {
        targets: ["local", "github"],
        env: { A: "d" },
        on: { github: { env: { A: "dg", G: "1" } }, local: { sudo: true } },
      },
      {
        "ci/a": {
          env: { B: "a" },
          skip: ["s"],
          on: { local: { skip: ["db"], env: { B: "al" } }, github: { sudo: false } },
        },
        "ci/b": { sudo: false, on: { local: { sudo: true } } },
      },
    );
    expect(r.jobs["ci/a"]?.on?.local).toEqual({ skip: ["db"], env: { B: "al" } });
    expect(jobRouting(r, "ci/a")).toMatchObject({
      target: "local",
      env: { A: "d", B: "al" },
      skip: ["s", "db"],
      sudo: true,
    });
    expect(jobRouting(r, "ci/a", "github")).toMatchObject({
      target: "github",
      env: { A: "dg", G: "1", B: "a" },
      skip: ["s"],
      sudo: false,
    });
    // The job's own `on` over its own top level, over the defaults'.
    expect(jobRouting(r, "ci/b").sudo).toBe(true);
    expect(jobRouting(r, "ci/b", "github").sudo).toBe(false);
    // `sudo` by default: on every target but this machine (each gives a job a fresh machine).
    expect(jobRouting(routing({}, {}), "ci/z", "github").sudo).toBe(true);
    expect(jobRouting(routing({}, {}), "ci/z", "elsewhere").sudo).toBe(true);
    expect(jobRouting(routing({}, {}), "ci/z", "local").sudo).toBe(false);
    expect(jobRouting(routing({}, {}), "ci/z").sudo).toBe(false);
  });

  it("gives a job the defaults' locks and its own, each once", () => {
    const r = routing({ locks: ["port:3100", "db"] }, { "ci/a": { locks: ["db", "cache"] } });
    expect(r.defaults.locks).toEqual(["db", "port:3100"]);
    expect(jobRouting(r, "ci/a").locks).toEqual(["cache", "db", "port:3100"]);
    expect(jobRouting(r, "ci/b").locks).toEqual(["db", "port:3100"]);
    expect(jobRouting(r, "ci/b")).not.toHaveProperty("locksOn");
  });

  it("gives a job the locks it needs on each target only: `on: local`'s on all the user's machines", () => {
    const r = routing(
      { locks: ["db"], on: { local: { locks: ["port:1"] } } },
      {
        "ci/a": {
          targets: ["local", "github"],
          on: { local: { locks: ["db", "cache"] }, here: { locks: ["gpu"] }, github: { locks: ["quota"] } },
        },
        "ci/b": { targets: ["github"] },
      },
    );
    // `db` is needed anywhere: said once, there.
    expect(jobRouting(r, "ci/a")).toMatchObject({
      locks: ["db"],
      locksOn: { local: ["cache", "gpu", "port:1"], machine: ["cache", "port:1"], github: ["quota"] },
    });
    // Whatever target it is resolved for: it is queued before that is known.
    expect(jobRouting(r, "ci/a", "github").locksOn).toEqual(jobRouting(r, "ci/a").locksOn);
    expect(jobRouting(r, "ci/b").locksOn).toEqual({ local: ["port:1"], machine: ["port:1"] });
  });

  it("gives a job the size of machine it asks for on a cloud: its own over the defaults'", () => {
    const r = routing(
      { targets: ["instabox", "local"], on: { instabox: { size: "4x8" } } },
      { "ci/a": { on: { instabox: { size: "8x16" } } }, "ci/b": { on: { instabox: { env: { A: 1 } } } } },
    );
    expect(jobRouting(r, "ci/a").sizes).toEqual({ instabox: "8x16" });
    expect(jobRouting(r, "ci/b").sizes).toEqual({ instabox: "4x8" });
    expect(jobRouting(routing({}, {}), "ci/a")).not.toHaveProperty("sizes");
    // None is asked of a target that it doesn't run on.
    expect([sizesOn(jobRouting(r, "ci/a"), ["local"]), sizesOn({}, ["instabox"])]).toEqual([{}, {}]);
    const on = (its: object) => parseRouting({ targets: ["instabox", "github", "local"] }, { "ci/a": its });
    for (const size of ["8", "8x", "0x4", "8x16GB", 8, null]) {
      expect(on({ on: { instabox: { size } } })).toBe(
        "`jobs: ci/a: on: instabox: size` is a number of processors and of GB of memory, such as `8x16`",
      );
    }
    for (const name of ["github", "local"]) {
      expect(on({ on: { [name]: { size: "8x16" } } })).toBe(
        `\`jobs: ci/a: on: ${name}: size\`: only these have a size to choose: instabox`,
      );
    }
    // Of one target alone: each cloud has sizes of its own.
    expect(on({ size: "8x16" })).toStartWith("`jobs: ci/a: size`: unknown key");
  });

  it("takes any variable's name, `__proto__` too", () => {
    const r = routing({ env: JSON.parse('{"__proto__": "x", "A": 1}') }, {});
    expect(Object.keys(r.defaults.env ?? {})).toEqual(["__proto__", "A"]);
    expect(Object.hasOwn(jobRouting(r, "ci/a").env, "__proto__")).toBe(true);
  });

  it("gives a job its own settings over the defaults, over Towerline's", () => {
    const r = routing(
      { targets: ["local", "cloud"], env: { A: "d", B: "d" }, sudo: true },
      { "ci/a": { weight: 2, env: { B: "a" }, skip: ["s"] }, "ci/b": { targets: ["cloud"], sudo: false } },
    );
    expect(jobRouting(r, "ci/a")).toEqual({
      target: "local",
      targets: ["local", "cloud"],
      weight: 2,
      env: { A: "d", B: "a" },
      skip: ["s"],
      sudo: true,
      locks: [],
      labels: [],
    });
    expect(jobRouting(r, "ci/b")).toMatchObject({ targets: ["cloud"], weight: 1, sudo: false });
    expect(jobRouting(routing({}, {}), "ci/z")).toEqual({
      target: "local",
      targets: ["local"],
      weight: 1,
      env: {},
      skip: [],
      sudo: false,
      locks: [],
      labels: [],
    });
    expect(jobRouting(routing({}, { "x/y": { run: "make" } }), "x/y").run).toBe("make");
  });

  it("is checked against the jobs there are: a name that names none, a run: job named as one, a step not there", () => {
    const known = [{ key: "ci/check", file: ".towerline/workflows/ci.yml", steps: ["lint", "Test"] }];
    const r = routing(
      {},
      {
        "ci/check": { skip: ["lint", "Test", "gone"], on: { local: { skip: ["Test", "away"] } } },
        "ci/gone": { weight: 2 },
        "ci/lint": { run: "pnpm lint" },
        "x/check": { run: "x" },
        "broken/job": {},
      },
      { p: ["ci/check", "ci/lint", "broken/x", "ci/nope"] },
    );
    expect(routingProblems(r, known, ["broken"])).toEqual([
      "`sets: p`: `ci/nope` names no job (`towerline jobs` lists them)",
      "`jobs: ci/check: skip`: .towerline/workflows/ci.yml's `ci/check` has no step `gone`",
      "`jobs: ci/check: on: local: skip`: .towerline/workflows/ci.yml's `ci/check` has no step `away`",
      "`jobs: ci/gone` names no job of .towerline/workflows (`towerline jobs` lists them)",
    ]);
    expect(routingProblems(routing({}, { "ci/check": { run: "x" } }), known)).toEqual([
      "`jobs: ci/check` has `run:`, but .towerline/workflows/ci.yml has a job `ci/check`",
    ]);
  });

  it("places a job only on targets there are, with room for its weight", () => {
    const known = [{ name: "local", slots: 2 }, { name: "cloud" }];
    expect(placementProblem("ci/a", ["local"], 2, known)).toBeUndefined();
    expect(placementProblem("ci/a", ["local", "cloud"], 5, known)).toBeUndefined();
    expect(placementProblem("ci/a", ["local", "gpu"], 1, known)).toBe(
      "ci/a: no target is called `gpu` (there are: local, cloud)",
    );
    expect(placementProblem("ci/a", ["local"], 3, known)).toBe(
      "ci/a: its weight, 3, is more than any of its targets takes (local: 2 slots)",
    );
    // One that can't run jobs now takes none: the room is the others'.
    const away = [
      { name: "local", slots: 2 },
      { name: "cloud", unavailable: "logged out" },
    ];
    expect(placementProblem("ci/a", ["local", "cloud"], 3, away)).toBe(
      "ci/a: its weight, 3, is more than any of its targets takes (local: 2 slots)",
    );
    expect(placementProblem("ci/a", ["cloud"], 1, away)).toBe("ci/a: `cloud` can't run jobs now: logged out");
  });

  it("takes the most of the project's jobs at once on each cloud target, and says what a target doesn't give", () => {
    const routing = parseRouting(
      { targets: ["github", "instabox", "local"] },
      { "ci/a": { targets: ["local"] } },
      {},
      {
        instabox: { max_jobs: 5 },
        github: { max_jobs: 10 },
      },
    ) as Routing;
    expect(routing.maxJobs).toEqual({ instabox: 5, github: 10 });
    // A job's own targets only.
    expect(jobRouting(routing, "ci/b").maxJobs).toEqual({ github: 10, instabox: 5 });
    expect(jobRouting(routing, "ci/a").maxJobs).toBeUndefined();
    expect((parseRouting({}, {}, {}, { instabox: {} }) as Routing).maxJobs).toBeUndefined();
    expect((parseRouting({}, {}, {}, null) as Routing).maxJobs).toBeUndefined();
    const wrong: [unknown, string][] = [
      [[], "`targets:` maps a target"],
      [{ local: { max_jobs: 2 } }, "`targets: local`: this machine's room is its own"],
      [
        { mars: {} },
        "`targets: mars`: Towerline has no other target called `mars` (machine, github, instabox, boat, celesto)",
      ],
      [{ instabox: 5 }, "`targets: instabox` is a mapping of settings"],
      [{ instabox: { max: 5 } }, "`targets: instabox`: unknown key `max` (`max_jobs`)"],
      [{ instabox: { max_jobs: 0 } }, "`targets: instabox: max_jobs` is a whole number, at least 1"],
      [{ instabox: { max_jobs: "5" } }, "`targets: instabox: max_jobs` is a whole number, at least 1"],
    ];
    for (const [targets, why] of wrong) expect(parseRouting({}, {}, {}, targets)).toContain(why);
    const known = [
      { name: "local", slots: 1 },
      { name: "instabox", room: 1 },
      { name: "github", room: 20 },
    ];
    expect(roomNotes({ instabox: 5, github: 10 }, known)).toEqual([
      "`targets: instabox: max_jobs` is 5, but `instabox` runs 1 at a time here: 1 it is",
    ]);
    expect(roomNotes(undefined, known)).toEqual([]);
    expect(roomNotes({ instabox: 5 }, [{ name: "local" }])).toEqual([]);
  });

  it("skips a target Towerline has that this machine didn't turn on, while another remains", () => {
    const known = [{ name: "local", slots: 1 }, { name: "github" }];
    expect(targetsHere(["github", "instabox"], ["local", "github"])).toEqual({
      targets: ["github"],
      skipped: ["instabox"],
    });
    // A name Towerline has no target of stays, to be refused as the typo it is.
    expect(targetsHere(["githb", "instabox"], ["local"])).toEqual({ targets: ["githb"], skipped: ["instabox"] });
    expect(placementProblem("ci/a", ["instabox", "github"], 1, known)).toBeUndefined();
    expect(placementProblem("ci/a", ["instabox"], 1, known)).toBe(
      "ci/a: none of its targets is on this machine: `instabox` isn't turned on here (`towerline config add targets instabox`, unless TOWERLINE_TARGETS says its targets; there are: local, github)",
    );
    expect(noTargetHere("ci/a", ["instabox", "github"], ["local"])).toContain(
      "`instabox`, `github` aren't turned on here (`towerline config add targets instabox,github`, unless",
    );
    expect(noTargetHere("ci/a", ["mars"], ["local"])).toBeUndefined();
    expect(placementProblem("ci/a", ["mars", "instabox"], 1, known)).toBe(
      "ci/a: no target is called `mars` (there are: local, github)",
    );
    expect(TARGET_NAMES).toEqual(["local", "machine", "github", "instabox", "boat", "celesto"]);
  });

  it("skips a step by its id or its name", () => {
    expect(skipped(["lint"], { id: "lint" })).toBe(true);
    expect(skipped(["Run tests"], { id: "t", name: "Run tests" })).toBe(true);
    expect(skipped(["x"], { id: "t", name: "Run tests" })).toBe(false);
    expect(skipped(["x"], {})).toBe(false);
  });
});

describe("a job's `container`", () => {
  const read = (container: unknown, more: object = {}) => parseRouting({}, { "ci/x": { container, ...more } });
  const own = (container: unknown) => (read(container) as Routing).jobs["ci/x"]?.container;

  it("is an image, or one with what it may use", () => {
    expect(own("node:24-bookworm")).toEqual({ image: "node:24-bookworm" });
    expect(own("ghcr.io/acme/ci@sha256:abc")).toEqual({ image: "ghcr.io/acme/ci@sha256:abc" });
    expect(own({ image: "a", network: false, cpus: 4, memory: "8g" })).toEqual({
      image: "a",
      network: false,
      cpus: 4,
      memory: 8192,
    });
    expect(own({ image: "a", network: true, memory: "512MB" })).toEqual({ image: "a", memory: 512 });
    expect(jobRouting(read("a") as Routing, "ci/x").container).toEqual({ image: "a" });
    expect(jobRouting(read("a") as Routing, "ci/y").container).toBeUndefined();
  });

  it("is refused when it isn't one, or asks for more than a container gives", () => {
    const wrong: [unknown, string][] = [
      [true, "is an image"],
      [null, "is an image"],
      ["", "is an image"],
      ["--privileged", "is an image"],
      ["a b", "is an image"],
      [{ network: false }, "with an `image`"],
      [{ image: "a", privileged: true }, "unknown key `privileged`"],
      [{ image: "a", volumes: ["/:/host"] }, "unknown key `volumes`"],
      [{ image: "a", network: "host" }, "`network` is true or false"],
      [{ image: "a", cpus: 0.5 }, "`cpus` is a whole number"],
      [{ image: "a", memory: 8 }, "`memory` is a size"],
      [{ image: "a", memory: "10m" }, "at least 256m"],
    ];
    for (const [container, why] of wrong) expect(read(container)).toContain(why);
    expect(read("a", { sudo: true })).toContain("a container has no `sudo`");
    expect(read("a", { on: { local: { sudo: true } } })).toContain("a container has no `sudo`");
    expect(read("a", { run: "true", "runs-on": "macos" })).toContain("a container runs Linux");
    expect(typeof read("a", { run: "true", "runs-on": ["macos", "linux"] })).toBe("object");
    expect(parseRouting({ container: "a" }, {})).toContain("`defaults: container`: unknown key");
  });

  it("is checked again where another part of Towerline says it", () => {
    for (const right of [{ image: "a" }, { image: "a", network: false, cpus: 2, memory: 512 }])
      expect(isContainer(right)).toBe(true);
    for (const wrong of [
      "a",
      {},
      { image: "--privileged" },
      { image: "a", network: true },
      { image: "a", cpus: "2" },
      { image: "a", memory: 0 },
      { image: "a", mounts: ["/"] },
    ])
      expect(isContainer(wrong)).toBe(false);
    const steps = { spec: {}, runsOn: ["linux"] };
    const asked = { project: "p", name: "n", command: ["x"] };
    expect(parseRequest({ ...asked, steps: { ...steps, container: { image: "a" } } })).toMatchObject({
      steps: { container: { image: "a" } },
    });
    expect(parseRequest({ ...asked, steps: { ...steps, container: { image: "a", mounts: [] } } })).toContain(
      "`steps` is",
    );
  });
});

it("a target that refused a job is said to be asked again when it will be, or now as it is", () => {
  const at = (again: number) => fullText({ why: "full", again }, 1_000_000);
  expect(at(1_030_000)).toBe("takes no job now: full; asked again in 30 s");
  expect(at(1_300_000)).toBe("takes no job now: full; asked again in 5 min");
  expect(at(1_000_100)).toBe("takes no job now: full; asked again in 1 s");
  expect(at(999_000)).toBe("takes no job now: full; asked again now");
});
