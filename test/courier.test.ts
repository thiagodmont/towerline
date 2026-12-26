import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bringFile, type CourierBox, type CourierOptions, sendFiles } from "../src/courier.ts";

/** This machine as a box: its scripts run here, and its ports have `https://box.test` as their address. */
function here(more: Partial<CourierBox> = {}) {
  const scripts: string[] = [];
  const ports: number[] = [];
  const asked: { url: string; authorization: string }[] = [];
  let port = 0;
  const box: CourierBox = {
    async run(script) {
      scripts.push(script);
      const its = Bun.spawn(["sh", "-c", script], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      return { out: await new Response(its.stdout).text(), code: await its.exited };
    },
    async publish(given) {
      port = given;
      ports.push(given);
      return "https://box.test";
    },
    async unpublish(given) {
      if (given !== port) throw new Error(`port ${given} isn't published`);
      port = 0;
    },
    ...more,
  };
  const ask = ((url: string, init: RequestInit) => {
    asked.push({ url, authorization: new Headers(init.headers).get("authorization") ?? "" });
    if (!port) return Promise.resolve(new Response("no such address", { status: 404 }));
    return fetch(url.replace("https://box.test", `http://127.0.0.1:${port}`), init);
  }) as typeof fetch;
  const options: CourierOptions = { fetch: ask, sleep: () => Bun.sleep(5) };
  return { box, scripts, ports, asked, options, published: () => port !== 0 };
}

const never = new AbortController().signal;

describe("files to and from a box that has no way of its own", () => {
  let dir = "";
  let [from, there] = ["", ""];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "towerline-courier-"));
    [from, there] = [join(dir, "from"), join(dir, "there")];
    for (const folder of [from, there]) mkdirSync(folder);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("go whole, and come back whole, and nothing is left there that listens", async () => {
    const files: Record<string, Buffer> = {
      "job.bundle": randomBytes(3_000_000),
      "job.sh": Buffer.from("echo é\n"),
      empty: Buffer.alloc(0),
    };
    for (const [name, its] of Object.entries(files)) writeFileSync(join(from, name), its);
    const { box, scripts, ports, asked, options, published } = here();
    await sendFiles(box, from, there, options);
    expect(readdirSync(there).sort()).toEqual(Object.keys(files).sort());
    for (const [name, its] of Object.entries(files)) expect(readFileSync(join(there, name)).equals(its)).toBe(true);
    expect(published()).toBe(false);
    expect(await bringFile(box, join(there, "job.bundle"), join(dir, "back"), never, options)).toBe(true);
    expect(readFileSync(join(dir, "back")).equals(files["job.bundle"] as Buffer)).toBe(true);
    // One that isn't there is no failure.
    expect(await bringFile(box, join(there, "none"), join(dir, "none"), never, options)).toBe(false);
    expect(existsSync(join(dir, "none"))).toBe(false);
    expect(published()).toBe(false);
    // Each has a token of its own, which no script has.
    const tokens = new Set(asked.map((a) => a.authorization));
    expect(tokens.size).toBe(3);
    for (const token of tokens) {
      expect(token).toMatch(/^Bearer [\w-]{43}$/);
      expect(scripts.join("\n")).not.toContain(token.slice(7));
    }
    for (const port of ports) expect(await fetch(`http://127.0.0.1:${port}/`).catch(() => "gone")).toBe("gone");
  });

  it("go without a look for the box's name, which may take a minute where no one answers", async () => {
    writeFileSync(join(from, "job.sh"), "x");
    // The box's Python ends as soon as it asks for a name.
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const asks = "import socket, sys; socket.getfqdn = socket.gethostbyaddr = lambda *_: sys.exit('asked for a name')";
    writeFileSync(join(bin, "python3"), `#!/bin/sh\n{ echo "${asks}"; cat; } | "${Bun.which("python3")}" "$@"\n`, {
      mode: 0o755,
    });
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
    const { box, options } = here({
      async run(script) {
        const its = Bun.spawn(["sh", "-c", script], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
        return {
          out: (await new Response(its.stdout).text()) + (await new Response(its.stderr).text()),
          code: await its.exited,
        };
      },
    });
    await sendFiles(box, from, there, options);
    expect(readdirSync(there)).toEqual(["job.sh"]);
  });

  it("are given to no one else, and nothing else is given", async () => {
    writeFileSync(join(there, "log"), "said");
    writeFileSync(join(there, "secret"), "s");
    const answers: Record<string, number> = {};
    const { box, options } = here();
    const ask = options.fetch as typeof fetch;
    const spying = (async (url: string, init: RequestInit) => {
      if (url.endsWith("/log")) {
        const at = (path: string, more: RequestInit = {}) =>
          ask(`https://box.test${path}`, { ...init, ...more }).then((res) => res.status);
        answers.stranger = await at("/log", { headers: {} });
        answers.guess = await at("/log", { headers: { authorization: `Bearer ${"x".repeat(43)}` } });
        answers.other = await at("/secret");
        answers.above = await at("/..%2fsecret");
        answers.put = await at("/new", { method: "PUT", body: "x" });
      }
      return ask(url, init);
    }) as typeof fetch;
    expect(await bringFile(box, join(there, "log"), join(dir, "log"), never, { ...options, fetch: spying })).toBe(true);
    expect(answers).toEqual({ stranger: 401, guess: 401, other: 403, above: 400, put: 403 });
    expect(readdirSync(there).sort()).toEqual(["log", "secret"]);
  });

  it("take little of what a job's own program says in the server's place", async () => {
    // It says far more than any word of the server's, packed small: neither unpacked, nor read to its end.
    const packed = Bun.gzipSync(Buffer.alloc(50_000_000));
    let sent = 0;
    const endless = () =>
      new ReadableStream<Uint8Array>({
        pull(controller) {
          sent += 65_536;
          controller.enqueue(new Uint8Array(65_536));
        },
      });
    const says = [
      () => new Response(packed, { headers: { "content-encoding": "gzip" } }),
      () => new Response(endless()),
    ];
    for (const said of says) {
      using fake = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: said });
      const { box, options } = here();
      const inits: RequestInit[] = [];
      const ask = ((_: string, init: RequestInit) => {
        inits.push(init);
        return fetch(`http://127.0.0.1:${fake.port}/`, init);
      }) as typeof fetch;
      await expect(
        bringFile(box, join(there, "log"), join(dir, "log"), never, { ...options, fetch: ask, readyMs: 20 }),
      ).rejects.toThrow("the box's address never led there");
      for (const init of inits) expect(init).toMatchObject({ decompress: false, redirect: "error" });
    }
    expect(sent).toBeLessThan(50_000_000);
  });

  it("fail when one didn't come whole, or its box's address can't be taken away after", async () => {
    writeFileSync(join(from, "job.sh"), "x");
    const { box, options, published } = here();
    const ask = options.fetch as typeof fetch;
    const cut = ((url: string, init: RequestInit) =>
      ask(url, init.method === "PUT" ? { ...init, body: "y" } : init)) as typeof fetch;
    await expect(sendFiles(box, from, there, { ...options, fetch: cut })).rejects.toThrow(
      "the box didn't take `job.sh` whole (201)",
    );
    expect(published()).toBe(false);
    const open = here({ unpublish: () => Promise.reject(new Error("it stays")) });
    await expect(sendFiles(open.box, from, there, open.options)).rejects.toThrow("it stays");
    // Nor may its server go on.
    const deaf = here();
    const { run } = deaf.box;
    let server = 0;
    deaf.box.run = async (script) => {
      if (script.startsWith("kill ")) throw new Error("the box can't be asked");
      const said = await run(script);
      server = Number(said.out);
      return said;
    };
    await expect(sendFiles(deaf.box, from, there, deaf.options)).rejects.toThrow("the box can't be asked");
    expect(deaf.published()).toBe(false);
    process.kill(server);
    // Of a job that ended, the box goes: its file is here.
    expect(await bringFile(open.box, join(there, "job.sh"), join(dir, "back"), never, open.options)).toBe(true);
  });

  it("say what went wrong first, not that the box couldn't be cleaned up after", async () => {
    writeFileSync(join(from, "job.sh"), "x");
    const its = here();
    const run = its.box.run;
    let server = "";
    const box: CourierBox = {
      ...its.box,
      async run(script) {
        if (script.startsWith("kill ")) throw new Error("the box can't be asked");
        const said = await run(script);
        server = said.out.trim();
        return said;
      },
      unpublish: () => Promise.reject(new Error("it stays")),
    };
    const ask = its.options.fetch as typeof fetch;
    const refusing = ((url: string, init: RequestInit) =>
      init.method === "PUT" ? Promise.resolve(new Response("", { status: 507 })) : ask(url, init)) as typeof fetch;
    await expect(sendFiles(box, from, there, { ...its.options, fetch: refusing })).rejects.toThrow(
      "the box didn't take `job.sh` whole (507)",
    );
    process.kill(Number(server));
  });

  it("go only to an https address of the box, and only while they may", async () => {
    writeFileSync(join(from, "job.sh"), "x");
    for (const given of ["http://box.test", "nothing", "https://u:p@box.test", "https://box.test/?a=1"]) {
      const { box, options, asked } = here({ publish: async () => given });
      await expect(sendFiles(box, from, there, options)).rejects.toThrow("was given no https address");
      expect(asked).toEqual([]);
    }
    // An address may take a moment to lead there.
    const slow = here();
    const ask = slow.options.fetch as typeof fetch;
    let asks = 0;
    const later = ((url: string, init: RequestInit) =>
      ++asks < 3 ? Promise.reject(new Error("no such host")) : ask(url, init)) as typeof fetch;
    await sendFiles(slow.box, from, there, { ...slow.options, fetch: later });
    expect(readFileSync(join(there, "job.sh"), "utf8")).toBe("x");
    const nowhere = here({ publish: async () => "https://box.test" });
    await expect(sendFiles(nowhere.box, from, there, { ...nowhere.options, readyMs: 20 })).rejects.toThrow(
      "the box's address never led there",
    );
    const stop = new AbortController();
    stop.abort(new Error("canceled"));
    const { box, options, published } = here();
    await expect(bringFile(box, join(there, "log"), join(dir, "log"), stop.signal, options)).rejects.toThrow(
      "canceled",
    );
    expect(published()).toBe(false);
  });

  it("don't go when the box can't take them, or answers something else", async () => {
    writeFileSync(join(from, "job.sh"), "x");
    let tries = 0;
    const without = here({
      run: async () => {
        tries++;
        return { code: 127, out: "sh: python3: not found\n" };
      },
    });
    await expect(sendFiles(without.box, from, there, without.options)).rejects.toThrow(
      "the box couldn't take files (exit 127: sh: python3: not found)",
    );
    expect(tries).toBe(3);
    const { box, options } = here();
    const ask = options.fetch as typeof fetch;
    const broken = ((url: string, init: RequestInit) =>
      url.endsWith("/log") ? Promise.resolve(new Response("no", { status: 502 })) : ask(url, init)) as typeof fetch;
    await expect(
      bringFile(box, join(there, "log"), join(dir, "log"), never, { ...options, fetch: broken }),
    ).rejects.toThrow("the box didn't give `log` (502)");
  });

  it("say a token's hash only, where the server starts", async () => {
    writeFileSync(join(from, "job.sh"), "x");
    const { box, scripts, asked, options } = here();
    await sendFiles(box, from, there, options);
    const token = asked[0]?.authorization as string;
    expect(scripts[0]).toContain(createHash("sha256").update(token).digest("hex"));
  });
});
