import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:tls";
import { type Certificate, makeCertificate } from "../src/certificate.ts";
import { type About, Machines, MOST_SLOTS, parseAbout } from "../src/machines.ts";
import { RUNNER_API, type RunnersServer, serveRunners } from "../src/runners.ts";
import { JOIN_BYTES, MOST_JOINS, MOST_SAID, MOST_SOURCES, MOST_TRIES, Strangers, sourceOf } from "../src/strangers.ts";

const about: About = { version: "1.0.0", system: "linux", arch: "arm64", slots: 1, used: 0, running: [] };

describe("a source that is refused", () => {
  it("is counted by its address, or by its network's when it has many", () => {
    expect(sourceOf("192.0.2.7")).toBe("192.0.2.7");
    expect(sourceOf("::ffff:192.0.2.7")).toBe("192.0.2.7");
    expect(sourceOf("2001:DB8:0:1::7")).toBe("2001:db8:0:1::/64");
    expect(sourceOf("2001:db8:0:1:ffff:1:2:3")).toBe("2001:db8:0:1::/64");
    expect(sourceOf("fe80::1%en0")).toBe("fe80:0:0:0::/64");
    expect(sourceOf("::1")).toBe("0:0:0:0::/64");
  });

  it("has a few tries a minute, which are no one else's", () => {
    let now = 0;
    const strangers = new Strangers(
      () => {},
      () => now,
    );
    for (let i = 0; i < MOST_TRIES; i++) {
      expect(strangers.may("192.0.2.1")).toBe(true);
      strangers.failed("192.0.2.1", "no");
    }
    expect(strangers.may("192.0.2.1")).toBe(false);
    expect(strangers.may("192.0.2.2")).toBe(true);
    now = 60_000;
    expect(strangers.may("192.0.2.1")).toBe(true);
    // Its next minute is counted from there.
    strangers.failed("192.0.2.1", "no");
    expect(strangers.may("192.0.2.1")).toBe(true);
  });

  it("is said once an hour, and many take neither the log nor the memory", () => {
    let now = 0;
    const said: string[] = [];
    const strangers = new Strangers(
      (line) => said.push(line),
      () => now,
    );
    // A removed machine asks for as long as it runs.
    for (let i = 0; i < 100; i++) strangers.unknown("192.0.2.1");
    expect(said).toEqual(["refused a machine at 192.0.2.1: its key is no machine's (removed?)"]);
    for (let i = 0; i < MOST_TRIES; i++) strangers.failed("first", "no");
    for (let i = 0; i < MOST_SOURCES; i++) strangers.failed(`10.0.${i >> 8}.${i & 255}`, "no");
    expect(said).toHaveLength(MOST_SAID);
    // The oldest was forgotten: what is kept has an end.
    expect(strangers.may("first")).toBe(true);
    now = 3600_000;
    strangers.unknown("192.0.2.1");
    expect(said).toHaveLength(MOST_SAID + 1);
  });
});

describe("the runners' server", () => {
  let root: string;
  let certificate: Certificate;
  let machines: Machines;
  let server: RunnersServer;
  let said: string[];
  const serve = (joinMs = 200) =>
    serveRunners({
      hostname: "127.0.0.1",
      port: 0,
      certificate,
      machines,
      work: { next: async () => undefined, report: () => ({}), bundle: () => undefined } as never,
      push: () => true,
      router: () => ({ name: "mac", about }),
      say: (line) => said.push(line),
      holdMs: 50,
      joinMs,
    });
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "tl-strangers-"));
    certificate = makeCertificate();
    machines = new Machines(join(root, "machines.json"));
    said = [];
    server = serve();
  });
  afterEach(async () => {
    await server.stop();
    rmSync(root, { recursive: true, force: true });
  });
  const ask = (path: string, body: string | ReadableStream, key?: string) =>
    fetch(`https://127.0.0.1:${server.port}${RUNNER_API}/${path}`, {
      method: "POST",
      body,
      keepalive: false,
      ...(key === undefined ? {} : { headers: { authorization: `Bearer ${key}` } }),
      tls: { ca: certificate.cert, checkServerIdentity: () => undefined },
    });
  const joins = (code: string) => ask("join", JSON.stringify({ code, about }));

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

  it("reads little of a machine with no key: not a long body, nor one with no end, nor one that doesn't come", async () => {
    expect((await ask("join", "x".repeat(JOIN_BYTES + 1))).status).toBe(413);
    let sent = 0;
    const endless = new ReadableStream({
      async pull(to) {
        sent += 4096;
        to.enqueue(new Uint8Array(4096));
        await Bun.sleep(1);
      },
    });
    expect((await ask("join", endless)).status).toBe(413);
    expect(sent).toBeLessThan(1024 * 1024);
    const mute = new ReadableStream({ start: (to) => to.enqueue(new Uint8Array([123])) });
    expect((await ask("join", mute)).status).toBe(413);
    // With no key, the other paths read none of it.
    expect((await ask("next", "x".repeat(1024 * 1024))).status).toBe(401);
  });

  it("refuses more tries from one place for a while, but none of a machine that has a key", async () => {
    const { key } = machines.join(machines.code("phone").code, about) as { key: string };
    const { code } = machines.code("laptop");
    for (const wrong of ["{", "{}", JSON.stringify({ code: "x", about: {} })]) await ask("join", wrong);
    for (let i = 3; i < MOST_TRIES; i++) expect((await joins("0".repeat(32))).status).toBe(401);
    const refused = await joins(code);
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: "too many tries from there: wait a minute" });
    expect((await ask("next", JSON.stringify({ about, free: 1, jobs: [] }), key)).status).toBe(200);
    // The good code wasn't spent.
    expect(machines.join(code, about)?.name).toBe("laptop");
  });

  it("reads a few joins at once", async () => {
    await server.stop();
    server = serve(1500);
    const mute = () => ask("join", new ReadableStream({ start: (to) => to.enqueue(new Uint8Array([123])) }));
    const held = Array.from({ length: MOST_JOINS }, mute);
    // Until they were all heard: fewer times than one place may try.
    let status = 401;
    for (let i = 0; i < 5 && status === 401; i++) {
      await Bun.sleep(150);
      status = (await ask("join", JSON.stringify({ about }))).status;
    }
    expect(status).toBe(503);
    expect((await Promise.all(held)).every((r) => r.status === 413)).toBe(true);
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
    ]);
    for (const secret of [code, joined.key]) expect(said.join("\n")).not.toContain(secret);
  });
});

describe("what a machine says of itself", () => {
  it("has slots to a point: one that says more is taken to have that many", () => {
    const many = { ...about, slots: Number.MAX_SAFE_INTEGER, used: Number.MAX_SAFE_INTEGER };
    expect(parseAbout(many)).toEqual({ ...about, slots: MOST_SLOTS, used: MOST_SLOTS });
  });
});
