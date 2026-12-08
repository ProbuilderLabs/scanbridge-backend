import { Hono } from "hono";
import { sign } from "hono/jwt";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AuthEnv, createSessions, requireAccount } from "./session.ts";

const SECRET = "x".repeat(32);
const ACCOUNT = `G${"A".repeat(55)}`;
const sessions = createSessions({ secret: SECRET, issuer: "scanbridge", ttlSeconds: 3600 });

function guarded() {
  const app = new Hono<AuthEnv>();
  app.get("/me", requireAccount(sessions), (c) => c.json({ account: c.get("account") }));
  return app;
}
const call = (token?: string) =>
  guarded().request("/me", token ? { headers: { authorization: `Bearer ${token}` } } : {});

describe("sessions", () => {
  afterEach(() => vi.useRealTimers());

  it("issues tokens that verify to the account", async () => {
    const session = await sessions.issue(ACCOUNT);
    expect(await sessions.verify(session.token)).toBe(ACCOUNT);
    expect(session.expiresAt.getTime()).toBeGreaterThan(Date.now() + 3500_000);
  });

  it("rejects expired, foreign and tampered tokens", async () => {
    vi.useFakeTimers();
    const { token } = await sessions.issue(ACCOUNT);
    vi.advanceTimersByTime(3601_000);
    expect(await sessions.verify(token)).toBeNull();
    vi.useRealTimers();

    const other = createSessions({ secret: "y".repeat(32), issuer: "scanbridge", ttlSeconds: 60 });
    expect(await sessions.verify((await other.issue(ACCOUNT)).token)).toBeNull();

    const wrongIssuer = await sign(
      { sub: ACCOUNT, iss: "elsewhere", exp: Math.floor(Date.now() / 1000) + 60 },
      SECRET,
      "HS256",
    );
    expect(await sessions.verify(wrongIssuer)).toBeNull();
    expect(await sessions.verify("a.b.c")).toBeNull();
  });

  it("refuses short secrets", () => {
    expect(() => createSessions({ secret: "short", issuer: "s", ttlSeconds: 1 })).toThrow();
  });
});

describe("requireAccount", () => {
  it("passes the account through", async () => {
    const res = await call((await sessions.issue(ACCOUNT)).token);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ account: ACCOUNT });
  });

  it("answers 401 without a valid token", async () => {
    const missing = await call();
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toContain("Bearer");
    expect((await call("nope")).status).toBe(401);
  });
});
