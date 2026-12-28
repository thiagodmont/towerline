import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, startAgent } from "../src/agent.ts";
import { ByName } from "../src/byname.ts";
import { makeCertificate } from "../src/certificate.ts";
import { checkoutsOf, REPOSITORY_FILE, withoutGitEnv } from "../src/checkout.ts";
import { cli } from "../src/cli.ts";
import { type RouterFile, readRouter } from "../src/link.ts";
import type { Ask, RunnersWork } from "../src/machine.ts";
import { type About, Machines, type MachinesView } from "../src/machines.ts";
import { paths } from "../src/paths.ts";
import type { PushedJobs } from "../src/pushed.ts";
import { serveRunners } from "../src/runners.ts";
import type { OtherMachine } from "../src/standby.ts";
import { type Host, MOST_ASKS, MOST_ASKS_WAIT, Starter } from "../src/starter.ts";
import { hashOf, machineKey, machineOf, starterApi } from "../src/starterapi.ts";
import { Strangers } from "../src/strangers.ts";
import { realSystem } from "../src/system.ts";
import {
  ownId,
  parseTold,
  type StandbyThere,
  type There,
  ToldSelf,
  type ToldStandby,
  toldTo,
} from "../src/toldstandby.ts";
import { Told } from "./fixtures/told.ts";
import { freePort } from "./port.ts";
import { until } from "./until.ts";

const KEY = "k".repeat(43);
const HASH = await hashOf(KEY);
const PHONE = "0123456789abcdef".repeat(2);
const WEB = "https://github.com/acme/web.git";
const API = "https://github.com/acme/api.git";

const ask = (path: string, authorization: string, body?: string) =>
  new Request(`https://its.example${path}`, {
    ...{ headers: { authorization }, method: body === undefined ? "GET" : "POST" },
    ...(body === undefined ? {} : { body }),
  });

describe("the key of a router's machine for its standby", () => {
  it("is made from what the starter has, and is good for that machine alone", async () => {
    const key = await machineKey(HASH, PHONE);
    expect(key).toBe(createHmac("sha256", HASH).update(`machine ${PHONE}`).digest("hex"));
    const its = (authorization: string) => machineOf(ask("/machine", authorization), HASH);
    expect(await its(`Machine ${PHONE}.${key}`)).toBe(PHONE);
    const other = PHONE.replace("0", "1");
    for (const wrong of [
      ...[`Machine ${other}.${key}`, `Machine ${PHONE}.${"0".repeat(64)}`, `Machine ${PHONE}`, `Bearer ${key}`],
      ...[`Bearer ${KEY}`, `Machine ${PHONE}.${key}0`, `Machine ${PHONE}.${await machineKey(KEY, PHONE)}`, ""],
    ])
      expect([wrong, await its(wrong)]).toEqual([wrong, undefined]);
  });

  it("asks the standby, and nothing else of what the starter answers its router", async () => {
    const asked: string[] = [];
    let says: () => string | undefined = () => '{"schema":1}';
    const starter = {
      hear: async () => asked.push("beat"),
      parcel: async () => "copy",
      machine: async (machine: string, said: string) => {
        asked.push(`${machine} ${said}`);
        return says();
      },
    } as unknown as Starter;
    const api = starterApi(starter, HASH);
    const said = async (request: Request) => {
      const res = await api(request);
      return [res.status, await res.text()];
    };
    const its = `Machine ${PHONE}.${await machineKey(HASH, PHONE)}`;
    expect(await said(ask("/machine", its, '{"free":1}'))).toEqual([200, '{"schema":1}']);
    says = () => undefined;
    expect(await said(ask("/machine", its, "{}"))).toEqual([204, ""]);
    says = () => {
      throw new Error("`towerline standby machine` took more than 45 s");
    };
    expect(await said(ask("/machine", its, "{}"))).toEqual([503, "`towerline standby machine` took more than 45 s\n"]);
    expect(asked).toEqual([`${PHONE} {"free":1}`, `${PHONE} {}`, `${PHONE} {}`]);
    asked.length = 0;
    const nothing = [404, "not found\n"];
    for (const request of [
      ...[ask("/beat", its, "{}"), ask("/parcels/w1", its), ask("/machine", its), ask("/machine/next", its, "{}")],
      // Its router asks nothing this way, and a stranger hears of nothing here.
      ...[ask("/machine", `Bearer ${KEY}`, "{}"), ask("/machine", `Machine ${PHONE}.${"0".repeat(64)}`, "{}")],
    ])
      expect(await said(request)).toEqual(nothing);
    expect(await said(ask("/machine", its, " ".repeat(6 * 1024 * 1024 + 1)))).toEqual([413, "it is too long\n"]);
    expect(asked).toEqual([]);
  });
});

describe("a starter that is asked by a machine", () => {
  const ran: unknown[] = [];
  const texts: Record<string, string> = {};
  const host = {
    read: async (name: string) => texts[name],
    run: async (args: string[], input: string, ms: number) => {
      ran.push([args.join(" "), JSON.parse(input), ms]);
      return "said";
    },
  } as unknown as Host;
  const starter = new Starter(host);

  it("passes it on into the container, for those alone that its router said may ask", async () => {
    // It never heard its router.
    expect(await starter.machine(PHONE, "{}")).toBeUndefined();
    texts.router = JSON.stringify({ machines: [{ name: "nas" }, { name: "phone", asks: PHONE }] });
    // None stands, or it is being started still.
    for (const state of [{}, { standing: { up: false } }]) {
      texts.state = JSON.stringify(state);
      expect(await starter.machine(PHONE, "{}")).toBeUndefined();
    }
    texts.state = JSON.stringify({ standing: { up: true } });
    expect(await starter.machine(PHONE.replace("0", "1"), "{}")).toBeUndefined();
    expect(ran).toEqual([]);
    expect(await starter.machine(PHONE, '{"free":1}')).toBe("said");
    // Longer than a job is waited for there.
    expect(ran).toEqual([["standby machine", { machine: PHONE, asked: '{"free":1}' }, 45_000]]);
    // The router itself, when it asks too.
    texts.router = JSON.stringify({ router: { name: "mac", asks: ownId(KEY) }, machines: [] });
    expect([await starter.machine(ownId(KEY), "{}"), await starter.machine(PHONE, "{}")]).toEqual(["said", undefined]);
    // One from a router before this says none.
    texts.router = "{}";
    expect(await starter.machine(PHONE, "{}")).toBeUndefined();
  });

  it("runs a few asks of one machine at once and has some wait, however many come, and none of another's", async () => {
    const NAS = PHONE.replace("0", "1");
    texts.router = JSON.stringify({ machines: [PHONE, NAS].map((asks) => ({ name: "one", asks })) });
    texts.state = JSON.stringify({ standing: { up: true } });
    const runs: { machine: string; ends: (how: "said" | Error) => void }[] = [];
    const its = new Starter({
      read: host.read,
      run: (_: string[], input: string) =>
        new Promise<string>((resolve, reject) => {
          const { machine } = JSON.parse(input) as { machine: string };
          runs.push({ machine, ends: (how) => (how instanceof Error ? reject(how) : resolve(how)) });
        }),
    } as unknown as Host);
    const all = Array.from({ length: MOST_ASKS + MOST_ASKS_WAIT + 3 }, () =>
      its.machine(PHONE, "{}").catch((error: Error) => error.message),
    );
    await until("as many as may to run", () => runs.length === MOST_ASKS);
    const other = its.machine(NAS, "{}");
    await until("the other's", () => runs.length === MOST_ASKS + 1);
    expect(runs.at(-1)?.machine).toBe(NAS);
    runs.at(-1)?.ends("said");
    expect(await other).toBe("said");
    // Each that ends, also one that fails, has the next begin.
    for (let i = 0; i < MOST_ASKS + MOST_ASKS_WAIT; i++) {
      const at = i < MOST_ASKS ? i : i + 1;
      await until("it to begin", () => runs.length > at);
      expect(runs.length - 1 - i).toBeLessThanOrEqual(MOST_ASKS);
      runs[at]?.ends(i === 1 ? new Error("it broke") : "said");
    }
    const how = await Promise.all(all);
    expect([how.filter((one) => one === "said").length, how.filter((one) => one === "it broke").length]).toEqual([
      MOST_ASKS + MOST_ASKS_WAIT - 1,
      1,
    ]);
    expect(how.filter((one) => one === "this machine asks too much at once")).toHaveLength(3);
    // All of that is over: it asks as before.
    const count = runs.length;
    const again = Array.from({ length: MOST_ASKS }, () => its.machine(PHONE, "{}"));
    await until("them to begin", () => runs.length === count + MOST_ASKS);
    for (const { ends } of runs.slice(count)) ends("said");
    expect(await Promise.all(again)).toEqual(Array(MOST_ASKS).fill("said"));
  });

  it("waits for no step that goes on", async () => {
    texts.router = JSON.stringify({ machines: [{ name: "phone", asks: PHONE }] });
    const looks = Promise.withResolvers<string>();
    const its = new Starter({
      ...{ read: host.read, now: () => 0, wake: async () => {}, write: async () => {}, removeBut: async () => {} },
      run: async (args: string[]) => (args[1] === "look" ? looks.promise : "said"),
    } as unknown as Host);
    const tick = its.tick();
    expect(await its.machine(PHONE, "{}")).toBe("said");
    looks.reject(new Error("over"));
    await tick;
  });

  it("keeps its router waiting for no machine, which may wait for a job for long", async () => {
    const kept: Record<string, string> = {
      state: JSON.stringify({ heard: 0, since: 0, parcels: [], repositories: [], round: 0, standing: { up: true } }),
      router: JSON.stringify({ machines: [{ name: "phone", asks: PHONE }] }),
    };
    const waits = Promise.withResolvers<string>();
    const asked = Promise.withResolvers<void>();
    const its = new Starter({
      ...{ now: () => 0, wake: async () => {}, sent: "s1" },
      read: async (name: string) => kept[name],
      write: async (name: string, text: string) => void (kept[name] = text),
      run: () => {
        asked.resolve();
        return waits.promise;
      },
    } as unknown as Host);
    const said = its.machine(PHONE, "{}");
    await asked.promise;
    const standsFor = { repositories: [], machines: [{ name: "phone", asks: PHONE }] } as never;
    const heard = its.hear({ schema: 1, version: "1.0.0", standsFor, stand: true });
    expect(await Promise.race([heard, Bun.sleep(5000).then(() => "waits")])).toMatchObject({ schema: 1 });
    waits.resolve("said");
    expect(await said).toBe("said");
  });
});

describe("what a router tells its machines of its standby", () => {
  const there: StandbyThere = {
    ...{ address: "https://standby.example", key: KEY },
    repositories: [
      { project: "web", repo: WEB, watch: { main: "all", "wip/*": false } },
      { project: "api", repo: API, watch: { main: "all" } },
    ],
  };

  it("is where it is, a key of its own, and the repositories whose jobs it may have", async () => {
    const told = await toldTo(there, PHONE, (repo) => repo === WEB);
    expect(told).toEqual({
      ...{ id: expect.stringMatching(/^[0-9a-f]{32}$/), address: "https://standby.example" },
      ...{ machine: PHONE, key: await machineKey(HASH, PHONE), repositories: [there.repositories[0]] },
    } as never);
    expect(JSON.stringify(told)).not.toContain(KEY);
    expect(parseTold(JSON.parse(JSON.stringify(told)))).toEqual(told);
    // Another id for anything else, and the same for the same.
    const id = async (its: Partial<StandbyThere>, machine = PHONE, may = true) =>
      (await toldTo({ ...there, ...its }, machine, () => may)).id;
    const all = [
      ...[await id({}), await id({ address: "https://other.example" }), await id({ key: "x".repeat(43) })],
      ...[await id({}, PHONE.replace("0", "1")), await id({}, PHONE, false), await id({ repositories: [] }, "b")],
    ];
    expect(new Set(all).size).toBe(6);
    expect(await id({})).toBe(all[0] as string);
    expect(await id({ repositories: there.repositories.toReversed() })).toBe(all[0] as string);
  });

  it("is where a machine that hosts it is too, by the certificate that it has there", async () => {
    const { cert } = makeCertificate();
    const address = "https://192.168.1.10:7433";
    const pinned = { ...there, address, cert, addresses: [address, "https://100.64.0.1:7433"] };
    const told = await toldTo(pinned, PHONE, () => true);
    expect(told).toMatchObject({ address, cert, addresses: pinned.addresses });
    expect(parseTold(JSON.parse(JSON.stringify(told)))).toEqual(told);
    const moved = await toldTo({ ...pinned, addresses: [address] }, PHONE, () => true);
    expect(moved.id).not.toBe(told.id);
    expect(parseTold({ ...told, addresses: undefined })).toBeUndefined();
    let now: There = { ...pinned, lent: true };
    const its = new ToldSelf(() => now);
    await until("it to be worked out", () => its.told?.cert === cert);
    now = { ...pinned, addresses: [address], lent: true };
    expect(its.told).toBeUndefined();
    await until("its other addresses", () => its.told?.addresses?.length === 1);
  });

  it("is the same for the router itself, by an id that its key makes, until anything of it is another", async () => {
    let now: There = "unknown";
    const its = new ToldSelf(() => now);
    expect(its.told).toBeUndefined();
    now = undefined;
    expect(its.told).toBeUndefined();
    now = { ...there, lent: true };
    await until("it to be worked out", () => its.told !== undefined);
    const told = its.told as ToldStandby;
    expect(told).toEqual(await toldTo(there, ownId(KEY), () => true));
    expect([told.machine, told.repositories.length]).toEqual([expect.stringMatching(/^[0-9a-f]{32}$/), 2]);
    // It says nothing of the key, nor of what the starter has of it.
    expect([HASH.startsWith(ownId(KEY)), ownId("x") === ownId(KEY)]).toEqual([false, false]);
    now = { ...there, lent: false };
    expect(its.told).toBe(told);
    now = { ...there, repositories: [], lent: true };
    expect(its.told).toBeUndefined();
    await until("it to be another", () => its.told?.repositories.length === 0);
    // One that was worked out for what isn't so any more is nobody's.
    now = { ...there, key: "x".repeat(43), lent: true };
    expect(its.told).toBeUndefined();
    now = { ...there, lent: true };
    expect(its.told).toBeUndefined();
    let first = its.told;
    for (; first === undefined; first = its.told) await new Promise(setImmediate);
    expect(first).toEqual(told);
  });

  it("is nothing when it isn't what this Towerline knows, and a key goes nowhere that others can read", async () => {
    const told = await toldTo(there, PHONE, () => true);
    for (const wrong of [
      ...[null, "x", [], { ...told, id: "x" }, { ...told, machine: 1 }, { ...told, key: KEY }],
      ...["http://standby.example", "https://standby.example/a", "file:///etc", "standby.example", 1].map(
        (address) => ({ ...told, address }),
      ),
      ...[undefined, [1], [{ project: "web", repo: "ext::sh -c id", watch: {} }]].map((repositories) => ({
        ...told,
        repositories,
      })),
    ])
      expect(parseTold(wrong)).toBeUndefined();
    // A starter on this machine, as in a trial.
    expect(parseTold({ ...told, address: "http://127.0.0.1:1234" })).toBeDefined();
  });
});

describe("a machine that asks its router", () => {
  it("is told of its standby at once when that isn't what it has, or whether it is lent the pushes, and else waits", async () => {
    const folder = mkdtempSync(join(tmpdir(), "tl-told-"));
    const about: About = { version: "1.0.0", system: "linux", arch: "arm64", slots: 1, used: 0, running: [] };
    const machines = new Machines(join(folder, "machines.json"));
    const { key } = machines.join(machines.code("phone").code, about, "x") as { key: string };
    const there = { address: "https://standby.example", key: KEY, repositories: [] };
    const told = await toldTo(there, PHONE, () => true);
    let standby: { told: ToldStandby; lent: boolean } | "unknown" | undefined;
    let meanwhile = () => {};
    const names: string[] = [];
    const looked: string[] = [];
    let wakes = () => {};
    let job: object | undefined;
    const next = async (name: string, _ask: Ask, over: AbortSignal | undefined) => {
      names.push(name);
      if (over === undefined) return undefined;
      await new Promise<unknown>((resolve) => {
        over.addEventListener("abort", resolve);
        wakes = () => resolve(undefined);
      });
      return job;
    };
    const certificate = makeCertificate();
    const server = serveRunners({
      ...{ hostname: "127.0.0.1", port: 0, certificate, machines, holdMs: 60_000 },
      ...{ work: { next } as unknown as RunnersWork, push: () => true, pushed: {} as PushedJobs, say: () => {} },
      ...{ own: () => "mac", router: () => ({ name: "mac", about }), strangers: new Strangers(() => {}) },
      ...{ byName: new ByName(() => ""), codeFor: async () => undefined },
      standby: async (name) => {
        looked.push(name);
        meanwhile();
        return standby;
      },
    });
    const asks = async (says: object) => {
      const over = new AbortController();
      const said = fetch(`https://127.0.0.1:${server.port}/runner/v1/next`, {
        ...{ method: "POST", headers: { authorization: `Bearer ${key}` }, signal: over.signal },
        body: JSON.stringify({ about, free: 1, jobs: [], ...says }),
        tls: { ca: certificate.cert, checkServerIdentity: () => undefined },
      }).then(async (res) => {
        const { standby, lent } = (await res.json()) as { standby?: unknown; lent?: unknown };
        return { standby, lent };
      });
      const first = await Promise.race([said, Bun.sleep(200).then(() => "waits")]);
      over.abort();
      await said.catch(() => {});
      return first;
    };
    try {
      // None there is: what it has of one before is over.
      expect(await asks({ standby: "" })).toBe("waits");
      expect(await asks({ standby: told.id })).toEqual({ standby: null, lent: undefined });
      standby = { told, lent: false };
      expect(await asks({ standby: "" })).toEqual({ standby: told, lent: undefined });
      expect(await asks({ standby: told.id, lent: false })).toBe("waits");
      standby = { told, lent: true };
      expect(await asks({ standby: told.id, lent: false })).toEqual({ standby: undefined, lent: true });
      expect(await asks({ standby: told.id, lent: true })).toBe("waits");
      // Another by the time that the wait ended: it hears of that one with this answer, and not only once it asks again.
      const other = { ...told, id: "f".repeat(told.id.length) };
      const woken = async (has: object, becomes: typeof standby, more = () => {}) => {
        const [asked, before] = [asks(has), names.length];
        await until("it to wait", () => names.length > before);
        standby = becomes;
        more();
        wakes();
        return asked;
      };
      expect(await woken({ standby: told.id, lent: true }, { told: other, lent: true })).toEqual({
        standby: other,
        lent: true,
      });
      expect(await woken({ standby: other.id, lent: true }, { told: other, lent: false })).toEqual({
        standby: undefined,
        lent: undefined,
      });
      expect(await woken({ standby: other.id, lent: false }, undefined)).toEqual({ standby: null, lent: undefined });
      // With a job it is answered at once.
      job = { id: "j1" };
      expect(await woken({ standby: "" }, { told, lent: false })).toEqual({ standby: undefined, lent: undefined });
      job = undefined;
      standby = { told, lent: true };
      // One that doesn't ask it, or is from before this, hears nothing of it.
      expect([await asks({}), await asks({ standby: true })]).toEqual(["waits", "waits"]);
      // Nothing is known of it yet: what the machine has holds.
      standby = "unknown";
      expect(await asks({ standby: told.id, lent: true })).toBe("waits");
      expect(await asks({ standby: told.id, lent: true, wait: false })).toEqual({
        standby: undefined,
        lent: undefined,
      });
      // Named otherwise while that was asked for, it asks as who it is now.
      names.length = 0;
      meanwhile = () => void machines.change("phone", { name: "pixel" });
      expect(await asks({ standby: told.id })).toBe("waits");
      expect(names).toEqual(["pixel"]);
      meanwhile = () => {};
      // And while it waited: which standby it has is looked up by the name that it has by then.
      looked.length = 0;
      await woken({ standby: told.id, lent: true }, { told, lent: true }, () =>
        machines.change("pixel", { name: "tab" }),
      );
      expect(looked).toEqual(["pixel", "tab"]);
      machines.change("tab", { name: "pixel" });
      names.length = 0;
      expect(await asks({ standby: told.id, lent: true })).toBe("waits");
      meanwhile = () => void machines.remove("pixel");
      expect(await asks({ standby: told.id })).toEqual({ standby: undefined, lent: undefined });
      expect(names).toEqual(["pixel"]);
    } finally {
      await server.stop();
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe("a machine whose user has it run its router's standby's jobs too", () => {
  let root: string;
  let agents: Agent[];
  let told: Told;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "tl-told-"));
    agents = [];
    told = new Told(HASH);
  });
  afterEach(async () => {
    await Promise.all(agents.map((agent) => agent.stop()));
    await told.server.stop(true);
    rmSync(root, { recursive: true, force: true });
  });
  const home = (name: string) => join(root, name);
  const starts = (name: string, more: object = {}) => {
    const network = { name, addresses: async () => [], holdMs: 100, retryMs: 10, listenAgainMs: 20 };
    agents.push(startAgent({ dir: home(name), targets: [], network, ...more }));
  };
  async function towerline(name: string, ...args: string[]) {
    let out = "";
    const sys = { ...realSystem(), env: { TOWERLINE_HOME: home(name) }, terminal: () => false };
    const code = await cli(args, { out: (t) => (out += t), err: (t) => (out += t) }, sys);
    expect([code, code === 0 ? "" : out]).toEqual([0, ""]);
    return out;
  }
  /** Has the router say how it is now to its starter. */
  const beat = async () => {
    await towerline("mac", "router", "resume");
    return false;
  };
  const kept = (): RouterFile => readRouter(paths(home("phone")).router) as RouterFile;

  it("hears of that one from its router, which tells the standby of it, for as long as that is set", async () => {
    for (const project of ["web", "api"]) {
      const folder = join(home("mac"), project);
      mkdirSync(join(folder, ".towerline"), { recursive: true, mode: 0o700 });
      const yml = "sets: { all: [ci/check] }\njobs:\n  ci/check: { run: make }\nwatch: { main: all }\n";
      writeFileSync(join(folder, ".towerline", "towerline.yml"), yml);
      const env = withoutGitEnv(process.env);
      const git = (...args: string[]) => Bun.spawnSync(["git", "-C", folder, ...args], { env });
      git("init", "-q");
      git("remote", "add", "origin", `https://github.com/acme/${project}.git`);
      const its = checkoutsOf(paths(home("mac")).checkouts, project, folder);
      mkdirSync(its, { recursive: true, mode: 0o700 });
      writeFileSync(join(its, REPOSITORY_FILE), JSON.stringify({ project, root: folder }));
    }
    writeFileSync(paths(home("mac")).starter, JSON.stringify({ address: told.address, key: KEY }));
    starts("mac", { branches: { self: ["false"], env: {} } });
    starts("phone");
    await towerline("mac", "config", "set", "listen", `127.0.0.1:${await freePort()}`);
    const code = /towerline join (tl_\S+)/.exec(await towerline("mac", "machines", "add", "phone"))?.[1] as string;
    await towerline("phone", "config", "set", "router", code);
    await until("the phone to be connected", () => told.beats.at(-1)?.standsFor.machines.length === 1 || beat());
    // It asks for none yet: it is told of none, and its router says no more of it than before.
    const phone = (): Partial<OtherMachine> | undefined => told.beats.at(-1)?.standsFor.machines[0];
    expect([kept().standby, phone()?.asks]).toEqual([undefined, undefined]);
    expect(await towerline("phone", "config", "set", "standby", "on")).toContain("\nstandby: on\n");
    await until("the phone to hear of the standby", () => kept().standby !== undefined);
    const its = kept().standby;
    expect(its).toMatchObject({
      ...{ address: told.address, key: await machineKey(HASH, its?.machine ?? "") },
      repositories: [
        { project: "api", repo: API, watch: { main: "all" } },
        { project: "web", repo: WEB, watch: { main: "all" } },
      ],
    });
    expect(statSync(paths(home("phone")).router).mode & 0o777).toBe(0o600);
    expect(readFileSync(paths(home("phone")).router, "utf8")).not.toContain(KEY);
    // The starter hears which of its router's machines that is.
    await beat();
    expect(phone()).toMatchObject({ name: "phone", asks: its?.machine as string, projects: null });
    // Of the repositories whose jobs it may have alone; and that it rests is its standby's to know too.
    await towerline("mac", "machines", "limit", "phone", WEB);
    await until("the phone to hear of its limit", () => kept().standby?.repositories.length === 1);
    expect(kept().standby?.repositories[0]?.repo).toBe(WEB);
    await towerline("mac", "machines", "slots", "phone", "1");
    await towerline("mac", "machines", "pause", "phone");
    await beat();
    expect(phone()).toMatchObject({ paused: true, most: 1, projects: [WEB] });
    // One that is paused stands in for nobody.
    await towerline("mac", "router", "pause");
    await until("the phone to hear of none", () => kept().standby === undefined);
    await towerline("mac", "router", "resume");
    await until("the phone to hear of it again", () => kept().standby?.machine === its?.machine);
    // The router's agent starts again, and no starter answers it: the phone keeps what it heard, as it is for such a time.
    const [mac] = agents.splice(0, 1);
    await mac?.stop();
    told.answers = [new Error("no")];
    const before = told.beats.length;
    starts("mac", { branches: { self: ["false"], env: {} } });
    await until("it to ask its starter", () => told.beats.length > before);
    await until("the phone to be there", async () => {
      const { machines } = JSON.parse(await towerline("mac", "machines", "--json")) as MachinesView;
      return machines.some((machine) => machine.name === "phone" && machine.connected);
    });
    await Bun.sleep(500);
    expect(kept().standby?.machine).toBe(its?.machine as string);
    told.answers = [{}];
    expect(await towerline("phone", "config", "unset", "standby")).toContain("\nstandby: off (the default)\n");
    await until("the phone to forget it", () => kept().standby === undefined);
    await beat();
    expect(phone()?.asks).toBeUndefined();
  }, 60_000);
});
