import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.ts";

const logger = pino({ level: "silent" });

describe("api", () => {
  it("reports health with the version", async () => {
    const app = createApp({ version: "1.2.3", logger, checks: {} });
    const res = await app.request("/healthz");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", version: "1.2.3" });
  });

  it("is ready when every check passes", async () => {
    const app = createApp({ version: "x", logger, checks: { a: async () => true } });
    const res = await app.request("/readyz");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ready", checks: { a: true } });
  });

  it("is not ready when a check fails, throws or times out", async () => {
    const app = createApp({
      version: "x",
      logger,
      checkTimeoutMs: 20,
      checks: {
        ok: async () => true,
        fails: async () => false,
        throws: async () => {
          throw new Error("boom");
        },
        hangs: () => new Promise<boolean>(() => {}),
      },
    });
    const res = await app.request("/readyz");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      status: "not_ready",
      checks: { ok: true, fails: false, throws: false, hangs: false },
    });
  });

  it("serves the modality catalog", async () => {
    const app = createApp({ version: "x", logger, checks: {} });
    const body = (await (await app.request("/v1/catalog")).json()) as {
      modalities: { key: string }[];
      urgencies: string[];
    };
    expect(body.modalities.map((m) => m.key)).toContain("XRAY");
    expect(body.urgencies).toEqual(["Routine", "Urgent", "Stat"]);
  });

  it("returns json for unknown routes", async () => {
    const app = createApp({ version: "x", logger, checks: {} });
    const res = await app.request("/nope");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });
});

describe("cors", () => {
  const make = (corsOrigins: string[] = []) =>
    createApp({ version: "x", logger, checks: {}, corsOrigins });

  it("allows only the configured origins", async () => {
    const app = make(["https://app.scanbridge.test"]);
    const ok = await app.request("/v1/catalog", {
      headers: { origin: "https://app.scanbridge.test" },
    });
    expect(ok.headers.get("access-control-allow-origin")).toBe("https://app.scanbridge.test");
    const other = await app.request("/v1/catalog", { headers: { origin: "https://evil.test" } });
    expect(other.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("answers preflight with the auth header allowed", async () => {
    const res = await make(["https://app.scanbridge.test"]).request("/v1/studies", {
      method: "OPTIONS",
      headers: {
        origin: "https://app.scanbridge.test",
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization",
      },
    });
    expect(res.headers.get("access-control-allow-headers")?.toLowerCase()).toContain(
      "authorization",
    );
  });

  it("sends no cors headers when none are configured", async () => {
    const res = await make().request("/v1/catalog", { headers: { origin: "https://x.test" } });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });
});
