import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { StartRefused } from "../src/model.ts";
import { placeOf, REFUSAL_TIMES, Refusals } from "../src/refusals.ts";
import { until } from "./until.ts";

const T0 = 1_800_000_000_000;
const S = 1000;
const MIN = 60 * S;
/** Both clocks, moved by the test: the timers aren't, so what they do is told apart. */
let clock = 0;
const at = (ms: number) => {
  clock = ms;
  setSystemTime(new Date(T0 + ms));
};

describe("the targets that refuse a start", () => {
  let refusals: Refusals;
  beforeEach(() => {
    at(0);
    refusals = new Refusals(
      () => {},
      REFUSAL_TIMES,
      () => clock,
    );
  });
  afterEach(() => {
    refusals.close();
    setSystemTime();
  });
  const refuse = (target = "box", options?: ConstructorParameters<typeof StartRefused>[1], why = "full") =>
    refusals.refused(refusals.starts(target), new StartRefused(why, options));

  it("take no job for a while, longer after each refusal in a row, up to 5 minutes", () => {
    expect(refusals.any).toBe(false);
    expect(refusals.shut("box")).toBe(false);
    let now = 0;
    for (const wait of [15 * S, 30 * S, MIN, 2 * MIN, 5 * MIN, 5 * MIN]) {
      refuse();
      expect(refusals.full("box")).toEqual({ why: "full", again: T0 + now + wait });
      at(now + wait - 1);
      expect(refusals.shut("box")).toBe(true);
      now += wait;
      at(now);
      expect(refusals.shut("box")).toBe(false);
      expect(refusals.full("box")).toBeUndefined();
    }
    expect(refusals.shut("other")).toBe(false);
    // One that is taken ends it: the next refusal is a first one.
    refusals.took(refusals.starts("box"));
    expect(refusals.any).toBe(false);
    refuse();
    expect(refusals.full("box")?.again).toBe(T0 + now + 15 * S);
  });

  it("begin anew once no one asked them for a while: whether they had room meanwhile isn't known", () => {
    refuse();
    at(15 * S);
    refuse();
    expect(refusals.full("box")?.again).toBe(T0 + 45 * S);
    // Asked just after it could be, still in a row; hours later, not: neither as long as before, nor as hopeless.
    at(45 * S + MIN);
    refuse();
    expect(refusals.full("box")?.again).toBe(T0 + 45 * S + 2 * MIN);
    at(3 * 60 * MIN);
    refuse();
    expect(refusals.full("box")?.again).toBe(T0 + 3 * 60 * MIN + 15 * S);
    expect(refusals.hopeless(T0, ["box"])).toBeUndefined();
  });

  it("wait as long as their provider says, within limits", () => {
    refuse("box", { afterMs: 40 * S });
    expect(refusals.full("box")?.again).toBe(T0 + 40 * S);
    refuse("soon", { afterMs: 1 * S });
    expect(refusals.full("soon")?.again).toBe(T0 + 15 * S);
    refuse("tomorrow", { afterMs: 9 * 60 * MIN });
    expect(refusals.full("tomorrow")?.again).toBe(T0 + 15 * MIN);
    refuse("unpaid", { ends: false });
    expect(refusals.full("unpaid")?.again).toBe(T0 + 15 * MIN);
  });

  it("are asked by one job alone first, then take the others", () => {
    refuse();
    at(15 * S);
    const first = refusals.starts("box");
    expect(refusals.shut("box")).toBe(true);
    // Its end says nothing of the target's room when it failed in another way: the next is asked alone too.
    refusals.over(first);
    expect(refusals.shut("box")).toBe(false);
    const next = refusals.starts("box");
    expect(refusals.shut("box")).toBe(true);
    refusals.took(next);
    expect(refusals.shut("box")).toBe(false);
  });

  it("count several refused at once as one, and one taken from before the refusal as nothing", () => {
    const starts = [refusals.starts("box"), refusals.starts("box"), refusals.starts("box")];
    for (const start of starts.slice(0, 2)) refusals.refused(start as (typeof starts)[0], new StartRefused("full"));
    expect(refusals.full("box")?.again).toBe(T0 + 15 * S);
    // Asked before the others were refused, it took the last place.
    refusals.took(starts[2] as (typeof starts)[0]);
    expect(refusals.shut("box")).toBe(true);
    // Nor is one whose push came while the target took none a second refusal in a row.
    at(5 * S);
    refuse();
    expect(refusals.full("box")?.again).toBe(T0 + 20 * S);
  });

  it("are asked at once when a job of theirs ends, unless their provider said when", () => {
    refuse();
    at(4 * S);
    refusals.left("box");
    expect(refusals.shut("box")).toBe(false);
    // While it is asked, the time said is when that began.
    const next = refusals.starts("box");
    expect(refusals.full("box")).toEqual({ why: "full", again: T0 + 4 * S });
    refusals.over(next);
    refuse("box", { afterMs: 20 * S });
    refusals.left("box");
    expect(refusals.shut("box")).toBe(true);
    refuse("unpaid", { ends: false });
    refusals.left("unpaid");
    expect(refusals.shut("unpaid")).toBe(true);
    refusals.left("other");
    // Once it may be asked again, a job's end changes nothing: the next refusal, much later, is a first one.
    at(3 * MIN);
    refuse("late");
    at(90 * MIN);
    refusals.left("late");
    refuse("late");
    expect(refusals.full("late")?.again).toBe(T0 + 90 * MIN + 15 * S);
  });

  it("are asked at once when their provider has another key, for whichever jobs they refused", () => {
    const its = placeOf("box", "acme/web");
    refuse("box", { ends: false });
    refuse(its);
    refuse("boxes");
    refusals.forget("box");
    expect([refusals.shut("box"), refusals.shut(its), refusals.allFull("box")]).toEqual([false, false, []]);
    expect(refusals.shut("boxes")).toBe(true);
    refusals.forget("nothing");
    // One that was asked with the key before, and says no now, is a refusal as any.
    refuse("box");
    expect(refusals.full("box")?.again).toBe(T0 + 15 * S);
  });

  it("leave a job no hope once each refused for 2 hours, or for what doesn't end by itself", () => {
    expect(refusals.hopeless(T0, [])).toBeUndefined();
    refuse("box");
    expect(refusals.hopeless(T0, ["box"])).toBeUndefined();
    refuse("unpaid", { ends: false }, "no credit left");
    expect(refusals.hopeless(T0, ["unpaid"])).toBe("it couldn't start on `unpaid`: no credit left");
    // As much as a wait longer than a job's.
    refuse("tomorrow", { afterMs: 9 * 60 * MIN }, "today's starts are used up");
    expect(refusals.hopeless(T0, ["tomorrow", "unpaid"])).toBe(
      "it couldn't start on `tomorrow`: today's starts are used up; nor on `unpaid`: no credit left",
    );
    // Another may take it still: one that refuses for now, or one that doesn't.
    expect(refusals.hopeless(T0, ["unpaid", "box"])).toBeUndefined();
    expect(refusals.hopeless(T0, ["unpaid", "other"])).toBeUndefined();
    // Asked every 5 minutes at most, in a row, for 2 hours.
    let now = 15 * S;
    for (; now < REFUSAL_TIMES.giveUp; now = (refusals.full("box")?.again as number) - T0) {
      at(now);
      refuse("box");
    }
    at(now);
    // About to be asked again: it may take it.
    expect(refusals.hopeless(T0, ["box"])).toBeUndefined();
    refuse("box");
    expect(refusals.hopeless(T0, ["box"])).toBe("it couldn't start on `box`: full (it waited 120 min 0 s)");
    // One that came later has its own 2 hours.
    expect(refusals.hopeless(T0 + 6 * MIN, ["box"])).toBeUndefined();
  });

  it("aren't said to have refused for the time the machine slept", () => {
    refuse();
    clock = 15 * S;
    setSystemTime(new Date(T0 + 3 * 60 * MIN));
    refuse();
    expect(refusals.hopeless(T0, ["box"])).toBeUndefined();
  });
});

it("a target that refused says when it may be asked again", async () => {
  let woken = 0;
  const refusals = new Refusals(() => woken++, { waits: [20], most: 100, giveUp: 1000 });
  refusals.refused(refusals.starts("box"), new StartRefused("full"));
  expect(woken).toBe(0);
  await until("it to be asked again", () => woken === 1);
  expect(refusals.shut("box")).toBe(false);
  refusals.took(refusals.starts("box"));
  expect(woken).toBe(2);
});

it("a timer that comes early, by the clock a target waits by, waits for the rest", async () => {
  let [woken, now] = [0, 0];
  const refusals = new Refusals(
    () => woken++,
    { waits: [20], most: 100, giveUp: 1000 },
    () => now,
  );
  refusals.refused(refusals.starts("box"), new StartRefused("full"));
  await Bun.sleep(60);
  expect(woken).toBe(0);
  now = 20;
  await until("it to be asked again", () => woken === 1);
});
