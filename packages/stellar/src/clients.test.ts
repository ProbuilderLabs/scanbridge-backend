import { Keypair, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { casesClient, caseViews, registryClient } from "./clients.ts";

function recorder(readResult: unknown = true) {
  const calls: { kind: string; contractId: string; method: string; args: xdr.ScVal[] }[] = [];
  return {
    calls,
    invoker: {
      async invoke(contractId: string, method: string, args: xdr.ScVal[] = []) {
        calls.push({ kind: "invoke", contractId, method, args });
        return { hash: "h", ledger: 1, returnValue: null };
      },
      async read(contractId: string, method: string, args: xdr.ScVal[] = []) {
        calls.push({ kind: "read", contractId, method, args });
        return readResult;
      },
    },
  };
}

const native = (args: xdr.ScVal[]) => args.map((a) => scValToNative(a));

describe("casesClient", () => {
  it("encodes deadline calls with a u64 case id", async () => {
    const { calls, invoker } = recorder();
    const cases = casesClient(invoker, "CCASES");
    await cases.expireOpen(1n);
    await cases.expireClaim(2n);
    await cases.finalize(3n);
    expect(calls.map((c) => [c.method, c.args[0]?.type, native(c.args)])).toEqual([
      ["expire_open", "scvU64", [1n]],
      ["expire_claim", "scvU64", [2n]],
      ["finalize", "scvU64", [3n]],
    ]);
    expect(calls.every((c) => c.kind === "invoke" && c.contractId === "CCASES")).toBe(true);
  });

  it("encodes offers with readers as addresses and the end in seconds", async () => {
    const { calls, invoker } = recorder();
    const router = Keypair.random().publicKey();
    const readers = [Keypair.random().publicKey(), Keypair.random().publicKey()];
    await casesClient(invoker, "CCASES").offer(
      router,
      7n,
      readers,
      new Date("2026-12-08T12:15:00.900Z"),
    );
    const [call] = calls;
    expect(call?.method).toBe("offer");
    expect(call?.args.map((a) => a.type)).toEqual(["scvAddress", "scvU64", "scvVec", "scvU64"]);
    expect(native(call?.args ?? [])).toEqual([router, 7n, readers, 1_796_732_100n]);
  });
});

describe("registryClient", () => {
  it("reads eligibility with typed arguments", async () => {
    const { calls, invoker } = recorder(true);
    const reader = Keypair.random().publicKey();
    expect(await registryClient(invoker, "CREG").isEligible(reader, 1, "NG")).toBe(true);
    expect(calls[0]).toMatchObject({ kind: "read", method: "is_eligible" });
    expect(calls[0]?.args.map((a) => a.type)).toEqual(["scvAddress", "scvU32", "scvSymbol"]);
  });

  it("treats anything but true as not eligible", async () => {
    const { invoker } = recorder(null);
    const reader = Keypair.random().publicKey();
    expect(await registryClient(invoker, "CREG").isEligible(reader, 1, "NG")).toBe(false);
  });
});

describe("caseViews", () => {
  it("maps get_case into plain fields", async () => {
    const facility = Keypair.random().publicKey();
    const { calls, invoker } = recorder({
      facility,
      modality: 1,
      study_hash: Buffer.alloc(32, 0xab),
      status: ["Open"],
      price: 50_000_000n,
      claim_window: 3600n,
      report_window: 7200n,
    });
    expect(await caseViews(invoker, "CCASES").getCase(4n)).toEqual({
      facility,
      modality: 1,
      studyHash: "ab".repeat(32),
      status: "Open",
      price: 50_000_000n,
      claimWindow: 3600,
      reportWindow: 7200,
    });
    expect(calls[0]).toMatchObject({ kind: "read", method: "get_case" });
    expect(calls[0]?.args[0]?.type).toBe("scvU64");
  });

  it("returns null for a missing case", async () => {
    const { invoker } = recorder(null);
    expect(await caseViews(invoker, "CCASES").getCase(99n)).toBeNull();
  });
});
