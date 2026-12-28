import { afterEach, describe, expect, it } from "bun:test";
import { makeCertificate, TLS_1_3 } from "../src/certificate.ts";
import { askStarter, pinnedOf } from "../src/starterlink.ts";

const own = makeCertificate();
const other = makeCertificate();
const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop(true);
});

/** A starter with this certificate: what it was asked, and where it is. */
function starter({ cert, key } = own) {
  const asked: string[] = [];
  const server = Bun.serve({
    ...{ hostname: "127.0.0.1", port: 0, tls: { cert, key, ...TLS_1_3 } },
    fetch(request) {
      asked.push(`${request.method} ${new URL(request.url).pathname} ${request.headers.get("authorization")}`);
      return new Response("here", { headers: { location: "/other" } });
    },
  });
  servers.push(server);
  return { asked, address: `https://127.0.0.1:${server.port}`, end: () => server.stop(true) };
}

const asks = (addresses: string[], cert?: string) =>
  askStarter({ address: addresses[0] as string, ...(cert === undefined ? {} : { cert, addresses }) }, "/beat", {
    headers: { authorization: "Bearer k" },
    signal: AbortSignal.timeout(5000),
  });

describe("a starter on a machine of the user's", () => {
  it("is found at any of its addresses, by its certificate, and asked there from then on", async () => {
    const [its, another] = [starter(), starter(other)];
    const all = ["https://127.0.0.1:9", another.address, its.address];
    for (let i = 0; i < 2; i++) expect(await (await asks(all, own.cert)).text()).toBe("here");
    expect(its.asked).toEqual(["GET /beat Bearer k", "GET /beat Bearer k"]);
    // It is at another now: the one that finds it gone says so, and the next one looks again.
    await its.end();
    const now = starter();
    await expect(asks([...all, now.address], own.cert)).rejects.toThrow();
    expect(await (await asks([...all, now.address], own.cert)).text()).toBe("here");
    expect([now.asked.length, another.asked]).toEqual([1, []]);
    // One that is given up already looks at none: not for the time that an address has to answer.
    const at = { address: now.address, cert: other.cert, addresses: [now.address] };
    await expect(askStarter(at, "/beat", { signal: AbortSignal.abort(new Error("given up")) })).rejects.toThrow(
      "given up",
    );
  });

  it("is told nothing when it shows another certificate, though it had that address before", async () => {
    const its = starter();
    await asks([its.address], own.cert);
    await its.end();
    const port = Number(new URL(its.address).port);
    const asked: string[] = [];
    servers.push(
      Bun.serve({
        ...{ hostname: "127.0.0.1", port, tls: { cert: other.cert, key: other.key } },
        fetch(request) {
          asked.push(request.url);
          return new Response("not it");
        },
      }),
    );
    await expect(asks([its.address], own.cert)).rejects.toThrow();
    await expect(asks([its.address], own.cert)).rejects.toThrow("another machine answers there");
    // Nor is one that no authority vouches for, where none was said, whatever the environment has.
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
    try {
      await expect(asks([its.address])).rejects.toThrow();
    } finally {
      delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    }
    expect(asked).toEqual([]);
  });

  it("is said with its certificate and all its addresses, or as any site", () => {
    const address = "https://192.168.1.10:7433";
    const is = { address, cert: own.cert, addresses: [address, "https://100.64.0.1:7433"] };
    expect(pinnedOf({ address })).toEqual({});
    expect(pinnedOf(is)).toEqual({ cert: own.cert, addresses: is.addresses });
    for (const [wrong, why] of [
      [{ cert: undefined }, "are of a machine with a `cert`"],
      [{ cert: "x" }, "is the starter's certificate"],
      [{ cert: 1 }, "is the starter's certificate"],
      [{ addresses: undefined }, "says where the starter may be"],
      [{ addresses: ["https://100.64.0.1:7433"] }, "`address` too"],
      [{ addresses: Array(9).fill(address) }, "8 at most"],
      [{ addresses: [address, "http://100.64.0.1:7433"] }, "over https"],
      [{ addresses: [address, "https://100.64.0.1:7433/x"] }, "over https"],
      [{ addresses: [address, 1] }, "over https"],
    ] as const)
      expect(pinnedOf({ ...is, ...wrong })).toContain(why);
  });
});
