import { POOL_V0_TESTNET, POOL_V1_TESTNET, POOL_V2_TESTNET, POOL_V3_TESTNET } from "@shorproof/chain";

/**
 * Which events a pool emits. v0–v2: Shielded, Transacted, Swapped (v0 and v1 never emit Swapped).
 * v3 (BatchPool): also OrderPlaced and BatchSettled.
 */
export const POOL_VERSIONS = ["v0", "v1", "v2", "v3"] as const;
export type PoolVersion = (typeof POOL_VERSIONS)[number];

export interface KnownPool {
  version: PoolVersion;
  /** Lowercase. */
  pool: `0x${string}`;
  deployBlock: bigint;
}

const fromChain = (d: { version: string; pool: string; deployBlock: bigint }): KnownPool => ({
  version: d.version as PoolVersion,
  pool: d.pool.toLowerCase() as `0x${string}`,
  deployBlock: d.deployBlock,
});

/** Testnet pools this build knows (from packages/chain), so INDEXER_POOL alone is enough for them. */
export const KNOWN_POOLS: readonly KnownPool[] = [POOL_V0_TESTNET, POOL_V1_TESTNET, POOL_V2_TESTNET, POOL_V3_TESTNET].map(fromChain);
