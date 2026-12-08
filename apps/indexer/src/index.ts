import { baseEnvSchema, loadEnv, resolveContractIds } from "@scanbridge/shared";
import { createRpcClient } from "@scanbridge/stellar";
import { pino } from "pino";
import { z } from "zod";

const env = loadEnv(
  baseEnvSchema.extend({
    REGISTRY_CONTRACT_ID: z.string().optional(),
    CASES_CONTRACT_ID: z.string().optional(),
    INDEXER_POLL_MS: z.coerce.number().int().positive().default(5_000),
  }),
);
const logger = pino({ level: env.LOG_LEVEL });
const rpc = createRpcClient(env.STELLAR_RPC_URL);

const ids = resolveContractIds(env.STELLAR_NETWORK, {
  registry: env.REGISTRY_CONTRACT_ID,
  cases: env.CASES_CONTRACT_ID,
});
const contractIds = [ids.registry, ids.cases];

// Milestone 0: follow the chain and log events. Milestone 2 stores the cursor
// and events in Postgres and builds the case projections.
let cursor: string | undefined;
let stopping = false;

async function poll() {
  const latest = await rpc.getLatestLedger();
  const page = cursor
    ? await rpc.getEvents({ cursor, contractIds })
    : await rpc.getEvents({ startLedger: latest.sequence, contractIds });
  for (const event of page.events) {
    logger.info({ id: event.id, ledger: event.ledger, contract: event.contractId }, "event");
  }
  cursor = page.cursor ?? cursor;
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    stopping = true;
  });
}

logger.info({ network: env.STELLAR_NETWORK, contractIds }, "indexer started");
while (!stopping) {
  try {
    await poll();
  } catch (error) {
    logger.warn({ err: error }, "poll failed, retrying");
  }
  await new Promise((resolve) => setTimeout(resolve, env.INDEXER_POLL_MS));
}
logger.info("indexer stopped");
