import { describe, expect, it } from "vitest";
import { IntakeError } from "../intake/manifest.ts";
import type { Intake } from "../intake/service.ts";
import { studyRoutes } from "./studies.ts";

const FACILITY = `G${"A".repeat(55)}`;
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
    link: async () => ({ studyId: "id-1", caseId: 1n, linked: true }),
    readFile: async () => null,
  };
}

function upload(fields: Record<string, string>, files: Blob[] = [jpeg()]) {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  for (const f of files) body.append("file", f, "scan.jpg");
  return new Request("http://x/studies", { method: "POST", body });
}

describe("POST /studies", () => {
  it("accepts files and returns the study hash", async () => {
    const seen: { facility: string; modality: number; files: number }[] = [];
    const res = await studyRoutes(fakeIntake(seen)).request(
      upload({ facility: FACILITY, modality: "1" }, [jpeg(), jpeg()]),
    );
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ studyId: "id-1", studyHash: "ab".repeat(32) });
    expect(seen).toEqual([{ facility: FACILITY, modality: 1, files: 2 }]);
  });

  it("answers 200 for a repeat upload", async () => {
    const res = await studyRoutes(fakeIntake([])).request(
      upload({ facility: FACILITY, modality: "2" }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ duplicate: true });
  });

  it("validates the form", async () => {
    const res = await studyRoutes(fakeIntake([])).request(upload({ facility: "x", modality: "1" }));
    expect(res.status).toBe(400);
  });

  it("turns intake refusals into 422 with the reason", async () => {
    const res = await studyRoutes(fakeIntake([])).request(
      upload({ facility: FACILITY, modality: "1" }, []),
    );
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "rejected", reason: "add at least one file" });
  });
});
