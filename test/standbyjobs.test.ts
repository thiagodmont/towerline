import { beforeEach, describe, expect, it } from "bun:test";
import {
  type Carried,
  carried,
  type JobsThere,
  parsePushedAsk,
  StandbyJobs,
  type StandbyJobsOptions,
  uncarried,
} from "../src/standbyjobs.ts";
import type { ToldStandby } from "../src/toldstandby.ts";
import { until } from "./until.ts";

describe("an answer that goes by way of the starter", () => {
  it("is the same on the other side, bytes and all, with nothing else that was said beside it", async () => {
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    const headers = { "x-log-from": "0", "x-log-next": "256", "x-log-done": "1", "set-cookie": "a=b" };
    const its = uncarried(JSON.parse(JSON.stringify(await carried(new Response(bytes, { status: 200, headers })))));
    expect([its.status, new Uint8Array(await its.arrayBuffer())]).toEqual([200, bytes]);
    expect(Object.fromEntries(its.headers)).toEqual({ "x-log-from": "0", "x-log-next": "256", "x-log-done": "1" });
    const none = uncarried(await carried(Response.json({ error: "no such job" }, { status: 404 })));
    expect([none.status, await none.json()]).toEqual([404, { error: "no such job" }]);
  });

  it("isn't believed when it is none", () => {
    const right = { status: 200, headers: {}, body: "" };
    for (const wrong of [
      ...[undefined, "x", {}, { ...right, status: "200" }, { ...right, status: 101 }, { ...right, status: 600 }],
      { ...right, body: 5 },
    ])
      expect(() => uncarried(wrong)).toThrow("it didn't say");
    const odd = { "x-log-from": "-1", "x-log-next": 5, "x-log-done": "1\r\nx: y" };
    expect([...uncarried({ ...right, headers: odd }).headers]).toEqual([]);
  });
});

it("is asked of all jobs, or of one: its log, or its end", () => {
  for (const right of [
    {},
    { commit: "x" },
    { ref: "j1" },
    { ref: "j1", what: "log", from: 5 },
    { ref: "j1", what: "cancel" },
  ])
    expect(parsePushedAsk(right)).toEqual({
      ref: undefined,
      what: undefined,
      from: undefined,
      commit: undefined,
      ...right,
    });
  for (const wrong of [{ ref: "../j1" }, { ref: 5 }, { ref: "" }, { ref: "j1", what: "rm" }, { what: "log" }])
    expect(parsePushedAsk(wrong)).toBeUndefined();
});

describe("what a router asks its standby of the jobs there", () => {
  const told = { id: "a", address: "https://x.example", machine: "m", key: "k", repositories: [] } as ToldStandby;
  const answer = (body: string): Carried => ({ status: 200, headers: {}, body: btoa(body) });
  let asked: { body: Record<string, unknown>; ms: number | undefined }[];
  let now: number;
  let jobs: JobsThere;
  let there: ToldStandby | undefined;
  let since: number;
  /** Why it can't be asked, when it can't. */
  let why: string | undefined;
  let says: (body: Record<string, unknown>) => Promise<unknown>;
  beforeEach(() => {
    asked = [];
    now = 1_000_000;
    jobs = { running: 1, waiting: 0, ended: 2 };
    there = told;
    since = 5;
    why = undefined;
    says = async () => answer(`answer ${asked.length}`);
  });
  const made = (more: Partial<StandbyJobsOptions> = {}) =>
    new StandbyJobs({
      there: () => (why !== undefined ? { why } : there === undefined ? undefined : { told: there, since, jobs }),
      name: () => "Cloudflare",
      ask: async (_, body, _signal, ms) => {
        asked.push({ body: body as Record<string, unknown>, ms });
        return says(body as Record<string, unknown>);
      },
      now: () => now,
      paceMs: 0,
      ...more,
    });
  const said = async (its: StandbyJobs, path = "", body = {}, ms = 50) => {
    const one = await its.ask(path, body, ms);
    if (one === undefined) return undefined;
    expect(one.router).toBe("Cloudflare");
    return "why" in one ? `why: ${one.why}` : one.res.text();
  };

  it("is nothing while there is none, and why when it can't say", async () => {
    const its = made();
    there = undefined;
    expect([await said(its), await said(its, "/j1"), asked.length, its.who]).toEqual([
      undefined,
      undefined,
      0,
      undefined,
    ]);
    there = told;
    expect(its.who).toBe("Cloudflare");
    says = async () => undefined;
    expect(await said(its)).toBe("why: none works now");
    says = () => Promise.reject(new Error("it answers 503: it broke"));
    // It is left alone for a while then.
    expect([await said(its), asked.length]).toEqual(["why: none works now", 1]);
    now += 15_000;
    expect([await said(its), await said(its), asked.length]).toEqual([
      ...["why: it answers 503: it broke", "why: it answers 503: it broke"],
      2,
    ]);
    // One that has the pushes and can't be asked is one all the same.
    why = "its starter doesn't answer";
    expect([its.who, await said(its), await said(its, "", { commit: "c" }), asked.length]).toEqual([
      ...["Cloudflare", "why: its starter doesn't answer", "why: its starter doesn't answer"],
      2,
    ]);
    why = undefined;
    says = async () => ({ status: "x" });
    expect(await said(its, "/j1")).toBe("why: it didn't say");
  });

  it("is said again for a while, and for as long as nothing happens there", async () => {
    const its = made();
    expect([await said(its), await said(its), asked.length]).toEqual(["answer 1", "answer 1", 1]);
    now += 14_999;
    expect(await said(its)).toBe("answer 1");
    now += 1;
    expect(await said(its)).toBe("answer 2");
    // The last has ended: asked once more, and then no more for as long as it is so.
    jobs = { running: 0, waiting: 0, ended: 3 };
    now += 15_000;
    expect(await said(its)).toBe("answer 3");
    now += 3600_000;
    expect(await said(its)).toBe("answer 3");
    // One came and went between two looks.
    jobs = { running: 0, waiting: 0, ended: 4 };
    expect(await said(its)).toBe("answer 4");
    // A starter that says nothing of its jobs may have some.
    jobs = null;
    now += 15_000;
    expect(await said(its)).toBe("answer 5");
    now += 15_000;
    expect(await said(its)).toBe("answer 6");
    // Another standby's jobs are others, also those of the next one there, though it did as many.
    there = { ...told, id: "b" };
    expect(await said(its)).toBe("answer 7");
    since = 6;
    expect(await said(its)).toBe("answer 8");
    expect(asked.map(({ body }) => body)).toEqual(Array.from({ length: 8 }, () => ({ ask: "pushed" })));
  });

  it("is said still for a minute when it can't be asked, or doesn't answer", async () => {
    const its = made();
    expect(await said(its)).toBe("answer 1");
    now += 15_000;
    says = () => Promise.reject(new Error("it broke"));
    // Asked once in a quarter of a minute, as ever.
    expect([await said(its), await said(its), asked.length]).toEqual(["answer 1", "answer 1", 2]);
    why = "its starter doesn't answer";
    now += 44_999;
    expect(await said(its)).toBe("answer 1");
    now += 1;
    expect(await said(its)).toBe("why: its starter doesn't answer");
    why = undefined;
    expect([await said(its), await said(its), asked.length]).toEqual(["why: it broke", "why: it broke", 3]);
    now += 15_000;
    says = async () => answer("again");
    expect([await said(its), await said(its)]).toEqual(["again", "again"]);
  });

  it("is asked once for all who ask meanwhile, and what it said before is told while it takes its time", async () => {
    let answers = Promise.withResolvers<Carried>();
    says = () => answers.promise;
    const its = made();
    const both = [said(its), said(its)];
    await until("it to be asked", () => asked.length === 1);
    answers.resolve(answer("first"));
    expect(await Promise.all(both)).toEqual(["first", "first"]);
    now += 15_000;
    answers = Promise.withResolvers();
    expect(await said(its)).toBe("first");
    answers.resolve(answer("second"));
    await Bun.sleep(0);
    expect([await said(its), asked.length]).toEqual(["second", 2]);
  });

  it("is waited for a little longer when nothing was said before", async () => {
    says = () => Bun.sleep(300).then(() => answer("late"));
    expect(await said(made(), "", {}, 10)).toBe("late");
    says = () => new Promise(() => {});
    const at = performance.now();
    expect(await said(made(), "", {}, 10)).toBe("why: it hasn't answered yet");
    expect(performance.now() - at).toBeWithin(3900, 4900);
  }, 20_000);

  it("is one question about a job at a time, some time apart, and beside them one about a commit", async () => {
    const began: number[] = [];
    let [running, most] = [0, 0];
    says = async () => {
      began.push(performance.now());
      most = Math.max(most, ++running);
      await Bun.sleep(20);
      running--;
      if (began.length === 2) throw new Error("it broke");
      return answer(`answer ${began.length}`);
    };
    const its = made({ paceMs: 100 });
    const all = [
      said(its, "/j1", {}, 1000),
      said(its, "/j1/log", { from: 5 }, 2000),
      // Its turn never comes.
      said(its, "/j2", {}, 50),
      said(its, "/j3", {}, 1000),
    ];
    expect(await Promise.all(all)).toEqual(["answer 1", "why: it broke", "why: it didn't answer in time", "answer 3"]);
    expect(asked.map(({ body }) => body)).toEqual([
      { ask: "pushed", ref: "j1", what: undefined },
      { ask: "pushed", ref: "j1", what: "log", from: 5 },
      { ask: "pushed", ref: "j3", what: undefined },
    ]);
    // It is told how long it has from when its turn comes.
    for (const [i, [from, to]] of [
      [900, 1000],
      [1800, 1901],
      [700, 801],
    ].entries())
      expect(asked[i]?.ms).toBeWithin(from as number, (to as number) + 1);
    expect(most).toBe(1);
    // From the start of one to the start of the next.
    for (const [i, at] of began.slice(1).entries()) expect(at - (began[i] as number)).toBeWithin(95, 125);
  });

  it("is asked of several commits one after the other, with no pause, and no log that is followed holds them up", async () => {
    let [running, most] = [0, 0];
    says = async ({ commit }) => {
      if (commit === undefined) return new Promise(() => {});
      most = Math.max(most, ++running);
      await Bun.sleep(20);
      running--;
      return answer(`of ${commit}`);
    };
    const its = made({ paceMs: 5000 });
    const log = said(its, "/j1/log", { from: 0 }, 500);
    const commits = ["a", "b", "c", "d"].map((commit) => said(its, "", { commit }, 400));
    expect(await Promise.all(commits)).toEqual(["of a", "of b", "of c", "of d"]);
    expect([most, await log]).toEqual([1, "why: it didn't answer in time"]);
  });

  it("is ended at once, whatever is asked of it meanwhile", async () => {
    says = ({ what }) => (what === "cancel" ? Promise.resolve(answer("ended")) : new Promise(() => {}));
    const its = made({ paceMs: 5000 });
    const logs = [said(its, "/j1/log", { from: 0 }), said(its, "/j2/log", { from: 0 })];
    expect(await said(its, "/j1/cancel")).toBe("ended");
    expect([await Promise.all(logs), asked.length]).toEqual([
      ["why: it didn't answer in time", "why: it didn't answer in time"],
      2,
    ]);
  });
});
