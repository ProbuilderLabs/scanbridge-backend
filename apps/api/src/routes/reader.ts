/**
 * Routes for the signed in reader. Offers here carry the facility's sealed
 * brief, so unlike the public offers list they need sign in and only ever
 * show the caller's own shortlist.
 */
import { Hono } from "hono";
import { type AuthEnv, requireAccount, type Sessions } from "../auth/session.ts";
import type { Intake } from "../intake/service.ts";
import { toJson } from "../json.ts";

export function readerRoutes(intake: Pick<Intake, "offersFor">, sessions: Sessions) {
  const app = new Hono<AuthEnv>();

  app.get("/me/offers", requireAccount(sessions), async (c) => {
    const list = await intake.offersFor(c.get("account"));
    c.header("Cache-Control", "no-store");
    return c.json({ offers: toJson(list) });
  });

  return app;
}
