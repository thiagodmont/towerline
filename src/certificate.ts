import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign, X509Certificate } from "node:crypto";
import { closeSync, fchmodSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

/*
 * The router's own certificate (docs/plan/joining.md › Connecting them): made here, with no tool to install, and
 * trusted by its fingerprint alone, so it names no address and no authority signs it.
 */

/** A certificate with its private key, both PEM, and its fingerprint: the SHA-256 of the certificate, in hex. */
export interface Certificate {
  cert: string;
  key: string;
  fingerprint: string;
}

/** TLS 1.3 and nothing older, as Bun's servers and `fetch` take it: both ends are Towerline's. */
export const TLS_1_3 = { minVersion: "TLSv1.3" } as const;

/**
 * What `fetch` is told to trust this certificate alone (PEM), and no authority. Its name isn't checked: the certificate says whose
 * it is, and it has none. `rejectUnauthorized` is said: NODE_TLS_REJECT_UNAUTHORIZED=0 in the environment would have any do.
 */
export const trusting = (cert: string) => ({
  ...{ ca: cert, checkServerIdentity: () => undefined, rejectUnauthorized: true, ...TLS_1_3 },
});

/** A DER value: its tag, its length, its content. */
function der(tag: number, ...parts: Uint8Array[]): Buffer {
  const body = Buffer.concat(parts);
  const n = body.length;
  const length = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

const sequence = (...parts: Uint8Array[]) => der(0x30, ...parts);
const oid = (hex: string) => der(0x06, Buffer.from(hex, "hex"));
const TRUE = der(0x01, Buffer.from([0xff]));
const ECDSA_SHA256 = sequence(oid("2a8648ce3d040302"));
const COMMON_NAME = oid("550403");
const BASIC_CONSTRAINTS = oid("551d13");

/** A time, as a certificate says it (`GeneralizedTime`). */
function at(date: Date): Buffer {
  return der(0x18, Buffer.from(`${date.toISOString().replace(/[-:T]/g, "").slice(0, 14)}Z`));
}

/** The fingerprint of a certificate's bytes (DER). */
export function fingerprintOf(raw: Uint8Array): string {
  return createHash("sha256").update(raw).digest("hex");
}

/**
 * Makes a certificate of its own (P-256, signed by itself). It doesn't end: whoever trusts it does by its fingerprint,
 * so an end date would only cut every runner off one day. It starts a day before, for a machine whose clock is behind.
 */
export function makeCertificate(now: number = Date.now()): Certificate {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const name = sequence(der(0x31, sequence(COMMON_NAME, der(0x0c, Buffer.from("towerline router")))));
  const serial = randomBytes(16);
  // A positive number, with no zero in front.
  serial[0] = ((serial[0] as number) & 0x7f) | 0x01;
  const body = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, serial),
    ECDSA_SHA256,
    name,
    sequence(at(new Date(now - 24 * 3600_000)), at(new Date("9999-12-31T23:59:59Z"))),
    name,
    publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, sequence(sequence(BASIC_CONSTRAINTS, TRUE, der(0x04, sequence(TRUE))))),
  );
  const raw = sequence(body, ECDSA_SHA256, der(0x03, Buffer.from([0]), sign("sha256", body, privateKey)));
  const lines = raw.toString("base64").match(/.{1,64}/g) as string[];
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
    fingerprint: fingerprintOf(raw),
  };
}

/**
 * Writes a file only its user can read, beside itself, then puts it in place: whole, or not at all. `isSafe`: it is on the disk
 * by then, whatever becomes of the machine.
 */
export function writeSecret(path: string, text: string | Uint8Array, isSafe = false): void {
  const temporary = `${path}.${crypto.randomUUID()}`;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
      // All of it, or it throws: `writeSync` may write a part, on a disk that is full.
      writeFileSync(fd, text);
      if (isSafe) fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** Makes a certificate and keeps it at `path`, in place of any there: who trusted that one trusts this machine no more. */
export function newCertificate(path: string): Certificate {
  const made = makeCertificate();
  writeSecret(path, made.cert + made.key, true);
  return made;
}

/** The certificate kept at `path`, made the first time. One there that can't be read is said, never replaced: runners trust it. */
export function keptCertificate(path: string): Certificate {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as { code?: unknown }).code !== "ENOENT") throw error;
    return newCertificate(path);
  }
  try {
    const [cert] = /-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----\n/.exec(text) as RegExpExecArray;
    const key = text.slice(text.indexOf("-----BEGIN PRIVATE KEY-----"));
    const read = new X509Certificate(cert);
    if (!read.checkPrivateKey(createPrivateKey(key))) throw new Error("its key is another's");
    return { cert, key, fingerprint: fingerprintOf(read.raw) };
  } catch {
    throw new Error(
      `\`${path}\` isn't this machine's certificate any more: remove it to make a new one (every runner then joins again)`,
    );
  }
}
