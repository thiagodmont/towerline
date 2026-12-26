import { expect, it } from "bun:test";
import { createServer } from "node:net";
import { freePort } from "./port.ts";

it("a test's port is one that nothing listens on", async () => {
  const [taken, free] = [await freePort(), await freePort()];
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(taken, "127.0.0.1", resolve));
  const picks = [taken, taken, free];
  try {
    expect(await freePort(() => picks.shift() as number)).toBe(free);
  } finally {
    server.close();
  }
});
