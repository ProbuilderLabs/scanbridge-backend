import { CasesErrorCode } from "@scanbridge/shared";
import { ContractCallError } from "@scanbridge/stellar";
import { describe, expect, it } from "vitest";
import type { AgentActionRecord } from "../queries.ts";
import { type CaseSnapshot, dueTransitions, type KeeperDeps, runKeeper } from "./keeper.ts";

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

describe("runKeeper", () => {
  function deps(cases: CaseSnapshot[], call: KeeperDeps["call"]) {
    const records: AgentActionRecord[] = [];
    return {
      records,
      deps: {
        findOverdue: async () => cases,
        call,
        record: async (r: AgentActionRecord) => {
          records.push(r);
        },
        now: () => now,
      } satisfies KeeperDeps,
    };
  }

  it("calls the deadline function and logs the transaction", async () => {
    const calls: string[] = [];
    const { deps: d, records } = deps(
      [
        { id: 1n, status: "Open", deadline: before },
        { id: 2n, status: "Reported", deadline: before },
      ],
      async (action, id) => {
        calls.push(`${action}:${id}`);
        return { hash: `tx${id}` };
      },
    );

    expect(await runKeeper(d)).toEqual({ done: 2, skipped: 0, failed: 0 });
    expect(calls).toEqual(["expire_open:1", "finalize:2"]);
    expect(records[1]).toMatchObject({
      agent: "keeper",
      caseId: 2n,
      decision: "finalize",
      txHash: "tx2",
      input: { status: "Reported", deadline: before.toISOString() },
    });
  });

  it("skips cases another caller already moved", async () => {
    const { deps: d, records } = deps(
      [{ id: 3n, status: "Claimed", deadline: before }],
      async () => {
        throw new ContractCallError(
          "expire_claim",
          "Error(Contract, #8)",
          CasesErrorCode.WrongStatus,
        );
      },
    );
    expect(await runKeeper(d)).toEqual({ done: 0, skipped: 1, failed: 0 });
    expect(records[0]).toMatchObject({ decision: "skip" });
  });

  it("keeps going after a real failure and logs it", async () => {
    let first = true;
    const { deps: d, records } = deps(
      [
        { id: 4n, status: "Open", deadline: before },
        { id: 5n, status: "Open", deadline: before },
      ],
      async () => {
        if (first) {
          first = false;
          throw new Error("rpc timeout");
        }
        return { hash: "ok" };
      },
    );
    expect(await runKeeper(d)).toEqual({ done: 1, skipped: 0, failed: 1 });
    expect(records.map((r) => r.decision)).toEqual(["error", "expire_open"]);
    expect(records[0]?.reason).toContain("rpc timeout");
  });

  it("does nothing when nothing is overdue", async () => {
    const { deps: d, records } = deps([{ id: 6n, status: "Open", deadline: after }], async () => {
      throw new Error("should not be called");
    });
    expect(await runKeeper(d)).toEqual({ done: 0, skipped: 0, failed: 0 });
    expect(records).toEqual([]);
  });
});
