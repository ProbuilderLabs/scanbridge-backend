import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Db, schema } from "@scanbridge/db";
import { freshTestDb, TEST_DATABASE_URL } from "@scanbridge/db/testing";
import { Modality } from "@scanbridge/shared";
import type { OnchainCase } from "@scanbridge/stellar";
import { createFsStore } from "@scanbridge/storage";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IntakeError } from "./manifest.ts";
import { createIntake, type Intake, LinkError } from "./service.ts";

const FACILITY = "GACTIVEFACILITY";
const PENDING = "GPENDINGFACILITY";
const SECOND = "GSECONDFACILITY";
const jpeg = (fill: number) => Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, ...Array(64).fill(fill)]);

describe.skipIf(!TEST_DATABASE_URL)("intake service", () => {
  let handle: Awaited<ReturnType<typeof freshTestDb>>;
  let db: Db;
  let dir: string;
  let intake: Intake;
  const onchain = new Map<bigint, OnchainCase>();

  beforeAll(async () => {
    handle = await freshTestDb(TEST_DATABASE_URL as string);
    db = handle.db;
    dir = await mkdtemp(join(tmpdir(), "scanbridge-intake-"));
    intake = createIntake({
      db,
      store: createFsStore(dir),
      masterKey: randomBytes(32),
      cases: { getCase: async (id) => onchain.get(id) ?? null },
    });
    await db.insert(schema.facilities).values([
      { accountAddress: FACILITY, country: "NG", status: "Active", registeredAt: new Date() },
      { accountAddress: PENDING, country: "NG", status: "Pending", registeredAt: new Date() },
      { accountAddress: SECOND, country: "GH", status: "Active", registeredAt: new Date() },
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

  it("seals the brief and gives it back to whoever may view the study", async () => {
    const brief = { region: "Chest, PA", question: "Cough for 10 days. Pneumonia or TB?" };
    const { studyId } = await intake.ingest(FACILITY, Modality.XRAY, [jpeg(40)], brief);
    const [row] = await db.select().from(schema.studies).where(eq(schema.studies.id, studyId));
    expect(row?.briefSealed).toBeTruthy();
    expect(row?.briefSealed).not.toContain("Pneumonia");
    expect(Buffer.from(row?.briefSealed ?? "", "base64").includes("Pneumonia")).toBe(false);
    expect((await intake.viewable(FACILITY, studyId))?.brief).toEqual(brief);

    const plain = await intake.ingest(FACILITY, Modality.XRAY, [jpeg(41)]);
    expect((await intake.viewable(FACILITY, plain.studyId))?.brief).toBeNull();
  });

  it("lets a repeat upload correct the brief", async () => {
    const first = await intake.ingest(FACILITY, Modality.ECG, [jpeg(42)], {
      region: null,
      question: "Palpitations",
    });
    await intake.ingest(FACILITY, Modality.ECG, [jpeg(42)], {
      region: null,
      question: "Chest pain",
    });
    expect((await intake.viewable(FACILITY, first.studyId))?.brief?.question).toBe("Chest pain");
  });

  it("returns the existing study for a repeat upload", async () => {
    const first = await intake.ingest(FACILITY, Modality.ECG, [jpeg(3)]);
    const again = await intake.ingest(FACILITY, Modality.ECG, [jpeg(3)]);
    expect(again).toMatchObject({ studyId: first.studyId, duplicate: true });
  });

  it("lets the facility and the reader holding the case view a study", async () => {
    const { studyId, studyHash } = await intake.ingest(FACILITY, Modality.XRAY, [jpeg(40)]);
    onchain.set(40n, {
      facility: FACILITY,
      modality: Modality.XRAY,
      studyHash,
      status: "Open",
      price: 1n,
      claimWindow: 3600,
      reportWindow: 3600,
    });
    await intake.link(FACILITY, studyId, 40n);
    const insertCase = (status: "Open" | "Claimed" | "Paid", reader: string | null) =>
      db
        .insert(schema.cases)
        .values({
          id: 40n,
          facilityAddress: FACILITY,
          readerAddress: reader,
          modality: Modality.XRAY,
          jurisdiction: "NG",
          urgency: "Routine",
          price: 1n,
          status,
          openedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: schema.cases.id,
          set: { status, readerAddress: reader },
        });
    const role = async (account: string) => (await intake.viewable(account, studyId))?.role ?? null;

    await insertCase("Open", null);
    expect(await role(FACILITY)).toBe("facility");
    expect(await role("GREADER")).toBeNull();

    await insertCase("Claimed", "GREADER");
    expect(await role("GREADER")).toBe("reader");
    expect((await intake.viewableByCase("GREADER", 40n))?.studyId).toBe(studyId);
    expect(await intake.viewableByCase("GOTHER", 40n)).toBeNull();
    expect(await intake.viewableByCase("GREADER", 999n)).toBeNull();
    expect(await role("GOTHER")).toBeNull();
    expect(await role(SECOND)).toBeNull();
    expect((await intake.viewable(FACILITY, studyId))?.manifest.files).toHaveLength(1);

    await insertCase("Paid", "GREADER");
    expect(await role("GREADER")).toBeNull();
    expect(await intake.viewable(FACILITY, crypto.randomUUID())).toBeNull();
  });

  it("does not reveal another facility's study", async () => {
    await intake.ingest(FACILITY, Modality.ECG, [jpeg(30)]);
    await expect(intake.ingest(SECOND, Modality.ECG, [jpeg(30)])).rejects.toThrow(
      /another facility/,
    );
  });

  it("only accepts uploads from verified facilities", async () => {
    await expect(intake.ingest(PENDING, Modality.XRAY, [jpeg(4)])).rejects.toThrow(IntakeError);
    await expect(intake.ingest("GUNKNOWN", Modality.XRAY, [jpeg(4)])).rejects.toThrow(/verified/);
  });

  it("gives a shortlisted reader the brief and report window of each live offer", async () => {
    const brief = { region: "Chest", question: "Pneumothorax after a fall?" };
    const { studyId, studyHash } = await intake.ingest(FACILITY, Modality.XRAY, [jpeg(60)], brief);
    onchain.set(60n, {
      facility: FACILITY,
      modality: Modality.XRAY,
      studyHash,
      status: "Open",
      price: 216_000_000n,
      claimWindow: 3600,
      reportWindow: 21_600,
    });
    const soon = new Date(Date.now() + 10 * 60_000);
    const row = (id: bigint, status: "Open" | "Claimed") => ({
      id,
      facilityAddress: FACILITY,
      modality: Modality.XRAY,
      jurisdiction: "NG",
      urgency: "Urgent" as const,
      price: 216_000_000n,
      status,
      deadline: soon,
      openedAt: new Date(),
    });
    await db.insert(schema.cases).values([row(60n, "Open"), row(61n, "Open"), row(62n, "Claimed")]);
    await intake.link(FACILITY, studyId, 60n);
    await db.insert(schema.offers).values([
      { caseId: 60n, readerAddress: "GSHORT", until: soon },
      { caseId: 61n, readerAddress: "GSHORT", until: new Date(Date.now() - 1000) },
      { caseId: 62n, readerAddress: "GSHORT", until: soon },
      { caseId: 60n, readerAddress: "GELSE", until: soon },
    ]);

    const list = await intake.offersFor("GSHORT");
    expect(list).toEqual([
      expect.objectContaining({ caseId: 60n, urgency: "Urgent", brief, reportWindow: 21_600 }),
    ]);
    expect(await intake.offersFor("GNOBODY")).toEqual([]);
  });

  it("links a study to the case opened for it", async () => {
    const { studyId, studyHash } = await intake.ingest(FACILITY, Modality.XRAY, [jpeg(20)]);
    const other = await intake.ingest(FACILITY, Modality.XRAY, [jpeg(21)]);
    const base = {
      facility: FACILITY,
      modality: Modality.XRAY,
      status: "Open",
      price: 1n,
      claimWindow: 3600,
      reportWindow: 3600,
    };
    onchain.set(10n, { ...base, studyHash });
    onchain.set(11n, { ...base, studyHash: other.studyHash });
    onchain.set(12n, { ...base, studyHash, facility: PENDING });

    const reason = (p: Promise<unknown>) =>
      p.then(
        () => "ok",
        (e: unknown) => (e instanceof LinkError ? e.reason : String(e)),
      );
    expect(await reason(intake.link(SECOND, studyId, 10n))).toBe("study_not_found");
    expect(await reason(intake.link(FACILITY, studyId, 11n))).toBe("mismatch");
    expect(await reason(intake.link(FACILITY, studyId, 12n))).toBe("mismatch");
    expect(await reason(intake.link(FACILITY, studyId, 99n))).toBe("case_not_found");
    expect(await reason(intake.link(FACILITY, crypto.randomUUID(), 10n))).toBe("study_not_found");

    expect(await intake.link(FACILITY, studyId, 10n)).toEqual({
      studyId,
      caseId: 10n,
      linked: true,
    });
    expect(await intake.link(FACILITY, studyId, 10n)).toMatchObject({ linked: false });
    expect(await reason(intake.link(FACILITY, studyId, 11n))).toBe("conflict");
    expect(await reason(intake.link(FACILITY, other.studyId, 10n))).toBe("mismatch");

    const [row] = await db
      .select({ caseId: schema.studies.caseId })
      .from(schema.studies)
      .where(eq(schema.studies.id, studyId));
    expect(row?.caseId).toBe(10n);
  });
});
