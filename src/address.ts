import { createSocket } from "node:dgram";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";

/**
 * The address this machine reaches its network by, for others to reach it at; nothing when it is on none. Of several (a
 * VPN's, a virtual machine's), it is the one the system would send from to an address outside: `to` is one of those kept
 * for documentation, and connecting a UDP socket sends nothing.
 */
export function ownAddress(to = "192.0.2.1"): Promise<string | undefined> {
  return new Promise((resolve) => {
    const socket = createSocket("udp4");
    const said = (error?: Error) => {
      const address = error === undefined ? socket.address().address : "";
      socket.close();
      resolve(address === "" || /^(0|127)\./.test(address) ? undefined : address);
    };
    socket.once("error", said);
    // A failure is said to the callback too, which Node's types leave out.
    socket.connect(9, to, said as () => void);
  });
}

/** What to do when `ownAddress` found none. */
export const NO_ADDRESS =
  "couldn't find this machine's address: is it on a network? `towerline config set listen <address>` takes one you give";

/** Whether an IPv4 address was this machine's and isn't now: another network, or another address on the same one. */
export function isGone(host: string): boolean {
  if (!isIPv4(host) || /^(0|127)\./.test(host)) return false;
  return !Object.values(networkInterfaces()).some((all) => all?.some((i) => i.address === host));
}
