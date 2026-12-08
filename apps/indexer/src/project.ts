/**
 * Turns one decoded contract event into the row changes it implies. Pure, so
 * the rules for every event are tested without a database; `store.ts` applies
 * the changes.
 */
import type { CaseStatus, Urgency } from "@scanbridge/shared";
import type { ScanBridgeEvent } from "@scanbridge/stellar";

type RecordStatus = "Pending" | "Active" | "Suspended";
export type ReaderStat = "completed" | "claimExpired" | "disputesLost" | "disputesWon";

export interface CasePatch {
  readerAddress?: string | null;
  status?: CaseStatus;
  deadline?: Date | null;
  reportHash?: string;
  disputeReasonHash?: string;
  readerAmount?: bigint;
  facilityRefund?: bigint;
  fee?: bigint;
  settledAt?: Date;
  settledTx?: string;
}

/** Where an event sits onchain: when its ledger closed and its transaction. */
export interface EventMeta {
  at: Date;
  txHash: string;
}

export type Change =
  | { kind: "facility.insert"; address: string; country: string; registeredAt: Date }
  | {
      kind: "facility.update";
      address: string;
      patch: { status: RecordStatus; verifiedBy?: string; suspendReason?: string };
    }
  | { kind: "reader.insert"; address: string; registeredAt: Date }
  | {
      kind: "reader.update";
      address: string;
      patch: {
        status?: RecordStatus;
        available?: boolean;
        modalities?: number;
        licenseExpiry?: Date;
        verifiedBy?: string;
        suspendReason?: string;
      };
    }
  | { kind: "reader.count"; address: string; stat: ReaderStat }
  | {
      kind: "case.insert";
      id: bigint;
      facilityAddress: string;
      modality: number;
      jurisdiction: string;
      urgency: Urgency;
      price: bigint;
      deadline: Date;
      openedAt: Date;
    }
  | { kind: "case.update"; id: bigint; patch: CasePatch }
  | { kind: "offers.replace"; caseId: bigint; readers: string[]; until: Date }
  | { kind: "offers.clear"; caseId: bigint };

/** Contract timestamps are unix seconds. */
export const toDate = (seconds: bigint): Date => new Date(Number(seconds) * 1000);

const OUTCOME_STAT = {
  Completed: "completed",
  ClaimExpired: "claimExpired",
  DisputeLost: "disputesLost",
  DisputeWon: "disputesWon",
} as const satisfies Record<string, ReaderStat>;

function settled(caseId: bigint, { at, txHash }: EventMeta, patch: CasePatch): Change[] {
  return [
    {
      kind: "case.update",
      id: caseId,
      patch: { ...patch, deadline: null, settledAt: at, settledTx: txHash },
    },
    { kind: "offers.clear", caseId },
  ];
}

export function project(event: ScanBridgeEvent, meta: EventMeta): Change[] {
  const { at } = meta;
  switch (event.type) {
    case "case_opened":
      return [
        {
          kind: "case.insert",
          id: event.caseId,
          facilityAddress: event.facility,
          modality: event.modality,
          jurisdiction: event.jurisdiction,
          urgency: event.urgency,
          price: event.price,
          deadline: toDate(event.claimBy),
          openedAt: at,
        },
      ];
    case "case_offered":
      return [
        {
          kind: "offers.replace",
          caseId: event.caseId,
          readers: event.readers,
          until: toDate(event.until),
        },
      ];
    case "case_claimed":
      return [
        {
          kind: "case.update",
          id: event.caseId,
          patch: {
            status: "Claimed",
            readerAddress: event.reader,
            deadline: toDate(event.reportBy),
          },
        },
        { kind: "offers.clear", caseId: event.caseId },
      ];
    case "report_submitted":
      return [
        {
          kind: "case.update",
          id: event.caseId,
          patch: {
            status: "Reported",
            reportHash: event.reportHash,
            deadline: toDate(event.reviewUntil),
          },
        },
      ];
    case "case_paid":
      return settled(event.caseId, meta, {
        status: "Paid",
        readerAmount: event.readerAmount,
        fee: event.fee,
      });
    case "case_cancelled":
    case "case_expired":
      return settled(event.caseId, meta, { status: "Refunded", facilityRefund: event.refund });
    case "claim_lapsed":
      return [
        {
          kind: "case.update",
          id: event.caseId,
          patch: { status: "Open", readerAddress: null, deadline: toDate(event.claimBy) },
        },
      ];
    case "case_disputed":
      return [
        {
          kind: "case.update",
          id: event.caseId,
          patch: { status: "Disputed", disputeReasonHash: event.reasonHash, deadline: null },
        },
      ];
    case "dispute_resolved": {
      const status: CaseStatus =
        event.readerShareBps === 0
          ? "Refunded"
          : event.readerShareBps === 10_000
            ? "Paid"
            : "Split";
      return settled(event.caseId, meta, {
        status,
        readerAmount: event.readerAmount,
        facilityRefund: event.facilityRefund,
        fee: event.fee,
      });
    }

    case "reader_registered":
      return [{ kind: "reader.insert", address: event.reader, registeredAt: at }];
    case "reader_key_rotated":
      // The key lives onchain; clients read it from the registry when encrypting.
      return [];
    case "reader_availability_changed":
      return [
        { kind: "reader.update", address: event.reader, patch: { available: event.available } },
      ];
    case "reader_verified":
      return [
        {
          kind: "reader.update",
          address: event.reader,
          patch: {
            status: "Active",
            modalities: event.modalities,
            licenseExpiry: toDate(event.licenseExpiry),
            verifiedBy: event.verifier,
          },
        },
      ];
    case "reader_suspended":
      return [
        {
          kind: "reader.update",
          address: event.reader,
          patch: { status: "Suspended", suspendReason: event.reason },
        },
      ];
    case "outcome_recorded":
      return [{ kind: "reader.count", address: event.reader, stat: OUTCOME_STAT[event.outcome] }];

    case "facility_registered":
      return [
        {
          kind: "facility.insert",
          address: event.facility,
          country: event.country,
          registeredAt: at,
        },
      ];
    case "facility_verified":
      return [
        {
          kind: "facility.update",
          address: event.facility,
          patch: { status: "Active", verifiedBy: event.verifier },
        },
      ];
    case "facility_suspended":
      return [
        {
          kind: "facility.update",
          address: event.facility,
          patch: { status: "Suspended", suspendReason: event.reason },
        },
      ];
  }
}
