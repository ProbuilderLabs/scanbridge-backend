import { baseEnvSchema, loadEnv } from "@scanbridge/shared";
import { z } from "zod";

export const apiEnvSchema = baseEnvSchema.extend({
  API_PORT: z.coerce.number().int().positive().default(8787),
  DATABASE_URL: z.url(),
});

export type ApiEnv = z.infer<typeof apiEnvSchema>;

export const loadApiEnv = (env?: Record<string, string | undefined>) => loadEnv(apiEnvSchema, env);
