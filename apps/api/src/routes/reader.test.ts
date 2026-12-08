import { describe, expect, it, vi } from "vitest";
import { createSessions } from "../auth/session.ts";
import { readerRoutes } from "./reader.ts";

const READER = `G${"R".repeat(55)}`;
const sessions = createSessions({ secret: "k".repeat(32), issuer: "t", ttlSeconds: 600 });

describe("GET /me/offers", () => {
  it("serves only the caller's offers with their brief, never cached", async () => {
    const offersFor = vi.fn(async () => [
      {
        caseId: 60n,
        modality: 1,
        jurisdiction: "NG",
        urgency: "Urgent" as const,
        price: 216_000_000n,
        claimBy: new Date("2026-12-08T12:00:00Z"),
        until: new Date("2026-12-08T11:10:00Z"),
        brief: { region: "Chest", question: "Pneumothorax?" },
        reportWindow: 21_600,
      },
    ]);
    const app = readerRoutes({ offersFor }, sessions);
    const { token } = await sessions.issue(READER);
    const res = await app.request("/me/offers", { headers: { authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(offersFor).toHaveBeenCalledWith(READER);
    expect(await res.json()).toEqual({
      offers: [
        {
          caseId: "60",
          modality: 1,
          jurisdiction: "NG",
          urgency: "Urgent",
          price: "216000000",
          claimBy: "2026-12-08T12:00:00.000Z",
          until: "2026-12-08T11:10:00.000Z",
          brief: { region: "Chest", question: "Pneumothorax?" },
          reportWindow: 21600,
        },
      ],
    });
  });

  it("needs sign in", async () => {
    const offersFor = vi.fn();
    const res = await readerRoutes({ offersFor }, sessions).request("/me/offers");
    expect(res.status).toBe(401);
    expect(offersFor).not.toHaveBeenCalled();
  });
});
