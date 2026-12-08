import { randomUUID } from "node:crypto";
import { generateDataKey, open, seal, unwrapDataKey, wrapDataKey } from "@scanbridge/crypto";
import { type Db, schema } from "@scanbridge/db";
import type { BlobStore } from "@scanbridge/storage";
import { eq } from "drizzle-orm";
import { buildManifest, IntakeError, type Manifest } from "./manifest.ts";

const { facilities, studies } = schema;

export interface IntakeDeps {
  db: Db;
  store: BlobStore;
  masterKey: Uint8Array;
}

export interface StoredStudy {
  studyId: string;
  studyHash: string;
  manifest: Manifest;
}

const fileKey = (studyId: string, index: number) => `studies/${studyId}/${index}`;
const fileContext = (studyId: string, index: number) => `study:${studyId}:${index}`;

export function createIntake({ db, store, masterKey }: IntakeDeps) {
  return {
    /**
     * Checks, seals and stores a study for an active facility. The returned
     * hash is what the facility passes to `open_case`.
     */
    async ingest(facility: string, modality: number, files: readonly Uint8Array[]) {
      const [owner] = await db
        .select({ status: facilities.status })
        .from(facilities)
        .where(eq(facilities.accountAddress, facility));
      if (owner?.status !== "Active") {
        throw new IntakeError("only verified facilities can upload studies");
      }

      const { manifest, studyHash } = buildManifest(modality, files);
      const [existing] = await db
        .select({ id: studies.id })
        .from(studies)
        .where(eq(studies.studyHash, studyHash));
      if (existing) return { studyId: existing.id, studyHash, manifest, duplicate: true };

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
      });
      return { studyId, studyHash, manifest, duplicate: false };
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
}

export type Intake = ReturnType<typeof createIntake>;
