import { serve } from "@hono/node-server";
import { parseMasterKey } from "@scanbridge/crypto";
import { createDb } from "@scanbridge/db";
import { NETWORKS, resolveContractIds } from "@scanbridge/shared";
import {
  caseViews,
  createInvoker,
  createReader,
  registryClient,
  registryViews,
} from "@scanbridge/stellar";
import { type BlobStore, createFsStore, createS3Store } from "@scanbridge/storage";
import { Keypair } from "@stellar/stellar-sdk";
import { sql } from "drizzle-orm";
import { pino } from "pino";
import pkg from "../package.json" with { type: "json" };
import { createApp } from "./app.ts";
import { createSessions } from "./auth/session.ts";
import { createWebAuth } from "./auth/web-auth.ts";
import { loadApiEnv } from "./config.ts";
import {
  createDbRetentionRepo,
  createRetentionJob,
  RETENTION_INTERVAL_MS,
} from "./intake/retention.ts";
import { createIntake } from "./intake/service.ts";
import { createUploads } from "./intake/uploads.ts";
import { createOnboarding, type Verifier } from "./onboarding/service.ts";
import { createReports } from "./reports/service.ts";

const env = loadApiEnv();
const logger = pino({ level: env.LOG_LEVEL });

async function rpcHealthy(): Promise<boolean> {
  const response = await fetch(env.STELLAR_RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }),
  });
  if (!response.ok) return false;
  const body = (await response.json()) as { result?: { status?: string } };
  return body.result?.status === "healthy";
}

const { db, close } = createDb(env.DATABASE_URL, { max: env.DATABASE_POOL_SIZE });

async function dbHealthy(): Promise<boolean> {
  await db.execute(sql`select 1`);
  return true;
}

let store: BlobStore;
if (env.S3_ENDPOINT) {
  const s3 = createS3Store({
    endpoint: env.S3_ENDPOINT,
    bucket: env.S3_BUCKET,
    accessKeyId: env.S3_ACCESS_KEY_ID,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY,
    region: env.S3_REGION,
  });
  await s3.ensureBucket();
  store = s3;
} else {
  store = createFsStore(env.STORAGE_DIR);
  logger.warn({ dir: env.STORAGE_DIR }, "S3_ENDPOINT not set; storing studies on local disk");
}
const contracts = resolveContractIds(env.STELLAR_NETWORK, {
  registry: env.REGISTRY_CONTRACT_ID,
  cases: env.CASES_CONTRACT_ID,
});
const networkPassphrase = NETWORKS[env.STELLAR_NETWORK].passphrase;
const reader = createReader({
  rpcUrl: env.STELLAR_RPC_URL,
  networkPassphrase,
  allowHttp: env.STELLAR_RPC_URL.startsWith("http://"),
});
const masterKey = parseMasterKey(env.MASTER_KEY);
const intake = createIntake({ db, store, masterKey, cases: caseViews(reader, contracts.cases) });
const uploads = createUploads({ db, store, masterKey });
const reports = createReports({ db, masterKey });

let verifier: Verifier | undefined;
if (env.DEMO_VERIFIER_SECRET) {
  if (env.STELLAR_NETWORK !== "testnet" && env.STELLAR_NETWORK !== "local") {
    throw new Error("DEMO_VERIFIER_SECRET is only for testnet and local networks");
  }
  const invoker = createInvoker({
    rpcUrl: env.STELLAR_RPC_URL,
    networkPassphrase,
    signer: Keypair.fromSecret(env.DEMO_VERIFIER_SECRET),
    allowHttp: env.STELLAR_RPC_URL.startsWith("http://"),
  });
  verifier = { address: invoker.address, ...registryClient(invoker, contracts.registry) };
  logger.warn({ verifier: invoker.address }, "demo verifier on: new registrations are approved");
}
const onboarding = createOnboarding({
  db,
  registry: registryViews(reader, contracts.registry),
  verifier,
});

const sweeper = setInterval(
  () => {
    uploads
      .sweep()
      .then((n) => n > 0 && logger.info({ removed: n }, "expired uploads removed"))
      .catch((err: unknown) => logger.error({ err }, "upload sweep failed"));
  },
  60 * 60 * 1000,
);
sweeper.unref();

const retention = createRetentionJob({
  repo: createDbRetentionRepo(db),
  store,
  retentionDays: env.RETENTION_DAYS,
  logger,
});
const retentionTimer = setInterval(() => {
  retention
    .purgeExpired()
    .then(
      (res) =>
        (res.purged > 0 || res.errors > 0) && logger.info(res, "study retention pass complete"),
    )
    .catch((err: unknown) => logger.error({ err }, "study retention pass failed"));
}, RETENTION_INTERVAL_MS);
retentionTimer.unref();

const auth = {
  networkPassphrase,
  webAuth: createWebAuth({
    signer: Keypair.fromSecret(env.AUTH_SIGNING_SECRET),
    networkPassphrase,
    homeDomain: env.AUTH_HOME_DOMAIN,
    webAuthDomain: env.AUTH_WEB_DOMAIN,
  }),
  sessions: createSessions({
    secret: env.SESSION_SECRET,
    issuer: env.AUTH_WEB_DOMAIN,
    ttlSeconds: env.SESSION_TTL_SECONDS,
  }),
};

const app = createApp({
  version: pkg.version,
  logger,
  db,
  intake,
  uploads,
  reports,
  onboarding,
  auth,
  corsOrigins: env.CORS_ORIGINS,
  checks: { stellarRpc: rpcHealthy, database: dbHealthy },
});

const server = serve({ fetch: app.fetch, port: env.API_PORT }, ({ port }) => {
  logger.info({ port, network: env.STELLAR_NETWORK }, "api listening");
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    logger.info({ signal }, "shutting down");
    clearInterval(sweeper);
    clearInterval(retentionTimer);
    server.close(() => {
      close().finally(() => process.exit(0));
    });
  });
}
