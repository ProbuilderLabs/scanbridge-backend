/**
 * Upload of deidentified studies. The browser strips DICOM tags and burned in
 * text before sending (plan section 7.3); this route checks what arrives,
 * seals it and returns the hash the facility puts onchain.
 *
 * Reading studies back is not exposed until sign in exists, so that only the
 * reader holding the case can fetch it.
 */
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { IntakeError, LIMITS } from "../intake/manifest.ts";
import type { Intake } from "../intake/service.ts";

const form = z.object({
  facility: z.string().regex(/^[GC][A-Z2-7]{55}$/, "facility must be a Stellar address"),
  modality: z.coerce.number().int().positive(),
});

/** Whole request cap; per file limits are checked by the manifest. */
export const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;

export function studyRoutes(intake: Intake) {
  const app = new Hono();

  app.post(
    "/studies",
    bodyLimit({
      maxSize: MAX_UPLOAD_BYTES,
      onError: (c) => c.json({ error: "too_large", limit: MAX_UPLOAD_BYTES }, 413),
    }),
    async (c) => {
      const body = await c.req.parseBody({ all: true });
      const fields = form.safeParse(body);
      if (!fields.success) {
        return c.json(
          { error: "invalid_request", issues: fields.error.issues.map((i) => i.message) },
          400,
        );
      }
      const raw = body.file;
      const list = (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]).filter(
        (f): f is File => f instanceof File,
      );
      if (list.length > LIMITS.maxFiles) {
        return c.json({ error: "rejected", reason: `at most ${LIMITS.maxFiles} files` }, 422);
      }
      const files = await Promise.all(list.map(async (f) => new Uint8Array(await f.arrayBuffer())));

      try {
        const result = await intake.ingest(fields.data.facility, fields.data.modality, files);
        return c.json(
          {
            studyId: result.studyId,
            studyHash: result.studyHash,
            files: result.manifest.files.length,
            duplicate: result.duplicate,
          },
          result.duplicate ? 200 : 201,
        );
      } catch (error) {
        if (error instanceof IntakeError) {
          return c.json({ error: "rejected", reason: error.message }, 422);
        }
        throw error;
      }
    },
  );

  return app;
}
