import type { CaseStatus } from "@scanbridge/shared";
import type { Agent } from "../agent.ts";

/** What the keeper knows about a case, from the indexer's projection. */
export interface CaseSnapshot {
  id: bigint;
  status: CaseStatus;
  /** Unix seconds. Set while the case is Open. */
  claimDeadline?: number;
  /** Unix seconds. Set while the case is Claimed. */
  reportDeadline?: number;
  /** Unix seconds. Set while the case is Reported. */
  reviewDeadline?: number;
}

/** Public contract functions anyone may call once a deadline has passed. */
export type KeeperAction = "expire_open" | "expire_claim" | "finalize";

export interface DueTransition {
  caseId: bigint;
  action: KeeperAction;
}

/**
 * Returns the deadline transitions that are due at `now` (unix seconds).
 * Deadlines are inclusive on the contract side: a deadline equal to `now`
 * has not passed yet.
 */
export function dueTransitions(cases: readonly CaseSnapshot[], now: number): DueTransition[] {
  const due: DueTransition[] = [];
  for (const c of cases) {
    if (c.status === "Open" && c.claimDeadline !== undefined && now > c.claimDeadline) {
      due.push({ caseId: c.id, action: "expire_open" });
    } else if (c.status === "Claimed" && c.reportDeadline !== undefined && now > c.reportDeadline) {
      due.push({ caseId: c.id, action: "expire_claim" });
    } else if (
      c.status === "Reported" &&
      c.reviewDeadline !== undefined &&
      now > c.reviewDeadline
    ) {
      due.push({ caseId: c.id, action: "finalize" });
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
