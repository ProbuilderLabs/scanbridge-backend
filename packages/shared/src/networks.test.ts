import { describe, expect, it } from "vitest";
import { NETWORKS, resolveContractIds } from "./networks.ts";

describe("resolveContractIds", () => {
  it("uses the recorded testnet deployment by default", () => {
    expect(resolveContractIds("testnet")).toEqual(NETWORKS.testnet.contracts);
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
      NETWORKS.testnet.contracts,
    );
  });

  it("refuses to run without ids", () => {
    expect(() => resolveContractIds("local")).toThrow(/REGISTRY_CONTRACT_ID/);
  });

  it("records valid contract addresses", () => {
    for (const id of Object.values(NETWORKS.testnet.contracts ?? {})) {
      expect(id).toMatch(/^C[A-Z2-7]{55}$/);
    }
  });
});
