import { Hono } from "hono";

/** About one hour of ledgers at five seconds each. */
export const DEFAULT_MAX_LAG = 720;

export interface HealthDeps {
  /** The chain tip according to RPC. */
  latestLedger: () => Promise<number>;
  /** Ledger the projections are complete up to, or null before the first tick. */
  indexedLedger: () => Promise<number | null>;
  maxLag?: number;
}

/**
 * `/healthz` says the process is up. `/readyz` compares the indexed ledger
 * with the chain tip and fails once the projections fall too far behind,
 * which is what monitoring should alert on.
 */
export function createHealthApp({
  latestLedger,
  indexedLedger,
  maxLag = DEFAULT_MAX_LAG,
}: HealthDeps) {
  const app = new Hono();

  app.get("/healthz", (c) => c.json({ status: "ok" }));

  app.get("/readyz", async (c) => {
    let tip: number;
    let indexed: number | null;
    try {
      [tip, indexed] = await Promise.all([latestLedger(), indexedLedger()]);
    } catch (error) {
      return c.json({ status: "not_ready", error: String(error) }, 503);
    }
    if (indexed === null) {
      return c.json({ status: "not_ready", latestLedger: tip, indexedLedger: null }, 503);
    }
    const lag = Math.max(0, tip - indexed);
    const ready = lag <= maxLag;
    return c.json(
      {
        status: ready ? "ready" : "lagging",
        latestLedger: tip,
        indexedLedger: indexed,
        lag,
        maxLag,
      },
      ready ? 200 : 503,
    );
  });

  return app;
}
