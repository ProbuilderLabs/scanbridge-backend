import { describe, expect, it } from "vitest";
import {
  ALL_MODALITIES,
  CasesErrorCode,
  isSingleModality,
  isTerminalStatus,
  isValidModalitySet,
  MODALITIES,
  Modality,
} from "./domain.ts";

describe("modalities", () => {
  it("match the flags in scanbridge-contracts", () => {
    expect(Modality).toEqual({
      XRAY: 1,
      ECG: 2,
      ULTRASOUND: 4,
      ECHO: 8,
      CT: 16,
      MRI: 32,
      MAMMOGRAM: 64,
      EEG: 128,
    });
    expect(ALL_MODALITIES).toBe(255);
  });

  it("describes every modality exactly once", () => {
    expect(MODALITIES.map((m) => m.flag).sort((a, b) => a - b)).toEqual(
      Object.values(Modality).sort((a, b) => a - b),
    );
  });

  it("checks single modalities like the contract", () => {
    expect(isSingleModality(Modality.XRAY)).toBe(true);
    expect(isSingleModality(Modality.EEG)).toBe(true);
    expect(isSingleModality(0)).toBe(false);
    expect(isSingleModality(Modality.XRAY | Modality.ECG)).toBe(false);
    expect(isSingleModality(1 << 20)).toBe(false);
  });

  it("checks modality sets like the contract", () => {
    expect(isValidModalitySet(Modality.XRAY | Modality.ECG)).toBe(true);
    expect(isValidModalitySet(ALL_MODALITIES)).toBe(true);
    expect(isValidModalitySet(0)).toBe(false);
    expect(isValidModalitySet(Modality.XRAY | (1 << 20))).toBe(false);
  });
});

describe("case statuses", () => {
  it("marks only Paid, Refunded and Split as terminal", () => {
    expect(isTerminalStatus("Paid")).toBe(true);
    expect(isTerminalStatus("Refunded")).toBe(true);
    expect(isTerminalStatus("Split")).toBe(true);
    expect(isTerminalStatus("Open")).toBe(false);
    expect(isTerminalStatus("Disputed")).toBe(false);
  });
});

describe("contract error codes", () => {
  it("are unique and numbered from 1 like the contract enums", () => {
    const codes = Object.values(CasesErrorCode);
    expect(new Set(codes).size).toBe(codes.length);
    expect([...codes].sort((a, b) => a - b)).toEqual(codes.map((_, i) => i + 1));
  });
});
