import { CASE_STATUSES, type CaseStatus, isTerminalStatus } from "@scanbridge/shared";
import type { OnchainCase } from "@scanbridge/stellar";
import type { Logger } from "pino";

export const DEFAULT_RECONCILE_INTERVAL_MS = 60 * 60 * 1000;

export interface ProjectedCase {
  id: bigint;
  status: CaseStatus;
  readerAddress: string | null;
  price: bigint;
}

export interface ReconcileStore {
  listNonTerminalCases(): Promise<ProjectedCase[]>;
  updateCaseProjection(
    id: bigint,
    patch: Partial<{ status: CaseStatus; readerAddress: string | null; price: bigint }>,
  ): Promise<void>;
}

export interface ReconcileChain {
  getCase(caseId: bigint): Promise<Pick<OnchainCase, "status" | "reader" | "price"> | null>;
}

export interface ReconcileOptions {
  store: ReconcileStore;
  chain: ReconcileChain;
  logger: Pick<Logger, "info" | "warn" | "error">;
}

export interface ReconcileResult {
  checked: number;
  fixed: number;
  missing: number;
  errors: number;
}

const VALID_STATUSES = new Set<string>(CASE_STATUSES);

function isCaseStatus(value: string): value is CaseStatus {
  return VALID_STATUSES.has(value);
}

/**
 * Compares non-terminal `cases` projections against onchain `get_case` state
 * and repairs any drifted `status`, `readerAddress`, or `price` fields.
 */
export function createReconciler(opts: ReconcileOptions) {
  const { store, chain, logger } = opts;

  async function reconcileOnce(): Promise<ReconcileResult> {
    const result: ReconcileResult = { checked: 0, fixed: 0, missing: 0, errors: 0 };
    const rows = await store.listNonTerminalCases();

    for (const row of rows) {
      // Defensive guard: never re-read terminal cases even if a custom store returns them.
      if (isTerminalStatus(row.status)) continue;

      result.checked += 1;
      let onchain: Pick<OnchainCase, "status" | "reader" | "price"> | null;
      try {
        onchain = await chain.getCase(row.id);
      } catch (error) {
        result.errors += 1;
        logger.warn({ caseId: row.id.toString(), err: error }, "reconcile get_case failed");
        continue;
      }

      if (!onchain) {
        result.missing += 1;
        logger.warn(
          { caseId: row.id.toString() },
          "projected case missing onchain during reconcile",
        );
        continue;
      }

      const patch: Partial<{ status: CaseStatus; readerAddress: string | null; price: bigint }> =
        {};
      const diff: Record<string, { old: string | null; next: string | null }> = {};

      if (isCaseStatus(onchain.status) && onchain.status !== row.status) {
        patch.status = onchain.status;
        diff.status = { old: row.status, next: onchain.status };
      }

      if (onchain.reader !== undefined) {
        const nextReader = onchain.reader ?? null;
        if (nextReader !== row.readerAddress) {
          patch.readerAddress = nextReader;
          diff.readerAddress = { old: row.readerAddress, next: nextReader };
        }
      }

      if (onchain.price !== row.price) {
        patch.price = onchain.price;
        diff.price = { old: row.price.toString(), next: onchain.price.toString() };
      }

      if (Object.keys(patch).length > 0) {
        await store.updateCaseProjection(row.id, patch);
        result.fixed += 1;
        logger.warn(
          { caseId: row.id.toString(), diff },
          "reconciled drifted case projection against contract",
        );
      }
    }

    return result;
  }

  return { reconcileOnce };
}
