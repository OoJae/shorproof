import { defineChain } from "viem";

/**
 * Robinhood Chain — Arbitrum Orbit L2 (ArbOS 61, Stylus v3), ETH gas.
 * Chain IDs and Stylus version verified live via eth_chainId / ArbWasm.stylusVersion().
 */
export const robinhood = defineChain({
  id: 4663,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: {
    default: { http: ["https://rpc.mainnet.chain.robinhood.com"] },
  },
  blockExplorers: {
    default: { name: "Blockscout", url: "https://robinhoodchain.blockscout.com" },
  },
  contracts: {
    multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" },
  },
});

export const robinhoodTestnet = defineChain({
  id: 46630,
  name: "Robinhood Chain Testnet",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: {
    default: { http: ["https://rpc.testnet.chain.robinhood.com"] },
  },
  blockExplorers: {
    default: {
      name: "Blockscout",
      url: "https://explorer.testnet.chain.robinhood.com",
      apiUrl: "https://explorer.testnet.chain.robinhood.com/api/v2",
    },
  },
  contracts: {
    multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" },
  },
  testnet: true,
});

/** EIP-1967 beacon storage slot: bytes32(uint256(keccak256("eip1967.proxy.beacon")) - 1). */
export const EIP1967_BEACON_SLOT =
  "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50" as const;

/**
 * Beacon shared by every genuine Robinhood Stock Token proxy on mainnet
 * (also the AccessControlsRegistry). Ticker squatting is common — a token is
 * only treated as genuine if its beacon slot points here AND it is listed by
 * Robinhood's asset registry.
 */
export const STOCK_TOKEN_BEACON = "0xe10b6f6B275de231345c20D14Ab812db62151b00" as const;
