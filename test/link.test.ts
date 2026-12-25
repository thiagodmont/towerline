import { describe, expect, it } from "bun:test";
import type { AddressInfo } from "node:net";
import { createServer, type SecureVersion } from "node:tls";
import { makeCertificate } from "../src/certificate.ts";
import { ask, reason } from "../src/link.ts";

describe("what a runner asks its router", () => {
  it("goes over TLS 1.3, and to no router that speaks only an older one", async () => {
    const { cert, key } = await makeCertificate();
    /** What a router that speaks one version alone is asked, or that it was refused. */
    const asked = async (version: SecureVersion) => {
      const got: string[] = [];
      const server = createServer({ cert, key, minVersion: version, maxVersion: version }, (socket) => {
        socket.on("error", () => {});
        socket.once("data", (data) => {
          got.push(data.toString().split("\r\n")[0] as string);
          socket.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}");
        });
      });
      server.on("tlsClientError", () => {});
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const address = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const said = await ask({ address, cert }, "/next", {}, AbortSignal.timeout(5000), "Bearer k").then(
          (res) => res.status,
          () => "refused",
        );
        return { said, got };
      } finally {
        server.close();
      }
    };
    // The same router but for its version: refused for that alone, and never sent the key.
    expect(await asked("TLSv1.3")).toEqual({ said: 200, got: ["POST /runner/v1/next HTTP/1.1"] });
    expect(await asked("TLSv1.2")).toEqual({ said: "refused", got: [] });
  });

  it("says why it fails in words of ours", async () => {
    const why = (code: string, message = "Unable to connect. Is the computer able to access the url?") =>
      reason(Object.assign(new Error(message), { code }));
    // As `fetch` says it, not made up here: Bun has changed the name it gives this.
    const port = await new Promise<number>((resolve) => {
      const server = createServer().listen(0, "127.0.0.1", () => {
        const { port } = server.address() as AddressInfo;
        server.close(() => resolve(port));
      });
    });
    const router = { address: `https://127.0.0.1:${port}`, cert: (await makeCertificate()).cert };
    const refused = await ask(router, "/next", {}, AbortSignal.timeout(5000)).then(
      () => undefined,
      (error) => error as Error,
    );
    expect(reason(refused as Error)).toBe("nothing listens there");
    expect(why("ECONNRESET")).toBe("the connection was closed");
    for (const code of ["EHOSTUNREACH", "ENETUNREACH", "EHOSTDOWN", "ENETDOWN", "ETIMEDOUT"]) {
      expect(why(code)).toBe("it can't be reached from here");
    }
    expect(why("ENOTFOUND", "getaddrinfo ENOTFOUND mac")).toBe("getaddrinfo ENOTFOUND mac");
    expect(why("X", "It broke. For more information, pass `verbose: true`")).toBe("It broke");
  });
});
