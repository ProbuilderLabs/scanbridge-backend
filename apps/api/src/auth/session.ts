/**
 * Session tokens issued after a successful wallet sign in: HS256 JWTs whose
 * subject is the Stellar account. Roles are not put in the token; routes look
 * the account up in the projections, so a suspension takes effect at once.
 */
import { createMiddleware } from "hono/factory";
import { sign, verify } from "hono/jwt";

export interface SessionConfig {
  /** At least 32 bytes. Rotating it signs everybody out. */
  secret: string;
  issuer: string;
  ttlSeconds: number;
}

export interface Session {
  token: string;
  account: string;
  expiresAt: Date;
}

export function createSessions(cfg: SessionConfig) {
  if (Buffer.byteLength(cfg.secret) < 32)
    throw new Error("session secret must be 32 bytes or more");
  return {
    async issue(account: string): Promise<Session> {
      const now = Math.floor(Date.now() / 1000);
      const exp = now + cfg.ttlSeconds;
      const token = await sign(
        { sub: account, iss: cfg.issuer, iat: now, exp },
        cfg.secret,
        "HS256",
      );
      return { token, account, expiresAt: new Date(exp * 1000) };
    },

    /** The account a token belongs to, or null if it is invalid or expired. */
    async verify(token: string): Promise<string | null> {
      try {
        const payload = await verify(token, cfg.secret, { alg: "HS256", iss: cfg.issuer });
        return typeof payload.sub === "string" ? payload.sub : null;
      } catch {
        return null;
      }
    },
  };
}

export type Sessions = ReturnType<typeof createSessions>;

export type AuthEnv = { Variables: { account: string } };

/** Rejects requests without a valid bearer token; sets `account` otherwise. */
export function requireAccount(sessions: Sessions) {
  return createMiddleware<AuthEnv>(async (c, next) => {
    const header = c.req.header("authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    const account = token ? await sessions.verify(token) : null;
    if (!account) {
      c.header("WWW-Authenticate", 'Bearer realm="scanbridge"');
      return c.json({ error: "unauthorized" }, 401);
    }
    c.set("account", account);
    await next();
  });
}
