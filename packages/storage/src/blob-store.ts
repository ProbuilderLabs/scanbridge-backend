/**
 * Where encrypted studies and reports live. Everything stored is already
 * sealed by @scanbridge/crypto, so a store only ever sees ciphertext. Keys are
 * random ids chosen by us, never names.
 */
export interface BlobStore {
  put(key: string, data: Uint8Array): Promise<void>;
  /** Null when the key does not exist. */
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<void>;
}

/** Keys are ids and slashes only, so they can never climb out of a folder. */
export function assertSafeKey(key: string): void {
  if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(key) || key.split("/").includes("..")) {
    throw new Error(`unsafe storage key: ${key}`);
  }
}
