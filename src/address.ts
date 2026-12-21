import { createSocket } from "node:dgram";
import { isIPv4, isIPv6 } from "node:net";
import { networkInterfaces } from "node:os";

type Interfaces = ReturnType<typeof networkInterfaces>;

/** A VPN's interface, by its name: an address there is no use to a machine beside this one. */
const TUNNEL = /^(utun|tun|tap|wg|ppp|ipsec|tailscale|zt|nordlynx|proton)/;
/** A cable's or Wi-Fi's, by its name: not a virtual machine's or a container's. */
const CARD = /^(en|eth|wl)/;

/**
 * The address this machine reaches its network by, for others to reach it at; nothing when it is on none. Of several (a
 * virtual machine's, a second card's), it is the one the system would send from to an address outside: `to` is one of
 * those kept for documentation, and connecting a UDP socket sends nothing.
 */
export function ownAddress(to = "192.0.2.1", interfaces = networkInterfaces()): Promise<string | undefined> {
  return new Promise((resolve) => {
    const socket = createSocket("udp4");
    const said = (error?: Error) => {
      const address = error === undefined ? socket.address().address : "";
      socket.close();
      resolve(onNetwork(address === "" || /^(0|127)\./.test(address) ? undefined : address, interfaces));
    };
    socket.once("error", said);
    // A failure is said to the callback too, which Node's types leave out.
    socket.connect(9, to, said as () => void);
  });
}

/**
 * `routed`, the address the system sends from, unless it is a VPN's that takes all traffic, or there is none (a network
 * with no way out): then a card's of this machine, and the VPN's only when it has no other.
 */
export function onNetwork(routed: string | undefined, interfaces: Interfaces): string | undefined {
  const all = Object.entries(interfaces).flatMap(([name, its]) =>
    (its ?? [])
      .filter((i) => i.family === "IPv4" && !i.internal && !i.address.startsWith("169.254."))
      .map(({ address }) => ({ name, address })),
  );
  const tunnel = all.some(({ name, address }) => address === routed && TUNNEL.test(name));
  if (routed !== undefined && !tunnel) return routed;
  return all.find(({ name }) => CARD.test(name))?.address ?? routed;
}

/**
 * Whether it is a host, as `listen`, `router` and a code have it: a name, an IPv4 address, or an IPv6 one in brackets.
 * One that ends in a number is an IPv4 address written whole: `0` or `0177.1` is another to each program that reads it.
 */
export function isHost(host: string): boolean {
  if (/^\[.+\]$/.test(host)) return isIPv6(host.slice(1, -1)) && !host.includes("%");
  const last = host.replace(/\.$/, "").split(".").at(-1) as string;
  return /^([0-9]+|0x[0-9a-f]*)$/i.test(last) ? isIPv4(host) : /^[A-Za-z0-9.-]{1,253}$/.test(host);
}

/** Whether an address is a host and a port. */
export function isAddress(value: string): boolean {
  const [, host = "", port] = /^(.+):([0-9]{1,5})$/.exec(value) ?? [];
  return isHost(host) && Number(port) >= 1 && Number(port) <= 65_535;
}

/** The host and port of an address: "0.0.0.0:7433", "[::1]:7433". */
export function hostPort(address: string): { host: string; port: number } {
  const at = address.lastIndexOf(":");
  return { host: address.slice(0, at), port: Number(address.slice(at + 1)) };
}

/** Whether a host is every network this machine is on. */
export const everyNetwork = (host: string): boolean => host === "0.0.0.0" || host === "[::]";

/** The addresses of a `listen`: one, or several with commas. */
export const addressesOf = (listen: string): string[] => listen.split(",");

/** Several, or one, in words. */
export const inWords = (listen: string): string => addressesOf(listen).join(" and ");

/** Whether an address is of the range Tailscale gives its machines theirs from (some internet providers use it too). */
export const inTailscale = (host: string): boolean =>
  isIPv4(host) && /^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./.test(host);

/**
 * This machine's address on Tailscale, when it runs: on an interface that has an IPv6 address of the range that is
 * Tailscale's alone too, since an internet provider may give one like its IPv4 ones.
 */
export function tailscaleAddress(interfaces: Interfaces = networkInterfaces()): string | undefined {
  const its = Object.values(interfaces).find((all) => all?.some((i) => /^fd7a:115c:a1e0:/i.test(i.address)));
  return its?.find((i) => inTailscale(i.address))?.address;
}

/** Where others may reach this machine: on its network, then on Tailscale. Both, one or none. */
export async function ownAddresses(): Promise<string[]> {
  const all = [await ownAddress(), tailscaleAddress()];
  return [...new Set(all.filter((address) => address !== undefined))];
}

/** What to do when `ownAddresses` found none. */
export const NO_ADDRESS =
  "couldn't find this machine's address: is it on a network? `towerline config set listen <address>` takes one you give";

/** Whether an IPv4 address was this machine's and isn't now: another network, or another address on the same one. */
export function isGone(host: string): boolean {
  if (!isIPv4(host) || /^(0|127)\./.test(host)) return false;
  return !Object.values(networkInterfaces()).some((all) => all?.some((i) => i.address === host));
}
