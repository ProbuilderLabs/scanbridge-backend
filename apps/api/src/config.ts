import { baseEnvSchema, loadEnv } from "@scanbridge/shared";
import { z } from "zod";

export const apiEnvSchema = baseEnvSchema.extend({
  API_PORT: z.coerce.number().int().positive().default(8787),
  DATABASE_URL: z.url(),
  /** 32 bytes, base64. Wraps the per study data keys. */
  MASTER_KEY: z.string().min(1),
  /** S3 compatible store; without S3_ENDPOINT studies go to STORAGE_DIR. */
  S3_ENDPOINT: z.url().optional(),
  S3_BUCKET: z.string().default("scanbridge-studies"),
  S3_ACCESS_KEY_ID: z.string().default(""),
  S3_SECRET_ACCESS_KEY: z.string().default(""),
  S3_REGION: z.string().default("auto"),
  STORAGE_DIR: z.string().default(".data/blobs"),
  /** Days to retain sealed study files after a case reaches a terminal state. */
  RETENTION_DAYS: z.coerce.number().int().positive().default(90),
  REGISTRY_CONTRACT_ID: z.string().optional(),
  CASES_CONTRACT_ID: z.string().optional(),
  /** Secret seed (S...) the server signs sign in challenges with. Needs no funds. */
  AUTH_SIGNING_SECRET: z.string().startsWith("S"),
  /** Signs session tokens; 32 bytes or more. */
  SESSION_SECRET: z.string().min(32),
  SESSION_TTL_SECONDS: z.coerce
    .number()
    .int()
    .positive()
    .default(8 * 3600),
  /**
   * Testnet demo only: secret seed of an account holding the registry's
   * verifier role. When set, new facilities and readers are approved as soon
   * as they register. Leave unset anywhere real people's licences matter.
   */
  DEMO_VERIFIER_SECRET: z.string().startsWith("S").optional(),
  /** Domain of the service and of this API, bound into every challenge. */
  AUTH_HOME_DOMAIN: z.string().default("localhost"),
  AUTH_WEB_DOMAIN: z.string().default("localhost"),
  /** Comma separated browser origins allowed to call the API. A trailing slash is ignored. */
  CORS_ORIGINS: z
    .string()
    .default("http://localhost:3000")
    .transform((s) =>
      s
        .split(",")
        .map((o) => o.trim().replace(/\/+$/, ""))
        .filter(Boolean),
    ),
});

export type ApiEnv = z.infer<typeof apiEnvSchema>;

export const loadApiEnv = (env?: Record<string, string | undefined>) => loadEnv(apiEnvSchema, env);
