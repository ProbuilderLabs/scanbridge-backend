import type { RpcClient } from "@scanbridge/stellar";
import type { Logger } from "pino";
import type { Store } from "./store.ts";

export interface IndexerOptions {
  rpc: Pick<RpcClient, "getEvents" | "getHealth">;
  store: Pick<Store, "getCursor" | "ingest">;
  contractIds: { registry: string; cases: string };
  /** Where to start when there is no cursor yet, usually the deploy ledger. */
  startLedger?: number | undefined;
  pageSize?: number;
  logger: Pick<Logger, "info" | "warn" | "error">;
}

export interface TickResult {
  stored: number;
  projected: number;
  failed: number;
  /** Ledger the projections are now complete up to. */
  ledger: number;
}

/**
 * Follows both contracts from a stored cursor. Each `tick` drains every
 * page available and returns how far behind the chain the projections are.
 */
export function createIndexer(opts: IndexerOptions) {
  const { rpc, store, logger } = opts;
  const pageSize = opts.pageSize ?? 100;
  const contractIds = [opts.contractIds.registry, opts.contractIds.cases];
  // A redeploy gets new ids and therefore a fresh stream and cursor.
  const stream = `contracts:${contractIds.join(",")}`;

  async function firstPage() {
    const health = await rpc.getHealth();
    let start = opts.startLedger ?? health.latestLedger;
    if (start < health.oldestLedger) {
      logger.error(
        { wanted: start, oldest: health.oldestLedger },
        "start ledger is older than RPC retention; earlier events must be backfilled (see RUNBOOK)",
      );
      start = health.oldestLedger;
    }
    logger.info({ stream, start }, "indexing from ledger");
    return rpc.getEvents({ startLedger: start, contractIds, limit: pageSize });
  }

  async function tick(): Promise<TickResult> {
    const total: TickResult = { stored: 0, projected: 0, failed: 0, ledger: 0 };
    let saved = await store.getCursor(stream);
    let page = saved
      ? await rpc.getEvents({ cursor: saved.cursor, contractIds, limit: pageSize })
      : await firstPage();

    for (;;) {
      const next = {
        cursor: page.cursor ?? saved?.cursor ?? "",
        ledger: page.latestLedger,
      };
      const result = await store.ingest(stream, page.events, next);
      total.stored += result.stored;
      total.projected += result.projected;
      total.failed += result.failed.length;
      for (const failure of result.failed) {
        logger.error(failure, "event could not be decoded; stored raw");
      }
      saved = next;
      total.ledger = next.ledger;
      if (page.events.length < pageSize || !page.cursor) break;
      page = await rpc.getEvents({ cursor: page.cursor, contractIds, limit: pageSize });
    }
    return total;
  }

  return { stream, tick };
}
