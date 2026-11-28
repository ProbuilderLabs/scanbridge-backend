import { Hono } from "hono";
import { z } from "zod";
import { type AuthEnv, requireAccount, type Sessions } from "../auth/session.ts";
import { ReportError, type ReportFailure, type Reports, reportSchema } from "../reports/service.ts";

const caseId = z
  .string()
  .regex(/^\d{1,19}$/)
  .transform((s) => BigInt(s));

const STATUS: Record<ReportFailure, 403 | 404 | 409 | 422> = {
  not_found: 404,
  not_yours: 403,
  wrong_status: 409,
  locked: 409,
  no_study: 409,
  mismatch: 422,
  not_critical: 409,
};

export function reportRoutes(reports: Reports, sessions: Sessions) {
  const app = new Hono<AuthEnv>();
  app.use("/cases/:id/report", requireAccount(sessions));
  app.use("/cases/:id/report/*", requireAccount(sessions));

  /** The reader stores the report and gets the hash to sign onchain. */
  app.put("/cases/:id/report", async (c) => {
    const id = caseId.safeParse(c.req.param("id"));
    const body = reportSchema.safeParse(await c.req.json().catch(() => null));
    if (!id.success || !body.success) {
      const issues = body.success
        ? ["not a case id"]
        : body.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
      return c.json({ error: "invalid_request", issues }, 400);
    }
    try {
      return c.json(await reports.save(c.get("account"), id.data, body.data));
    } catch (error) {
      if (error instanceof ReportError) {
        return c.json({ error: error.reason, reason: error.message }, STATUS[error.reason]);
      }
      throw error;
    }
  });

  app.get("/cases/:id/report", async (c) => {
    const id = caseId.safeParse(c.req.param("id"));
    if (!id.success) return c.json({ error: "invalid_request" }, 400);
    const found = await reports.read(c.get("account"), id.data);
    if (!found) return c.json({ error: "not_found" }, 404);
    c.header("Cache-Control", "no-store");
    return c.json(found);
  });

  /** Critical findings waiting for the signed in facility to acknowledge them. */
  app.get("/me/critical", requireAccount(sessions), async (c) => {
    const rows = await reports.unacknowledged(c.get("account"));
    c.header("Cache-Control", "no-store");
    return c.json({
      critical: rows.map((r) => ({ ...r, caseId: r.caseId.toString() })),
    });
  });

  /** The facility confirms it has acted on a critical finding. */
  app.post("/cases/:id/report/acknowledge", async (c) => {
    const id = caseId.safeParse(c.req.param("id"));
    if (!id.success) return c.json({ error: "invalid_request" }, 400);
    try {
      return c.json(await reports.acknowledge(c.get("account"), id.data));
    } catch (error) {
      if (error instanceof ReportError) {
        return c.json({ error: error.reason, reason: error.message }, STATUS[error.reason]);
      }
      throw error;
    }
  });

  return app;
}
