import { describe, expect, it } from "vitest";
import { NETWORKS, resolveContractIds } from "./networks.ts";

describe("resolveContractIds", () => {
  it("uses the recorded testnet deployment by default", () => {
    const { registry, cases } = NETWORKS.testnet.contracts ?? {};
    expect(resolveContractIds("testnet")).toEqual({ registry, cases });
  });

  it("lets explicit ids win", () => {
    expect(resolveContractIds("testnet", { cases: "CX" })).toEqual({
      registry: NETWORKS.testnet.contracts?.registry,
      cases: "CX",
    });
    expect(resolveContractIds("local", { registry: "CR", cases: "CC" })).toEqual({
      registry: "CR",
      cases: "CC",
    });
  });

  it("treats empty values from .env as unset", () => {
    expect(resolveContractIds("testnet", { registry: "", cases: "" })).toEqual(
      resolveContractIds("testnet"),
    );
  });

  it("refuses to run without ids", () => {
    expect(() => resolveContractIds("local")).toThrow(/REGISTRY_CONTRACT_ID/);
  });

  it("records valid contract addresses", () => {
    const { registry, cases } = resolveContractIds("testnet");
    for (const id of [registry, cases]) {
      expect(id).toMatch(/^C[A-Z2-7]{55}$/);
    }
  });
});
