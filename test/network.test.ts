import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onNetwork, ownAddress } from "../src/address.ts";
import { type Agent, startAgent } from "../src/agent.ts";
import { keptCertificate, makeCertificate } from "../src/certificate.ts";
import { cli } from "../src/cli.ts";
import { AgentClient } from "../src/client.ts";
import { machines } from "../src/commands.ts";
import { changeConfig, readConfig } from "../src/config.ts";
import { configView, joinedText, joining } from "../src/configure.ts";
import { join as joinRouter, Link, lineOf, parseLine, readRouter } from "../src/link.ts";
import {
  type About,
  CODE_MS,
  CONNECTED_MS,
  Machines,
  type MachinesView,
  machineName,
  machinesText,
  olderOf,
  parseAbout,
} from "../src/machines.ts";
import { Network, networkText } from "../src/network.ts";
import { machinesPage } from "../src/pages.ts";
import { paths } from "../src/paths.ts";
import { realSystem, type System } from "../src/system.ts";
import { VERSION } from "../src/version.ts";

const about: About = { version: "1.0.0", system: "linux", arch: "arm64", slots: 1, used: 0, running: [] };
const sample = JSON.parse(
  readFileSync(join(import.meta.dir, "..", "docs", "samples", "machines.json"), "utf8"),
) as MachinesView;

let root: string;
let agents: Agent[];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tl-net-"));
  agents = [];
});
afterEach(async () => {
  await Promise.all(agents.map((agent) => agent.stop()));
  rmSync(root, { recursive: true, force: true });
});

const home = (name: string) => join(root, name);
/** An agent of a machine called `name`, which asks and tries again quickly. */
function machine(name: string, address?: () => Promise<string | undefined>): Agent {
  // With no cloud target, as its environment says: its settings never ask for a restart over them.
  const targets = { targets: [], targetsFrom: "TOWERLINE_TARGETS" };
  const agent = startAgent({
    dir: home(name),
    ...targets,
    network: { name, ...(address === undefined ? {} : { address }), holdMs: 100, retryMs: 10, listenAgainMs: 20 },
  });
  agents.push(agent);
  return agent;
}
/** The system of a machine called `name`, with no terminal, wherever these tests run. */
const system = (name: string, over: Partial<System> = {}): System => ({
  ...realSystem(),
  env: { TOWERLINE_HOME: home(name), TOWERLINE_TARGETS: "" },
  terminal: () => false,
  ...over,
});
async function towerline(name: string, ...args: string[]) {
  const said = { out: "", err: "" };
  const sys = system(name);
  const code = await cli(args, { out: (t) => (said.out += t), err: (t) => (said.err += t) }, sys);
  return { code, ...said };
}
const list = async (name: string) => JSON.parse((await towerline(name, "machines", "--json")).out) as MachinesView;
async function until<T>(what: string, ask: () => Promise<T | undefined | false> | T | undefined | false): Promise<T> {
  for (let i = 0; i < 400; i++) {
    const said = await ask();
    if (said) return said;
    await Bun.sleep(10);
  }
  throw new Error(`never: ${what}`);
}
/** A port nothing listens on. */
async function freePort(): Promise<number> {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = server.port as number;
  await server.stop(true);
  return port;
}
/** A router called `mac`, and the line it gives a machine called `phone`. */
async function router(): Promise<{ address: string; line: string }> {
  machine("mac");
  const address = `127.0.0.1:${await freePort()}`;
  expect((await towerline("mac", "config", "set", "listen", address)).code).toBe(0);
  return { address, line: await added("phone") };
}
async function added(name: string): Promise<string> {
  const { code, out } = await towerline("mac", "machines", "add", name);
  expect(code).toBe(0);
  return (/^towerline config set router '(.+)'\n$/.exec(out) as RegExpExecArray)[1] as string;
}

describe("the router's certificate", () => {
  it("is made once, kept for its user alone, and read again as it was", () => {
    const path = join(root, "certificate.pem");
    const made = keptCertificate(path);
    expect(new X509Certificate(made.cert).fingerprint256.replaceAll(":", "").toLowerCase()).toBe(made.fingerprint);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(keptCertificate(path)).toEqual(made);
    expect(makeCertificate().fingerprint).not.toBe(made.fingerprint);
  });

  it("is never made again over one that can't be read: the runners trust that one", () => {
    const path = join(root, "certificate.pem");
    const [one, other] = [makeCertificate(), makeCertificate()];
    for (const text of ["not one", one.cert + other.key]) {
      writeFileSync(path, text);
      expect(() => keptCertificate(path)).toThrow("isn't this machine's certificate any more: remove it");
      expect(readFileSync(path, "utf8")).toBe(text);
    }
    expect(() => keptCertificate(root)).toThrow();
  });
});

describe("the machines a router knows", () => {
  it("join with a code that works once, for 15 minutes, for a key kept only as a hash", () => {
    const file = join(root, "machines.json");
    let now = 1_000_000;
    const machines = new Machines(file, () => now);
    const { code, until: end } = machines.code("phone");
    expect(code).toMatch(/^[0-9a-f]{32}$/);
    expect(end).toBe(now + CODE_MS);
    expect(machines.join("0".repeat(32), about)).toBeUndefined();
    const joined = machines.join(code, about);
    expect(joined?.name).toBe("phone");
    expect(machines.join(code, about)).toBeUndefined();
    const key = joined?.key as string;
    expect(machines.of(key)).toBe("phone");
    expect(machines.of("0".repeat(64))).toBeUndefined();
    expect(readFileSync(file, "utf8")).not.toContain(key);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // Joined, which a command does: not connected before its agent asks.
    expect(machines.views()).toMatchObject([{ connected: false, seenAt: now }]);
    // Another agent on the same folder knows it too, but not that it is connected.
    const again = new Machines(file, () => now);
    expect(again.of(key)).toBe("phone");
    expect(again.views()[0]).toMatchObject({ connected: false, seenAt: now, system: "linux", used: null });
    // A code too old, or replaced by a later one for the same name.
    const late = machines.code("old").code;
    now += CODE_MS + 1;
    expect(machines.join(late, about)).toBeUndefined();
    const first = machines.code("old").code;
    expect(machines.join(machines.code("OLD").code, about)?.name).toBe("OLD");
    expect(machines.join(first, about)).toBeUndefined();
    expect(() => machines.code("Phone")).toThrow("there is a machine called `Phone` already");
    expect(() => machines.code("a b")).toThrow("1 to 32 letters, digits and `-`");
    // Removed, its key opens nothing, and a code waiting for that name neither.
    const waiting = machines.code("laptop").code;
    expect([machines.remove("PHONE"), machines.remove("phone"), machines.remove("laptop")]).toEqual([
      true,
      false,
      false,
    ]);
    expect(machines.of(key)).toBeUndefined();
    expect(machines.join(waiting, about)).toBeUndefined();
    expect(new Machines(file).views().map((m) => m.name)).toEqual(["OLD"]);
  });

  it("are connected for a minute after they were heard, and say what they run only then", () => {
    let now = 5_000_000;
    const machines = new Machines(join(root, "machines.json"), () => now);
    machines.join(machines.code("phone").code, about);
    const running = [{ project: "web", name: "e2e" }];
    machines.heard("phone", { ...about, used: 1, running });
    machines.heard("nobody", about);
    expect(machines.views()).toMatchObject([{ name: "phone", connected: true, used: 1, running }]);
    now += CONNECTED_MS + 1;
    expect(machines.views()).toMatchObject([
      { connected: false, seenAt: 5_000_000, slots: 1, used: null, running: [] },
    ]);
  });

  it("aren't forgotten over a file that can't be read, nor kept in one that can't be written", () => {
    const file = join(root, "machines.json");
    writeFileSync(file, "{}");
    expect(() => new Machines(file)).toThrow("isn't the list of machines it was");
    expect(readFileSync(file, "utf8")).toBe("{}");
    expect(() => new Machines(root)).toThrow();
    const machines = new Machines(join(root, "kept.json"));
    const { key } = machines.join(machines.code("phone").code, about) as { key: string };
    const { code } = machines.code("laptop");
    rmSync(root, { recursive: true });
    expect(() => machines.join(code, about)).toThrow();
    expect(() => machines.remove("phone")).toThrow();
    expect(() => machines.heard("phone", { ...about, slots: 4 })).toThrow();
    expect(machines.of(key)).toBe("phone");
    expect(machines.views()).toMatchObject([{ name: "phone", slots: 1 }]);
  });

  it("say what they are in words a terminal can show", () => {
    expect(parseAbout(about)).toEqual(about);
    const wrong: unknown[] = [
      null,
      [],
      {},
      { ...about, version: "\u001b[2J" },
      { ...about, slots: -1 },
      { ...about, used: "1" },
      { ...about, running: {} },
      { ...about, running: [null] },
      { ...about, running: [{ project: "a" }] },
    ];
    for (const value of wrong) expect(typeof parseAbout(value)).toBe("string");
    // A job's name is its user's: over several lines, long, or among many, the machine is heard all the same.
    const job = { project: "", name: `sh -c 'a\nb\u001b[2J'${"x".repeat(900)}` };
    const heard = (parseAbout({ ...about, running: Array(21).fill(job) }) as About).running;
    expect(heard).toHaveLength(20);
    expect(heard[0]?.name).toStartWith("sh -c 'a?b?[2J'xxx");
    expect(heard[0]?.name).toHaveLength(200);
  });

  it("are named after their host", () => {
    expect(machineName("Anas-MacBook.local")).toBe("Anas-MacBook");
    expect(machineName("my_box!.lan")).toBe("my-box-");
    expect(machineName("...")).toBe("this-machine");
  });
});

describe("the list of machines", () => {
  const now = 1_800_000_000_000;
  it("says each one's role, what it runs, and what keeps it from a job", () => {
    expect(machinesText(sample, now)).toBe(
      [
        "NAME        ROLE               SYSTEM       VERSION  SLOTS   NOW",
        "mac (here)  router and runner  macos arm64  0.18.0   1 of 2  web › e2e",
        "old-mac     runner, may push   macos x64    0.18.0   2       not connected, last seen 3 h ago",
        "phone       runner             linux arm64  0.17.0   0 of 1  idle; gets no job: upgrade it to 0.18.0",
        "",
      ].join("\n"),
    );
    const [mac, , phone] = sample.machines as [MachinesView["machines"][0], unknown, MachinesView["machines"][0]];
    const running = [mac, mac].flatMap((m) => m.running);
    const others = machinesText(
      {
        schema: 1,
        machines: [
          { ...mac, role: { router: true, runner: false }, running, version: "0.18.0" },
          { ...phone, version: "0.18.1-rc" },
          { ...phone, name: "new", connected: false, seenAt: null, system: null, version: null, slots: null },
        ],
      },
      now,
    );
    expect(others).toContain("router  macos arm64");
    expect(others).toContain("web › e2e and 1 more\n");
    expect(others).toContain("gets no job: upgrade the router to 0.18.1-rc\n");
    expect(others).toMatch(/new +runner +- +- +- +not connected\n/);
  });

  it("is a page of the dashboard too, with nothing of a name taken as HTML", () => {
    const text = machinesPage(sample, now).text;
    expect(text).toContain(
      '<b>mac</b> <span class="sub">this machine</span></td><td>router and runner</td><td>macOS arm64',
    );
    expect(text).toContain("idle; gets no job: upgrade it to 0.18.0");
    expect(text).toContain("towerline machines add phone");
    const [mac, , phone] = sample.machines as MachinesView["machines"];
    const runner = machinesPage(
      {
        schema: 1,
        machines: [
          { ...mac, here: false },
          { ...phone, here: true, name: "<b>", system: "plan9" },
        ] as never,
      },
      now,
    ).text;
    expect(runner).toContain("&lt;b&gt;");
    expect(runner).toContain("plan9 arm64");
    expect(runner).toContain("A runner knows its router and itself.");
    const unknown = { ...phone, connected: false, system: null, version: null, slots: null, used: null } as never;
    expect(machinesPage({ schema: 1, machines: [unknown] }, now).text).toContain("<td>-</td><td>-</td><td>-</td>");
  });
});

describe("the line that joins a machine", () => {
  it("has the router's address, its certificate's fingerprint and the code", () => {
    const [print, code] = ["a".repeat(64), "b".repeat(32)];
    const line = lineOf("https://[::1]:7433", print, code);
    expect(parseLine(` ${line}\n`)).toEqual({
      address: "https://[::1]:7433",
      host: "::1",
      port: 7433,
      fingerprint: print,
      code,
    });
    const no = ["https://mac:7433", line.replace("https", "http"), lineOf("https://mac:0", print, code), `${line}0`];
    for (const wrong of no) expect(parseLine(wrong)).toBeUndefined();
  });

  it("is refused, with nothing sent, by a machine that isn't the router that made it", async () => {
    const other = makeCertificate();
    let heard = 0;
    let answer = Response.json({});
    const impostor = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: other.cert, key: other.key },
      fetch: () => {
        heard++;
        return answer;
      },
    });
    const at = `https://127.0.0.1:${impostor.port}`;
    const line = (print: string) => lineOf(at, print, "b".repeat(32));
    try {
      await expect(joinRouter(line(makeCertificate().fingerprint), about)).rejects.toThrow(
        "isn't the router that made this line (its certificate is another): nothing was sent to it",
      );
      expect(heard).toBe(0);
      // The right one, whose answer isn't a router's.
      await expect(joinRouter(line(other.fingerprint), about)).rejects.toThrow("are both the same version?");
      answer = new Response("<html>", { status: 502 });
      await expect(joinRouter(line(other.fingerprint), about)).rejects.toThrow("the router refused: 502");
    } finally {
      await impostor.stop(true);
    }
    await expect(joinRouter(line(other.fingerprint), about)).rejects.toThrow(
      `can't reach the router at ${at}: nothing listens there`,
    );
    await expect(joinRouter("https://mac:7433", about)).rejects.toThrow("isn't the line");
    const mute = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const silent = lineOf(`https://127.0.0.1:${mute.port}`, other.fingerprint, "b".repeat(32));
    await expect(joinRouter(silent, about, 100)).rejects.toThrow("no answer");
    mute.stop(true);
  });
});

describe("a runner whose environment turns certificates' checks off", () => {
  it("still sends its key to its router alone", async () => {
    const [own, other] = [makeCertificate(), makeCertificate()];
    let heard = 0;
    const impostor = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: other.cert, key: other.key },
      fetch: () => {
        heard++;
        return Response.json({});
      },
    });
    const script = join(root, "runner.ts");
    const kept = { address: `https://127.0.0.1:${impostor.port}`, name: "phone", cert: own.cert, key: "c".repeat(64) };
    writeFileSync(
      script,
      `import { Link } from ${JSON.stringify(join(import.meta.dir, "..", "src", "link.ts"))};
       const said = Promise.withResolvers();
       const link = new Link({ router: ${JSON.stringify(kept)}, about: () => (${JSON.stringify(about)}), say: said.resolve, work: { ask: () => ({ free: 1, jobs: [] }), take() {} } });
       console.log(await said.promise);
       await link.stop();`,
    );
    const env = { ...process.env, NODE_TLS_REJECT_UNAUTHORIZED: "0" };
    const runner = Bun.spawn([process.execPath, script], { env, stdout: "pipe", stderr: "ignore" });
    try {
      expect(await new Response(runner.stdout).text()).toStartWith("not connected to the router at https://127.0.0.1");
      expect(heard).toBe(0);
    } finally {
      runner.kill();
      await impostor.stop(true);
    }
  });
});

describe("two machines", () => {
  it("connect: each lists both, with which is the router, and the runner's key is in a file of its own", async () => {
    const { address, line } = await router();
    machine("other");
    const set = await towerline("other", "config", "set", "router", line);
    expect({ code: set.code, err: set.err }).toEqual({ code: 0, err: "" });
    expect(set.out).toStartWith("joined mac as phone: it takes 1 job at a time\n");
    expect((await towerline("other", "config")).out).toContain(`router: https://${address}\n`);
    const p = paths(home("other"));
    const key = readRouter(p.router)?.key as string;
    expect(statSync(p.router).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(p.config, "utf8"))).toEqual({ router: `https://${address}` });
    const seen = await until("the runner to connect", async () => {
      const { machines } = await list("other");
      return machines[0]?.connected && machines;
    });
    // As the router named it, not as its host does.
    const both = [
      { name: "mac", role: { router: true, runner: true }, version: VERSION, slots: 1, used: 0 },
      { name: "phone", role: { router: false, runner: true }, version: VERSION, slots: 1, used: 0 },
    ];
    expect(seen).toMatchObject([both[0], { ...both[1], here: true }] as never);
    const theirs = await list("mac");
    expect(theirs.machines).toMatchObject([
      { ...both[0], here: true },
      { ...both[1], here: false, connected: true },
    ] as never);
    expect((await towerline("mac", "machines")).out).toMatch(
      /^NAME .*\nmac \(here\) +router and runner .* idle\nphone +runner /,
    );
    // What it runs of its own is seen there, for as long as it runs.
    const done = join(root, "done");
    const wait = ["sh", "-c", `until [ -e '${done}' ]; do sleep 0.02; done`];
    const ran = towerline("other", "run", "--project", "web", "--name", "e2e\nall", "--", ...wait);
    const phone = async () => (await list("mac")).machines[1];
    await until("its job to be seen", async () => (await phone())?.used === 1);
    expect((await phone())?.running).toEqual([{ project: "web", name: "e2e?all" }]);
    writeFileSync(done, "");
    expect((await ran).code).toBe(0);
    await until("its job to be over", async () => (await phone())?.running.length === 0);
    // Each has what docs/samples shows: scripts read it.
    for (const m of (await list("mac")).machines)
      expect(Object.keys(m)).toEqual(Object.keys(sample.machines[0] as object));
    // Nothing anyone is shown has the key.
    for (const name of ["mac", "other"]) {
      for (const args of [
        ["machines", "--json"],
        ["config", "--json"],
        ["agent", "status", "--json"],
      ]) {
        expect((await towerline(name, ...args)).out).not.toContain(key);
      }
    }
    expect((await towerline("mac", "agent", "status")).out).toContain(`listening on ${address} for other machines\n`);
    const status = (await towerline("other", "agent", "status")).out;
    expect(status).toContain("role: runner: it runs jobs for its router, and those asked for here\n");
    expect(status).toContain(`connected to the router mac, at https://${address}\n`);
    // The line worked once.
    machine("third");
    const twice = await towerline("third", "config", "set", "router", line);
    expect(twice.code).toBe(1);
    expect(twice.err).toContain("it works once, for 15 minutes");
    expect(existsSync(paths(home("third")).config)).toBe(false);
    // What can't go with a router is refused, with nothing changed.
    expect((await towerline("other", "config", "set", "slots", "0")).err).toContain("needs a slot");
    expect((await towerline("other", "config", "set", "listen", "127.0.0.1")).err).toContain("don't go together");
    expect((await towerline("other", "machines", "add", "x")).err).toContain(`runs jobs for https://${address}`);
    // Removed there, it is told so; unset here, it routes its own queue again and keeps no key.
    expect((await towerline("mac", "machines", "remove", "phone")).err).toContain("phone may connect no more");
    await until("the runner to hear it was removed", async () =>
      (await towerline("other", "agent", "status")).out.includes("it doesn't know this machine any more"),
    );
    expect((await list("mac")).machines).toHaveLength(1);
    expect((await towerline("other", "config", "unset", "router")).out).toStartWith("role: router and runner");
    expect(existsSync(p.router)).toBe(false);
    expect((await list("other")).machines).toMatchObject([{ name: "other", here: true }]);
  });

  it("connect again by themselves after either starts again", async () => {
    const { line } = await router();
    // With no agent, the command joins and the next agent connects.
    const set = await towerline("other", "config", "set", "router", line);
    expect(set.out).toStartWith(
      "joined mac as phone: it takes 1 job at a time\nNext:\n  `towerline agent install` keeps it",
    );
    expect(set.out).toContain("`towerline agent`, left open");
    const other = machine("other");
    const phone = async () => (await list("mac")).machines.find((m) => m.name === "phone");
    await until("the runner to connect", async () => (await phone())?.connected);
    const [mac] = agents as [Agent, Agent];
    await mac.stop();
    await until("the runner to notice", async () =>
      (await towerline("other", "agent", "status")).out.includes("not connected to the router"),
    );
    expect((await list("other")).machines[0]).toMatchObject({ name: "mac", connected: false });
    agents = [other];
    machine("mac");
    await until("the runner to connect again", async () => (await list("other")).machines[0]?.connected);
    expect((await phone())?.connected).toBe(true);
  });
});

describe("a runner that leaves its router", () => {
  it("is busy, and isn't stopped, until what it ran for it has ended there", async () => {
    const p = paths(join(root, "runner"));
    mkdirSync(p.dir, { recursive: true });
    const address = "https://127.0.0.1:1";
    writeFileSync(p.router, JSON.stringify({ address, name: "mac", cert: "c", key: "k" }));
    const told = Promise.withResolvers<void>();
    const network = new Network({
      paths: p,
      name: "phone",
      about: () => about,
      say: () => {},
      work: { next: async () => undefined, report: () => ({}) as never, bundle: () => undefined, removed: () => {} },
      free: () => 1,
      push: () => false,
      worker: () => ({ jobs: [], weight: 0, weightOver: 0, take: () => {}, stop: () => told.promise }),
    });
    await network.follow({ router: address });
    expect(network.busy).toBe(false);
    const left = network.follow({});
    expect(network.busy).toBe(true);
    const stopped = network.stop().then(() => "stopped");
    expect(await Promise.race([stopped, Bun.sleep(50).then(() => "waits")])).toBe("waits");
    told.resolve();
    expect(await stopped).toBe("stopped");
    await left;
    expect(network.busy).toBe(false);
  });
});

describe("a router's address", () => {
  it("isn't needed for the rest: one taken is said, and tried again", async () => {
    const taken = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    machine("mac");
    const address = `127.0.0.1:${taken.port}`;
    expect((await towerline("mac", "config", "set", "listen", address)).code).toBe(0);
    const status = async () => (await towerline("mac", "agent", "status")).out;
    expect(await status()).toContain(`can't listen on ${address} now: `);
    expect((await towerline("mac", "machines", "add", "phone")).err).toContain(`can't listen on ${address} now`);
    await taken.stop(true);
    await until("it to listen", async () => (await status()).includes(`listening on ${address}`));
    // Nowhere again: a runner finds no one there.
    expect((await towerline("mac", "config", "unset", "listen")).out).toContain("listen: none (the default)\n");
    await expect(fetch(`https://${address}/runner/v1/next`)).rejects.toThrow();
  });

  it("serves runners only, with a key, over TLS", async () => {
    const { address, line } = await router();
    const { key, cert } = await joinRouter(line, about);
    const ask = (path: string, body?: unknown, given: string | null = key, method = "POST") =>
      fetch(`https://${address}${path}`, {
        method,
        headers: given === null ? {} : { authorization: `Bearer ${given}` },
        ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
        tls: { ca: cert, checkServerIdentity: () => undefined },
      });
    const status = async (...args: Parameters<typeof ask>) => (await ask(...args)).status;
    // None of the agent's own paths, whatever the key.
    for (const path of ["/v1/agent", "/v1/jobs", "/v1/history?since=0", "/v1/config", "/v1/machines", "/"]) {
      expect(await status(path, {})).toBe(404);
    }
    expect(await status("/runner/v1/next", undefined, key, "GET")).toBe(405);
    expect(await status("/runner/v1/next", { about }, null)).toBe(401);
    expect(await status("/runner/v1/next", { about }, "0".repeat(64))).toBe(401);
    expect(await status("/runner/v1/next", "{")).toBe(400);
    expect(await status("/runner/v1/next", { about: {} })).toBe(400);
    expect(await status("/runner/v1/join", {}, null)).toBe(401);
    expect(await status("/runner/v1/join", { code: "0".repeat(32), about: {} }, null)).toBe(400);
    expect(await status("/runner/v1/next", { about, free: 1, jobs: [], wait: false })).toBe(200);
    expect(await status("/runner/v1/next", { about, wait: false })).toBe(400);
    await expect(fetch(`http://${address}/runner/v1/next`)).rejects.toThrow();
    // Removed while its ask waits: it isn't answered as one of the machines.
    const waiting = ask("/runner/v1/next", { about, free: 1, jobs: [] });
    await Bun.sleep(20);
    await towerline("mac", "machines", "remove", "phone");
    expect((await waiting).status).toBe(401);
  });

  it("hears nothing of a machine removed while what it says comes", async () => {
    const { address, line } = await router();
    const { key, cert } = await joinRouter(line, about);
    const removed = Promise.withResolvers<void>();
    const body = new ReadableStream({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode('{"at": 0, '));
        await removed.promise;
        controller.enqueue(new TextEncoder().encode('"log": ""}'));
        controller.close();
      },
    });
    const said = fetch(`https://${address}/runner/v1/jobs/j1/report`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
      body,
      tls: { ca: cert, checkServerIdentity: () => undefined },
    });
    await Bun.sleep(50);
    await towerline("mac", "machines", "remove", "phone");
    // Its name is another machine's now.
    await joinRouter(await added("phone"), about);
    removed.resolve();
    expect((await said).status).toBe(401);
  });

  it("says it failed, and no more, when it can't keep a machine", async () => {
    const { line } = await router();
    rmSync(home("mac"), { recursive: true });
    await expect(joinRouter(line, about)).rejects.toThrow(/^the router refused: the router failed$/);
  });

  it("is said in the settings only as one that can be followed", () => {
    const p = paths(root);
    const set = (change: unknown) => changeConfig(p, change);
    expect(set({ listen: "192.168.1.10" }).config.listen).toBe("192.168.1.10:7433");
    expect(set({ listen: "[::1]:80" }).config.listen).toBe("[::1]:80");
    for (const listen of ["", "a b:1", "mac:99999", 7433]) expect(() => set({ listen })).toThrow("`listen` is this");
    for (const router of ["http://mac:1", "https://mac", "https://mac:0"]) {
      expect(() => set({ router })).toThrow("`router` is the router's address");
    }
    expect(() => set({ router: "https://mac:1", slots: 0 })).toThrow("needs a slot");
    writeFileSync(p.config, '{"router": "https://mac:1", "listen": "mac:1"}');
    expect(() => readConfig(p)).toThrow("don't go together");
  });

  it("is joined only for a change that can be made, with the whole line", async () => {
    const p = paths(root);
    const never = () => Promise.reject(new Error("the line was used"));
    const line = lineOf("https://mac:7433", "a".repeat(64), "b".repeat(32));
    await expect(joining(p, { router: "https://mac:7433" }, about, undefined, never)).rejects.toThrow(
      "takes the whole line",
    );
    await expect(joining(p, { router: line, slots: 0 }, about, undefined, never)).rejects.toThrow("needs a slot");
    const other = { slots: 2 };
    expect((await joining(p, other, about, undefined, never)).change).toBe(other);
  });

  it("isn't joined when a waiting job keeps the change from being made: the line is still good", async () => {
    const { line } = await router();
    const { queue } = machine("other");
    const slots = (n: string) => towerline("other", "config", "set", "slots", n);
    await slots("2");
    for (const name of ["runs", "waits"]) {
      queue.submit({ project: "p", name, command: ["true"], weight: 2, targets: ["local"] }, () => {});
    }
    const change = { router: line, slots: 1 };
    const res = await new AgentClient(paths(home("other")).socket).request("POST", "/v1/config", change);
    expect(res.status).toBe(409);
    expect((await list("mac")).machines).toHaveLength(1);
    expect((await towerline("other", "config", "set", "router", line)).code).toBe(0);
  });

  it("is this machine's on a network when it listens on all of them", async () => {
    let address: string | undefined = "192.168.1.10";
    machine("mac", async () => address);
    const port = await freePort();
    await towerline("mac", "config", "set", "listen", `0.0.0.0:${port}`);
    expect(await added("phone")).toStartWith(`https://192.168.1.10:${port}/#`);
    expect((await towerline("mac", "machines", "add", "MAC")).err).toContain("is this machine's own name");
    // On no network, there is no line another machine could use.
    address = undefined;
    const none = await towerline("mac", "machines", "add", "other");
    expect({ code: none.code, out: none.out }).toEqual({ code: 1, out: "" });
    expect(none.err).toContain("couldn't find this machine's address");
  });

  it("is said to have no key when the file was written by hand", async () => {
    machine("mac");
    const p = paths(home("other"));
    await towerline("other", "config", "set", "slots", "1");
    writeFileSync(p.config, '{"router": "https://mac:7433"}');
    machine("other");
    expect((await towerline("other", "agent", "status")).out).toContain("this machine has no key for it: join it");
    expect((await list("other")).machines).toMatchObject([
      { name: "https://mac:7433", connected: false },
      { here: true },
    ]);
    expect(networkText({})).toEqual([]);
  });
});

describe("this machine's address", () => {
  it("is the one the system sends from, never this machine's to itself, and none when it is on no network", async () => {
    const own = await ownAddress();
    expect(own === undefined || /^[0-9.]+$/.test(own)).toBe(true);
    expect(await ownAddress("127.0.0.1", {})).toBeUndefined();
    // An address of another kind, which this socket can't send to.
    expect(await ownAddress("::1", {})).toBeUndefined();
  });

  it("is a card's, not that of a VPN that takes all traffic, and is found on a network with no way out", () => {
    const at = (address: string, internal = false) => [{ address, internal, family: "IPv4" }] as never;
    const lan = { lo0: at("127.0.0.1", true), bridge100: at("192.168.64.1"), en0: at("192.168.1.10") };
    const vpn = { ...lan, utun3: at("10.8.0.2") };
    expect(onNetwork("192.168.1.10", vpn)).toBe("192.168.1.10");
    expect(onNetwork("10.8.0.2", vpn)).toBe("192.168.1.10");
    expect(onNetwork(undefined, lan)).toBe("192.168.1.10");
    // The only one there is, whatever it is; and one a card gave itself, with no network, is none.
    expect(onNetwork("10.8.0.2", { utun3: at("10.8.0.2"), en0: at("169.254.7.7"), en1: undefined })).toBe("10.8.0.2");
    expect(onNetwork(undefined, { en0: at("169.254.7.7") })).toBeUndefined();
    // Any other the system sends from is right, whatever its interface is called.
    expect(onNetwork("192.168.1.20", { ...lan, br0: at("192.168.1.20") })).toBe("192.168.1.20");
  });

  it("is found by `config set listen`, which keeps the port and says what is next", async () => {
    const said = { out: "", err: "" };
    const listen = (name: string, address: string | undefined, ...args: string[]) => {
      Object.assign(said, { out: "", err: "" });
      const io = { out: (t: string) => (said.out += t), err: (t: string) => (said.err += t) };
      return cli(["config", "set", "listen", ...args], io, system(name, { address: async () => address }));
    };
    const next = "Next: `towerline machines add <name>`, which says what to do on the other machine\n";
    // With no agent, it is for the next one.
    expect(await listen("mac", "192.168.1.10")).toBe(0);
    expect(said.out).toBe(
      `will listen on 192.168.1.10:7433 (found by itself) for your other machines, once the agent runs\n${next}`,
    );
    const port = await freePort();
    expect(await listen("mac", undefined, `127.0.0.1:${port}`)).toBe(0);
    machine("mac");
    expect(await listen("mac", "127.0.0.1")).toBe(0);
    expect(said.out).toBe(`listening on 127.0.0.1:${port} (found by itself) for your other machines\n${next}`);
    // Found on no network, nothing changes.
    expect(await listen("mac", undefined)).toBe(1);
    expect(said.err).toContain("couldn't find this machine's address: is it on a network?");
    expect(readConfig(paths(home("mac"))).listen).toBe(`127.0.0.1:${port}`);
    expect(await listen("mac", "127.0.0.1", "--json")).toBe(0);
    expect(JSON.parse(said.out)).toMatchObject({ schema: 1, listen: { value: `127.0.0.1:${port}` } });
    // One that moved says who must join again, and one this machine doesn't have says that, not that its port is in use.
    expect(await listen("mac", undefined, `127.0.0.1:${await freePort()}`)).toBe(0);
    expect(said.out).toEndWith(next);
    const line = await added("phone");
    expect((await towerline("other", "config", "set", "router", line)).code).toBe(0);
    expect(await listen("mac", undefined, "192.0.2.7:7433")).toBe(0);
    expect(said.out).toStartWith("can't listen on 192.0.2.7:7433 now, and tries again: this machine doesn't have that");
    expect(said.out).toMatch(/\nJoined at 127\.0\.0\.1:[0-9]+, to join again: phone \(for each: /);
    expect((await towerline("mac", "machines", "add", "third")).err).toContain(
      "can't listen on 192.0.2.7:7433 now: this machine doesn't have that address now (`towerline config set listen`",
    );
  });
});

describe("the dashboard", () => {
  it("has the machines, and sets where this one listens, from the agent that knows them", async () => {
    machine("mac");
    const { url } = /^(?<url>http:\S+)\n$/.exec((await towerline("mac", "dashboard", "--no-open")).out)?.groups as {
      url: string;
    };
    const [at, key] = url.split("/#key=") as [string, string];
    const headers = { authorization: `Bearer ${key}`, origin: at };
    expect(await (await fetch(`${at}/api/machines`, { headers })).text()).toContain("<b>mac</b>");
    const listen = `127.0.0.1:${await freePort()}`;
    const set = await fetch(`${at}/api/settings`, { method: "POST", headers, body: JSON.stringify({ listen }) });
    expect(await set.text()).toContain(`Listening on ${listen} for other machines`);
    const no = await fetch(`${at}/api/settings`, { method: "POST", headers, body: '{"router": "https://mac:1"}' });
    expect(no.status).toBe(400);
    expect(await no.text()).toContain("takes the whole line");
  });
});

describe("towerline machines", () => {
  it("says how it is used, and what it can't do", async () => {
    machine("mac");
    for (const args of [["list"], ["add"], ["add", "--json"], ["remove", "a", "b"]]) {
      const { code, err } = await towerline("mac", "machines", ...args);
      expect({ code, err }).toEqual({
        code: 2,
        err: "towerline machines: usage: towerline machines [--json] | machines add <name> [--may-push] | machines remove <name>\n",
      });
    }
    const none = await towerline("mac", "machines", "remove", "phone");
    expect({ code: none.code, err: none.err }).toEqual({
      code: 1,
      err: "towerline machines: no machine is called `phone`\n",
    });
  });

  it("adds one though nothing listened yet, with what to do there and the line alone on stdout", async () => {
    const listen = `127.0.0.1:${await freePort()}`;
    machine("mac", async () => listen);
    const { code, out, err } = await towerline("mac", "machines", "add", "phone");
    expect(code).toBe(0);
    expect(out).toMatch(/^towerline config set router 'https:\/\/127\.0\.0\.1:[0-9]+\/#[0-9a-f.]+'\n$/);
    expect(err).toMatch(new RegExp(`^This (Mac|machine) now listens on ${listen} \\(found by itself; `));
    expect(err).toContain(
      `On phone, on the same network:\n\n  1. Install git and Towerline ${VERSION}, the version here`,
    );
    expect(err).toContain(
      "  4. Check that it is connected: `towerline machines`\n  5. Nothing to change in a project: its `local` jobs",
    );
    expect(err).not.toContain("Waiting");
    expect(readConfig(paths(home("mac"))).listen).toBe(listen);
    // The next one finds it listening.
    expect((await towerline("mac", "machines", "add", "other")).err).toStartWith("On other, ");
  });

  it("listens no more than before when one can't be added", async () => {
    const taken = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    let address: string | undefined;
    machine("mac", async () => address);
    const fails = async (name: string, why: string) => {
      const { code, out, err } = await towerline("mac", "machines", "add", name);
      expect({ code, out }).toEqual({ code: 1, out: "" });
      expect(err).toContain(why);
      expect(readConfig(paths(home("mac"))).listen).toBeUndefined();
    };
    try {
      await fails("phone", "couldn't find this machine's address");
      address = `127.0.0.1:${taken.port}`;
      await fails("no good", "a machine's name is 1 to 32");
      await fails("mac", "is this machine's own name");
      await fails(
        "phone",
        `can't listen on ${address} now: another program has port ${taken.port} here (\`towerline config set listen 127.0.0.1:`,
      );
    } finally {
      await taken.stop(true);
    }
  });

  it("in a terminal, waits for the one it adds, and says when it joined and when it is connected", async () => {
    await router();
    const add = (name: string, now: () => number = Date.now) => {
      const said = { out: "", err: "", code: undefined as number | undefined };
      const io = { out: (t: string) => (said.out += t), err: (t: string) => (said.err += t) };
      const sys = system("mac", { terminal: () => true });
      const ended = machines(["add", name], io, sys, now, 5).then((code) => {
        said.code = code;
      });
      return { said, ended };
    };
    const line = (out: string) =>
      (/ {5}towerline config set router '(.+)'\n$/.exec(out) as RegExpExecArray)[1] as string;
    const one = add("one");
    await until("it to wait", () => one.said.err.includes("Waiting for one… (Ctrl-C stops waiting"));
    expect(one.said.err).toContain("  4. Nothing to change in a project: ");
    await towerline("one", "config", "set", "router", line(one.said.out));
    await until("it to have joined", () => one.said.err.includes("✓ one joined. Now keep it running there (step 3)\n"));
    machine("one");
    await one.ended;
    expect(one.said.code).toBe(0);
    expect(one.said.err).toMatch(/✓ one is connected: (macos|linux) \S+, 1 job at a time\n$/);

    // One of another version is connected, and gets no job: which to upgrade is said.
    const old = add("old");
    await until("it to wait", () => old.said.err.includes("Waiting"));
    const asks = new Link({
      router: await joinRouter(line(old.said.out), { ...about, version: "0.1.0" }),
      about: () => ({ ...about, version: "0.1.0", slots: 2 }),
      say: () => {},
      work: { ask: () => ({ free: 2, jobs: [] }), take: () => {} },
    });
    await old.ended;
    await asks.stop();
    expect(old.said.err).toEndWith(
      `✓ old is connected: linux arm64, 2 jobs at a time. It gets no job yet: upgrade it to ${VERSION}\n`,
    );

    const late = add("late", () => Date.now() + CODE_MS);
    await late.ended;
    expect(late.said).toMatchObject({ code: 1 });
    expect(late.said.err).toContain("late didn't join within 15 minutes: `towerline machines add late` makes another");

    const gone = add("gone");
    await until("it to wait", () => gone.said.err.includes("Waiting"));
    await towerline("gone", "config", "set", "router", line(gone.said.out));
    await until("it to have joined", () => gone.said.err.includes("✓ gone joined"));
    await towerline("mac", "machines", "remove", "gone");
    await gone.ended;
    expect(gone.said.err).toEndWith("towerline machines: gone was removed\n");

    let later = 0;
    const idle = add("idle", () => Date.now() + later);
    await until("it to wait", () => idle.said.err.includes("Waiting"));
    await towerline("idle", "config", "set", "router", line(idle.said.out));
    await until("it to have joined", () => idle.said.err.includes("✓ idle joined"));
    later = CODE_MS;
    await idle.ended;
    expect(idle.said.err).toContain("idle joined, but no agent of its connected: start it there (step 3)");

    const stops = add("stops");
    await until("it to wait", () => stops.said.err.includes("Waiting"));
    await Promise.all(agents.map((agent) => agent.stop()));
    agents = [];
    await stops.ended;
    expect(stops.said.err).toContain("the agent stopped. If stops hadn't joined yet, its line is no longer good");
  });

  it("says at once when the other machine has another version, on both", async () => {
    const { line } = await router();
    const mine = { ...about, version: "0.1.0" };
    const kept = await joinRouter(line, mine);
    expect(kept.router).toEqual({ name: "mac", version: VERSION });
    // The same file, as a router of a later version would leave it.
    const p = paths(home("other"));
    expect((await towerline("other", "config", "set", "router", await added("other"))).code).toBe(0);
    const view = configView(p);
    writeFileSync(p.router, JSON.stringify({ ...kept, router: { name: "mac", version: "999.0.0" } }));
    const text = joinedText({ ...view, slots: { ...view.slots, value: 0 } }, p, system("other"));
    expect(text).toStartWith("joined mac as phone: it takes no job (its `slots` are 0)\n");
    expect(text).toContain(
      `This machine has Towerline ${VERSION}, the router 999.0.0: it gets no job until you upgrade this one to 999.0.0\n`,
    );
    expect(olderOf("0.19.0", "0.18.0")).toBe("the router to 0.19.0");
  });
});
