import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { endPrograms, programsOf, saidByProc, saidByPs } from "../src/programs.ts";
import { until } from "./until.ts";

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tl programs-")));
});
afterEach(async () => {
  for (const dir of [root, `${root}/other`]) await endPrograms(dir);
  rmSync(root, { recursive: true, force: true });
});

/** A program of a folder's, as each of Towerline's own is: this one starts the system's `sleep`, and says that one's number. */
async function program(dir: string, code = ""): Promise<{ pid: number; child: number; ended: Promise<number> }> {
  const its = Bun.spawn(
    [
      ...[process.execPath, "-e"],
      `const one = Bun.spawn(["/bin/sleep", "20"], { env: {} }); console.log(one.pid); ${code}; await Bun.sleep(20_000)`,
    ],
    { env: { PATH: process.env.PATH, TOWERLINE_HOME: dir }, stdout: "pipe", stderr: "inherit" },
  );
  const { value } = await its.stdout.getReader().read();
  return { pid: its.pid, child: Number(new TextDecoder().decode(value)), ended: its.exited };
}

describe("what a system says of its programs", () => {
  it("is in files on Linux, and those of others can't be read", () => {
    const has = (pid: number, stat: string, environ?: string) => {
      mkdirSync(join(root, String(pid)));
      writeFileSync(join(root, String(pid), "stat"), stat);
      if (environ !== undefined) writeFileSync(join(root, String(pid), "environ"), environ);
    };
    has(12, "12 (a) b (c) S 1 12 12 0", "PATH=/bin\0TOWERLINE_HOME=/hé/home\0A=b\0");
    has(13, "13 (sh) S 12 13 13 0", "TOWERLINE_HOME=/hé/home/other\0XTOWERLINE_HOME=/hé/home\0");
    has(14, "14 (sh) S 1 14 14 0");
    mkdirSync(join(root, "sys"));
    // In no order: a folder's names have none.
    expect(saidByProc("TOWERLINE_HOME=/hé/home", root).toSorted((a, b) => a.pid - b.pid)).toEqual([
      { pid: 12, parent: 1, isIts: true },
      { pid: 13, parent: 12, isIts: false },
    ]);
  });

  it("is what `ps` writes on a Mac", () => {
    const lines = [
      "   12     1 towerline agent PATH=/bin TOWERLINE_HOME=/a b/home A=b",
      "  113    12 git fetch",
      "  114     1 towerline agent TOWERLINE_HOME=/a b/home/other",
      "  115     1 towerline agent TOWERLINE_HOME=/a b/home",
    ];
    expect(saidByPs("TOWERLINE_HOME=/a b/home", ["/usr/bin/printf", "%s\\n", ...lines])).toEqual([
      ...[{ pid: 12, parent: 1, isIts: true }],
      ...[{ pid: 113, parent: 12, isIts: false }],
      ...[{ pid: 114, parent: 1, isIts: false }],
      ...[{ pid: 115, parent: 1, isIts: true }],
    ]);
    expect(() => saidByPs("TOWERLINE_HOME=/a", ["/bin/sh", "-c", "exit 1"])).toThrow("doesn't say which programs run");
  });
});

describe("the programs of a folder", () => {
  it("are those that were given it, and what they started, and no other folder's", async () => {
    const [one, other] = [await program(root), await program(`${root}/other`)];
    expect(programsOf(root).toSorted()).toEqual([one.pid, one.child].toSorted());
    expect(programsOf(`${root}/other`).toSorted()).toEqual([other.pid, other.child].toSorted());
    await endPrograms(root);
    await one.ended;
    expect([programsOf(root), programsOf(`${root}/other`).length]).toEqual([[], 2]);
    await endPrograms(`${root}/other`);
    expect(programsOf(`${root}/other`)).toEqual([]);
  });

  it("are ended until none is left, though each starts another", async () => {
    // One that starts its like as long as it lives, and those the same.
    const code = "setInterval(() => Bun.spawn([process.execPath, '-e', 'await Bun.sleep(20_000)']), 30)";
    await program(root, code);
    await until("a few", () => programsOf(root).length > 4);
    await endPrograms(root);
    await Bun.sleep(100);
    expect(programsOf(root)).toEqual([]);
  });

  it("are said to stay, when they can't be ended in time", async () => {
    await program(root);
    await expect(endPrograms(root, -1)).rejects.toThrow("of its programs can't be ended (process ");
  });

  it("are none of this one's own, nor one that it descends from", async () => {
    const its = Bun.spawnSync(
      [
        ...[process.execPath, "-e"],
        `import { endPrograms, programsOf } from ${JSON.stringify(join(import.meta.dir, "..", "src", "programs.ts"))};
         await endPrograms(${JSON.stringify(root)}); console.log(JSON.stringify(programsOf(${JSON.stringify(root)})))`,
      ],
      { env: { PATH: process.env.PATH, TOWERLINE_HOME: root }, stderr: "inherit" },
    );
    expect([its.exitCode, its.stdout.toString()]).toEqual([0, "[]\n"]);
  });
});
