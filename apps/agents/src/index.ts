import { createDb } from "@scanbridge/db";
import { baseEnvSchema, loadEnv, NETWORKS, resolveContractIds } from "@scanbridge/shared";
import { casesClient, createInvoker, registryClient } from "@scanbridge/stellar";
import { Keypair } from "@stellar/stellar-sdk";
import { pino } from "pino";
import { z } from "zod";
import { createVapidPushSender } from "./push.ts";
import { createAgents } from "./registry.ts";

const env = loadEnv(
  baseEnvSchema.extend({
    DATABASE_URL: z.url(),
    /** Secret key of the agent wallet. Testnet or local only for now. */
    AGENT_SECRET_KEY: z.string().startsWith("S"),
    REGISTRY_CONTRACT_ID: z.string().optional(),
    CASES_CONTRACT_ID: z.string().optional(),
    KEEPER_INTERVAL_MS: z.coerce.number().int().positive().default(60_000),
    ROUTER_INTERVAL_MS: z.coerce.number().int().positive().default(15_000),
    VAPID_PUBLIC_KEY: z.string().optional(),
    VAPID_PRIVATE_KEY: z.string().optional(),
    VAPID_SUBJECT: z.string().optional(),
  }),
);
const logger = pino({ level: env.LOG_LEVEL });
const ids = resolveContractIds(env.STELLAR_NETWORK, {
  registry: env.REGISTRY_CONTRACT_ID,
  cases: env.CASES_CONTRACT_ID,
});
const signer = Keypair.fromSecret(env.AGENT_SECRET_KEY);
const invoker = createInvoker({
  rpcUrl: env.STELLAR_RPC_URL,
  networkPassphrase: NETWORKS[env.STELLAR_NETWORK].passphrase,
  signer,
  allowHttp: env.STELLAR_RPC_URL.startsWith("http://"),
});
const { db, close } = createDb(env.DATABASE_URL, { max: env.DATABASE_POOL_SIZE });
const agents = createAgents({ keeperMs: env.KEEPER_INTERVAL_MS, routerMs: env.ROUTER_INTERVAL_MS });

const pushSender =
  env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && env.VAPID_SUBJECT
    ? createVapidPushSender({
        publicKey: env.VAPID_PUBLIC_KEY,
        privateKey: env.VAPID_PRIVATE_KEY,
        subject: env.VAPID_SUBJECT,
      })
    : undefined;

for (const agent of agents) {
  await agent.start({
    logger: logger.child({ agent: agent.name }),
    db,
    agentAddress: signer.publicKey(),
    cases: casesClient(invoker, ids.cases),
    registry: registryClient(invoker, ids.registry),
    pushSender,
  });
}
logger.info(
  { agents: agents.map((a) => a.name), agentAddress: signer.publicKey(), ...ids },
  "agents started",
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    logger.info({ signal }, "stopping agents");
    await Promise.all(agents.map((a) => a.stop()));
    await close();
    process.exit(0);
  });
}
