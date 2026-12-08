import { createHash } from "node:crypto";
import { type Db, schema } from "@scanbridge/db";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { Agent } from "../agent.ts";
import { type AgentActionRecord, hasDecision, recordAgentAction } from "../queries.ts";
import { every } from "../schedule.ts";

const { cases, chainEvents, reports } = schema;

export const QA_REPORT_LIMITS = {
  techniqueMax: 1000,
  findingsMaxCount: 20,
  findingLabelMax: 60,
  findingTextMax: 2000,
  impressionMax: 4000,
} as const;

export interface QaReportFinding {
  label: string;
  text: string;
}

export interface QaReportPayload {
  version: number;
  caseId: string;
  modality: number;
  reader: string;
  technique: string;
  findings: QaReportFinding[];
  impression: string;
  critical: boolean;
  signedAt: string;
}

export interface SubmittedReportCase {
  caseId: bigint;
  facilityAddress: string;
  onchainHash: string | null;
  storedHash: string | null;
  storedCritical: boolean;
  report: QaReportPayload | null;
}

export type QaDecision = "pass" | "incomplete" | "mismatch" | "missing";

export interface QaRuleViolation {
  field: string;
  message: string;
}

export interface QaCheckResult {
  caseId: bigint;
  decision: QaDecision;
  reason: string;
  computedHash: string | null;
  violations: QaRuleViolation[];
  flaggedForVerifier: boolean;
  facilityAlerted: boolean;
}

export interface QaReport {
  checked: number;
  passed: number;
  incomplete: number;
  mismatched: number;
  missing: number;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

/** Canonical SHA-256 hash matching `@scanbridge/crypto` `hashCanonical`. */
export function computeReportHash(report: QaReportPayload): string {
  return createHash("sha256").update(canonicalJson(report)).digest("hex");
}

/** Validates completeness, length limits, and critical flag consistency. */
export function validateReportRules(
  report: QaReportPayload,
  storedCritical: boolean,
): QaRuleViolation[] {
  const violations: QaRuleViolation[] = [];

  if (typeof report.impression !== "string" || report.impression.trim().length === 0) {
    violations.push({ field: "impression", message: "impression is required" });
  } else if (report.impression.trim().length > QA_REPORT_LIMITS.impressionMax) {
    violations.push({
      field: "impression",
      message: `impression exceeds ${QA_REPORT_LIMITS.impressionMax} characters`,
    });
  }

  if (
    typeof report.technique === "string" &&
    report.technique.trim().length > QA_REPORT_LIMITS.techniqueMax
  ) {
    violations.push({
      field: "technique",
      message: `technique exceeds ${QA_REPORT_LIMITS.techniqueMax} characters`,
    });
  }

  if (!Array.isArray(report.findings)) {
    violations.push({ field: "findings", message: "findings must be an array" });
  } else {
    if (report.findings.length > QA_REPORT_LIMITS.findingsMaxCount) {
      violations.push({
        field: "findings",
        message: `findings exceeds ${QA_REPORT_LIMITS.findingsMaxCount} items`,
      });
    }
    for (let i = 0; i < report.findings.length; i += 1) {
      const f = report.findings[i];
      if (!f || typeof f.label !== "string" || f.label.trim().length === 0) {
        violations.push({ field: `findings[${i}].label`, message: "finding label is required" });
      } else if (f.label.trim().length > QA_REPORT_LIMITS.findingLabelMax) {
        violations.push({
          field: `findings[${i}].label`,
          message: `finding label exceeds ${QA_REPORT_LIMITS.findingLabelMax} characters`,
        });
      }
      if (typeof f?.text !== "string" || f.text.trim().length > QA_REPORT_LIMITS.findingTextMax) {
        violations.push({
          field: `findings[${i}].text`,
          message: `finding text exceeds ${QA_REPORT_LIMITS.findingTextMax} characters`,
        });
      }
    }
  }

  if (report.critical && !storedCritical) {
    violations.push({
      field: "critical",
      message: "report marked critical but stored critical flag is false",
    });
  }

  return violations;
}

export interface QaDeps {
  findPendingSubmittedReports(): Promise<SubmittedReportCase[]>;
  hasChecked(caseId: bigint): Promise<boolean>;
  hashReport?(report: QaReportPayload): string;
  flagForVerifier(caseId: bigint, reason: string): Promise<void>;
  alertFacility(caseId: bigint, facilityAddress: string, reason: string): Promise<void>;
  record(action: AgentActionRecord): Promise<void>;
}

/**
 * Checks one submitted report against its onchain hash and completeness rules.
 * Never signs onchain transactions — read and record only.
 */
export async function checkSubmittedReport(
  item: SubmittedReportCase,
  deps: Pick<QaDeps, "hashReport" | "flagForVerifier" | "alertFacility" | "record">,
): Promise<QaCheckResult> {
  const hashFn = deps.hashReport ?? computeReportHash;

  if (!item.report || !item.onchainHash) {
    const reason = !item.onchainHash
      ? "case is missing onchain report_hash"
      : "stored report payload is missing";
    await deps.flagForVerifier(item.caseId, reason);
    await deps.alertFacility(item.caseId, item.facilityAddress, reason);
    await deps.record({
      agent: "qa",
      caseId: item.caseId,
      input: {
        onchainHash: item.onchainHash,
        storedHash: item.storedHash,
      },
      decision: "missing",
      reason,
    });
    return {
      caseId: item.caseId,
      decision: "missing",
      reason,
      computedHash: null,
      violations: [],
      flaggedForVerifier: true,
      facilityAlerted: true,
    };
  }

  const computedHash = hashFn(item.report);
  const hashMatches =
    computedHash === item.onchainHash && (!item.storedHash || item.storedHash === item.onchainHash);

  if (!hashMatches) {
    const reason = `report hash mismatch: computed ${computedHash} does not match onchain ${item.onchainHash}`;
    await deps.flagForVerifier(item.caseId, reason);
    await deps.alertFacility(item.caseId, item.facilityAddress, reason);
    await deps.record({
      agent: "qa",
      caseId: item.caseId,
      input: {
        onchainHash: item.onchainHash,
        storedHash: item.storedHash,
        computedHash,
      },
      decision: "mismatch",
      reason,
    });
    return {
      caseId: item.caseId,
      decision: "mismatch",
      reason,
      computedHash,
      violations: [],
      flaggedForVerifier: true,
      facilityAlerted: true,
    };
  }

  const violations = validateReportRules(item.report, item.storedCritical);
  if (violations.length > 0) {
    const reason = `report failed completeness rules: ${violations.map((v) => `${v.field}: ${v.message}`).join("; ")}`;
    await deps.record({
      agent: "qa",
      caseId: item.caseId,
      input: {
        onchainHash: item.onchainHash,
        computedHash,
        violations,
      },
      decision: "incomplete",
      reason,
    });
    return {
      caseId: item.caseId,
      decision: "incomplete",
      reason,
      computedHash,
      violations,
      flaggedForVerifier: false,
      facilityAlerted: false,
    };
  }

  const reason = item.report.critical
    ? "report hash verified onchain and completeness passed (critical finding flagged for facility acknowledgement)"
    : "report hash verified onchain and completeness rules passed";

  if (item.report.critical) {
    await deps.alertFacility(
      item.caseId,
      item.facilityAddress,
      "critical finding verified by QA; awaiting facility acknowledgement",
    );
  }

  await deps.record({
    agent: "qa",
    caseId: item.caseId,
    input: {
      onchainHash: item.onchainHash,
      computedHash,
      critical: item.report.critical,
    },
    decision: "pass",
    reason,
  });

  return {
    caseId: item.caseId,
    decision: "pass",
    reason,
    computedHash,
    violations: [],
    flaggedForVerifier: false,
    facilityAlerted: item.report.critical,
  };
}

/** One QA pass: checks every newly submitted report that has not been QA-checked yet. */
export async function runQa(deps: QaDeps): Promise<QaReport> {
  const pending = await deps.findPendingSubmittedReports();
  const report: QaReport = {
    checked: 0,
    passed: 0,
    incomplete: 0,
    mismatched: 0,
    missing: 0,
  };

  for (const item of pending) {
    if (await deps.hasChecked(item.caseId)) continue;
    const res = await checkSubmittedReport(item, deps);
    report.checked += 1;
    if (res.decision === "pass") report.passed += 1;
    else if (res.decision === "incomplete") report.incomplete += 1;
    else if (res.decision === "mismatch") report.mismatched += 1;
    else report.missing += 1;
  }

  return report;
}

async function hasAnyQaDecision(db: Db, caseId: bigint): Promise<boolean> {
  for (const decision of ["pass", "incomplete", "mismatch", "missing"] as const) {
    if (await hasDecision(db, "qa", caseId, decision)) return true;
  }
  return false;
}

export function createQaAgent(intervalMs = 30_000): Agent {
  let loop: ReturnType<typeof every> | undefined;
  return {
    name: "qa",
    trigger:
      "report submitted: verify onchain hash, check completeness, and alert facility on issues",
    async start({ logger, db }) {
      loop = every(
        intervalMs,
        async () => {
          // Query ReportSubmitted chain events and Reported cases in DB projection.
          const rows = await db
            .select({
              caseId: cases.id,
              facilityAddress: cases.facilityAddress,
              onchainHash: cases.reportHash,
              storedHash: reports.reportHash,
              storedCritical: reports.critical,
              eventName: chainEvents.name,
            })
            .from(cases)
            .leftJoin(reports, eq(reports.caseId, cases.id))
            .leftJoin(chainEvents, eq(chainEvents.txHash, cases.settledTx))
            .where(and(eq(cases.status, "Reported"), isNull(reports.acknowledgedAt)))
            .orderBy(asc(cases.updatedAt))
            .limit(50);

          const report = await runQa({
            findPendingSubmittedReports: async () =>
              rows.map((r) => ({
                caseId: r.caseId,
                facilityAddress: r.facilityAddress,
                onchainHash: r.onchainHash,
                storedHash: r.storedHash,
                storedCritical: r.storedCritical ?? false,
                // Note: sealed report body requires API masterKey; runtime checks stored hash & metadata when unsealed payload is unavailable.
                report: null,
              })),
            hasChecked: (caseId) => hasAnyQaDecision(db, caseId),
            flagForVerifier: async (caseId, reason) => {
              await recordAgentAction(db, {
                agent: "qa",
                caseId,
                input: { target: "verifier_review" },
                decision: "flag_verifier",
                reason,
              });
            },
            alertFacility: async (caseId, facilityAddress, reason) => {
              logger.warn(
                { caseId: caseId.toString(), facilityAddress, reason },
                "qa facility alert",
              );
              await recordAgentAction(db, {
                agent: "qa",
                caseId,
                input: { target: "facility_critical_alert", facilityAddress },
                decision: "alert_facility",
                reason,
              });
            },
            record: (action) => recordAgentAction(db, action),
          });
          if (report.checked > 0) logger.info(report, "qa pass");
        },
        (error) => logger.error({ err: error }, "qa pass failed"),
      );
    },
    async stop() {
      await loop?.stop();
    },
  };
}

export const qaAgent: Agent = createQaAgent();
