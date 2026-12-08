import { serve } from "@hono/node-server";
import { pino } from "pino";
import pkg from "../package.json" with { type: "json" };
import { createApp } from "./app.ts";
import { loadApiEnv } from "./config.ts";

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

const app = createApp({ version: pkg.version, logger, checks: { stellarRpc: rpcHealthy } });

const server = serve({ fetch: app.fetch, port: env.API_PORT }, ({ port }) => {
  logger.info({ port, network: env.STELLAR_NETWORK }, "api listening");
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    logger.info({ signal }, "shutting down");
    server.close(() => process.exit(0));
  });
}
