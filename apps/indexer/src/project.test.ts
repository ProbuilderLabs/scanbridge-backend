import type { ScanBridgeEvent } from "@scanbridge/stellar";
import { describe, expect, it } from "vitest";
import { project, toDate } from "./project.ts";

const AT = new Date("2026-12-08T10:00:00Z");
const META = { at: AT, txHash: "ab12" };
const F = "GFACILITY";
const R = "GREADER";

describe("project: cases", () => {
  it("inserts opened cases with the claim deadline", () => {
    const event: ScanBridgeEvent = {
      type: "case_opened",
      caseId: 1n,
      facility: F,
      modality: 1,
      jurisdiction: "NG",
      urgency: "Urgent",
      price: 500n,
      claimBy: 1_800_000_000n,
    };
    expect(project(event, META)).toEqual([
      {
        kind: "case.insert",
        id: 1n,
        facilityAddress: F,
        modality: 1,
        jurisdiction: "NG",
        urgency: "Urgent",
        price: 500n,
        deadline: new Date(1_800_000_000_000),
        openedAt: AT,
      },
    ]);
  });

  it("assigns the reader on claim and drops the shortlist", () => {
    const changes = project({ type: "case_claimed", caseId: 2n, reader: R, reportBy: 10n }, META);
    expect(changes).toEqual([
      {
        kind: "case.update",
        id: 2n,
        patch: { status: "Claimed", readerAddress: R, deadline: toDate(10n) },
      },
      { kind: "offers.clear", caseId: 2n },
    ]);
  });

  it("reopens lapsed claims without a reader", () => {
    const [change] = project({ type: "claim_lapsed", caseId: 3n, reader: R, claimBy: 20n }, META);
    expect(change).toEqual({
      kind: "case.update",
      id: 3n,
      patch: { status: "Open", readerAddress: null, deadline: toDate(20n) },
    });
  });

  it("settles payouts and refunds with amounts, time and transaction", () => {
    expect(
      project({ type: "case_paid", caseId: 4n, reader: R, readerAmount: 45n, fee: 5n }, META),
    ).toContainEqual({
      kind: "case.update",
      id: 4n,
      patch: {
        status: "Paid",
        readerAmount: 45n,
        fee: 5n,
        deadline: null,
        settledAt: AT,
        settledTx: "ab12",
      },
    });
    for (const type of ["case_cancelled", "case_expired"] as const) {
      expect(project({ type, caseId: 5n, refund: 50n }, META)[0]).toMatchObject({
        patch: { status: "Refunded", facilityRefund: 50n, settledAt: AT, settledTx: "ab12" },
      });
    }
  });

  it("maps dispute rulings to the right final status", () => {
    const ruling = (readerShareBps: number) =>
      project(
        {
          type: "dispute_resolved",
          caseId: 6n,
          arbiter: "GARB",
          readerShareBps,
          readerAmount: 0n,
          facilityRefund: 0n,
          fee: 0n,
        },
        META,
      )[0];
    expect(ruling(0)).toMatchObject({ patch: { status: "Refunded" } });
    expect(ruling(10_000)).toMatchObject({ patch: { status: "Paid" } });
    expect(ruling(4_000)).toMatchObject({ patch: { status: "Split" } });
  });

  it("stores shortlists and review deadlines", () => {
    expect(
      project({ type: "case_offered", caseId: 7n, readers: [R, "GB"], until: 30n }, META),
    ).toEqual([{ kind: "offers.replace", caseId: 7n, readers: [R, "GB"], until: toDate(30n) }]);
    expect(
      project(
        { type: "report_submitted", caseId: 7n, reader: R, reportHash: "ab", reviewUntil: 40n },
        META,
      ),
    ).toEqual([
      {
        kind: "case.update",
        id: 7n,
        patch: { status: "Reported", reportHash: "ab", deadline: toDate(40n) },
      },
    ]);
    expect(project({ type: "case_disputed", caseId: 7n, reasonHash: "cd" }, META)).toEqual([
      {
        kind: "case.update",
        id: 7n,
        patch: { status: "Disputed", disputeReasonHash: "cd", deadline: null },
      },
    ]);
  });
});

describe("project: registry", () => {
  it("tracks reader verification, availability and suspension", () => {
    expect(project({ type: "reader_registered", reader: R }, META)).toEqual([
      { kind: "reader.insert", address: R, registeredAt: AT },
    ]);
    expect(
      project(
        {
          type: "reader_verified",
          reader: R,
          verifier: "GV",
          modalities: 3,
          licenseExpiry: 100n,
        },
        META,
      ),
    ).toEqual([
      {
        kind: "reader.update",
        address: R,
        patch: { status: "Active", modalities: 3, licenseExpiry: toDate(100n), verifiedBy: "GV" },
      },
    ]);
    expect(
      project({ type: "reader_availability_changed", reader: R, available: true }, META),
    ).toEqual([{ kind: "reader.update", address: R, patch: { available: true } }]);
    expect(project({ type: "reader_suspended", reader: R, by: "GA", reason: "lic" }, META)).toEqual(
      [{ kind: "reader.update", address: R, patch: { status: "Suspended", suspendReason: "lic" } }],
    );
    expect(project({ type: "reader_key_rotated", reader: R }, META)).toEqual([]);
  });

  it("counts every outcome", () => {
    const stats = (["Completed", "ClaimExpired", "DisputeLost", "DisputeWon"] as const).map(
      (outcome) => project({ type: "outcome_recorded", reader: R, outcome }, META)[0],
    );
    expect(stats).toEqual([
      { kind: "reader.count", address: R, stat: "completed" },
      { kind: "reader.count", address: R, stat: "claimExpired" },
      { kind: "reader.count", address: R, stat: "disputesLost" },
      { kind: "reader.count", address: R, stat: "disputesWon" },
    ]);
  });

  it("tracks facilities", () => {
    expect(project({ type: "facility_registered", facility: F, country: "NG" }, META)).toEqual([
      { kind: "facility.insert", address: F, country: "NG", registeredAt: AT },
    ]);
    expect(project({ type: "facility_verified", facility: F, verifier: "GV" }, META)).toEqual([
      { kind: "facility.update", address: F, patch: { status: "Active", verifiedBy: "GV" } },
    ]);
    expect(
      project({ type: "facility_suspended", facility: F, by: "GA", reason: "x" }, META),
    ).toEqual([
      {
        kind: "facility.update",
        address: F,
        patch: { status: "Suspended", suspendReason: "x" },
      },
    ]);
  });
});
