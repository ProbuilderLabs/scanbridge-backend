import { serve } from "@hono/node-server";
import { parseMasterKey } from "@scanbridge/crypto";
import { createDb } from "@scanbridge/db";
import { type BlobStore, createFsStore, createS3Store } from "@scanbridge/storage";
import { sql } from "drizzle-orm";
import { pino } from "pino";
import pkg from "../package.json" with { type: "json" };
import { createApp } from "./app.ts";
import { loadApiEnv } from "./config.ts";
import { createIntake } from "./intake/service.ts";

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

const { db, close } = createDb(env.DATABASE_URL);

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
  });
  await s3.ensureBucket();
  store = s3;
} else {
  store = createFsStore(env.STORAGE_DIR);
  logger.warn({ dir: env.STORAGE_DIR }, "S3_ENDPOINT not set; storing studies on local disk");
}
const intake = createIntake({ db, store, masterKey: parseMasterKey(env.MASTER_KEY) });

const app = createApp({
  version: pkg.version,
  logger,
  db,
  intake,
  checks: { stellarRpc: rpcHealthy, database: dbHealthy },
});

const server = serve({ fetch: app.fetch, port: env.API_PORT }, ({ port }) => {
  logger.info({ port, network: env.STELLAR_NETWORK }, "api listening");
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    logger.info({ signal }, "shutting down");
    server.close(() => {
      close().finally(() => process.exit(0));
    });
  });
}
