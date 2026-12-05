import { z } from "zod";

export class ConfigError extends Error {
  override name = "ConfigError";
}

/** Parses environment variables with a zod schema and reports every problem at once. */
export function loadEnv<S extends z.ZodType>(
  schema: S,
  env: Record<string, string | undefined> = process.env,
): z.infer<S> {
  const result = schema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues
      .map((issue) => `  ${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");
    throw new ConfigError(`Invalid environment:\n${problems}`);
  }
  return result.data;
}

export const baseEnvSchema = z.object({
  STELLAR_NETWORK: z.enum(["local", "testnet"]).default("local"),
  STELLAR_RPC_URL: z.url(),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
  /** Most database connections one process opens. Lower it on hosts with a small pooler. */
  DATABASE_POOL_SIZE: z.coerce.number().int().positive().default(10),
});
