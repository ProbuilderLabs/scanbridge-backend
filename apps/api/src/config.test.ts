import { describe, expect, it } from "vitest";
import { loadApiEnv } from "./config.ts";

const required = {
  STELLAR_RPC_URL: "http://localhost:8000/rpc",
  DATABASE_URL: "postgres://u:p@localhost:5432/db",
  MASTER_KEY: "key",
  AUTH_SIGNING_SECRET: "SXXX",
  SESSION_SECRET: "x".repeat(32),
};

describe("CORS_ORIGINS", () => {
  it("splits the list and drops spaces and trailing slashes", () => {
    const env = loadApiEnv({
      ...required,
      CORS_ORIGINS: " https://scanbridge-frontend.vercel.app/ ,http://localhost:3000,",
    });
    expect(env.CORS_ORIGINS).toEqual([
      "https://scanbridge-frontend.vercel.app",
      "http://localhost:3000",
    ]);
  });
});
