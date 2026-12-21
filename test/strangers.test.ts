import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:tls";
import { type Certificate, makeCertificate } from "../src/certificate.ts";
import { type About, Machines, MOST_SLOTS, parseAbout } from "../src/machines.ts";
import { RUNNER_API, type RunnersServer, serveRunners } from "../src/runners.ts";
import { JOIN_BYTES, MOST_FROM_ONE, MOST_JOINS, MOST_KNOWN, MOST_SAID, Strangers, sourceOf } from "../src/strangers.ts";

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

  it("keeps no one out by joins it doesn't finish: the oldest gives way", async () => {
    const strangers = new Strangers(() => {});
    const ended: string[] = [];
    /** A join that never comes whole: it ends only when another takes its place. */
    const stalls = (source: string, name = source) =>
      strangers.reading(
        source,
        (over) =>
          new Promise<void>((resolve) =>
            over.addEventListener("abort", () => {
              ended.push(name);
              resolve();
            }),
          ),
      );
    const held = [stalls("192.0.2.1", "a"), stalls("192.0.2.1", "b"), stalls("192.0.2.1", "c")];
    expect(ended).toEqual(["a"]);
    for (let i = 0; i < MOST_JOINS - 2; i++) stalls(`10.0.0.${i}`);
    expect(ended).toEqual(["a"]);
    // All of them full: a machine from anywhere is read at once, in the oldest one's place.
    expect(await strangers.reading("192.0.2.9", async () => "read")).toBe("read");
    expect(ended).toEqual(["a", "b"]);
    await Promise.all(held.slice(0, 2));
    // One that fails gives its place back too.
    await expect(strangers.reading("192.0.2.9", () => Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(ended).toHaveLength(2);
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
    asked = [];
    server = serve();
  });
  afterEach(async () => {
    await server.stop();
    rmSync(root, { recursive: true, force: true });
  });
  const ask = (path: string, body: string | ReadableStream, by?: string | AbortSignal) =>
    fetch(`https://127.0.0.1:${server.port}${RUNNER_API}/${path}`, {
      method: "POST",
      body,
      keepalive: false,
      ...(typeof by === "string" ? { headers: { authorization: `Bearer ${by}` } } : by ? { signal: by } : {}),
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

  it("lets the owner's machine join while another place's, or its own, never finish or fail", async () => {
    await server.stop();
    server = serve(5000);
    for (let i = 0; i < 20; i++) expect((await joins("0".repeat(32))).status).toBe(401);
    const leave = new AbortController();
    const mute = () =>
      ask("join", new ReadableStream({ start: (to) => to.enqueue(new Uint8Array([123])) }), leave.signal);
    const held = Array.from({ length: 16 }, () =>
      mute().then(
        (r) => r.status,
        () => "hung up",
      ),
    );
    await Bun.sleep(200);
    expect((await joins(machines.code("phone").code)).status).toBe(200);
    leave.abort();
    const ends = await Promise.all(held);
    // All but the last two gave way to those after them.
    expect(ends.filter((end) => end === 413).length).toBeGreaterThanOrEqual(ends.length - MOST_FROM_ONE);
    expect((await joins(machines.code("laptop").code)).status).toBe(200);
    expect(said).toContain("refused a machine at 127.0.0.1: the body is too long, or didn't come whole in time");
  });

  it("gives a machine no more jobs for the free slots it hasn't", async () => {
    const { key } = machines.join(machines.code("phone").code, about) as { key: string };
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
  it("has slots to a point: one that says more is taken to have that many", () => {
    const many = { ...about, slots: Number.MAX_SAFE_INTEGER, used: Number.MAX_SAFE_INTEGER };
    expect(parseAbout(many)).toEqual({ ...about, slots: MOST_SLOTS, used: MOST_SLOTS });
  });
});
