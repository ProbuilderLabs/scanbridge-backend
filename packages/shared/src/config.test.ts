import { describe, expect, it } from "vitest";
import { baseEnvSchema, ConfigError, loadEnv } from "./config.ts";

describe("loadEnv", () => {
  it("applies defaults", () => {
    const env = loadEnv(baseEnvSchema, { STELLAR_RPC_URL: "http://localhost:8000/rpc" });
    expect(env.STELLAR_NETWORK).toBe("local");
    expect(env.LOG_LEVEL).toBe("info");
  });

  it("reports every invalid variable", () => {
    expect(() =>
      loadEnv(baseEnvSchema, { STELLAR_RPC_URL: "not a url", STELLAR_NETWORK: "mainnet" }),
    ).toThrowError(ConfigError);
    try {
      loadEnv(baseEnvSchema, { STELLAR_RPC_URL: "not a url", STELLAR_NETWORK: "mainnet" });
    } catch (error) {
      expect(String(error)).toContain("STELLAR_RPC_URL");
      expect(String(error)).toContain("STELLAR_NETWORK");
    }
  });
});
