import { type Db, schema } from "@scanbridge/db";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { type AuthEnv, requireAccount, type Sessions } from "../auth/session.ts";

const { pushSubscriptions } = schema;

export interface PushSubscriptionInput {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export interface PushStore {
  upsert(readerAddress: string, sub: PushSubscriptionInput): Promise<void>;
  remove(readerAddress: string, endpoint?: string): Promise<number>;
}

export function createDbPushStore(db: Db): PushStore {
  return {
    async upsert(readerAddress, sub) {
      await db
        .insert(pushSubscriptions)
        .values({
          readerAddress,
          endpoint: sub.endpoint,
          p256dh: sub.keys.p256dh,
          auth: sub.keys.auth,
        })
        .onConflictDoUpdate({
          target: pushSubscriptions.endpoint,
          set: {
            readerAddress,
            p256dh: sub.keys.p256dh,
            auth: sub.keys.auth,
          },
        });
    },
    async remove(readerAddress, endpoint) {
      const where = endpoint
        ? and(
            eq(pushSubscriptions.readerAddress, readerAddress),
            eq(pushSubscriptions.endpoint, endpoint),
          )
        : eq(pushSubscriptions.readerAddress, readerAddress);
      const deleted = await db
        .delete(pushSubscriptions)
        .where(where)
        .returning({ id: pushSubscriptions.id });
      return deleted.length;
    },
  };
}

const subscribeSchema = z.object({
  endpoint: z.url(),
  keys: z.object({
    p256dh: z.string().min(1),
    auth: z.string().min(1),
  }),
});

const unsubscribeSchema = z.object({
  endpoint: z.url().optional(),
});

export function pushRoutes(store: PushStore, sessions: Sessions) {
  const app = new Hono<AuthEnv>();

  app.post("/me/push", requireAccount(sessions), async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = subscribeSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: "invalid_subscription" }, 400);
    }
    await store.upsert(c.get("account"), parsed.data);
    return c.json({ ok: true }, 201);
  });

  app.delete("/me/push", requireAccount(sessions), async (c) => {
    const raw = await c.req.json().catch(() => ({}));
    const parsed = unsubscribeSchema.safeParse(raw ?? {});
    if (!parsed.success) {
      return c.json({ error: "invalid_request" }, 400);
    }
    const removed = await store.remove(c.get("account"), parsed.data.endpoint);
    return c.json({ ok: true, removed });
  });

  return app;
}
