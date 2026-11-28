/**
 * Signed reports. The reader saves the report here, gets back its canonical
 * hash and commits that hash onchain with `submit_report`. The text is sealed
 * with the study's data key, so it is gone when the study is.
 */
import { hashCanonical, open, seal, unwrapDataKey } from "@scanbridge/crypto";
import { type Db, schema } from "@scanbridge/db";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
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
const READABLE = ["Reported", "Disputed", "Paid", "Refunded", "Split"] as const;
const FACILITY_CAN_READ = new Set<string>(READABLE);

export type ReportFailure =
  | "not_found"
  | "not_yours"
  | "wrong_status"
  | "no_study"
  | "mismatch"
  | "locked"
  | "not_critical";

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
        acknowledgedAt: stored.acknowledgedAt,
        acknowledgedBy: stored.acknowledgedBy,
      };
    },

    /** Critical findings the facility can read but has not acknowledged, oldest first. */
    async unacknowledged(facility: string) {
      return db
        .select({
          caseId: cases.id,
          modality: cases.modality,
          urgency: cases.urgency,
          reportedAt: reports.updatedAt,
        })
        .from(reports)
        .innerJoin(cases, eq(cases.id, reports.caseId))
        .where(
          and(
            eq(cases.facilityAddress, facility),
            eq(reports.critical, true),
            isNull(reports.acknowledgedAt),
            inArray(cases.status, [...READABLE]),
            // Only the text that went onchain counts.
            eq(cases.reportHash, reports.reportHash),
          ),
        )
        .orderBy(asc(reports.updatedAt));
    },

    /**
     * The facility confirms it has seen and acted on a critical finding.
     * The first acknowledgement stands; repeating it changes nothing.
     */
    async acknowledge(facility: string, caseId: bigint) {
      const row = await load(caseId);
      if (!row || row.facility !== facility || !FACILITY_CAN_READ.has(row.status))
        throw new ReportError("not_found", "no report on this case for you");
      const ack = {
        acknowledgedAt: reports.acknowledgedAt,
        acknowledgedBy: reports.acknowledgedBy,
      };
      const [stored] = await db
        .select({ critical: reports.critical, ...ack })
        .from(reports)
        .where(eq(reports.caseId, caseId));
      if (!stored) throw new ReportError("not_found", "no report on this case for you");
      if (!stored.critical)
        throw new ReportError("not_critical", "the report has no critical finding");
      if (stored.acknowledgedAt)
        return { acknowledgedAt: stored.acknowledgedAt, acknowledgedBy: stored.acknowledgedBy };

      const [updated] = await db
        .update(reports)
        .set({ acknowledgedAt: new Date(), acknowledgedBy: facility })
        .where(and(eq(reports.caseId, caseId), isNull(reports.acknowledgedAt)))
        .returning(ack);
      if (updated) return updated;
      // Someone acknowledged between the read and the write: theirs stands.
      const [first] = await db.select(ack).from(reports).where(eq(reports.caseId, caseId));
      return first as NonNullable<typeof first>;
    },
  };
}

export type Reports = ReturnType<typeof createReports>;
