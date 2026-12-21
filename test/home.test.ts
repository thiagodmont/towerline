import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Asks,
  gatewayOf,
  linuxArp,
  linuxRoute,
  macArp,
  macRoute,
  readHome,
  systemAsks,
  writeHome,
} from "../src/home.ts";

// Made-up addresses: a gateway's hardware address tells where someone lives.
const MAC_ROUTE =
  "   route to: default\ndestination: default\n       mask: default\n    gateway: 192.0.2.1\n  interface: en0\n";
const MAC_ARP = "? (192.0.2.1) at 2:0:5e:10:0:1 on en0 ifscope [ethernet]\n";
const LINUX_ROUTE =
  "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\nwlan0\t0002000C\t00000000\t0001\t0\t0\t0\t00FFFFFF\nwlan0\t00000000\t010200C0\t0003\t0\t0\t600\t00000000\n";
const LINUX_ARP =
  "IP address       HW type     Flags       HW address            Mask     Device\n192.0.2.9        0x1         0x0         00:00:00:00:00:00     *        wlan0\n192.0.2.1        0x1         0x2         02:00:5e:10:00:01     *        wlan0\n";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tl-home-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the router's home network", () => {
  it("is read from what macOS and Linux say of the default route and its gateway", () => {
    expect(macRoute(MAC_ROUTE)).toBe("192.0.2.1");
    expect(macRoute("route: writing to routing socket: not in table\n")).toBeUndefined();
    expect(macArp(MAC_ARP, "192.0.2.1")).toBe("2:0:5e:10:0:1");
    expect(macArp(MAC_ARP, "192.0.2.2")).toBeUndefined();
    expect(macArp("? (192.0.2.1) at (incomplete) on en0 ifscope [ethernet]\n", "192.0.2.1")).toBeUndefined();
    expect(linuxRoute(LINUX_ROUTE)).toBe("192.0.2.1");
    expect(linuxRoute(LINUX_ROUTE.replace("010200C0", "00000000"))).toBeUndefined();
    expect(linuxRoute("Iface\tDestination\n")).toBeUndefined();
    expect(linuxArp(LINUX_ARP, "192.0.2.1")).toBe("02:00:5e:10:00:01");
    // One not known yet is all zeros.
    expect(linuxArp(LINUX_ARP, "192.0.2.9")).toBeUndefined();
  });

  it("is a hash of the gateway's hardware address, the same however a system writes it, and none where it can't be read", async () => {
    const said: string[][] = [];
    const mac: Asks = {
      run: async (command) => {
        said.push(command);
        return command[0] === "/sbin/route" ? MAC_ROUTE : MAC_ARP;
      },
      read: () => undefined,
    };
    const linux: Asks = {
      run: async () => undefined,
      read: (file) => (file.endsWith("route") ? LINUX_ROUTE : LINUX_ARP),
    };
    const one = await gatewayOf("darwin", mac);
    expect(one).toMatch(/^[0-9a-f]{64}$/);
    expect(said).toEqual([
      ["/sbin/route", "-n", "get", "default"],
      ["/usr/sbin/arp", "-n", "192.0.2.1"],
    ]);
    expect(await gatewayOf("linux", linux)).toBe(one as string);
    // Android keeps both from its programs; Windows isn't asked.
    expect(await gatewayOf("linux", { run: async () => undefined, read: () => undefined })).toBeUndefined();
    expect(await gatewayOf("darwin", { run: async () => undefined, read: () => undefined })).toBeUndefined();
    expect(await gatewayOf("win32", linux)).toBeUndefined();
  });

  it("asks the system for real, and takes no answer when a command fails or isn't there", async () => {
    expect(await systemAsks.run(["/bin/echo", "yes"])).toBe("yes\n");
    expect(await systemAsks.run(["/bin/sh", "-c", "exit 3"])).toBeUndefined();
    expect(await systemAsks.run([join(dir, "nothing")])).toBeUndefined();
    writeFileSync(join(dir, "a"), "text");
    expect(systemAsks.read(join(dir, "a"))).toBe("text");
    expect(systemAsks.read(join(dir, "nothing"))).toBeUndefined();
  });

  it("is kept for its user alone, and none is read from a file that isn't one", () => {
    const file = join(dir, "home.json");
    expect(readHome(file)).toBeUndefined();
    const home = { address: "192.0.2.10", gateway: "a".repeat(64) };
    writeHome(file, home);
    expect(readHome(file)).toEqual(home);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    for (const text of ["{", '{"address": "x", "gateway": "02:00:5e:10:00:01"}', "null"]) {
      writeFileSync(file, text);
      expect(readHome(file)).toBeUndefined();
    }
  });
});
