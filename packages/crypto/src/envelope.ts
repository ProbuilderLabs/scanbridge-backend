/**
 * Envelope encryption for studies and reports at rest (plan section 7.3).
 * Each study gets its own random data key; only the data key, wrapped by the
 * master key, is stored next to the ciphertext. Rotating the master key means
 * rewrapping small keys, not re-encrypting every scan.
 *
 * AES-256-GCM throughout. Ciphertext layout: version (1) | iv (12) | tag (16) | data.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const HEADER = 1 + IV_BYTES + TAG_BYTES;

export class EnvelopeError extends Error {
  override name = "EnvelopeError";
}

function checkKey(key: Uint8Array, what: string) {
  if (key.length !== KEY_BYTES) throw new EnvelopeError(`${what} must be ${KEY_BYTES} bytes`);
}

/** Reads the master key from base64 (for example an environment variable). */
export function parseMasterKey(base64: string): Buffer {
  const key = Buffer.from(base64, "base64");
  checkKey(key, "master key");
  return key;
}

export function generateDataKey(): Buffer {
  return randomBytes(KEY_BYTES);
}

/**
 * Encrypts `plaintext`. `context` (for example the study id) is bound to the
 * ciphertext as associated data, so a blob moved to another record fails to
 * decrypt instead of showing the wrong patient's scan.
 */
export function seal(plaintext: Uint8Array, key: Uint8Array, context = ""): Buffer {
  checkKey(key, "key");
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(context, "utf8"));
  const data = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([Buffer.from([VERSION]), iv, cipher.getAuthTag(), data]);
}

export function open(sealed: Uint8Array, key: Uint8Array, context = ""): Buffer {
  checkKey(key, "key");
  const buf = Buffer.from(sealed);
  if (buf.length < HEADER || buf[0] !== VERSION) {
    throw new EnvelopeError("not a sealed blob of a known version");
  }
  const iv = buf.subarray(1, 1 + IV_BYTES);
  const tag = buf.subarray(1 + IV_BYTES, HEADER);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(context, "utf8"));
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(buf.subarray(HEADER)), decipher.final()]);
  } catch {
    throw new EnvelopeError("decryption failed: wrong key, wrong context or tampered data");
  }
}

/** Wraps a data key with the master key, as base64 for a database column. */
export function wrapDataKey(dataKey: Uint8Array, masterKey: Uint8Array, context: string): string {
  checkKey(dataKey, "data key");
  return seal(dataKey, masterKey, `datakey:${context}`).toString("base64");
}

export function unwrapDataKey(wrapped: string, masterKey: Uint8Array, context: string): Buffer {
  return open(Buffer.from(wrapped, "base64"), masterKey, `datakey:${context}`);
}
