import { describe, expect, it, vi } from "vitest";
import { createSessions } from "../auth/session.ts";
import { ReportError, type Reports } from "../reports/service.ts";
import { reportRoutes } from "./reports.ts";

const READER = `G${"R".repeat(55)}`;
const sessions = createSessions({ secret: "k".repeat(32), issuer: "t", ttlSeconds: 600 });
const body = {
  version: 1,
  caseId: "70",
  modality: 1,
  reader: READER,
  technique: "PA",
  findings: [{ label: "Pleura", text: "Effusion" }],
  impression: "Effusion.",
  critical: false,
  signedAt: "2026-12-08T02:38:00.000Z",
};

function setup(over: Partial<Reports> = {}) {
  const reports: Reports = {
    save: vi.fn(async () => ({ reportHash: "cd".repeat(32) })),
    read: vi.fn(async () => null),
    ...over,
  };
  return { reports, app: reportRoutes(reports, sessions) };
}

const authed = async (init: RequestInit = {}) => {
  const { token } = await sessions.issue(READER);
  return {
    ...init,
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
  };
};

describe("report routes", () => {
  it("saves a report as the signed in reader and returns its hash", async () => {
    const { reports, app } = setup();
    const res = await app.request(
      "/cases/70/report",
      await authed({ method: "PUT", body: JSON.stringify(body) }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ reportHash: "cd".repeat(32) });
    expect(reports.save).toHaveBeenCalledWith(READER, 70n, body);
  });

  it("validates the body and maps refusals to status codes", async () => {
    const { app } = setup({
      save: vi.fn(async () => {
        throw new ReportError("locked", "fixed");
      }),
    });
    const bad = await app.request(
      "/cases/70/report",
      await authed({ method: "PUT", body: JSON.stringify({ ...body, impression: "" }) }),
    );
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ issues: ["impression: write an impression"] });
    const locked = await app.request(
      "/cases/70/report",
      await authed({ method: "PUT", body: JSON.stringify(body) }),
    );
    expect(locked.status).toBe(409);
  });

  it("serves a report only to someone allowed, never cached", async () => {
    const found = { report: body, reportHash: "x", onchainHash: "x", verified: true };
    const { app } = setup({
      read: vi.fn(async (_a, id) => (id === 70n ? (found as never) : null)),
    });
    const res = await app.request("/cases/70/report", await authed());
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect((await app.request("/cases/71/report", await authed())).status).toBe(404);
    expect((await app.request("/cases/70/report")).status).toBe(401);
  });
});
