import { createSocket } from "node:dgram";
import { isIPv4 } from "node:net";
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

/** What to do when `ownAddress` found none. */
export const NO_ADDRESS =
  "couldn't find this machine's address: is it on a network? `towerline config set listen <address>` takes one you give";

/** Whether an IPv4 address was this machine's and isn't now: another network, or another address on the same one. */
export function isGone(host: string): boolean {
  if (!isIPv4(host) || /^(0|127)\./.test(host)) return false;
  return !Object.values(networkInterfaces()).some((all) => all?.some((i) => i.address === host));
}
