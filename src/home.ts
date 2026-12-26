import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { writeSecret } from "./certificate.ts";

/*
 * The router's home network, as it knows it again (docs/plan/joining.md › Finding the router again): the hardware
 * address of the Wi-Fi router it reaches others through, kept only as a hash. When the address it found for itself
 * there is gone, and it is behind the same one, it listens at the one it has now. It tells which network this is, and
 * proves nothing: whoever listens there still needs a code or a key.
 */

/** What it knows of its home: the address it found there, and the hash of its gateway's hardware address. */
export interface Home {
  address: string;
  gateway: string;
}

/** How the system is asked: a command's output, and a file's text; nothing when either can't be had. */
export interface Asks {
  run: (command: string[]) => Promise<string | undefined>;
  read: (file: string) => string | undefined;
}

const HARDWARE = /^([0-9a-f]{1,2}:){5}[0-9a-f]{1,2}$/i;

/** The gateway's address, in what macOS's `route -n get default` says. */
export function macRoute(text: string): string | undefined {
  return /^\s*gateway:\s*([0-9.]+)\s*$/m.exec(text)?.[1];
}

/** A host's hardware address, in what macOS's `arp -n <host>` says: none when it is incomplete. */
export function macArp(text: string, host: string): string | undefined {
  const [, at, hardware] = /\(([0-9.]+)\) at (\S+)/.exec(text) ?? [];
  return at === host && HARDWARE.test(hardware ?? "") ? hardware : undefined;
}

/** The gateway's address, in Linux's `/proc/net/route`: the first default route's, its bytes in hex, last first. */
export function linuxRoute(text: string): string | undefined {
  for (const line of text.split("\n").slice(1)) {
    const [, destination, gateway] = line.trim().split(/\s+/);
    if (destination !== "00000000" || !/^[0-9A-F]{8}$/i.test(gateway ?? "") || gateway === "00000000") continue;
    return (gateway?.match(/../g) as string[])
      .reverse()
      .map((byte) => Number.parseInt(byte, 16))
      .join(".");
  }
  return undefined;
}

/** A host's hardware address, in Linux's `/proc/net/arp`: none while it is unknown. */
export function linuxArp(text: string, host: string): string | undefined {
  for (const line of text.split("\n").slice(1)) {
    const [ip, , , hardware] = line.trim().split(/\s+/);
    if (ip === host && HARDWARE.test(hardware ?? "") && !/^(0{1,2}:){5}0{1,2}$/.test(hardware ?? "")) return hardware;
  }
  return undefined;
}

/**
 * The hash of the hardware address of the gateway this machine reaches others through, or nothing when it can't be
 * known (an Android phone keeps both from its programs). Never said: a router's hardware address tells where one lives.
 */
export async function gatewayOf(platform: string, asks: Asks): Promise<string | undefined> {
  let hardware: string | undefined;
  if (platform === "darwin") {
    const gateway = macRoute((await asks.run(["/sbin/route", "-n", "get", "default"])) ?? "");
    if (gateway !== undefined) hardware = macArp((await asks.run(["/usr/sbin/arp", "-n", gateway])) ?? "", gateway);
  } else if (platform === "linux") {
    const gateway = linuxRoute(asks.read("/proc/net/route") ?? "");
    if (gateway !== undefined) hardware = linuxArp(asks.read("/proc/net/arp") ?? "", gateway);
  }
  if (hardware === undefined) return undefined;
  // One without its leading zeros is the same one: `arp` on macOS writes `a:b:…`.
  const whole = hardware
    .toLowerCase()
    .split(":")
    .map((byte) => byte.padStart(2, "0"))
    .join(":");
  return createHash("sha256").update(`towerline: a gateway\n${whole}`).digest("hex");
}

/** The system, asked for real: a command that takes more than 2 seconds says nothing. */
export const systemAsks: Asks = {
  run: async (command) => {
    try {
      const child = Bun.spawn(command, { stdout: "pipe", stderr: "ignore", timeout: 2000 });
      const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      return code === 0 ? text : undefined;
    } catch {
      return undefined;
    }
  },
  read: (file) => {
    try {
      return readFileSync(file, "utf8");
    } catch {
      return undefined;
    }
  },
};

/** What it knows of its home, or nothing. */
export function readHome(file: string): Home | undefined {
  try {
    const { address, gateway } = JSON.parse(readFileSync(file, "utf8")) as Partial<Home>;
    return typeof address === "string" && typeof gateway === "string" && /^[0-9a-f]{64}$/.test(gateway)
      ? { address, gateway }
      : undefined;
  } catch {
    return undefined;
  }
}

export function writeHome(file: string, home: Home): void {
  writeSecret(file, `${JSON.stringify(home)}\n`);
}
