import { CasesErrorCode } from "@scanbridge/shared";
import { ContractCallError } from "@scanbridge/stellar";
import { describe, expect, it } from "vitest";
import type { AgentActionRecord } from "../queries.ts";
import {
  type CaseSnapshot,
  dueTransitions,
  type KeeperAlertPayload,
  type KeeperDeps,
  KeeperFailureTracker,
  runKeeper,
} from "./keeper.ts";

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
  function deps(cases: CaseSnapshot[], call: KeeperDeps["call"], failures?: KeeperFailureTracker) {
    const records: AgentActionRecord[] = [];
    const alerts: Array<{ payload: KeeperAlertPayload; message: string }> = [];
    return {
      records,
      alerts,
      deps: {
        findOverdue: async () => cases,
        call,
        record: async (r: AgentActionRecord) => {
          records.push(r);
        },
        now: () => now,
        ...(failures ? { failures } : {}),
        logError: (payload, message) => {
          alerts.push({ payload, message });
        },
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

  it("backs off for 1, 2, 4, then 8 passes between failed attempts", async () => {
    const failures = new KeeperFailureTracker();
    const attemptPasses: number[] = [];
    let pass = 0;

    const { deps: d } = deps(
      [{ id: 10n, status: "Open", deadline: before }],
      async () => {
        attemptPasses.push(pass);
        throw new Error("insufficient fee");
      },
      failures,
    );

    // Run 25 passes: attempts should happen on passes 1, 3 (+1 skip), 6 (+2 skips),
    // 11 (+4 skips), and 20 (+8 skips).
    for (pass = 1; pass <= 25; pass += 1) {
      await runKeeper(d);
    }

    expect(attemptPasses).toEqual([1, 3, 6, 11, 20]);
  });

  it("alerts once after 3 consecutive failures even if the case fails forever", async () => {
    const failures = new KeeperFailureTracker();
    const {
      deps: d,
      records,
      alerts,
    } = deps(
      [{ id: 11n, status: "Claimed", deadline: before }],
      async () => {
        throw new Error("tx_insufficient_fee");
      },
      failures,
    );

    for (let pass = 1; pass <= 40; pass += 1) {
      await runKeeper(d);
    }

    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.payload).toEqual({
      caseId: "11",
      action: "expire_claim",
      failures: 3,
      error: "Error: tx_insufficient_fee",
    });

    const alertRecords = records.filter((r) => r.decision === "alert");
    expect(alertRecords).toHaveLength(1);
    expect(alertRecords[0]).toMatchObject({
      agent: "keeper",
      caseId: 11n,
      decision: "alert",
    });
    expect(alertRecords[0]?.reason).toContain("expire_claim");
    expect(alertRecords[0]?.reason).toContain("tx_insufficient_fee");
  });

  it("clears backoff and failure count when an action succeeds", async () => {
    const failures = new KeeperFailureTracker();
    let shouldFail = true;
    let calls = 0;

    const { deps: d } = deps(
      [{ id: 12n, status: "Reported", deadline: before }],
      async () => {
        calls += 1;
        if (shouldFail) throw new Error("temporary rpc error");
        return { hash: "tx-ok" };
      },
      failures,
    );

    // Pass 1: fails (#1), schedules 1 skip
    expect(await runKeeper(d)).toEqual({ done: 0, skipped: 0, failed: 1 });
    // Pass 2: skipped by backoff
    expect(await runKeeper(d)).toEqual({ done: 0, skipped: 1, failed: 0 });
    expect(calls).toBe(1);

    // Pass 3: succeeds -> clears state
    shouldFail = false;
    expect(await runKeeper(d)).toEqual({ done: 1, skipped: 0, failed: 0 });
    expect(failures.get(12n, "finalize")).toBeUndefined();

    // Pass 4: if overdue again, executes immediately without backoff
    expect(await runKeeper(d)).toEqual({ done: 1, skipped: 0, failed: 0 });
    expect(calls).toBe(3);
  });

  it("tracks backoff independently per case and action", async () => {
    const failures = new KeeperFailureTracker();
    const called: string[] = [];

    const { deps: d } = deps(
      [
        { id: 20n, status: "Open", deadline: before },
        { id: 21n, status: "Reported", deadline: before },
      ],
      async (action, id) => {
        called.push(`${action}:${id}`);
        if (id === 20n) throw new Error("fee error");
        return { hash: `tx-${id}` };
      },
      failures,
    );

    // Pass 1: case 20 fails, case 21 succeeds
    expect(await runKeeper(d)).toEqual({ done: 1, skipped: 0, failed: 1 });
    // Pass 2: case 20 is backed off, case 21 still runs
    expect(await runKeeper(d)).toEqual({ done: 1, skipped: 1, failed: 0 });
    expect(called).toEqual(["expire_open:20", "finalize:21", "finalize:21"]);
  });
});
