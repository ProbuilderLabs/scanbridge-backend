/**
 * Signed reports. The reader saves the report here, gets back its canonical
 * hash and commits that hash onchain with `submit_report`. The text is sealed
 * with the study's data key, so it is gone when the study is.
 */
import { hashCanonical, open, seal, unwrapDataKey } from "@scanbridge/crypto";
import { type Db, schema } from "@scanbridge/db";
import { eq } from "drizzle-orm";
import { z } from "zod";

const { cases, reports, studies } = schema;

export const reportSchema = z.object({
  version: z.literal(1),
  caseId: z.string().regex(/^\d{1,19}$/),
  modality: z.number().int().positive(),
  reader: z.string().regex(/^G[A-Z2-7]{55}$/),
  technique: z.string().trim().max(1000),
  findings: z
    .array(z.object({ label: z.string().trim().min(1).max(60), text: z.string().trim().max(2000) }))
    .max(20),
  impression: z.string().trim().min(1, "write an impression").max(4000),
  critical: z.boolean(),
  signedAt: z.iso.datetime(),
});
export type Report = z.infer<typeof reportSchema>;

/** Case states in which the facility may read the report: it is onchain. */
const FACILITY_CAN_READ = new Set(["Reported", "Disputed", "Paid", "Refunded", "Split"]);

export type ReportFailure =
  | "not_found"
  | "not_yours"
  | "wrong_status"
  | "no_study"
  | "mismatch"
  | "locked";

export class ReportError extends Error {
  override name = "ReportError";
  readonly reason: ReportFailure;

  constructor(reason: ReportFailure, message: string) {
    super(message);
    this.reason = reason;
  }
}

const context = (caseId: bigint) => `case:${caseId}:report`;

export function createReports({ db, masterKey }: { db: Db; masterKey: Uint8Array }) {
  async function load(caseId: bigint) {
    const [row] = await db
      .select({
        facility: cases.facilityAddress,
        reader: cases.readerAddress,
        status: cases.status,
        modality: cases.modality,
        onchainHash: cases.reportHash,
        studyId: studies.id,
        wrapped: studies.dataKeyWrapped,
      })
      .from(cases)
      .leftJoin(studies, eq(studies.caseId, cases.id))
      .where(eq(cases.id, caseId));
    return row ?? null;
  }

  return {
    /**
     * Stores the reader's report for a case they hold and returns its hash.
     * It can be replaced until the hash is onchain, then it is fixed.
     */
    async save(reader: string, caseId: bigint, report: Report) {
      const row = await load(caseId);
      if (!row) throw new ReportError("not_found", "no such case");
      if (row.reader !== reader) throw new ReportError("not_yours", "you do not hold this case");
      if (
        report.caseId !== caseId.toString() ||
        report.reader !== reader ||
        report.modality !== row.modality
      ) {
        throw new ReportError("mismatch", "the report names another case, reader or modality");
      }
      const reportHash = hashCanonical(report);
      const [existing] = await db
        .select({ hash: reports.reportHash })
        .from(reports)
        .where(eq(reports.caseId, caseId));
      if (row.status !== "Claimed") {
        // Saving the same report again after it went onchain is harmless.
        if (existing?.hash === reportHash) return { reportHash };
        throw new ReportError(
          row.status === "Reported" ? "locked" : "wrong_status",
          "the report can only change while the case is claimed",
        );
      }
      if (!row.studyId || !row.wrapped)
        throw new ReportError("no_study", "the case has no study linked");

      const key = unwrapDataKey(row.wrapped, masterKey, row.studyId);
      const bodySealed = seal(Buffer.from(JSON.stringify(report)), key, context(caseId)).toString(
        "base64",
      );
      const values = { readerAddress: reader, reportHash, bodySealed, critical: report.critical };
      await db
        .insert(reports)
        .values({ caseId, ...values })
        .onConflictDoUpdate({ target: reports.caseId, set: { ...values, updatedAt: new Date() } });
      return { reportHash };
    },

    /**
     * The report for the reader who wrote it, or for the facility once its
     * hash is onchain. `verified` says the stored text hashes to the onchain hash.
     */
    async read(account: string, caseId: bigint) {
      const row = await load(caseId);
      if (!row) return null;
      const isReader = row.reader === account;
      const isFacility = row.facility === account && FACILITY_CAN_READ.has(row.status);
      if (!isReader && !isFacility) return null;
      const [stored] = await db.select().from(reports).where(eq(reports.caseId, caseId));
      if (!stored || !row.studyId || !row.wrapped) return null;
      const key = unwrapDataKey(row.wrapped, masterKey, row.studyId);
      const report = reportSchema.parse(
        JSON.parse(open(Buffer.from(stored.bodySealed, "base64"), key, context(caseId)).toString()),
      );
      return {
        report,
        reportHash: stored.reportHash,
        onchainHash: row.onchainHash,
        verified:
          row.onchainHash === stored.reportHash && hashCanonical(report) === stored.reportHash,
      };
    },
  };
}

export type Reports = ReturnType<typeof createReports>;
