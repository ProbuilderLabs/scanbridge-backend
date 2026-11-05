import { describe, expect, it } from "vitest";
import { type CaseSnapshot, dueTransitions } from "./keeper.ts";

const now = new Date("2026-12-08T12:00:00Z");
const before = new Date(now.getTime() - 1_000);
const after = new Date(now.getTime() + 60_000);

describe("dueTransitions", () => {
  it("expires open cases past the claim deadline", () => {
    const cases: CaseSnapshot[] = [{ id: 1n, status: "Open", deadline: before }];
    expect(dueTransitions(cases, now)).toEqual([{ caseId: 1n, action: "expire_open" }]);
  });

  it("releases abandoned claims", () => {
    const cases: CaseSnapshot[] = [{ id: 2n, status: "Claimed", deadline: before }];
    expect(dueTransitions(cases, now)).toEqual([{ caseId: 2n, action: "expire_claim" }]);
  });

  it("finalizes reported cases after the review window", () => {
    const cases: CaseSnapshot[] = [{ id: 3n, status: "Reported", deadline: before }];
    expect(dueTransitions(cases, now)).toEqual([{ caseId: 3n, action: "finalize" }]);
  });

  it("treats a deadline equal to now as not yet passed", () => {
    const cases: CaseSnapshot[] = [{ id: 4n, status: "Open", deadline: now }];
    expect(dueTransitions(cases, now)).toEqual([]);
  });

  it("ignores disputed and terminal cases and cases still in time", () => {
    const cases: CaseSnapshot[] = [
      { id: 5n, status: "Disputed", deadline: null },
      { id: 6n, status: "Paid", deadline: null },
      { id: 7n, status: "Claimed", deadline: after },
      { id: 8n, status: "Open", deadline: null },
    ];
    expect(dueTransitions(cases, now)).toEqual([]);
  });
});
