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

/** Number of keeper passes to skip after 1, 2, 3, and 4+ consecutive failures. */
export const BACKOFF_PASSES = [1, 2, 4, 8] as const;

/** Number of consecutive failures before emitting a single repeated-failure alert. */
export const ALERT_AFTER_FAILURES = 3;

export interface FailureState {
  failures: number;
  skipRemaining: number;
  alerted: boolean;
  lastError: string;
}

/** In-memory failure and backoff tracker keyed by case id and action. */
export class KeeperFailureTracker {
  private readonly states = new Map<string, FailureState>();

  private key(caseId: bigint, action: KeeperAction): string {
    return `${caseId.toString()}:${action}`;
  }

  /**
   * Returns true if this pass should be skipped due to backoff, decrementing
   * the remaining skip count.
   */
  shouldSkip(caseId: bigint, action: KeeperAction): boolean {
    const state = this.states.get(this.key(caseId, action));
    if (!state || state.skipRemaining <= 0) return false;
    state.skipRemaining -= 1;
    return true;
  }

  /**
   * Records a consecutive failure, schedules the next backoff window, and
   * returns whether a one-time alert should be emitted now.
   */
  recordFailure(
    caseId: bigint,
    action: KeeperAction,
    errorMessage: string,
  ): { failures: number; shouldAlert: boolean } {
    const k = this.key(caseId, action);
    const prev = this.states.get(k);
    const failures = (prev?.failures ?? 0) + 1;
    const backoffIdx = Math.min(failures - 1, BACKOFF_PASSES.length - 1);
    const skipRemaining = BACKOFF_PASSES[backoffIdx] ?? 8;
    const shouldAlert = failures >= ALERT_AFTER_FAILURES && !(prev?.alerted ?? false);
    this.states.set(k, {
      failures,
      skipRemaining,
      alerted: (prev?.alerted ?? false) || shouldAlert,
      lastError: errorMessage,
    });
    return { failures, shouldAlert };
  }

  /** Clears failure and backoff state once an action succeeds. */
  clear(caseId: bigint, action: KeeperAction): void {
    this.states.delete(this.key(caseId, action));
  }

  /** Inspects the tracked failure state for a case and action (if any). */
  get(caseId: bigint, action: KeeperAction): Readonly<FailureState> | undefined {
    return this.states.get(this.key(caseId, action));
  }
}

export interface KeeperAlertPayload {
  caseId: string;
  action: KeeperAction;
  failures: number;
  error: string;
}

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
  /** Optional in-memory tracker shared across passes for backoff and alerting. */
  failures?: KeeperFailureTracker;
  /** Optional error-level logger invoked once when a case reaches the failure alert threshold. */
  logError?: (payload: KeeperAlertPayload, message: string) => void;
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
    if (deps.failures?.shouldSkip(caseId, action)) {
      report.skipped += 1;
      continue;
    }

    const snapshot = byId.get(caseId);
    const input = { status: snapshot?.status, deadline: snapshot?.deadline?.toISOString() };
    try {
      const { hash } = await deps.call(action, caseId);
      deps.failures?.clear(caseId, action);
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
      if (harmless) {
        deps.failures?.clear(caseId, action);
        report.skipped += 1;
        await deps.record({
          agent: "keeper",
          caseId,
          input,
          decision: "skip",
          reason: `already handled onchain (${error.message})`,
        });
        continue;
      }

      const errorMessage = String(error);
      report.failed += 1;
      await deps.record({
        agent: "keeper",
        caseId,
        input,
        decision: "error",
        reason: errorMessage,
      });

      const tracked = deps.failures?.recordFailure(caseId, action, errorMessage);
      if (tracked?.shouldAlert) {
        deps.logError?.(
          {
            caseId: caseId.toString(),
            action,
            failures: tracked.failures,
            error: errorMessage,
          },
          "keeper action failed repeatedly",
        );
        await deps.record({
          agent: "keeper",
          caseId,
          input,
          decision: "alert",
          reason: `keeper ${action} failed ${tracked.failures} times in a row: ${errorMessage}`,
        });
      }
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
      const failures = new KeeperFailureTracker();
      loop = every(
        intervalMs,
        async () => {
          const report = await runKeeper({
            findOverdue: (now) => findOverdueCases(db, now),
            call: (action, caseId) => call[action](caseId),
            record: (action) => recordAgentAction(db, action),
            now: () => new Date(),
            failures,
            logError: (payload, message) => logger.error(payload, message),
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
