// PIN-wrapped keyfile format (ADR-0063 v1). 90-byte big-endian layout:
// version(1) kdf(1) log2_n(4) r(4) p(4) salt(16) nonce(12) wrapped_key(32) tag(16).

import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync,
} from "node:crypto";
import { errorMessage } from "@/lib/utils/error";

const VERSION_V1 = 0x01;
const KDF_SCRYPT = 0x01;

const SCRYPT_LOG2_N = 17;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEK_LENGTH = 32;

const SALT_LENGTH = 16;
const NONCE_LENGTH = 12;
const MASTER_KEY_LENGTH = 32;

const SCRYPT_MAXMEM = 256 * 1024 * 1024;

export const PIN_WRAPPED_KEYFILE_SIZE = 90;

export interface WrappedKeyfile {
  version: number;
  kdf: number;
  kdfLog2N: number;
  kdfR: number;
  kdfP: number;
  salt: Buffer;
  nonce: Buffer;
  wrappedKey: Buffer;
  tag: Buffer;
}

export function isWrappedKeyfile(buf: Buffer): boolean {
  return (
    buf.length === PIN_WRAPPED_KEYFILE_SIZE &&
    buf[0] === VERSION_V1 &&
    buf[1] === KDF_SCRYPT
  );
}

export function wrapMasterKey(masterKey: Buffer, pin: string): Buffer {
  if (masterKey.length !== MASTER_KEY_LENGTH) throw new Error(`master key must be ${MASTER_KEY_LENGTH} bytes`);
  assertValidPin(pin);

  const salt = randomBytes(SALT_LENGTH);
  const nonce = randomBytes(NONCE_LENGTH);
  const kek = deriveKek(pin, salt, SCRYPT_LOG2_N, SCRYPT_R, SCRYPT_P);

  const cipher = createCipheriv("aes-256-gcm", kek, nonce);
  const wrappedKey = Buffer.concat([cipher.update(masterKey), cipher.final()]);
  const tag = cipher.getAuthTag();

  kek.fill(0);

  return serialize({
    version: VERSION_V1,
    kdf: KDF_SCRYPT,
    kdfLog2N: SCRYPT_LOG2_N,
    kdfR: SCRYPT_R,
    kdfP: SCRYPT_P,
    salt,
    nonce,
    wrappedKey,
    tag,
  });
}

// The GCM auth tag is the PIN verifier: a tag mismatch throws InvalidPinError.
export function unwrapMasterKey(buf: Buffer, pin: string): Buffer {
  assertValidPin(pin);
  const parsed = parse(buf);

  const kek = deriveKek(pin, parsed.salt, parsed.kdfLog2N, parsed.kdfR, parsed.kdfP);

  try {
    const decipher = createDecipheriv("aes-256-gcm", kek, parsed.nonce);
    decipher.setAuthTag(parsed.tag);
    const masterKey = Buffer.concat([
      decipher.update(parsed.wrappedKey),
      decipher.final(),
    ]);
    if (masterKey.length !== MASTER_KEY_LENGTH) throw new Error(`unwrapped key wrong length: ${masterKey.length}`);
    return masterKey;
  } catch (err) {
    const msg = errorMessage(err);
    if (/authenticate|state|tag/i.test(msg)) throw new InvalidPinError();
    throw err;
  } finally {
    kek.fill(0);
  }
}

export class InvalidPinError extends Error {
  constructor() {
    super("invalid PIN");
    this.name = "InvalidPinError";
  }
}

function assertValidPin(pin: string): void {
  if (typeof pin !== "string" || !/^\d{6}$/.test(pin)) throw new Error("PIN must be exactly 6 digits");
}

function deriveKek(pin: string, salt: Buffer, log2N: number, r: number, p: number): Buffer {
  const n = 1 << log2N;
  return scryptSync(pin, salt, KEK_LENGTH, { N: n, r, p, maxmem: SCRYPT_MAXMEM });
}

function serialize(w: WrappedKeyfile): Buffer {
  const out = Buffer.alloc(PIN_WRAPPED_KEYFILE_SIZE);
  out[0] = w.version;
  out[1] = w.kdf;
  out.writeUInt32BE(w.kdfLog2N, 2);
  out.writeUInt32BE(w.kdfR, 6);
  out.writeUInt32BE(w.kdfP, 10);
  w.salt.copy(out, 14);
  w.nonce.copy(out, 30);
  w.wrappedKey.copy(out, 42);
  w.tag.copy(out, 74);
  return out;
}

function parse(buf: Buffer): WrappedKeyfile {
  if (buf.length !== PIN_WRAPPED_KEYFILE_SIZE) throw new Error(`wrapped keyfile wrong size: ${buf.length}`);
  if (buf[0] !== VERSION_V1) throw new Error(`unsupported wrapped keyfile version: 0x${buf[0].toString(16)}`);
  if (buf[1] !== KDF_SCRYPT) throw new Error(`unsupported KDF id: 0x${buf[1].toString(16)}`);
  return {
    version: buf[0],
    kdf: buf[1],
    kdfLog2N: buf.readUInt32BE(2),
    kdfR: buf.readUInt32BE(6),
    kdfP: buf.readUInt32BE(10),
    salt: buf.subarray(14, 30),
    nonce: buf.subarray(30, 42),
    wrappedKey: buf.subarray(42, 74),
    tag: buf.subarray(74, 90),
  };
}
