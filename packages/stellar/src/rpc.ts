/** Minimal Stellar RPC client for the two methods the indexer needs. */

export interface RpcEvent {
  type: string;
  ledger: number;
  ledgerClosedAt: string;
  contractId: string;
  id: string;
  txHash: string;
  /** Base64 XDR ScVal topics. */
  topic: string[];
  /** Base64 XDR ScVal. */
  value: string;
}

export interface GetEventsResult {
  events: RpcEvent[];
  latestLedger: number;
  oldestLedger?: number;
  cursor?: string;
}

export type GetEventsRequest =
  | { startLedger: number; contractIds: string[]; limit?: number }
  | { cursor: string; contractIds: string[]; limit?: number };

export class RpcError extends Error {
  override name = "RpcError";
  readonly code: number | undefined;

  constructor(message: string, code?: number) {
    super(message);
    this.code = code;
  }
}

export function createRpcClient(url: string, fetchImpl: typeof fetch = fetch) {
  let nextId = 1;

  async function call<T>(method: string, params?: unknown): Promise<T> {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
    });
    if (!response.ok) throw new RpcError(`${method}: HTTP ${response.status}`);
    const body = (await response.json()) as {
      result?: T;
      error?: { code: number; message: string };
    };
    if (body.error) throw new RpcError(`${method}: ${body.error.message}`, body.error.code);
    if (body.result === undefined) throw new RpcError(`${method}: empty result`);
    return body.result;
  }

  return {
    getLatestLedger: () => call<{ sequence: number; protocolVersion: number }>("getLatestLedger"),

    /** Includes the ledger range the RPC still holds events for. */
    getHealth: () =>
      call<{
        status: string;
        latestLedger: number;
        oldestLedger: number;
        ledgerRetentionWindow: number;
      }>("getHealth"),

    getEvents(req: GetEventsRequest): Promise<GetEventsResult> {
      const filters = [{ type: "contract", contractIds: req.contractIds }];
      const limit = req.limit ?? 100;
      // The RPC rejects startLedger together with a cursor.
      const params =
        "cursor" in req
          ? { filters, pagination: { cursor: req.cursor, limit } }
          : { startLedger: req.startLedger, filters, pagination: { limit } };
      return call<GetEventsResult>("getEvents", params);
    },
  };
}

export type RpcClient = ReturnType<typeof createRpcClient>;
