/**
 * SEP-10 style sign in. The wallet fetches a challenge, signs it and posts it
 * back for a session token. Request and response fields follow SEP-10 so
 * standard wallet tooling works against them.
 */
import { type Db, schema } from "@scanbridge/db";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { type AuthEnv, requireAccount, type Sessions } from "../auth/session.ts";
import { AuthError, type WebAuthService } from "../auth/web-auth.ts";
import { toJson } from "../json.ts";

export interface AuthDeps {
  webAuth: WebAuthService;
  sessions: Sessions;
  networkPassphrase: string;
}

const signed = z.object({ transaction: z.string().min(1).max(10_000) });

export function authRoutes({ webAuth, sessions, networkPassphrase }: AuthDeps, db?: Db) {
  const app = new Hono<AuthEnv>();

  app.get("/auth", (c) => {
    try {
      const transaction = webAuth.challenge(c.req.query("account") ?? "");
      return c.json({ transaction, network_passphrase: networkPassphrase });
    } catch (error) {
      if (error instanceof AuthError) return c.json({ error: error.message }, 400);
      throw error;
    }
  });

  app.post("/auth", async (c) => {
    const type = c.req.header("content-type") ?? "";
    const body = type.includes("application/json")
      ? await c.req.json().catch(() => null)
      : await c.req.parseBody().catch(() => null);
    const parsed = signed.safeParse(body);
    if (!parsed.success) return c.json({ error: "transaction is required" }, 400);
    try {
      const account = webAuth.verify(parsed.data.transaction);
      const session = await sessions.issue(account);
      return c.json({
        token: session.token,
        account,
        expiresAt: session.expiresAt.toISOString(),
      });
    } catch (error) {
      if (error instanceof AuthError) return c.json({ error: error.message }, 401);
      throw error;
    }
  });

  /** Who the token belongs to, and what they are onchain. */
  app.get("/me", requireAccount(sessions), async (c) => {
    const account = c.get("account");
    if (!db) return c.json({ account, facility: null, reader: null });
    const [[facility], [reader]] = await Promise.all([
      db.select().from(schema.facilities).where(eq(schema.facilities.accountAddress, account)),
      db.select().from(schema.readers).where(eq(schema.readers.accountAddress, account)),
    ]);
    return c.json({
      account,
      facility: facility ? toJson(facility) : null,
      reader: reader ? toJson(reader) : null,
    });
  });

  return app;
}
