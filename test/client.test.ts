import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, startAgent } from "../src/agent.ts";
import {
  AgentClient,
  agentEnv,
  ensureAgent,
  ForeignSocket,
  jobsText,
  lasting,
  selfCommand,
  spawnAgent,
  stopAgent,
  Unanswering,
  unansweringText,
} from "../src/client.ts";
import { paths } from "../src/paths.ts";
import { until } from "./until.ts";

const main = join(import.meta.dir, "..", "src", "main.ts");
const self = [process.execPath, main];

let dir: string;
let agents: Agent[] = [];
let pids: number[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-"));
});
afterEach(async () => {
  for (const agent of agents) await agent.stop();
  for (const pid of pids) await stop(pid);
  agents = [];
  pids = [];
  rmSync(dir, { recursive: true, force: true });
});

/** Stops an agent running in another process, and waits until that is gone: after its socket it removes other files. */
async function stop(pid: number): Promise<void> {
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  await until(() => {
    try {
      return !process.kill(pid, 0);
    } catch {
      return true;
    }
  });
}

describe("how to start this program again", () => {
  it("is Bun with its script, or the compiled binary alone", () => {
    expect(selfCommand("/repo/src/main.ts", "/bin/bun")).toEqual([
      "/bin/bun",
      "--config=/dev/null",
      "--no-env-file",
      "/repo/src/main.ts",
    ]);
    expect(selfCommand("/$bunfs/root/towerline", "/usr/local/bin/towerline")).toEqual(["/usr/local/bin/towerline"]);
    expect(selfCommand("B:/~BUN/root/towerline.exe", "C:\\towerline.exe")).toEqual(["C:\\towerline.exe"]);
    expect(selfCommand().at(-1)).toBe(Bun.main);
  });

  it("is Homebrew's lasting link to the binary, not its version's folder, which an upgrade deletes", () => {
    const keg = "/opt/homebrew/Cellar/towerline/0.1.0/bin/towerline";
    const opt = "/opt/homebrew/opt/towerline/bin/towerline";
    expect(selfCommand("/$bunfs/root/towerline", keg, (p) => p === opt)).toEqual([opt]);
    // No link (a keg that isn't linked, or not Homebrew's layout): the path it runs from.
    expect(lasting(keg, () => false)).toBe(keg);
    expect(lasting("/home/linuxbrew/.linuxbrew/Cellar/towerline/0.2.0/bin/towerline", () => true)).toBe(
      "/home/linuxbrew/.linuxbrew/opt/towerline/bin/towerline",
    );
    expect(lasting("/usr/local/bin/towerline", () => true)).toBe("/usr/local/bin/towerline");
  });

  it("finds Homebrew's link on the disk", () => {
    // A Homebrew of its own: the machine's may have Towerline installed, or not.
    const prefix = mkdtempSync(join(tmpdir(), "tl-brew-"));
    try {
      const keg = join(prefix, "Cellar", "towerline", "0.1.0", "bin", "towerline");
      expect(lasting(keg)).toBe(keg);
      mkdirSync(join(prefix, "opt", "towerline", "bin"), { recursive: true });
      writeFileSync(join(prefix, "opt", "towerline", "bin", "towerline"), "");
      expect(lasting(keg)).toBe(join(prefix, "opt", "towerline", "bin", "towerline"));
    } finally {
      rmSync(prefix, { recursive: true, force: true });
    }
  });
});

describe("an agent started on demand", () => {
  it("gets what it needs from the environment, and not the rest (a hook's secrets)", () => {
    expect(
      agentEnv("/d", { HOME: "/h", PATH: "/bin", XDG_STATE_HOME: "/s", GITHUB_TOKEN: "secret", AWS_KEY: "k" }),
    ).toEqual({
      TOWERLINE_HOME: "/d",
      HOME: "/h",
      PATH: "/bin",
      XDG_STATE_HOME: "/s",
    });
    expect(agentEnv("/d").TOWERLINE_HOME).toBe("/d");
  });
});

describe("the client", () => {
  it("hears nothing when no agent runs", async () => {
    expect(await new AgentClient(paths(dir).socket).info()).toBeUndefined();
  });

  it("won't talk to a socket that is another user's", async () => {
    agents.push(startAgent({ dir }));
    const getuid = process.getuid as () => number;
    process.getuid = () => 4242;
    try {
      await expect(new AgentClient(paths(dir).socket).info()).rejects.toThrow(ForeignSocket);
      await expect(ensureAgent(dir, { start: () => {} })).rejects.toThrow(
        "belongs to another user: it isn't your agent",
      );
    } finally {
      process.getuid = getuid;
    }
  });

  it("uses the agent that runs, without starting another", async () => {
    agents.push(startAgent({ dir }));
    let started = false;
    const info = await ensureAgent(dir, { start: () => void (started = true) });
    expect(info.pid).toBe(process.pid);
    expect(started).toBe(false);
  });

  it("starts an agent when none runs, and waits for it to answer", async () => {
    const info = await ensureAgent(dir, { start: (d) => void agents.push(startAgent({ dir: d })) });
    expect(info.pid).toBe(process.pid);
  });

  it("gives an agent it starts its time from then, however long that took", async () => {
    const start = (d: string) => {
      // As if starting it had taken all the time it had to answer.
      setSystemTime(Date.now() + 10_000);
      setTimeout(() => agents.push(startAgent({ dir: d })), 50);
    };
    try {
      expect((await ensureAgent(dir, { start, waitMs: 10_000 })).pid).toBe(process.pid);
    } finally {
      setSystemTime();
    }
  });

  it("doesn't give one that ended as it started the time of one that starts", async () => {
    const start = async () => {
      const its = await spawnAgent(dir, ["/usr/bin/true"]);
      await until(() => its.ended);
      // Past the time of an agent that is there, and far from that of this one that starts.
      setTimeout(() => setSystemTime(Date.now() + 10_000), 200);
      return its;
    };
    try {
      await expect(ensureAgent(dir, { start, waitMs: 600_000 })).rejects.toThrow(
        "the agent didn't start in time: see `",
      );
    } finally {
      setSystemTime();
    }
  });

  it("ends its wait when it is told to: for one that starts, and for one that doesn't answer", async () => {
    const stop = new AbortController();
    const start = () => stop.abort(new Error("told to stop"));
    await expect(ensureAgent(dir, { start, signal: stop.signal })).rejects.toThrow("told to stop");
    const asked = new AbortController();
    const fetch = () => {
      asked.abort(new Error("told to stop"));
      return new Promise<Response>(() => {});
    };
    const mute = Bun.serve({ unix: paths(dir).socket, ...({ idleTimeout: 0 } as object), fetch });
    try {
      // Its own time is longer than a test may take: only the signal can end it.
      await expect(ensureAgent(dir, { signal: asked.signal, waitMs: 600_000 })).rejects.toThrow("told to stop");
    } finally {
      mute.stop(true);
    }
  });

  it("says why when the program to start isn't there", async () => {
    await expect(ensureAgent(dir, { self: [join(dir, "missing")] })).rejects.toThrow(
      `couldn't start the agent (\`${join(dir, "missing")} agent\`)`,
    );
  });

  it("doesn't wait past its time on an agent that is there but doesn't answer, nor starts another", async () => {
    const mute = Bun.serve({ unix: paths(dir).socket, fetch: () => new Promise<Response>(() => {}) });
    let started = 0;
    const ask = () => ensureAgent(dir, { start: () => void started++, waitMs: 300 });
    try {
      const began = Date.now();
      await expect(ask()).rejects.toThrow(Unanswering);
      expect(Date.now() - began).toBeLessThan(2000);
      // With its pid, when that is a process that runs.
      expect(unansweringText(dir)).toBe("the agent is there but doesn't answer");
      writeFileSync(paths(dir).pid, `${process.pid}\n`);
      await expect(ask()).rejects.toThrow(
        `the agent (pid ${process.pid}) is there but doesn't answer: see \`${paths(dir).log}\``,
      );
      for (const not of ["", "0", "-1", "x", "999999999"]) {
        writeFileSync(paths(dir).pid, not);
        expect(unansweringText(dir)).toBe("the agent is there but doesn't answer");
      }
      expect(started).toBe(0);
    } finally {
      mute.stop(true);
    }
  });

  it("won't start an agent, nor open its log, in a folder others can write to", async () => {
    chmodSync(dir, 0o777);
    await expect(ensureAgent(dir, { self })).rejects.toThrow("can be written by other users");
    expect(existsSync(paths(dir).log)).toBe(false);
    chmodSync(dir, 0o700);
    symlinkSync(join(dir, "elsewhere.log"), paths(dir).log);
    await expect(ensureAgent(dir, { self })).rejects.toThrow(`\`${paths(dir).log}\` isn't a file of yours`);
    expect(existsSync(join(dir, "elsewhere.log"))).toBe(false);
  });

  it("says where to look when the agent doesn't start", async () => {
    await expect(ensureAgent(dir, { start: () => {}, waitMs: 60 })).rejects.toThrow(`see \`${paths(dir).log}\``);
  });

  it("starts a real agent on its own, in the background", async () => {
    const info = await ensureAgent(dir, { self });
    pids.push(info.pid);
    expect(info.pid).not.toBe(process.pid);
    // In a process group of its own: a Ctrl-C in the terminal that started it doesn't reach it.
    const ps = Bun.spawnSync(["ps", "-o", "pgid=", "-p", String(info.pid)]);
    expect(Number(ps.stdout.toString().trim())).toBe(info.pid);
  });

  it("still hears an upgrade's version once the folder it was started from is deleted", async () => {
    const from = join(dir, "worktree");
    mkdirSync(from);
    // As a compiled Towerline, it doesn't run from a folder that is gone.
    const program = join(dir, "program");
    writeFileSync(program, "#!/bin/sh\n/bin/pwd > /dev/null && echo 1.2.3\n", { mode: 0o755 });
    const script = join(dir, "agent.ts");
    const src = (file: string) => JSON.stringify(join(import.meta.dir, "..", "src", file));
    writeFileSync(
      script,
      `import { rmSync } from "node:fs";
         import { programVersion } from ${src("agent.ts")};
         import { cli } from ${src("cli.ts")};
         import { ensureAgent } from ${src("client.ts")};
         const ended = cli(["agent"], { out: () => {}, err: () => {} });
         await ensureAgent(${JSON.stringify(join(dir, "home"))}, { start: () => {} });
         rmSync(${JSON.stringify(from)}, { recursive: true });
         console.log(await programVersion(${JSON.stringify(program)}));
         process.kill(process.pid, "SIGTERM");
         process.exit(await ended);`,
    );
    // Towerline's folder given from there (`../home`): the same one once the agent has left that folder.
    const env = { ...process.env, TOWERLINE_HOME: join("..", "home") };
    const agent = Bun.spawn([process.execPath, script], { cwd: from, env, stdout: "pipe", stderr: "inherit" });
    expect((await new Response(agent.stdout).text()).trim()).toBe("1.2.3");
    expect(await agent.exited).toBe(0);
  });

  it("doesn't keep its caller's output open: a hook that started the agent ends", async () => {
    const script = join(dir, "hook.ts");
    writeFileSync(
      script,
      `import { ensureAgent } from ${JSON.stringify(join(import.meta.dir, "..", "src", "client.ts"))};
         const info = await ensureAgent(${JSON.stringify(dir)}, { self: ${JSON.stringify(self)} });
         console.log(info.pid);`,
    );
    const hook = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "pipe" });
    // Reads to the end of its output: this returns only when every process holding it has let go.
    const out = await new Response(hook.stdout).text();
    expect(await hook.exited).toBe(0);
    const pid = Number(out.trim());
    pids.push(pid);
    expect((await new AgentClient(paths(dir).socket).info())?.pid).toBe(pid);
  });
});

describe("asking the agent to leave", () => {
  it("waits until it has gone, not merely until it doesn't answer in time", async () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const socket = paths(dir).socket;
    let asked = false;
    // An agent that, once asked, answers no more: busy, not gone (its socket is there, its process runs).
    const busy = Bun.serve({
      unix: socket,
      fetch: async (req) => {
        if (new URL(req.url).pathname === "/v1/agent/stop") {
          asked = true;
          return Response.json({ running: 1, queued: 0 }, { status: 202 });
        }
        if (asked) await Bun.sleep(10_000);
        return Response.json({ api: 1, version: "x", pid: process.pid, startedAt: 1, slots: 1, running: 1, queued: 0 });
      },
    });
    const said: string[] = [];
    let done = false;
    const stopping = stopAgent(new AgentClient(socket), { restart: false, say: (t) => said.push(t), pollMs: 5 }).then(
      (info) => {
        done = true;
        return info;
      },
    );
    await Bun.sleep(2500);
    expect(done).toBe(false);
    // Now it has gone: its socket with it.
    busy.stop(true);
    rmSync(socket, { force: true });
    expect((await stopping)?.pid).toBe(process.pid);
    expect(said).toEqual(["waiting for the agent's 1 running job to end; new runs wait too"]);
  });

  it("doesn't take an agent that doesn't answer for none; a socket no one listens on is none", async () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const socket = paths(dir).socket;
    const silent = Bun.serve({ unix: socket, fetch: () => new Promise<Response>(() => {}) });
    const client = new AgentClient(socket);
    try {
      expect(await client.probe(50)).toBe("unknown");
      await expect(stopAgent(client, { restart: false })).rejects.toThrow(
        `the agent is there but doesn't answer: try again, or see \`${paths(dir).log}\``,
      );
    } finally {
      silent.stop(true);
    }
    // Left by an agent that ended without removing it: no one listens.
    rmSync(socket, { force: true });
    Bun.spawnSync([
      "python3",
      "-I",
      "-c",
      `import socket; s=socket.socket(socket.AF_UNIX); s.bind(${JSON.stringify(socket)})`,
    ]);
    expect(existsSync(socket)).toBe(true);
    expect(await client.probe()).toBe("absent");
    expect(await stopAgent(client, { restart: false })).toBeUndefined();
    // An answer that isn't an agent's says nothing either way.
    rmSync(socket, { force: true });
    const odd = Bun.serve({ unix: socket, fetch: () => new Response("no", { status: 500 }) });
    try {
      expect(await client.probe()).toBe("unknown");
    } finally {
      odd.stop(true);
    }
  });

  it("knows no targets for a repository when no agent answers", async () => {
    expect(await new AgentClient(paths(dir).socket).targetsFor("https://example.com/web.git")).toBeUndefined();
  });

  it("knows when surely no agent listens, and when one may", async () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const probe = (socket: string) => new AgentClient(socket).probe();
    const file = join(dir, "file");
    writeFileSync(file, "");
    for (const none of [
      join(dir, "none"),
      join(dir, "no", "folder"),
      file,
      join(file, "in"),
      join(dir, "x".repeat(200)),
    ]) {
      expect(await probe(none)).toBe("absent");
    }
    // One that can't be opened may have an agent behind it (root opens any).
    const shut = join(dir, "shut");
    const server = Bun.serve({ unix: shut, fetch: () => new Response("") });
    try {
      chmodSync(shut, 0);
      if (process.getuid?.() !== 0) expect(await probe(shut)).toBe("unknown");
    } finally {
      server.stop(true);
    }
  });

  it("says an agent's jobs in a few words", () => {
    expect(jobsText({ running: 0, queued: 0 })).toBe("jobs");
    expect(jobsText({ running: 1, queued: 0 })).toBe("1 running job");
    expect(jobsText({ running: 2, queued: 1 })).toBe("2 running and 1 waiting jobs");
    expect(jobsText({ running: 0, queued: 3 })).toBe("3 waiting jobs");
  });

  it("says what the agent answered when it refuses", async () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const odd = Bun.serve({
      unix: paths(dir).socket,
      fetch: (req) =>
        new URL(req.url).pathname === "/v1/agent"
          ? Response.json({ api: 1, version: "x", pid: 1, startedAt: 1, slots: 1, running: 0, queued: 0 })
          : Response.json({ error: "no" }, { status: 500 }),
    });
    try {
      await expect(stopAgent(new AgentClient(paths(dir).socket), { restart: true })).rejects.toThrow("no");
    } finally {
      odd.stop(true);
    }
  });
});
