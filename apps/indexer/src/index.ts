import { serve } from "@hono/node-server";
import { createDb } from "@scanbridge/db";
import { baseEnvSchema, loadEnv, NETWORKS, resolveContractIds } from "@scanbridge/shared";
import { createRpcClient } from "@scanbridge/stellar";
import { pino } from "pino";
import { z } from "zod";
import { createHealthApp } from "./health.ts";
import { createIndexer } from "./indexer.ts";
import { createStore } from "./store.ts";

const env = loadEnv(
  baseEnvSchema.extend({
    DATABASE_URL: z.url(),
    REGISTRY_CONTRACT_ID: z.string().optional(),
    CASES_CONTRACT_ID: z.string().optional(),
    INDEXER_START_LEDGER: z.coerce.number().int().positive().optional(),
    INDEXER_POLL_MS: z.coerce.number().int().positive().default(5_000),
    INDEXER_PORT: z.coerce.number().int().positive().default(8788),
  }),
);
const logger = pino({ level: env.LOG_LEVEL });
const contractIds = resolveContractIds(env.STELLAR_NETWORK, {
  registry: env.REGISTRY_CONTRACT_ID,
  cases: env.CASES_CONTRACT_ID,
});
const { db, close } = createDb(env.DATABASE_URL, { max: env.DATABASE_POOL_SIZE });
const rpc = createRpcClient(env.STELLAR_RPC_URL);
const store = createStore(db);
const indexer = createIndexer({
  rpc,
  store,
  contractIds,
  startLedger:
    env.INDEXER_START_LEDGER ?? NETWORKS[env.STELLAR_NETWORK].contracts?.deployedAtLedger,
  logger,
});

const health = createHealthApp({
  latestLedger: async () => (await rpc.getLatestLedger()).sequence,
  indexedLedger: async () => (await store.getCursor(indexer.stream))?.ledger ?? null,
});
const server = serve({ fetch: health.fetch, port: env.INDEXER_PORT });

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    stopping = true;
  });
}

logger.info({ network: env.STELLAR_NETWORK, ...contractIds }, "indexer started");
while (!stopping) {
  try {
    const result = await indexer.tick();
    if (result.stored > 0) logger.info(result, "indexed");
  } catch (error) {
    logger.warn({ err: error }, "tick failed, retrying");
  }
  await new Promise((resolve) => setTimeout(resolve, env.INDEXER_POLL_MS));
}
server.close();
await close();
logger.info("indexer stopped");
