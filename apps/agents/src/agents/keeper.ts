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

export interface KeeperFailureEntry {
  failures: number;
  skipPasses: number;
  alerted: boolean;
  lastError: string;
}

export interface KeeperAlert {
  caseId: bigint;
  action: KeeperAction;
  failures: number;
  lastError: string;
}

const BACKOFF_PASSES = [1, 2, 4, 8] as const;
const ALERT_AFTER_FAILURES = 3;

/**
 * Tracks consecutive failures per `(caseId, action)` in memory, backing off
 * for 1, 2, 4, then 8 passes between retries and emitting a single alert once
 * a case reaches 3 consecutive failures.
 */
export class KeeperBackoffState {
  private readonly entries = new Map<string, KeeperFailureEntry>();

  private key(caseId: bigint, action: KeeperAction): string {
    return `${caseId}:${action}`;
  }

  shouldSkip(caseId: bigint, action: KeeperAction): boolean {
    const entry = this.entries.get(this.key(caseId, action));
    if (!entry || entry.skipPasses <= 0) return false;
    entry.skipPasses -= 1;
    return true;
  }

  recordSuccess(caseId: bigint, action: KeeperAction): void {
    this.entries.delete(this.key(caseId, action));
  }

  recordFailure(
    caseId: bigint,
    action: KeeperAction,
    lastError: string,
  ): { failures: number; skipPasses: number; shouldAlert: boolean } {
    const k = this.key(caseId, action);
    const existing = this.entries.get(k);
    const failures = (existing?.failures ?? 0) + 1;
    const skipPasses = BACKOFF_PASSES[Math.min(failures - 1, BACKOFF_PASSES.length - 1)] ?? 8;
    const alreadyAlerted = existing?.alerted ?? false;
    const shouldAlert = failures >= ALERT_AFTER_FAILURES && !alreadyAlerted;

    this.entries.set(k, {
      failures,
      skipPasses,
      alerted: alreadyAlerted || shouldAlert,
      lastError,
    });

    return { failures, skipPasses, shouldAlert };
  }

  get(caseId: bigint, action: KeeperAction): Readonly<KeeperFailureEntry> | undefined {
    return this.entries.get(this.key(caseId, action));
  }
}

export interface KeeperDeps {
  findOverdue(now: Date): Promise<CaseSnapshot[]>;
  /** Calls the public contract function and returns the transaction hash. */
  call(action: KeeperAction, caseId: bigint): Promise<{ hash: string }>;
  record(action: AgentActionRecord): Promise<void>;
  now(): Date;
  /** Optional in-memory backoff tracker shared across keeper passes. */
  backoff?: KeeperBackoffState;
  /** Called once when a `(caseId, action)` reaches 3 consecutive failures. */
  onAlert?: (alert: KeeperAlert) => void;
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
    if (deps.backoff?.shouldSkip(caseId, action)) {
      report.skipped += 1;
      continue;
    }

    const snapshot = byId.get(caseId);
    const input = { status: snapshot?.status, deadline: snapshot?.deadline?.toISOString() };
    try {
      const { hash } = await deps.call(action, caseId);
      deps.backoff?.recordSuccess(caseId, action);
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
        deps.backoff?.recordSuccess(caseId, action);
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

      report.failed += 1;
      const lastError = error instanceof Error ? error.message : String(error);
      await deps.record({
        agent: "keeper",
        caseId,
        input,
        decision: "error",
        reason: String(error),
      });

      const outcome = deps.backoff?.recordFailure(caseId, action, lastError);
      if (outcome?.shouldAlert) {
        deps.onAlert?.({ caseId, action, failures: outcome.failures, lastError });
        await deps.record({
          agent: "keeper",
          caseId,
          input,
          decision: "alert",
          reason: `${action} failed ${outcome.failures} times in a row: ${lastError}`,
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
      const backoff = new KeeperBackoffState();
      loop = every(
        intervalMs,
        async () => {
          const report = await runKeeper({
            findOverdue: (now) => findOverdueCases(db, now),
            call: (action, caseId) => call[action](caseId),
            record: (action) => recordAgentAction(db, action),
            now: () => new Date(),
            backoff,
            onAlert: ({ caseId, action, failures, lastError }) => {
              logger.error(
                { caseId: caseId.toString(), action, failures, lastError },
                "keeper action failing repeatedly",
              );
            },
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
