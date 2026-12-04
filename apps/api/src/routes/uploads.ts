/**
 * Resumable uploads over the tus 1.0.0 protocol (core, creation, termination
 * and expiration), so a dropped hospital connection resumes from the last
 * chunk. One upload is one deidentified file; `POST /v1/studies` then turns
 * finished uploads into a study.
 */
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { type AuthEnv, requireAccount, type Sessions } from "../auth/session.ts";
import { LIMITS } from "../intake/manifest.ts";
import { UPLOAD_LIMITS, UploadError, type UploadStatus, type Uploads } from "../intake/uploads.ts";

export const TUS_VERSION = "1.0.0";
const TUS_HEADERS = { "Tus-Resumable": TUS_VERSION };
const STATUS: Record<UploadError["reason"], 403 | 404 | 409 | 413 | 422 | 429> = {
  forbidden: 403,
  not_found: 404,
  offset_mismatch: 409,
  too_large: 413,
  incomplete: 422,
  too_many: 429,
};

const id = z.uuid();
const byteCount = z
  .string()
  .regex(/^\d{1,15}$/)
  .transform(Number);

const progress = (u: UploadStatus) => ({
  ...TUS_HEADERS,
  "Upload-Offset": String(u.offset),
  "Upload-Length": String(u.length),
  "Upload-Expires": u.expiresAt.toUTCString(),
  "Cache-Control": "no-store",
});

export function uploadRoutes(
  uploads: Pick<Uploads, "create" | "status" | "append" | "discard">,
  sessions: Sessions,
) {
  const app = new Hono<AuthEnv>();

  app.options("/uploads", (c) =>
    c.body(null, 204, {
      ...TUS_HEADERS,
      "Tus-Version": TUS_VERSION,
      "Tus-Extension": "creation,termination,expiration",
      "Tus-Max-Size": String(LIMITS.maxFileBytes),
    }),
  );

  app.use("/uploads", requireAccount(sessions));
  app.use("/uploads/*", requireAccount(sessions));

  const requireTus: MiddlewareHandler = async (c, next) => {
    if (c.req.method === "GET" || c.req.method === "HEAD") return next();
    if (c.req.header("Tus-Resumable") !== TUS_VERSION) {
      return c.json({ error: "unsupported_version", version: TUS_VERSION }, 412, {
        "Tus-Version": TUS_VERSION,
      });
    }
    await next();
  };
  app.use("/uploads", requireTus);
  app.use("/uploads/*", requireTus);

  app.onError((error, c) => {
    if (error instanceof UploadError) {
      const headers: Record<string, string> = { ...TUS_HEADERS };
      if (error.offset !== undefined) headers["Upload-Offset"] = String(error.offset);
      return c.json({ error: error.reason, reason: error.message }, STATUS[error.reason], headers);
    }
    throw error;
  });

  app.post("/uploads", async (c) => {
    const length = byteCount.safeParse(c.req.header("Upload-Length") ?? "");
    if (!length.success) {
      return c.json({ error: "invalid_request", issues: ["Upload-Length is required"] }, 400);
    }
    const created = await uploads.create(c.get("account"), length.data);
    return c.json({ uploadId: created.id }, 201, {
      ...progress(created),
      Location: `/v1/uploads/${created.id}`,
    });
  });

  /** Answers HEAD as well: where the upload stands, to resume from. */
  app.get("/uploads/:id", async (c) => {
    const uploadId = id.safeParse(c.req.param("id"));
    if (!uploadId.success) return c.json({ error: "invalid_request" }, 400);
    const status = await uploads.status(c.get("account"), uploadId.data);
    if (!status) return c.json({ error: "not_found" }, 404, { ...TUS_HEADERS });
    return c.json({ offset: status.offset, length: status.length }, 200, progress(status));
  });

  app.patch(
    "/uploads/:id",
    bodyLimit({
      maxSize: UPLOAD_LIMITS.maxChunkBytes,
      onError: (c) =>
        c.json({ error: "too_large", limit: UPLOAD_LIMITS.maxChunkBytes }, 413, {
          ...TUS_HEADERS,
        }),
    }),
    async (c) => {
      const uploadId = id.safeParse(c.req.param("id"));
      const offset = byteCount.safeParse(c.req.header("Upload-Offset") ?? "");
      if (!uploadId.success || !offset.success) {
        return c.json({ error: "invalid_request", issues: ["Upload-Offset is required"] }, 400);
      }
      if (c.req.header("Content-Type") !== "application/offset+octet-stream") {
        return c.json({ error: "unsupported_media_type" }, 415, { ...TUS_HEADERS });
      }
      const chunk = new Uint8Array(await c.req.arrayBuffer());
      const status = await uploads.append(c.get("account"), uploadId.data, offset.data, chunk);
      return c.body(null, 204, progress(status));
    },
  );

  app.delete("/uploads/:id", async (c) => {
    const uploadId = id.safeParse(c.req.param("id"));
    if (!uploadId.success) return c.json({ error: "invalid_request" }, 400);
    await uploads.discard(c.get("account"), [uploadId.data]);
    return c.body(null, 204, { ...TUS_HEADERS });
  });

  return app;
}
