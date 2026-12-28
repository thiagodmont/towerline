import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execWith } from "../src/exec.ts";
import { until } from "./until.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-host-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("running a program that asks a provider", () => {
  it("finds it on PATH, says what it wrote, and never lets it ask anything", async () => {
    const gh = join(dir, "gh");
    writeFileSync(gh, '#!/bin/sh\nprintf "%s %s" "$1" "$GH_PROMPT_DISABLED"\nexit 3\n');
    chmodSync(gh, 0o755);
    expect(await execWith(dir)(["gh", "pr"])).toEqual({ code: 3, out: "pr 1" });
  });

  it("has what is to be in its environment as it starts", async () => {
    const says = join(dir, "says");
    writeFileSync(says, '#!/bin/sh\nprintf "%s" "$ITS"\n');
    chmodSync(says, 0o755);
    let its = "one";
    const exec = execWith(dir, undefined, () => ({ ITS: its }));
    expect((await exec(["says"])).out).toBe("one");
    its = "two";
    expect((await exec(["says"])).out).toBe("two");
  });

  it("ends with 127 for a program that isn't there", async () => {
    expect(await execWith(dir)(["towerline-no-such-program"])).toEqual({ code: 127, out: "" });
    expect(await execWith(undefined)(["towerline-no-such-program"])).toEqual({ code: 127, out: "" });
  });

  it("doesn't wait on a child it left holding its output", async () => {
    const leaves = join(dir, "leaves");
    writeFileSync(leaves, `#!/bin/sh\n/bin/sleep 300 &\necho $! > '${join(dir, "left")}'\nexit 0\n`);
    chmodSync(leaves, 0o755);
    expect(await execWith(dir)(["leaves"])).toEqual({ code: 0, out: "" });
    // The child still runs.
    process.kill(Number(readFileSync(join(dir, "left"), "utf8")));
  });

  it("stops one that takes too long", async () => {
    const slow = join(dir, "slow");
    // `sleep` by its path: the PATH given here is the test's folder and Homebrew's, which may not have it.
    writeFileSync(slow, "#!/bin/sh\nexec /bin/sleep 300\n");
    chmodSync(slow, 0o755);
    const started = Date.now();
    const { code } = await execWith(dir, 100)(["slow"]);
    expect([0, 127]).not.toContain(code);
    expect(Date.now() - started).toBeGreaterThanOrEqual(90);
  });

  it("stops one that says more than it may, and keeps all that another says", async () => {
    const talks = join(dir, "talks");
    writeFileSync(talks, "#!/bin/sh\nif [ $# = 1 ]; then printf %1000s; exit 3; fi\nwhile :; do printf %1000s; done\n");
    chmodSync(talks, 0o755);
    const most = execWith(dir, 600_000, {}, 100_000);
    expect(await most(["talks", "little"])).toEqual({ code: 3, out: " ".repeat(1_000) });
    await expect(most(["talks"])).rejects.toThrow("`talks` said more than 0 MB: it was stopped");
  });

  it("stops one when it is told to", async () => {
    const slow = join(dir, "slow");
    writeFileSync(slow, "#!/bin/sh\nexec /bin/sleep 300\n");
    chmodSync(slow, 0o755);
    const stop = new AbortController();
    // Its own limit is longer than a test may take: only the signal can stop it.
    const running = execWith(dir, 600_000)(["slow"], undefined, stop.signal);
    setTimeout(() => stop.abort(), 50);
    expect([0, 127]).not.toContain((await running).code);
    // One told before it began.
    expect([0, 127]).not.toContain((await execWith(dir)(["slow"], undefined, AbortSignal.abort())).code);
  });

  it("makes one stop that doesn't listen", async () => {
    const [deaf, there] = [join(dir, "deaf"), join(dir, "there")];
    writeFileSync(deaf, `#!/bin/sh\ntrap '' TERM\n: > '${there}'\nwhile :; do /bin/sleep 0.1; done\n`);
    chmodSync(deaf, 0o755);
    const stop = new AbortController();
    const running = execWith(dir, 600_000)(["deaf"], undefined, stop.signal);
    await until(() => existsSync(there));
    stop.abort();
    expect([0, 127]).not.toContain((await running).code);
  });
});
