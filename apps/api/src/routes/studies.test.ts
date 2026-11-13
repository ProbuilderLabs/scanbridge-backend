import { beforeAll, describe, expect, it } from "vitest";
import { createSessions } from "../auth/session.ts";
import { IntakeError } from "../intake/manifest.ts";
import { type Intake, LinkError } from "../intake/service.ts";
import { studyRoutes } from "./studies.ts";

const FACILITY = `G${"A".repeat(55)}`;
const sessions = createSessions({ secret: "k".repeat(32), issuer: "t", ttlSeconds: 600 });
let token = "";
beforeAll(async () => {
  token = (await sessions.issue(FACILITY)).token;
});
const routes = (intake: Intake) => studyRoutes(intake, sessions);
const authed = (init: RequestInit = {}) => ({
  ...init,
  headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${token}` },
});

const jpeg = () => new Blob([Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2])]);

function fakeIntake(seen: { facility: string; modality: number; files: number }[]): Intake {
  return {
    async ingest(facility, modality, files) {
      seen.push({ facility, modality, files: files.length });
      if (files.length === 0) throw new IntakeError("add at least one file");
      return {
        studyId: "id-1",
        studyHash: "ab".repeat(32),
        manifest: { version: 1, modality, files: [] },
        duplicate: modality === 2,
      };
    },
    async link(_facility, studyId, caseId) {
      if (caseId === 7n)
        throw new LinkError("mismatch", "the case was opened for a different study");
      if (caseId === 8n) throw new LinkError("conflict", "case is linked to another study");
      return { studyId, caseId, linked: true };
    },
    viewable: async () => null,
    readFile: async () => null,
  };
}

function upload(fields: Record<string, string>, files: Blob[] = [jpeg()]) {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  for (const f of files) body.append("file", f, "scan.jpg");
  return new Request("http://x/studies", authed({ method: "POST", body }));
}

describe("POST /studies", () => {
  it("accepts files and returns the study hash", async () => {
    const seen: { facility: string; modality: number; files: number }[] = [];
    const res = await routes(fakeIntake(seen)).request(upload({ modality: "1" }, [jpeg(), jpeg()]));
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ studyId: "id-1", studyHash: "ab".repeat(32) });
    expect(seen).toEqual([{ facility: FACILITY, modality: 1, files: 2 }]);
  });

  it("answers 200 for a repeat upload", async () => {
    const res = await routes(fakeIntake([])).request(upload({ modality: "2" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ duplicate: true });
  });

  it("validates the form", async () => {
    const res = await routes(fakeIntake([])).request(upload({ modality: "x" }));
    expect(res.status).toBe(400);
  });

  it("turns intake refusals into 422 with the reason", async () => {
    const res = await routes(fakeIntake([])).request(upload({ modality: "1" }, []));
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "rejected", reason: "add at least one file" });
  });
});

describe("POST /studies/:id/case", () => {
  const STUDY = "0b6f5d8e-2f43-4c8a-9a51-3f7f0d1c2b9a";
  const link = (id: string, body: unknown) =>
    routes(fakeIntake([])).request(
      `http://x/studies/${id}/case`,
      authed({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );

  it("links and returns the case id as a string", async () => {
    const res = await link(STUDY, { caseId: "12" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ studyId: STUDY, caseId: "12" });
  });

  it("maps link failures to status codes", async () => {
    expect((await link(STUDY, { caseId: 7 })).status).toBe(422);
    expect((await link(STUDY, { caseId: 8 })).status).toBe(409);
  });

  it("validates the study id and body", async () => {
    expect((await link("not-a-uuid", { caseId: 1 })).status).toBe(400);
    expect((await link(STUDY, { caseId: -1 })).status).toBe(400);
    expect((await link(STUDY, {})).status).toBe(400);
  });
});

describe("study routes without sign in", () => {
  it("answer 401 and never reach intake", async () => {
    const seen: { facility: string; modality: number; files: number }[] = [];
    const app = routes(fakeIntake(seen));
    const body = new FormData();
    body.set("modality", "1");
    expect((await app.request("http://x/studies", { method: "POST", body })).status).toBe(401);
    const link = await app.request("http://x/studies/0b6f5d8e-2f43-4c8a-9a51-3f7f0d1c2b9a/case", {
      method: "POST",
      body: "{}",
    });
    expect(link.status).toBe(401);
    expect(seen).toEqual([]);
  });

  it("ignore a facility field in the form", async () => {
    const seen: { facility: string; modality: number; files: number }[] = [];
    await routes(fakeIntake(seen)).request(
      upload({ facility: `G${"B".repeat(55)}`, modality: "1" }),
    );
    expect(seen[0]?.facility).toBe(FACILITY);
  });
});
