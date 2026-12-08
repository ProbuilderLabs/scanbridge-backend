import { type Db, schema } from "@scanbridge/db";
import type { BlobStore } from "@scanbridge/storage";
import { and, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import type { Logger } from "pino";
import type { Manifest } from "./manifest.ts";

export const DEFAULT_RETENTION_DAYS = 90;
export const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const TERMINAL_RETENTION_STATUSES = ["Paid", "Refunded", "Split"] as const;

const { cases, studies } = schema;

export interface ExpiredStudyRecord {
  id: string;
  caseId: bigint | null;
  objectKey: string;
  manifest: Manifest;
}

export interface RetentionRepo {
  findExpiredStudies(cutoff: Date): Promise<ExpiredStudyRecord[]>;
  markStudyPurged(studyId: string, purgedAt: Date): Promise<void>;
}

export interface RetentionResult {
  scanned: number;
  purged: number;
  filesDeleted: number;
  errors: number;
}

export function createDbRetentionRepo(db: Db): RetentionRepo {
  return {
    async findExpiredStudies(cutoff: Date): Promise<ExpiredStudyRecord[]> {
      const rows = await db
        .select({
          id: studies.id,
          caseId: studies.caseId,
          objectKey: studies.objectKey,
          manifest: studies.manifest,
        })
        .from(studies)
        .innerJoin(cases, eq(cases.id, studies.caseId))
        .where(
          and(
            isNull(studies.deletedAt),
            inArray(cases.status, [...TERMINAL_RETENTION_STATUSES]),
            lte(sql`coalesce(${cases.settledAt}, ${cases.updatedAt})`, cutoff),
          ),
        );
      return rows.map((row) => ({
        id: row.id,
        caseId: row.caseId,
        objectKey: row.objectKey,
        manifest: row.manifest as Manifest,
      }));
    },

    async markStudyPurged(studyId: string, purgedAt: Date): Promise<void> {
      await db.update(studies).set({ deletedAt: purgedAt }).where(eq(studies.id, studyId));
    },
  };
}

export interface RetentionJobOptions {
  repo: RetentionRepo;
  store: Pick<BlobStore, "delete">;
  retentionDays?: number;
  logger: Pick<Logger, "info" | "warn" | "error">;
  now?: () => Date;
}

/**
 * Daily retention job: deletes sealed study files from object storage once the
 * linked case has been in a terminal state (Paid, Refunded, Split) for more
 * than `retentionDays`, then marks `studies.deleted_at` while preserving the
 * study and file hashes in Postgres.
 */
export function createRetentionJob(opts: RetentionJobOptions) {
  const retentionDays = opts.retentionDays ?? DEFAULT_RETENTION_DAYS;
  const now = opts.now ?? (() => new Date());

  async function purgeExpired(): Promise<RetentionResult> {
    const currentNow = now();
    const cutoff = new Date(currentNow.getTime() - retentionDays * 24 * 60 * 60 * 1000);
    const expired = await opts.repo.findExpiredStudies(cutoff);
    const result: RetentionResult = {
      scanned: expired.length,
      purged: 0,
      filesDeleted: 0,
      errors: 0,
    };

    for (const study of expired) {
      try {
        const files = study.manifest?.files ?? [];
        for (const entry of files) {
          await opts.store.delete(`${study.objectKey}/${entry.index}`);
          result.filesDeleted += 1;
        }
        await opts.repo.markStudyPurged(study.id, currentNow);
        result.purged += 1;
        opts.logger.info(
          {
            studyId: study.id,
            caseId: study.caseId?.toString() ?? null,
            filesDeleted: files.length,
            retentionDays,
          },
          "purged expired study files",
        );
      } catch (err) {
        result.errors += 1;
        opts.logger.error({ studyId: study.id, err }, "failed to purge expired study");
      }
    }

    return result;
  }

  return { purgeExpired };
}
