import { parseBeat, type Starter } from "./starter.ts";

/*
 * What a starter answers over the web (docs/plan/standby.md › What the two say), the same wherever it runs: a function
 * from a request to its answer, with nothing of Bun's or of a host's. Its address is public, so what doesn't have the
 * router's key learns nothing, not even that there is a starter.
 */

/** Said of what was here, and is no more. */
export const GONE = 410;

/** How long what a machine asks its router's standby may be: a part of a job's log, and what the job gave. */
const MOST_ASKED = 6 * 1024 * 1024;

/** How long a beat may be: a router with a pattern among its watched branches says the heads of all it ever saw. */
export const MOST_BEAT = 16 * 1024 * 1024;

/** What a starter knows its router's key by: from this no one gets the key. */
export async function hashOf(key: string): Promise<string> {
  return inHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
}

const inHex = (bytes: ArrayBuffer): string =>
  [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/**
 * The key by which a starter knows one of its router's machines: made from the hash alone, so that the starter keeps no list, and
 * nobody who has one gets the hash or another's.
 */
export async function machineKey(hash: string, machine: string): Promise<string> {
  const bytes = (text: string) => new TextEncoder().encode(text);
  const how = { name: "HMAC", hash: "SHA-256" };
  const key = await crypto.subtle.importKey("raw", bytes(hash), how, false, ["sign"]);
  return inHex(await crypto.subtle.sign("HMAC", key, bytes(`machine ${machine}`)));
}

/** Whether two hashes are the same, in as long as it takes for any two. */
function same(a: string, b: string): boolean {
  let other = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) other |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return other === 0;
}

/** A request's body, or nothing when it is longer than `most`. */
async function bodyOf(request: Request, most: number): Promise<string | undefined> {
  const text = new TextDecoder();
  let [said, size] = ["", 0];
  for await (const chunk of (request.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > most) return undefined;
    said += text.decode(chunk, { stream: true });
  }
  return said + text.decode();
}

/** Whether a request comes from the router whose key has this hash (`hashOf`). */
export async function isFor(request: Request, hash: string): Promise<boolean> {
  const given = /^Bearer ([\w-]{1,200})$/.exec(request.headers.get("authorization") ?? "")?.[1];
  return given !== undefined && same(await hashOf(given), hash);
}

/** Which of the machines of the router whose key has this hash a request comes from, if it does from one (`machineKey`). */
export async function machineOf(request: Request, hash: string): Promise<string | undefined> {
  const its = /^Machine ([0-9a-f]{32})\.([0-9a-f]{64})$/.exec(request.headers.get("authorization") ?? "");
  const [, machine, key] = its ?? [];
  if (machine === undefined || key === undefined) return undefined;
  return same(await machineKey(hash, machine), key) ? machine : undefined;
}

/** What answers the requests to a starter, of the router whose key has this hash. */
export function starterApi(
  starter: Pick<Starter, "hear" | "parcel" | "log" | "machine">,
  hash: string,
): (request: Request) => Promise<Response> {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("the starter wasn't given the hash of its router's key");
  const nothing = () => new Response("not found\n", { status: 404 });
  const text = (said: string | undefined) =>
    said === undefined ? new Response("gone\n", { status: GONE }) : new Response(said);
  return async (request) => {
    // A stranger's `Host` may be no name at all.
    const path = URL.parse(request.url)?.pathname;
    if (path === undefined) return nothing();
    const machine = await machineOf(request, hash);
    // One of its machines may ask its standby, and nothing else.
    if (machine !== undefined && request.method === "POST" && path === "/machine") {
      const asked = await bodyOf(request, MOST_ASKED);
      if (asked === undefined) return new Response("it is too long\n", { status: 413 });
      try {
        const said = await starter.machine(machine, asked);
        // None is there that it could ask.
        return said === undefined ? new Response(null, { status: 204 }) : new Response(said);
      } catch (error) {
        return new Response(`${(error as Error).message}\n`, { status: 503 });
      }
    }
    if (!(await isFor(request, hash))) return nothing();
    if (request.method === "POST" && path === "/beat") {
      const said = await bodyOf(request, MOST_BEAT);
      if (said === undefined) return new Response("it is too long\n", { status: 413 });
      let beat: ReturnType<typeof parseBeat>;
      try {
        beat = parseBeat(JSON.parse(said));
      } catch {
        beat = "it isn't JSON";
      }
      return typeof beat === "string"
        ? new Response(`${beat}\n`, { status: 400 })
        : Response.json(await starter.hear(beat));
    }
    const [, parcel, job] = /^\/parcels\/([\w-]{1,64})(?:\/logs\/([\w-]{1,64}))?$/.exec(path) ?? [];
    if (request.method !== "GET" || parcel === undefined) return nothing();
    return text(await (job === undefined ? starter.parcel(parcel) : starter.log(parcel, job)));
  };
}
