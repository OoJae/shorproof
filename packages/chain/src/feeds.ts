import type { Address } from "viem";

/**
 * Chainlink price feeds on Robinhood Chain mainnet (from Chainlink's official feed
 * directory, feeds-robinhood-mainnet.json). All 8 decimals.
 */
export const CHAINLINK_FEEDS = {
  ETH_USD: "0x78F3556b67E17Df817D51Ef5a990cDaF09E8d3A9",
  USDG_USD: "0x61B7e5650328764B076A108EFF5fa7282a1B9aD2",
} as const satisfies Record<string, Address>;

/** Canonical base assets on Robinhood Chain mainnet. */
export const BASE_ASSETS = {
  WETH: { address: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73", decimals: 18, feed: CHAINLINK_FEEDS.ETH_USD },
  USDG: { address: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", decimals: 6, feed: CHAINLINK_FEEDS.USDG_USD },
} as const satisfies Record<string, { address: Address; decimals: number; feed: Address }>;

/** Crypto feeds (24h heartbeat, always trading): older than this = unpriced. */
export const MAX_CRYPTO_FEED_AGE_SECONDS = 2 * 86_400;
/**
 * Market-hours equity feeds freeze at Friday's close, so a 2-day cutoff would
 * unprice every stock each weekend. Allow weekend + a holiday (valued at last close).
 */
export const MAX_EQUITY_FEED_AGE_SECONDS = 4 * 86_400;
