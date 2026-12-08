import { describe, expect, it, vi } from "vitest";
import { createSessions } from "../auth/session.ts";
import { type PushStore, pushRoutes } from "./push.ts";

const READER = `G${"R".repeat(55)}`;
const sessions = createSessions({ secret: "k".repeat(32), issuer: "t", ttlSeconds: 600 });

const SAMPLE_SUB = {
  endpoint: "https://push.example.test/sub/abc123",
  keys: {
    p256dh:
      "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
    auth: "tBHItJI5svbpez7KI4CCXg",
  },
};

function makeStore(): PushStore {
  return {
    upsert: vi.fn(async () => {}),
    remove: vi.fn(async () => 1),
  };
}

describe("POST / DELETE /me/push", () => {
  it("requires sign in", async () => {
    const store = makeStore();
    const app = pushRoutes(store, sessions);
    expect((await app.request("/me/push", { method: "POST" })).status).toBe(401);
    expect((await app.request("/me/push", { method: "DELETE" })).status).toBe(401);
  });

  it("stores a valid push subscription for the signed-in reader", async () => {
    const store = makeStore();
    const app = pushRoutes(store, sessions);
    const { token } = await sessions.issue(READER);
    const res = await app.request("/me/push", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(SAMPLE_SUB),
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ ok: true });
    expect(store.upsert).toHaveBeenCalledWith(READER, SAMPLE_SUB);
  });

  it("rejects malformed push subscription payloads", async () => {
    const store = makeStore();
    const app = pushRoutes(store, sessions);
    const { token } = await sessions.issue(READER);
    const res = await app.request("/me/push", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ endpoint: "not-a-url", keys: { p256dh: "", auth: "" } }),
    });
    expect(res.status).toBe(400);
    expect(store.upsert).not.toHaveBeenCalled();
  });

  it("removes a reader's push subscription by endpoint", async () => {
    const store = makeStore();
    const app = pushRoutes(store, sessions);
    const { token } = await sessions.issue(READER);
    const res = await app.request("/me/push", {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ endpoint: SAMPLE_SUB.endpoint }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, removed: 1 });
    expect(store.remove).toHaveBeenCalledWith(READER, SAMPLE_SUB.endpoint);
  });
});
