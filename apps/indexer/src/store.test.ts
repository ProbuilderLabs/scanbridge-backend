import { type Db, schema } from "@scanbridge/db";
import { freshTestDb, TEST_DATABASE_URL } from "@scanbridge/db/testing";
import { encodeEvent, rpcEvent, sc } from "@scanbridge/stellar/testing";
import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createStore } from "./store.ts";

const REGISTRY = "CREGISTRY";
const CASES = "CCASES";
const facility = Keypair.random().publicKey();
const reader = Keypair.random().publicKey();
const verifier = Keypair.random().publicKey();

describe.skipIf(!TEST_DATABASE_URL)("indexer store", () => {
  let handle: Awaited<ReturnType<typeof freshTestDb>>;
  let db: Db;
  let store: ReturnType<typeof createStore>;

  beforeAll(async () => {
    handle = await freshTestDb(TEST_DATABASE_URL as string);
    db = handle.db;
    store = createStore(db);
  });

  beforeEach(async () => {
    await db.delete(schema.chainEvents);
    await db.delete(schema.indexerCursors);
    await db.delete(schema.cases);
    await db.delete(schema.offers);
    await db.delete(schema.readers);
    await db.delete(schema.facilities);
  });
  afterAll(() => handle.close());

  /** One case from registration to payout, as the contracts would emit it. */
  function happyPath() {
    return [
      rpcEvent(
        REGISTRY,
        100,
        encodeEvent("facility_registered", [sc.addr(facility)], { country: sc.sym("NG") }),
      ),
      rpcEvent(
        REGISTRY,
        101,
        encodeEvent("facility_verified", [sc.addr(facility)], { verifier: sc.addr(verifier) }),
      ),
      rpcEvent(REGISTRY, 102, encodeEvent("reader_registered", [sc.addr(reader)], {})),
      rpcEvent(
        REGISTRY,
        103,
        encodeEvent("reader_verified", [sc.addr(reader)], {
          license_expiry: sc.u64(2_000_000_000n),
          modalities: sc.u32(3),
          verifier: sc.addr(verifier),
        }),
      ),
      rpcEvent(
        CASES,
        104,
        encodeEvent("case_opened", [sc.u64(1n), sc.addr(facility)], {
          claim_by: sc.u64(1_900_000_000n),
          jurisdiction: sc.sym("NG"),
          modality: sc.u32(1),
          price: sc.i128(500_000_000n),
          urgency: sc.variant("Routine"),
        }),
      ),
      rpcEvent(
        CASES,
        105,
        encodeEvent("case_offered", [sc.u64(1n)], {
          readers: sc.vec([sc.addr(reader)]),
          until: sc.u64(1_890_000_000n),
        }),
      ),
      rpcEvent(
        CASES,
        106,
        encodeEvent("case_claimed", [sc.u64(1n), sc.addr(reader)], {
          report_by: sc.u64(1_950_000_000n),
        }),
      ),
      rpcEvent(
        CASES,
        107,
        encodeEvent("case_paid", [sc.u64(1n), sc.addr(reader)], {
          fee: sc.i128(50_000_000n),
          reader_amount: sc.i128(450_000_000n),
        }),
      ),
      rpcEvent(
        REGISTRY,
        107,
        encodeEvent("outcome_recorded", [sc.addr(reader)], {
          outcome: sc.variant("Completed"),
        }),
      ),
    ];
  }

  it("builds projections and moves the cursor", async () => {
    const page = happyPath();
    const result = await store.ingest("main", page, { cursor: "c1", ledger: 107 });
    expect(result).toEqual({ stored: 9, projected: 9, failed: [] });

    const [f] = await db.select().from(schema.facilities);
    expect(f).toMatchObject({ accountAddress: facility, country: "NG", status: "Active" });

    const [r] = await db.select().from(schema.readers);
    expect(r).toMatchObject({
      status: "Active",
      modalities: 3,
      completed: 1,
      verifiedBy: verifier,
    });

    const [c] = await db.select().from(schema.cases).where(eq(schema.cases.id, 1n));
    expect(c).toMatchObject({
      status: "Paid",
      readerAddress: reader,
      price: 500_000_000n,
      readerAmount: 450_000_000n,
      fee: 50_000_000n,
      deadline: null,
    });
    expect(c?.settledAt).toBeInstanceOf(Date);
    const payout = page.find((e) => e.contractId === CASES && e.ledger === 107);
    expect(c?.settledTx).toBe(payout?.txHash);
    expect(await db.select().from(schema.offers)).toEqual([]);
    expect(await store.getCursor("main")).toEqual({ cursor: "c1", ledger: 107 });
  });

  it("can ingest the same page twice without double counting", async () => {
    const page = happyPath();
    await store.ingest("main", page, { cursor: "c1", ledger: 107 });
    const again = await store.ingest("main", page, { cursor: "c1", ledger: 107 });
    expect(again).toEqual({ stored: 0, projected: 0, failed: [] });
    const [r] = await db.select().from(schema.readers);
    expect(r?.completed).toBe(1);
  });

  it("keeps shortlists until the case is claimed", async () => {
    const page = happyPath().slice(0, 6);
    await store.ingest("main", page, { cursor: "c0", ledger: 105 });
    const rows = await db.select().from(schema.offers);
    expect(rows).toMatchObject([{ caseId: 1n, readerAddress: reader }]);
  });

  it("stores unknown and broken events raw without projecting them", async () => {
    const roleGranted = rpcEvent(
      REGISTRY,
      200,
      encodeEvent("role_granted", [sc.sym("cases"), sc.addr(verifier)], {}),
    );
    const broken = rpcEvent(CASES, 201, encodeEvent("case_cancelled", [sc.u32(1)], {}));
    const result = await store.ingest("main", [roleGranted, broken], { cursor: "c2", ledger: 201 });
    expect(result.stored).toBe(2);
    expect(result.projected).toBe(0);
    expect(result.failed).toHaveLength(1);
    const stored = await db.select().from(schema.chainEvents);
    expect(stored.map((e) => e.name).sort()).toEqual(["case_cancelled", "role_granted"]);
  });

  it("rolls back the whole page when a write fails", async () => {
    const page = happyPath();
    // An invalid cursor ledger fails the last write of the transaction.
    await expect(
      store.ingest("main", page, { cursor: "c1", ledger: Number.NaN }),
    ).rejects.toThrow();
    expect(await db.select().from(schema.chainEvents)).toEqual([]);
    expect(await db.select().from(schema.cases)).toEqual([]);
  });
});
