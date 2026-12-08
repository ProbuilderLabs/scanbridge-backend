import { Keypair } from "@stellar/stellar-sdk";
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { createSessions } from "../auth/session.ts";
import { createWebAuth } from "../auth/web-auth.ts";
import { type Onboarding, OnboardingError } from "../onboarding/service.ts";

const sessions = createSessions({ secret: "f".repeat(32), issuer: "t", ttlSeconds: 600 });
const passphrase = "Test SDF Network ; September 2015";

function appWith(submit: Onboarding["submit"]) {
  return createApp({
    version: "x",
    logger: pino({ level: "silent" }),
    checks: {},
    onboarding: { autoApprove: true, submit },
    auth: {
      networkPassphrase: passphrase,
      webAuth: createWebAuth({
        signer: Keypair.random(),
        networkPassphrase: passphrase,
        homeDomain: "scanbridge.test",
        webAuthDomain: "api.scanbridge.test",
      }),
      sessions,
    },
  });
}

const profile = { role: "facility", name: "Lagos Harbour Diagnostics", country: "NG" };

async function post(app: ReturnType<typeof appWith>, body: unknown, signedIn = true) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (signedIn) {
    const { token } = await sessions.issue(Keypair.random().publicKey());
    headers.authorization = `Bearer ${token}`;
  }
  return app.request("/v1/onboarding", { method: "POST", headers, body: JSON.stringify(body) });
}

describe("onboarding routes", () => {
  it("says whether registrations are approved straight away", async () => {
    const res = await appWith(async () => ({ status: "Active" })).request("/v1/onboarding");
    expect(await res.json()).toEqual({ autoApprove: true });
  });

  it("needs a session and a valid profile", async () => {
    const app = appWith(async () => ({ status: "Active" }));
    expect((await post(app, profile, false)).status).toBe(401);
    const bad = await post(app, { ...profile, country: "Nigeria" });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: "invalid_request" });
    expect(await (await post(app, profile)).json()).toEqual({ status: "Active" });
  });

  it("maps refusals to status codes", async () => {
    const cases = [
      ["not_registered", 409],
      ["mismatch", 422],
      ["suspended", 409],
    ] as const;
    for (const [reason, status] of cases) {
      const app = appWith(async () => {
        throw new OnboardingError(reason, "no");
      });
      const res = await post(app, profile);
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ error: reason, reason: "no" });
    }
  });
});
