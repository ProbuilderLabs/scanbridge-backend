import { AwsClient } from "aws4fetch";
import { assertSafeKey, type BlobStore } from "./blob-store.ts";

export interface S3Options {
  /** For example http://localhost:8333 (SeaweedFS) or https://<ref>.storage.supabase.co/storage/v1/s3 */
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Signing region: the project's region on Supabase, "auto" on R2. */
  region?: string;
}

/** S3 compatible store (SeaweedFS locally, Supabase or Cloudflare R2 in the cloud), path style URLs. */
export function createS3Store(opts: S3Options): BlobStore & { ensureBucket(): Promise<void> } {
  const client = new AwsClient({
    accessKeyId: opts.accessKeyId,
    secretAccessKey: opts.secretAccessKey,
    service: "s3",
    region: opts.region ?? "auto",
  });
  const base = `${opts.endpoint.replace(/\/$/, "")}/${opts.bucket}`;
  const url = (key: string) => {
    assertSafeKey(key);
    return `${base}/${key}`;
  };
  const fail = async (what: string, res: Response): Promise<never> => {
    throw new Error(`s3 ${what} failed: ${res.status} ${await res.text()}`);
  };

  return {
    async ensureBucket() {
      // Some hosts (Supabase) refuse to create a bucket that is already there.
      if ((await client.fetch(base, { method: "HEAD" })).ok) return;
      const res = await client.fetch(base, { method: "PUT" });
      // 409 means it already exists, which is what we want.
      if (!res.ok && res.status !== 409) await fail("create bucket", res);
    },
    async put(key, data) {
      const res = await client.fetch(url(key), {
        method: "PUT",
        body: data,
        headers: { "content-type": "application/octet-stream" },
      });
      if (!res.ok) await fail("put", res);
    },
    async get(key) {
      const res = await client.fetch(url(key));
      if (res.status === 404) return null;
      if (!res.ok) await fail("get", res);
      return new Uint8Array(await res.arrayBuffer());
    },
    async delete(key) {
      const res = await client.fetch(url(key), { method: "DELETE" });
      if (!res.ok && res.status !== 404) await fail("delete", res);
    },
  };
}
