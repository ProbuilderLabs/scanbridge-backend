/**
 * Decodes ScanBridge contract events from RPC into typed records.
 *
 * Layout (pinned by the event tests in scanbridge-contracts): the first topic
 * is the event name as a symbol, the next topics are the fields marked
 * `#[topic]` in order, and the data is a map of the remaining fields.
 */
import type { Urgency } from "@scanbridge/shared";
import { scValToNative, xdr } from "@stellar/stellar-sdk";
import type { RpcEvent } from "./rpc.ts";

type ScVal = xdr.ScVal;

export type Outcome = "Completed" | "ClaimExpired" | "DisputeLost" | "DisputeWon";

export type CaseEvent =
  | {
      type: "case_opened";
      caseId: bigint;
      facility: string;
      modality: number;
      jurisdiction: string;
      urgency: Urgency;
      price: bigint;
      claimBy: bigint;
    }
  | { type: "case_offered"; caseId: bigint; readers: string[]; until: bigint }
  | { type: "case_claimed"; caseId: bigint; reader: string; reportBy: bigint }
  | {
      type: "report_submitted";
      caseId: bigint;
      reader: string;
      reportHash: string;
      reviewUntil: bigint;
    }
  | { type: "case_paid"; caseId: bigint; reader: string; readerAmount: bigint; fee: bigint }
  | { type: "case_cancelled"; caseId: bigint; refund: bigint }
  | { type: "case_expired"; caseId: bigint; refund: bigint }
  | { type: "claim_lapsed"; caseId: bigint; reader: string; claimBy: bigint }
  | { type: "case_disputed"; caseId: bigint; reasonHash: string }
  | {
      type: "dispute_resolved";
      caseId: bigint;
      arbiter: string;
      readerShareBps: number;
      readerAmount: bigint;
      facilityRefund: bigint;
      fee: bigint;
    };

export type RegistryEvent =
  | { type: "reader_registered"; reader: string }
  | { type: "reader_key_rotated"; reader: string }
  | { type: "reader_availability_changed"; reader: string; available: boolean }
  | {
      type: "reader_verified";
      reader: string;
      verifier: string;
      modalities: number;
      licenseExpiry: bigint;
    }
  | { type: "reader_suspended"; reader: string; by: string; reason: string }
  | { type: "facility_registered"; facility: string; country: string }
  | { type: "facility_verified"; facility: string; verifier: string }
  | { type: "facility_suspended"; facility: string; by: string; reason: string }
  | { type: "outcome_recorded"; reader: string; outcome: Outcome };

export type ScanBridgeEvent = CaseEvent | RegistryEvent;

type Kind = "u64" | "i128" | "u32" | "address" | "symbol" | "hash" | "bool" | "addresses" | "enum";

interface Spec {
  /** Fields carried as topics after the name, in order. */
  topics: readonly string[];
  /** Fields carried in the data map. */
  data: readonly string[];
}

const KIND: Record<string, Kind> = {
  case_id: "u64",
  facility: "address",
  reader: "address",
  verifier: "address",
  arbiter: "address",
  by: "address",
  readers: "addresses",
  modality: "u32",
  modalities: "u32",
  reader_share_bps: "u32",
  jurisdiction: "symbol",
  country: "symbol",
  reason: "symbol",
  urgency: "enum",
  outcome: "enum",
  price: "i128",
  refund: "i128",
  reader_amount: "i128",
  facility_refund: "i128",
  fee: "i128",
  claim_by: "u64",
  report_by: "u64",
  review_until: "u64",
  until: "u64",
  license_expiry: "u64",
  report_hash: "hash",
  reason_hash: "hash",
  available: "bool",
};

const SPECS: Record<ScanBridgeEvent["type"], Spec> = {
  case_opened: {
    topics: ["case_id", "facility"],
    data: ["modality", "jurisdiction", "urgency", "price", "claim_by"],
  },
  case_offered: { topics: ["case_id"], data: ["readers", "until"] },
  case_claimed: { topics: ["case_id", "reader"], data: ["report_by"] },
  report_submitted: { topics: ["case_id", "reader"], data: ["report_hash", "review_until"] },
  case_paid: { topics: ["case_id", "reader"], data: ["reader_amount", "fee"] },
  case_cancelled: { topics: ["case_id"], data: ["refund"] },
  case_expired: { topics: ["case_id"], data: ["refund"] },
  claim_lapsed: { topics: ["case_id", "reader"], data: ["claim_by"] },
  case_disputed: { topics: ["case_id"], data: ["reason_hash"] },
  dispute_resolved: {
    topics: ["case_id", "arbiter"],
    data: ["reader_share_bps", "reader_amount", "facility_refund", "fee"],
  },
  reader_registered: { topics: ["reader"], data: [] },
  reader_key_rotated: { topics: ["reader"], data: [] },
  reader_availability_changed: { topics: ["reader"], data: ["available"] },
  reader_verified: { topics: ["reader"], data: ["verifier", "modalities", "license_expiry"] },
  reader_suspended: { topics: ["reader"], data: ["by", "reason"] },
  facility_registered: { topics: ["facility"], data: ["country"] },
  facility_verified: { topics: ["facility"], data: ["verifier"] },
  facility_suspended: { topics: ["facility"], data: ["by", "reason"] },
  outcome_recorded: { topics: ["reader"], data: ["outcome"] },
};

const SC_TYPE: Record<Kind, string> = {
  u64: "scvU64",
  i128: "scvI128",
  u32: "scvU32",
  address: "scvAddress",
  symbol: "scvSymbol",
  hash: "scvBytes",
  bool: "scvBool",
  addresses: "scvVec",
  enum: "scvVec",
};

export class EventDecodeError extends Error {
  override name = "EventDecodeError";
}

function camel(field: string): string {
  return field.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
}

function convert(field: string, value: ScVal): unknown {
  const kind = KIND[field];
  if (!kind) throw new EventDecodeError(`no kind for field ${field}`);
  if (value.type !== SC_TYPE[kind]) {
    throw new EventDecodeError(`${field}: expected ${SC_TYPE[kind]}, got ${value.type}`);
  }
  const native = scValToNative(value);
  switch (kind) {
    case "hash":
      return Buffer.from(native as Uint8Array).toString("hex");
    case "enum": {
      const [variant] = native as unknown[];
      if (typeof variant !== "string") throw new EventDecodeError(`${field}: bad enum`);
      return variant;
    }
    case "addresses":
      return (native as unknown[]).map(String);
    default:
      return native;
  }
}

function decodeScVal(b64: string): ScVal {
  return xdr.ScVal.fromXDR(b64, "base64") as ScVal;
}

/** The event name (first topic), or null when it is not a symbol. */
export function eventName(event: Pick<RpcEvent, "topic">): string | null {
  const first = event.topic[0];
  if (!first) return null;
  const value = decodeScVal(first);
  return value.type === "scvSymbol" ? String(scValToNative(value)) : null;
}

/**
 * Decodes a ScanBridge event. Returns null for events this module does not
 * model (for example OpenZeppelin role and pause events), and throws when a
 * known event has an unexpected shape.
 */
export function decodeEvent(event: Pick<RpcEvent, "topic" | "value">): ScanBridgeEvent | null {
  const name = eventName(event);
  if (!name || !(name in SPECS)) return null;
  const spec = SPECS[name as ScanBridgeEvent["type"]];

  const topics = event.topic.slice(1);
  if (topics.length !== spec.topics.length) {
    throw new EventDecodeError(`${name}: expected ${spec.topics.length} topics`);
  }
  const out: Record<string, unknown> = { type: name };
  spec.topics.forEach((field, i) => {
    out[camel(field)] = convert(field, decodeScVal(topics[i] as string));
  });

  const data = decodeScVal(event.value);
  const entries = new Map<string, ScVal>();
  if (data.type === "scvMap") {
    for (const entry of data.map ?? []) {
      entries.set(String(scValToNative(entry.key)), entry.val);
    }
  } else if (data.type !== "scvVoid") {
    throw new EventDecodeError(`${name}: expected a map, got ${data.type}`);
  }
  for (const field of spec.data) {
    const value = entries.get(field);
    if (!value) throw new EventDecodeError(`${name}: missing ${field}`);
    out[camel(field)] = convert(field, value);
  }
  return out as ScanBridgeEvent;
}
