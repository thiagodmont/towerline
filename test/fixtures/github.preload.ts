/*
 * What a program of its own finds in place of GitHub, in a test: a token that may do all of it, and no status. All else is as it is
 * (`bun --preload`).
 */

const real = globalThis.fetch;

globalThis.fetch = Object.assign(
  async (...[asked, init]: Parameters<typeof fetch>) => {
    const url = String(asked instanceof Request ? asked.url : asked);
    if (!url.startsWith("https://api.github.com/")) return real(asked, init);
    if (init?.method === "POST") return Response.json({}, { status: 201 });
    const { pathname } = new URL(url);
    return Response.json(pathname.endsWith("/status") ? { statuses: [] } : { permissions: { push: true } });
  },
  { preconnect: real.preconnect },
);
