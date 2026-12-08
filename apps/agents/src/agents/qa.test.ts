import { describe, expect, it, vi } from "vitest";
import type { AgentActionRecord } from "../queries.ts";
import {
  computeReportHash,
  type QaDeps,
  type QaReportPayload,
  runQa,
  type SubmittedReportCase,
} from "./qa.ts";

const READER = `G${"R".repeat(55)}`;
const FACILITY = `G${"F".repeat(55)}`;

function makeReport(over: Partial<QaReportPayload> = {}): QaReportPayload {
  return {
    version: 1,
    caseId: "101",
    modality: 1,
    reader: READER,
    technique: "PA erect chest",
    findings: [
      { label: "Lungs", text: "Clear lung fields." },
      { label: "Heart", text: "Normal cardiomediastinal silhouette." },
    ],
    impression: "Normal chest radiograph.",
    critical: false,
    signedAt: "2026-12-08T10:00:00.000Z",
    ...over,
  };
}

function setupDeps(items: SubmittedReportCase[], alreadyChecked = new Set<bigint>()) {
  const records: AgentActionRecord[] = [];
  const verifierFlags: Array<{ caseId: bigint; reason: string }> = [];
  const facilityAlerts: Array<{ caseId: bigint; facilityAddress: string; reason: string }> = [];

  const deps: QaDeps = {
    findPendingSubmittedReports: async () => items,
    hasChecked: async (caseId) => alreadyChecked.has(caseId),
    flagForVerifier: vi.fn(async (caseId, reason) => {
      verifierFlags.push({ caseId, reason });
    }),
    alertFacility: vi.fn(async (caseId, facilityAddress, reason) => {
      facilityAlerts.push({ caseId, facilityAddress, reason });
    }),
    record: vi.fn(async (action) => {
      records.push(action);
    }),
  };

  return { deps, records, verifierFlags, facilityAlerts };
}

describe("QA agent (runQa)", () => {
  it("passes a matching, complete report and records the result in agent_actions", async () => {
    const report = makeReport();
    const hash = computeReportHash(report);
    const { deps, records, verifierFlags, facilityAlerts } = setupDeps([
      {
        caseId: 101n,
        facilityAddress: FACILITY,
        onchainHash: hash,
        storedHash: hash,
        storedCritical: false,
        report,
      },
    ]);

    const res = await runQa(deps);
    expect(res).toEqual({
      checked: 1,
      passed: 1,
      incomplete: 0,
      mismatched: 0,
      missing: 0,
    });
    expect(verifierFlags).toEqual([]);
    expect(facilityAlerts).toEqual([]);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      agent: "qa",
      caseId: 101n,
      decision: "pass",
      txHash: undefined,
    });
  });

  it("alerts the facility when a valid report is marked critical", async () => {
    const report = makeReport({ critical: true, impression: "Pneumothorax." });
    const hash = computeReportHash(report);
    const { deps, records, verifierFlags, facilityAlerts } = setupDeps([
      {
        caseId: 102n,
        facilityAddress: FACILITY,
        onchainHash: hash,
        storedHash: hash,
        storedCritical: true,
        report,
      },
    ]);

    const res = await runQa(deps);
    expect(res.passed).toBe(1);
    expect(verifierFlags).toEqual([]);
    expect(facilityAlerts).toHaveLength(1);
    expect(facilityAlerts[0]?.facilityAddress).toBe(FACILITY);
    expect(records[0]?.decision).toBe("pass");
  });

  it("flags for verifier review and alerts the facility when the report was changed (hash mismatch)", async () => {
    const signed = makeReport();
    const onchainHash = computeReportHash(signed);
    const tampered = makeReport({ impression: "Tampered impression." });

    const { deps, records, verifierFlags, facilityAlerts } = setupDeps([
      {
        caseId: 103n,
        facilityAddress: FACILITY,
        onchainHash,
        storedHash: onchainHash,
        storedCritical: false,
        report: tampered,
      },
    ]);

    const res = await runQa(deps);
    expect(res).toEqual({
      checked: 1,
      passed: 0,
      incomplete: 0,
      mismatched: 1,
      missing: 0,
    });
    expect(verifierFlags).toHaveLength(1);
    expect(verifierFlags[0]?.caseId).toBe(103n);
    expect(verifierFlags[0]?.reason).toContain("hash mismatch");
    expect(facilityAlerts).toHaveLength(1);
    expect(facilityAlerts[0]?.facilityAddress).toBe(FACILITY);
    expect(records[0]).toMatchObject({
      agent: "qa",
      caseId: 103n,
      decision: "mismatch",
    });
  });

  it("records incomplete when impression is missing, limits are exceeded, or critical flag disagrees", async () => {
    const incompleteReport = makeReport({
      impression: "   ",
      technique: "x".repeat(1001),
      critical: true,
    });
    const hash = computeReportHash(incompleteReport);

    const { deps, records, verifierFlags, facilityAlerts } = setupDeps([
      {
        caseId: 104n,
        facilityAddress: FACILITY,
        onchainHash: hash,
        storedHash: hash,
        storedCritical: false,
        report: incompleteReport,
      },
    ]);

    const res = await runQa(deps);
    expect(res).toEqual({
      checked: 1,
      passed: 0,
      incomplete: 1,
      mismatched: 0,
      missing: 0,
    });
    expect(verifierFlags).toEqual([]);
    expect(facilityAlerts).toEqual([]);
    expect(records[0]?.decision).toBe("incomplete");
    expect(records[0]?.reason).toContain("impression");
    expect(records[0]?.reason).toContain("technique");
    expect(records[0]?.reason).toContain("critical");
  });

  it("skips cases already checked and never signs transactions", async () => {
    const report = makeReport();
    const hash = computeReportHash(report);
    const { deps, records } = setupDeps(
      [
        {
          caseId: 105n,
          facilityAddress: FACILITY,
          onchainHash: hash,
          storedHash: hash,
          storedCritical: false,
          report,
        },
      ],
      new Set([105n]),
    );

    const res = await runQa(deps);
    expect(res).toEqual({
      checked: 0,
      passed: 0,
      incomplete: 0,
      mismatched: 0,
      missing: 0,
    });
    expect(records).toEqual([]);
  });
});
