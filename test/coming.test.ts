import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, startAgent } from "../src/agent.ts";
import type { CommitHere } from "../src/api.ts";
import { AgentClient } from "../src/client.ts";
import {
  Coming,
  type JobToCome,
  parseRunNow,
  parseRunToCome,
  type RunNow,
  type RunsKept,
  type RunToCome,
  Telling,
} from "../src/coming.ts";
import { paths } from "../src/paths.ts";
import { until } from "./until.ts";

let home: string;
let agent: Agent | undefined;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "tl-coming-"));
});
afterEach(async () => {
  await agent?.stop();
  agent = undefined;
  rmSync(home, { recursive: true, force: true });
});

const job = (name: string, targets = ["local"]): JobToCome => ({ name, targets, after: [{ name: "a", jobs: ["j1"] }] });

describe("the jobs a run is still to queue", () => {
  it("are read as a run says them, its repository without credentials", () => {
    const run = { project: "web", commit: "abc", branch: "b", repo: "https://me:secret@example.com/web.git" };
    const pr = { number: 3, url: null };
    expect(parseRunToCome({ ...run, pr, jobs: [job("b")], more: 1 })).toEqual({
      ...run,
      repo: "https://example.com/web.git",
      pr,
      jobs: [job("b")],
    });
    expect(parseRunToCome({ project: "web", jobs: [] })).toEqual({ project: "web", jobs: [] });
    const said = { id: "r1", dirty: true, planned: ["a", "b"], left: ["b"], allowed: ["j1"] };
    expect(parseRunToCome({ project: "web", jobs: [], ...said })).toEqual({ project: "web", jobs: [], ...said });
    const again = { how: { args: ["--set", "all"], root: "/web" }, replaces: true, goesOn: true, over: true };
    expect(parseRunToCome({ project: "web", jobs: [], ...again })).toEqual({ project: "web", jobs: [], ...again });
  });

  it("are refused when they aren't right, saying why", () => {
    const ok = { project: "web", jobs: [job("b")] };
    const list = "`jobs` is a list of `{name, targets, after: [{name, jobs}]}`";
    const cases: [unknown, string][] = [
      [[], "a run is a JSON object"],
      [{ ...ok, project: "" }, "`project` is a string"],
      [{ ...ok, branch: 3 }, "`branch` is a string, not a blank one"],
      [{ ...ok, pr: { number: "3", url: null } }, "`pr` is `{number, url}`: a whole number, and a string or null"],
      [{ ...ok, id: "" }, "`id` is a string, not a blank one"],
      [{ ...ok, dirty: "yes" }, "`dirty` is true or false"],
      [{ ...ok, planned: "b" }, "`planned` is a list of jobs' names"],
      [{ ...ok, left: [1] }, "`left` is a list of jobs' names"],
      [{ ...ok, allowed: [""] }, "`allowed` is a list of jobs' ids"],
      [{ ...ok, how: { args: "--set all", root: "/web" } }, "`how` is `{args, root}`: a list of strings, and a folder"],
      [{ ...ok, goesOn: 1 }, "`goesOn` is true or false"],
      [{ ...ok, replaces: "running" }, "`replaces` is true or false"],
      [{ ...ok, jobs: undefined }, list],
      [{ ...ok, jobs: [{ ...job("b"), targets: [] }] }, list],
      [{ ...ok, jobs: [{ ...job("b"), after: "a" }] }, list],
      [{ ...ok, jobs: [{ ...job("b"), after: [{ name: "a", jobs: [1] }] }] }, list],
    ];
    for (const [body, why] of cases) expect(parseRunToCome(body)).toBe(why);
  });

  it("are kept before they are known here, and a change again when it couldn't be", () => {
    let full = true;
    const said: unknown[] = [];
    const keep =
      (what: string) =>
      (...args: unknown[]) => {
        if (full) throw new Error("no space left on the disk");
        said.push([what, ...args]);
      };
    const coming = new Coming({ runBegan: keep("began"), runNow: keep("now"), runEnded: keep("ended") });
    const run = { id: "r1", project: "web", commit: "abc", planned: ["a"], left: ["a"], jobs: [] };
    expect(() => coming.add(run)).toThrow("no space left");
    expect(coming.has("r1")).toBe(false);
    full = false;
    const { remove } = coming.add(run);
    full = true;
    expect(() => coming.set("r1", { jobs: [], left: [] })).toThrow("no space left");
    full = false;
    expect(coming.set("r1", { jobs: [], left: [] })).toBe(true);
    remove();
    expect(said).toEqual([
      ["began", { ...run, allowed: [], results: {}, rests: false }],
      ["now", "r1", { left: [], allowed: [], results: {}, jobs: [], rests: false }],
      ["ended", "r1"],
    ]);
  });

  it("are over a while after their run was cut short, tried again when that can't be kept", async () => {
    let tries = 0;
    const runEnded = () => {
      if (++tries < 3) throw new Error("no space left on the disk");
    };
    const coming = new Coming({ runBegan: () => {}, runNow: () => {}, runEnded }, 1);
    const how = { args: ["--set", "all"], root: "/web" };
    coming.add({ project: "web", commit: "abc", planned: ["a"], left: ["a"], jobs: [], how }).remove();
    expect(tries).toBe(0);
    await until(() => tries === 3);
    await Bun.sleep(10);
    expect(tries).toBe(3);
  });

  it("are left as they are once their run ended and isn't over, where someone hears of it: anywhere else it is", async () => {
    const said: unknown[] = [];
    const kept: RunsKept = {
      runBegan: ({ rests }) => said.push(["began", rests]),
      runNow: (_, { rests }) => said.push(["now", rests]),
      runEnded: (id) => said.push(["ended", id]),
    };
    const run = { id: "r1", project: "web", commit: "abc", planned: ["a"], left: ["a"], jobs: [] };
    const how = { args: ["--set", "all"], root: "/web" };
    const rests = parseRunNow({ jobs: [], left: ["a"], rests: true }) as RunNow;
    const coming = new Coming(kept, 1, (id, rests) => said.push([rests ? "rests" : "cut", id]));
    const { remove } = coming.add({ ...run, how });
    // It may go on after all.
    for (const now of [rests, { jobs: [], left: ["a"] }, rests]) coming.set("r1", now);
    remove();
    expect(coming.has("r1")).toBe(false);
    expect(said.splice(0)).toEqual([
      ["began", false],
      ["now", true],
      ["now", false],
      ["now", true],
      ["rests", "r1"],
    ]);
    // Its process was ended by something else.
    coming.add({ ...run, how }).remove();
    await Bun.sleep(10);
    expect(said.splice(0)).toEqual([
      ["began", false],
      ["cut", "r1"],
    ]);
    // It said that it is over.
    const over = coming.add({ ...run, how });
    coming.set("r1", { ...rests, over: true });
    over.remove();
    expect(said.splice(0).at(-1)).toEqual(["ended", "r1"]);
    // An agent that is no standby.
    new Coming(kept, 1).add({ ...run, how, rests: true }).remove();
    await until(() => said.length === 2);
    expect(said).toEqual([
      ["began", true],
      ["ended", "r1"],
    ]);
  });

  it("go to the targets there are, or are said as they came when there is none", () => {
    const coming = new Coming();
    const { id, remove } = coming.add({ project: "web", jobs: [job("b", ["boat", "local"]), job("c", ["boat"])] });
    expect(coming.list(["local"])[0]?.jobs.map((j) => j.targets)).toEqual([["local"], ["boat"]]);
    expect(coming.set(id, { jobs: [] })).toBe(true);
    expect([coming.list(["local"]), coming.has(id)]).toEqual([[], true]);
    remove();
    expect([coming.has(id), coming.set(id, { jobs: [] })]).toEqual([false, false]);
  });
});

describe("a run telling the agent of them", () => {
  const client = () => new AgentClient(paths(home).socket);
  const kept = async () => {
    const res = await client().request("GET", "/v1/jobs?state=queued&coming=1");
    return ((await res.json()) as { coming: RunToCome[] }).coming.map((run) => run.jobs.map((j) => j.name));
  };
  const keeps = (want: string[][]) =>
    until(`the agent to keep ${JSON.stringify(want)}`, async () => Bun.deepEquals(await kept(), want));

  it("says each change, lets go when there are none, and says them again to an agent that started since", async () => {
    agent = startAgent({ dir: home, heartbeatMs: 5 });
    const telling = new Telling(paths(home).socket, async () => ({ project: "web" }));
    telling.say({ jobs: [] });
    telling.say({ jobs: [job("b"), job("c")] });
    await keeps([["b", "c"]]);
    telling.say({ jobs: [job("c")] });
    await keeps([["c"]]);
    telling.say({ jobs: [] });
    await keeps([]);
    telling.say({ jobs: [job("d")] });
    await keeps([["d"]]);
    await agent.stop();
    // With no change to say: the next agent hears of it all the same.
    agent = startAgent({ dir: home });
    await keeps([["d"]]);
    telling.say({ jobs: [job("e")] });
    await keeps([["e"]]);
    telling.close();
    await keeps([]);
    telling.say({ jobs: [job("f")] });
    await Bun.sleep(20);
    expect(await kept()).toEqual([]);
  });

  it("says a change made while no agent runs to the one there next", async () => {
    agent = startAgent({ dir: home });
    const telling = new Telling(paths(home).socket, async () => ({ project: "web" }));
    telling.say({ jobs: [job("b"), job("c")] });
    await keeps([["b", "c"]]);
    await agent.stop();
    // Tried while none is there.
    await telling.say({ jobs: [job("c")] });
    agent = startAgent({ dir: home });
    await keeps([["c"]]);
    telling.say({ jobs: [job("d")] });
    await keeps([["d"]]);
    telling.close();
    await keeps([]);
  });

  it("does nothing without an agent, nor with one from before it", async () => {
    let asked = 0;
    const alone = new Telling(join(home, "none.sock"), async () => ({ project: "web" }));
    alone.say({ jobs: [job("b")] });
    const old = Bun.serve({
      unix: paths(home).socket,
      fetch: () => {
        asked++;
        return Response.json({ error: "no such endpoint" }, { status: 404 });
      },
    });
    const telling = new Telling(paths(home).socket, async () => ({ project: "web" }));
    telling.say({ jobs: [job("b")] });
    await until(() => asked > 0);
    await Bun.sleep(10);
    telling.say({ jobs: [job("c")] });
    await Bun.sleep(10);
    expect(asked).toBe(1);
    alone.close();
    await old.stop(true);
  });

  it("is with the agent once it was said, and its end too, for as long as it holds on to it", async () => {
    agent = startAgent({ dir: home });
    const commit = "a".repeat(40);
    const runs = async () => {
      const res = await client().request("GET", `/v1/commits/${commit}`);
      return ((await res.json()) as CommitHere).runs.map(({ planned, left, allowed, going }) => ({
        ...{ planned, left, allowed, going },
      }));
    };
    const planned = ["a", "b"];
    const telling = new Telling(paths(home).socket, async () => ({ project: "web", commit, planned }));
    await telling.say({ jobs: [], left: planned });
    expect(await runs()).toEqual([{ planned, left: planned, allowed: [], going: true }]);
    // The same said again is no change, and holds back none that follows.
    await telling.say({ jobs: [], left: planned });
    await telling.say({ jobs: [job("b")], left: ["b"], allowed: ["j1"] });
    expect(await runs()).toEqual([{ planned, left: ["b"], allowed: ["j1"], going: true }]);
    await telling.end({ left: [], allowed: ["j1"] });
    await until(async () => Bun.deepEquals(await runs(), [{ planned, left: [], allowed: ["j1"], going: false }]));
    // One whose tree has changes isn't its commit's, nor is one of no commit.
    const dirty = new Telling(paths(home).socket, async () => ({ project: "web", commit, planned, dirty: true }));
    await dirty.say({ jobs: [], left: planned });
    expect(await runs()).toHaveLength(1);
    dirty.close();
  });

  it("is asked again by an agent that fails, and lets go of one that refuses it", async () => {
    let status = 500;
    let asked = 0;
    const odd = Bun.serve({
      unix: paths(home).socket,
      fetch: () => {
        asked++;
        return Response.json({ error: "no" }, { status });
      },
    });
    const telling = new Telling(paths(home).socket, async () => ({ project: "web" }), { againMs: 1, endMs: 10 });
    await telling.say({ jobs: [] });
    await until(() => asked > 2);
    status = 400;
    const before = asked;
    await until(() => asked > before);
    // The one that refused it is asked no more, whatever changes.
    const after = asked;
    await telling.say({ jobs: [job("b")] });
    await Bun.sleep(50);
    expect(asked).toBe(after);
    await telling.end({ left: [] });
    await odd.stop(true);
  });

  it("waits until an agent knows it, for as long as it is given", async () => {
    let status = 500;
    let asked = 0;
    const odd = Bun.serve({
      unix: paths(home).socket,
      // 0: it never answers.
      fetch: () => {
        asked++;
        return status === 0 ? new Promise<Response>(() => {}) : Response.json({ error: "no" }, { status });
      },
    });
    const its = () => new Telling(paths(home).socket, async () => ({ project: "web" }), { againMs: 1, endMs: 10 });
    const telling = its();
    const enough = new AbortController();
    const known = telling.known({ jobs: [] }, enough.signal);
    await until(() => asked > 3);
    enough.abort();
    expect(await known).toBe(false);
    const before = asked;
    expect(await its().known({ jobs: [] }, enough.signal)).toBe(false);
    telling.close();
    expect(asked - before).toBeLessThan(3);
    // One that never answers is waited for no longer either.
    status = 0;
    const slow = its();
    const begun = performance.now();
    expect(await slow.known({ jobs: [] }, AbortSignal.timeout(50))).toBe(false);
    expect(performance.now() - begun).toBeLessThan(3000);
    slow.close();
    // One that refuses it never has it: it isn't waited for.
    status = 400;
    expect(await its().known({ jobs: [] }, new AbortController().signal)).toBe(false);
    const late = its();
    const taken = late.known({ jobs: [job("b")] }, new AbortController().signal);
    await odd.stop(true);
    late.close();
    expect(await taken).toBe(false);

    const next = its();
    const has = next.known({ jobs: [job("c")] }, new AbortController().signal);
    await Bun.sleep(20);
    agent = startAgent({ dir: home });
    expect(await has).toBe(true);
    await keeps([["c"]]);
    next.close();
  });

  it("is told when another process goes on with its run, and asks no more", async () => {
    let asked = 0;
    const other = Bun.serve({
      unix: paths(home).socket,
      fetch: () => {
        asked++;
        return Response.json({ error: "another process goes on with it" }, { status: 409 });
      },
    });
    let taken = 0;
    const telling = new Telling(paths(home).socket, async () => ({ project: "web" }), {
      ...{ id: "r1", againMs: 1, endMs: 10 },
      taken: () => void taken++,
    });
    await telling.say({ jobs: [] });
    await telling.say({ jobs: [job("b")] });
    expect(telling.heard).toBe(false);
    await telling.end({ left: [] });
    expect([telling.id, asked, taken]).toEqual(["r1", 1, 1]);
    await other.stop(true);
  });

  it("keeps its connection while the agent is too busy to hear a change, and finds what it says of itself once", async () => {
    agent = startAgent({ dir: home });
    const commit = "a".repeat(40);
    let found = 0;
    const telling = new Telling(paths(home).socket, async () => {
      found++;
      return { project: "web", commit, planned: ["a", "b"] };
    });
    await telling.say({ jobs: [], left: ["a", "b"] });
    const going = async () => {
      const res = await client().request("GET", `/v1/commits/${commit}`);
      return ((await res.json()) as CommitHere).runs.map((run) => [run.left, run.going]);
    };
    // Its changes don't come through, as with an agent that doesn't answer in time; nor does another connection.
    const ask = AgentClient.prototype.request;
    let refused = 0;
    const deaf = spyOn(AgentClient.prototype, "request").mockImplementation(function (this: AgentClient, ...args) {
      if (args[0] === "GET") return ask.apply(this, args);
      refused++;
      return Promise.reject(new Error("timed out"));
    });
    try {
      expect(telling.heard).toBe(true);
      await telling.say({ jobs: [], left: ["b"] });
      expect([refused, telling.heard]).toEqual([2, false]);
      expect(await going()).toEqual([[["a", "b"], true]]);
    } finally {
      deaf.mockRestore();
    }
    await until(async () => Bun.deepEquals(await going(), [[["b"], true]]));
    await until("it to know that it was heard", () => telling.heard);
    // Another agent: the run is the same.
    await agent.stop();
    agent = startAgent({ dir: home });
    await until(async () => Bun.deepEquals(await going(), [[["b"], true]]));
    expect(found).toBe(1);
    await telling.end({ left: [] });
    await until(async () => Bun.deepEquals(await going(), [[[], false]]));
  });

  it("is refused what isn't right, and a run that isn't there", async () => {
    agent = startAgent({ dir: home });
    const status = async (method: string, path: string, body?: unknown) =>
      (await client().request(method, path, body)).status;
    expect(await status("GET", "/v1/coming")).toBe(405);
    expect(await status("GET", "/v1/coming/x")).toBe(405);
    expect(await status("POST", "/v1/coming", { project: "web" })).toBe(400);
    expect(await status("POST", "/v1/coming/x", { jobs: 1 })).toBe(400);
    expect(await status("POST", "/v1/coming/x", { jobs: [] })).toBe(404);
    expect(await status("POST", `/v1/commits/${"a".repeat(40)}`)).toBe(405);
    expect(await status("GET", "/v1/commits/HEAD")).toBe(404);
  });
});
