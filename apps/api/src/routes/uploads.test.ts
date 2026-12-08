import { Hono } from "hono";
import { beforeAll, describe, expect, it } from "vitest";
import { createSessions } from "../auth/session.ts";
import { UploadError, type UploadStatus } from "../intake/uploads.ts";
import { uploadRoutes } from "./uploads.ts";

const FACILITY = `G${"A".repeat(55)}`;
const UPLOAD = "0b6e0c1a-6f43-4b55-9d11-6c7c2f6f3a10";
const sessions = createSessions({ secret: "k".repeat(32), issuer: "t", ttlSeconds: 600 });
let token = "";
beforeAll(async () => {
  token = (await sessions.issue(FACILITY)).token;
});

const expiresAt = new Date("2026-12-09T12:00:00Z");

/** One in memory upload of 10 bytes, enough to drive every route. */
function fakeUploads() {
  const state = { offset: 0, discarded: [] as string[], received: [] as number[] };
  const status = (): UploadStatus => ({ id: UPLOAD, length: 10, offset: state.offset, expiresAt });
  const routes = uploadRoutes(
    {
      async create(_facility, length) {
        if (length > 100) throw new UploadError("too_large", "too big");
        return { id: UPLOAD, length, offset: 0, expiresAt };
      },
      status: async (_facility, id) => (id === UPLOAD ? status() : null),
      async append(_facility, id, offset, bytes) {
        if (id !== UPLOAD) throw new UploadError("not_found", "no such upload");
        if (offset !== state.offset) {
          throw new UploadError("offset_mismatch", "elsewhere", state.offset);
        }
        state.received.push(bytes.length);
        state.offset += bytes.length;
        return status();
      },
      async discard(_facility, ids) {
        state.discarded.push(...ids);
      },
    },
    sessions,
  );
  return { routes, state };
}

const tus = (init: RequestInit = {}) => ({
  ...init,
  headers: {
    authorization: `Bearer ${token}`,
    "tus-resumable": "1.0.0",
    ...(init.headers as Record<string, string>),
  },
});

describe("tus upload routes", () => {
  it("advertises the protocol without sign in", async () => {
    const { routes } = fakeUploads();
    const res = await routes.request("/uploads", { method: "OPTIONS" });
    expect(res.status).toBe(204);
    expect(res.headers.get("tus-version")).toBe("1.0.0");
    expect(res.headers.get("tus-extension")).toContain("creation");
  });

  it("needs sign in for everything else", async () => {
    const { routes } = fakeUploads();
    const res = await routes.request("/uploads", {
      method: "POST",
      headers: { "tus-resumable": "1.0.0", "upload-length": "10" },
    });
    expect(res.status).toBe(401);
  });

  it("creates an upload and says where it lives", async () => {
    const { routes } = fakeUploads();
    const res = await routes.request(
      "/uploads",
      tus({ method: "POST", headers: { "upload-length": "10" } }),
    );
    expect(res.status).toBe(201);
    expect(res.headers.get("location")).toBe(`/v1/uploads/${UPLOAD}`);
    expect(res.headers.get("upload-offset")).toBe("0");
    expect(res.headers.get("upload-expires")).toBe(expiresAt.toUTCString());
  });

  it("refuses a missing length, a big file and another protocol version", async () => {
    const { routes } = fakeUploads();
    expect((await routes.request("/uploads", tus({ method: "POST" }))).status).toBe(400);
    const big = await routes.request(
      "/uploads",
      tus({ method: "POST", headers: { "upload-length": "101" } }),
    );
    expect(big.status).toBe(413);
    const old = await routes.request(
      "/uploads",
      tus({ method: "POST", headers: { "upload-length": "10", "tus-resumable": "0.2.2" } }),
    );
    expect(old.status).toBe(412);
  });

  it("takes chunks in order and reports the offset after each", async () => {
    const { routes, state } = fakeUploads();
    const patch = (offset: number, body: Uint8Array) =>
      routes.request(
        `/uploads/${UPLOAD}`,
        tus({
          method: "PATCH",
          body,
          headers: {
            "upload-offset": String(offset),
            "content-type": "application/offset+octet-stream",
          },
        }),
      );
    const first = await patch(0, new Uint8Array(6));
    expect(first.status).toBe(204);
    expect(first.headers.get("upload-offset")).toBe("6");

    const repeat = await patch(0, new Uint8Array(6));
    expect(repeat.status).toBe(409);
    expect(repeat.headers.get("upload-offset")).toBe("6");

    expect((await patch(6, new Uint8Array(4))).headers.get("upload-offset")).toBe("10");
    expect(state.received).toEqual([6, 4]);
  });

  it("refuses chunks with the wrong content type", async () => {
    const { routes } = fakeUploads();
    const res = await routes.request(
      `/uploads/${UPLOAD}`,
      tus({
        method: "PATCH",
        body: new Uint8Array(2),
        headers: { "upload-offset": "0", "content-type": "application/json" },
      }),
    );
    expect(res.status).toBe(415);
  });

  it("answers HEAD with the offset to resume from", async () => {
    const { routes, state } = fakeUploads();
    state.offset = 7;
    const res = await routes.request(`/uploads/${UPLOAD}`, tus({ method: "HEAD" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("upload-offset")).toBe("7");
    expect(res.headers.get("upload-length")).toBe("10");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const missing = await routes.request(
      "/uploads/1b6e0c1a-6f43-4b55-9d11-6c7c2f6f3a10",
      tus({ method: "HEAD" }),
    );
    expect(missing.status).toBe(404);
  });

  it("deletes an upload", async () => {
    const { routes, state } = fakeUploads();
    const res = await routes.request(`/uploads/${UPLOAD}`, tus({ method: "DELETE" }));
    expect(res.status).toBe(204);
    expect(state.discarded).toEqual([UPLOAD]);
  });

  it("keeps tus errors when mounted under the app", async () => {
    const { routes } = fakeUploads();
    const app = new Hono().route("/v1", routes);
    app.onError((_e, c) => c.json({ error: "internal_error" }, 500));
    const res = await app.request(
      `/v1/uploads/${UPLOAD}`,
      tus({
        method: "PATCH",
        body: new Uint8Array(2),
        headers: { "upload-offset": "5", "content-type": "application/offset+octet-stream" },
      }),
    );
    expect(res.status).toBe(409);
    expect(res.headers.get("upload-offset")).toBe("0");
  });
});
