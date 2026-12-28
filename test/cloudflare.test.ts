import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { join } from "node:path";
import { CloudflareHost, type Env, installScript, KEYS } from "../src/cloudflare/host.ts";
import worker, { StandbyStarter } from "../src/cloudflare/worker.ts";
import { KEY_VARS } from "../src/routing.ts";
import { SILENT_MS } from "../src/starter.ts";
import { hashOf, machineKey } from "../src/starterapi.ts";
import { Cloudflare } from "./fixtures/cloudflare.ts";

const DAY = 24 * 3600_000;
const START = Date.UTC(2027, 0, 1);

let cloud: Cloudflare;
const env: Env = { KEY_HASH: "", SENT: "s1" };
/** What the web is asked, and what it answers. */
let asked: string[];
let answer: (path: string) => Response;
let web: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;
beforeEach(() => {
  cloud = new Cloudflare();
  setSystemTime(START);
  [asked, answer] = [[], () => Response.json({})];
  web = spyOn(globalThis, "fetch").mockImplementation((async (url: string, { method, headers }: RequestInit) => {
    asked.push(`${method} ${url} ${new Headers(headers).get("authorization")}`);
    return answer(new URL(url).pathname);
  }) as unknown as typeof fetch);
});
afterEach(() => {
  web.mockRestore();
  setSystemTime();
  cloud.db.close();
});
const hostOf = (its: Env = env) => new CloudflareHost(cloud.state, its);
/** Why it failed. */
const whyOf = (work: Promise<unknown>) =>
  work.then(
    () => "it didn't fail",
    (error: Error) => error.message,
  );

describe("the texts that Cloudflare keeps", () => {
  it("are read as they were written, however long and whatever is in them", async () => {
    const host = hostOf();
    // Three bytes each, so that the parts end in the middle of one.
    const long = "€".repeat(800_000);
    for (const text of ["", "one", long, "é", "\u{1F680} two\n"]) {
      await host.write("text", text);
      expect((await host.read("text")) === text).toBe(true);
    }
    await host.write("long", long);
    const parts = cloud.db.query("select name, count(*) as n from texts group by name order by name").all();
    expect(parts).toEqual([
      { name: "long", n: 3 },
      { name: "text", n: 1 },
    ]);
    // It is on the disk before anything goes on: the texts first, then what names them.
    expect(cloud.synced).toBe(6);
    // The object that comes after this one has them.
    expect([await hostOf().read("text"), await hostOf().read("none")]).toEqual(["\u{1F680} two\n", undefined]);
  });

  it("are written whole or not at all", async () => {
    const host = hostOf();
    await host.write("text", "before");
    const { sql } = cloud.state.storage;
    const { exec } = sql;
    let left = 2;
    sql.exec = (query, ...values) => {
      if (query.startsWith("insert") && left-- === 0) throw new Error("the disk is full");
      return exec(query, ...values);
    };
    expect(await whyOf(host.write("text", "x".repeat(3 * 1024 * 1024)))).toBe("the disk is full");
    expect(await host.read("text")).toBe("before");
  });

  it("go but for those named", async () => {
    const host = hostOf();
    for (const name of ["a", "b", "it's"]) await host.write(name, name);
    await host.removeBut(["a", "it's", "never"]);
    expect([await host.read("a"), await host.read("b"), await host.read("it's")]).toEqual(["a", undefined, "it's"]);
  });
});

describe("the alarm at Cloudflare", () => {
  it("rings when it was asked for last, never in the past", async () => {
    const host = hostOf();
    expect(host.now()).toBe(START);
    await host.wake(START + 5000);
    expect(cloud.alarm).toBe(START + 5000);
    await host.wake(START - 5000);
    expect(cloud.alarm).toBe(START);
  });

  it("rings again after a step that was cut short, and not after one that asked for none", async () => {
    const host = hostOf();
    let during: number | undefined;
    await host.rang(async () => void (during = cloud.alarm));
    expect([during, cloud.alarm]).toEqual([START + 20 * 60_000, undefined]);
    await host.rang(() => host.wake(START + 1000));
    expect(cloud.alarm).toBe(START + 1000);
    // The one it asked for is the one that rings now.
    await host.rang(async () => {});
    expect(cloud.alarm).toBeUndefined();
    expect(await whyOf(host.rang(() => Promise.reject(new Error("it was put away"))))).toBe("it was put away");
    expect(cloud.alarm).toBe(START + 20 * 60_000);
  });
});

describe("what a container at Cloudflare starts from", () => {
  const all: Env = { ...env, ...Object.fromEntries(KEYS.map((name) => [name, `secret of ${name}`])) };

  it("has Towerline, git, and the command lines of the providers with a key", () => {
    expect(installScript("0.32.0", env)).toMatchInlineSnapshot(`
      "set -eu
      export DEBIAN_FRONTEND=noninteractive
      apt-get update -qq
      apt-get install -y -qq --no-install-recommends ca-certificates git tini
      npm install --global --no-audit --no-fund --loglevel=error towerline@0.32.0
      [ "$(towerline --version)" = "0.32.0" ]
      rm -rf /tmp/* /var/lib/apt/lists/* /var/cache/apt/archives "$HOME/.npm""
    `);
    expect(installScript("0.32.0", all)).toMatchInlineSnapshot(`
      "set -eu
      export DEBIAN_FRONTEND=noninteractive
      apt-get update -qq
      apt-get install -y -qq --no-install-recommends ca-certificates git tini curl
      npm install --global --no-audit --no-fund --loglevel=error towerline@0.32.0 instabox
      curl -fsSL https://boat.dev/install -o /tmp/boat.sh
      SHELL=/bin/sh sh /tmp/boat.sh </dev/null || true
      BOAT_NO_UPDATE=1 boat --version
      [ "$(towerline --version)" = "0.32.0" ]
      rm -rf /tmp/* /var/lib/apt/lists/* /var/cache/apt/archives "$HOME/.npm""
    `);
    expect(installScript("0.32.0", all)).not.toContain("secret");
    // For one that isn't released: its version is the same as its router's all the same.
    const packages = "https://its.example/a.tgz https://its.example/b.tgz";
    const unreleased = installScript("0.32.0", { ...env, PACKAGES: packages });
    expect(unreleased).toBe(`# as sent: s1\n${installScript("0.32.0", env).replace("towerline@0.32.0", packages)}`);
    // Such an address can have others the next time, unlike a released version.
    expect(installScript("0.32.0", { ...env, SENT: "s2", PACKAGES: packages })).not.toBe(unreleased);
    expect(installScript("0.32.0", { ...env, SENT: "s2" })).toBe(installScript("0.32.0", env));
    // Those whose keys the agent there looks for, by the names that it has for them, and GitHub's.
    expect([...KEYS].map(String).sort()).toEqual(["GH_TOKEN", ...Object.values(KEY_VARS)].sort());
  });

  it("is made once, with no key where others' code is installed, and in a larger one", async () => {
    const host = hostOf(all);
    const ran: [string[], Record<string, string>][] = [];
    cloud.program = (command, its) => {
      ran.push([command, its.env]);
      return "";
    };
    await host.prepare("0.32.0");
    expect(cloud.did).toEqual(["start cloudflare/debian-trixie standard-1", "snapshot towerline-0.32.0-0", "destroy"]);
    expect(cloud.started).toEqual({
      ...{ image: "cloudflare/debian-trixie", instance: "standard-1", entrypoint: ["sleep", "infinity"] },
      ...{ env: { HOME: "/root", TOWERLINE_NOTIFY: "0" }, enableInternet: true },
    });
    expect(ran).toEqual([
      [["true"], { HOME: "/root", TOWERLINE_NOTIFY: "0" }],
      [["sh", "-c", installScript("0.32.0", all)], { HOME: "/root", TOWERLINE_NOTIFY: "0" }],
    ]);
    // The next object knows of it.
    await hostOf(all).prepare("0.32.0");
    expect(cloud.did.length).toBe(3);
  });

  it("is made again for another version, another provider, and each week while its router is there", async () => {
    const made = async (version: string, its: Env) => {
      const before = cloud.snapshots.size;
      await hostOf(its).prepare(version);
      return cloud.snapshots.size - before;
    };
    expect([await made("0.32.0", env), await made("0.33.0", env), await made("0.33.0", all)]).toEqual([1, 1, 1]);
    setSystemTime(START + 6 * DAY);
    expect(await made("0.33.0", all)).toBe(0);
    setSystemTime(START + 7 * DAY);
    expect(await made("0.33.0", all)).toBe(1);
    expect(cloud.db.query("select count(*) as n from snapshots").get()).toEqual({ n: 1 });
  });

  it("is started from however old, by a standby that is needed, until Cloudflare is about to delete it", async () => {
    const starts = async (day: number) => {
      setSystemTime(START + day * DAY);
      const before = cloud.snapshots.size;
      await hostOf().start("0.32.0");
      await hostOf().stop();
      return cloud.snapshots.size - before;
    };
    await hostOf().prepare("0.32.0");
    // Starting from it is using it, and only one that isn't used is deleted.
    expect([await starts(24), await starts(48), await starts(73)]).toEqual([0, 0, 1]);
  });

  it("stays as it was when it can't be made again, while a standby can start from it", async () => {
    await hostOf().prepare("0.32.0");
    cloud.program = (command) => (command[0] === "sh" ? { code: 1, err: "npm is down\n" } : "");
    setSystemTime(START + 8 * DAY);
    await hostOf().prepare("0.32.0");
    expect([cloud.running, cloud.snapshots.size]).toEqual([false, 1]);
    await hostOf().start("0.32.0");
    expect(cloud.started?.containerSnapshot).toEqual({ id: "towerline-0.32.0-0" });
    setSystemTime(START + 33 * DAY);
    expect(await whyOf(hostOf().prepare("0.32.0"))).toEndWith("in a container: npm is down");
    // It is tried each time that it is asked for.
    cloud.program = () => "";
    await hostOf().prepare("0.32.0");
    expect(cloud.snapshots.size).toBe(2);
  });

  it("leaves no container, also when one was cut short as it had made the snapshot", async () => {
    await hostOf().prepare("0.32.0");
    cloud.running = true;
    await hostOf().prepare("0.32.0");
    expect([cloud.running, cloud.snapshots.size]).toEqual([false, 1]);
  });

  it("says why npm installed nothing, which isn't the last that it writes", async () => {
    const said = [
      ...["npm error code ETARGET", "npm error notarget No matching version found for towerline@9.9.9.", "npm notice"],
      "npm error A complete log of this run can be found in: /root/.npm/_logs/x-debug-0.log",
    ];
    cloud.program = (command) => (command[0] === "sh" ? { code: 1, err: `${said.join("\n")}\n` } : "");
    expect(await whyOf(hostOf().prepare("9.9.9"))).toEndWith(
      "container: notarget No matching version found for towerline@9.9.9.",
    );
  });

  it("isn't there when it can't be made, and leaves no container", async () => {
    const host = hostOf();
    cloud.program = (command) => (command[0] === "sh" ? { code: 1, err: "warned\nit broke\n" } : "");
    // One was cut short as it was made.
    cloud.running = true;
    expect(await whyOf(host.prepare("0.32.0"))).toBe("Towerline 0.32.0 couldn't be installed in a container: it broke");
    expect(cloud.did).toEqual(["destroy", "start cloudflare/debian-trixie standard-1", "destroy"]);
    expect([cloud.running, cloud.snapshots.size]).toEqual([false, 0]);
    cloud.program = () => "";
    await host.prepare("0.32.0");
    expect(cloud.snapshots.size).toBe(1);
  });
});

describe("a standby's container at Cloudflare", () => {
  const keyed: Env = { ...env, GH_TOKEN: "gh", CI_BOAT_KEY: "boat" };

  it("starts from what was prepared, with the keys, and waits to be filled", async () => {
    const host = hostOf(keyed);
    await host.prepare("0.32.0");
    cloud.did.length = 0;
    cloud.slow = 2;
    setSystemTime();
    await host.start("0.32.0");
    expect(cloud.did).toEqual(["start towerline-0.32.0-0 basic"]);
    const { entrypoint = [], ...its } = cloud.started ?? {};
    expect(its).toEqual({
      ...{ containerSnapshot: { id: "towerline-0.32.0-0" }, instance: "basic", enableInternet: true },
      ...{ env: { HOME: "/root", TOWERLINE_NOTIFY: "0", GH_TOKEN: "gh", CI_BOAT_KEY: "boat" } },
    });
    expect([cloud.running, cloud.slow, cloud.idle]).toEqual([true, 0, 10 * 60_000]);
    // Its first program goes on once the file is there that `serve` makes.
    let file = "";
    cloud.program = (command) => {
      if (command[0] === "touch") file = command[1] as string;
      return "";
    };
    await host.serve();
    expect(entrypoint.slice(0, 4)).toEqual(["tini", "--", "sh", "-c"]);
    expect(entrypoint[4]).toBe(`until [ -e ${file} ]; do sleep 0.2; done; exec towerline agent`);
    await host.stop();
    await host.stop();
    expect(cloud.did).toEqual(["start towerline-0.32.0-0 basic", "destroy"]);
  });

  it("starts too when nothing was prepared, or for another version", async () => {
    await hostOf().start("0.32.0");
    expect(cloud.did).toEqual([
      ...["start cloudflare/debian-trixie standard-1", "snapshot towerline-0.32.0-0", "destroy"],
      "start towerline-0.32.0-0 basic",
    ]);
  });

  it("is made anew when what it starts from is gone", async () => {
    const host = hostOf();
    await host.prepare("0.32.0");
    cloud.snapshots.clear();
    expect(await whyOf(host.start("0.32.0"))).toBe("the container didn't start: the container isn't running");
    await host.start("0.32.0");
    expect([cloud.running, cloud.snapshots.size]).toEqual([true, 1]);
  });

  it("isn't waited for longer than a minute", async () => {
    const host = hostOf();
    await host.prepare("0.32.0");
    cloud.slow = Number.POSITIVE_INFINITY;
    const starting = whyOf(host.start("0.32.0"));
    await Bun.sleep(10);
    setSystemTime(START + 60_001);
    expect(await starting).toBe("the container didn't start: the container isn't ready");
  });

  it("runs Towerline with what it is given, and says what it wrote or why it failed", async () => {
    const host = hostOf(keyed);
    cloud.running = true;
    const ran: unknown[] = [];
    cloud.program = (command, { input, env }) => {
      ran.push([command, input.length, env]);
      return '{"é":1}';
    };
    const input = "é".repeat(2_000_000);
    expect(await host.run(["standby", "load"], input, 1000)).toBe('{"é":1}');
    await host.run(["standby", "look"], "", 1000);
    // The keys are the agent's alone: what the starter runs beside it needs none.
    const its = { HOME: "/root", TOWERLINE_NOTIFY: "0" };
    expect(ran).toEqual([
      [["towerline", "standby", "load"], input.length, its],
      [["towerline", "standby", "look"], 0, its],
    ]);
    cloud.program = () => ({ code: 1, err: "warned\nit broke\n" });
    expect(await whyOf(host.run(["standby", "look"], "", 1000))).toBe("it broke");
    cloud.program = () => ({ code: 137, err: "" });
    expect(await whyOf(host.run(["standby", "look"], "", 1000))).toBe("`towerline standby look` ended with 137");
  });

  it("gives up a program that takes too long, and one that never says that it ended", async () => {
    const host = hostOf();
    cloud.running = true;
    const stopped = Promise.withResolvers<void>();
    cloud.program = (_, { signal }) => {
      signal.addEventListener("abort", () => stopped.resolve());
      return new Promise(() => {});
    };
    expect(await whyOf(host.run(["standby", "look"], "", 20))).toBe("`towerline standby look` took more than 0.02 s");
    await stopped.promise;
  });

  it("is said not to be there when its Worker has none", async () => {
    const { storage } = cloud.state;
    const host = new CloudflareHost({ storage }, env);
    expect(await whyOf(host.stop())).toBe("the starter was given no container");
  });

  it("lives on when the object before was put away, and its time without a word is said again", () => {
    cloud.running = true;
    hostOf();
    expect(cloud.idle).toBe(10 * 60_000);
  });
});

/** When the token ends. */
const ENDS = Date.UTC(2027, 0, 3, 5);

/** GitHub, of a token that may push and post statuses, and may not start a workflow. */
const mayPost = (path: string): Response => {
  if (path.endsWith("/dispatches")) return new Response("{}", { status: 403 });
  if (path.includes("/statuses/")) return new Response("{}", { status: 422 });
  const headers = { "github-authentication-token-expiration": "2027-01-03 05:00:00 UTC" };
  return Response.json({ permissions: { push: true } }, { headers });
};

describe("the GitHub token of a standby at Cloudflare", () => {
  it("is tried with GitHub's repositories, for workflows too when it is to start them", async () => {
    const repo = "https://github.com/acme/web.git";
    answer = mayPost;
    const its = { ...env, GH_TOKEN: "gh" };
    const far = "https://git.example/a.git";
    expect(await hostOf(its).tries([repo, far])).toEqual({
      ...{ lacks: { [far]: "it is for GitHub's repositories alone" }, ends: ENDS },
    });
    expect(asked.map((line) => line.replace("https://api.github.com/", ""))).toEqual([
      "GET rate_limit Bearer gh",
      "GET repos/acme/web Bearer gh",
      "GET repos/acme/web/branches?per_page=1 Bearer gh",
      `POST repos/acme/web/statuses/${"0".repeat(40)} Bearer gh`,
    ]);
    expect(await hostOf({ ...its, STARTS: "1" }).tries([repo])).toEqual({
      ...{ lacks: { [repo]: "it may not start its workflows (Actions: read and write)" }, ends: ENDS },
    });
    // With none, GitHub refuses what is asked.
    answer = () => new Response("{}", { status: 401 });
    expect((await hostOf().tries([repo])).lacks[repo]).toContain("GitHub refuses it");
  });
});

describe("what Cloudflare runs", () => {
  /** For how long there was a standby: none was. */
  const stood = { month: expect.any(String), ms: 0, before: 0, since: expect.any(Number) };

  const key = "k".repeat(40);
  const ask = (path: string, its: string, body?: unknown) =>
    new Request(`https://standby.example${path}`, {
      headers: { authorization: `Bearer ${its}` },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    });
  const beat = {
    ...{ schema: 1, version: "0.32.0", stand: true, holds: 0 },
    standsFor: {
      router: {},
      machines: [],
      targets: [],
      repositories: [{ repo: "https://github.com/acme/web.git", heads: {} }],
    },
  };
  /** The Worker with its one object, which is made when it is first asked for. */
  const workerOf = async (its: { default: typeof worker; StandbyStarter: typeof StandbyStarter }) => {
    const given = { KEY_HASH: await hashOf(key), SENT: "s1", GH_TOKEN: "gh" };
    const asked: unknown[] = [];
    let object: StandbyStarter | undefined;
    const get = (id: unknown) => {
      asked.push(id);
      object ??= new its.StandbyStarter(cloud.state, given);
      return object;
    };
    const STARTER = { idFromName: (name: string) => name, get };
    return {
      ...{ asked, object: () => object },
      fetch: (request: Request) => its.default.fetch(request, { ...given, STARTER }),
    };
  };

  it("answers the router alone, and wakes its object for no one else", async () => {
    const its = await workerOf({ default: worker, StandbyStarter });
    const strangers = [ask("/beat", "wrong", beat), new Request("https://standby.example/"), ask("/", `${key}x`)];
    for (const request of strangers) {
      const res = await its.fetch(request);
      expect([res.status, await res.text()]).toEqual([404, "not found\n"]);
    }
    expect(its.asked).toEqual([]);
    const res = await its.fetch(ask("/beat", key, beat));
    expect([res.status, await res.json()]).toEqual([200, { schema: 1, yours: true, round: 0, turn: 0, stood }]);
    expect(its.asked).toEqual(["starter"]);
    // One of the router's machines too, with a key that only this router's can have: none stands that it could ask.
    const phone = "a".repeat(32);
    const machine = async (key: string) => {
      const headers = { authorization: `Machine ${phone}.${key}` };
      const body = { method: "POST", headers, body: "{}" };
      return (await its.fetch(new Request("https://standby.example/machine", body))).status;
    };
    expect([await machine("0".repeat(64)), its.asked.length]).toEqual([404, 1]);
    expect([await machine(await machineKey(await hashOf(key), phone)), its.asked.length]).toEqual([204, 2]);
  });

  it("prepares a container while the router is there, and has a standby once it is silent", async () => {
    const its = await workerOf({ default: worker, StandbyStarter });
    const say = async () => (await (await its.fetch(ask("/beat", key, beat))).json()) as Record<string, unknown>;
    const ring = async () => {
      const at = cloud.alarm as number;
      setSystemTime(Math.max(at, Date.now()));
      await its.object()?.alarm();
    };
    const ran: string[] = [];
    let during: number | undefined;
    const looked = { schema: 1, boot: "b", at: 1, logs: {}, takes: true, took: 1, quiet: true };
    cloud.program = (command, { input }) => {
      ran.push(command.slice(0, 3).join(" ").split("\n")[0] as string);
      if (command[0] === "sh") during = cloud.alarm;
      if (command[1] === "standby" && command[2] === "load")
        expect(JSON.parse(input).standsFor).toEqual(beat.standsFor);
      return command[2] === "look" ? JSON.stringify(looked) : "";
    };
    answer = mayPost;
    await say();
    await ring();
    expect([cloud.did.at(-1), during]).toEqual(["destroy", START + 20 * 60_000]);
    expect((await say()).prepared).toEqual({ version: "0.32.0", sent: "s1", keys: { lacks: {}, ends: ENDS } });
    expect(cloud.alarm).toBe(START + SILENT_MS);
    ran.length = 0;
    for (let step = 0; step < 2; step++) await ring();
    expect(ran).toEqual(["true", "towerline standby load", "touch /tmp/towerline-filled", "towerline standby look"]);
    expect(await say()).toMatchObject({ yours: false, round: 1, standby: { since: START + SILENT_MS } });
  });

  it("starts none for a router that has no project for one", async () => {
    const its = await workerOf({ default: worker, StandbyStarter });
    await its.fetch(ask("/beat", key, { ...beat, standsFor: { ...beat.standsFor, repositories: [] } }));
    setSystemTime(START + SILENT_MS);
    await its.object()?.alarm();
    expect([cloud.did, cloud.alarm]).toEqual([[], undefined]);
  });

  it("is one file with nothing in it that Cloudflare hasn't", async () => {
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, "../src/cloudflare/worker.ts")],
      ...{ target: "browser", format: "cjs", external: ["node:*", "bun:*"] },
    });
    const text = await (built.outputs[0] as Blob).text();
    // Neither Bun's nor Node's: what a module of ours would bring along, were it imported for more than its types.
    expect(text.match(/\b(?:Bun|process|require)\b[.(]|["'](?:bun|node):/g)).toBeNull();
    // As a function, so that its lines don't count among those that tests are to run.
    const made = { exports: {} as Parameters<typeof workerOf>[0] };
    new Function("module", "exports", text)(made, made.exports);
    const its = await workerOf(made.exports);
    expect(await (await its.fetch(ask("/beat", key, beat))).json()).toEqual({
      schema: 1,
      yours: true,
      round: 0,
      turn: 0,
      stood,
    });
  });
});
