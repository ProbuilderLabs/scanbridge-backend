/**
 * Typed wrappers for the contract functions the backend calls. Argument order
 * and types follow docs/CONTRACTS.md in scanbridge-contracts.
 */
import { nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { InvokeResult, Invoker } from "./invoker.ts";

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
