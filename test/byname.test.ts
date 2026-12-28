import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createSocket } from "node:dgram";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, type AgentOptions, startAgent } from "../src/agent.ts";
import { askToJoin, findByName, parseName } from "../src/ask.ts";
import { ASK_MS, ByName, MOST_ASKS, nonce, numberOf, sealOf, spaced } from "../src/byname.ts";
import { fingerprintOf, keptCertificate, makeCertificate } from "../src/certificate.ts";
import { cli } from "../src/cli.ts";
import { AgentClient } from "../src/client.ts";
import { CloudSettings } from "../src/clouds.ts";
import { type Code, codeText, parseCode } from "../src/code.ts";
import { machines } from "../src/commands.ts";
import { answerFinds, beside, findRouters, MOST_FOUND } from "../src/find.ts";
import { joinRouter } from "../src/join.ts";
import { join as joinWith, reach, readRouter } from "../src/link.ts";
import type { About, MachinesView } from "../src/machines.ts";
import { paths } from "../src/paths.ts";
import { RUNNER_API } from "../src/runners.ts";
import { realSystem, type System } from "../src/system.ts";
import { until } from "./until.ts";

const about: About = { version: "1.0.0", system: "linux", arch: "arm64", slots: 1, used: 0, running: [] };
const soon = () => AbortSignal.timeout(20);

describe("the number two machines compare", () => {
  const seen = { fingerprint: "a".repeat(64), asked: '{"name":"phone"}', machine: nonce(), router: nonce() };
  it("is another when anything one of them saw is", () => {
    expect(numberOf(seen)).toMatch(/^[0-9]{6}$/);
    expect(numberOf({ ...seen })).toBe(numberOf(seen));
    const others = [
      { fingerprint: "b".repeat(64) },
      { asked: '{"name":"phone2"}' },
      { machine: nonce() },
      { router: nonce() },
      // Nor is a part moved from one to the next the same.
      { machine: seen.machine.slice(1), router: seen.machine[0] + seen.router },
    ];
    for (const other of others) expect(numberOf({ ...seen, ...other })).not.toBe(numberOf(seen));
    expect(sealOf(seen.machine)).not.toBe(sealOf(seen.router));
  });
});

describe("a router that waits for a machine by name", () => {
  let now: number;
  let by: ByName;
  const fingerprint = "a".repeat(64);
  beforeEach(() => {
    now = 1000;
    by = new ByName(
      () => fingerprint,
      () => now,
    );
  });
  /** A machine asks, and opens its seal: its number, as it has it. */
  async function asks(name = "phone") {
    const machine = nonce();
    const its = by.ask(name, sealOf(machine), name, about, "192.0.2.1");
    if (its === undefined) return undefined;
    await by.hear(its.id, machine, soon());
    return { id: its.id, machine, number: numberOf({ fingerprint, asked: name, machine, router: its.router }) };
  }

  it("lets one in once its number is typed here and a person says yes there, and none after", async () => {
    expect(by.waiting).toBe(false);
    expect(await asks()).toBeUndefined();
    expect(by.open("add1")).toBe(true);
    expect(by.open("add2")).toBe(false);
    expect(by.watch("add2")).toEqual({ open: false });
    const it = (await asks()) as { id: string; machine: string; number: string };
    const shown = { n: 1, name: "phone", system: "linux", arch: "arm64", from: "192.0.2.1" };
    // Its number isn't there before it is typed: the page that asks for it would show it.
    expect(by.watch("add1")).toEqual({ open: true, asking: { ...shown, state: "waits", until: now + ASK_MS } });
    // A yes there says nothing before the number here.
    expect(by.said(it.id, it.machine, true)).toBeUndefined();
    const right = by.hear(it.id, it.machine, AbortSignal.timeout(5000));
    expect(by.typed("add2", 1, it.number)).toBeUndefined();
    expect(by.typed("add1", 2, it.number)).toBeUndefined();
    const wrong = String((Number(it.number) + 1) % 1_000_000).padStart(6, "0");
    expect(by.typed("add1", 1, wrong)).toBe(false);
    expect(by.typed("add1", 1, ` ${it.number.slice(0, 3)} ${it.number.slice(3)} `)).toBe(true);
    expect(await right).toBe("right");
    expect(by.watch("add1").asking).toMatchObject({ state: "right", number: it.number });
    // Nor one with another's random part, or for another ask.
    expect(by.said(it.id, nonce(), true)).toBeUndefined();
    expect(by.said("0".repeat(32), it.machine, true)).toBeUndefined();
    expect(by.said(it.id, it.machine, true)).toBe("add1");
    expect(by.said(it.id, it.machine, true)).toBeUndefined();
    expect(by.waiting).toBe(false);
    expect(by.watch("add1")).toEqual({ open: false, taken: true });
    expect(by.watch("add2")).toEqual({ open: false });
  });

  it("has one ask at a time, and a few in all: none can start again until its number is another's", async () => {
    by.open("add");
    for (let n = 1; n <= MOST_ASKS; n++) {
      const it = (await asks()) as { id: string; machine: string };
      expect(by.place()).toBeUndefined();
      expect(await asks("other")).toBeUndefined();
      expect(by.watch("add").asking?.n).toBe(n);
      // Whichever way it ends.
      if (n === 1) by.refuse("add", n);
      else if (n === 2) by.said(it.id, it.machine, false);
      else await by.hear(it.id, nonce(), soon());
      expect(by.watch("add").asking).toBeUndefined();
    }
    expect(by.waiting).toBe(false);
    expect(by.watch("add")).toEqual({ open: false });
  });

  it("counts one that asked and never opened its seal, and lets it go once it isn't heard", async () => {
    by.open("add");
    const its = by.ask("x", sealOf(nonce()), "x", about, "192.0.2.1") as { id: string };
    // Nothing to type yet: its number isn't known.
    expect(by.watch("add")).toEqual({ open: true });
    expect(by.typed("add", 1, "000000")).toBeUndefined();
    now += 4000;
    by.watch("add");
    expect(by.has(its.id)).toBe(true);
    for (let i = 0; i < 3; i++) {
      now += 4000;
      by.watch("add");
    }
    expect(by.has(its.id)).toBe(false);
    expect((await asks())?.number).toMatch(/^[0-9]{6}$/);
    expect(by.watch("add").asking?.n).toBe(2);
  });

  it("ends an ask after 2 minutes, a right one too, and waits no longer than the command does", async () => {
    by.open("add");
    const it = (await asks()) as { id: string; machine: string; number: string };
    by.typed("add", 1, it.number);
    for (let passed = 0; passed <= ASK_MS; passed += 4000) {
      now += 4000;
      by.watch("add");
    }
    expect(by.said(it.id, it.machine, true)).toBeUndefined();
    expect(by.waiting).toBe(true);
    now += 6000;
    expect(by.waiting).toBe(false);
    expect(by.watch("add")).toEqual({ open: false });
    // Another may wait now.
    expect(by.open("add2")).toBe(true);
    const place = by.place();
    expect(by.place()).toBeUndefined();
    expect(place?.mine()).toBe(true);
    place?.free();
    expect(by.place()).toBeDefined();
    // One still being read as its wait ended isn't the next one's.
    by.close();
    expect(place?.mine()).toBe(false);
    by.open("add3");
    expect(place?.mine()).toBe(false);
  });
});

describe("a machine's name or address", () => {
  it("is never a code that lost its beginning: that would be looked up", () => {
    expect(parseName("mac")).toEqual({ host: "mac", port: 7433 });
    expect(parseName("mac.tail1234.ts.net:80")).toEqual({ host: "mac.tail1234.ts.net", port: 80 });
    expect(parseName("[fd7a::1]")).toEqual({ host: "[fd7a::1]", port: 7433 });
    expect(parseName("192.168.1.10")).toEqual({ host: "192.168.1.10", port: 7433 });
    const code = codeText({ addresses: ["mac:1"], fingerprint: "a".repeat(64), secret: "b".repeat(32) });
    for (const no of [
      code,
      code.slice(3),
      `${code.slice(3)}.local`,
      "",
      "a b",
      "mac:0",
      "mac/x",
      "0",
      "x".repeat(33),
    ]) {
      expect(parseName(no)).toContain("that isn't a code, nor a machine's name");
    }
  });

  it("is on this machine's network, or isn't answered", () => {
    const at = (address: string, netmask: string, family = "IPv4") => [{ address, netmask, family }] as never;
    const its = {
      en0: at("192.168.1.10", "255.255.255.0"),
      en1: at("10.1.0.1", "255.255.0.0"),
      utun: at("100.64.1.2", "255.255.255.255"),
      lan6: at("fe80::1", "ffff::", "IPv6"),
      p2p: at("10.9.0.1", "255.255.255.255"),
      no: undefined,
    };
    expect(beside("192.168.1.77", ["192.168.1.10"], its)).toBe(true);
    for (const every of ["0.0.0.0", "[::]"]) expect(beside("10.1.255.7", [every], its)).toBe(true);
    // Another network's, though this machine is on it too; the internet's; Tailscale's.
    for (const no of ["10.1.255.7", "192.168.2.1", "203.0.113.9", "100.64.1.2", "fe80::2", "10.9.0.1"]) {
      expect(beside(no, ["192.168.1.10", "100.64.1.2", "10.9.0.1"], its)).toBe(false);
    }
  });
});

describe("two machines by name", () => {
  let root: string;
  let agents: Agent[];
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "tl-byname-"));
    agents = [];
  });
  afterEach(async () => {
    await Promise.all(agents.map((agent) => agent.stop()));
    rmSync(root, { recursive: true, force: true });
  });
  const home = (name: string) => join(root, name);
  const client = (name: string) => new AgentClient(paths(home(name)).socket);
  const post = async (path: string, body: unknown) => (await client("mac").request("POST", path, body)).json();
  const get = async (path: string) => (await client("mac").request("GET", path)).json();
  let port: number;
  async function agent(name: string, more: AgentOptions["network"] = {}) {
    const network = { name, addresses: async () => [], holdMs: 100, retryMs: 10, listenAgainMs: 20, ...more };
    agents.push(
      startAgent({
        dir: home(name),
        targets: [],
        clouds: new CloudSettings({ TOWERLINE_TARGETS: "" }, {}, ""),
        network,
      }),
    );
  }
  async function router() {
    await agent("mac");
    const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    port = free.port as number;
    await free.stop(true);
    await post("/v1/config", { listen: `127.0.0.1:${port}` });
  }
  // Waited out each time, as any number may answer: long enough for one that does, on a slow machine.
  const find: typeof findRouters = (name, at) => findRouters(name, at, { to: "127.0.0.1", waitMs: 1000 });
  /** A person at a terminal: what each command says, and what they type when it asks. */
  function person(name: string, over: Partial<System> = {}) {
    const said = { out: "", err: "" };
    const io = { out: (t: string) => (said.out += t), err: (t: string) => (said.err += t) };
    const asked: ((line: string | undefined) => void)[] = [];
    const typedAhead: (string | undefined)[] = [];
    const sys: System = {
      ...realSystem(),
      env: { TOWERLINE_HOME: home(name), TOWERLINE_TARGETS: "" },
      platform: "none",
      terminal: () => true,
      line: () =>
        typedAhead.length > 0
          ? Promise.resolve(typedAhead.shift())
          : new Promise((resolve) => void asked.push(resolve)),
      ...over,
    };
    const type = (line: string | undefined) => {
      const next = asked.shift();
      if (next === undefined) typedAhead.push(line);
      else next(line);
    };
    return { said, io, sys, type };
  }
  const numberIn = (text: string) => / Type this number on \S+: ([0-9]{3} [0-9]{3})\n/.exec(text)?.[1];

  it("join: the number typed on the router, and a yes on the new one", async () => {
    await router();
    const mac = person("mac");
    const added = machines(["add"], mac.io, mac.sys, Date.now, 10);
    await until("it to wait", () => mac.said.err.includes("Waiting for it"));
    expect(mac.said.err).toContain(`Or, on the same network, while this waits: \`towerline join mac:${port}\`\n`);
    const phone = person("phone");
    const joined = joinRouter([`MAC:${port}`], phone.io, phone.sys, find);
    await until("the number", () => numberIn(phone.said.err) !== undefined);
    await until("the question", () => mac.said.err.includes(" shows, or only Enter to refuse it: "));
    expect(mac.said.err).toMatch(
      /\nA machine that calls itself "\S+" \((macos|linux) \S+\), at 127\.0\.0\.1, asks to join\.\n/,
    );
    // The router never shows the number: it has to come from the other screen. Nor does its agent say it.
    const number = numberIn(phone.said.err) as string;
    expect(mac.said.err).not.toContain(number.replace(" ", ""));
    mac.type("000 000".replace(/0$/, number.endsWith("0") ? "1" : "0"));
    await until("it to be wrong", () => mac.said.err.includes("That isn't the number of the machine that asks here."));
    // Nothing is there yet, on either.
    expect(existsSync(home("phone"))).toBe(false);
    mac.type(number);
    // Both name the number: a `✓` left on the screen from before is of another.
    await until("the other question", () =>
      phone.said.err.includes(`Does it show "✓ ${number} is its number", with this number? [y/N] `),
    );
    expect(mac.said.err).toContain(`✓ ${number} is its number. Now say yes there\n`);
    expect(((await get("/v1/machines")) as MachinesView).machines).toHaveLength(1);
    expect(existsSync(home("phone"))).toBe(false);
    await agent("phone");
    phone.type("y");
    expect(await joined).toBe(0);
    expect(phone.said.out).toMatch(/^✓ Joined mac as \S+, over your network\n$/);
    expect(await added).toBe(0);
    expect(mac.said.err).toContain(" is connected: ");
    expect(mac.said.err).toContain("\nIt said yes, and is joining. The code above opens nothing any more\n");
    expect(mac.said.err).not.toContain("No machine may join by name");
    expect(mac.said.err).not.toContain("asks no more");
    // The code it printed is used by this one.
    const code = parseCode(mac.said.out.trim().split(" ").at(-1) as string);
    expect(typeof code).toBe("object");
    const third = person("third");
    await agent("third");
    expect(await joinRouter([(" " + mac.said.out.trim().split(" ").at(-1)) as string], third.io, third.sys)).toBe(1);
    expect(third.said.err).toContain("it works once, for 15 minutes");
  });

  it("join nothing when either says no, or no one is there to say it", async () => {
    await router();
    const mac = person("mac");
    void machines(["add"], mac.io, mac.sys, Date.now, 10);
    await until("it to wait", () => mac.said.err.includes("Waiting for it"));
    const ask = async () => {
      const phone = person("phone");
      const joined = joinRouter([`mac:${port}`], phone.io, phone.sys, find);
      await until("the number", () => numberIn(phone.said.err) !== undefined);
      return { phone, joined, number: numberIn(phone.said.err) as string };
    };
    const refused = await ask();
    await until("the question", () => mac.said.err.includes("only Enter to refuse it: "));
    mac.type("");
    expect(await refused.joined).toBe(1);
    expect(refused.phone.said.err).toContain("the router refused it, or 2 minutes went by: nothing was joined");
    expect(mac.said.err).toContain("It was refused\n");
    // Enter, on the new one, is a no.
    for (const answer of ["", undefined]) {
      const questions = mac.said.err.split("only Enter to refuse it: ").length;
      const no = await ask();
      await until("the question", () => mac.said.err.split("only Enter to refuse it: ").length > questions);
      mac.type(no.number);
      await until("the other question", () => no.phone.said.err.includes("[y/N] "));
      no.phone.type(answer);
      expect(await no.joined).toBe(1);
      expect(no.phone.said.err).toContain("nothing was joined, and nothing changed here");
      await until("the router to know", () => mac.said.err.includes(" asks no more\n"));
    }
    expect(existsSync(home("phone"))).toBe(false);
    // That was three.
    await until("the end of it", () => mac.said.err.includes("No machine may join by name any more here"));
    const late = person("phone");
    expect(await joinRouter([`127.0.0.1:${port}`], late.io, late.sys, find)).toBe(1);
    expect(late.said.err).toContain("it isn't waiting for a machine: run `towerline machines add` there");
    const piped = person("phone", { terminal: () => false });
    expect(await joinRouter(["mac"], piped.io, piped.sys, find)).toBe(1);
    expect(piped.said.err).toContain("joining by name takes a person at a terminal");
    expect(((await get("/v1/machines")) as MachinesView).machines).toHaveLength(1);
  });

  it("take a number for the machine that asks as it is typed, and say when one that said yes didn't join", async () => {
    await router();
    const mac = person("mac");
    let later = 0;
    const added = machines(["add"], mac.io, mac.sys, () => Date.now() + later, 10);
    await until("it to wait", () => mac.said.err.includes("Waiting for it"));
    const questions = () => mac.said.err.split("only Enter to refuse it: ").length - 1;
    const found = await findByName({ host: "127.0.0.1", port });
    // One asks and leaves, with the question still there; the next one's number is taken the first time.
    const first = await askToJoin(found, "one", about, { holdMs: 100 });
    const gone = first.right().catch(() => "gone");
    await until("the question", () => questions() === 1);
    await first.no();
    expect(await gone).toBe("gone");
    const second = await askToJoin(found, "two", about, { holdMs: 100 });
    const right = second.right();
    await until("the next question", () => questions() === 2);
    mac.type(second.number);
    await right;
    expect(mac.said.err).toContain(`✓ ${spaced(second.number)} is its number. Now say yes there\n`);
    // Its yes, and then nothing.
    const code = parseCode(await second.yes());
    expect(code).toMatchObject({ addresses: [`127.0.0.1:${port}`] });
    await until("it to hear of the yes", () => mac.said.err.includes("It said yes, and is joining"));
    later = 31_000;
    expect(await added).toBe(1);
    expect(mac.said.err).toContain("a yes was said there, but the machine didn't join: `towerline machines add` again");
  });

  it("aren't asked for a number again once no one types", async () => {
    await router();
    let lines = 0;
    const mac = person("mac", { line: async () => void lines++ });
    void machines(["add"], mac.io, mac.sys, Date.now, 5);
    await until("it to wait", () => mac.said.err.includes("Waiting for it"));
    const asked = await askToJoin(await findByName({ host: "127.0.0.1", port }), "one", about, { holdMs: 50 });
    const over = asked.right().catch(() => "over");
    await until("a line to be asked for", () => lines === 1);
    await Bun.sleep(100);
    expect(lines).toBe(1);
    await asked.no();
    expect(await over).toBe("over");
  });

  it("can't be in between: a relay's number is another on each side", async () => {
    await router();
    const { id } = (await post("/v1/machines", { waits: true })) as { id: string };
    const watching = setInterval(() => get(`/v1/joins/${id}`).catch(() => {}), 100);
    const own = makeCertificate();
    const real = keptCertificate(paths(home("mac")).certificate);
    // It passes on all that either says, over a connection of its own to each.
    const relay = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: own.cert, key: own.key },
      fetch: async (req) =>
        fetch(`https://127.0.0.1:${port}${new URL(req.url).pathname}`, {
          method: "POST",
          body: await req.text(),
          tls: { ca: real.cert, checkServerIdentity: () => undefined },
        }),
    });
    try {
      const found = await findByName({ host: "127.0.0.1", port: relay.port as number });
      expect(fingerprintOf(found.raw)).toBe(own.fingerprint);
      const asked = await askToJoin(found, "phone", about, { holdMs: 100 });
      const right = asked.right();
      const joining = () => get(`/v1/joins/${id}`) as Promise<{ asking?: { n: number; state: string } }>;
      await until("it to ask", async () => (await joining()).asking?.state === "waits");
      const type = async (number: string | null) =>
        ((await post(`/v1/joins/${id}`, { n: 1, number })) as { right: boolean | null }).right;
      // The person types what the new machine shows: it isn't the one of what asked here.
      expect(await type(asked.number)).toBe(false);
      expect((await joining()).asking).not.toHaveProperty("number");
      await expect(asked.yes()).rejects.toThrow("the router refused it");
      expect(await type(null)).toBeNull();
      await expect(right).rejects.toThrow("the router refused it");
    } finally {
      clearInterval(watching);
      await relay.stop(true);
    }
  });

  it("aren't joined to a false router that says the number was typed, without a person's yes", async () => {
    const own = makeCertificate();
    let code = "";
    const heard: string[] = [];
    const impostor = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: own.cert, key: own.key },
      fetch: async (req) => {
        const body = await req.text();
        heard.push(body);
        if (new URL(req.url).pathname.endsWith("/ask")) return Response.json({ id: "0".repeat(32), router: nonce() });
        return Response.json(body.includes("yes") ? { code } : { state: "right" });
      },
    });
    try {
      const phone = person("phone");
      const joined = joinRouter([`127.0.0.1:${impostor.port}`], phone.io, phone.sys, find);
      await until("the question", () => phone.said.err.includes("[y/N] "));
      expect(phone.said.err).toContain("Another machine could say so too, so look at the screen of 127.0.0.1:");
      phone.type("");
      expect(await joined).toBe(1);
      expect(existsSync(home("phone"))).toBe(false);
      expect(heard.join("")).not.toContain('"yes":true');
      // Even with one, it can't hand it on to another router than the one whose number was seen.
      const found = await findByName({ host: "127.0.0.1", port: impostor.port as number });
      const asked = await askToJoin(found, "phone", about);
      const other = { addresses: ["127.0.0.1:1"], fingerprint: "a".repeat(64), secret: "b".repeat(32) };
      for (const wrong of ["", "x", codeText(other)]) {
        code = wrong;
        await expect(asked.yes()).rejects.toThrow("are both the same version?");
      }
      code = codeText({ ...other, fingerprint: own.fingerprint });
      const at = `127.0.0.1:${impostor.port}`;
      expect(parseCode(await asked.yes())).toMatchObject({ addresses: [at, "127.0.0.1:1"] });
    } finally {
      await impostor.stop(true);
    }
  });

  it("say so when the router goes away, or answers with what it wouldn't", async () => {
    const { cert, key } = makeCertificate();
    let answer: unknown = { id: "x", router: nonce() };
    const serve = (port = 0) =>
      Bun.serve({ hostname: "127.0.0.1", port, tls: { cert, key }, fetch: () => Response.json(answer) });
    let server = serve();
    const port = server.port as number;
    const found = await findByName({ host: "127.0.0.1", port });
    let now = 0;
    const asks = () => askToJoin(found, "phone", about, { now: () => now });
    for (answer of [{ id: "x", router: nonce() }, { id: "0".repeat(32) }, { id: "0".repeat(32), router: "x" }]) {
      await expect(asks()).rejects.toThrow("are both the same version?");
    }
    answer = { id: "0".repeat(32), router: nonce() };
    const asked = await asks();
    await server.stop(true);
    await expect(asks()).rejects.toThrow(`can't reach the router at https://127.0.0.1:${port}: `);
    // Away for a moment, then there; and away for good.
    expect(asked.left()).toBe(ASK_MS);
    const back = asked.right();
    await Bun.sleep(50);
    answer = { state: "right" };
    server = serve(port);
    await back;
    await server.stop(true);
    const gone = asked.right();
    now = ASK_MS;
    await expect(gone).rejects.toThrow("2 minutes went by");
    await asked.no();
  });

  it("have no such path when the router waits for none: no word more than for any other", async () => {
    await router();
    const { cert, fingerprint } = keptCertificate(paths(home("mac")).certificate);
    const ask = async (path: string, body = "{}", method = "POST") => {
      const res = await fetch(`https://127.0.0.1:${port}${RUNNER_API}${path}`, {
        ...{ method, ...(method === "POST" ? { body } : {}), keepalive: false },
        tls: { ca: cert, checkServerIdentity: () => undefined },
      });
      const { date, ...headers } = Object.fromEntries(res.headers);
      return JSON.stringify([res.status, headers, await res.text()]);
    };
    const same = async () => {
      const none = await ask("/nope");
      expect(none).toContain("404");
      for (const path of ["/ask", `/ask/${"0".repeat(32)}`]) {
        for (const method of ["POST", "GET"]) expect(await ask(path, "{}", method)).toBe(none);
      }
    };
    await same();
    // Nor with a code alone (no one waits at a terminal), or for one that may push.
    expect(await post("/v1/machines", {})).not.toHaveProperty("byName");
    expect(await post("/v1/machines", { mayPush: true, waits: true })).not.toHaveProperty("byName");
    await same();
    expect(await find("mac", port)).toEqual([]);
    const { id, byName } = (await post("/v1/machines", { waits: true })) as { id: string; byName: string };
    expect(byName).toBe(`mac:${port}`);
    expect(await find("mac", port)).toEqual([`127.0.0.1:${port}`]);
    expect(await find("nas", port)).toEqual([]);
    // What asks is checked as with a code.
    const seal = sealOf(nonce());
    for (const wrong of [
      "{",
      JSON.stringify({ about, name: "a b", seal }),
      JSON.stringify({ about, name: "phone", seal: "x" }),
      JSON.stringify({ about: {}, name: "phone", seal }),
    ]) {
      expect(await ask("/ask", wrong)).toStartWith("[400");
    }
    const took = JSON.parse(await ask("/ask", JSON.stringify({ about, name: "phone", seal })));
    const its = JSON.parse(took[2]) as { id: string };
    expect(await ask("/ask", JSON.stringify({ about, name: "phone", seal }))).toStartWith("[409");
    expect(await ask(`/ask/${"0".repeat(32)}`, "x".repeat(1024 * 1024))).toStartWith("[410");
    expect(await ask(`/ask/${its.id}`, '{"random":"x"}')).toStartWith("[400");
    // One that opens another seal is over.
    expect(await ask(`/ask/${its.id}`, JSON.stringify({ random: nonce() }))).toStartWith("[410");
    expect(await get(`/v1/joins/${id}`)).toEqual({
      name: null,
      open: true,
      until: expect.any(Number),
      projects: null,
      byName: `mac:${port}`,
    });
    for (const wrong of [{}, { n: "1", number: "1" }, { n: 1 }]) {
      expect((await client("mac").request("POST", `/v1/joins/${id}`, wrong)).status).toBe(400);
    }
    expect((await client("mac").request("DELETE", `/v1/joins/${id}`)).status).toBe(405);
    // Where it listens changed: it waits for none, and is found nowhere.
    const another = `127.0.0.1:${port + 1 > 65_535 ? port - 1 : port + 1}`;
    await post("/v1/config", { listen: another });
    expect(await get(`/v1/joins/${id}`)).toEqual({
      name: null,
      open: false,
      until: expect.any(Number),
      projects: null,
    });
    expect(await find("mac", port)).toEqual([]);
    await post("/v1/config", { listen: `127.0.0.1:${port}` });
    // Nor once one joined with the code.
    const used = (await post("/v1/machines", { waits: true })) as { id: string; code: string };
    expect(await get(`/v1/joins/${used.id}`)).toEqual({
      name: null,
      open: true,
      until: expect.any(Number),
      projects: null,
      byName: `mac:${port}`,
    });
    await joinWith(parseCode(used.code) as Code, about, "phone");
    expect(await get(`/v1/joins/${used.id}`)).toEqual({ name: "phone", open: false });
    const { id: next } = (await post("/v1/machines", { waits: true })) as { id: string };
    expect(await get(`/v1/joins/${next}`)).toEqual({
      name: null,
      open: true,
      until: expect.any(Number),
      projects: null,
      byName: `mac:${port}`,
    });
    // Every machine removed: it waits for none.
    await post("/v1/machines/remove", undefined);
    const { cert: now } = keptCertificate(paths(home("mac")).certificate);
    expect(now).not.toBe(cert);
    expect((await get(`/v1/joins/${next}`)) as object).toEqual({ name: null, open: false });
    await expect(reach([`https://127.0.0.1:${port}`], fingerprint)).rejects.toThrow();
  });

  it("find the router by its name on Tailscale when none answers here, before the system's word for it", async () => {
    await router();
    const [asked, none] = [[] as string[], async () => []];
    const tailscale = (address?: string) => async (name: string) => {
      asked.push(name);
      return address;
    };
    const cert = keptCertificate(paths(home("mac")).certificate);
    // `localhost` is a name the system knows: only asked when Tailscale's leads nowhere.
    for (const [host, its] of [
      ["mac-mini", "127.0.0.1"],
      ["mac-mini.tail1234.ts.net", "127.0.0.1"],
      ["localhost", undefined],
    ] as const) {
      const found = await findByName({ host, port }, none, tailscale(its));
      expect(fingerprintOf(found.raw)).toBe(cert.fingerprint);
      expect(found.address).toBe(`https://${its ?? host}:${port}`);
    }
    expect(asked).toEqual(["mac-mini", "mac-mini.tail1234.ts.net", "localhost"]);
    // One found on this network is the one meant: Tailscale isn't asked.
    await findByName({ host: "mac", port }, async () => [`127.0.0.1:${port}`], tailscale("127.0.0.2"));
    expect(asked).toHaveLength(3);
    await expect(findByName({ host: "no-such-host.invalid", port }, none, tailscale())).rejects.toThrow(
      "found no machine called `no-such-host.invalid` that waits for one: ",
    );
  });

  it("are told both of the router's names, on the network and on Tailscale, by the command and to the page", async () => {
    let called: string | undefined = "mac-mini";
    const own: string[] = [];
    const onTailscale = async (address: string) => {
      own.push(address);
      return called;
    };
    await agent("mac", { addresses: async () => ["192.168.1.10", "100.64.1.2"], onTailscale });
    const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    port = free.port as number;
    await free.stop(true);
    await post("/v1/config", { listen: `0.0.0.0:${port}` });
    let later = 0;
    const mac = person("mac");
    const added = machines(["add"], mac.io, mac.sys, () => Date.now() + later, 10);
    await until("it to wait", () => mac.said.err.includes("Waiting for it"));
    expect(mac.said.err).toContain(
      `\nOr, on the same network, while this waits: \`towerline join mac:${port}\`\n` +
        `Or, over Tailscale, from anywhere, while this waits: \`towerline join mac-mini:${port}\`\n`,
    );
    // Its code is over: the command leaves.
    later = 60 * 60_000;
    expect(await added).toBe(1);
    const names = { byName: `mac:${port}`, overTailscale: `mac-mini:${port}` };
    const { id } = (await post("/v1/machines", { waits: true })) as { id: string };
    expect(await get(`/v1/joins/${id}`)).toMatchObject({ open: true, ...names });
    expect(own).toEqual(["100.64.1.2", "100.64.1.2"]);
    // Tailscale says no name, or none is waited for: nothing is said of one.
    called = undefined;
    expect(await post("/v1/machines", { waits: true })).not.toHaveProperty("overTailscale");
    expect(await get(`/v1/joins/${id}`)).not.toHaveProperty("byName");
    expect(await post("/v1/machines", {})).not.toHaveProperty("overTailscale");
    expect(own).toHaveLength(3);
  });

  it("say why a name leads nowhere, or to several", async () => {
    await expect(findByName({ host: "mac", port: 1 }, async () => ["127.0.0.1:1"])).rejects.toThrow(
      "found no machine called `mac` that waits for one on this network, or on Tailscale.\nRun `towerline machines add` there first",
    );
    await expect(findByName({ host: "127.0.0.1", port: 1 })).rejects.toThrow("nothing listens there");
    const two = [makeCertificate(), makeCertificate()].map(({ cert, key }) =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        tls: { cert, key },
        fetch: () => new Response("no", { status: 500 }),
      }),
    );
    try {
      const all = two.map((server) => `127.0.0.1:${server.port}`);
      await expect(findByName({ host: "mac.local", port: 1 }, async () => all)).rejects.toThrow(
        "more than one machine answers as `mac.local`: use the code",
      );
      // Too many to try: the one left out may be the router, so none is.
      const dead = Array.from({ length: MOST_FOUND }, (_, i) => `127.0.0.1:${i + 1}`);
      await expect(findByName({ host: "mac", port: 1 }, async () => [...all.slice(1), ...dead])).rejects.toThrow(
        "more than one machine answers as `mac`",
      );
      const one = await findByName({ host: "mac", port: 1 }, async () => all.slice(1));
      await expect(askToJoin(one, "phone", about)).rejects.toThrow("the router refused: 500");
    } finally {
      await Promise.all(two.map((server) => server.stop(true)));
    }
    // A machine that listens for its own can't join one: said before anyone is asked.
    await router();
    const mac = person("mac");
    expect(await joinRouter(["nas"], mac.io, mac.sys, () => Promise.reject(new Error("asked")))).toBe(1);
    expect(mac.said.err).toContain("don't go together");
    expect(readRouter(paths(home("mac")).router)).toBeUndefined();
    expect((await cli(["join", "-x"], mac.io, mac.sys)) as number).toBe(2);
  });

  it("aren't found through what isn't a question or an answer", async () => {
    const finds = answerFinds({ name: "mac", port: 0, hosts: ["127.0.0.1"] });
    await finds.ready;
    finds.close();
    finds.close();
    const free = createSocket("udp4");
    await new Promise<void>((resolve) => free.bind(0, "127.0.0.1", resolve));
    const { port } = free.address();
    // Answers of another question, of no port, and too much.
    free.on("message", (bytes, from) => {
      const id = bytes.toString().split("\n")[1];
      for (const text of [
        `${"0".repeat(32)}\n80`,
        `${id}\n0`,
        `${id}\n99999`,
        `${id}`,
        "x".repeat(2000),
        `${id}\n81`,
      ]) {
        free.send(text, from.port, from.address);
      }
    });
    expect(await findRouters("mac", port, { to: "127.0.0.1", waitMs: 1000 })).toEqual(["127.0.0.1:81"]);
    // Any number of answers is a few addresses.
    free.removeAllListeners("message");
    free.on("message", (bytes, from) => {
      const id = bytes.toString().split("\n")[1];
      for (let i = 1; i <= 50; i++) free.send(`${id}\n${i}`, from.port, from.address);
    });
    expect(await findRouters("mac", port, { to: "127.0.0.1", waitMs: 1000 })).toHaveLength(MOST_FOUND + 1);
    // A port that is taken: it answers no one, and says no more of it.
    const taken = answerFinds({ name: "mac", port, hosts: ["127.0.0.1"] });
    await taken.ready;
    taken.close();
    free.close();
  });
});
