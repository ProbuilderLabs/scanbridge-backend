import { type Db, schema } from "@scanbridge/db";
import { freshTestDb, TEST_DATABASE_URL } from "@scanbridge/db/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { findOverdueCases, recordAgentAction } from "./queries.ts";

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
  });
  afterAll(() => handle.close());

  async function insertCase(
    id: bigint,
    status: (typeof schema.caseStatus.enumValues)[number],
    deadline: Date | null,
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
});
