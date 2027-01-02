import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { parseEnd, parseRequest } from "../src/api.ts";
import { folder, paths, socketTooLong } from "../src/paths.ts";

describe("Towerline's folder", () => {
  it("is TOWERLINE_HOME when set, made absolute", () => {
    expect(folder({ TOWERLINE_HOME: "/x/tl" }, "darwin", "/Users/a")).toBe("/x/tl");
    expect(folder({ TOWERLINE_HOME: "state" }, "darwin", "/Users/a")).toBe(join(process.cwd(), "state"));
  });

  it("is in Application Support on macOS", () => {
    expect(folder({}, "darwin", "/Users/a")).toBe("/Users/a/Library/Application Support/towerline");
  });

  it("is in the XDG state folder elsewhere, or ~/.local/state without one", () => {
    expect(folder({ XDG_STATE_HOME: "/s" }, "linux", "/home/a")).toBe("/s/towerline");
    expect(folder({ XDG_STATE_HOME: "" }, "linux", "/home/a")).toBe("/home/a/.local/state/towerline");
  });

  it("holds the socket, the state, the lock, the log, the config, and the jobs' logs and files", () => {
    expect(paths("/d")).toEqual({
      dir: "/d",
      socket: "/d/agent.sock",
      state: "/d/state.db",
      lock: "/d/agent.lock",
      pid: "/d/agent.pid",
      launcher: "/d/service/towerline",
      log: "/d/agent.log",
      config: "/d/config.json",
      logs: "/d/logs",
      files: "/d/files",
      menubar: "/d/menubar.json",
      menubarLog: "/d/menubar.log",
      menubarLock: "/d/menubar.lock",
      checkouts: "/d/checkouts",
      mirrors: "/d/mirrors",
      boat: "/d/boat",
      keys: "/d/keys.json",
      celesto: "/d/celesto",
      detachedLog: "/d/detached.log",
      going: "/d/going",
      mark: "/d/state.mark",
      watched: "/d/watched.json",
      certificate: "/d/certificate.pem",
      machines: "/d/machines.json",
      router: "/d/router.json",
      home: "/d/home.json",
      standby: "/d/standby.json",
      starter: "/d/starter.json",
      host: "/d/host.json",
      hosting: "/d/hosting",
      told: "/d/told.json",
      back: "/d/back.json",
      cloudflare: "/d/cloudflare.json",
      cloudflareLock: "/d/cloudflare.lock",
      gitconfig: "/d/gitconfig",
      runs: "/d/runs",
      standbyRuns: "/d/standby-runs",
      upgrades: "/d/upgrades",
      pushed: "/d/pushed",
      containers: "/d/containers",
      linux: "/d/linux",
    });
  });

  it("can't put the socket past the length a socket path allows", () => {
    expect(socketTooLong(`/${"a".repeat(102)}`)).toBeUndefined();
    expect(socketTooLong(`/${"a".repeat(103)}`)).toContain("104 bytes, past the 103");
  });
});

describe("the API's bodies", () => {
  it("take a job request, with weight 1 and the local target by default", () => {
    expect(parseRequest({ project: "p", name: "n", command: ["a", "b"] })).toEqual({
      project: "p",
      name: "n",
      command: ["a", "b"],
      weight: 1,
      targets: ["local"],
    });
    expect(parseRequest({ project: "p", name: "n", command: ["a"], commit: "c", weight: 2, targets: ["x"] })).toEqual({
      project: "p",
      name: "n",
      command: ["a"],
      commit: "c",
      weight: 2,
      targets: ["x"],
    });
    expect(parseRequest({ project: "p", name: "n", command: ["a"], keepLog: true })).toMatchObject({ keepLog: true });
    // The most of its project's jobs at once, by target, kept as it came; none when it says none.
    expect(parseRequest({ project: "p", name: "n", command: ["a"], maxJobs: { instabox: 5 } })).toMatchObject({
      maxJobs: { instabox: 5 },
    });
    expect(parseRequest({ project: "p", name: "n", command: ["a"], maxJobs: {} })).not.toHaveProperty("maxJobs");
    for (const maxJobs of [[5], { instabox: 0 }, { instabox: 1.5 }, { instabox: "5" }, { "Box!": 1 }, null]) {
      expect(parseRequest({ project: "p", name: "n", command: ["a"], maxJobs })).toContain("`maxJobs` is an object");
    }
    for (const again of [
      1,
      {},
      { job: "" },
      { job: "a/b", folder: "" },
      { folder: "", entry: "a/b (1)" },
      { job: "a/b", on: 1 },
    ])
      expect(parseRequest({ project: "p", name: "n", command: ["a"], again })).toContain("`again` is `{job, entry?}`");
    const again = { job: "a/b", entry: "a/b (1)", on: "boat", container: "node:24" };
    expect(parseRequest({ project: "p", name: "n", command: ["a"], again })).toMatchObject({ again });
    expect(parseRequest({ project: "p", name: "n", command: ["a"], keepLog: false })).not.toHaveProperty("keepLog");
    expect(parseRequest({ project: "p", name: "n", command: ["a"], dirty: true })).toMatchObject({ dirty: true });
    expect(parseRequest({ project: "p", name: "n", command: ["a"], dirty: false })).toEqual({
      project: "p",
      name: "n",
      command: ["a"],
      weight: 1,
      targets: ["local"],
    });
    // A background run runs a checkout of its commit: never dirty.
    expect(parseRequest({ project: "p", name: "n", command: ["a"], dirty: true, background: true })).not.toHaveProperty(
      "dirty",
    );
    expect(parseRequest({ project: "p", name: "n", command: ["a"], dirty: "yes" })).toBe("`dirty` is true or false");
    // A workflow job's recipe, for a target that runs it itself.
    const steps = { spec: { job: "test" }, runsOn: ["ubuntu-latest"], tools: { "actions/setup-node": { v: "24" } } };
    expect(parseRequest({ project: "p", name: "n", command: ["a"], steps })).toMatchObject({ steps });
    const { tools: _, ...bare } = steps;
    expect(parseRequest({ project: "p", name: "n", command: ["a"], steps: bare })).toMatchObject({ steps: bare });
    const wrongSteps =
      "`steps` is `{spec, runsOn, tools?, pushed?, dispatcher?, container?, sizes?}`: an object, a list of strings, objects of strings by tool, true or false, a workflow file's name, an object with an `image`, and sizes (`8x16`) by target";
    const withDispatcher = { ...bare, pushed: true, dispatcher: "ci.yml", sizes: { instabox: "8x16" } };
    expect(parseRequest({ project: "p", name: "n", command: ["a"], steps: withDispatcher })).toMatchObject({
      steps: withDispatcher,
    });
    for (const wrong of [
      [],
      { ...steps, spec: [] },
      { ...steps, runsOn: "ubuntu-latest" },
      { ...steps, tools: { "actions/setup-node": { v: 24 } } },
      { ...steps, tools: { "actions/setup-node": "24" } },
      { ...steps, tools: [] },
      { ...steps, pushed: "yes" },
      { ...steps, dispatcher: "../ci.yml" },
      { ...steps, dispatcher: 1 },
      { ...steps, sizes: "8x16" },
      { ...steps, sizes: { instabox: "big" } },
      { ...steps, sizes: { instabox: 8 } },
    ]) {
      expect(parseRequest({ project: "p", name: "n", command: ["a"], steps: wrong })).toBe(wrongSteps);
    }
    expect(
      parseRequest({ project: "p", name: "n", command: ["a"], report: true, commit: "c", repo: "r" }),
    ).toMatchObject({ report: true });
    expect(parseRequest({ project: "p", name: "n", command: ["a"], report: false })).not.toHaveProperty("report");
    expect(parseRequest({ project: "p", name: "n", command: ["a"], background: true })).toMatchObject({
      background: true,
    });
    expect(parseRequest({ project: "p", name: "n", command: ["a"], replace: "running" })).toMatchObject({
      replace: "running",
    });
    const pr = { number: 12, url: "https://github.com/o/r/pull/12", extra: 1 };
    expect(parseRequest({ project: "p", name: "n", command: ["a"], branch: "b", repo: "r", pr })).toEqual({
      project: "p",
      name: "n",
      command: ["a"],
      branch: "b",
      repo: "r",
      pr: { number: 12, url: "https://github.com/o/r/pull/12" },
      weight: 1,
      targets: ["local"],
    });
    // Kept without credentials, as `towerline run` says them.
    const secret = {
      repo: "https://me:tok@github.com/o/r.git",
      pr: { number: 1, url: "https://tok@github.com/o/r/pull/1" },
    };
    expect(parseRequest({ project: "p", name: "n", command: ["a"], ...secret })).toMatchObject({
      repo: "https://github.com/o/r.git",
      pr: { number: 1, url: "https://github.com/o/r/pull/1" },
    });
    expect(parseRequest({ project: "p", name: "n", command: ["a"], pr: { number: 3, url: null } })).toMatchObject({
      pr: { number: 3, url: null },
    });
    // Locks: sorted, each once; none named is none.
    expect(parseRequest({ project: "p", name: "n", command: ["a"], locks: ["db", "a", "db"] })).toMatchObject({
      locks: ["a", "db"],
    });
    expect(parseRequest({ project: "p", name: "n", command: ["a"], locks: [] })).not.toHaveProperty("locks");
    const locksOn = { local: ["db", "a"], github: [] };
    expect(parseRequest({ project: "p", name: "n", command: ["a"], locksOn })).toMatchObject({
      locksOn: { local: ["a", "db"] },
    });
    expect(parseRequest({ project: "p", name: "n", command: ["a"], locksOn: { local: [] } })).not.toHaveProperty(
      "locksOn",
    );
  });

  it("refuse a job request of the wrong shape, saying why", () => {
    const ok = { project: "p", name: "n", command: ["a"] };
    const cases: [unknown, string][] = [
      [undefined, "a job request is a JSON object"],
      [[], "a job request is a JSON object"],
      [{ ...ok, project: 1 }, "`project` is a string"],
      [{ ...ok, name: null }, "`name` is a string"],
      [{ ...ok, commit: 1 }, "`commit` is a string"],
      [{ ...ok, command: "pnpm test" }, "`command` is a list of strings"],
      [{ ...ok, command: [1] }, "`command` is a list of strings"],
      [{ ...ok, weight: "2" }, "`weight` is a number"],
      [{ ...ok, targets: "local" }, "`targets` is a list of strings"],
      [{ ...ok, keepLog: "yes" }, "`keepLog` is true or false"],
      [{ ...ok, report: 1 }, "`report` is true or false"],
      [{ ...ok, background: "yes" }, "`background` is true or false"],
      [{ ...ok, replace: true }, "`replace` is `queued` or `running`"],
      [{ ...ok, locks: "db" }, "`locks` is a list of strings"],
      [{ ...ok, locksOn: ["db"] }, '`locksOn` is an object of lists of strings, by target (`{"local": ["db"]}`)'],
      [
        { ...ok, locksOn: { local: "db" } },
        '`locksOn` is an object of lists of strings, by target (`{"local": ["db"]}`)',
      ],
      [{ ...ok, locks: [1] }, "`locks` is a list of strings"],
      [{ ...ok, report: true, commit: "c" }, "a job that reports its status needs a `commit` and a `repo`"],
      [{ ...ok, report: true, commit: " ", repo: "r" }, "a job that reports its status needs a `commit` and a `repo`"],
      [{ ...ok, report: true, repo: "r" }, "a job that reports its status needs a `commit` and a `repo`"],
      [{ ...ok, branch: 1 }, "`branch` is a string, not a blank one"],
      [{ ...ok, branch: " " }, "`branch` is a string, not a blank one"],
      [{ ...ok, repo: [] }, "`repo` is a string, not a blank one"],
      [{ ...ok, repo: "" }, "`repo` is a string, not a blank one"],
      ...[
        12,
        null,
        { number: 0, url: null },
        { number: 1.5, url: null },
        { number: 1 },
        { number: 1, url: 2 },
        { number: 1, url: " " },
      ].map((pr): [unknown, string] => [
        { ...ok, pr },
        "`pr` is `{number, url}`: a whole number from 1, and a string (not a blank one) or null",
      ]),
    ];
    for (const [body, why] of cases) expect(parseRequest(body)).toBe(why);
  });

  it("take an end report: a whole exit code, or null, and the run's token", () => {
    expect(parseEnd({ exitCode: 0, token: "t" })).toEqual({ exitCode: 0, token: "t" });
    expect(parseEnd({ exitCode: null, token: "t" })).toEqual({ exitCode: null, token: "t" });
    expect(parseEnd({ exitCode: 0 })).toBe("an end report has the `token` its run was given");
    expect(parseEnd({})).toBe("an end report has an `exitCode`");
    expect(parseEnd(null)).toBe("an end report has an `exitCode`");
    expect(parseEnd({ exitCode: 1.5 })).toBe("`exitCode` is a whole number, or null");
  });

  it("take what the run measured of its command with its end, each part a number or null", () => {
    const usage = { cpuP95: 0.8, cpuAvg: 0, peakRss: 1_000_000 };
    expect(parseEnd({ exitCode: 0, token: "t", usage })).toEqual({ exitCode: 0, token: "t", usage });
    expect(parseEnd({ exitCode: 0, token: "t", usage: { peakRss: null } })).toEqual({
      exitCode: 0,
      token: "t",
      usage: { cpuP95: null, cpuAvg: null, peakRss: null },
    });
    const wrong = "`usage` has `cpuP95` and `cpuAvg` (from 0 to 1) and `peakRss` (bytes), each a number or null";
    for (const usage of [
      null,
      3,
      [],
      { cpuP95: 1.5 },
      { cpuAvg: -0.1 },
      { cpuP95: "0.5" },
      { peakRss: 1.5 },
      { peakRss: -1 },
    ]) {
      expect(parseEnd({ exitCode: 0, token: "t", usage })).toBe(wrong);
    }
  });
});
