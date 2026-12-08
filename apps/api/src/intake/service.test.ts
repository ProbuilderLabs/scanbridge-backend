import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Db, schema } from "@scanbridge/db";
import { freshTestDb, TEST_DATABASE_URL } from "@scanbridge/db/testing";
import { Modality } from "@scanbridge/shared";
import { createFsStore } from "@scanbridge/storage";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IntakeError } from "./manifest.ts";
import { createIntake, type Intake } from "./service.ts";

const FACILITY = "GACTIVEFACILITY";
const PENDING = "GPENDINGFACILITY";
const jpeg = (fill: number) => Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, ...Array(64).fill(fill)]);

describe.skipIf(!TEST_DATABASE_URL)("intake service", () => {
  let handle: Awaited<ReturnType<typeof freshTestDb>>;
  let db: Db;
  let dir: string;
  let intake: Intake;

  beforeAll(async () => {
    handle = await freshTestDb(TEST_DATABASE_URL as string);
    db = handle.db;
    dir = await mkdtemp(join(tmpdir(), "scanbridge-intake-"));
    intake = createIntake({ db, store: createFsStore(dir), masterKey: randomBytes(32) });
    await db.insert(schema.facilities).values([
      { accountAddress: FACILITY, country: "NG", status: "Active", registeredAt: new Date() },
      { accountAddress: PENDING, country: "NG", status: "Pending", registeredAt: new Date() },
    ]);
  });
  afterAll(async () => {
    await handle.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("stores only ciphertext and records the study", async () => {
    const files = [jpeg(7), jpeg(8)];
    const result = await intake.ingest(FACILITY, Modality.XRAY, files);
    expect(result.duplicate).toBe(false);
    expect(result.studyHash).toMatch(/^[0-9a-f]{64}$/);

    const stored = await readdir(join(dir, "studies", result.studyId));
    expect(stored.sort()).toEqual(["0", "1"]);
    const onDisk = await readFile(join(dir, "studies", result.studyId, "0"));
    expect(onDisk.includes(Buffer.from(files[0] as Uint8Array))).toBe(false);

    const [row] = await db.select().from(schema.studies);
    expect(row).toMatchObject({
      id: result.studyId,
      facilityAddress: FACILITY,
      studyHash: result.studyHash,
      caseId: null,
    });
    expect(row?.dataKeyWrapped).not.toContain(result.studyId);
  });

  it("decrypts files back for viewing", async () => {
    const files = [jpeg(1), jpeg(2)];
    const { studyId } = await intake.ingest(FACILITY, Modality.XRAY, files);
    expect(await intake.readFile(studyId, 1)).toEqual(Buffer.from(files[1] as Uint8Array));
    expect(await intake.readFile(studyId, 5)).toBeNull();
  });

  it("returns the existing study for a repeat upload", async () => {
    const first = await intake.ingest(FACILITY, Modality.ECG, [jpeg(3)]);
    const again = await intake.ingest(FACILITY, Modality.ECG, [jpeg(3)]);
    expect(again).toMatchObject({ studyId: first.studyId, duplicate: true });
  });

  it("only accepts uploads from verified facilities", async () => {
    await expect(intake.ingest(PENDING, Modality.XRAY, [jpeg(4)])).rejects.toThrow(IntakeError);
    await expect(intake.ingest("GUNKNOWN", Modality.XRAY, [jpeg(4)])).rejects.toThrow(/verified/);
  });
});
