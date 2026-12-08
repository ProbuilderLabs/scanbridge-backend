import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFsStore } from "@scanbridge/storage";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Manifest } from "./manifest.ts";
import {
  createRetentionJob,
  type ExpiredStudyRecord,
  type RetentionRepo,
  TERMINAL_RETENTION_STATUSES,
} from "./retention.ts";

interface StudyRow {
  id: string;
  caseId: bigint;
  studyHash: string;
  objectKey: string;
  manifest: Manifest;
  deletedAt: Date | null;
  caseStatus: "Open" | "Claimed" | "Reported" | "Disputed" | "Paid" | "Refunded" | "Split";
  settledAt: Date | null;
}

const makeManifest = (studyId: string, count: number): Manifest => ({
  version: 1,
  modality: 1,
  files: Array.from({ length: count }, (_, index) => ({
    index,
    kind: "png" as const,
    bytes: 12,
    sha256: `${studyId.slice(0, 8)}${"0".repeat(56)}`.slice(0, 64),
  })),
});

function createInMemoryRetentionRepo(rows: StudyRow[]): RetentionRepo {
  const terminal = new Set<string>(TERMINAL_RETENTION_STATUSES);
  return {
    async findExpiredStudies(cutoff: Date): Promise<ExpiredStudyRecord[]> {
      return rows
        .filter(
          (r) =>
            r.deletedAt === null &&
            terminal.has(r.caseStatus) &&
            r.settledAt !== null &&
            r.settledAt.getTime() <= cutoff.getTime(),
        )
        .map((r) => ({
          id: r.id,
          caseId: r.caseId,
          objectKey: r.objectKey,
          manifest: r.manifest,
        }));
    },
    async markStudyPurged(studyId: string, purgedAt: Date): Promise<void> {
      const row = rows.find((r) => r.id === studyId);
      if (row) row.deletedAt = purgedAt;
    },
  };
}

describe("createRetentionJob", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("purges only terminal studies past RETENTION_DAYS, deletes blobs, and preserves hashes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scanbridge-retention-"));
    dirs.push(dir);
    const store = createFsStore(dir);
    const now = new Date("2026-12-08T00:00:00.000Z");
    const daysAgo = (d: number) => new Date(now.getTime() - d * 24 * 60 * 60 * 1000);

    const rows: StudyRow[] = [
      {
        id: "study-expired-paid",
        caseId: 1n,
        studyHash: "a".repeat(64),
        objectKey: "studies/study-expired-paid",
        manifest: makeManifest("study-expired-paid", 2),
        deletedAt: null,
        caseStatus: "Paid",
        settledAt: daysAgo(91),
      },
      {
        id: "study-expired-refunded",
        caseId: 2n,
        studyHash: "b".repeat(64),
        objectKey: "studies/study-expired-refunded",
        manifest: makeManifest("study-expired-refunded", 1),
        deletedAt: null,
        caseStatus: "Refunded",
        settledAt: daysAgo(120),
      },
      {
        id: "study-recent-paid",
        caseId: 3n,
        studyHash: "c".repeat(64),
        objectKey: "studies/study-recent-paid",
        manifest: makeManifest("study-recent-paid", 1),
        deletedAt: null,
        caseStatus: "Paid",
        settledAt: daysAgo(89),
      },
      {
        id: "study-old-nonterminal",
        caseId: 4n,
        studyHash: "d".repeat(64),
        objectKey: "studies/study-old-nonterminal",
        manifest: makeManifest("study-old-nonterminal", 1),
        deletedAt: null,
        caseStatus: "Disputed",
        settledAt: daysAgo(150),
      },
    ];

    // Seed sealed blobs in the FsStore double for every study
    await store.put("studies/study-expired-paid/0", Uint8Array.from([1, 2, 3]));
    await store.put("studies/study-expired-paid/1", Uint8Array.from([4, 5, 6]));
    await store.put("studies/study-expired-refunded/0", Uint8Array.from([7, 8, 9]));
    await store.put("studies/study-recent-paid/0", Uint8Array.from([10, 11]));
    await store.put("studies/study-old-nonterminal/0", Uint8Array.from([12, 13]));

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const job = createRetentionJob({
      repo: createInMemoryRetentionRepo(rows),
      store,
      retentionDays: 90,
      logger,
      now: () => now,
    });

    const result = await job.purgeExpired();
    expect(result).toEqual({ scanned: 2, purged: 2, filesDeleted: 3, errors: 0 });

    // Expired studies' blobs are deleted
    expect(await store.get("studies/study-expired-paid/0")).toBeNull();
    expect(await store.get("studies/study-expired-paid/1")).toBeNull();
    expect(await store.get("studies/study-expired-refunded/0")).toBeNull();

    // Recent and non-terminal studies' blobs remain intact
    expect(await store.get("studies/study-recent-paid/0")).toEqual(Uint8Array.from([10, 11]));
    expect(await store.get("studies/study-old-nonterminal/0")).toEqual(Uint8Array.from([12, 13]));

    // Purged rows have deletedAt set while preserving studyHash & manifest hashes
    const paidRow = rows.find((r) => r.id === "study-expired-paid");
    expect(paidRow?.deletedAt).toEqual(now);
    expect(paidRow?.studyHash).toBe("a".repeat(64));
    expect(paidRow?.manifest.files).toHaveLength(2);

    // Non-expired rows remain unpurged
    expect(rows.find((r) => r.id === "study-recent-paid")?.deletedAt).toBeNull();
    expect(rows.find((r) => r.id === "study-old-nonterminal")?.deletedAt).toBeNull();

    // Running again is idempotent (already purged studies are skipped)
    const secondRun = await job.purgeExpired();
    expect(secondRun).toEqual({ scanned: 0, purged: 0, filesDeleted: 0, errors: 0 });
  });
});
