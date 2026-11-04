/** Builders for contract events, laid out the way `#[contractevent]` emits them. */
import { nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { RpcEvent } from "./rpc.ts";

export const sc = {
  sym: (s: string) => nativeToScVal(s, { type: "symbol" }),
  u64: (n: bigint) => nativeToScVal(n, { type: "u64" }),
  u32: (n: number) => nativeToScVal(n, { type: "u32" }),
  i128: (n: bigint) => nativeToScVal(n, { type: "i128" }),
  addr: (a: string) => nativeToScVal(a, { type: "address" }),
  bytes: (b: Uint8Array) => nativeToScVal(b),
  bool: (b: boolean) => xdr.ScVal.scvBool(b),
  vec: (items: xdr.ScVal[]) => xdr.ScVal.scvVec(items),
  /** A unit enum variant, as `#[contracttype]` encodes it. */
  variant: (name: string) => xdr.ScVal.scvVec([nativeToScVal(name, { type: "symbol" })]),
};

/** Encoded topic and value for an event. `data: null` means no data at all. */
export function encodeEvent(
  name: string,
  topics: xdr.ScVal[],
  data: Record<string, xdr.ScVal> | null,
): Pick<RpcEvent, "topic" | "value"> {
  const value =
    data === null
      ? xdr.ScVal.scvVoid()
      : xdr.ScVal.scvMap(
          Object.entries(data).map(([key, val]) => new xdr.ScMapEntry({ key: sc.sym(key), val })),
        );
  return {
    topic: [sc.sym(name), ...topics].map((t) => t.toXDR("base64")),
    value: value.toXDR("base64"),
  };
}

let sequence = 0;

/** A full RPC event at `ledger`, with a unique id. */
export function rpcEvent(
  contractId: string,
  ledger: number,
  encoded: Pick<RpcEvent, "topic" | "value">,
): RpcEvent {
  sequence += 1;
  return {
    type: "contract",
    ledger,
    ledgerClosedAt: new Date(Date.UTC(2026, 11, 8) + ledger * 5_000).toISOString(),
    contractId,
    id: `${String(ledger).padStart(19, "0")}-${String(sequence).padStart(10, "0")}`,
    txHash: sequence.toString(16).padStart(64, "0"),
    ...encoded,
  };
}
