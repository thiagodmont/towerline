import { describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ghApi, githubApi, parseAnswer } from "../src/githubapi.ts";
import { httpApi } from "../src/githubtoken.ts";

describe("GitHub's API", () => {
  it("is asked through `gh api`, its answer read whole, whatever its status", async () => {
    const calls: string[][] = [];
    const api = ghApi(async (command) => {
      calls.push([...command]);
      if (command[1] === "auth") return { code: 0, out: "" };
      if (command[2] === "--help") return { code: 0, out: "Flags:\n  --allow-escape-sequences   Allow printing" };
      return { code: 1, out: 'HTTP/2.0 422 Unprocessable Entity\r\nX-A: b\r\n\r\n{"message":"no"}' };
    });
    expect(
      await api.request("POST", "repos/a/b/logs", { ref: "main", flag: true, inputs: { a: "1", spec: "@x" } }),
    ).toEqual({ status: 422, body: '{"message":"no"}' });
    // Strings as they are (`-f`, never `@file`), booleans as booleans, inputs one level down; a log's colors allowed.
    expect(calls[0]).toEqual(["gh", "api", "--help"]);
    expect(calls[1]).toEqual([
      "gh",
      "api",
      "--include",
      "--allow-escape-sequences",
      "--method",
      "POST",
      "repos/a/b/logs",
      "-f",
      "ref=main",
      "-F",
      "flag=true",
      "-f",
      "inputs[a]=1",
      "-f",
      "inputs[spec]=@x",
    ]);
    expect(await api.ready()).toBeUndefined();
    // Asked once, and for a log alone; a `gh` that doesn't know the flag isn't given it.
    await api.request("GET", "x/logs");
    await api.request("GET", "x");
    expect(calls.at(-1)).toEqual(["gh", "api", "--include", "--method", "GET", "x"]);
    expect(calls.filter((c) => c[2] === "--help")).toHaveLength(1);
    const older: string[][] = [];
    await ghApi(async (command) => {
      older.push([...command]);
      return { code: 0, out: command[2] === "--help" ? "Flags:\n  --cache duration" : "HTTP/2.0 200 OK\r\n\r\n{}" };
    }).request("GET", "x/logs");
    expect(older[1]).toEqual(["gh", "api", "--include", "--method", "GET", "x/logs"]);
    // A `gh` that didn't answer (its time ran out) is asked again.
    const probes: number[] = [];
    const slow = ghApi(async (command) => {
      if (command[2] === "--help") {
        probes.push(probes.length);
        return probes.length === 1 ? { code: 1, out: "" } : { code: 0, out: "--allow-escape-sequences" };
      }
      return { code: 0, out: "HTTP/2.0 200 OK\r\n\r\n{}" };
    });
    await slow.request("GET", "x/logs");
    await slow.request("GET", "x/logs");
    await slow.request("GET", "x/logs");
    expect(probes).toHaveLength(2);
  });

  it("says when `gh` isn't there, isn't logged in, or said nothing", async () => {
    const missing = ghApi(async () => ({ code: 127, out: "" }));
    await expect(missing.request("GET", "x")).rejects.toThrow("`gh` isn't installed");
    expect(await missing.ready()).toBe("`gh` isn't installed (or give the agent a token: `GH_TOKEN`)");
    const out = ghApi(async () => ({ code: 1, out: "" }));
    await expect(out.request("GET", "x")).rejects.toThrow("`gh api` said nothing (exit 1)");
    expect(await out.ready()).toBe("`gh` isn't logged in (`gh auth login`, or `GH_TOKEN` in the agent's environment)");
    expect(parseAnswer("HTTP/1.1 204 No Content")).toEqual({ status: 204, body: "" });
    expect(parseAnswer("not http")).toBeUndefined();
  });

  it("is asked over HTTPS with a token when the environment has one", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(url.endsWith("rate_limit") ? "{}" : '{"ok":1}', {
        status: url.endsWith("rate_limit") && seen.length > 2 ? 401 : 200,
      });
    }) as unknown as typeof fetch;
    const api = httpApi("t0ken", fetcher);
    expect(await api.request("POST", "repos/a/b/x", { ref: "main" })).toEqual({ status: 200, body: '{"ok":1}' });
    expect(seen[0]?.url).toBe("https://api.github.com/repos/a/b/x");
    expect(seen[0]?.init.body).toBe('{"ref":"main"}');
    expect((seen[0]?.init.headers as Record<string, string>).Authorization).toBe("Bearer t0ken");
    expect((seen[0]?.init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(await api.ready()).toBeUndefined();
    expect(await api.ready()).toBe("GitHub refused the token in `GH_TOKEN` (401)");
  });

  it("is asked with the token of the environment, and through `gh` only without one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tl-gh-"));
    writeFileSync(join(dir, "gh"), "#!/bin/sh\nprintf 'HTTP/2.0 200 OK\\r\\n\\r\\nof gh'\n", { mode: 0o755 });
    const asked: unknown[] = [];
    const web = spyOn(globalThis, "fetch").mockImplementation((async (_: string, init: RequestInit) => {
      asked.push((init.headers as Record<string, string>).Authorization);
      return new Response("of the web");
    }) as unknown as typeof fetch);
    try {
      const said = async (env: Record<string, string>) =>
        (await githubApi({ PATH: dir, ...env }).request("GET", "x")).body;
      expect(await said({ GH_TOKEN: "one", GITHUB_TOKEN: "two" })).toBe("of the web");
      expect(await said({ GH_TOKEN: "", GITHUB_TOKEN: "two" })).toBe("of the web");
      expect(await said({})).toBe("of gh");
      expect(asked).toEqual(["Bearer one", "Bearer two"]);
    } finally {
      web.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
