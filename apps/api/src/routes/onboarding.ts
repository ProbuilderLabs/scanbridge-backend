import { Hono } from "hono";
import { type AuthEnv, requireAccount, type Sessions } from "../auth/session.ts";
import {
  type Onboarding,
  OnboardingError,
  type OnboardingFailure,
  profileSchema,
} from "../onboarding/service.ts";

const STATUS: Record<OnboardingFailure, 409 | 422> = {
  not_registered: 409,
  mismatch: 422,
  suspended: 409,
};

export function onboardingRoutes(onboarding: Onboarding, sessions: Sessions) {
  const app = new Hono<AuthEnv>();

  /** Whether new records are approved straight away (the testnet demo). */
  app.get("/onboarding", (c) => c.json({ autoApprove: onboarding.autoApprove }));

  /** After registering onchain, the wallet sends the profile it hashed. */
  app.post("/onboarding", requireAccount(sessions), async (c) => {
    const body = profileSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) {
      const issues = body.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
      return c.json({ error: "invalid_request", issues }, 400);
    }
    try {
      return c.json(await onboarding.submit(c.get("account"), body.data));
    } catch (error) {
      if (error instanceof OnboardingError) {
        return c.json({ error: error.reason, reason: error.message }, STATUS[error.reason]);
      }
      throw error;
    }
  });

  return app;
}
