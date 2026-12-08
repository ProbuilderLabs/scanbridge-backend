import { Keypair, nativeToScVal } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { caseViews } from "./clients.ts";
import {
  ContractCallError,
  createInvoker,
  createReader,
  parseContractErrorCode,
} from "./invoker.ts";

describe("parseContractErrorCode", () => {
  it("reads the code from host errors", () => {
    expect(parseContractErrorCode("HostError: Error(Contract, #8)\n\nEvent log...")).toBe(8);
    expect(parseContractErrorCode("Error(Contract, #14)")).toBe(14);
  });

  it("returns null for other failures", () => {
    expect(parseContractErrorCode("Error(Auth, InvalidAction)")).toBeNull();
    expect(parseContractErrorCode("timeout")).toBeNull();
  });
});

describe("ContractCallError", () => {
  it("keeps the method and code", () => {
    const error = new ContractCallError("finalize", "Error(Contract, #8)", 8);
    expect(error.message).toBe("finalize: Error(Contract, #8)");
    expect(error).toMatchObject({ method: "finalize", code: 8, name: "ContractCallError" });
  });
});

// Talks to the real testnet contracts; read only, so it needs no funded key.
describe.skipIf(!process.env.STELLAR_TESTNET_TESTS)("invoker on testnet", () => {
  const REGISTRY = "CBGYJ4IZRCXSBH37LJGBG5SCCXYIUEZ2DSOG3YYSZNLOZIGSSEB5VXSW";
  // A funded account is needed as the simulated source; use the deployer.
  const invoker = createInvoker({
    rpcUrl: "https://soroban-testnet.stellar.org",
    networkPassphrase: "Test SDF Network ; September 2015",
    signer: Keypair.fromPublicKey("GBRUACPGRKXJ53YHICZU46BLUOLSL6MKXBYRH2NWWZRKQGCVF72IZIRT"),
  });

  it("reads from a deployed contract", async () => {
    expect(await invoker.read(REGISTRY, "version")).toBe("0.1.0");
  });

  it("surfaces contract error codes", async () => {
    const stranger = Keypair.random().publicKey();
    await expect(
      invoker.read(REGISTRY, "verify_facility", [
        nativeToScVal(stranger, { type: "address" }),
        nativeToScVal(stranger, { type: "address" }),
      ]),
    ).rejects.toBeInstanceOf(ContractCallError);
  });
});

describe.skipIf(!process.env.STELLAR_TESTNET_TESTS)("reader on testnet", () => {
  it("reads without any account", async () => {
    const reader = createReader({
      rpcUrl: "https://soroban-testnet.stellar.org",
      networkPassphrase: "Test SDF Network ; September 2015",
    });
    expect(
      await reader.read("CBGYJ4IZRCXSBH37LJGBG5SCCXYIUEZ2DSOG3YYSZNLOZIGSSEB5VXSW", "version"),
    ).toBe("0.1.0");
  });

  it("reads a missing case as null", async () => {
    const reader = createReader({
      rpcUrl: "https://soroban-testnet.stellar.org",
      networkPassphrase: "Test SDF Network ; September 2015",
    });
    const views = caseViews(reader, "CCGMK2WTKCU5NJB4X4UU6XI2KYLOTNDJCPKIXPDJV6GEQGOJJFBU5DSE");
    expect(await views.getCase(999_999n)).toBeNull();
  });
});
