import { type CaseStatus, CasesErrorCode } from "@scanbridge/shared";
import { ContractCallError } from "@scanbridge/stellar";
import type { Agent } from "../agent.ts";
import { type AgentActionRecord, findOverdueCases, recordAgentAction } from "../queries.ts";
import { every } from "../schedule.ts";

/** What the keeper knows about a case, from the indexer's projection. */
export interface CaseSnapshot {
  id: bigint;
  status: CaseStatus;
  /** Mirrors the contract: claim by, report by or review ends, by status. */
  deadline: Date | null;
}

/** Public contract functions anyone may call once a deadline has passed. */
export type KeeperAction = "expire_open" | "expire_claim" | "finalize";

export interface DueTransition {
  caseId: bigint;
  action: KeeperAction;
}

const ACTION_FOR: Partial<Record<CaseStatus, KeeperAction>> = {
  Open: "expire_open",
  Claimed: "expire_claim",
  Reported: "finalize",
};

/** Statuses whose deadline the keeper enforces. */
export const KEPT_STATUSES = Object.keys(ACTION_FOR) as CaseStatus[];

/**
 * Returns the deadline transitions that are due at `now`. The contract only
 * allows them strictly after the deadline, and its clock is the ledger close
 * time, so a deadline equal to `now` is not due yet.
 */
export function dueTransitions(cases: readonly CaseSnapshot[], now: Date): DueTransition[] {
  const due: DueTransition[] = [];
  for (const c of cases) {
    const action = ACTION_FOR[c.status];
    if (action && c.deadline && now.getTime() > c.deadline.getTime()) {
      due.push({ caseId: c.id, action });
    }
  }
  return due;
}

export interface KeeperDeps {
  findOverdue(now: Date): Promise<CaseSnapshot[]>;
  /** Calls the public contract function and returns the transaction hash. */
  call(action: KeeperAction, caseId: bigint): Promise<{ hash: string }>;
  record(action: AgentActionRecord): Promise<void>;
  now(): Date;
}

export interface KeeperReport {
  done: number;
  skipped: number;
  failed: number;
}

const REASON: Record<KeeperAction, string> = {
  expire_open: "nobody claimed the case before the claim deadline; refund the facility",
  expire_claim: "the reader missed the report deadline; reopen the case",
  finalize: "the facility did not answer within the review window; pay the reader",
};

/**
 * Codes that mean there is nothing to do: someone else already moved the case
 * (the indexer will catch up), or the ledger clock is a little behind ours.
 */
const HARMLESS = new Set<number>([CasesErrorCode.WrongStatus, CasesErrorCode.DeadlineNotReached]);

/** One keeper pass: every overdue case gets its deadline function called. */
export async function runKeeper(deps: KeeperDeps): Promise<KeeperReport> {
  const now = deps.now();
  const report: KeeperReport = { done: 0, skipped: 0, failed: 0 };
  const snapshots = await deps.findOverdue(now);
  const byId = new Map(snapshots.map((c) => [c.id, c]));

  for (const { caseId, action } of dueTransitions(snapshots, now)) {
    const snapshot = byId.get(caseId);
    const input = { status: snapshot?.status, deadline: snapshot?.deadline?.toISOString() };
    try {
      const { hash } = await deps.call(action, caseId);
      report.done += 1;
      await deps.record({
        agent: "keeper",
        caseId,
        input,
        decision: action,
        reason: REASON[action],
        txHash: hash,
      });
    } catch (error) {
      const harmless = error instanceof ContractCallError && HARMLESS.has(error.code ?? -1);
      if (harmless) report.skipped += 1;
      else report.failed += 1;
      await deps.record({
        agent: "keeper",
        caseId,
        input,
        decision: harmless ? "skip" : "error",
        reason: harmless ? `already handled onchain (${error.message})` : String(error),
      });
    }
  }
  return report;
}

export function createKeeperAgent(intervalMs: number): Agent {
  let loop: ReturnType<typeof every> | undefined;
  return {
    name: "keeper",
    trigger: "on a timer: call public deadline functions on cases that are past due",
    async start({ logger, db, cases }) {
      const call = {
        expire_open: cases.expireOpen,
        expire_claim: cases.expireClaim,
        finalize: cases.finalize,
      } satisfies Record<KeeperAction, unknown>;
      loop = every(
        intervalMs,
        async () => {
          const report = await runKeeper({
            findOverdue: (now) => findOverdueCases(db, now),
            call: (action, caseId) => call[action](caseId),
            record: (action) => recordAgentAction(db, action),
            now: () => new Date(),
          });
          if (report.done + report.skipped + report.failed > 0) logger.info(report, "keeper pass");
        },
        (error) => logger.error({ err: error }, "keeper pass failed"),
      );
    },
    async stop() {
      await loop?.stop();
    },
  };
}
