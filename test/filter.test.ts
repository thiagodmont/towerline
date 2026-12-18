import { describe, expect, it } from "bun:test";
import { asks, choicesOf, type Made, withPulls } from "../src/filter.ts";

const pr = (number: number) => ({ number, url: null });
const run = (project: string, name: string, branch: string | null = null, more: Partial<Made> = {}): Made => ({
  project,
  name,
  branch,
  ...more,
});

describe("a push's pull request", () => {
  it("is every run's of its commit and branch, though some were queued before it was opened", () => {
    const jobs = [
      run("web", "lint", "fix/login", { commit: "c1" }),
      run("web", "e2e", "fix/login", { commit: "c1", pr: pr(12) }),
      // Another push of the branch, another branch at that commit, another project, and one with no commit.
      run("web", "lint", "fix/login", { commit: "c2" }),
      run("web", "lint", "main", { commit: "c1" }),
      run("api", "lint", "fix/login", { commit: "c1" }),
      run("web", "lint", "fix/login"),
    ];
    expect(withPulls(jobs).map((job) => job.pr?.number)).toEqual([12, 12, undefined, undefined, undefined, undefined]);
    // Known from other jobs than those given; its own stays.
    expect(withPulls([jobs[0] as Made], jobs)[0]?.pr?.number).toBe(12);
    expect(withPulls([{ ...(jobs[0] as Made), pr: pr(9) }], jobs)[0]?.pr?.number).toBe(9);
  });
});

describe("the runs asked for", () => {
  const jobs = [
    run("web", "ci/e2e", "main", { pr: pr(12) }),
    run("web", "ci/test", "maintenance"),
    run("api", "test", "Feat/Main-menu", { pr: pr(12) }),
    run("api", "unit", null),
  ];
  const found = (asked: Parameters<typeof asks>[0]) =>
    jobs.filter(asks(asked, jobs)).map((j) => `${j.project}:${j.name}`);

  it("are all of them when nothing is asked", () => {
    expect(found({})).toHaveLength(4);
    expect(found({ project: undefined })).toHaveLength(4);
  });

  it("are of the branch or job of that name, else of any with the text in it", () => {
    expect(found({ branch: "main" })).toEqual(["web:ci/e2e"]);
    expect(found({ branch: "MAIN" })).toEqual(["web:ci/e2e", "web:ci/test", "api:test"]);
    expect(found({ name: "e2e" })).toEqual(["web:ci/e2e"]);
    // `test` is a job of api, so it is that one; web has none of that name, so any with it.
    expect(found({ name: "test" })).toEqual(["api:test"]);
    expect(found({ name: "test", project: "web" })).toEqual(["web:ci/test"]);
    expect(found({ name: "nothing" })).toEqual([]);
  });

  it("are of the pull request's number, with or without its #", () => {
    expect(found({ pr: "#12" })).toEqual(["web:ci/e2e", "api:test"]);
    expect(found({ pr: "12", project: "api" })).toEqual(["api:test"]);
    expect(found({ pr: "1" })).toEqual([]);
    expect(found({ pr: "twelve" })).toEqual([]);
  });

  it("are chosen from names: every project, and what the one asked for has", () => {
    expect(choicesOf(jobs)).toEqual({
      projects: ["api", "web"],
      branches: ["Feat/Main-menu", "main", "maintenance"],
      pulls: [
        { number: 12, branch: "Feat/Main-menu", project: "api" },
        { number: 12, branch: "main", project: "web" },
      ],
      names: ["ci/e2e", "ci/test", "test", "unit"],
    });
    const web = choicesOf([...jobs, run("web", "ci/e2e", null, { pr: pr(31) })], "web");
    expect(web.projects).toEqual(["api", "web"]);
    expect(web.pulls.map((p) => p.number)).toEqual([31, 12]);
    expect(web.names).toEqual(["ci/e2e", "ci/test"]);
  });
});
