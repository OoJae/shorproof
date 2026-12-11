import { CURRENT_TESTNET_POOL, POOL_V1_TESTNET, POOL_V2_TESTNET, type PoolDeployment, robinhoodTestnet } from "@shorproof/chain";
import { decodeRoute, type KeyScope } from "@shorproof/sdk";
import { type Address, createPublicClient, type Hex, http } from "viem";
import circuits from "../prover/circuits.json";

/**
 * Build-time configuration (Vite inlines VITE_* variables). Testnet only: the app refuses to
 * start against any other chain until there is a reviewed mainnet deployment.
 *
 * VITE_POOL picks a pool version other than CURRENT_TESTNET_POOL (local forks, rollout testing).
 */
const POOLS: Record<string, PoolDeployment> = { v1: POOL_V1_TESTNET, v2: POOL_V2_TESTNET };
const chosen: string | undefined = import.meta.env.VITE_POOL || undefined;
if (chosen && !POOLS[chosen]) throw new Error(`unknown VITE_POOL ${chosen}`);
export const DEPLOYMENT: PoolDeployment = chosen ? POOLS[chosen]! : CURRENT_TESTNET_POOL;
export const CHAIN = robinhoodTestnet;
export const NETWORK = "testnet" as const;
/** The pool the wallet's keys and addresses belong to: switching DEPLOYMENT switches keys with it. */
export const KEY_SCOPE: KeyScope = { network: NETWORK, pool: DEPLOYMENT.pool };

if (DEPLOYMENT.chainId !== CHAIN.id) throw new Error("deployment and chain disagree");
// The circuits in public/circuits/ must be the ones this pool's verifiers check (scripts/sync-circuit.mjs).
if (circuits.pool !== DEPLOYMENT.version) {
  throw new Error(`this build's circuits are for pool ${circuits.pool}, but it targets pool ${DEPLOYMENT.version}`);
}

export const RPC_URL: string = import.meta.env.VITE_RPC_URL || CHAIN.rpcUrls.default.http[0]!;
/** Relayer base URL. Without one, private sends and withdrawals are submitted by your own wallet. */
export const RELAYER_URL: string | undefined = import.meta.env.VITE_RELAYER_URL || undefined;
/**
 * Indexer base URL (services/indexer). With one, the wallet downloads every leaf and nullifier
 * from it, checks the root with the Pool, and reads only the newest blocks over the RPC. On any
 * indexer failure it falls back to reading all Pool events over the RPC. Without one, it always
 * reads Pool events.
 */
export const INDEXER_URL: string | undefined = import.meta.env.VITE_INDEXER_URL || undefined;
export const EXPLORER = CHAIN.blockExplorers.default.url;

export const publicClient = createPublicClient({ chain: CHAIN, transport: http(RPC_URL, { retryCount: 3 }) });

export type AssetMeta = PoolDeployment["assets"][number];

export const assetByAddress = (addr: string): AssetMeta | undefined =>
  DEPLOYMENT.assets.find((a) => a.address.toLowerCase() === addr.toLowerCase());

/** A tradeable pair: one allowlisted Uniswap v4 route between two listed assets. */
export interface SwapPair {
  route: Hex;
  a: AssetMeta;
  b: AssetMeta;
}

/** The pairs this pool can swap privately (Pool v2+). Empty on pools without swaps. */
export const SWAP_PAIRS: SwapPair[] = (DEPLOYMENT.swap?.routes ?? []).flatMap((route) => {
  const key = decodeRoute(route);
  const a = assetByAddress(key.currency0);
  const b = assetByAddress(key.currency1);
  return a && b ? [{ route, a, b }] : [];
});

/** The route between two assets, if this pool has one. */
export function pairFor(sell: Address, buy: Address): SwapPair | undefined {
  const s = sell.toLowerCase();
  const t = buy.toLowerCase();
  return SWAP_PAIRS.find((p) => {
    const x = p.a.address.toLowerCase();
    const y = p.b.address.toLowerCase();
    return (x === s && y === t) || (x === t && y === s);
  });
}
