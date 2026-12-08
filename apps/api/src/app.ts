import type { Db } from "@scanbridge/db";
import { MODALITIES, URGENCIES } from "@scanbridge/shared";
import { Hono } from "hono";
import { cors } from "hono/cors";
import type { Logger } from "pino";
import type { Intake } from "./intake/service.ts";
import type { Uploads } from "./intake/uploads.ts";
import type { Onboarding } from "./onboarding/service.ts";
import type { Reports } from "./reports/service.ts";
import { type AuthDeps, authRoutes } from "./routes/auth.ts";
import { chainRoutes } from "./routes/chain.ts";
import { onboardingRoutes } from "./routes/onboarding.ts";
import { createDbPushStore, type PushStore, pushRoutes } from "./routes/push.ts";
import { readerRoutes } from "./routes/reader.ts";
import { reportRoutes } from "./routes/reports.ts";
import { studyRoutes } from "./routes/studies.ts";
import { uploadRoutes } from "./routes/uploads.ts";

/** A readiness check returns true when the dependency is usable. */
export type ReadinessCheck = () => Promise<boolean>;

export interface AppDeps {
  version: string;
  logger: Logger;
  checks: Record<string, ReadinessCheck>;
  checkTimeoutMs?: number;
  /** Projections database. Without it only health and catalog are served. */
  db?: Db;
  intake?: Intake;
  /** Resumable (tus) uploads that become studies. */
  uploads?: Uploads;
  reports?: Reports;
  /** Profiles and (on the testnet demo) approval after a wallet registers. */
  onboarding?: Onboarding;
  /** Wallet sign in. Without it no route that needs an account is served. */
  auth?: AuthDeps;
  /** Optional custom push subscription store; defaults to Postgres when `db` is provided. */
  pushStore?: PushStore;
  /** Browser origins allowed to call the API, e.g. the frontend. */
  corsOrigins?: readonly string[];
}

async function runCheck(check: ReadinessCheck, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([check().catch(() => false), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function createApp({
  version,
  logger,
  checks,
  checkTimeoutMs = 2_000,
  db,
  intake,
  uploads,
  reports,
  onboarding,
  auth,
  pushStore,
  corsOrigins = [],
}: AppDeps) {
  const app = new Hono();

  if (corsOrigins.length > 0) {
    app.use(
      "/v1/*",
      cors({
        origin: [...corsOrigins],
        allowHeaders: [
          "Authorization",
          "Content-Type",
          "Tus-Resumable",
          "Upload-Length",
          "Upload-Offset",
        ],
        allowMethods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
        exposeHeaders: [
          "Location",
          "Tus-Resumable",
          "Upload-Offset",
          "Upload-Length",
          "Upload-Expires",
        ],
        maxAge: 600,
      }),
    );
  }

  app.get("/healthz", (c) => c.json({ status: "ok", version }));

  app.get("/readyz", async (c) => {
    const entries = await Promise.all(
      Object.entries(checks).map(
        async ([name, check]) => [name, await runCheck(check, checkTimeoutMs)] as const,
      ),
    );
    const results = Object.fromEntries(entries);
    const ready = entries.every(([, ok]) => ok);
    return c.json({ status: ready ? "ready" : "not_ready", checks: results }, ready ? 200 : 503);
  });

  app.get("/v1/catalog", (c) => c.json({ modalities: MODALITIES, urgencies: URGENCIES }));

  if (auth) app.route("/v1", authRoutes(auth, db));
  if (db) app.route("/v1", chainRoutes(db));
  if (intake && auth) {
    app.route("/v1", studyRoutes(intake, auth.sessions, uploads));
    if (uploads) app.route("/v1", uploadRoutes(uploads, auth.sessions));
    app.route("/v1", readerRoutes(intake, auth.sessions));
  }
  if (reports && auth) app.route("/v1", reportRoutes(reports, auth.sessions));
  if (onboarding && auth) app.route("/v1", onboardingRoutes(onboarding, auth.sessions));
  if (auth && (pushStore || db)) {
    app.route("/v1", pushRoutes(pushStore ?? createDbPushStore(db as Db), auth.sessions));
  }

  app.notFound((c) => c.json({ error: "not_found" }, 404));

  app.onError((error, c) => {
    logger.error({ err: error, path: c.req.path }, "unhandled error");
    return c.json({ error: "internal_error" }, 500);
  });

  return app;
}
