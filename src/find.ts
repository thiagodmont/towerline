import { createSocket, type RemoteInfo } from "node:dgram";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { everyNetwork, inTailscale } from "./address.ts";

/*
 * Finding a router by its name on the network (docs/PLAN.md › Your machines): the new machine asks everyone there, and a
 * router that waits for one says its port. An answer is a hint, and anyone's: what it leads to is trusted for nothing
 * but the number a person compares (`byname.ts`).
 */

type Interfaces = ReturnType<typeof networkInterfaces>;

/** The longest one read, and the shortest answered: an answer is never longer than what asked for it. */
const MOST_BYTES = 512;
const WORD = "towerline: which router is called";

const bits = (address: string) => address.split(".").reduce((all, part) => all * 256 + Number(part), 0);

/** Whether an address is on the network of one of these hosts of this machine (of any, with every network's), and not on Tailscale. */
export function beside(
  address: string,
  hosts: readonly string[],
  interfaces: Interfaces = networkInterfaces(),
): boolean {
  if (!isIPv4(address)) return false;
  const every = hosts.some(everyNetwork);
  return Object.values(interfaces).some((all) =>
    all?.some(({ family, address: own, netmask }) => {
      if (family !== "IPv4" || inTailscale(own) || !(every || hosts.includes(own))) return false;
      // As a number, since a shift is of 32 bits with a sign: how many addresses its network has.
      const size = 2 ** 32 - bits(netmask);
      return size > 1 && Math.floor(bits(address) / size) === Math.floor(bits(own) / size);
    }),
  );
}

/**
 * Answers the machines that look for a router called `name`, until it is closed: only those on the network of one of
 * `hosts`. To hear them it must listen for every network's (the system gives a broadcast to no other socket), so it is
 * there only while the router waits. Says nothing when it can't: the router is reached by its address then.
 */
export function answerFinds(options: {
  name: string;
  port: number;
  hosts: readonly string[];
  interfaces?: () => Interfaces;
}): { ready: Promise<void>; close: () => void } {
  const { name, port, hosts, interfaces = networkInterfaces } = options;
  const socket = createSocket("udp4");
  const ready = Promise.withResolvers<void>();
  let open = true;
  const close = () => {
    if (open) socket.close();
    open = false;
  };
  // Only what keeps it from listening ends it: an answer that can't be sent is one less.
  let bound = false;
  socket.on("error", () => {
    if (!bound) close();
    ready.resolve();
  });
  socket.on("message", (bytes: Buffer, from: RemoteInfo) => {
    const [word, id, asked] = bytes.length > MOST_BYTES ? [] : bytes.toString("latin1").split("\n");
    if (word !== WORD || !/^[0-9a-f]{32}$/.test(id ?? "") || asked?.toLowerCase() !== name.toLowerCase()) return;
    if (!open || from.port === 0 || !beside(from.address, hosts, interfaces())) return;
    socket.send(`${id}\n${port}`, from.port, from.address, () => {});
  });
  socket.bind(port, "0.0.0.0", () => {
    bound = true;
    ready.resolve();
  });
  return { ready: ready.promise, close };
}

/** How many answers there may be, since each is an address to try: one more is taken, which says there were too many. */
export const MOST_FOUND = 4;

/** The addresses of the routers on this network that say they are called `name`. `to`: whom it asks. */
export function findRouters(
  name: string,
  port: number,
  { to = "255.255.255.255", waitMs = 1500 }: { to?: string; waitMs?: number } = {},
): Promise<string[]> {
  return new Promise((resolve) => {
    const found = new Set<string>();
    const id = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
    const socket = createSocket("udp4");
    const timers: ReturnType<typeof setTimeout>[] = [];
    let open = true;
    const end = () => {
      if (!open) return;
      open = false;
      for (const timer of timers) clearTimeout(timer);
      socket.close();
      resolve([...found]);
    };
    socket.on("error", end);
    socket.on("message", (bytes: Buffer, from: RemoteInfo) => {
      const [, its, at] = /^([0-9a-f]{32})\n([0-9]{1,5})$/.exec(bytes.toString("latin1")) ?? [];
      if (its === id && Number(at) >= 1 && Number(at) <= 65_535 && found.size <= MOST_FOUND) {
        found.add(`${from.address}:${Number(at)}`);
      }
    });
    socket.bind(0, () => {
      socket.setBroadcast(true);
      // More than once: nothing says that one was lost.
      const ask = () => socket.send(`${WORD}\n${id}\n${name}`, port, to, (error) => (error ? end() : undefined));
      for (const at of [0, 300, 800]) timers.push(setTimeout(ask, Math.min(at, waitMs)));
      timers.push(setTimeout(end, waitMs));
    });
  });
}
