import type { AgentInfo } from "../../src/api.ts";
import type { RouterView } from "../../src/beats.ts";
import type { RunToCome } from "../../src/coming.ts";
import type { Job } from "../../src/model.ts";
import type { PushedThere } from "../../src/network.ts";
import type { PushedJob } from "../../src/pushed.ts";
import { type BackJobs, lsStandby } from "../../src/views.ts";

/** A fixed agent and its jobs: docs/samples holds what `towerline ls --json` and `status --json` say of them. */
export const info: AgentInfo = {
  api: 1,
  version: "0.1.0",
  pid: 4242,
  startedAt: 1_800_000_000_000,
  slots: 2,
  slotsFrom: "default",
  running: 1,
  queued: 2,
};

function job(fields: Partial<Job> & Pick<Job, "id" | "project" | "name" | "command" | "createdAt">): Job {
  return {
    weight: 1,
    targets: ["local"],
    state: "queued",
    target: null,
    startedAt: null,
    endedAt: null,
    exitCode: null,
    log: null,
    ...fields,
  };
}

export const running = job({
  id: "jmxm8fcg7613925b0",
  project: "web",
  name: "e2e",
  commit: "4e3f386b6521138b8ff3e3fc20ebdf1810c007f7",
  branch: "fix/login",
  repo: "https://github.com/acme/web.git",
  pr: { number: 12, url: "https://github.com/acme/web/pull/12" },
  command: ["pnpm", "e2e"],
  state: "running",
  target: "local",
  locks: ["port:8787"],
  createdAt: 1_800_000_060_000,
  startedAt: 1_800_000_061_000,
  log: "/Users/me/Library/Application Support/towerline/logs/jmxm8fcg7613925b0.log",
});

export const jobs: Job[] = [
  running,
  job({
    id: "jmxm8fcot0cce706e",
    project: "api",
    name: "unit",
    command: ["pytest", "-n", "auto"],
    weight: 2,
    createdAt: 1_800_000_120_000,
  }),
  job({
    id: "jmxm8fd1a2b3c4d5e",
    project: "cli",
    name: "test",
    command: ["bun", "test"],
    locks: ["port:8787"],
    createdAt: 1_800_000_130_000,
  }),
];

/** An agent with a cloud target, and what a run of `web` is still to queue there and here: docs/samples/ls-to-come.json. */
export const cloudInfo: AgentInfo = {
  ...info,
  targets: [
    { name: "local", slots: 2 },
    { name: "github", unavailable: "not signed in" },
    { name: "instabox", room: 1 },
  ],
};
export const coming: RunToCome[] = [
  {
    project: "web",
    commit: "4e3f386b6521138b8ff3e3fc20ebdf1810c007f7",
    branch: "fix/login",
    repo: "https://github.com/acme/web.git",
    jobs: [
      {
        name: "ci/browser",
        targets: ["instabox", "local"],
        after: [
          { name: "e2e", jobs: ["jmxm8fcg7613925b0"] },
          { name: "unit", jobs: ["jmxm8fcot0cce706e"] },
        ],
      },
      { name: "ci/passed", targets: ["local"], after: [{ name: "ci/browser", jobs: [] }] },
    ],
  },
];

/** The running job, once it passed. */
export const passed: Job = {
  ...running,
  state: "passed",
  endedAt: 1_800_000_300_000,
  exitCode: 0,
  cpuP95: 0.62,
  cpuAvg: 0.41,
  peakRss: 1_340_000_000,
  waitLoad: 0.18,
};

/** When the samples of `history` and `stats` were taken: an hour after the agent above started. */
export const historyAt = 1_800_003_600_000;

/** The jobs `GET /v1/history` gave then: three passed runs of web › e2e, a failed one, a replaced one, and those above. */
export const history: Job[] = [
  ...[0, 1, 2].map((i) =>
    job({
      id: `jmxm7a${i}00000000000`,
      project: "web",
      name: "e2e",
      command: ["pnpm", "e2e"],
      commit: "1a2b3c4d5e6f",
      branch: "main",
      state: "passed",
      target: "local",
      createdAt: 1_799_990_000_000 + i * 600_000,
      startedAt: 1_799_990_000_000 + i * 600_000 + 5_000,
      endedAt: 1_799_990_000_000 + i * 600_000 + 5_000 + (120 + i * 10) * 1000,
      exitCode: 0,
      cpuP95: 0.55 + i * 0.05,
      cpuAvg: 0.3,
      peakRss: 1_100_000_000 + i * 50_000_000,
    }),
  ),
  job({
    id: "jmxm7f00000000000",
    project: "web",
    name: "e2e",
    command: ["pnpm", "e2e"],
    commit: "9f8e7d6c5b4a",
    branch: "fix/login",
    pr: { number: 12, url: "https://github.com/acme/web/pull/12" },
    state: "failed",
    target: "local",
    createdAt: 1_799_995_000_000,
    startedAt: 1_799_995_030_000,
    endedAt: 1_799_995_330_000,
    exitCode: 1,
    again: { job: "e2e" },
    waitLoad: 0.71,
    log: "/Users/me/Library/Application Support/towerline/logs/jmxm7f00000000000.log",
  }),
  job({
    id: "jmxm7r00000000000",
    project: "api",
    name: "unit",
    command: ["pytest"],
    branch: "fix/login",
    state: "canceled",
    replacedBy: "jmxm8fcot0cce706e",
    createdAt: 1_799_995_100_000,
    endedAt: 1_799_995_200_000,
  }),
  ...jobs,
];

/** When the `ls` sample was taken: two minutes after the running job was queued (the menu bar's tests draw it then). */
export const lsAt = 1_800_000_180_000;

/** What the agent said beyond the jobs then: each one's usual time, and the jobs that ended lately, newest first. */
export const lsExtra = {
  // web › e2e's as `history` says it (docs/samples/history.json): 2 min 10 s.
  usual: { jmxm8fcg7613925b0: 130_000, jmxm8fcot0cce706e: 120_000, jmxm8fd1a2b3c4d5e: 60_000 },
  recent: [history[3], history[4], history[2]] as Job[],
  towerline: "0.1.0",
};

/** An agent that macOS keeps out of a folder, and one it waits for: docs/samples/ls-folders.json. */
export const closedInfo: AgentInfo = {
  ...info,
  running: 0,
  queued: 0,
  folders: [
    { folder: "~/Documents", projects: ["web"], since: 1_800_000_000_000, refused: "Operation not permitted" },
    { folder: "~/Desktop", projects: ["api", "cli"], since: 1_800_000_120_000 },
  ],
};

/** What this machine pushed, as its router says it then: docs/samples/ls-pushed.json. */
const there: PushedJob = {
  id: "jmxm80a0000000000",
  project: "web",
  name: "ci/check",
  commit: "5d4c3b2a19086f7e6d5c4b3a29180f7e6d5c4b3a",
  branch: "tow-12-login",
  repo: "https://github.com/acme/web.git",
  pr: { number: 14, url: "https://github.com/acme/web/pull/14" },
  weight: 1,
  report: true,
  targets: ["local", "github"],
  state: "running",
  target: "local",
  machine: null,
  createdAt: 1_800_000_020_000,
  startedAt: 1_800_000_030_000,
  endedAt: null,
  exitCode: null,
  why: null,
  replacedBy: null,
  log: true,
  usualMs: 240_000,
};
export const pushed: PushedThere = {
  router: "studio",
  waiting: [
    {
      project: "api",
      what: "pre-push",
      commit: "0a1b2c3d4e5f60718293a4b5c6d7e8f901a2b3c4",
      branch: "main",
      at: 1_800_000_172_000,
    },
  ],
  jobs: [
    there,
    {
      ...there,
      ...{ id: "jmxm80b0000000000", name: "ci/browser", target: "github", usualMs: null },
      ...{ startedAt: 1_800_000_100_000, log: "https://github.com/acme/web/actions/runs/7/job/9" },
    },
    {
      ...there,
      ...{ id: "jmxm80c0000000000", name: "ci/lint", state: "queued", target: null, startedAt: null, usualMs: null },
      ...{ log: false },
    },
    {
      ...there,
      ...{ id: "jmxm7z00000000000", name: "ci/types", state: "failed", exitCode: 2, usualMs: null },
      ...{ createdAt: 1_799_999_700_000, startedAt: 1_799_999_705_000, endedAt: 1_799_999_760_000 },
    },
  ],
  toCome: [{ project: "web", name: "ci/passed", commit: there.commit, after: ["ci/check", "ci/browser"] }],
};

/** When the `signals` sample was taken. */
export const signalsAt = 1_800_100_000_000;

const MIN = 60_000;
/** Six hours before `signalsAt`, where the jobs of the `signals` sample start, one round every half hour. */
const ROUND = signalsAt - 6 * 3600_000;

/**
 * The jobs of the `signals` sample (docs/samples/signals.json): six rounds of api › unit (8 min), then web › e2e
 * queued a minute in, which waits for a slot until unit ends (the machine 20% busy) and runs 10 min holding a lock.
 * e2e failed, then passed, on one commit (flaky); unit passed twice on another, too little to show. cli › test,
 * queued during the last round, waits for e2e's lock.
 */
export const signalJobs: Job[] = [0, 1, 2, 3, 4, 5].flatMap((i) => {
  const at = ROUND + i * 30 * MIN;
  return [
    job({
      id: `jsig${i}unit00000000`,
      project: "api",
      name: "unit",
      command: ["pytest"],
      commit: i >= 4 ? "c2c2c2c2c2c2" : `a${i}a${i}a${i}a${i}a${i}a${i}`,
      state: "passed",
      target: "local",
      createdAt: at,
      startedAt: at,
      endedAt: at + 8 * MIN,
      exitCode: 0,
    }),
    job({
      id: `jsig${i}e2e000000000`,
      project: "web",
      name: "e2e",
      command: ["pnpm", "e2e"],
      commit: i <= 1 ? "c1c1c1c1c1c1" : `b${i}b${i}b${i}b${i}b${i}b${i}`,
      locks: ["port:8787"],
      state: i === 0 ? "failed" : "passed",
      target: "local",
      createdAt: at + MIN,
      startedAt: at + 8 * MIN,
      endedAt: at + 18 * MIN,
      exitCode: i === 0 ? 1 : 0,
      waitLoad: 0.2,
    }),
  ];
});
signalJobs.push(
  job({
    id: "jsig5cli000000000",
    project: "cli",
    name: "test",
    command: ["bun", "test"],
    locks: ["port:8787"],
    state: "passed",
    target: "local",
    createdAt: ROUND + 5 * 30 * MIN + 6 * MIN,
    startedAt: ROUND + 5 * 30 * MIN + 18 * MIN,
    endedAt: ROUND + 5 * 30 * MIN + 19 * MIN,
    exitCode: 0,
  }),
);

/** A router whose standby is ready, and what that one did while the machine was away: docs/samples/ls-standby.json. */
export const routed: RouterView = {
  ...{ schema: 1, takes: true },
  standby: {
    ...{ address: "https://towerline-mac-4f9c.acme.workers.dev", paused: false, heard: lsAt - 12_000, wrong: null },
    ...{
      machine: null,
      lent: null,
      lends: true,
      works: false,
      brings: false,
      stands: null,
      stood: null,
      owes: false,
      tokenEnds: lsAt + 200 * 24 * 3600_000,
    },
    prepared: { version: "0.32.0", sent: "4be01c77d2f9", why: null },
  },
  keys: null,
  hears: [
    { project: "web", repo: "https://github.com/acme/web.git" },
    { project: "api", repo: "https://github.com/acme/api.git" },
  ],
  missing: [{ project: "docs", why: "its `towerline.yml` watches no branch (`watch:`)" }],
  places: [{ machine: null, inUse: true, isThere: true, why: null }],
};
export const standbyInfo: AgentInfo = {
  ...info,
  ...{ running: 0, queued: 0 },
  standby: lsStandby(routed.standby as NonNullable<RouterView["standby"]>, true, 0, "mac"),
};
const HOUR = 3600_000;
export const back: BackJobs = {
  since: lsAt - 5 * HOUR - 13 * 60_000,
  at: lsAt - 60_000,
  jobs: (
    [
      ["ci/check", "api", "github", 4 * HOUR, 64_000, "passed"],
      ["ci/lint", "web", "instabox", 4 * HOUR, 20_000, "passed"],
      ["ci/build", "web", "instabox", 3.5 * HOUR, 75_000, "passed"],
      ["ci/types", "web", "instabox", 3.4 * HOUR, 41_000, "passed"],
      ["ci/test", "web", "instabox", 3.2 * HOUR, 130_000, "passed"],
      ["ci/e2e", "web", "instabox", 3.1 * HOUR, 179_000, "failed"],
      ["ci/deploy", "web", null, 3.1 * HOUR, null, "canceled"],
    ] as const
  ).map(([name, project, target, ago, ran, state], i) =>
    job({
      ...{ id: `jmxm8b${i}00000000000`, project, name, state, target, background: true },
      ...{ command: ["towerline", "steps", "spec.json"], targets: [target ?? "instabox"] },
      ...{
        commit: "4e3f386b6521138b8ff3e3fc20ebdf1810c007f7",
        branch: "main",
        repo: `https://github.com/acme/${project}.git`,
      },
      ...{ createdAt: lsAt - ago - (ran ?? 0) - 5_000, startedAt: ran === null ? null : lsAt - ago - ran },
      ...{ endedAt: lsAt - ago, exitCode: ran === null ? null : state === "passed" ? 0 : 1 },
      ...{ log: `/Users/me/Library/Application Support/towerline/logs/jmxm8b${i}00000000000.log` },
      again: { job: name, back: true },
    }),
  ),
};
