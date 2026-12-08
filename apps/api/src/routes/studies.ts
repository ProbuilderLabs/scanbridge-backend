/**
 * Upload of deidentified studies. The browser strips DICOM tags and burned in
 * text before sending (plan section 7.3); this route checks what arrives,
 * seals it and returns the hash the facility puts onchain.
 *
 * Every route needs sign in. Uploads and linking take the facility from the
 * session, never from a field the client sends. Reading a study back is for
 * the owning facility and the reader holding its case.
 */
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { type AuthEnv, requireAccount, type Sessions } from "../auth/session.ts";
import { cleanBrief, type FileKind, IntakeError, LIMITS } from "../intake/manifest.ts";
import { type Intake, LinkError, type LinkFailure, StudyPurgedError } from "../intake/service.ts";
import { UploadError, type Uploads } from "../intake/uploads.ts";

const form = z.object({
  modality: z.coerce.number().int().positive(),
  region: z.string().optional(),
  question: z.string().optional(),
});

/** A study made from finished resumable uploads, one per file, in order. */
const fromUploads = z.object({
  modality: z.number().int().positive(),
  region: z.string().optional(),
  question: z.string().optional(),
  uploads: z.array(z.uuid()).min(1).max(LIMITS.maxFiles),
});

const linkBody = z.object({
  caseId: z
    .union([z.string().regex(/^\d{1,19}$/), z.number().int().nonnegative()])
    .transform((v) => BigInt(v)),
});

const LINK_STATUS: Record<LinkFailure, 404 | 409 | 422> = {
  study_not_found: 404,
  case_not_found: 404,
  conflict: 409,
  mismatch: 422,
};

const MIME: Record<FileKind, string> = {
  dicom: "application/dicom",
  jpeg: "image/jpeg",
  png: "image/png",
  pdf: "application/pdf",
};

const caseIdParam = z
  .string()
  .regex(/^\d{1,19}$/)
  .transform((s) => BigInt(s));

type ViewableStudy = NonNullable<Awaited<ReturnType<Intake["viewable"]>>>;

const studyJson = (study: ViewableStudy) => ({
  studyId: study.studyId,
  role: study.role,
  caseId: study.caseId?.toString() ?? null,
  studyHash: study.studyHash,
  manifest: study.manifest,
  brief: study.brief,
});

/** Whole request cap; per file limits are checked by the manifest. */
export const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;

export function studyRoutes(
  intake: Pick<Intake, "ingest" | "link" | "viewable" | "viewableByCase" | "readFile">,
  sessions: Sessions,
  uploads?: Pick<Uploads, "take" | "discard">,
) {
  const app = new Hono<AuthEnv>();
  app.use("/studies/*", requireAccount(sessions));
  app.use("/studies", requireAccount(sessions));

  app.post(
    "/studies",
    bodyLimit({
      maxSize: MAX_UPLOAD_BYTES,
      onError: (c) => c.json({ error: "too_large", limit: MAX_UPLOAD_BYTES }, 413),
    }),
    async (c) => {
      const account = c.get("account");
      let modality: number;
      let region: string | undefined;
      let question: string | undefined;
      let files: Uint8Array[];
      let uploadIds: string[] = [];

      if (c.req.header("Content-Type")?.startsWith("application/json")) {
        const body = fromUploads.safeParse(await c.req.json().catch(() => null));
        if (!uploads || !body.success) {
          return c.json(
            {
              error: "invalid_request",
              issues: body.success
                ? ["resumable uploads are not enabled"]
                : body.error.issues.map((i) => i.message),
            },
            400,
          );
        }
        ({ modality, region, question } = body.data);
        uploadIds = body.data.uploads;
        try {
          files = await uploads.take(account, uploadIds);
        } catch (error) {
          if (error instanceof UploadError) {
            return c.json({ error: "rejected", reason: error.message }, 422);
          }
          throw error;
        }
      } else {
        const body = await c.req.parseBody({ all: true });
        const fields = form.safeParse(body);
        if (!fields.success) {
          return c.json(
            { error: "invalid_request", issues: fields.error.issues.map((i) => i.message) },
            400,
          );
        }
        ({ modality, region, question } = fields.data);
        const raw = body.file;
        const list = (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]).filter(
          (f): f is File => f instanceof File,
        );
        if (list.length > LIMITS.maxFiles) {
          return c.json({ error: "rejected", reason: `at most ${LIMITS.maxFiles} files` }, 422);
        }
        files = await Promise.all(list.map(async (f) => new Uint8Array(await f.arrayBuffer())));
      }

      try {
        const brief = cleanBrief(region, question);
        const result = await intake.ingest(account, modality, files, brief);
        // The files now live sealed in the study; the staged chunks can go.
        if (uploads && uploadIds.length > 0) await uploads.discard(account, uploadIds);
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

  app.get("/studies/:id", async (c) => {
    const id = z.uuid().safeParse(c.req.param("id"));
    if (!id.success) return c.json({ error: "invalid_request" }, 400);
    try {
      const study = await intake.viewable(c.get("account"), id.data);
      if (!study) return c.json({ error: "not_found" }, 404);
      c.header("Cache-Control", "no-store");
      return c.json(studyJson(study));
    } catch (error) {
      if (error instanceof StudyPurgedError) {
        return c.json(
          {
            error: "study_purged",
            message:
              "This study's files have been purged under the data retention policy. Study hashes remain recorded.",
            purgedAt: error.purgedAt.toISOString(),
          },
          410,
        );
      }
      throw error;
    }
  });

  /** The study behind a case, for the reader's workstation and the facility's case page. */
  app.get("/cases/:id/study", requireAccount(sessions), async (c) => {
    const id = caseIdParam.safeParse(c.req.param("id"));
    if (!id.success) return c.json({ error: "invalid_request" }, 400);
    try {
      const study = await intake.viewableByCase(c.get("account"), id.data);
      if (!study) return c.json({ error: "not_found" }, 404);
      c.header("Cache-Control", "no-store");
      return c.json(studyJson(study));
    } catch (error) {
      if (error instanceof StudyPurgedError) {
        return c.json(
          {
            error: "study_purged",
            message:
              "This study's files have been purged under the data retention policy. Study hashes remain recorded.",
            purgedAt: error.purgedAt.toISOString(),
          },
          410,
        );
      }
      throw error;
    }
  });

  app.get("/studies/:id/files/:index", async (c) => {
    const id = z.uuid().safeParse(c.req.param("id"));
    const index = z.coerce.number().int().min(0).safeParse(c.req.param("index"));
    if (!id.success || !index.success) return c.json({ error: "invalid_request" }, 400);
    let study: ViewableStudy | null;
    try {
      study = await intake.viewable(c.get("account"), id.data);
    } catch (error) {
      if (error instanceof StudyPurgedError) {
        return c.json(
          {
            error: "study_purged",
            message:
              "This study's files have been purged under the data retention policy. Study hashes remain recorded.",
            purgedAt: error.purgedAt.toISOString(),
          },
          410,
        );
      }
      throw error;
    }
    const entry = study?.manifest.files.find((f) => f.index === index.data);
    if (!study || !entry) return c.json({ error: "not_found" }, 404);
    const bytes = await intake.readFile(study.studyId, entry.index);
    if (!bytes) return c.json({ error: "not_found" }, 404);
    return c.body(new Uint8Array(bytes), 200, {
      "Content-Type": MIME[entry.kind],
      "Content-Disposition": "inline",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
  });

  /** Called by the facility's app once `open_case` has landed. */
  app.post("/studies/:id/case", async (c) => {
    const id = z.uuid().safeParse(c.req.param("id"));
    const body = linkBody.safeParse(await c.req.json().catch(() => null));
    if (!id.success || !body.success) {
      return c.json({ error: "invalid_request", issues: ["need a study id and a caseId"] }, 400);
    }
    try {
      const result = await intake.link(c.get("account"), id.data, body.data.caseId);
      return c.json({ studyId: result.studyId, caseId: result.caseId.toString() }, 200);
    } catch (error) {
      if (error instanceof LinkError) {
        return c.json({ error: error.reason, reason: error.message }, LINK_STATUS[error.reason]);
      }
      throw error;
    }
  });

  return app;
}
