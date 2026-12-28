import { describe, expect, it } from "bun:test";
import { byClick } from "../src/again.ts";
import { runsAgain } from "../src/click.ts";
import type { Job } from "../src/model.ts";
import type { Ran } from "../src/watch.ts";
import { passed } from "./fixtures/jobs.ts";

const failed: Job = { ...passed, state: "failed", exitCode: 1, again: { job: "e2e" }, targets: ["local", "instabox"] };

describe("a click on a job that ended", () => {
  it("runs it again wherever it may run, when it didn't pass", () => {
    for (const state of ["failed", "canceled", "lost"] as const) {
      expect(byClick({ ...failed, state })).toEqual({ on: ["local", "instabox"] });
    }
    for (const state of ["passed", "running", "queued"] as const) expect(byClick({ ...failed, state })).toBeUndefined();
    expect(byClick({ ...failed, state: "canceled", replacedBy: "jnewer" })).toBeUndefined();
    // On the one machine that it was for, by its name.
    expect(byClick({ ...failed, targets: ["machine"], onMachine: "phone" })).toEqual({ on: ["phone"] });
  });

  it("says why it can't, and what to type", () => {
    const { again: _, commit: _c, ...bare } = failed;
    const why = (job: Job) => (byClick(job) as { why: string }).why;
    // Its command needs the environment of a terminal, which neither the menu bar nor a page has.
    expect(why({ ...failed, again: { folder: "" } })).toContain(`In a terminal: \`towerline rerun ${failed.id}\``);
    expect(why({ ...bare, commit: "c" })).toContain("it ran in a terminal, whose folder and environment aren't kept");
    expect(why({ ...failed, given: "studio" })).toContain("run it again there");
    expect(why({ ...bare, again: { job: "e2e" } })).toBe("it was run for no commit");
    expect(why({ ...failed, dirty: true })).toContain("`towerline run --job e2e`");
    // A job may have any name, and what is to be typed is one command.
    expect(why({ ...failed, dirty: true, again: { job: "e2e; $(x)" } })).toContain("`towerline run --job 'e2e; $(x)'`");
    const steps = { command: ["towerline", "steps", "f"], name: "e2e; $(x)" };
    expect(why({ ...bare, commit: "c", ...steps })).toContain("`towerline run --job 'e2e; $(x)'`");
  });
});

describe("a job run again from the dashboard", () => {
  /** What was started, each with how it is to end. */
  const starts = (ends: (id: string) => Promise<Ran> | Ran) => {
    const started: { command: readonly string[]; cwd: string; env: object }[] = [];
    const again = runsAgain({
      self: ["/bin/towerline"],
      dir: "/home/me/.towerline",
      env: { PATH: "/bin", TOWERLINE_HOME: "/elsewhere" },
      start: async (command, cwd, env) => {
        started.push({ command, cwd, env });
        return ends(command.at(-1) as string);
      },
    });
    return { again, started };
  };

  it("is `towerline rerun`, for this agent's folder, once for two clicks", async () => {
    let end = (_: Ran) => {};
    const { again, started } = starts(
      () =>
        new Promise((resolve) => {
          end = resolve;
        }),
    );
    const both = [again("j1"), again("j1")];
    end({ code: 0, out: "", err: "" });
    await Promise.all(both);
    const env = { PATH: "/bin", TOWERLINE_HOME: "/home/me/.towerline" };
    const one = { command: ["/bin/towerline", "rerun", "j1"], cwd: "/home/me/.towerline", env };
    expect(started).toEqual([one]);
    // Once it was, another click asks again.
    const later = again("j1");
    end({ code: 0, out: "", err: "" });
    await later;
    expect(started).toHaveLength(2);
  });

  it("says why it wasn't, in the command's words", async () => {
    const { again } = starts((id) =>
      id === "j1"
        ? { code: 2, out: "", err: "a warning\ntowerline rerun: it runs already\n" }
        : { code: 3, out: "", err: "" },
    );
    await expect(again("j1")).rejects.toThrow(/^it runs already$/);
    await expect(again("j2")).rejects.toThrow("`towerline rerun j2` ended with 3");
  });
});
