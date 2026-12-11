import { POOL_V0_TESTNET, POOL_V1_TESTNET, POOL_V2_TESTNET } from "@shorproof/chain";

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

/**
 * Testnet pools this build knows, so INDEXER_POOL alone is enough for them. v0–v2 come from
 * packages/chain. Pool v3 isn't in packages/chain until its routes are live; its record is
 * deployments/testnet-pool-v3.json, and a test keeps this entry in step with it.
 */
export const KNOWN_POOLS: readonly KnownPool[] = [
  fromChain(POOL_V0_TESTNET),
  fromChain(POOL_V1_TESTNET),
  fromChain(POOL_V2_TESTNET),
  { version: "v3", pool: "0x438b4467f8f833673e868401a3792b98a429739e", deployBlock: 163_821_086n },
];
