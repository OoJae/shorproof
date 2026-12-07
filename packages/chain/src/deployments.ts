import type { Address } from "viem";

/**
 * Shorproof deployments that apps talk to. Testnet only: nothing is on mainnet.
 * Source of truth for addresses is docs/TESTNET.md and contracts/broadcast/.
 */
export interface PoolDeployment {
  version: string;
  chainId: number;
  pool: Address;
  deployBlock: bigint;
  /** Assets listed in the pool. Amounts are raw units; decimals are 18 for every Stock token. */
  assets: { symbol: string; name: string; address: Address; decimals: number }[];
}

/** The faucet's test Stock tokens (Robinhood Chain testnet). uiMultiplier is 1.0 for all of them today. */
const TESTNET_STOCKS: PoolDeployment["assets"] = [
  { symbol: "TSLA", name: "Tesla (test)", address: "0xC9f9c86933092BbbfFF3CCb4b105A4A94bf3Bd4E", decimals: 18 },
  { symbol: "AMD", name: "AMD (test)", address: "0x71178BAc73cBeb415514eB542a8995b82669778d", decimals: 18 },
  { symbol: "AMZN", name: "Amazon (test)", address: "0x5884aD2f920c162CFBbACc88C9C51AA75eC09E02", decimals: 18 },
  { symbol: "NFLX", name: "Netflix (test)", address: "0x3b8262A63d25f0477c4DDE23F83cfe22Cb768C93", decimals: 18 },
  { symbol: "PLTR", name: "Palantir (test)", address: "0x1FBE1a0e43594b3455993B5dE5Fd0A7A266298d0", decimals: 18 },
];

/** Pool v0 on Robinhood Chain testnet (2026-12-07): shield + joinsplit, immutable verifier, caps. */
export const POOL_V0_TESTNET: PoolDeployment = {
  version: "v0",
  chainId: 46630,
  pool: "0x88142Abade2578a45Ff5dBC20FdD46F530a0af8c",
  deployBlock: 161_944_596n,
  assets: TESTNET_STOCKS,
};

/**
 * Pool v1 on Robinhood Chain testnet (2026-12-07): v0 plus the emergency layer (guardian pause,
 * outflow limits with an exit floor, VerifierRegistry, canaries, hatch). See docs/EMERGENCY.md.
 */
export const POOL_V1_TESTNET: PoolDeployment = {
  version: "v1",
  chainId: 46630,
  pool: "0x1c100B54143dAEEEc01D9EEe193f52883B09a2ad",
  deployBlock: 162_108_871n,
  assets: TESTNET_STOCKS,
};

/**
 * Pool v2 on Robinhood Chain testnet (2026-12-07): v1 plus private swaps through Uniswap v4
 * (swap circuit, UniV4SwapAdapter, route allowlist, agent policies) and per-pool keys. Routes
 * open 2 days after deploy. Details: deployments/testnet-pool-v2.json and docs/SWAP.md.
 */
export const POOL_V2_TESTNET: PoolDeployment = {
  version: "v2",
  chainId: 46630,
  pool: "0xa6b1874d36aA7C0EED8D70191f3686839336aCEA",
  deployBlock: 162_175_850n,
  assets: TESTNET_STOCKS,
};

/**
 * The testnet pool apps should use. Stays on v1 until v2's routes are live and the swap e2e has
 * passed (docs/SWAP.md, "Testnet rollout"): switching it also switches web wallet keys.
 */
export const CURRENT_TESTNET_POOL = POOL_V1_TESTNET;
