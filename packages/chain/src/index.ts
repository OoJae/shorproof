import stockTokensFile from "./data/stock-tokens.mainnet.json" with { type: "json" };
import type { Address } from "viem";

export * from "./networks";
export * from "./abis";
export * from "./feeds";
export * from "./deployments";

export interface StockToken {
  symbol: string;
  name: string;
  address: Address;
  decimals: number;
  feed: { address: Address; name: string; decimals: number } | null;
}

/** Robinhood Stock Tokens verified on-chain by scripts/sync-stock-tokens.ts. */
export const STOCK_TOKENS = stockTokensFile.tokens as StockToken[];
export const STOCK_TOKENS_GENERATED_AT = stockTokensFile.generatedAt;
