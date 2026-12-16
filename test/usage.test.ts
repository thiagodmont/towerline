import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  coreTimes,
  LOAD_KEEP_MS,
  MachineLoad,
  MIN_SAMPLES,
  type Proc,
  parseProc,
  parsePs,
  psTime,
  readProcs,
  Sampler,
  treeOf,
} from "../src/usage.ts";

const proc = (pid: number, ppid: number, cpuMs = 0, rssBytes = 0): Proc => ({ pid, ppid, cpuMs, rssBytes });

describe("reading processes", () => {
  it("reads ps's times: minutes and seconds, hours, days", () => {
    expect(psTime("0:01.50")).toBe(1500);
    expect(psTime(" 12:03.25 ")).toBe(723_250);
    expect(psTime("01:02:03")).toBe(3_723_000);
    expect(psTime("2-00:00:01")).toBe(172_801_000);
    expect(psTime("now")).toBeUndefined();
  });

  it("reads ps's lines, and lets go of those that aren't a process's", () => {
    const text = ["  PID  PPID   RSS      TIME", "    1     0  2048   0:03.00", "   42     1   100   1:00.50", "x y z"];
    expect(parsePs(`${text.join("\n")}\n`)).toEqual([proc(1, 0, 3000, 2048 * 1024), proc(42, 1, 60_500, 102_400)]);
  });

  it("reads Linux's /proc, whatever the command's name holds", () => {
    const stat = "42 (a) b) S 7 42 42 0 -1 4194304 100 0 0 0 250 50 0 0 20 0 1 0";
    expect(parseProc(42, stat, "Name:\ta\nVmRSS:\t    2048 kB\nThreads:\t1\n")).toEqual(proc(42, 7, 3000, 2048 * 1024));
    // A kernel's thread holds no memory of its own.
    expect(parseProc(2, stat, "Name:\tkthreadd\n")).toEqual(proc(2, 7, 3000, 0));
    expect(parseProc(3, "3 (x) S", "")).toBeUndefined();
  });

  it("reads this machine's processes, this one among them", async () => {
    const procs = await readProcs();
    const self = procs.find((p) => p.pid === process.pid);
    expect(self?.ppid).toBe(process.ppid);
    expect(self?.rssBytes).toBeGreaterThan(0);
  });

  it("reads a /proc on Linux, skipping what isn't a process and those that ended while read", async () => {
    const root = mkdtempSync(join(tmpdir(), "tl-proc-"));
    try {
      for (const [pid, stat] of [
        ["1", "1 (init) S 0 1 1 0 -1 0 0 0 0 0 100 0 0 0 20 0 1 0"],
        ["9", "9 (sh) S 1 9 9 0 -1 0 0 0 0 0 10 20 0 0 20 0 1 0"],
      ]) {
        mkdirSync(join(root, pid as string));
        writeFileSync(join(root, pid as string, "stat"), stat as string);
        writeFileSync(join(root, pid as string, "status"), "VmRSS:\t4 kB\n");
      }
      // Ended between the folder's listing and its reading: no status.
      mkdirSync(join(root, "12"));
      writeFileSync(join(root, "12", "stat"), "12 (gone) Z 1");
      mkdirSync(join(root, "self"));
      const procs = await readProcs("linux", { proc: root });
      expect(procs.sort((a, b) => a.pid - b.pid)).toEqual([proc(1, 0, 1000, 4096), proc(9, 1, 300, 4096)]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads none where it can't: no /proc, no ps, or a ps that fails", async () => {
    expect(await readProcs("linux", { proc: "/no/such/proc" })).toEqual([]);
    expect(await readProcs("darwin", { ps: ["/no/such/ps"] })).toEqual([]);
    expect(await readProcs("darwin", { ps: ["/usr/bin/false"] })).toEqual([]);
  });

  it("stops a ps that hangs, and reads none", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tl-ps-"));
    try {
      const ps = join(dir, "ps");
      writeFileSync(ps, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
      const started = Date.now();
      expect(await readProcs("darwin", { ps: [ps], timeoutMs: 50 })).toEqual([]);
      expect(Date.now() - started).toBeLessThan(5000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("finds a process's tree: it, its children, theirs", () => {
    const procs = [proc(1, 0), proc(10, 1), proc(11, 10), proc(12, 11), proc(13, 10), proc(20, 1)];
    expect(
      treeOf(10, procs)
        .map((p) => p.pid)
        .sort(),
    ).toEqual([10, 11, 12, 13]);
    expect(treeOf(99, procs)).toEqual([]);
  });
});

/** A sampler of process 10 on a 4-core machine, whose readings and time the test gives. */
function sampler(readings: (Proc[] | Error)[]) {
  let at = 0;
  const sampler = new Sampler(10, {
    cores: 4,
    now: () => at,
    read: async () => {
      const next = readings.shift() ?? [];
      if (next instanceof Error) throw next;
      return next;
    },
  });
  return {
    sampler,
    /** Moves the time on by `ms` and takes a reading. */
    after: async (ms: number) => {
      at += ms;
      await sampler.sample();
    },
  };
}

describe("a command's sampler", () => {
  it("reads the CPU its tree gained between readings, as a share of the machine, and the most memory it held", async () => {
    const { sampler: s, after } = sampler([
      // 2 s: 2 CPU seconds, one core of four.
      [proc(10, 1, 1000, 100), proc(11, 10, 1000, 200)],
      // 2 s: 4 more; a process that ended leaves, one that started counts all its time.
      [proc(10, 1, 3000, 100), proc(12, 10, 2000, 900)],
      // 2 s: none; a process of another tree counts for nothing.
      [proc(10, 1, 3000, 100), proc(12, 10, 2000, 400), proc(50, 1, 9999, 9999)],
    ]);
    await after(2000);
    await after(2000);
    await after(2000);
    const usage = s.stop(6000);
    expect(usage.cpuP95).toBeCloseTo(0.5);
    expect(usage.peakRss).toBe(1000);
    // No whole CPU time from the system: the readings' mean.
    expect(usage.cpuAvg).toBeCloseTo(0.25);
  });

  it("takes the command's whole CPU time over its run as its average, when the system says it", async () => {
    const { sampler: s, after } = sampler([[proc(10, 1, 1000, 100)]]);
    await after(2000);
    expect(s.stop(10_000, 20_000)).toEqual({ cpuP95: null, cpuAvg: 0.5, peakRss: 100 });
  });

  it("counts a process a reading missed only for what it gained, once it is back", async () => {
    const { sampler: s, after } = sampler([
      [proc(10, 1, 0), proc(11, 10, 1000)],
      [proc(10, 1, 0)],
      [proc(10, 1, 0), proc(11, 10, 3000)],
    ]);
    for (let i = 0; i < 3; i++) await after(2000);
    const usage = s.stop(6000);
    expect(usage.cpuAvg).toBeCloseTo(3000 / 6000 / 4);
    // Its 2000 ms back are over the 4 s since it was last found: half a core, not a whole one.
    expect(usage.cpuP95).toBeCloseTo(0.5 / 4);
  });

  it("takes a process missed twice for ended: one with its pid later is new, all its time counted", async () => {
    const { sampler: s, after } = sampler([
      [proc(10, 1, 0), proc(11, 10, 5000)],
      [proc(10, 1, 0)],
      [proc(10, 1, 0)],
      [proc(10, 1, 0), proc(11, 10, 200)],
    ]);
    for (let i = 0; i < 4; i++) await after(2000);
    expect(s.stop(8000).cpuAvg).toBeCloseTo(5200 / 8000 / 4);
  });

  it("takes what the readings saw when the system says less: a process the command killed, not waited for", async () => {
    const { sampler: s, after } = sampler([
      [proc(10, 1, 0), proc(11, 10, 1000)],
      [proc(10, 1, 0), proc(11, 10, 3000)],
    ]);
    await after(2000);
    await after(2000);
    expect(s.stop(6000, 10).cpuAvg).toBeCloseTo(3000 / 6000 / 4);
  });

  it("says no more than the whole machine, though times read a moment apart may", async () => {
    const { sampler: s, after } = sampler([[proc(10, 1, 9000)], [proc(10, 1, 18_000)], [proc(10, 1, 27_000)]]);
    for (let i = 0; i < 3; i++) await after(2000);
    expect(s.stop(1000, 4500)).toEqual({ cpuP95: 1, cpuAvg: 1, peakRss: null });
  });

  it(`gives no p95 under ${MIN_SAMPLES} readings, and nothing when it read nothing`, async () => {
    // The tree isn't found, then the reading fails.
    const { sampler: s, after } = sampler([[proc(99, 1, 500, 100)], new Error("ps went away")]);
    await after(2000);
    await after(2000);
    expect(s.stop(4000)).toEqual({ cpuP95: null, cpuAvg: null, peakRss: null });
    // A reading at the very start finds the tree, but no time to share its CPU over.
    const start = sampler([[proc(10, 1, 500)]]);
    await start.after(0);
    expect(start.sampler.stop(0)).toEqual({ cpuP95: null, cpuAvg: null, peakRss: null });
  });

  it("knows a tree it found that used no CPU: an average of none, not nothing", async () => {
    const { sampler: s, after } = sampler([[proc(10, 1, 0, 100)], [proc(10, 1, 0, 100)]]);
    await after(2000);
    await after(2000);
    expect(s.stop(4000)).toEqual({ cpuP95: null, cpuAvg: 0, peakRss: 100 });
  });

  it("lets a reading be while the last one isn't done", async () => {
    let reads = 0;
    let finish!: () => void;
    const s = new Sampler(10, {
      read: () => {
        reads++;
        return new Promise<Proc[]>((resolve) => {
          finish = () => resolve([proc(10, 1, 100, 10)]);
        });
      },
    });
    const first = s.sample();
    await s.sample();
    finish();
    await first;
    expect(reads).toBe(1);
  });

  it("reads on a timer once started, until stopped", async () => {
    let reads = 0;
    const s = new Sampler(10, {
      read: async () => {
        reads++;
        return [proc(10, 1, reads * 10, 10)];
      },
    });
    s.start(5);
    const end = Date.now() + 2000;
    while (reads < 2 && Date.now() < end) await Bun.sleep(5);
    s.stop(1);
    const seen = reads;
    await Bun.sleep(30);
    expect(seen).toBeGreaterThanOrEqual(2);
    expect(reads).toBe(seen);
  });
});

describe("the machine's load", () => {
  /** A machine whose cores' times and clock the test moves on. */
  function machine() {
    const times = { busy: 0, total: 0, at: 0 };
    const load = new MachineLoad({ read: () => ({ busy: times.busy, total: times.total }), now: () => times.at });
    return {
      load,
      /** `ms` later, busy for `busy` of it. */
      later(ms: number, busy: number) {
        times.at += ms;
        times.total += ms;
        times.busy += ms * busy;
        load.sample();
      },
    };
  }

  it("says the mean of its readings over a stretch, nothing without one", () => {
    const { load, later } = machine();
    later(5000, 0.2);
    later(5000, 0.6);
    later(5000, 1);
    expect(load.mean(5000, 10_000)).toBeCloseTo(0.4);
    expect(load.mean(0, 20_000)).toBeCloseTo(0.6);
    expect(load.mean(20_001, 30_000)).toBeNull();
  });

  it("takes the reading just before a wait shorter than a reading, but not an older one", () => {
    const { load, later } = machine();
    later(5000, 0.3);
    // A wait from 7 s to 9 s: no reading in it; the one at 5 s is of the moments before.
    expect(load.mean(7000, 9000)).toBeCloseTo(0.3);
    expect(load.mean(10_001, 12_000)).toBeNull();
  });

  it("reads from when it starts, not from when it was made", () => {
    const times = { busy: 0, total: 0 };
    const load = new MachineLoad({ read: () => ({ ...times }), now: () => 1000 });
    // Busy while the agent started.
    Object.assign(times, { busy: 900, total: 1000 });
    load.start(60_000);
    load.stop();
    Object.assign(times, { busy: 1000, total: 2000 });
    load.sample();
    expect(load.mean(0, 2000)).toBeCloseTo(0.1);
  });

  it("lets a reading go when no time passed, and keeps a day of them", () => {
    const { load, later } = machine();
    later(0, 1);
    expect(load.mean(0, 0)).toBeNull();
    later(5000, 0.5);
    later(LOAD_KEEP_MS + 1, 1);
    expect(load.mean(0, 10_000)).toBeNull();
    expect(load.mean(0, 2 * LOAD_KEEP_MS)).toBe(1);
  });

  it("reads on a timer once started, until stopped", async () => {
    let reads = 0;
    const load = new MachineLoad({
      read: () => {
        reads++;
        return { busy: reads, total: reads * 2 };
      },
    });
    load.start(5);
    const end = Date.now() + 2000;
    while (reads < 3 && Date.now() < end) await Bun.sleep(5);
    load.stop();
    const seen = reads;
    await Bun.sleep(30);
    expect(reads).toBe(seen);
    expect(load.mean(0, Date.now())).toBe(0.5);
  });

  it("reads the cores' times: busy is all but idle", () => {
    const core = (user: number, idle: number) => ({
      model: "",
      speed: 0,
      times: { user, nice: 0, sys: 0, idle, irq: 0 },
    });
    expect(coreTimes(() => [core(30, 70), core(10, 90)])).toEqual({ busy: 40, total: 200 });
    expect(coreTimes().total).toBeGreaterThan(0);
  });
});
