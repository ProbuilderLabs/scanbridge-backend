import { randomBytes } from "node:crypto";
import { generateDataKey, hashCanonical, wrapDataKey } from "@scanbridge/crypto";
import { type Db, schema } from "@scanbridge/db";
import { freshTestDb, TEST_DATABASE_URL } from "@scanbridge/db/testing";
import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReports, type Report, type Reports } from "./service.ts";

const FACILITY = Keypair.random().publicKey();
const READER = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();

const report = (over: Partial<Report> = {}): Report => ({
  version: 1,
  caseId: "70",
  modality: 1,
  reader: READER,
  technique: "Single frontal PA radiograph.",
  findings: [{ label: "Pleura", text: "Large right effusion." }],
  impression: "Large right effusion with mass effect.",
  critical: true,
  signedAt: "2026-12-08T02:38:00.000Z",
  ...over,
});

describe.skipIf(!TEST_DATABASE_URL)("reports", () => {
  let handle: Awaited<ReturnType<typeof freshTestDb>>;
  let db: Db;
  let reports: Reports;
  const masterKey = randomBytes(32);

  const setStatus = (status: "Claimed" | "Reported" | "Paid", reportHash: string | null = null) =>
    db.update(schema.cases).set({ status, reportHash }).where(eq(schema.cases.id, 70n));

  beforeAll(async () => {
    handle = await freshTestDb(TEST_DATABASE_URL as string);
    db = handle.db;
    reports = createReports({ db, masterKey });
    const studyId = "1b4e28ba-2fa1-41d2-883f-0016d3cca427";
    await db.insert(schema.studies).values({
      id: studyId,
      facilityAddress: FACILITY,
      caseId: 70n,
      studyHash: "ab".repeat(32),
      objectKey: `studies/${studyId}`,
      dataKeyWrapped: wrapDataKey(generateDataKey(), masterKey, studyId),
      manifest: { version: 1, modality: 1, files: [] },
    });
    const base = {
      facilityAddress: FACILITY,
      modality: 1,
      jurisdiction: "NG",
      urgency: "Stat" as const,
      price: 1n,
      openedAt: new Date(),
    };
    await db.insert(schema.cases).values([
      { ...base, id: 70n, status: "Claimed", readerAddress: READER },
      { ...base, id: 71n, status: "Claimed", readerAddress: READER },
    ]);
  });
  afterAll(() => handle.close());

  it("seals the report and returns its canonical hash", async () => {
    const { reportHash } = await reports.save(READER, 70n, report());
    expect(reportHash).toBe(hashCanonical(report()));
    const [row] = await db.select().from(schema.reports);
    expect(row?.bodySealed).not.toContain("effusion");
    expect(row?.critical).toBe(true);
  });

  it("lets the reader replace the report while the case is claimed", async () => {
    const { reportHash } = await reports.save(READER, 70n, report({ critical: false }));
    expect((await reports.read(READER, 70n))?.report.critical).toBe(false);
    expect((await reports.read(READER, 70n))?.reportHash).toBe(reportHash);
  });

  it("refuses other readers, wrong fields and cases without a study", async () => {
    const reason = (p: Promise<unknown>) =>
      p.then(
        () => "ok",
        (e: { reason?: string }) => e.reason,
      );
    expect(await reason(reports.save(OTHER, 70n, report({ reader: OTHER })))).toBe("not_yours");
    expect(await reason(reports.save(READER, 70n, report({ caseId: "71" })))).toBe("mismatch");
    expect(await reason(reports.save(READER, 70n, report({ modality: 2 })))).toBe("mismatch");
    expect(await reason(reports.save(READER, 71n, report({ caseId: "71" })))).toBe("no_study");
    expect(await reason(reports.save(READER, 99n, report({ caseId: "99" })))).toBe("not_found");
  });

  it("shows the facility the report only once its hash is onchain, and checks it", async () => {
    const final = report();
    const { reportHash } = await reports.save(READER, 70n, final);
    expect(await reports.read(FACILITY, 70n)).toBeNull();

    await setStatus("Reported", reportHash);
    const seen = await reports.read(FACILITY, 70n);
    expect(seen).toMatchObject({
      report: final,
      reportHash,
      onchainHash: reportHash,
      verified: true,
    });
    expect(await reports.read(OTHER, 70n)).toBeNull();

    await setStatus("Reported", "00".repeat(32));
    expect((await reports.read(FACILITY, 70n))?.verified).toBe(false);
  });

  it("fixes the report once it is onchain", async () => {
    await setStatus("Reported", hashCanonical(report()));
    await expect(reports.save(READER, 70n, report())).resolves.toEqual({
      reportHash: hashCanonical(report()),
    });
    await expect(
      reports.save(READER, 70n, report({ impression: "Changed." })),
    ).rejects.toMatchObject({ reason: "locked" });
    await setStatus("Paid", hashCanonical(report()));
    await expect(
      reports.save(READER, 70n, report({ impression: "Changed." })),
    ).rejects.toMatchObject({
      reason: "wrong_status",
    });
  });

  it("records the facility's acknowledgement of a critical finding once", async () => {
    await setStatus("Claimed");
    const { reportHash } = await reports.save(READER, 70n, report());
    const reason = (p: Promise<unknown>) =>
      p.then(
        () => "ok",
        (e: { reason?: string }) => e.reason,
      );
    // Not before the hash is onchain, and never for someone else.
    expect(await reason(reports.acknowledge(FACILITY, 70n))).toBe("not_found");
    await setStatus("Reported", reportHash);
    expect(await reason(reports.acknowledge(OTHER, 70n))).toBe("not_found");
    expect((await reports.read(FACILITY, 70n))?.acknowledgedAt).toBeNull();
    expect(await reports.unacknowledged(FACILITY)).toEqual([
      expect.objectContaining({ caseId: 70n, modality: 1, urgency: "Stat" }),
    ]);
    expect(await reports.unacknowledged(OTHER)).toEqual([]);

    const first = await reports.acknowledge(FACILITY, 70n);
    expect(first.acknowledgedBy).toBe(FACILITY);
    expect(first.acknowledgedAt).toBeInstanceOf(Date);
    const again = await reports.acknowledge(FACILITY, 70n);
    expect(again.acknowledgedAt).toEqual(first.acknowledgedAt);
    expect((await reports.read(FACILITY, 70n))?.acknowledgedAt).toEqual(first.acknowledgedAt);
    expect(await reports.unacknowledged(FACILITY)).toEqual([]);
  });

  it("has nothing to acknowledge on a routine report", async () => {
    await db.delete(schema.reports).where(eq(schema.reports.caseId, 70n));
    await setStatus("Claimed");
    const { reportHash } = await reports.save(READER, 70n, report({ critical: false }));
    await setStatus("Reported", reportHash);
    await expect(reports.acknowledge(FACILITY, 70n)).rejects.toMatchObject({
      reason: "not_critical",
    });
    expect(await reports.unacknowledged(FACILITY)).toEqual([]);
  });
});
