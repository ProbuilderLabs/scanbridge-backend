import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Db, schema } from "@scanbridge/db";
import { freshTestDb, TEST_DATABASE_URL } from "@scanbridge/db/testing";
import { createFsStore } from "@scanbridge/storage";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createUploads, UPLOAD_LIMITS, UploadError, type Uploads } from "./uploads.ts";

const FACILITY = "GUPLOADFACILITY";
const OTHER = "GOTHERFACILITY";
const PENDING = "GPENDINGUPLOADER";
const bytes = (n: number, fill: number) => new Uint8Array(n).fill(fill);

async function failure(promise: Promise<unknown>) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(UploadError);
  return error as UploadError;
}

describe.skipIf(!TEST_DATABASE_URL)("resumable uploads", () => {
  let handle: Awaited<ReturnType<typeof freshTestDb>>;
  let db: Db;
  let dir: string;
  let uploads: Uploads;

  beforeAll(async () => {
    handle = await freshTestDb(TEST_DATABASE_URL as string);
    db = handle.db;
    dir = await mkdtemp(join(tmpdir(), "scanbridge-uploads-"));
    uploads = createUploads({ db, store: createFsStore(dir), masterKey: randomBytes(32) });
    await db.insert(schema.facilities).values([
      { accountAddress: FACILITY, country: "NG", status: "Active", registeredAt: new Date() },
      { accountAddress: OTHER, country: "GH", status: "Active", registeredAt: new Date() },
      { accountAddress: PENDING, country: "NG", status: "Pending", registeredAt: new Date() },
    ]);
  });
  afterAll(async () => {
    await handle.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("assembles a file sent in chunks and stores only ciphertext", async () => {
    const first = bytes(5, 1);
    const second = bytes(3, 2);
    const { id } = await uploads.create(FACILITY, 8);
    expect((await uploads.append(FACILITY, id, 0, first)).offset).toBe(5);
    expect((await uploads.append(FACILITY, id, 5, second)).offset).toBe(8);

    const parts = await readdir(join(dir, "uploads", id));
    expect(parts).toHaveLength(2);
    const onDisk = await readFile(join(dir, "uploads", id, parts[0] as string));
    expect(onDisk.includes(Buffer.from(first))).toBe(false);

    const [file] = await uploads.take(FACILITY, [id]);
    expect(Array.from(file as Uint8Array)).toEqual([1, 1, 1, 1, 1, 2, 2, 2]);
  });

  it("reports where an upload stands so a client can resume", async () => {
    const { id } = await uploads.create(FACILITY, 10);
    await uploads.append(FACILITY, id, 0, bytes(4, 9));
    expect(await uploads.status(FACILITY, id)).toMatchObject({ length: 10, offset: 4 });
  });

  it("refuses a chunk at the wrong offset and says where the upload is", async () => {
    const { id } = await uploads.create(FACILITY, 10);
    await uploads.append(FACILITY, id, 0, bytes(4, 1));
    const error = await failure(uploads.append(FACILITY, id, 0, bytes(4, 1)));
    expect(error.reason).toBe("offset_mismatch");
    expect(error.offset).toBe(4);
  });

  it("refuses more bytes than declared", async () => {
    const { id } = await uploads.create(FACILITY, 4);
    expect((await failure(uploads.append(FACILITY, id, 0, bytes(5, 1)))).reason).toBe("too_large");
  });

  it("keeps one chunk when two arrive for the same offset at once", async () => {
    const { id } = await uploads.create(FACILITY, 4);
    const results = await Promise.allSettled([
      uploads.append(FACILITY, id, 0, bytes(4, 1)),
      uploads.append(FACILITY, id, 0, bytes(4, 2)),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await readdir(join(dir, "uploads", id))).toHaveLength(1);
    const [file] = await uploads.take(FACILITY, [id]);
    expect(new Set(file)).toHaveProperty("size", 1);
  });

  it("hides one facility's uploads from another", async () => {
    const { id } = await uploads.create(FACILITY, 4);
    expect(await uploads.status(OTHER, id)).toBeNull();
    expect((await failure(uploads.append(OTHER, id, 0, bytes(4, 1)))).reason).toBe("not_found");
    expect((await failure(uploads.take(OTHER, [id]))).reason).toBe("not_found");
  });

  it("only takes finished uploads, each once", async () => {
    const { id } = await uploads.create(FACILITY, 4);
    await uploads.append(FACILITY, id, 0, bytes(2, 1));
    expect((await failure(uploads.take(FACILITY, [id]))).reason).toBe("incomplete");
    await uploads.append(FACILITY, id, 2, bytes(2, 1));
    expect((await failure(uploads.take(FACILITY, [id, id]))).reason).toBe("incomplete");
  });

  it("checks the facility and the size before creating", async () => {
    expect((await failure(uploads.create(PENDING, 4))).reason).toBe("forbidden");
    expect((await failure(uploads.create(FACILITY, 0))).reason).toBe("too_large");
    expect((await failure(uploads.create(FACILITY, 101 * 1024 * 1024))).reason).toBe("too_large");
  });

  it("caps how many unfinished uploads a facility holds", async () => {
    await db.delete(schema.uploads);
    await Promise.all(
      Array.from({ length: UPLOAD_LIMITS.maxOpen }, () => uploads.create(OTHER, 1)),
    );
    expect((await failure(uploads.create(OTHER, 1))).reason).toBe("too_many");
    expect((await uploads.create(FACILITY, 1)).offset).toBe(0);
  });

  it("discards uploads with their chunks", async () => {
    const { id } = await uploads.create(FACILITY, 2);
    await uploads.append(FACILITY, id, 0, bytes(2, 3));
    await uploads.discard(FACILITY, [id]);
    expect(await uploads.status(FACILITY, id)).toBeNull();
    await expect(readdir(join(dir, "uploads", id))).resolves.toEqual([]);
  });

  it("sweeps expired uploads and treats them as gone", async () => {
    const created = new Date("2026-01-01T00:00:00Z");
    const later = new Date(created.getTime() + UPLOAD_LIMITS.ttlMs + 1);
    const { id } = await uploads.create(FACILITY, 2, created);
    await uploads.append(FACILITY, id, 0, bytes(2, 3), created);
    expect(await uploads.status(FACILITY, id, later)).toBeNull();
    expect(await uploads.sweep(later)).toBeGreaterThanOrEqual(1);
    await expect(readdir(join(dir, "uploads", id))).resolves.toEqual([]);
  });
});
