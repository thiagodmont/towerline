import type { AgentInfo } from "../../src/api.ts";
import type { Job } from "../../src/model.ts";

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

/** The running job, once it passed. */
export const passed: Job = { ...running, state: "passed", endedAt: 1_800_000_300_000, exitCode: 0 };
