import { describe, expect, it, vi } from "vitest";
import { createSessions } from "../auth/session.ts";
import { type HistoryDeps, historyRoutes } from "./history.ts";

const FACILITY = `G${"F".repeat(55)}`;
const READER = `G${"R".repeat(55)}`;
const VERIFIER = `G${"V".repeat(55)}`;
const STRANGER = `G${"S".repeat(55)}`;

const sessions = createSessions({ secret: "k".repeat(32), issuer: "t", ttlSeconds: 600 });

function setup(over: Partial<HistoryDeps> = {}) {
  const deps: HistoryDeps = {
    findCase: vi.fn(async (id) =>
      id === 42n ? { id: 42n, facilityAddress: FACILITY, readerAddress: READER } : null,
    ),
    listChainEvents: vi.fn(async () => [
      { kind: "case_opened", time: new Date("2026-12-08T10:00:00.000Z"), txHash: "tx-open" },
      { kind: "case_claimed", time: new Date("2026-12-08T10:05:00.000Z"), txHash: "tx-claim" },
    ]),
    listAgentActions: vi.fn(async () => [
      {
        agent: "router",
        decision: "offer",
        reason: "Offered to 2 readers: Stat case, readers in daytime first (scores: 0.91, 0.84)",
        time: new Date("2026-12-08T10:01:00.000Z"),
        txHash: "tx-offer",
      },
      {
        agent: "qa",
        decision: "pass",
        reason: "Report hash verified onchain",
        time: new Date("2026-12-08T10:10:00.000Z"),
        txHash: null,
      },
    ]),
    isVerifier: vi.fn(async (account) => account === VERIFIER),
    ...over,
  };
  return { deps, app: historyRoutes(deps, sessions) };
}

async function authHeader(account: string) {
  const { token } = await sessions.issue(account);
  return { authorization: `Bearer ${token}` };
}

describe("GET /cases/:id/history", () => {
  it("allows the case facility and returns events ordered by time without exposing scores", async () => {
    const { app } = setup();
    const res = await app.request("/cases/42/history", {
      headers: await authHeader(FACILITY),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");

    const json = await res.json();
    expect(json).toEqual({
      caseId: "42",
      events: [
        {
          source: "chain",
          kind: "case_opened",
          time: "2026-12-08T10:00:00.000Z",
          txHash: "tx-open",
        },
        {
          source: "agent",
          agent: "router",
          decision: "offer",
          reason: "Offered to 2 readers: Stat case, readers in daytime first",
          time: "2026-12-08T10:01:00.000Z",
          txHash: "tx-offer",
        },
        {
          source: "chain",
          kind: "case_claimed",
          time: "2026-12-08T10:05:00.000Z",
          txHash: "tx-claim",
        },
        {
          source: "agent",
          agent: "qa",
          decision: "pass",
          reason: "Report hash verified onchain",
          time: "2026-12-08T10:10:00.000Z",
          txHash: null,
        },
      ],
    });
    expect(JSON.stringify(json)).not.toContain("0.91");
  });

  it("allows the assigned reader", async () => {
    const { app } = setup();
    const res = await app.request("/cases/42/history", {
      headers: await authHeader(READER),
    });
    expect(res.status).toBe(200);
  });

  it("allows a verifier", async () => {
    const { app } = setup();
    const res = await app.request("/cases/42/history", {
      headers: await authHeader(VERIFIER),
    });
    expect(res.status).toBe(200);
  });

  it("returns 403 for any other authenticated account", async () => {
    const { app } = setup();
    const res = await app.request("/cases/42/history", {
      headers: await authHeader(STRANGER),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden" });
  });

  it("returns 401 when unauthenticated, 400 on invalid case id, and 404 when missing", async () => {
    const { app } = setup();
    expect((await app.request("/cases/42/history")).status).toBe(401);
    expect(
      (await app.request("/cases/not-a-number/history", { headers: await authHeader(FACILITY) }))
        .status,
    ).toBe(400);
    expect(
      (await app.request("/cases/999/history", { headers: await authHeader(FACILITY) })).status,
    ).toBe(404);
  });
});
