/**
 * The study manifest: what was uploaded, described without anything that
 * could identify the patient. Its canonical hash is the `study_hash` the
 * facility puts onchain, so the reader can prove they read exactly these
 * files and the facility can prove what it sent.
 */
import { hashCanonical, sha256Hex } from "@scanbridge/crypto";
import { isSingleModality } from "@scanbridge/shared";

export type FileKind = "dicom" | "jpeg" | "png" | "pdf";

export const LIMITS = {
  maxFiles: 50,
  /** Per file. Big enough for a CT series slice set, small enough for 3G. */
  maxFileBytes: 100 * 1024 * 1024,
} as const;

export class IntakeError extends Error {
  override name = "IntakeError";
}

/**
 * File type from content, never from the name or the declared type: a
 * renamed file must not slip through.
 */
export function sniff(bytes: Uint8Array): FileKind | null {
  const at = (offset: number, ...sig: number[]) =>
    bytes.length >= offset + sig.length && sig.every((b, i) => bytes[offset + i] === b);
  // DICOM Part 10: 128 byte preamble then "DICM".
  if (at(128, 0x44, 0x49, 0x43, 0x4d)) return "dicom";
  if (at(0, 0xff, 0xd8, 0xff)) return "jpeg";
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "png";
  if (at(0, 0x25, 0x50, 0x44, 0x46, 0x2d)) return "pdf";
  return null;
}

export interface ManifestFile {
  index: number;
  kind: FileKind;
  bytes: number;
  sha256: string;
}

export interface Manifest {
  version: 1;
  modality: number;
  files: ManifestFile[];
}

export function buildManifest(
  modality: number,
  files: readonly Uint8Array[],
): { manifest: Manifest; studyHash: string } {
  if (!isSingleModality(modality)) throw new IntakeError("pick exactly one modality");
  if (files.length === 0) throw new IntakeError("add at least one file");
  if (files.length > LIMITS.maxFiles) {
    throw new IntakeError(`at most ${LIMITS.maxFiles} files per study`);
  }
  const entries = files.map((bytes, index): ManifestFile => {
    if (bytes.length === 0) throw new IntakeError(`file ${index + 1} is empty`);
    if (bytes.length > LIMITS.maxFileBytes) {
      throw new IntakeError(`file ${index + 1} is larger than ${LIMITS.maxFileBytes} bytes`);
    }
    const kind = sniff(bytes);
    if (!kind) {
      throw new IntakeError(`file ${index + 1} is not DICOM, JPEG, PNG or PDF`);
    }
    return { index, kind, bytes: bytes.length, sha256: sha256Hex(bytes) };
  });
  const manifest: Manifest = { version: 1, modality, files: entries };
  return { manifest, studyHash: hashCanonical(manifest) };
}

/** What the facility tells the reader about the study. Never part of the hash. */
export interface Brief {
  region: string | null;
  question: string | null;
}

export const BRIEF_LIMITS = { region: 80, question: 1000 } as const;

/** Trims the brief and checks its lengths; null when there is nothing in it. */
export function cleanBrief(region?: string | null, question?: string | null): Brief | null {
  const r = region?.trim() || null;
  const q = question?.trim() || null;
  if (r && r.length > BRIEF_LIMITS.region) {
    throw new IntakeError(`region is longer than ${BRIEF_LIMITS.region} characters`);
  }
  if (q && q.length > BRIEF_LIMITS.question) {
    throw new IntakeError(`clinical question is longer than ${BRIEF_LIMITS.question} characters`);
  }
  return r || q ? { region: r, question: q } : null;
}
