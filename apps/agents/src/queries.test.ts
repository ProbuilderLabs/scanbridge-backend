import { type Db, schema } from "@scanbridge/db";
import { freshTestDb, TEST_DATABASE_URL } from "@scanbridge/db/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  findCandidates,
  findCasesToRoute,
  findOverdueCases,
  hasDecision,
  previouslyOffered,
  recordAgentAction,
} from "./queries.ts";

const now = new Date("2026-12-08T12:00:00Z");
const minutes = (n: number) => new Date(now.getTime() + n * 60_000);

describe.skipIf(!TEST_DATABASE_URL)("agent queries", () => {
  let handle: Awaited<ReturnType<typeof freshTestDb>>;
  let db: Db;

  beforeAll(async () => {
    handle = await freshTestDb(TEST_DATABASE_URL as string);
    db = handle.db;
  });
  beforeEach(async () => {
    await db.delete(schema.cases);
    await db.delete(schema.offers);
    await db.delete(schema.readers);
    await db.delete(schema.agentActions);
  });
  afterAll(() => handle.close());

  async function insertCase(
    id: bigint,
    status: (typeof schema.caseStatus.enumValues)[number],
    deadline: Date | null,
    extra: Partial<typeof schema.cases.$inferInsert> = {},
  ) {
    await db.insert(schema.cases).values({
      id,
      facilityAddress: "GF",
      modality: 1,
      jurisdiction: "NG",
      urgency: "Routine",
      price: 1n,
      status,
      deadline,
      openedAt: minutes(-600),
      ...extra,
    });
  }

  async function insertReader(
    address: string,
    extra: Partial<typeof schema.readers.$inferInsert> = {},
  ) {
    await db.insert(schema.readers).values({
      accountAddress: address,
      status: "Active",
      available: true,
      modalities: 3,
      licenseExpiry: minutes(60 * 24 * 365),
      registeredAt: minutes(-1000),
      ...extra,
    });
  }

  it("finds overdue open, claimed and reported cases, oldest first", async () => {
    await insertCase(1n, "Open", minutes(-5));
    await insertCase(2n, "Claimed", minutes(-30));
    await insertCase(3n, "Reported", minutes(-1));
    await insertCase(4n, "Open", minutes(10));
    await insertCase(5n, "Disputed", null);
    await insertCase(6n, "Paid", null);

    const due = await findOverdueCases(db, now);
    expect(due.map((c) => c.id)).toEqual([2n, 1n, 3n]);
    expect(due[0]).toEqual({ id: 2n, status: "Claimed", deadline: minutes(-30) });
  });

  it("records agent actions with their transaction", async () => {
    await recordAgentAction(db, {
      agent: "keeper",
      caseId: 9n,
      input: { status: "Open" },
      decision: "expire_open",
      reason: "claim deadline passed",
      txHash: "abc",
    });
    const [row] = await db.select().from(schema.agentActions);
    expect(row).toMatchObject({
      agent: "keeper",
      caseId: 9n,
      decision: "expire_open",
      txHash: "abc",
    });
  });

  it("respects the batch limit", async () => {
    for (let i = 1n; i <= 5n; i++) await insertCase(i, "Open", minutes(-Number(i)));
    expect(await findOverdueCases(db, now, 2)).toHaveLength(2);
  });

  it("routes open cases without a live shortlist, STAT first", async () => {
    await insertCase(1n, "Open", minutes(60), { openedAt: minutes(-30) });
    await insertCase(2n, "Open", minutes(60), { urgency: "Stat", openedAt: minutes(-5) });
    await insertCase(3n, "Open", minutes(60));
    await insertCase(4n, "Open", minutes(-1));
    await insertCase(5n, "Claimed", minutes(60));
    await insertCase(6n, "Open", minutes(60));
    await db.insert(schema.offers).values([
      { caseId: 3n, readerAddress: "GX", until: minutes(10) },
      { caseId: 6n, readerAddress: "GX", until: minutes(-1) },
    ]);

    const due = await findCasesToRoute(db, now);
    expect(due.map((c) => c.id)).toEqual([2n, 6n, 1n]);
  });

  it("finds candidates with their current load", async () => {
    await insertReader("GOK", { timezone: "Africa/Lagos" });
    await insertReader("GBUSY");
    await insertReader("GAWAY", { available: false });
    await insertReader("GPENDING", { status: "Pending" });
    await insertReader("GEXPIRED", { licenseExpiry: minutes(-1) });
    await insertReader("GECGONLY", { modalities: 2 });
    await insertReader("GF");
    await insertReader("GTRIED");
    await insertCase(10n, "Claimed", minutes(60), { readerAddress: "GBUSY" });
    await insertCase(11n, "Claimed", minutes(60), { readerAddress: "GBUSY" });

    const found = await findCandidates(db, { facilityAddress: "GF", modality: 1 }, now, ["GTRIED"]);
    expect(found.map((c) => c.address).sort()).toEqual(["GBUSY", "GOK"]);
    expect(found.find((c) => c.address === "GBUSY")?.activeCases).toBe(2);
    expect(found.find((c) => c.address === "GOK")).toMatchObject({
      activeCases: 0,
      timezone: "Africa/Lagos",
      completed: 0,
    });
  });

  it("remembers who was offered a case", async () => {
    const offer = (readers: string[]) =>
      recordAgentAction(db, {
        agent: "router",
        caseId: 7n,
        input: { readers },
        decision: "offer",
        reason: "",
      });
    await offer(["GA", "GB"]);
    await offer(["GB", "GC"]);
    await recordAgentAction(db, {
      agent: "router",
      caseId: 8n,
      input: { readers: ["GZ"] },
      decision: "offer",
      reason: "",
    });
    expect((await previouslyOffered(db, 7n)).sort()).toEqual(["GA", "GB", "GC"]);
    expect(await hasDecision(db, "router", 7n, "offer")).toBe(true);
    expect(await hasDecision(db, "router", 7n, "exhausted")).toBe(false);
    expect(await hasDecision(db, "keeper", 7n, "offer")).toBe(false);
  });
});
