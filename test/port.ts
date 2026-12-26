import { createServer } from "node:net";

/** One of those a system doesn't give to a program that asks for any. */
const some = () => 20_000 + Math.floor(Math.random() * 10_000);

const isFree = (port: number, host: string) =>
  new Promise<boolean>((resolve) => {
    const server = createServer().once("error", () => resolve(false));
    server.listen(port, host, () => server.close(() => resolve(true)));
  });

/**
 * A port nothing listens on, here or on any address. Not one that the system would give to another program between now
 * and the time the test uses it.
 */
export async function freePort(pick = some): Promise<number> {
  const port = pick();
  return (await isFree(port, "127.0.0.1")) && (await isFree(port, "0.0.0.0")) ? port : freePort(pick);
}
