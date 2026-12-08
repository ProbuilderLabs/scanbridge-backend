/**
 * Resumable uploads for weak connections. A facility uploads each
 * deidentified file in chunks; a dropped connection resumes from the last
 * chunk that arrived instead of starting again. Finished uploads are turned
 * into a study by the intake service.
 *
 * Chunks are sealed with a data key of the upload's own, so the store still
 * only ever sees ciphertext. Each chunk is its own object because S3 cannot
 * append, and its key carries a random suffix so two racing writers can never
 * overwrite each other's bytes.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { generateDataKey, open, seal, unwrapDataKey, wrapDataKey } from "@scanbridge/crypto";
import { type Db, schema } from "@scanbridge/db";
import type { BlobStore } from "@scanbridge/storage";
import { and, count, eq, gt, inArray, lt, sql } from "drizzle-orm";
import { LIMITS } from "./manifest.ts";

const { facilities, uploads } = schema;

export const UPLOAD_LIMITS = {
  /** Largest chunk accepted in one request. */
  maxChunkBytes: 8 * 1024 * 1024,
  /** Unfinished uploads one facility may hold at once. */
  maxOpen: LIMITS.maxFiles * 2,
  ttlMs: 24 * 60 * 60 * 1000,
} as const;

export type UploadFailure =
  | "not_found"
  | "offset_mismatch"
  | "too_large"
  | "incomplete"
  | "too_many"
  | "forbidden";

export class UploadError extends Error {
  override name = "UploadError";
  readonly reason: UploadFailure;
  /** The offset the server has, for a mismatch. */
  readonly offset: number | undefined;

  constructor(reason: UploadFailure, message: string, offset?: number) {
    super(message);
    this.reason = reason;
    this.offset = offset;
  }
}

export interface UploadStatus {
  id: string;
  length: number;
  offset: number;
  expiresAt: Date;
}

const keyContext = (id: string) => `upload:${id}`;
const chunkContext = (id: string, offset: number) => `upload:${id}:${offset}`;

export function createUploads({
  db,
  store,
  masterKey,
}: {
  db: Db;
  store: BlobStore;
  masterKey: Uint8Array;
}) {
  async function row(facility: string, id: string, now: Date) {
    const [found] = await db.select().from(uploads).where(eq(uploads.id, id));
    // Another facility's upload is reported as missing, not forbidden.
    if (!found || found.facilityAddress !== facility || found.expiresAt <= now) return null;
    return found;
  }

  async function dropRows(rows: { id: string; parts: { key: string }[] }[]) {
    await Promise.all(rows.flatMap((r) => r.parts.map((p) => store.delete(p.key))));
    if (rows.length > 0) {
      await db.delete(uploads).where(
        inArray(
          uploads.id,
          rows.map((r) => r.id),
        ),
      );
    }
  }

  const service = {
    async create(facility: string, length: number, now = new Date()): Promise<UploadStatus> {
      const [owner] = await db
        .select({ status: facilities.status })
        .from(facilities)
        .where(eq(facilities.accountAddress, facility));
      if (owner?.status !== "Active") {
        throw new UploadError("forbidden", "only verified facilities can upload studies");
      }
      if (!Number.isSafeInteger(length) || length < 1 || length > LIMITS.maxFileBytes) {
        throw new UploadError("too_large", `a file must be 1 byte to ${LIMITS.maxFileBytes} bytes`);
      }
      const [unfinished] = await db
        .select({ n: count() })
        .from(uploads)
        .where(and(eq(uploads.facilityAddress, facility), gt(uploads.expiresAt, now)));
      if ((unfinished?.n ?? 0) >= UPLOAD_LIMITS.maxOpen) {
        throw new UploadError("too_many", "too many unfinished uploads; finish or cancel some");
      }
      const id = randomUUID();
      const expiresAt = new Date(now.getTime() + UPLOAD_LIMITS.ttlMs);
      await db.insert(uploads).values({
        id,
        facilityAddress: facility,
        length,
        dataKeyWrapped: wrapDataKey(generateDataKey(), masterKey, keyContext(id)),
        expiresAt,
      });
      return { id, length, offset: 0, expiresAt };
    },

    async status(facility: string, id: string, now = new Date()): Promise<UploadStatus | null> {
      const found = await row(facility, id, now);
      return found
        ? { id, length: found.length, offset: found.offset, expiresAt: found.expiresAt }
        : null;
    },

    /** Adds the next chunk. `offset` must be exactly what the server has. */
    async append(
      facility: string,
      id: string,
      offset: number,
      bytes: Uint8Array,
      now = new Date(),
    ): Promise<UploadStatus> {
      const found = await row(facility, id, now);
      if (!found) throw new UploadError("not_found", "no such upload");
      if (offset !== found.offset) {
        throw new UploadError("offset_mismatch", "the upload is at another offset", found.offset);
      }
      const status = { id, length: found.length, offset, expiresAt: found.expiresAt };
      if (bytes.length === 0) return status;
      if (offset + bytes.length > found.length) {
        throw new UploadError("too_large", "more bytes than the upload declared");
      }

      const key = `uploads/${id}/${offset}.${randomBytes(6).toString("hex")}`;
      const dataKey = unwrapDataKey(found.dataKeyWrapped, masterKey, keyContext(id));
      await store.put(key, seal(bytes, dataKey, chunkContext(id, offset)));
      const next = offset + bytes.length;
      const updated = await db
        .update(uploads)
        .set({
          offset: next,
          parts: sql`${uploads.parts} || ${JSON.stringify([{ key, bytes: bytes.length }])}::jsonb`,
        })
        .where(and(eq(uploads.id, id), eq(uploads.offset, offset)))
        .returning({ offset: uploads.offset });
      if (updated.length === 0) {
        // Someone else's chunk landed first; ours is not listed, so drop it.
        await store.delete(key);
        const current = await service.status(facility, id, now);
        throw new UploadError("offset_mismatch", "another chunk arrived first", current?.offset);
      }
      return { ...status, offset: next };
    },

    /** The files of finished uploads, in the order given. */
    async take(facility: string, ids: readonly string[], now = new Date()): Promise<Uint8Array[]> {
      if (new Set(ids).size !== ids.length) {
        throw new UploadError("incomplete", "the same upload is listed twice");
      }
      return Promise.all(
        ids.map(async (id, i) => {
          const found = await row(facility, id, now);
          if (!found) throw new UploadError("not_found", `upload ${i + 1} was not found`);
          if (found.offset !== found.length) {
            throw new UploadError("incomplete", `upload ${i + 1} has not finished`);
          }
          const dataKey = unwrapDataKey(found.dataKeyWrapped, masterKey, keyContext(id));
          const out = new Uint8Array(found.length);
          let at = 0;
          for (const part of found.parts) {
            const sealed = await store.get(part.key);
            if (!sealed) throw new UploadError("incomplete", `upload ${i + 1} is missing a chunk`);
            const chunk = open(sealed, dataKey, chunkContext(id, at));
            out.set(chunk, at);
            at += chunk.length;
          }
          if (at !== found.length) {
            throw new UploadError("incomplete", `upload ${i + 1} is missing a chunk`);
          }
          return out;
        }),
      );
    },

    /** Removes uploads of this facility, e.g. once their study is stored. */
    async discard(facility: string, ids: readonly string[]) {
      if (ids.length === 0) return;
      const rows = await db
        .select({ id: uploads.id, parts: uploads.parts })
        .from(uploads)
        .where(and(eq(uploads.facilityAddress, facility), inArray(uploads.id, [...ids])));
      await dropRows(rows);
    },

    /** Deletes every expired upload and its chunks. Returns how many. */
    async sweep(now = new Date()) {
      const rows = await db
        .select({ id: uploads.id, parts: uploads.parts })
        .from(uploads)
        .where(lt(uploads.expiresAt, now));
      await dropRows(rows);
      return rows.length;
    },
  };
  return service;
}

export type Uploads = ReturnType<typeof createUploads>;
