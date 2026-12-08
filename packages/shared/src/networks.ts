export type NetworkName = "local" | "testnet";

export interface NetworkInfo {
  passphrase: string;
  rpcUrl: string;
  /** USDC Stellar Asset Contract, when a canonical one exists. */
  usdcContractId: string | null;
}

export const NETWORKS: Record<NetworkName, NetworkInfo> = {
  local: {
    passphrase: "Standalone Network ; February 2017",
    rpcUrl: "http://localhost:8000/rpc",
    usdcContractId: null,
  },
  testnet: {
    passphrase: "Test SDF Network ; September 2015",
    rpcUrl: "https://soroban-testnet.stellar.org",
    usdcContractId: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  },
};
