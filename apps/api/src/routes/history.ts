import { type Db, schema } from "@scanbridge/db";
import type { CaseHistoryItem, CaseHistoryResponse } from "@scanbridge/shared";
import { decodeEvent } from "@scanbridge/stellar";
import { asc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { type AuthEnv, requireAccount, type Sessions } from "../auth/session.ts";

const { agentActions, cases, chainEvents } = schema;

const caseIdSchema = z
  .string()
  .regex(/^\d{1,19}$/, "not a case id")
  .transform((s) => BigInt(s));

export interface CaseAccessTarget {
  id: bigint;
  facilityAddress: string;
  readerAddress: string | null;
}

export interface HistoryChainEventRow {
  kind: string;
  time: Date;
  txHash: string;
}

export interface HistoryAgentActionRow {
  agent: string;
  decision: string;
  reason: string;
  time: Date;
  txHash: string | null;
}

export interface HistoryDeps {
  findCase(caseId: bigint): Promise<CaseAccessTarget | null>;
  listChainEvents(caseId: bigint): Promise<HistoryChainEventRow[]>;
  listAgentActions(caseId: bigint): Promise<HistoryAgentActionRow[]>;
  isVerifier(account: string): Promise<boolean>;
}

/** Strips any embedded score breakdowns from agent reasons while keeping the explanation. */
export function sanitizeAgentReason(reason: string): string {
  return reason.replace(/\s*\(scores?:[^)]*\)/gi, "").trim();
}

export function createDbHistoryDeps(
  db: Db,
  isVerifier: (account: string) => Promise<boolean> = async () => false,
): HistoryDeps {
  return {
    async findCase(caseId) {
      const [row] = await db
        .select({
          id: cases.id,
          facilityAddress: cases.facilityAddress,
          readerAddress: cases.readerAddress,
        })
        .from(cases)
        .where(eq(cases.id, caseId));
      return row ?? null;
    },

    async listChainEvents(caseId) {
      const rows = await db.select().from(chainEvents).orderBy(asc(chainEvents.ledgerClosedAt));
      const matched: HistoryChainEventRow[] = [];
      for (const row of rows) {
        try {
          const decoded = decodeEvent({
            id: row.id,
            contractId: row.contractId,
            ledger: row.ledger,
            ledgerClosedAt: row.ledgerClosedAt.toISOString(),
            txHash: row.txHash,
            topic: Array.isArray(row.topic) ? (row.topic as string[]) : [],
            value: row.value,
          });
          if (decoded && "caseId" in decoded && decoded.caseId === caseId) {
            matched.push({
              kind: decoded.type,
              time: row.ledgerClosedAt,
              txHash: row.txHash,
            });
          }
        } catch {
          // Ignore malformed or non-case events.
        }
      }
      return matched;
    },

    async listAgentActions(caseId) {
      const rows = await db
        .select({
          agent: agentActions.agent,
          decision: agentActions.decision,
          reason: agentActions.reason,
          time: agentActions.createdAt,
          txHash: agentActions.txHash,
        })
        .from(agentActions)
        .where(eq(agentActions.caseId, caseId))
        .orderBy(asc(agentActions.createdAt));
      return rows;
    },

    isVerifier,
  };
}

export function historyRoutes(deps: HistoryDeps, sessions: Sessions) {
  const app = new Hono<AuthEnv>();
  app.use("/cases/:id/history", requireAccount(sessions));

  app.get("/cases/:id/history", async (c) => {
    const parsed = caseIdSchema.safeParse(c.req.param("id"));
    if (!parsed.success) {
      return c.json({ error: "invalid_request", issues: ["not a case id"] }, 400);
    }

    const row = await deps.findCase(parsed.data);
    if (!row) return c.json({ error: "not_found" }, 404);

    const account = c.get("account");
    const allowed =
      account === row.facilityAddress ||
      (row.readerAddress !== null && account === row.readerAddress) ||
      (await deps.isVerifier(account));

    if (!allowed) return c.json({ error: "forbidden" }, 403);

    const [chainRows, agentRows] = await Promise.all([
      deps.listChainEvents(parsed.data),
      deps.listAgentActions(parsed.data),
    ]);

    const items: Array<{ sortMs: number; item: CaseHistoryItem }> = [
      ...chainRows.map((e) => ({
        sortMs: e.time.getTime(),
        item: {
          source: "chain" as const,
          kind: e.kind,
          time: e.time.toISOString(),
          txHash: e.txHash,
        },
      })),
      ...agentRows.map((a) => ({
        sortMs: a.time.getTime(),
        item: {
          source: "agent" as const,
          agent: a.agent,
          decision: a.decision,
          reason: sanitizeAgentReason(a.reason),
          time: a.time.toISOString(),
          txHash: a.txHash,
        },
      })),
    ];

    items.sort((a, b) => a.sortMs - b.sortMs);

    const body: CaseHistoryResponse = {
      caseId: parsed.data.toString(),
      events: items.map((x) => x.item),
    };
    c.header("Cache-Control", "no-store");
    return c.json(body);
  });

  return app;
}
