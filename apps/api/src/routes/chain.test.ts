import { type Db, schema } from "@scanbridge/db";
import { freshTestDb, TEST_DATABASE_URL } from "@scanbridge/db/testing";
import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";

const facility = Keypair.random().publicKey();
const reader = Keypair.random().publicKey();
const other = Keypair.random().publicKey();
const inMinutes = (n: number) => new Date(Date.now() + n * 60_000);

describe.skipIf(!TEST_DATABASE_URL)("chain routes", () => {
  let handle: Awaited<ReturnType<typeof freshTestDb>>;
  let db: Db;
  let app: ReturnType<typeof createApp>;

  const get = async (path: string) => {
    const res = await app.request(path);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  beforeAll(async () => {
    handle = await freshTestDb(TEST_DATABASE_URL as string);
    db = handle.db;
    app = createApp({ version: "x", logger: pino({ level: "silent" }), checks: {}, db });

    await db.insert(schema.facilities).values({
      accountAddress: facility,
      country: "NG",
      status: "Active",
      registeredAt: inMinutes(-100),
    });
    await db.insert(schema.readers).values({
      accountAddress: reader,
      status: "Active",
      available: true,
      modalities: 1,
      completed: 4,
      registeredAt: inMinutes(-100),
    });
    const base = {
      facilityAddress: facility,
      modality: 1,
      jurisdiction: "NG",
      urgency: "Routine" as const,
      price: 500_000_000n,
      openedAt: inMinutes(-60),
    };
    await db.insert(schema.cases).values([
      { ...base, id: 1n, status: "Paid", readerAddress: reader },
      { ...base, id: 2n, status: "Open", deadline: inMinutes(60) },
      { ...base, id: 3n, status: "Open", deadline: inMinutes(60), urgency: "Stat" },
      { ...base, id: 4n, status: "Open", deadline: inMinutes(60), facilityAddress: other },
    ]);
    await db.insert(schema.offers).values([
      { caseId: 2n, readerAddress: reader, until: inMinutes(-1) },
      { caseId: 3n, readerAddress: reader, until: inMinutes(10) },
    ]);
  });
  afterAll(() => handle.close());

  it("serves a case with its shortlist and string amounts", async () => {
    const { status, body } = await get("/v1/cases/3");
    expect(status).toBe(200);
    expect(body.case).toMatchObject({ id: "3", price: "500000000", urgency: "Stat" });
    expect(body.offers).toEqual([{ reader, until: expect.any(String) }]);
  });

  it("returns 404 and 400 for missing and malformed ids", async () => {
    expect((await get("/v1/cases/99")).status).toBe(404);
    expect((await get("/v1/cases/abc")).status).toBe(400);
  });

  it("lists cases newest first with filters and paging", async () => {
    const all = await get(`/v1/cases?facility=${facility}`);
    expect((all.body.cases as { id: string }[]).map((c) => c.id)).toEqual(["3", "2", "1"]);

    const open = await get(`/v1/cases?facility=${facility}&status=Open`);
    expect((open.body.cases as { id: string }[]).map((c) => c.id)).toEqual(["3", "2"]);

    const page1 = await get("/v1/cases?limit=2");
    expect(page1.body.next).toBe("3");
    const page2 = await get("/v1/cases?limit=2&before=3");
    expect((page2.body.cases as { id: string }[]).map((c) => c.id)).toEqual(["2", "1"]);

    const closed = await get(`/v1/cases?facility=${facility}&status=Paid,Refunded,Split`);
    expect((closed.body.cases as { id: string }[]).map((c) => c.id)).toEqual(["1"]);

    const byReader = await get(`/v1/cases?reader=${reader}`);
    expect((byReader.body.cases as { id: string }[]).map((c) => c.id)).toEqual(["1"]);
  });

  it("rejects bad list filters", async () => {
    expect((await get("/v1/cases?status=Lost")).status).toBe(400);
    expect((await get("/v1/cases?status=Open,Lost")).status).toBe(400);
    expect((await get("/v1/cases?status=")).status).toBe(400);
    expect((await get("/v1/cases?facility=nope")).status).toBe(400);
    expect((await get("/v1/cases?limit=500")).status).toBe(400);
  });

  it("serves the reader's live offers only", async () => {
    const { body } = await get(`/v1/readers/${reader}/offers`);
    expect(body.offers).toEqual([
      expect.objectContaining({ caseId: "3", urgency: "Stat", price: "500000000" }),
    ]);
  });

  it("serves readers and facilities", async () => {
    expect((await get(`/v1/readers/${reader}`)).body.reader).toMatchObject({ completed: 4 });
    expect((await get(`/v1/facilities/${facility}`)).body.facility).toMatchObject({
      country: "NG",
      status: "Active",
    });
    expect((await get(`/v1/readers/${other}`)).status).toBe(404);
    expect((await get("/v1/facilities/xyz")).status).toBe(400);
  });

  it("summarizes a facility's cases and what is still in escrow", async () => {
    const { status, body } = await get(`/v1/facilities/${facility}/summary`);
    expect(status).toBe(200);
    expect(body).toEqual({
      counts: { Open: 2, Claimed: 0, Reported: 0, Disputed: 0, Paid: 1, Refunded: 0, Split: 0 },
      held: "1000000000",
    });

    const empty = await get(`/v1/facilities/${reader}/summary`);
    expect(empty.body).toMatchObject({ held: "0", counts: expect.objectContaining({ Open: 0 }) });
    expect((await get("/v1/facilities/xyz/summary")).status).toBe(400);
  });

  it("serves network stats from settled cases and active readers", async () => {
    await db
      .update(schema.cases)
      .set({ readerAmount: 450_000_000n, settledAt: inMinutes(-30) })
      .where(eq(schema.cases.id, 1n));
    const { status, body } = await get("/v1/stats");
    expect(status).toBe(200);
    expect(body).toEqual({
      casesRead: 1,
      paidToReaders: "450000000",
      medianTurnaroundSeconds: 1800,
      verifiedReaders: 1,
    });
  });

  it("reports a reader's earnings by month, in escrow and per payout", async () => {
    const earner = Keypair.random().publicKey();
    const now = new Date();
    const thisMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
    const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15));
    const ym = (d: Date) => d.toISOString().slice(0, 7);
    const base = {
      facilityAddress: other,
      modality: 1,
      jurisdiction: "NG",
      urgency: "Routine" as const,
      price: 100_000_000n,
      openedAt: lastMonth,
      readerAddress: earner,
    };
    await db.insert(schema.cases).values([
      {
        ...base,
        id: 20n,
        status: "Paid",
        readerAmount: 90_000_000n,
        settledAt: lastMonth,
        settledTx: "aa",
      },
      {
        ...base,
        id: 21n,
        status: "Paid",
        price: 200_000_000n,
        readerAmount: 180_000_000n,
        settledAt: new Date(thisMonth + 1_000),
        settledTx: "bb",
      },
      {
        ...base,
        id: 22n,
        status: "Split",
        readerAmount: 40_000_000n,
        settledAt: new Date(thisMonth + 2_000),
        settledTx: "cc",
      },
      { ...base, id: 23n, status: "Refunded", facilityRefund: 100_000_000n, settledAt: lastMonth },
      { ...base, id: 24n, status: "Reported" },
      { ...base, id: 25n, status: "Claimed", price: 300_000_000n },
      {
        ...base,
        id: 26n,
        status: "Paid",
        readerAddress: reader,
        readerAmount: 90_000_000n,
        settledAt: lastMonth,
      },
    ]);

    const { status, body } = await get(`/v1/readers/${earner}/earnings`);
    expect(status).toBe(200);
    expect(body.paid).toEqual({ total: "310000000", cases: 3 });
    expect(body.months).toEqual([
      { month: ym(lastMonth), total: "90000000", cases: 1 },
      { month: ym(new Date(thisMonth)), total: "220000000", cases: 2 },
    ]);
    expect(body.inProgress).toEqual({
      Claimed: { count: 1, gross: "300000000" },
      Reported: { count: 1, gross: "100000000" },
      Disputed: { count: 0, gross: "0" },
    });
    expect((body.payouts as { caseId: string }[]).map((p) => p.caseId)).toEqual(["22", "21", "20"]);
    expect((body.payouts as unknown[])[0]).toEqual({
      caseId: "22",
      modality: 1,
      urgency: "Routine",
      status: "Split",
      price: "100000000",
      readerAmount: "40000000",
      settledAt: new Date(thisMonth + 2_000).toISOString(),
      settledTx: "cc",
    });

    const page = await get(`/v1/readers/${earner}/earnings?limit=2`);
    expect((page.body.payouts as { caseId: string }[]).map((p) => p.caseId)).toEqual(["22", "21"]);
    const next = await get(`/v1/readers/${earner}/earnings?limit=2&before=21`);
    expect((next.body.payouts as { caseId: string }[]).map((p) => p.caseId)).toEqual(["20"]);
  });

  it("serves empty earnings and rejects bad earnings queries", async () => {
    const { body } = await get(`/v1/readers/${Keypair.random().publicKey()}/earnings`);
    expect(body).toMatchObject({ paid: { total: "0", cases: 0 }, months: [], payouts: [] });
    expect((await get("/v1/readers/xyz/earnings")).status).toBe(400);
    expect((await get(`/v1/readers/${reader}/earnings?limit=500`)).status).toBe(400);
  });
});
