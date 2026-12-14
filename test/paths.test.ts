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

  it("holds the socket, the state, the lock, the log, the config and the jobs' logs", () => {
    expect(paths("/d")).toEqual({
      dir: "/d",
      socket: "/d/agent.sock",
      state: "/d/state.db",
      lock: "/d/agent.lock",
      log: "/d/agent.log",
      config: "/d/config.json",
      logs: "/d/logs",
      menubar: "/d/menubar.json",
      menubarLog: "/d/menubar.log",
      menubarLock: "/d/menubar.lock",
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
    expect(parseRequest({ project: "p", name: "n", command: ["a"], keepLog: false })).not.toHaveProperty("keepLog");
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
});
