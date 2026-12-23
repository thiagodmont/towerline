import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, startAgent } from "../src/agent.ts";
import { AgentClient } from "../src/client.ts";
import { Coming, type JobToCome, parseRunToCome, type RunToCome, Telling } from "../src/coming.ts";
import { paths } from "../src/paths.ts";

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
  });

  it("are refused when they aren't right, saying why", () => {
    const ok = { project: "web", jobs: [job("b")] };
    const list = "`jobs` is a list of `{name, targets, after: [{name, jobs}]}`";
    const cases: [unknown, string][] = [
      [[], "a run is a JSON object"],
      [{ ...ok, project: "" }, "`project` is a string"],
      [{ ...ok, branch: 3 }, "`branch` is a string, not a blank one"],
      [{ ...ok, pr: { number: "3", url: null } }, "`pr` is `{number, url}`: a whole number, and a string or null"],
      [{ ...ok, jobs: undefined }, list],
      [{ ...ok, jobs: [{ ...job("b"), targets: [] }] }, list],
      [{ ...ok, jobs: [{ ...job("b"), after: "a" }] }, list],
      [{ ...ok, jobs: [{ ...job("b"), after: [{ name: "a", jobs: [1] }] }] }, list],
    ];
    for (const [body, why] of cases) expect(parseRunToCome(body)).toBe(why);
  });

  it("go to the targets there are, or are said as they came when there is none", () => {
    const coming = new Coming();
    const id = coming.add({ project: "web", jobs: [job("b", ["boat", "local"]), job("c", ["boat"])] });
    expect(coming.list(["local"])[0]?.jobs.map((j) => j.targets)).toEqual([["local"], ["boat"]]);
    expect(coming.set(id, [])).toBe(true);
    expect(coming.list(["local"])[0]?.jobs).toEqual([]);
    coming.remove(id);
    expect([coming.list([]), coming.set(id, [])]).toEqual([[], false]);
  });
});

describe("a run telling the agent of them", () => {
  const client = () => new AgentClient(paths(home).socket);
  const kept = async () => {
    const res = await client().request("GET", "/v1/jobs?state=queued&coming=1");
    return ((await res.json()) as { coming: RunToCome[] }).coming.map((run) => run.jobs.map((j) => j.name));
  };
  async function until(want: string[][]) {
    for (let i = 0; i < 300; i++) {
      if (Bun.deepEquals(await kept(), want)) return;
      await Bun.sleep(5);
    }
    expect(await kept()).toEqual(want);
  }

  it("says each change, lets go when there are none, and says them again to an agent that started since", async () => {
    agent = startAgent({ dir: home, heartbeatMs: 5 });
    const telling = new Telling(paths(home).socket, async () => ({ project: "web" }));
    telling.say([]);
    telling.say([job("b"), job("c")]);
    await until([["b", "c"]]);
    telling.say([job("c")]);
    await until([["c"]]);
    telling.say([]);
    await until([]);
    telling.say([job("d")]);
    await until([["d"]]);
    await agent.stop();
    agent = startAgent({ dir: home });
    expect(await kept()).toEqual([]);
    telling.say([job("e")]);
    await until([["e"]]);
    telling.close();
    await until([]);
    telling.say([job("f")]);
    await Bun.sleep(20);
    expect(await kept()).toEqual([]);
  });

  it("loses a change said while no agent runs, and says the next to the one there then", async () => {
    agent = startAgent({ dir: home });
    const telling = new Telling(paths(home).socket, async () => ({ project: "web" }));
    telling.say([job("b"), job("c")]);
    await until([["b", "c"]]);
    await agent.stop();
    telling.say([job("c")]);
    await Bun.sleep(20);
    agent = startAgent({ dir: home });
    expect(await kept()).toEqual([]);
    telling.say([job("d")]);
    await until([["d"]]);
    telling.close();
    await until([]);
  });

  it("does nothing without an agent, nor with one from before it", async () => {
    let asked = 0;
    const alone = new Telling(paths(home).socket, async () => ({ project: "web" }));
    alone.say([job("b")]);
    await Bun.sleep(10);
    const old = Bun.serve({
      unix: paths(home).socket,
      fetch: () => {
        asked++;
        return Response.json({ error: "no such endpoint" }, { status: 404 });
      },
    });
    const telling = new Telling(paths(home).socket, async () => ({ project: "web" }));
    telling.say([job("b")]);
    for (let i = 0; i < 100 && asked === 0; i++) await Bun.sleep(5);
    await Bun.sleep(10);
    telling.say([job("c")]);
    await Bun.sleep(10);
    expect(asked).toBe(1);
    await old.stop(true);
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
  });
});
