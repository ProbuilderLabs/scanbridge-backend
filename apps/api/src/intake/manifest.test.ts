import { Modality } from "@scanbridge/shared";
import { describe, expect, it } from "vitest";
import { buildManifest, IntakeError, LIMITS, sniff } from "./manifest.ts";

const dicom = () => {
  const b = new Uint8Array(200);
  b.set([0x44, 0x49, 0x43, 0x4d], 128);
  return b;
};
const jpeg = () => Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const png = () => Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9]);
const pdf = () => new TextEncoder().encode("%PDF-1.7 ecg tracing");

describe("sniff", () => {
  it("recognises the four accepted kinds by content", () => {
    expect(sniff(dicom())).toBe("dicom");
    expect(sniff(jpeg())).toBe("jpeg");
    expect(sniff(png())).toBe("png");
    expect(sniff(pdf())).toBe("pdf");
  });

  it("rejects anything else, including short files", () => {
    expect(sniff(new TextEncoder().encode("MZ executable"))).toBeNull();
    expect(sniff(new Uint8Array([0xff, 0xd8]))).toBeNull();
    expect(sniff(new Uint8Array(130))).toBeNull();
  });
});

describe("buildManifest", () => {
  it("describes files by content only and hashes the result", () => {
    const { manifest, studyHash } = buildManifest(Modality.XRAY, [dicom(), jpeg()]);
    expect(manifest).toEqual({
      version: 1,
      modality: 1,
      files: [
        { index: 0, kind: "dicom", bytes: 200, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
        { index: 1, kind: "jpeg", bytes: 7, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
      ],
    });
    expect(JSON.stringify(manifest)).not.toMatch(/name/i);
    expect(studyHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("hashes the same files the same way, and different files differently", () => {
    const a = buildManifest(Modality.ECG, [pdf()]).studyHash;
    expect(buildManifest(Modality.ECG, [pdf()]).studyHash).toBe(a);
    expect(buildManifest(Modality.ECG, [png()]).studyHash).not.toBe(a);
    expect(buildManifest(Modality.XRAY, [pdf()]).studyHash).not.toBe(a);
  });

  it("refuses bad input with a reason the uploader can act on", () => {
    expect(() => buildManifest(Modality.XRAY | Modality.ECG, [jpeg()])).toThrow(/one modality/);
    expect(() => buildManifest(Modality.XRAY, [])).toThrow(/at least one/);
    expect(() => buildManifest(Modality.XRAY, [new Uint8Array(0)])).toThrow(/file 1 is empty/);
    expect(() => buildManifest(Modality.XRAY, [jpeg(), new Uint8Array(10)])).toThrow(
      /file 2 is not DICOM/,
    );
    const many = Array.from({ length: LIMITS.maxFiles + 1 }, jpeg);
    expect(() => buildManifest(Modality.XRAY, many)).toThrow(IntakeError);
  });
});
