import type { CaseStatus } from "@scanbridge/shared";
import type { Agent } from "../agent.ts";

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

export const keeperAgent: Agent = {
  name: "keeper",
  trigger: "every minute: call public deadline functions on cases that are past due",
  async start({ logger }) {
    logger.info("keeper registered; onchain calls arrive in milestone 2");
  },
  async stop() {},
};
