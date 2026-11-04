import type { GetEventsRequest, GetEventsResult, RpcEvent } from "@scanbridge/stellar";
import { describe, expect, it } from "vitest";
import { createIndexer } from "./indexer.ts";
import type { Cursor, IngestResult } from "./store.ts";

const ids = { registry: "CREG", cases: "CCAS" };
const silent = { info() {}, warn() {}, error() {} };

function event(id: string, ledger: number): RpcEvent {
  return {
    type: "contract",
    id,
    ledger,
    ledgerClosedAt: "2026-12-08T00:00:00Z",
    contractId: "CCAS",
    txHash: "00",
    topic: [],
    value: "",
  };
}

function memoryStore(initial?: Cursor) {
  const cursors = new Map<string, Cursor>();
  const pages: { events: readonly RpcEvent[]; next: Cursor }[] = [];
  return {
    pages,
    cursors,
    seed(stream: string) {
      if (initial) cursors.set(stream, initial);
    },
    async getCursor(stream: string) {
      return cursors.get(stream) ?? null;
    },
    async ingest(stream: string, events: readonly RpcEvent[], next: Cursor): Promise<IngestResult> {
      pages.push({ events, next });
      cursors.set(stream, next);
      return { stored: events.length, projected: events.length, failed: [] };
    },
  };
}

function fakeRpc(pages: GetEventsResult[], health = { oldestLedger: 1, latestLedger: 500 }) {
  const requests: GetEventsRequest[] = [];
  return {
    requests,
    async getHealth() {
      return { status: "healthy", ledgerRetentionWindow: 0, ...health };
    },
    async getEvents(req: GetEventsRequest) {
      requests.push(req);
      const page = pages.shift();
      if (!page) throw new Error("no more pages");
      return page;
    },
  };
}

describe("indexer", () => {
  it("starts from the configured ledger and saves the cursor", async () => {
    const rpc = fakeRpc([{ events: [event("a", 120)], latestLedger: 130, cursor: "k1" }]);
    const store = memoryStore();
    const indexer = createIndexer({
      rpc,
      store,
      contractIds: ids,
      startLedger: 100,
      logger: silent,
    });

    const result = await indexer.tick();

    expect(rpc.requests[0]).toEqual({
      startLedger: 100,
      contractIds: ["CREG", "CCAS"],
      limit: 100,
    });
    expect(result).toEqual({ stored: 1, projected: 1, failed: 0, ledger: 130 });
    expect(store.cursors.get(indexer.stream)).toEqual({ cursor: "k1", ledger: 130 });
  });

  it("resumes from the saved cursor", async () => {
    const rpc = fakeRpc([{ events: [], latestLedger: 140, cursor: "k2" }]);
    const store = memoryStore({ cursor: "k1", ledger: 130 });
    const indexer = createIndexer({
      rpc,
      store,
      contractIds: ids,
      startLedger: 100,
      logger: silent,
    });
    store.seed(indexer.stream);

    const result = await indexer.tick();

    expect(rpc.requests[0]).toEqual({ cursor: "k1", contractIds: ["CREG", "CCAS"], limit: 100 });
    expect(result.ledger).toBe(140);
    expect(store.cursors.get(indexer.stream)).toEqual({ cursor: "k2", ledger: 140 });
  });

  it("drains full pages until a short one", async () => {
    const rpc = fakeRpc([
      { events: [event("a", 1), event("b", 2)], latestLedger: 50, cursor: "p1" },
      { events: [event("c", 3), event("d", 4)], latestLedger: 50, cursor: "p2" },
      { events: [event("e", 5)], latestLedger: 50, cursor: "p3" },
    ]);
    const store = memoryStore();
    const indexer = createIndexer({
      rpc,
      store,
      contractIds: ids,
      startLedger: 1,
      pageSize: 2,
      logger: silent,
    });

    const result = await indexer.tick();

    expect(result.stored).toBe(5);
    expect(store.pages.map((p) => p.next.cursor)).toEqual(["p1", "p2", "p3"]);
    expect(rpc.requests.slice(1)).toEqual([
      { cursor: "p1", contractIds: ["CREG", "CCAS"], limit: 2 },
      { cursor: "p2", contractIds: ["CREG", "CCAS"], limit: 2 },
    ]);
  });

  it("clamps a start ledger older than RPC retention and says so", async () => {
    const errors: unknown[] = [];
    const rpc = fakeRpc([{ events: [], latestLedger: 900, cursor: "k" }], {
      oldestLedger: 400,
      latestLedger: 900,
    });
    const indexer = createIndexer({
      rpc,
      store: memoryStore(),
      contractIds: ids,
      startLedger: 100,
      logger: { ...silent, error: (obj: unknown) => errors.push(obj) },
    });
    await indexer.tick();
    expect(rpc.requests[0]).toMatchObject({ startLedger: 400 });
    expect(errors).toHaveLength(1);
  });

  it("starts at the chain tip when no start ledger is configured", async () => {
    const rpc = fakeRpc([{ events: [], latestLedger: 500, cursor: "k" }]);
    const indexer = createIndexer({ rpc, store: memoryStore(), contractIds: ids, logger: silent });
    await indexer.tick();
    expect(rpc.requests[0]).toMatchObject({ startLedger: 500 });
  });

  it("uses a separate stream per pair of contract ids", () => {
    const a = createIndexer({
      rpc: fakeRpc([]),
      store: memoryStore(),
      contractIds: ids,
      logger: silent,
    });
    const b = createIndexer({
      rpc: fakeRpc([]),
      store: memoryStore(),
      contractIds: { registry: "CNEW", cases: "CCAS" },
      logger: silent,
    });
    expect(a.stream).not.toBe(b.stream);
  });
});
