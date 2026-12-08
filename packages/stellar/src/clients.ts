/**
 * Typed wrappers for the contract functions the backend calls. Argument order
 * and types follow docs/CONTRACTS.md in scanbridge-contracts.
 */
import { nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { InvokeResult, Invoker, Reader } from "./invoker.ts";

const addr = (a: string) => nativeToScVal(a, { type: "address" });
const u64 = (n: bigint) => nativeToScVal(n, { type: "u64" });
const u32 = (n: number) => nativeToScVal(n, { type: "u32" });
const sym = (s: string) => nativeToScVal(s, { type: "symbol" });
/** Contract time is unix seconds. */
const seconds = (d: Date) => u64(BigInt(Math.floor(d.getTime() / 1000)));
const bytes32 = (hex: string) => {
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error("expected 32 bytes of hex");
  return nativeToScVal(Buffer.from(hex, "hex"));
};
/** Unit enum variants come back as a one element array, e.g. ["Open"]. */
const variant = (v: unknown) => (Array.isArray(v) ? String(v[0]) : String(v));

type Calls = Pick<Invoker, "invoke" | "read">;

export function casesClient(invoker: Calls, contractId: string) {
  const call = (method: string, args: xdr.ScVal[]): Promise<InvokeResult> =>
    invoker.invoke(contractId, method, args);
  return {
    expireOpen: (caseId: bigint) => call("expire_open", [u64(caseId)]),
    expireClaim: (caseId: bigint) => call("expire_claim", [u64(caseId)]),
    finalize: (caseId: bigint) => call("finalize", [u64(caseId)]),
    offer: (router: string, caseId: bigint, readers: readonly string[], until: Date) =>
      call("offer", [
        addr(router),
        u64(caseId),
        xdr.ScVal.scvVec(readers.map(addr)),
        seconds(until),
      ]),
  };
}

export function registryClient(invoker: Calls, contractId: string) {
  return {
    async isEligible(reader: string, modality: number, jurisdiction: string): Promise<boolean> {
      const result = await invoker.read(contractId, "is_eligible", [
        addr(reader),
        u32(modality),
        sym(jurisdiction),
      ]);
      return result === true;
    },
    verifyFacility: (verifier: string, facility: string) =>
      invoker.invoke(contractId, "verify_facility", [addr(verifier), addr(facility)]),
    verifyReader: (verifier: string, reader: string, approval: ReaderApproval) =>
      invoker.invoke(contractId, "verify_reader", [
        addr(verifier),
        addr(reader),
        u32(approval.modalities),
        xdr.ScVal.scvVec(approval.jurisdictions.map(sym)),
        seconds(approval.licenseExpiry),
        bytes32(approval.credentialHash),
      ]),
  };
}

export interface ReaderApproval {
  /** Bit flags, see `Modality` in @scanbridge/shared. */
  modalities: number;
  jurisdictions: readonly string[];
  licenseExpiry: Date;
  /** Hex, 32 bytes. */
  credentialHash: string;
}

/** A registry record as the API needs it, from `get_facility` or `get_reader`. */
export interface OnchainRecord {
  /** Hex, 32 bytes. */
  profileHash: string;
  status: string;
  registeredAt: Date;
  /** Facilities only. */
  country?: string;
}

/** Views on the registry contract that need no key. */
export function registryViews(reader: Pick<Reader, "read">, contractId: string) {
  const record = async (method: string, account: string) => {
    const raw = (await reader.read(contractId, method, [addr(account)])) as Record<
      string,
      unknown
    > | null;
    if (!raw) return null;
    const result: OnchainRecord = {
      profileHash: Buffer.from(raw.profile_hash as Uint8Array).toString("hex"),
      status: variant(raw.status),
      registeredAt: new Date(Number(raw.registered_at) * 1000),
    };
    if (raw.country !== undefined) result.country = String(raw.country);
    return result;
  };
  return {
    getFacility: (facility: string) => record("get_facility", facility),
    getReader: (reader: string) => record("get_reader", reader),
  };
}

/** The parts of an onchain case the API checks, from `get_case`. */
export interface OnchainCase {
  facility: string;
  reader?: string | null;
  modality: number;
  /** Hex, matching `studies.study_hash`. */
  studyHash: string;
  status: string;
  price: bigint;
  /** Seconds readers have to claim. */
  claimWindow: number;
  /** Seconds a reader has to report once they claim. */
  reportWindow: number;
}

/** Views on the cases contract that need no key. */
export function caseViews(reader: Pick<Reader, "read">, contractId: string) {
  return {
    async getCase(caseId: bigint): Promise<OnchainCase | null> {
      const raw = (await reader.read(contractId, "get_case", [u64(caseId)])) as Record<
        string,
        unknown
      > | null;
      if (!raw) return null;
      const status = variant(raw.status);
      return {
        facility: String(raw.facility),
        ...(raw.reader !== undefined ? { reader: raw.reader ? String(raw.reader) : null } : {}),
        modality: Number(raw.modality),
        studyHash: Buffer.from(raw.study_hash as Uint8Array).toString("hex"),
        status,
        price: BigInt(raw.price as bigint),
        claimWindow: Number(raw.claim_window),
        reportWindow: Number(raw.report_window),
      };
    },
  };
}
