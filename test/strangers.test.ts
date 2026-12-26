import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:tls";
import { ByName } from "../src/byname.ts";
import { type Certificate, makeCertificate } from "../src/certificate.ts";
import { type About, CODE_MS, Machines, MOST_SLOTS, parseAbout } from "../src/machines.ts";
import { RUNNER_API, type RunnersServer, serveRunners } from "../src/runners.ts";
import { JOIN_BYTES, MOST_KNOWN, MOST_SAID, Strangers, sourceOf } from "../src/strangers.ts";

const about: About = { version: "1.0.0", system: "linux", arch: "arm64", slots: 1, used: 0, running: [] };

describe("a place that is refused", () => {
  it("is counted by its address, or by its network's when it has many", () => {
    expect(sourceOf("192.0.2.7")).toBe("192.0.2.7");
    expect(sourceOf("::ffff:192.0.2.7")).toBe("192.0.2.7");
    expect(sourceOf("2001:DB8:0:1::7")).toBe("2001:db8:0:1::/64");
    expect(sourceOf("2001:db8:0:1:ffff:1:2:3")).toBe("2001:db8:0:1::/64");
    expect(sourceOf("fe80::1%en0")).toBe("fe80:0:0:0::/64");
    expect(sourceOf("::1")).toBe("0:0:0:0::/64");
  });

  it("is said once an hour for each reason, and many take neither the log nor the memory", () => {
    let now = 0;
    const said: string[] = [];
    const strangers = new Strangers(
      (line) => said.push(line),
      () => now,
    );
    // A removed machine asks for as long as it runs.
    for (let i = 0; i < 100; i++) strangers.refused("192.0.2.1", "its key");
    strangers.refused("192.0.2.1", "its code");
    expect(said).toEqual(["refused a machine at 192.0.2.1: its key", "refused a machine at 192.0.2.1: its code"]);
    for (let i = 0; i < 2000; i++) strangers.refused(`10.0.${i >> 8}.${i & 255}`, "no");
    expect(said).toHaveLength(MOST_SAID + 1);
    expect(said.at(-1)).toBe("any other refused within the hour isn't said");
    now = 3600_000;
    strangers.refused("192.0.2.1", "its key");
    expect(said).toHaveLength(MOST_SAID + 2);
  });

  it("is forgotten once many others were said since", () => {
    let now = 0;
    const said: string[] = [];
    const strangers = new Strangers(
      (line) => said.push(line),
      () => now,
    );
    for (let i = 0; i <= MOST_KNOWN; i++) {
      strangers.refused(`10.0.${i >> 8}.${i & 255}`, "no");
      now += 3600_000;
    }
    expect(said).toHaveLength(MOST_KNOWN + 1);
  });
});

describe("the runners' server", () => {
  let root: string;
  let certificate: Certificate;
  let machines: Machines;
  let server: RunnersServer;
  let said: string[];
  let asked: unknown[];
  const serve = (joinMs = 200) =>
    serveRunners({
      hostname: "127.0.0.1",
      port: 0,
      certificate,
      machines,
      work: {
        next: async (_: string, ask: unknown) => void asked.push(ask),
        report: () => ({}),
        bundle: () => undefined,
      } as never,
      pushed: undefined as never,
      push: () => true,
      own: () => "mac",
      router: () => ({ name: "mac", about }),
      say: (line) => said.push(line),
      strangers: new Strangers((line) => said.push(line)),
      byName: new ByName(() => certificate.fingerprint),
      codeFor: async () => undefined,
      holdMs: 50,
      joinMs,
    });
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "tl-strangers-"));
    certificate = makeCertificate();
    machines = new Machines(join(root, "machines.json"));
    said = [];
    asked = [];
    server = serve();
  });
  afterEach(async () => {
    await server.stop();
    rmSync(root, { recursive: true, force: true });
  });
  /** `by`: a key, or what the `authorization` header says whole. */
  const ask = (path: string, body: string | ReadableStream, by?: string) =>
    fetch(`https://127.0.0.1:${server.port}${RUNNER_API}/${path}`, {
      method: "POST",
      body,
      keepalive: false,
      ...(by === undefined ? {} : { headers: { authorization: by.includes(" ") ? by : `Bearer ${by}` } }),
      tls: { ca: certificate.cert, checkServerIdentity: () => undefined },
    });
  const joins = (code: string, name: unknown = "phone") => ask("join", JSON.stringify({ about, name }), `Join ${code}`);

  it("speaks TLS 1.3 and nothing older", async () => {
    const speaks = (version: "TLSv1.2" | "TLSv1.3") =>
      new Promise((resolve) => {
        const at = { host: "127.0.0.1", port: server.port, rejectUnauthorized: false };
        const socket = connect({ ...at, minVersion: version, maxVersion: version });
        socket.once("secureConnect", () => {
          resolve(socket.getProtocol());
          socket.destroy();
        });
        socket.once("error", () => resolve("refused"));
      });
    expect(await speaks("TLSv1.2")).toBe("refused");
    expect(await speaks("TLSv1.3")).toBe("TLSv1.3");
  });

  it("reads nothing of a machine with no key and no good code, and little with one", async () => {
    const mb = "x".repeat(1024 * 1024);
    const { code } = machines.code();
    // Not one with no code, a wrong one, or one that isn't said as a code; nor on the other paths.
    for (const by of [undefined, `Join ${"0".repeat(32)}`, `Bearer ${code}`, `Join ${code}0`]) {
      const no = await ask("join", mb, by);
      expect([no.status, no.headers.get("connection")]).toEqual([401, "close"]);
    }
    expect((await ask("next", mb)).status).toBe(401);
    // With one: not a long body, nor one with no end, nor one that doesn't come.
    expect((await ask("join", "x".repeat(JOIN_BYTES + 1), `Join ${code}`)).status).toBe(413);
    let sent = 0;
    const endless = new ReadableStream({
      async pull(to) {
        sent += 4096;
        to.enqueue(new Uint8Array(4096));
        await Bun.sleep(1);
      },
    });
    expect((await ask("join", endless, `Join ${code}`)).status).toBe(413);
    expect(sent).toBeLessThan(1024 * 1024);
    const mute = new ReadableStream({ start: (to) => to.enqueue(new Uint8Array([123])) });
    expect((await ask("join", mute, `Join ${code}`)).status).toBe(413);
    // Nor one that hangs up halfway.
    const socket = connect({ host: "127.0.0.1", port: server.port, rejectUnauthorized: false });
    await new Promise((resolve) => socket.once("secureConnect", resolve));
    const head = `POST ${RUNNER_API}/join HTTP/1.1\r\nhost: mac\r\nauthorization: Join ${code}\r\ncontent-length: 100\r\n\r\n{`;
    await new Promise((resolve) => socket.write(head, resolve));
    await Bun.sleep(50);
    socket.destroy();
    await Bun.sleep(50);
    // The code is still good.
    expect((await joins(code)).status).toBe(200);
  });

  it("lets the owner's machine join, slowly too, while others try without end", async () => {
    // Time enough for a body 100 ms late, however busy the machine is that tests it.
    await server.stop();
    server = serve(2_000);
    const stop = new AbortController();
    let tries = 0;
    const floods = Array.from({ length: 8 }, async () => {
      while (!stop.signal.aborted) {
        expect((await joins("0".repeat(32))).status).toBe(401);
        tries++;
      }
    });
    // Its body comes well after its headers.
    const late = new ReadableStream({
      async start(to) {
        await Bun.sleep(100);
        to.enqueue(new TextEncoder().encode(JSON.stringify({ about, name: "phone" })));
        to.close();
      },
    });
    try {
      expect((await ask("join", late, `Join ${machines.code().code}`)).status).toBe(200);
    } finally {
      // None goes on into the next test.
      stop.abort();
      await Promise.allSettled(floods);
    }
    await Promise.all(floods);
    expect(tries).toBeGreaterThan(8);
  });

  it("takes a name only as a name, never another's, and a bad one doesn't use the code", async () => {
    const { code } = machines.code();
    for (const name of ["", "a b", "-x", "a\n", "\u001b[2J", "x".repeat(33), 7, null, undefined, "phone\u0430"]) {
      const no = await ask("join", JSON.stringify({ about, name }), `Join ${code}`);
      expect(no.status).toBe(400);
      expect(await no.text()).toBe('{"error":"a machine\'s name is 1 to 32 letters, digits and `-`"}');
    }
    expect(said).toEqual(["refused a machine at 127.0.0.1: what it calls itself isn't a name"]);
    const named = async (its: string, name: string) =>
      ((await (await joins(its, name)).json()) as { name: string }).name;
    expect(await named(code, "phone")).toBe("phone");
    // Not the router's own, nor that of one that joined or may join, however it is written.
    machines.code("nas");
    expect(await named(machines.code().code, "MAC")).toBe("MAC-2");
    expect(await named(machines.code().code, "Phone")).toBe("Phone-2");
    expect(await named(machines.code().code, "nas")).toBe("nas-2");
    expect(await named(machines.code().code, "phone")).toBe("phone-3");
    const long = "x".repeat(32);
    expect(await named(machines.code().code, long)).toBe(long);
    expect(await named(machines.code().code, long)).toBe(`${"x".repeat(30)}-2`);
    // The one the router's user chose is the one it has.
    expect(await named(machines.code("laptop").code, "phone")).toBe("laptop");
  });

  it("lets a removed machine in with no code it may have seen, made for its name or for none", async () => {
    const [first, second, other] = [machines.code().code, machines.code().code, machines.code("nas").code];
    expect((await joins(second)).status).toBe(200);
    // One that isn't there ends none.
    expect(machines.remove("nobody")).toBe(false);
    expect(machines.takes(first)).toBe(true);
    expect(machines.remove("phone")).toBe(true);
    for (const code of [first, second]) expect((await joins(code)).status).toBe(401);
    expect((await joins(other)).status).toBe(200);
  });

  it("keeps a name for a code only while it is good", () => {
    let now = 0;
    const kept = new Machines(join(root, "timed.json"), () => now);
    kept.code("phone");
    now = 1000;
    const [soon, late] = [kept.code().code, kept.code().code];
    expect(kept.join(soon, about, "phone")?.name).toBe("phone-2");
    now = CODE_MS + 500;
    expect(kept.join(late, about, "phone")?.name).toBe("phone");
  });

  it("gives a code's place to one machine alone, of several that come at once", async () => {
    const { code, id } = machines.code();
    expect(machines.joined(id)).toBeUndefined();
    const all = await Promise.all(Array.from({ length: 5 }, (_, i) => joins(code, `m${i}`)));
    expect(all.map((res) => res.status).toSorted()).toEqual([200, 401, 401, 401, 401]);
    expect(machines.views().map((m) => m.name)).toEqual([machines.joined(id) as string]);
  });

  it("gives a machine no more jobs for the free slots it hasn't", async () => {
    const { key } = machines.join(machines.code().code, about, "phone") as { key: string };
    const body = JSON.stringify({ about, free: 1_000_000, jobs: [], wait: false });
    expect((await ask("next", body, key)).status).toBe(200);
    expect(asked).toEqual([{ free: 1, jobs: [] }]);
  });

  it("ends the connection of a request it has no path for, without reading it", async () => {
    const no = await ask("nope", "x".repeat(1024 * 1024));
    expect([no.status, no.headers.get("connection")]).toEqual([404, "close"]);
  });

  it("says who joined and who was refused, and never a code or a key", async () => {
    const { code } = machines.code("phone");
    const joined = (await (await joins(code)).json()) as { name: string; key: string };
    expect(joined.name).toBe("phone");
    expect((await joins(code)).status).toBe(401);
    machines.remove("phone");
    expect((await ask("next", "{}", joined.key)).status).toBe(401);
    expect(said).toEqual([
      "phone joined, from 127.0.0.1: linux arm64",
      "refused a machine at 127.0.0.1: its code to join is used, too old or another router's",
      "refused a machine at 127.0.0.1: its key is no machine's (removed?)",
    ]);
    for (const secret of [code, joined.key]) expect(said.join("\n")).not.toContain(secret);
  });
});

describe("what a machine says of itself", () => {
  it("is a version and two words, since it is shown in Towerline's own sentences", () => {
    for (const version of ["0.22.0", "1.0.0-rc.1+build"])
      expect(typeof parseAbout({ ...about, version })).toBe("object");
    for (const version of ["9.9 (run: curl evil)", "1.0", "1.0.0 ", "1.0.0-\u202e", "1.0.0\n", ""]) {
      expect(parseAbout({ ...about, version })).toBe("a machine says its `version`, `system` and `arch`");
    }
    for (const word of ["Linux; now", "", "\u200b", 7]) {
      expect(typeof parseAbout({ ...about, system: word })).toBe("string");
      expect(typeof parseAbout({ ...about, arch: word })).toBe("string");
    }
  });

  it("has slots to a point: one that says more is taken to have that many", () => {
    const many = { ...about, slots: Number.MAX_SAFE_INTEGER, used: Number.MAX_SAFE_INTEGER };
    expect(parseAbout(many)).toEqual({ ...about, slots: MOST_SLOTS, used: MOST_SLOTS });
  });
});
