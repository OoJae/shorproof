import type { Address, Hex } from "viem";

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
  /** Pool v2+: private swaps. Route bytes are abi.encode(PoolKey) for the v4 adapter. */
  swap?: { quoter: Address; routes: Hex[] };
  /** Pool v3 (BatchPool): sealed-size batch auctions on the same routes; `hatch` is its BatchHatch. */
  batch?: { hatch: Address };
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
 * applied 2026-12-09. Details: deployments/testnet-pool-v2.json and docs/SWAP.md.
 */
export const POOL_V2_TESTNET: PoolDeployment = {
  version: "v2",
  chainId: 46630,
  pool: "0xa6b1874d36aA7C0EED8D70191f3686839336aCEA",
  deployBlock: 162_175_850n,
  assets: TESTNET_STOCKS,
  swap: {
    quoter: "0x00ddD022f8D01A28359F932b65e3d7c1Cd540372",
    routes: [
      // AMD/AMZN, 0.3%, tick spacing 60, no hooks
      "0x0000000000000000000000005884ad2f920c162cfbbacc88c9c51aa75ec09e0200000000000000000000000071178bac73cbeb415514eb542a8995b82669778d0000000000000000000000000000000000000000000000000000000000000bb8000000000000000000000000000000000000000000000000000000000000003c0000000000000000000000000000000000000000000000000000000000000000",
      // NFLX/PLTR, 0.3%, tick spacing 60, no hooks
      "0x0000000000000000000000001fbe1a0e43594b3455993b5de5fd0a7a266298d00000000000000000000000003b8262a63d25f0477c4dde23f83cfe22cb768c930000000000000000000000000000000000000000000000000000000000000bb8000000000000000000000000000000000000000000000000000000000000003c0000000000000000000000000000000000000000000000000000000000000000",
    ],
  },
};

/**
 * Pool v3 (BatchPool) on Robinhood Chain testnet (2026-12-11): v2 plus sealed-size batch auctions
 * on the same routes (order and batch circuits, BatchHatch). Routes applied 2026-12-13; its
 * joinsplit and swap verifiers have the same bytecode as v2's. Details:
 * deployments/testnet-pool-v3.json and docs/BATCH.md.
 */
export const POOL_V3_TESTNET: PoolDeployment = {
  version: "v3",
  chainId: 46630,
  pool: "0x438b4467F8f833673e868401a3792b98A429739E",
  deployBlock: 163_821_086n,
  assets: TESTNET_STOCKS,
  swap: POOL_V2_TESTNET.swap,
  batch: { hatch: "0x6CF0f744Df0dfB3515DEFe16a48e0A74cb47EDBf" },
};

/**
 * The testnet pool apps should use. v3 since 2026-12-13, after its routes went live and a batch
 * settled end to end through the public relayer (docs/TESTNET.md); v2 before that. Switching it
 * also switches wallet keys: each pool has its own (docs/WEB.md).
 */
export const CURRENT_TESTNET_POOL = POOL_V3_TESTNET;
