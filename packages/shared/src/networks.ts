export type NetworkName = "local" | "testnet";

export interface NetworkInfo {
  passphrase: string;
  rpcUrl: string;
  /** USDC Stellar Asset Contract, when a canonical one exists. */
  usdcContractId: string | null;
  /**
   * ScanBridge contracts, copied from scanbridge-contracts
   * deployments/<network>.json. Null where they are deployed per machine.
   */
  contracts: { registry: string; cases: string; deployedAtLedger: number } | null;
}

export const NETWORKS: Record<NetworkName, NetworkInfo> = {
  local: {
    passphrase: "Standalone Network ; February 2017",
    rpcUrl: "http://localhost:8000/rpc",
    usdcContractId: null,
    contracts: null,
  },
  testnet: {
    passphrase: "Test SDF Network ; September 2015",
    rpcUrl: "https://soroban-testnet.stellar.org",
    usdcContractId: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
    contracts: {
      registry: "CBGYJ4IZRCXSBH37LJGBG5SCCXYIUEZ2DSOG3YYSZNLOZIGSSEB5VXSW",
      cases: "CCGMK2WTKCU5NJB4X4UU6XI2KYLOTNDJCPKIXPDJV6GEQGOJJFBU5DSE",
      deployedAtLedger: 6_133_400,
    },
  },
};

export interface ContractIds {
  registry: string;
  cases: string;
}

/**
 * Contract ids for a network: explicit values win, otherwise the recorded
 * deployment. Throws when neither is available, so a service never starts
 * pointed at nothing.
 */
export function resolveContractIds(
  network: NetworkName,
  overrides: { registry?: string | undefined; cases?: string | undefined } = {},
): ContractIds {
  const recorded = NETWORKS[network].contracts;
  const registry = overrides.registry || recorded?.registry;
  const cases = overrides.cases || recorded?.cases;
  if (!registry || !cases) {
    throw new Error(
      `No contract ids for ${network}: set REGISTRY_CONTRACT_ID and CASES_CONTRACT_ID`,
    );
  }
  return { registry, cases };
}
