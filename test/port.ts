/**
 * A port nothing listens on. Not one the system gives to a program that asks for any: another that runs beside this test
 * would be given it before the test uses it.
 */
export async function freePort(): Promise<number> {
  for (let tries = 0; tries < 100; tries++) {
    const port = 20_000 + Math.floor(Math.random() * 10_000);
    try {
      for (const hostname of ["127.0.0.1", "0.0.0.0"]) {
        await Bun.serve({ hostname, port, fetch: () => new Response() }).stop(true);
      }
      return port;
    } catch {
      // Taken: another.
    }
  }
  throw new Error("no port is free");
}
