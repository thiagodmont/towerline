import { createHash, randomBytes, randomInt } from "node:crypto";
import { createReadStream, createWriteStream, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebStream } from "node:stream/web";
import { printable } from "./printable.ts";

/*
 * Files to and from a box whose provider has no way to send one (docs/plan/boxes.md › Celesto's computers): a small
 * server on the box, there while they go, behind the https address its provider gives one of the box's ports. Anyone may
 * reach that address, so each server takes one token, made for it. What starts the server says the token's hash only: a
 * provider may keep the commands it is given.
 */

/** What carries files needs of a box. */
export interface CourierBox {
  /** Runs a short shell script there. */
  run(script: string): Promise<{ code: number; out: string }>;
  /** Gives a port of it a public address, which is what it answers. */
  publish(port: number): Promise<string>;
  /** Takes the address away. */
  unpublish(port: number): Promise<void>;
}

export interface CourierOptions {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** How long its address may take to lead there. */
  readyMs?: number;
}

/** How long its server lives, in seconds, when no one stops it: as long as its files may take to go. */
const LIFE_S = 11 * 60;
const SEND_MS = 10 * 60_000;
const READY_MS = 60_000;
const ASK_MS = 10_000;
/** More than its longest word, which is a SHA-256 in hex. */
const WORD = 100;
/** Nothing is asked for packed, and what the box says so isn't unpacked here: a few bytes could become gigabytes. */
const PLAIN = { redirect: "error", decompress: false, timeout: false } as const;

/**
 * The server, in Python, which stands in for a program of its own: it answers whoever has the token whose hash it was
 * given. It takes files into its folder, or gives the one it was told to (`only`), and says a file it hasn't with 410:
 * the way there has a 404 of its own. It prints its process id once it listens. It isn't Python's own `HTTPServer`, which
 * looks up the machine's name as it starts: that may take a minute where no one answers.
 */
const SERVER = `import hashlib, hmac, http.server, os, re, shutil, socketserver, sys, threading
folder, port, want, life, only = sys.argv[1], int(sys.argv[2]), sys.argv[3], int(sys.argv[4]), sys.argv[5]
class Courier(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 60
    def log_message(self, *said):
        pass
    def answer(self, code, text=""):
        self.close_connection = True
        self.send_response(code)
        self.send_header("Content-Length", str(len(text)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(text.encode())
    def name(self):
        said = hashlib.sha256(self.headers.get("Authorization", "").encode()).hexdigest()
        if not hmac.compare_digest(said, want):
            return self.answer(401)
        if self.path != "/" and not re.fullmatch("/[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}", self.path):
            return self.answer(400)
        return self.path[1:]
    def do_GET(self):
        name = self.name()
        if name == "":
            self.answer(200, "ready")
        elif name is not None and name != only:
            self.answer(403)
        elif name is not None:
            try:
                file = open(os.path.join(folder, name), "rb")
            except OSError:
                return self.answer(410)
            with file:
                self.close_connection = True
                self.send_response(200)
                self.send_header("Content-Length", str(os.fstat(file.fileno()).st_size))
                self.send_header("Connection", "close")
                self.end_headers()
                shutil.copyfileobj(file, self.wfile)
    def do_PUT(self):
        name = self.name()
        if name is None:
            return
        left = int(self.headers.get("Content-Length") or -1)
        if name == "" or only or left < 0:
            return self.answer(403)
        part, sha = os.path.join(folder, name + ".part"), hashlib.sha256()
        with open(part, "wb") as file:
            while left > 0:
                some = self.rfile.read(min(left, 65536))
                if not some:
                    return self.answer(400)
                file.write(some)
                sha.update(some)
                left -= len(some)
        os.replace(part, os.path.join(folder, name))
        self.answer(201, sha.hexdigest())
class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True
server = Server(("0.0.0.0", port), Courier)
child = os.fork()
if child:
    print(child, flush=True)
    os._exit(0)
os.setsid()
null = os.open(os.devnull, os.O_RDWR)
for fd in (0, 1, 2):
    os.dup2(null, fd)
end = threading.Timer(life, os._exit, [0])
end.daemon = True
end.start()
server.serve_forever()
`;

/** The script that starts the server: its words are Towerline's own, a path, numbers and a hash. */
function serverScript(folder: string, port: number, want: string, only: string): string {
  return `python3 -I - ${folder} ${port} ${want} ${LIFE_S} '${only}' <<'TOWERLINE'\n${SERVER}TOWERLINE`;
}

/** An address a box's port was given, as it is asked: https, and nothing in it but its host. */
function addressOf(given: string): string {
  const url = URL.canParse(given) ? new URL(given) : undefined;
  if (url?.protocol !== "https:" || url.username !== "" || url.password !== "" || url.search !== "")
    throw new Error("the box's port was given no https address");
  return url.origin;
}

/** The start of what a server said, no more than its own words take: a job may have put another program in its place. */
async function wordOf(res: Response): Promise<string> {
  let said = Buffer.alloc(0);
  for await (const some of res.body ?? []) {
    said = Buffer.concat([said, some.subarray(0, WORD)]);
    // What is left of it isn't asked for.
    if (said.length >= WORD) break;
  }
  return said.toString("latin1", 0, WORD);
}

/** Runs `use` while a server of files is there, with its address and the header that opens it. */
async function serving<T>(
  box: CourierBox,
  { folder, only, signal }: { folder: string; only: string; signal: AbortSignal },
  { fetch: ask = fetch, sleep = Bun.sleep, readyMs = READY_MS }: CourierOptions,
  use: (address: string, headers: Record<string, string>) => Promise<T>,
): Promise<T> {
  const authorization = `Bearer ${randomBytes(32).toString("base64url")}`;
  const want = createHash("sha256").update(authorization).digest("hex");
  let started: { port: number; pid: string } | undefined;
  let said = "";
  for (let tries = 0; started === undefined && tries < 3; tries++) {
    // Any port that is free: a job's own servers may have taken some.
    const port = randomInt(20_000, 60_000);
    const { code, out } = await box.run(serverScript(folder, port, want, only));
    said = `exit ${code}: ${printable(out.trim().slice(0, 200))}`;
    if (code === 0 && /^\d+$/.test(out.trim())) started = { port, pid: out.trim() };
  }
  if (started === undefined) throw new Error(`the box couldn't take files (${said})`);
  const { port, pid } = started;
  // Both, whatever becomes of the other.
  const stop = async () => {
    const [server, address] = await Promise.allSettled([
      box.run(`kill ${pid} 2>/dev/null; exit 0`),
      box.unpublish(port),
    ]);
    for (const its of [address, server]) if (its.status === "rejected") throw its.reason;
  };
  let result: T;
  try {
    const address = addressOf(await box.publish(port));
    const headers = { authorization, "accept-encoding": "identity" };
    for (const end = performance.now() + readyMs; ; await sleep(500)) {
      signal.throwIfAborted();
      const limit = AbortSignal.any([signal, AbortSignal.timeout(ASK_MS)]);
      const here = await ask(`${address}/`, { ...PLAIN, headers, signal: limit })
        .then(async (res) => res.status === 200 && (await wordOf(res)) === "ready")
        .catch(() => false);
      if (here) break;
      if (performance.now() > end) throw new Error("the box's address never led there");
    }
    result = await use(address, headers);
  } catch (error) {
    await stop().catch(() => {});
    throw error;
  }
  // A box whose job is to begin has no server nor address left: it could serve there. One whose job ended goes, with both.
  await (only === "" ? stop() : stop().catch(() => {}));
  return result;
}

/** Sends a folder's files into a folder of the box, each checked there. */
export async function sendFiles(
  box: CourierBox,
  folder: string,
  into: string,
  options: CourierOptions = {},
): Promise<void> {
  const signal = AbortSignal.timeout(SEND_MS);
  const ask = options.fetch ?? fetch;
  await serving(box, { folder: into, only: "", signal }, options, async (address, headers) => {
    for (const name of readdirSync(folder)) {
      const path = join(folder, name);
      const sha = createHash("sha256");
      await pipeline(createReadStream(path), sha);
      const init = { ...PLAIN, method: "PUT", headers, body: Bun.file(path), signal };
      const res = await ask(`${address}/${name}`, init);
      const got = await wordOf(res);
      if (res.status !== 201 || got !== sha.digest("hex"))
        throw new Error(`the box didn't take \`${name}\` whole (${res.status})`);
    }
  });
}

/** Brings a file of the box here, as it comes: false when the box hasn't it. */
export async function bringFile(
  box: CourierBox,
  file: string,
  to: string,
  signal: AbortSignal,
  options: CourierOptions = {},
): Promise<boolean> {
  const only = basename(file);
  const ask = options.fetch ?? fetch;
  return serving(box, { folder: dirname(file), only, signal }, options, async (address, headers) => {
    const res = await ask(`${address}/${only}`, { ...PLAIN, headers, signal } as RequestInit);
    if (res.status === 410) return false;
    if (res.status !== 200 || res.body === null) throw new Error(`the box didn't give \`${only}\` (${res.status})`);
    await pipeline(Readable.fromWeb(res.body as WebStream), createWriteStream(to, { mode: 0o600 }), { signal });
    return true;
  });
}
