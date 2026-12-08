import { describe, expect, it } from "vitest";
import { type CaseSnapshot, dueTransitions } from "./keeper.ts";

const now = 1_000;

describe("dueTransitions", () => {
  it("expires open cases past the claim deadline", () => {
    const cases: CaseSnapshot[] = [{ id: 1n, status: "Open", claimDeadline: now - 1 }];
    expect(dueTransitions(cases, now)).toEqual([{ caseId: 1n, action: "expire_open" }]);
  });

  it("releases abandoned claims", () => {
    const cases: CaseSnapshot[] = [{ id: 2n, status: "Claimed", reportDeadline: now - 1 }];
    expect(dueTransitions(cases, now)).toEqual([{ caseId: 2n, action: "expire_claim" }]);
  });

  it("finalizes reported cases after the review window", () => {
    const cases: CaseSnapshot[] = [{ id: 3n, status: "Reported", reviewDeadline: now - 1 }];
    expect(dueTransitions(cases, now)).toEqual([{ caseId: 3n, action: "finalize" }]);
  });

  it("treats a deadline equal to now as not yet passed", () => {
    const cases: CaseSnapshot[] = [{ id: 4n, status: "Open", claimDeadline: now }];
    expect(dueTransitions(cases, now)).toEqual([]);
  });

  it("ignores disputed and terminal cases and cases still in time", () => {
    const cases: CaseSnapshot[] = [
      { id: 5n, status: "Disputed", reviewDeadline: now - 100 },
      { id: 6n, status: "Paid", reviewDeadline: now - 100 },
      { id: 7n, status: "Claimed", reportDeadline: now + 60 },
    ];
    expect(dueTransitions(cases, now)).toEqual([]);
  });
});
