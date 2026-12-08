import { randomUUID } from "node:crypto";
import { generateDataKey, open, seal, unwrapDataKey, wrapDataKey } from "@scanbridge/crypto";
import { type Db, schema } from "@scanbridge/db";
import type { OnchainCase } from "@scanbridge/stellar";
import type { BlobStore } from "@scanbridge/storage";
import { and, eq, gt, isNull } from "drizzle-orm";
import { type Brief, buildManifest, IntakeError, type Manifest } from "./manifest.ts";

const { cases: caseRows, facilities, offers, studies } = schema;

/** Case states in which the reader holding the case may open the study. */
const READER_CAN_VIEW = new Set(["Claimed", "Reported", "Disputed"]);

export type ViewerRole = "facility" | "reader";

export interface IntakeDeps {
  db: Db;
  store: BlobStore;
  masterKey: Uint8Array;
  /** Reads cases from the contract, the source of truth for linking. */
  cases: { getCase(caseId: bigint): Promise<OnchainCase | null> };
}

export type LinkFailure = "study_not_found" | "case_not_found" | "mismatch" | "conflict";

export class StudyPurgedError extends Error {
  readonly studyId: string;
  readonly purgedAt: Date;
  constructor(studyId: string, purgedAt: Date) {
    super("study files have been purged under the retention policy");
    this.studyId = studyId;
    this.purgedAt = purgedAt;
  }
}

export class LinkError extends Error {
  override name = "LinkError";
  readonly reason: LinkFailure;

  constructor(reason: LinkFailure, message: string) {
    super(message);
    this.reason = reason;
  }
}

export interface StoredStudy {
  studyId: string;
  studyHash: string;
  manifest: Manifest;
}

const fileKey = (studyId: string, index: number) => `studies/${studyId}/${index}`;
const fileContext = (studyId: string, index: number) => `study:${studyId}:${index}`;
const briefContext = (studyId: string) => `study:${studyId}:brief`;

const sealBrief = (brief: Brief, dataKey: Uint8Array, studyId: string) =>
  seal(Buffer.from(JSON.stringify(brief)), dataKey, briefContext(studyId)).toString("base64");

const openBrief = (sealed: string, dataKey: Uint8Array, studyId: string): Brief =>
  JSON.parse(open(Buffer.from(sealed, "base64"), dataKey, briefContext(studyId)).toString());

export function createIntake({ db, store, masterKey, cases }: IntakeDeps) {
  const intake = {
    /**
     * Checks, seals and stores a study for an active facility. The returned
     * hash is what the facility passes to `open_case`.
     */
    async ingest(
      facility: string,
      modality: number,
      files: readonly Uint8Array[],
      brief: Brief | null = null,
    ) {
      const [owner] = await db
        .select({ status: facilities.status })
        .from(facilities)
        .where(eq(facilities.accountAddress, facility));
      if (owner?.status !== "Active") {
        throw new IntakeError("only verified facilities can upload studies");
      }

      const { manifest, studyHash } = buildManifest(modality, files);
      const [existing] = await db
        .select({
          id: studies.id,
          facility: studies.facilityAddress,
          wrapped: studies.dataKeyWrapped,
        })
        .from(studies)
        .where(eq(studies.studyHash, studyHash));
      // Never hand one facility's study id to another.
      if (existing && existing.facility !== facility) {
        throw new IntakeError("these files were already uploaded by another facility");
      }
      if (existing) {
        // A repeat upload, e.g. after a failed open_case, may correct the brief.
        if (brief) {
          const dataKey = unwrapDataKey(existing.wrapped, masterKey, existing.id);
          await db
            .update(studies)
            .set({ briefSealed: sealBrief(brief, dataKey, existing.id) })
            .where(eq(studies.id, existing.id));
        }
        return { studyId: existing.id, studyHash, manifest, duplicate: true };
      }

      const studyId = randomUUID();
      const dataKey = generateDataKey();
      await Promise.all(
        files.map((bytes, i) =>
          store.put(fileKey(studyId, i), seal(bytes, dataKey, fileContext(studyId, i))),
        ),
      );
      await db.insert(studies).values({
        id: studyId,
        facilityAddress: facility,
        studyHash,
        objectKey: `studies/${studyId}`,
        dataKeyWrapped: wrapDataKey(dataKey, masterKey, studyId),
        manifest,
        briefSealed: brief ? sealBrief(brief, dataKey, studyId) : null,
      });
      return { studyId, studyHash, manifest, duplicate: false };
    },

    /**
     * Attaches a study to the case the facility opened for it. The case_opened
     * event carries no study hash, so the contract is asked directly, and the
     * link only stands if the facility and hash both match.
     */
    async link(facility: string, studyId: string, caseId: bigint) {
      const [study] = await db
        .select({
          facility: studies.facilityAddress,
          studyHash: studies.studyHash,
          caseId: studies.caseId,
        })
        .from(studies)
        .where(eq(studies.id, studyId));
      // Another facility's study is reported as missing, not forbidden.
      if (!study || study.facility !== facility) {
        throw new LinkError("study_not_found", "no such study");
      }
      if (study.caseId === caseId) return { studyId, caseId, linked: false };
      if (study.caseId !== null) {
        throw new LinkError("conflict", `study is already linked to case ${study.caseId}`);
      }

      const onchain = await cases.getCase(caseId);
      if (!onchain) throw new LinkError("case_not_found", "no such case onchain");
      if (onchain.facility !== study.facility || onchain.studyHash !== study.studyHash) {
        throw new LinkError("mismatch", "the case was opened for a different study");
      }

      const taken = await db
        .select({ id: studies.id })
        .from(studies)
        .where(eq(studies.caseId, caseId));
      if (taken.length > 0) throw new LinkError("conflict", "case is linked to another study");
      await db
        .update(studies)
        .set({ caseId })
        .where(and(eq(studies.id, studyId), isNull(studies.caseId)));
      return { studyId, caseId, linked: true };
    },

    /**
     * The study as `account` may see it, or null if they may not. The owning
     * facility always may; a reader only while they hold the linked case.
     */
    async viewable(account: string, studyId: string) {
      const [row] = await db
        .select({
          facility: studies.facilityAddress,
          caseId: studies.caseId,
          studyHash: studies.studyHash,
          manifest: studies.manifest,
          briefSealed: studies.briefSealed,
          wrapped: studies.dataKeyWrapped,
          deletedAt: studies.deletedAt,
          reader: caseRows.readerAddress,
          status: caseRows.status,
        })
        .from(studies)
        .leftJoin(caseRows, eq(caseRows.id, studies.caseId))
        .where(eq(studies.id, studyId));
      if (!row) return null;
      if (row.deletedAt) {
        if (row.facility === account || row.reader === account) {
          throw new StudyPurgedError(studyId, row.deletedAt);
        }
        return null;
      }
      let role: ViewerRole | null = null;
      if (row.facility === account) role = "facility";
      else if (row.reader === account && row.status && READER_CAN_VIEW.has(row.status)) {
        role = "reader";
      }
      if (!role) return null;
      return {
        studyId,
        role,
        caseId: row.caseId,
        studyHash: row.studyHash,
        manifest: row.manifest as Manifest,
        brief: row.briefSealed
          ? openBrief(row.briefSealed, unwrapDataKey(row.wrapped, masterKey, studyId), studyId)
          : null,
      };
    },

    /** The study linked to a case, under the same rule as `viewable`. */
    async viewableByCase(account: string, caseId: bigint) {
      const [row] = await db
        .select({ id: studies.id })
        .from(studies)
        .where(eq(studies.caseId, caseId));
      return row ? intake.viewable(account, row.id) : null;
    },

    /**
     * The reader's live offers with what they need to decide: the facility's
     * brief, opened only for a reader on the shortlist, and the report window
     * from the contract (null if the contract could not be read).
     */
    async offersFor(reader: string, now = new Date()) {
      const rows = await db
        .select({
          caseId: caseRows.id,
          modality: caseRows.modality,
          jurisdiction: caseRows.jurisdiction,
          urgency: caseRows.urgency,
          price: caseRows.price,
          claimBy: caseRows.deadline,
          until: offers.until,
          studyId: studies.id,
          briefSealed: studies.briefSealed,
          wrapped: studies.dataKeyWrapped,
        })
        .from(offers)
        .innerJoin(caseRows, eq(caseRows.id, offers.caseId))
        .leftJoin(studies, eq(studies.caseId, caseRows.id))
        .where(
          and(eq(offers.readerAddress, reader), gt(offers.until, now), eq(caseRows.status, "Open")),
        )
        .orderBy(offers.until);
      return Promise.all(
        rows.map(async ({ studyId, briefSealed, wrapped, ...row }) => {
          const onchain = await cases.getCase(row.caseId).catch(() => null);
          const brief =
            studyId && briefSealed && wrapped
              ? openBrief(briefSealed, unwrapDataKey(wrapped, masterKey, studyId), studyId)
              : null;
          return { ...row, brief, reportWindow: onchain?.reportWindow ?? null };
        }),
      );
    },

    /** Decrypts one file of a study, for the reader's viewer. */
    async readFile(studyId: string, index: number): Promise<Uint8Array | null> {
      const [row] = await db
        .select({ wrapped: studies.dataKeyWrapped })
        .from(studies)
        .where(eq(studies.id, studyId));
      if (!row) return null;
      const sealed = await store.get(fileKey(studyId, index));
      if (!sealed) return null;
      const dataKey = unwrapDataKey(row.wrapped, masterKey, studyId);
      return open(sealed, dataKey, fileContext(studyId, index));
    },
  };
  return intake;
}

export type Intake = ReturnType<typeof createIntake>;
