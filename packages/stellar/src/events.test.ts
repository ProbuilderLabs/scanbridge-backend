import { Keypair, nativeToScVal, StrKey, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { decodeEvent, EventDecodeError, eventName } from "./events.ts";

const FACILITY = Keypair.random().publicKey();
const READER = Keypair.random().publicKey();
const ARBITER = Keypair.random().publicKey();
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 7));
const HASH = new Uint8Array(32).fill(0xab);

const sym = (s: string) => nativeToScVal(s, { type: "symbol" });
const u64 = (n: bigint) => nativeToScVal(n, { type: "u64" });
const u32 = (n: number) => nativeToScVal(n, { type: "u32" });
const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
const addr = (a: string) => nativeToScVal(a, { type: "address" });
const variant = (name: string) => xdr.ScVal.scvVec([sym(name)]);

/** Builds an RPC event the way `#[contractevent]` lays it out. */
function rpcEvent(name: string, topics: xdr.ScVal[], data: Record<string, xdr.ScVal> | null) {
  const value =
    data === null
      ? xdr.ScVal.scvVoid()
      : xdr.ScVal.scvMap(
          Object.entries(data).map(([key, val]) => new xdr.ScMapEntry({ key: sym(key), val })),
        );
  return {
    topic: [sym(name), ...topics].map((t) => t.toXDR("base64")),
    value: value.toXDR("base64"),
  };
}

describe("decodeEvent: cases", () => {
  it("decodes case_opened", () => {
    const event = rpcEvent("case_opened", [u64(7n), addr(FACILITY)], {
      claim_by: u64(86_400n),
      jurisdiction: sym("NG"),
      modality: u32(1),
      price: i128(500_000_000n),
      urgency: variant("Stat"),
    });
    expect(decodeEvent(event)).toEqual({
      type: "case_opened",
      caseId: 7n,
      facility: FACILITY,
      modality: 1,
      jurisdiction: "NG",
      urgency: "Stat",
      price: 500_000_000n,
      claimBy: 86_400n,
    });
  });

  it("decodes offers with a list of readers", () => {
    const event = rpcEvent("case_offered", [u64(1n)], {
      readers: xdr.ScVal.scvVec([addr(READER), addr(ARBITER)]),
      until: u64(3_600n),
    });
    expect(decodeEvent(event)).toEqual({
      type: "case_offered",
      caseId: 1n,
      readers: [READER, ARBITER],
      until: 3_600n,
    });
  });

  it("decodes report hashes as hex", () => {
    const event = rpcEvent("report_submitted", [u64(2n), addr(READER)], {
      report_hash: nativeToScVal(HASH),
      review_until: u64(99n),
    });
    expect(decodeEvent(event)).toMatchObject({
      type: "report_submitted",
      reportHash: "ab".repeat(32),
      reviewUntil: 99n,
    });
  });

  it("decodes dispute rulings", () => {
    const event = rpcEvent("dispute_resolved", [u64(3n), addr(ARBITER)], {
      facility_refund: i128(20n),
      fee: i128(3n),
      reader_amount: i128(27n),
      reader_share_bps: u32(6_000),
    });
    expect(decodeEvent(event)).toEqual({
      type: "dispute_resolved",
      caseId: 3n,
      arbiter: ARBITER,
      readerShareBps: 6_000,
      readerAmount: 27n,
      facilityRefund: 20n,
      fee: 3n,
    });
  });

  it("accepts contract addresses", () => {
    const event = rpcEvent("case_paid", [u64(4n), addr(CONTRACT)], {
      fee: i128(1n),
      reader_amount: i128(9n),
    });
    expect(decodeEvent(event)).toMatchObject({ reader: CONTRACT });
  });
});

describe("decodeEvent: registry", () => {
  it("decodes events with no data fields", () => {
    expect(decodeEvent(rpcEvent("reader_registered", [addr(READER)], {}))).toEqual({
      type: "reader_registered",
      reader: READER,
    });
    expect(decodeEvent(rpcEvent("reader_key_rotated", [addr(READER)], null))).toEqual({
      type: "reader_key_rotated",
      reader: READER,
    });
  });

  it("decodes verification and outcomes", () => {
    const verified = rpcEvent("reader_verified", [addr(READER)], {
      license_expiry: u64(2_000_000_000n),
      modalities: u32(3),
      verifier: addr(ARBITER),
    });
    expect(decodeEvent(verified)).toEqual({
      type: "reader_verified",
      reader: READER,
      verifier: ARBITER,
      modalities: 3,
      licenseExpiry: 2_000_000_000n,
    });
    const outcome = rpcEvent("outcome_recorded", [addr(READER)], {
      outcome: variant("ClaimExpired"),
    });
    expect(decodeEvent(outcome)).toEqual({
      type: "outcome_recorded",
      reader: READER,
      outcome: "ClaimExpired",
    });
  });

  it("decodes availability flags", () => {
    const event = rpcEvent("reader_availability_changed", [addr(READER)], {
      available: xdr.ScVal.scvBool(false),
    });
    expect(decodeEvent(event)).toMatchObject({ available: false });
  });
});

describe("decodeEvent: other events", () => {
  it("ignores events it does not model", () => {
    const event = rpcEvent("role_granted", [sym("cases"), addr(CONTRACT)], {});
    expect(eventName(event)).toBe("role_granted");
    expect(decodeEvent(event)).toBeNull();
  });

  it("rejects known events with the wrong shape", () => {
    const wrongType = rpcEvent("case_cancelled", [u32(1)], { refund: i128(1n) });
    expect(() => decodeEvent(wrongType)).toThrow(EventDecodeError);
    const missing = rpcEvent("case_cancelled", [u64(1n)], {});
    expect(() => decodeEvent(missing)).toThrow(/missing refund/);
    const extraTopic = rpcEvent("case_cancelled", [u64(1n), u64(2n)], { refund: i128(1n) });
    expect(() => decodeEvent(extraTopic)).toThrow(/topics/);
  });
});
