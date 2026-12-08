import { describe, expect, it, vi } from "vitest";
import { createReconciler, type ProjectedCase, type ReconcileStore } from "./reconcile.ts";

const makeLogger = () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
});

describe("createReconciler", () => {
  it("fixes drifted status, reader, and price while leaving matching rows untouched", async () => {
    const rows: ProjectedCase[] = [
      { id: 1n, status: "Open", readerAddress: null, price: 100_000_000n },
      { id: 2n, status: "Claimed", readerAddress: "GREADER1", price: 200_000_000n },
    ];
    const updates: { id: bigint; patch: Record<string, unknown> }[] = [];
    const store: ReconcileStore = {
      listNonTerminalCases: async () => rows,
      updateCaseProjection: async (id, patch) => {
        updates.push({ id, patch });
      },
    };
    const getCase = vi.fn(async (caseId: bigint) => {
      if (caseId === 1n) {
        return { status: "Claimed", reader: "GREADER2", price: 150_000_000n };
      }
      return { status: "Claimed", reader: "GREADER1", price: 200_000_000n };
    });
    const logger = makeLogger();

    const reconciler = createReconciler({ store, chain: { getCase }, logger });
    const summary = await reconciler.reconcileOnce();

    expect(summary).toEqual({ checked: 2, fixed: 1, missing: 0, errors: 0 });
    expect(getCase).toHaveBeenCalledTimes(2);
    expect(updates).toEqual([
      {
        id: 1n,
        patch: { status: "Claimed", readerAddress: "GREADER2", price: 150_000_000n },
      },
    ]);
    expect(logger.warn).toHaveBeenCalledWith(
      {
        caseId: "1",
        diff: {
          status: { old: "Open", next: "Claimed" },
          readerAddress: { old: null, next: "GREADER2" },
          price: { old: "100000000", next: "150000000" },
        },
      },
      "reconciled drifted case projection against contract",
    );
  });

  it("never reads terminal cases (Paid, Refunded, Split) from the contract", async () => {
    const rows: ProjectedCase[] = [
      { id: 10n, status: "Paid", readerAddress: "GREADER1", price: 100n },
      { id: 11n, status: "Refunded", readerAddress: null, price: 100n },
      { id: 12n, status: "Split", readerAddress: "GREADER2", price: 100n },
      { id: 13n, status: "Disputed", readerAddress: "GREADER3", price: 100n },
    ];
    const store: ReconcileStore = {
      listNonTerminalCases: async () => rows,
      updateCaseProjection: vi.fn(async () => {}),
    };
    const getCase = vi.fn(async () => ({
      status: "Disputed",
      reader: "GREADER3",
      price: 100n,
    }));
    const logger = makeLogger();

    const reconciler = createReconciler({ store, chain: { getCase }, logger });
    const summary = await reconciler.reconcileOnce();

    expect(summary).toEqual({ checked: 1, fixed: 0, missing: 0, errors: 0 });
    expect(getCase).toHaveBeenCalledTimes(1);
    expect(getCase).toHaveBeenCalledWith(13n);
  });

  it("handles RPC errors and missing onchain cases without aborting the pass", async () => {
    const rows: ProjectedCase[] = [
      { id: 20n, status: "Open", readerAddress: null, price: 50n },
      { id: 21n, status: "Open", readerAddress: null, price: 50n },
      { id: 22n, status: "Reported", readerAddress: "GREADER1", price: 50n },
    ];
    const updateCaseProjection = vi.fn(async () => {});
    const store: ReconcileStore = {
      listNonTerminalCases: async () => rows,
      updateCaseProjection,
    };
    const getCase = vi.fn(async (id: bigint) => {
      if (id === 20n) throw new Error("rpc timeout");
      if (id === 21n) return null;
      return { status: "Paid", reader: "GREADER1", price: 50n };
    });
    const logger = makeLogger();

    const reconciler = createReconciler({ store, chain: { getCase }, logger });
    const summary = await reconciler.reconcileOnce();

    expect(summary).toEqual({ checked: 3, fixed: 1, missing: 1, errors: 1 });
    expect(updateCaseProjection).toHaveBeenCalledWith(22n, { status: "Paid" });
  });
});
