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
    unacknowledged: vi.fn(async () => [
      {
        caseId: 70n,
        modality: 1,
        urgency: "Stat" as const,
        reportedAt: new Date("2026-12-08T02:40:00.000Z"),
      },
    ]),
    acknowledge: vi.fn(async () => ({
      acknowledgedAt: new Date("2026-12-08T03:00:00.000Z"),
      acknowledgedBy: READER,
    })),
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

  it("records an acknowledgement for the signed in facility", async () => {
    const { reports, app } = setup();
    const res = await app.request("/cases/70/report/acknowledge", await authed({ method: "POST" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      acknowledgedAt: "2026-12-08T03:00:00.000Z",
      acknowledgedBy: READER,
    });
    expect(reports.acknowledge).toHaveBeenCalledWith(READER, 70n);
    expect((await app.request("/cases/70/report/acknowledge", { method: "POST" })).status).toBe(
      401,
    );
  });

  it("refuses to acknowledge a routine report or someone else's case", async () => {
    const { app } = setup({
      acknowledge: vi.fn(async (_f, id) => {
        throw id === 70n
          ? new ReportError("not_critical", "no critical finding")
          : new ReportError("not_found", "no report");
      }),
    });
    const post = (id: string) =>
      authed({ method: "POST" }).then((init) =>
        app.request(`/cases/${id}/report/acknowledge`, init),
      );
    expect((await post("70")).status).toBe(409);
    expect((await post("71")).status).toBe(404);
    expect((await post("x")).status).toBe(400);
  });

  it("lists the signed in facility's critical findings still to acknowledge", async () => {
    const { reports, app } = setup();
    const res = await app.request("/me/critical", await authed());
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      critical: [
        { caseId: "70", modality: 1, urgency: "Stat", reportedAt: "2026-12-08T02:40:00.000Z" },
      ],
    });
    expect(reports.unacknowledged).toHaveBeenCalledWith(READER);
    expect((await app.request("/me/critical")).status).toBe(401);
  });
});
