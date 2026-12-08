import { CasesErrorCode } from "@scanbridge/shared";
import { ContractCallError } from "@scanbridge/stellar";
import { describe, expect, it } from "vitest";
import type { AgentActionRecord } from "../queries.ts";
import {
  type CaseSnapshot,
  dueTransitions,
  type KeeperAlert,
  KeeperBackoffState,
  type KeeperDeps,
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
  function deps(
    cases: CaseSnapshot[],
    call: KeeperDeps["call"],
    extra?: Pick<KeeperDeps, "backoff" | "onAlert">,
  ) {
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
        ...extra,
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

  it("backs off for 1, 2, 4, then 8 passes between repeated failures", async () => {
    const backoff = new KeeperBackoffState();
    const alerts: KeeperAlert[] = [];
    let attempts = 0;
    const { deps: d } = deps(
      [{ id: 10n, status: "Open", deadline: before }],
      async () => {
        attempts += 1;
        throw new Error(`fee too low #${attempts}`);
      },
      { backoff, onAlert: (a) => alerts.push(a) },
    );

    // Attempt 1 (pass 1) -> fails, skips 1 pass (pass 2)
    expect(await runKeeper(d)).toEqual({ done: 0, skipped: 0, failed: 1 });
    expect(await runKeeper(d)).toEqual({ done: 0, skipped: 1, failed: 0 });

    // Attempt 2 (pass 3) -> fails, skips 2 passes (passes 4, 5)
    expect(await runKeeper(d)).toEqual({ done: 0, skipped: 0, failed: 1 });
    expect(await runKeeper(d)).toEqual({ done: 0, skipped: 1, failed: 0 });
    expect(await runKeeper(d)).toEqual({ done: 0, skipped: 1, failed: 0 });

    // Attempt 3 (pass 6) -> fails, alerts once, skips 4 passes (passes 7..10)
    expect(await runKeeper(d)).toEqual({ done: 0, skipped: 0, failed: 1 });
    expect(alerts).toHaveLength(1);
    for (let i = 0; i < 4; i++) {
      expect(await runKeeper(d)).toEqual({ done: 0, skipped: 1, failed: 0 });
    }

    // Attempt 4 (pass 11) -> fails, skips 8 passes (passes 12..19)
    expect(await runKeeper(d)).toEqual({ done: 0, skipped: 0, failed: 1 });
    for (let i = 0; i < 8; i++) {
      expect(await runKeeper(d)).toEqual({ done: 0, skipped: 1, failed: 0 });
    }

    // Attempt 5 (pass 20) -> fails again, capped at 8 passes
    expect(await runKeeper(d)).toEqual({ done: 0, skipped: 0, failed: 1 });
    expect(attempts).toBe(5);
    expect(backoff.get(10n, "expire_open")?.skipPasses).toBe(8);
  });

  it("emits exactly one alert and one alert action row for a case failing forever", async () => {
    const backoff = new KeeperBackoffState();
    const alerts: KeeperAlert[] = [];
    const { deps: d, records } = deps(
      [{ id: 11n, status: "Reported", deadline: before }],
      async () => {
        throw new Error("insufficient fee");
      },
      { backoff, onAlert: (a) => alerts.push(a) },
    );

    // Run 30 passes (covers 5+ actual failed attempts past the 3-failure threshold)
    for (let i = 0; i < 30; i++) {
      await runKeeper(d);
    }

    expect(alerts).toEqual([
      {
        caseId: 11n,
        action: "finalize",
        failures: 3,
        lastError: "insufficient fee",
      },
    ]);
    const alertRows = records.filter((r) => r.decision === "alert");
    expect(alertRows).toHaveLength(1);
    expect(alertRows[0]).toMatchObject({
      agent: "keeper",
      caseId: 11n,
      decision: "alert",
    });
    expect(alertRows[0]?.reason).toContain("insufficient fee");
  });

  it("clears failure count and backoff when the action succeeds", async () => {
    const backoff = new KeeperBackoffState();
    const alerts: KeeperAlert[] = [];
    let shouldFail = true;
    const { deps: d } = deps(
      [{ id: 12n, status: "Claimed", deadline: before }],
      async () => {
        if (shouldFail) throw new Error("temporary rpc outage");
        return { hash: "tx_recovered" };
      },
      { backoff, onAlert: (a) => alerts.push(a) },
    );

    // Fail twice (with 1-pass backoff in between)
    expect(await runKeeper(d)).toEqual({ done: 0, skipped: 0, failed: 1 });
    expect(await runKeeper(d)).toEqual({ done: 0, skipped: 1, failed: 0 });
    expect(await runKeeper(d)).toEqual({ done: 0, skipped: 0, failed: 1 });
    expect(backoff.get(12n, "expire_claim")?.failures).toBe(2);

    // Skip 2 backoff passes, then succeed
    expect(await runKeeper(d)).toEqual({ done: 0, skipped: 1, failed: 0 });
    expect(await runKeeper(d)).toEqual({ done: 0, skipped: 1, failed: 0 });
    shouldFail = false;
    expect(await runKeeper(d)).toEqual({ done: 1, skipped: 0, failed: 0 });
    expect(backoff.get(12n, "expire_claim")).toBeUndefined();
    expect(alerts).toHaveLength(0);

    // A subsequent failure starts fresh at 1 failure / 1 skip pass
    shouldFail = true;
    expect(await runKeeper(d)).toEqual({ done: 0, skipped: 0, failed: 1 });
    expect(backoff.get(12n, "expire_claim")).toMatchObject({
      failures: 1,
      skipPasses: 1,
      alerted: false,
    });
  });
});
