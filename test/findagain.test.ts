import { describe, expect, it } from "bun:test";
import { createSocket } from "node:dgram";
import { answerRunners, broadcasts, findRouterAgain, MOST_FOUND, proofOf } from "../src/find.ts";
import { until } from "./until.ts";

type Interfaces = ReturnType<typeof import("node:os").networkInterfaces>;
const card = (address: string, netmask: string, internal = false) =>
  ({ family: "IPv4", address, netmask, internal, mac: "", cidr: null }) as never;
/** This machine's networks as the tests have them: its own address, alone on loopback's. */
const loopback = (): Interfaces => ({ lo: [card("127.0.0.1", "255.0.0.0")] });
const KEY = "a".repeat(64);

/** A free UDP port on 127.0.0.1. */
async function freePort(): Promise<number> {
  const socket = createSocket("udp4");
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", () => resolve()));
  const { port } = socket.address();
  socket.close();
  return port;
}

describe("a runner that looks for its router again", () => {
  it("asks on each of its networks but Tailscale's, at its broadcast address", () => {
    const all: Interfaces = {
      en0: [card("192.168.1.23", "255.255.255.0"), card("fe80::1", "ffff:ffff:ffff:ffff::")],
      en1: [card("10.1.2.3", "255.255.252.0")],
      utun4: [card("100.101.102.103", "255.255.255.255")],
      vpn: [card("198.51.100.7", "255.255.255.255")],
      lo0: [card("127.0.0.1", "255.0.0.0", true)],
      link: [card("169.254.3.4", "255.255.0.0")],
    };
    expect(broadcasts(all)).toEqual(["192.168.1.255", "10.1.3.255"]);
    expect(broadcasts(all, ["10.1.2.3"])).toEqual(["10.1.3.255"]);
    expect(broadcasts({ en0: undefined })).toEqual([]);
  });

  it("finds it where only it answers, and proves nothing to another router, nor takes another's answer", async () => {
    const port = await freePort();
    const answers = answerRunners({
      port,
      hosts: ["127.0.0.1"],
      keys: () => ["b".repeat(64), KEY],
      interfaces: loopback,
      at: ["127.0.0.1"],
    });
    await answers.ready;
    try {
      // Waited out each time, as any number may answer: long enough for one that does, on a slow machine.
      const find = (key: string, ports = [port]) => findRouterAgain(key, ports, { to: ["127.0.0.1"], waitMs: 1000 });
      expect(await find(KEY)).toEqual([`127.0.0.1:${port}`]);
      // One whose key it doesn't have: no answer, so nothing to try.
      expect(await find("c".repeat(64))).toEqual([]);
      expect(await find(KEY, [])).toEqual([]);
      expect(await findRouterAgain(KEY, [port], { to: [], waitMs: 400 })).toEqual([]);
    } finally {
      answers.close();
      answers.close();
    }
  });

  it("answers no one off its networks, nor what isn't a question of its runners'", async () => {
    const port = await freePort();
    const elsewhere = (): Interfaces => ({ en0: [card("192.0.2.5", "255.255.255.0")] });
    const off = answerRunners({
      port,
      hosts: ["192.0.2.5"],
      keys: () => [KEY],
      interfaces: elsewhere,
      at: ["127.0.0.1"],
    });
    await off.ready;
    expect(await findRouterAgain(KEY, [port], { to: ["127.0.0.1"], waitMs: 400 })).toEqual([]);
    off.close();
    const every = answerRunners({
      port,
      hosts: ["0.0.0.0"],
      keys: () => [KEY],
      interfaces: loopback,
      at: ["127.0.0.1"],
    });
    await every.ready;
    const ask = createSocket("udp4");
    const heard: string[] = [];
    // From a socket of its own: one bound to a broadcast address would say it came from that address.
    const from: number[] = [];
    ask.on("message", (bytes, info) => {
      heard.push(String(bytes));
      from.push(info.port);
    });
    await new Promise<void>((resolve) => ask.bind(0, "127.0.0.1", () => resolve()));
    const nonce = "1".repeat(32);
    for (const text of [
      `towerline: where is my router\n${nonce}\n${proofOf("d".repeat(64), "find", nonce)}`,
      `towerline: where is my router\nshort\n${proofOf(KEY, "find", "short")}`,
      `towerline: which router is called\n${nonce}\nmac`,
      "x".repeat(600),
    ]) {
      ask.send(text, port, "127.0.0.1");
    }
    ask.send(`towerline: where is my router\n${nonce}\n${proofOf(KEY, "find", nonce)}`, port, "127.0.0.1");
    await until(() => heard.length > 0);
    expect(heard).toEqual([`${nonce}\n${port}\n${proofOf(KEY, "found", nonce, String(port))}`]);
    expect(from).not.toContain(port);
    ask.close();
    every.close();
    // One that can't listen there says nothing, and ends all the same.
    const cant = answerRunners({ port, hosts: ["127.0.0.1"], keys: () => [KEY], at: ["192.0.2.200"] });
    await cant.ready;
    cant.close();
  });

  it("takes only answers proved with its key, for its question, and a few at most", async () => {
    const port = await freePort();
    // Many that answer anything: one with a proof for another port, one for another question, and some right ones.
    const liar = createSocket("udp4");
    liar.on("message", (bytes, from) => {
      const [, nonce] = String(bytes).split("\n") as [string, string];
      const right = (at: number) => `${nonce}\n${at}\n${proofOf(KEY, "found", nonce, String(at))}`;
      liar.send(`${nonce}\n${port}\n${proofOf(KEY, "found", nonce, "1")}`, from.port, from.address);
      liar.send(
        `${"2".repeat(32)}\n${port}\n${proofOf(KEY, "found", "2".repeat(32), String(port))}`,
        from.port,
        from.address,
      );
      liar.send(`${nonce}\n0\n${proofOf(KEY, "found", nonce, "0")}`, from.port, from.address);
      liar.send("y".repeat(600), from.port, from.address);
      for (let at = 1; at <= MOST_FOUND + 3; at++) liar.send(right(at), from.port, from.address);
    });
    await new Promise<void>((resolve) => liar.bind(port, "127.0.0.1", () => resolve()));
    const found = await findRouterAgain(KEY, [port], { to: ["127.0.0.1"], waitMs: 1000 });
    liar.close();
    expect(found).toHaveLength(MOST_FOUND);
    expect(found.every((at) => /^127\.0\.0\.1:[1-9]$/.test(at))).toBe(true);
  });
});
