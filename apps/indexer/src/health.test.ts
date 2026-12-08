import { describe, expect, it } from "vitest";
import { createHealthApp } from "./health.ts";

const app = (tip: number, indexed: number | null, maxLag = 10) =>
  createHealthApp({
    latestLedger: async () => tip,
    indexedLedger: async () => indexed,
    maxLag,
  });

describe("indexer health", () => {
  it("is alive regardless of lag", async () => {
    const res = await app(1_000, 1).request("/healthz");
    expect(res.status).toBe(200);
  });

  it("is ready while within the allowed lag", async () => {
    const res = await app(110, 100).request("/readyz");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "ready", lag: 10 });
  });

  it("fails readiness once it falls behind", async () => {
    const res = await app(111, 100).request("/readyz");
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ status: "lagging", lag: 11 });
  });

  it("is not ready before the first tick", async () => {
    const res = await app(100, null).request("/readyz");
    expect(res.status).toBe(503);
  });

  it("is not ready when RPC is unreachable", async () => {
    const broken = createHealthApp({
      latestLedger: async () => {
        throw new Error("rpc down");
      },
      indexedLedger: async () => 1,
    });
    const res = await broken.request("/readyz");
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: "Error: rpc down" });
  });
});
