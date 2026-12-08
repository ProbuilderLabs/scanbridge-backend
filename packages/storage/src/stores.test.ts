import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { assertSafeKey, type BlobStore } from "./blob-store.ts";
import { createFsStore } from "./fs-store.ts";
import { createS3Store } from "./s3-store.ts";

describe("assertSafeKey", () => {
  it("allows id style keys", () => {
    expect(() => assertSafeKey("studies/3f2a/0.bin")).not.toThrow();
  });

  it("blocks traversal, absolute paths and odd characters", () => {
    for (const key of ["../etc/passwd", "a/../../b", "/root", "a//b", "a b", "", "a/"]) {
      expect(() => assertSafeKey(key), key).toThrow(/unsafe/);
    }
  });
});

/** The same behaviour is expected from every store. */
function contract(name: string, make: () => Promise<BlobStore>) {
  describe(name, () => {
    it("puts, gets and deletes", async () => {
      const store = await make();
      const data = new Uint8Array([1, 2, 3, 250]);
      await store.put("studies/abc/0.bin", data);
      expect(await store.get("studies/abc/0.bin")).toEqual(data);
      await store.delete("studies/abc/0.bin");
      expect(await store.get("studies/abc/0.bin")).toBeNull();
    });

    it("returns null for missing keys and deletes them quietly", async () => {
      const store = await make();
      expect(await store.get("studies/missing/0.bin")).toBeNull();
      await expect(store.delete("studies/missing/0.bin")).resolves.toBeUndefined();
    });

    it("overwrites on put", async () => {
      const store = await make();
      await store.put("k/1", new Uint8Array([1]));
      await store.put("k/1", new Uint8Array([2]));
      expect(await store.get("k/1")).toEqual(new Uint8Array([2]));
    });
  });
}

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

contract("fs store", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scanbridge-store-"));
  dirs.push(dir);
  return createFsStore(dir);
});

const s3 = process.env.TEST_S3_ENDPOINT;
describe.skipIf(!s3)("s3 store", () => {
  contract("against a local S3 server", async () => {
    const store = createS3Store({
      endpoint: s3 as string,
      bucket: "scanbridge-test",
      accessKeyId: process.env.TEST_S3_ACCESS_KEY_ID ?? "scanbridge",
      secretAccessKey: process.env.TEST_S3_SECRET_ACCESS_KEY ?? "scanbridge-dev-only",
    });
    await store.ensureBucket();
    return store;
  });
});
