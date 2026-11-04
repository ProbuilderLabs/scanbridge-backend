import { describe, expect, it } from "vitest";
import { createRpcClient, RpcError } from "./rpc.ts";

function fakeFetch(reply: unknown, status = 200) {
  const calls: unknown[] = [];
  const impl = (async (_url: string, init?: RequestInit) => {
    calls.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(reply), { status });
  }) as typeof fetch;
  return { impl, calls };
}

describe("rpc client", () => {
  it("starts from a ledger when there is no cursor", async () => {
    const { impl, calls } = fakeFetch({ result: { events: [], latestLedger: 10 } });
    const rpc = createRpcClient("http://rpc", impl);
    await rpc.getEvents({ startLedger: 5, contractIds: ["CA"] });
    expect(calls[0]).toMatchObject({
      method: "getEvents",
      params: {
        startLedger: 5,
        filters: [{ type: "contract", contractIds: ["CA"] }],
        pagination: { limit: 100 },
      },
    });
  });

  it("never sends startLedger together with a cursor", async () => {
    const { impl, calls } = fakeFetch({ result: { events: [], latestLedger: 10 } });
    const rpc = createRpcClient("http://rpc", impl);
    await rpc.getEvents({ cursor: "abc", contractIds: ["CA"], limit: 10 });
    const params = (calls[0] as { params: Record<string, unknown> }).params;
    expect(params).not.toHaveProperty("startLedger");
    expect(params.pagination).toEqual({ cursor: "abc", limit: 10 });
  });

  it("reads the retained ledger range from getHealth", async () => {
    const { impl, calls } = fakeFetch({
      result: { status: "healthy", latestLedger: 90, oldestLedger: 10, ledgerRetentionWindow: 80 },
    });
    const rpc = createRpcClient("http://rpc", impl);
    expect(await rpc.getHealth()).toMatchObject({ oldestLedger: 10, latestLedger: 90 });
    expect(calls[0]).toMatchObject({ method: "getHealth" });
  });

  it("raises RPC errors with their code", async () => {
    const { impl } = fakeFetch({ error: { code: -32600, message: "bad request" } });
    const rpc = createRpcClient("http://rpc", impl);
    await expect(rpc.getLatestLedger()).rejects.toMatchObject({
      name: "RpcError",
      code: -32600,
    });
  });

  it("raises on HTTP failures", async () => {
    const { impl } = fakeFetch({}, 502);
    const rpc = createRpcClient("http://rpc", impl);
    await expect(rpc.getLatestLedger()).rejects.toBeInstanceOf(RpcError);
  });
});
