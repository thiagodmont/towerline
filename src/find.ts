import { createHmac, timingSafeEqual } from "node:crypto";
import { createSocket, type RemoteInfo } from "node:dgram";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { everyNetwork, inTailscale } from "./address.ts";

/*
 * Finding a router by its name on the network (docs/plan/joining.md › Joining by name): the new machine asks everyone
 * there, and a router that waits for one says its port. An answer is a hint, and anyone's: what it leads to is trusted
 * for nothing but the number a person compares (`byname.ts`).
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
  // Beside the one that answers runners, bound to a broadcast address of the same port.
  const socket = createSocket({ type: "udp4", reuseAddr: true });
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

/*
 * Finding its router again, for a runner that reaches none of its addresses (its home address changed): it asks its own
 * networks, and only its router answers. The question says neither the router nor the runner: a random part, and a
 * proof made with the hash of the runner's key, which both have. The answer is proved so too. It is a hint all the
 * same: the runner trusts only the certificate at the address it leads to (`reach`).
 */

const AGAIN = "towerline: where is my router";

/** A proof that whoever made it has this key's hash, for these words. */
export const proofOf = (keyHash: string, ...words: string[]): string =>
  createHmac("sha256", keyHash).update(words.join("\n")).digest("hex");

const sameProof = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a, "latin1"), Buffer.from(b, "latin1"));

/** The broadcast address of each of this machine's networks but Tailscale's; of those of `hosts` alone, when given. */
export function broadcasts(interfaces: Interfaces = networkInterfaces(), hosts?: readonly string[]): string[] {
  const all = Object.values(interfaces).flatMap((its) =>
    (its ?? []).flatMap(({ family, address, netmask, internal }) => {
      if (family !== "IPv4" || !isIPv4(address) || !isIPv4(netmask) || internal) return [];
      if (inTailscale(address) || address.startsWith("169.254.")) return [];
      if (hosts !== undefined && !hosts.includes(address)) return [];
      const size = 2 ** 32 - bits(netmask);
      if (size <= 2) return [];
      const last = Math.floor(bits(address) / size) * size + size - 1;
      return [[24, 16, 8, 0].map((shift) => Math.floor(last / 2 ** shift) % 256).join(".")];
    }),
  );
  return [...new Set(all)];
}

/**
 * Answers this router's runners that look for it again, until it is closed: bound to the broadcast address of each
 * network of `hosts`, so it hears no other network, and nothing sent to it alone. `keys`: the hashes of their keys.
 */
export function answerRunners(options: {
  port: number;
  hosts: readonly string[];
  keys: () => readonly string[];
  interfaces?: () => Interfaces;
  /** Where it listens, for tests: each network's broadcast address of `hosts` by default. */
  at?: readonly string[];
}): { ready: Promise<void>; close: () => void } {
  const { port, hosts, keys, interfaces = networkInterfaces } = options;
  const every = hosts.some(everyNetwork);
  // Answers go from one of their own: from one bound to a broadcast address, they would say they came from it.
  const reply = createSocket("udp4");
  reply.on("error", () => {});
  const sockets = (options.at ?? broadcasts(interfaces(), every ? undefined : hosts)).map((at) => {
    const socket = createSocket({ type: "udp4", reuseAddr: true });
    const ready = new Promise<void>((resolve) => {
      socket.on("error", () => resolve());
      socket.bind(port, at, () => resolve());
    });
    socket.on("message", (bytes: Buffer, from: RemoteInfo) => {
      const [word, nonce, proof] = bytes.length > MOST_BYTES ? [] : bytes.toString("latin1").split("\n");
      if (word !== AGAIN || !/^[0-9a-f]{32}$/.test(nonce ?? "") || !/^[0-9a-f]{64}$/.test(proof ?? "")) return;
      if (from.port === 0 || !beside(from.address, hosts, interfaces())) return;
      const key = keys().find((one) => sameProof(proofOf(one, "find", nonce as string), proof as string));
      if (key === undefined) return;
      reply.send(
        `${nonce}\n${port}\n${proofOf(key, "found", nonce as string, String(port))}`,
        from.port,
        from.address,
        () => {},
      );
    });
    return { socket, ready };
  });
  let open = true;
  return {
    ready: Promise.all(sockets.map(({ ready }) => ready)).then(() => {}),
    close: () => {
      if (open) for (const socket of [reply, ...sockets.map((one) => one.socket)]) socket.close();
      open = false;
    },
  };
}

/**
 * The addresses where a router that has this key's hash says it is, asked on each of this machine's networks, at each
 * of `ports`: `MOST_FOUND` at most, each the address it answered from. `to`: where it asks.
 */
export function findRouterAgain(
  keyHash: string,
  ports: readonly number[],
  { to = broadcasts(), waitMs = 1500 }: { to?: readonly string[]; waitMs?: number } = {},
): Promise<string[]> {
  return new Promise((resolve) => {
    const found = new Set<string>();
    const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
    const socket = createSocket("udp4");
    let open = true;
    const end = () => {
      if (!open) return;
      open = false;
      clearTimeout(timer);
      socket.close();
      resolve([...found]);
    };
    const timer = setTimeout(end, waitMs);
    if (to.length === 0 || ports.length === 0) end();
    socket.on("error", end);
    socket.on("message", (bytes: Buffer, from: RemoteInfo) => {
      const [its, at, proof] = bytes.length > MOST_BYTES ? [] : bytes.toString("latin1").split("\n");
      const port = Number(at);
      if (its !== nonce || !/^[0-9]{1,5}$/.test(at ?? "") || port < 1 || port > 65_535) return;
      if (!sameProof(proofOf(keyHash, "found", nonce, String(port)), proof ?? "") || found.size >= MOST_FOUND) return;
      found.add(`${from.address}:${port}`);
    });
    socket.bind(0, () => {
      if (!open) return;
      socket.setBroadcast(true);
      const question = `${AGAIN}\n${nonce}\n${proofOf(keyHash, "find", nonce)}`;
      // Twice: nothing says that one was lost.
      for (const at of [0, 400]) {
        setTimeout(() => {
          for (const host of to) for (const port of ports) if (open) socket.send(question, port, host, () => {});
        }, at).unref?.();
      }
    });
  });
}
