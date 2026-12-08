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
  };
}

/** The parts of an onchain case the API checks, from `get_case`. */
export interface OnchainCase {
  facility: string;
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
      // Unit enum variants come back as a one element array, e.g. ["Open"].
      const status = Array.isArray(raw.status) ? String(raw.status[0]) : String(raw.status);
      return {
        facility: String(raw.facility),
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
